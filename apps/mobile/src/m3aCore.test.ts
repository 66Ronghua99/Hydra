import { describe, expect, it, vi } from "vitest";
import {
  ActionFileReadRaw,
  ActionGetSessionLiveState,
  ActionListSessions,
  ActionListTasks,
  ActionListWorkrooms,
  ActionSendPrompt,
  AskKindHumanForm,
  AskKindRuntimeInteraction,
  Ed25519ControllerSigner,
  FrameTypeAuthChallenge,
  FrameTypeAuthOK,
  FrameTypeAuthResponse,
  FrameTypeEvent,
  FrameTypeRPCRequest,
  FrameTypeRPCResponse,
  canonicalWriteBytes,
  encodeRawFileFrame,
  verifyEd25519SignatureBase64,
  type PeerWebSocketLike,
  type SessionSummary,
  type SignedWriteEnvelope,
  type WireFrame,
} from "@hydra/protocol/p2p";
import { parseInlineMarkdown, parseMobileMarkdown } from "./markdown/parseMobileMarkdown";
import { loadOrCreateControllerIdentity } from "./security/controllerIdentity";
import {
  aggregateMobileInbox,
  buildMobileHumanFormSubmitPayload,
  buildMobileRuntimeInteractionResolvePayload,
  createSingleFlightLock,
  parseMobileHumanFormContext,
  validateMobileHumanFormValues,
} from "./state/inboxAggregator";
import {
  PeerConnectionManager,
  type AppStateSource,
  type MobileAppState,
} from "./state/peerConnectionManager";
import {
  appendOptimisticPrompt,
  applyInteractionRequested,
  applyInteractionResolved,
  applyLiveStateSnapshot,
  applyLiveUpdateEvent,
  applyMessagesHistory,
  buildDisplayChatItems,
  canSendChatPrompt,
  createInitialSessionChatState,
  createMonotonicRequestTracker,
  isScrollNearBottom,
  markAbortRequested,
  selectFallbackOnlineMachine,
} from "./state/sessionChatState";
import {
  formatAgentLabel,
  formatShortRelativeTime,
  groupSessionsByHostProject,
} from "./state/sessionsUtils";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "./types/peer";

function makeDeterministicRng(seedByte: number): (len: number) => Uint8Array {
  let ctr = seedByte;
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = (ctr++ * 29 + 7) & 0xff;
    }
    return out;
  };
}

class InMemoryPeerSocket implements PeerWebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer | Uint8Array }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;

  constructor(private readonly onSendText?: (frame: WireFrame, sock: InMemoryPeerSocket) => void) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data);
    if (typeof data === "string" && this.onSendText) {
      this.onSendText(JSON.parse(data) as WireFrame, this);
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  deliverText(frame: WireFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  deliverBinary(bytes: Uint8Array): void {
    this.onmessage?.({ data: bytes });
  }
}

describe("PeerConnectionManager RPC signing, event bus & AppState lifecycle", () => {
  it("routes signed write RPCs, unsigned read RPCs, HYB1 raw files, peer events, and AppState suspend/resume", async () => {
    const kv = new Map<string, string>();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: {
        getItemAsync: async (k) => kv.get(k) ?? null,
        setItemAsync: async (k, v) => {
          kv.set(k, v);
        },
        deleteItemAsync: async (k) => {
          kv.delete(k);
        },
      },
      randomBytes: makeDeterministicRng(5),
    });

    const hostPub = Ed25519ControllerSigner.generate({
      randomBytes: makeDeterministicRng(19),
    }).getPublicKeyBase64();

    const socketsByMachine = new Map<string, InMemoryPeerSocket[]>();
    const receivedWrites: SignedWriteEnvelope[] = [];

    const wsFactory = ({ machineId }: { machineId: string }): PeerWebSocketLike => {
      const sock = new InMemoryPeerSocket((frame, s) => {
        if (frame.type === FrameTypeAuthResponse) {
          queueMicrotask(() => {
            s.deliverText({
              type: FrameTypeAuthOK,
              machine_id: machineId,
              payload: {
                machine_id: machineId,
                name: "Dev Mac",
                mode: "control",
                version: "v0.1.1",
              },
            });
          });
          return;
        }
        if (frame.type === FrameTypeRPCRequest && frame.action === ActionListSessions) {
          queueMicrotask(() => {
            s.deliverText({
              type: FrameTypeRPCResponse,
              id: frame.id,
              action: frame.action,
              payload: { sessions: [] },
            });
          });
          return;
        }
        if (frame.type === FrameTypeRPCRequest && frame.action === ActionSendPrompt) {
          receivedWrites.push(frame.payload as SignedWriteEnvelope);
          queueMicrotask(() => {
            s.deliverText({
              type: FrameTypeRPCResponse,
              id: frame.id,
              action: frame.action,
              payload: { ok: true },
            });
          });
          return;
        }
        if (frame.type === FrameTypeRPCRequest && frame.action === ActionFileReadRaw) {
          const hyb1 = encodeRawFileFrame(
            {
              id: frame.id!,
              path: "pic.png",
              mime_type: "image/png",
              size: 4,
              etag: "etag-1",
            },
            new Uint8Array([1, 2, 3, 4])
          );
          queueMicrotask(() => s.deliverBinary(hyb1));
        }
      });

      const list = socketsByMachine.get(machineId) ?? [];
      list.push(sock);
      socketsByMachine.set(machineId, list);

      queueMicrotask(() => {
        sock.readyState = 1;
        sock.onopen?.();
        sock.deliverText({
          type: FrameTypeAuthChallenge,
          machine_id: machineId,
          payload: {
            machine_id: machineId,
            nonce: "n-123",
            timestamp: Math.floor(Date.now() / 1000),
          },
        });
      });

      return sock;
    };

    const appListeners = new Set<(next: MobileAppState) => void>();
    const appStateSource: AppStateSource = {
      currentState: "active",
      addEventListener: (_type, fn) => {
        appListeners.add(fn);
        return { remove: () => appListeners.delete(fn) };
      },
    };

    const mgr = new PeerConnectionManager(identity, wsFactory);
    mgr.attachAppState(appStateSource);

    const peer: PairedPeerRecord = {
      machine_id: "m_dev",
      name: "Dev Mac",
      machine_pubkey: hostPub,
      addresses: ["100.64.0.10:7331"],
      os: "darwin",
      paired_at: 1700000000,
    };
    mgr.syncPeers([peer]);
    await new Promise((r) => setTimeout(r, 25));

    expect(mgr.getOnlineMachineIds()).toEqual(["m_dev"]);

    // 1. Read RPC works unsigned
    const listRes = await mgr.rpc<{ sessions: unknown[] }>("m_dev", ActionListSessions, {});
    expect(listRes.sessions).toEqual([]);

    // 2. Write RPC is automatically Ed25519 signed and passes canonical verification
    const writeRes = await mgr.rpc<{ ok: boolean }>("m_dev", ActionSendPrompt, {
      agent: "codex",
      session_id: "s1",
      project_path: "/repo",
      text: "hello mobile",
    });
    expect(writeRes.ok).toBe(true);
    expect(receivedWrites).toHaveLength(1);
    const env = receivedWrites[0]!;
    expect(env.action).toBe(ActionSendPrompt);
    expect(env.machine_id).toBe("m_dev");
    expect(
      verifyEd25519SignatureBase64(
        identity.publicKeyBase64,
        canonicalWriteBytes(env),
        env.owner_sig
      )
    ).toBe(true);

    // 3. Raw binary file helper delegates HYB1 cleanly
    const rawRes = await mgr.requestRawFile("m_dev", {
      project_path: "/repo",
      path: "pic.png",
    });
    expect(rawRes.status).toBe("ok");
    if (rawRes.status === "ok") {
      expect(Array.from(rawRes.bytes)).toEqual([1, 2, 3, 4]);
    }

    // 4. Event subscription fan-out delivers peer events
    const receivedEvents: Array<{ machineId: string; action?: string }> = [];
    const unsubEv = mgr.subscribeEvents(({ machineId, frame }) => {
      receivedEvents.push({ machineId, action: frame.action });
    });
    const activeSock = socketsByMachine.get("m_dev")![0]!;
    activeSock.deliverText({
      type: FrameTypeEvent,
      machine_id: "m_dev",
      action: "session.live_update",
      payload: { status: "running" },
    });
    expect(receivedEvents).toEqual([{ machineId: "m_dev", action: "session.live_update" }]);
    unsubEv();

    // 5. AppState background pauses sockets; foreground reconnects cleanly
    for (const fn of appListeners) fn("background");
    expect(mgr.isPausedForBackground()).toBe(true);
    expect(mgr.getSnapshots()["m_dev"].connectionState).toBe("disconnected");
    await expect(mgr.rpc("m_dev", ActionListSessions, {})).rejects.toMatchObject({
      code: "ERR_MACHINE_OFFLINE",
    });

    for (const fn of appListeners) fn("active");
    expect(mgr.isPausedForBackground()).toBe(false);
    await new Promise((r) => setTimeout(r, 25));
    expect(mgr.getSnapshots()["m_dev"].connectionState).toBe("connected");
    expect(socketsByMachine.get("m_dev")?.length).toBe(2);

    mgr.dispose();
    expect(appListeners.size).toBe(0);
  });
});

describe("Session streaming chat state machine", () => {
  const baseSession: Pick<
    SessionSummary,
    "status" | "control_mode" | "permission_mode" | "model" | "effort" | "agent_mode"
  > = {
    status: "idle",
    control_mode: "native",
    permission_mode: "default",
    model: "claude-sonnet",
  };

  it("blocks sends on readonly or offline machines and allows valid control prompts", () => {
    expect(
      canSendChatPrompt({
        machineMode: "readonly",
        machineOnline: true,
        text: "fix bug",
        isSending: false,
      })
    ).toEqual({ allowed: false, reason: "readonly" });

    expect(
      canSendChatPrompt({
        machineMode: "control",
        machineOnline: false,
        text: "fix bug",
        isSending: false,
      })
    ).toEqual({ allowed: false, reason: "offline" });

    expect(
      canSendChatPrompt({
        machineMode: "control",
        machineOnline: true,
        text: "   ",
        isSending: false,
      })
    ).toEqual({ allowed: false, reason: "empty" });

    expect(
      canSendChatPrompt({
        machineMode: "control",
        machineOnline: true,
        text: "fix bug",
        isSending: false,
      })
    ).toEqual({ allowed: true, reason: null });
  });

  it("reconciles optimistic messages, live deltas, thinking phase, revision ordering, interactions, and abort suppression", () => {
    let st = createInitialSessionChatState(baseSession);
    st = appendOptimisticPrompt(st, "opt-1", "Run tests", 100);
    expect(buildDisplayChatItems(st)).toHaveLength(1);
    expect(buildDisplayChatItems(st)[0]?.pending).toBe(true);

    // Streaming delta & thinking activity arrive at revision 10
    st = applyLiveUpdateEvent(st, {
      machine_id: "m1",
      agent_type: "codex",
      session_id: "s1",
      status: "running",
      live_revision: 10,
      activity: { phase: "thinking", label: "Analyzing test output", updated_at: 101 },
      live_segments: [
        { segment_id: "seg-1", status: "streaming", markdown: "Checking...", updated_at: 101 },
      ],
    });
    expect(st.activity?.phase).toBe("thinking");
    expect(buildDisplayChatItems(st).map((i) => i.markdown)).toEqual([
      "Run tests",
      "Checking...",
    ]);

    // Stale revision 5 must be ignored
    st = applyLiveStateSnapshot(st, {
      agent_type: "codex",
      session_id: "s1",
      status: "idle",
      live_revision: 5,
      config: st.config,
      pending_interactions: [],
    });
    expect(st.effectiveStatus).toBe("running");
    expect(st.liveRevision).toBe(10);

    // Pending interaction arrives & resolves
    st = applyInteractionRequested(st, {
      interaction_id: "int-1",
      machine_id: "m1",
      agent_type: "codex",
      session_id: "s1",
      kind: "approval",
      title: "Run npm test",
      created_at: 102,
      live_revision: 11,
    });
    expect(st.pendingInteractions).toHaveLength(1);
    expect(st.effectiveStatus).toBe("waiting_input");

    st = applyInteractionResolved(st, {
      interaction_id: "int-1",
      machine_id: "m1",
      agent_type: "codex",
      session_id: "s1",
      live_revision: 12,
    });
    expect(st.pendingInteractions).toHaveLength(0);
    expect(st.effectiveStatus).toBe("running");

    // Abort suppresses late non-terminal streaming deltas
    st = markAbortRequested(st);
    st = applyLiveUpdateEvent(st, {
      machine_id: "m1",
      agent_type: "codex",
      session_id: "s1",
      status: "running",
      live_revision: 13,
      live_segments: [
        { segment_id: "seg-2", status: "streaming", markdown: "late noise", updated_at: 103 },
      ],
    });
    expect(st.liveSegments.map((s) => s.markdown)).toEqual(["Checking..."]);

    // Terminal idle event clears streaming tail and abort flag
    st = applyLiveUpdateEvent(st, {
      machine_id: "m1",
      agent_type: "codex",
      session_id: "s1",
      status: "idle",
      live_revision: 14,
      outcome: { state: "cancelled", occurred_at: 104 },
    });
    expect(st.isAborting).toBe(false);
    expect(st.liveSegments).toEqual([]);

    // Persisted history reconciles optimistic message cleanly
    st = applyMessagesHistory(st, [
      { seq: 1, role: "user", markdown: "Run tests", timestamp: 100, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "Stopped.", timestamp: 104, origin: "runtime" },
    ]);
    expect(st.optimisticMessages).toEqual([]);
    expect(buildDisplayChatItems(st)).toHaveLength(2);
  });

  it("tracks near-bottom scroll pinning, guards stale/cross-session responses, and preserves selected modal host across snapshot jitter", () => {
    // Scroll pinning: near bottom <= 48px stays pinned; reading older messages unpins
    expect(
      isScrollNearBottom({
        contentOffsetY: 960,
        layoutHeight: 600,
        contentHeight: 1600,
      })
    ).toBe(true);
    expect(
      isScrollNearBottom({
        contentOffsetY: 400,
        layoutHeight: 600,
        contentHeight: 1600,
      })
    ).toBe(false);
    // Short list fitting inside viewport is always pinned
    expect(
      isScrollNearBottom({
        contentOffsetY: 0,
        layoutHeight: 600,
        contentHeight: 220,
      })
    ).toBe(true);

    // Monotonic request tracker rejects out-of-order and cross-session stale responses
    const tracker = createMonotonicRequestTracker();
    const reqA = tracker.next("m1:codex:sessA");
    expect(tracker.isCurrent(reqA, "m1:codex:sessA")).toBe(true);
    const reqB = tracker.next("m1:codex:sessB");
    expect(tracker.isCurrent(reqA, "m1:codex:sessB")).toBe(false);
    expect(tracker.isCurrent(reqA, "m1:codex:sessA")).toBe(false);
    expect(tracker.isCurrent(reqB, "m1:codex:sessB")).toBe(true);
    // Scope mismatch rejects even if seq matches
    expect(tracker.isCurrent(reqB, "m1:codex:sessC")).toBe(false);
    // Invalidate drops in-flight request on unmount/session switch
    tracker.invalidate();
    expect(tracker.isCurrent(reqB, "m1:codex:sessB")).toBe(false);

    // Host fallback keeps selected online host stable and only switches if selected host drops offline
    expect(selectFallbackOnlineMachine("m2", ["m1", "m2"], "m1")).toBe("m2");
    expect(selectFallbackOnlineMachine("m2", ["m1", "m3"], "m1")).toBe("m1");
    expect(selectFallbackOnlineMachine("m2", ["m3"], "m1")).toBe("m3");
    expect(selectFallbackOnlineMachine("m2", [], "m1")).toBe("");
  });
});

describe("Inbox cross-machine aggregation, human_form validation & single-flight lock", () => {
  it("aggregates interactions, TaskHub asks, and workroom attention across online peers only", async () => {
    const peers: PairedPeerRecord[] = [
      {
        machine_id: "m1",
        name: "Mac Studio",
        machine_pubkey: "k1",
        addresses: ["100.64.0.1:7331"],
        os: "darwin",
        paired_at: 1,
      },
      {
        machine_id: "m2",
        name: "Linux GPU",
        machine_pubkey: "k2",
        addresses: ["100.64.0.2:7331"],
        os: "linux",
        paired_at: 2,
      },
      {
        machine_id: "m_offline",
        name: "Offline Box",
        machine_pubkey: "k3",
        addresses: ["100.64.0.3:7331"],
        os: "linux",
        paired_at: 3,
      },
    ];
    const snapshots: Record<string, PeerRuntimeSnapshot> = {
      m1: {
        machineId: "m1",
        connectionState: "connected",
        activeAddress: "100.64.0.1:7331",
        channelKind: "tailscale",
        version: "v0.1.1",
        mode: "control",
        lastError: null,
      },
      m2: {
        machineId: "m2",
        connectionState: "connected",
        activeAddress: "100.64.0.2:7331",
        channelKind: "tailscale",
        version: "v0.1.1",
        mode: "readonly",
        lastError: null,
      },
      m_offline: {
        machineId: "m_offline",
        connectionState: "reconnecting",
        activeAddress: null,
        channelKind: null,
        version: "v0.1.1",
        mode: "control",
        lastError: null,
      },
    };

    const rpc = vi.fn(async (machineId: string, action: string) => {
      if (machineId === "m1" && action === ActionListSessions) {
        return {
          mode: "control",
          sessions: [
            {
              machine_id: "m1",
              agent_type: "codex",
              project_id: "p1",
              project_name: "Hydra",
              project_path: "/repo",
              is_git_repo: true,
              session_id: "s1",
              title: "Fix P2P",
              status: "waiting_input",
              control_mode: "native",
              pending_interaction_count: 1,
              last_content_seq: 1,
              last_read_seq: 1,
              has_unread: false,
              watched: false,
            },
          ],
        };
      }
      if (machineId === "m1" && action === ActionGetSessionLiveState) {
        return {
          agent_type: "codex",
          session_id: "s1",
          status: "waiting_input",
          pending_interactions: [
            {
              interaction_id: "int-live-1",
              machine_id: "m1",
              agent_type: "codex",
              session_id: "s1",
              kind: "approval",
              title: "Approve git push",
              created_at: 500,
            },
          ],
        };
      }
      if (machineId === "m1" && action === ActionListTasks) {
        return {
          machine_id: "m1",
          tasks: [{ id: "tsk-1", title: "Release sign-off", type: "release", status: "waiting_human" }],
          open_asks: [
            {
              id: "ask-form-1",
              task_id: "tsk-1",
              kind: AskKindHumanForm,
              prompt: "Confirm release channel",
              status: "open",
              created_at: 600,
            },
          ],
        };
      }
      if (machineId === "m1" && action === ActionListWorkrooms) {
        return {
          machine_id: "m1",
          needs_boss_count: 1,
          workrooms: [
            {
              id: "rm-1",
              title: "Mega-Cooking",
              status: "active",
              pause_reason: "needs_owner",
              workspaces: [],
              max_autonomous_turns: 10,
              soft_escalate_turns: 5,
              turn_stall_warn_sec: 120,
              turn_stall_hard_sec: 300,
              autonomous_turns_since_owner: 2,
              needs_owner_attention: true,
              members: [],
              message_count: 42,
              created_at: 100,
              updated_at: 700,
            },
            {
              id: "rm-archived",
              title: "Old Room",
              status: "archived",
              pause_reason: "",
              workspaces: [],
              max_autonomous_turns: 10,
              soft_escalate_turns: 5,
              turn_stall_warn_sec: 120,
              turn_stall_hard_sec: 300,
              autonomous_turns_since_owner: 0,
              needs_owner_attention: true,
              members: [],
              message_count: 3,
              created_at: 50,
              updated_at: 800,
            },
          ],
        };
      }
      if (machineId === "m2" && action === ActionListSessions) {
        return { mode: "readonly", sessions: [] };
      }
      if (machineId === "m2" && action === ActionListTasks) {
        return {
          machine_id: "m2",
          tasks: [],
          open_asks: [
            {
              id: "ask-q-2",
              task_id: "tsk-2",
              kind: "bot_question",
              prompt: "Which branch?",
              status: "open",
              created_at: 400,
            },
          ],
        };
      }
      if (machineId === "m2" && action === ActionListWorkrooms) {
        return { machine_id: "m2", needs_boss_count: 0, workrooms: [] };
      }
      throw new Error(`unexpected rpc ${machineId}:${action}`);
    });

    const result = await aggregateMobileInbox(
      {
        rpc: <TResp = unknown>(machineId: string, action: string) =>
          rpc(machineId, action) as Promise<TResp>,
      },
      peers,
      snapshots
    );
    expect(result.totalCount).toBe(4);
    expect(result.items.map((i) => i.id)).toEqual([
      "interaction:m1:int-live-1",
      "ask:m1:ask-form-1",
      "ask:m2:ask-q-2",
      "workroom:m1:rm-1",
    ]);
    // Offline machine was never queried
    expect(rpc.mock.calls.some(([mid]) => mid === "m_offline")).toBe(false);
    // Readonly mode propagated on m2 ask
    expect(result.items[2]?.machineMode).toBe("readonly");
  });

  it("validates human_form typed fields, builds resolve payloads, and enforces single-flight lock", async () => {
    const parsed = parseMobileHumanFormContext({
      bot_name: "Release Manager",
      allowed_emits: ["deploy_prod", "finish"],
      input_fields: { version: "v0.1.1" },
      form_fields: {
        env: { type: "enum", required: true, values: ["staging", "prod"] },
        replicas: { type: "number", required: true },
        dry_run: { type: "boolean", default: false },
        tags: { type: "string[]", required: true },
      },
    });
    expect(parsed.allowedEmits).toEqual(["deploy_prod", "finish"]);

    // Missing required field fails
    expect(
      validateMobileHumanFormValues(parsed.formFields, {
        replicas: "3",
        tags: "a,b",
      })
    ).toEqual({ ok: false, error: 'Field "env" is required.' });

    // Invalid number fails
    expect(
      validateMobileHumanFormValues(parsed.formFields, {
        env: "prod",
        replicas: "abc",
        tags: "a",
      })
    ).toEqual({ ok: false, error: 'Field "replicas" must be a valid number.' });

    // Invalid enum value fails
    expect(
      validateMobileHumanFormValues(parsed.formFields, {
        env: "dev",
        replicas: "2",
        tags: "a",
      })
    ).toMatchObject({ ok: false });

    // Valid typed submission coerces cleanly
    const okRes = validateMobileHumanFormValues(parsed.formFields, {
      env: "prod",
      replicas: "3",
      dry_run: "true",
      tags: "v0.1.1, android",
    });
    expect(okRes).toEqual({
      ok: true,
      fields: {
        env: "prod",
        replicas: 3,
        dry_run: true,
        tags: ["v0.1.1", "android"],
      },
    });

    const submitPayload = buildMobileHumanFormSubmitPayload({
      askId: "ask-1",
      emitType: "deploy_prod",
      fields: okRes.ok ? okRes.fields : {},
      note: "Ship it",
    });
    expect(submitPayload).toEqual({
      ask_id: "ask-1",
      decision: "submit",
      emit_type: "deploy_prod",
      fields: {
        env: "prod",
        replicas: 3,
        dry_run: true,
        tags: ["v0.1.1", "android"],
      },
      note: "Ship it",
    });

    expect(
      buildMobileRuntimeInteractionResolvePayload("ask-rt", "approval", {
        interaction_id: "i1",
        decision: "allow_once",
      })
    ).toEqual({
      ask_id: "ask-rt",
      decision: "allow_once",
      option_id: "allow_once",
    });

    expect(
      buildMobileRuntimeInteractionResolvePayload("ask-q", "question", {
        interaction_id: "i2",
        decision: "cancel",
      })
    ).toEqual({
      ask_id: "ask-q",
      decision: "cancel",
    });

    // Single-flight lock blocks concurrent double-tap re-entrancy
    const lock = createSingleFlightLock();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = lock.run(async () => {
      calls++;
      await gate;
      return "done";
    });
    const second = await lock.run(async () => {
      calls++;
      return "dup";
    });
    expect(second).toEqual({ ran: false });
    expect(lock.isBusy()).toBe(true);
    release();
    expect(await first).toEqual({ ran: true, value: "done" });
    expect(calls).toBe(1);
    expect(lock.isBusy()).toBe(false);
    expect(AskKindRuntimeInteraction).toBe("runtime_interaction");
  });
});

describe("Mobile Markdown parser & session grouping helpers", () => {
  it("parses headings, lists, blockquotes, fenced code blocks, unclosed streaming fences, and safe inline links", () => {
    const md = [
      "# Summary",
      "",
      "Check `peer.go` with **Ed25519** and [Docs](https://example.com/docs) plus [Bad](javascript:alert(1)).",
      "",
      "```ts",
      "const veryLongLine = 'x'.repeat(200);",
      "```",
      "",
      "- Item one",
      "- Item two",
      "",
      "> Quoted line",
      "",
      "```go",
      "func streamingPartial() {",
    ].join("\n");

    const blocks = parseMobileMarkdown(md);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading",
      "paragraph",
      "code",
      "list",
      "blockquote",
      "code",
    ]);

    const firstCode = blocks[2];
    expect(firstCode).toEqual({
      kind: "code",
      language: "ts",
      code: "const veryLongLine = 'x'.repeat(200);",
      streaming: false,
    });

    const streamingCode = blocks[5];
    expect(streamingCode).toEqual({
      kind: "code",
      language: "go",
      code: "func streamingPartial() {",
      streaming: true,
    });

    // Safe link kept, unsafe javascript: link kept as plain text
    const inline = parseInlineMarkdown("See [OK](https://hydra.dev) and [No](javascript:evil())");
    expect(inline.some((s) => s.kind === "link" && s.url === "https://hydra.dev")).toBe(true);
    expect(inline.some((s) => s.kind === "link" && s.url.startsWith("javascript:"))).toBe(false);
  });

  it("groups and sorts sessions by machine filter and urgency", () => {
    const peers: PairedPeerRecord[] = [
      {
        machine_id: "m1",
        name: "Mac",
        machine_pubkey: "k1",
        addresses: ["10.0.0.1:7331"],
        os: "darwin",
        paired_at: 1,
      },
      {
        machine_id: "m2",
        name: "Linux",
        machine_pubkey: "k2",
        addresses: ["10.0.0.2:7331"],
        os: "linux",
        paired_at: 2,
      },
    ];
    const mk = (id: string, machineId: string, status: string, unread = false): SessionSummary => ({
      machine_id: machineId,
      agent_type: "codex",
      project_id: "proj",
      project_name: "Hydra",
      project_path: "/repo",
      is_git_repo: true,
      session_id: id,
      title: id,
      status,
      control_mode: "native",
      last_content_seq: 1,
      last_read_seq: unread ? 0 : 1,
      has_unread: unread,
      watched: false,
      last_activity_at: 1000,
    });

    const sectionsAll = groupSessionsByHostProject(
      [mk("s-idle", "m1", "idle"), mk("s-wait", "m1", "waiting_input"), mk("s-m2", "m2", "running")],
      peers,
      "all"
    );
    expect(sectionsAll).toHaveLength(2);
    expect(sectionsAll[0]?.data.map((s) => s.session_id)).toEqual(["s-wait", "s-idle"]);

    const sectionsM2 = groupSessionsByHostProject(
      [mk("s-idle", "m1", "idle"), mk("s-m2", "m2", "running")],
      peers,
      "m2"
    );
    expect(sectionsM2).toHaveLength(1);
    expect(sectionsM2[0]?.machineName).toBe("Linux");
    expect(formatAgentLabel("kimi-code")).toBe("Kimi");
    expect(formatShortRelativeTime(1000, 1000_000 + 180_000)).toBe("3m");
  });
});
