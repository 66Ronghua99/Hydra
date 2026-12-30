import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionDismissError,
  EventSessionQueueUpdated,
  type ContentMessage,
  type HydraClient,
  type SessionConfigState,
  type SessionLiveState,
  type SessionSummary,
  type WireFrame,
} from "@hydra/protocol";
import { IDLE_ABORT_STATE, beginAbortState, type AbortState } from "../../utils/abortControl.js";
import { clearAllRuntimeMemoryCaches } from "../../cache/cacheLifecycle.js";
import { sessionMessagesCache } from "../../cache/sessionMessagesCache.js";
import {
  computeAutoMarkReadSeq,
  initialConfigFromSummary,
  projectSummaryStatus,
  useSessionLiveSync,
  type UseSessionLiveSyncParams,
  type UseSessionLiveSyncResult,
} from "./useSessionLiveSync.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
  stateUpdates: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      const prev = hookHarness.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookHarness.slots[idx] = computed;
        hookHarness.stateUpdates += 1;
      }
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  return {
    ...actual,
    default: { ...actual, useState, useRef, useMemo, useCallback, useEffect },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHook(params: UseSessionLiveSyncParams): UseSessionLiveSyncResult {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = useSessionLiveSync(params);
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function unmountHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
  hookHarness.stateUpdates = 0;
  clearAllRuntimeMemoryCaches();
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const mockConfig: SessionConfigState = {
  permission_mode: "default",
  allow_full_access: true,
  current_model: "gpt-5",
  available_models: [],
  runtime_active: true,
};

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    machine_id: "m-1",
    agent_type: "agy",
    project_id: "p-1",
    project_name: "Hydra",
    project_path: "/tmp/Hydra",
    is_git_repo: true,
    session_id: "sess-1",
    title: "Session 1",
    status: "idle",
    control_mode: "native",
    last_content_seq: 0,
    last_read_seq: 0,
    has_unread: false,
    watched: false,
    last_completed_at: 1700000000,
    ...overrides,
  };
}

type MockRpcResponse = {
  type: string;
  payload?: unknown;
  error?: { code: string; message: string };
};

function makeMockClient() {
  const listeners = new Set<(frame: WireFrame) => void>();
  const rpc = vi.fn<
    (machineId: string, action: string, payload?: unknown) => Promise<MockRpcResponse>
  >(async (_machineId, action) => {
    if (action === "read_messages") {
      return { type: "rpc_response", payload: { messages: [] } };
    }
    if (action === "get_session_live_state") {
      return {
        type: "rpc_response",
        payload: {
          agent_type: "agy",
          session_id: "sess-1",
          status: "idle",
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      };
    }
    return { type: "rpc_response", payload: { ok: true } };
  });
  const subscribeEvent = vi.fn((cb: (frame: WireFrame) => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  });
  const emit = (frame: WireFrame) => {
    for (const cb of listeners) {
      cb(frame);
    }
  };
  return {
    client: { rpc, subscribeEvent } as unknown as HydraClient,
    rpc,
    subscribeEvent,
    emit,
  };
}

function makeParams(
  client: HydraClient,
  overrides: Partial<UseSessionLiveSyncParams> = {}
): UseSessionLiveSyncParams {
  const session = overrides.session ?? makeSession();
  const sessionKey =
    overrides.sessionKey ?? `${session.machine_id}:${session.agent_type}:${session.session_id}`;
  return {
    client,
    session,
    sessionKey,
    syncGeneration: 0,
    abortStateRef: { current: IDLE_ABORT_STATE },
    activeSessionKeyRef: { current: sessionKey },
    unmountedRef: { current: false },
    onSessionChanged: vi.fn(),
    onRestorePendingRewindPrompt: vi.fn(),
    onError: vi.fn(),
    t: ((key: string) => key) as UseSessionLiveSyncParams["t"],
    ...overrides,
  };
}

afterEach(() => {
  unmountHarness();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSessionLiveSync pure helpers", () => {
  it("initialConfigFromSummary is fail-closed for allow_full_access", () => {
    const cfg = initialConfigFromSummary(
      makeSession({ permission_mode: "full-access", control_mode: "native", model: "claude" })
    );
    expect(cfg).toMatchObject({
      permission_mode: "full-access",
      allow_full_access: false,
      current_model: "claude",
      runtime_active: true,
    });
  });

  it("projectSummaryStatus and computeAutoMarkReadSeq enforce active-turn guards", () => {
    expect(projectSummaryStatus("background_running")).toBe("running");
    expect(projectSummaryStatus("cancelling")).toBe("running");
    expect(projectSummaryStatus("waiting_input")).toBe("waiting_input");
    expect(projectSummaryStatus("unknown")).toBe("idle");

    const msgs: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "hi", timestamp: 1, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "hello", timestamp: 2, origin: "local" },
    ];
    expect(
      computeAutoMarkReadSeq({
        session: { has_unread: true, status: "idle", last_content_seq: 2, last_read_seq: 0 },
        summaryStatus: "idle",
        messages: msgs,
      })
    ).toBe(2);
    expect(
      computeAutoMarkReadSeq({
        session: { has_unread: true, status: "running", last_content_seq: 2, last_read_seq: 0 },
        summaryStatus: "running",
        messages: msgs,
      })
    ).toBeNull();
  });
});

describe("useSessionLiveSync", () => {
  it("hydrates live state on warm re-attach, restores pending rewind prompt, and suppresses non-terminal live state while aborting", async () => {
    const { client, rpc } = makeMockClient();
    const abortStateRef: { current: AbortState } = { current: IDLE_ABORT_STATE };
    const onRestorePendingRewindPrompt = vi.fn();

    rpc.mockImplementation(async (_mid, action) => {
      if (action === "get_session_live_state") {
        return {
          type: "rpc_response",
          payload: {
            agent_type: "agy",
            session_id: "sess-1",
            status: "running",
            live_revision: 3,
            turn_id: "turn-1",
            config: { ...mockConfig, current_model: "sonnet-4" },
            pending_interactions: [],
            live_segments: [
              {
                segment_id: "seg-1",
                status: "streaming",
                markdown: "Working on refactor...",
                updated_at: 1700000100,
              },
            ],
            available_commands: [{ name: "compact", description: "Compact context", kind: "command" }],
            queued_prompts: [
              {
                queue_id: "q-1",
                text: "Next task",
                preview: "Next task",
                created_at: 1700000101,
                state: "queued",
              },
            ],
            pending_rewind_before_seq: 5,
            pending_rewind_prompt: "Restored rewind draft",
          } satisfies SessionLiveState,
        };
      }
      return { type: "rpc_response", payload: { messages: [] } };
    });

    const params = makeParams(client, { abortStateRef, onRestorePendingRewindPrompt });
    renderHook(params);
    await flushMicrotasks();
    let state = renderHook(params);

    expect(state.liveConfig.current_model).toBe("sonnet-4");
    expect(state.effectiveStatus).toBe("running");
    expect(state.displayTail).toHaveLength(1);
    expect(state.displayTail[0].markdown).toBe("Working on refactor...");
    expect(state.availableCommands).toEqual([
      { name: "compact", description: "Compact context", kind: "command" },
    ]);
    expect(state.promptQueue.items.map((q) => q.queue_id)).toEqual(["q-1"]);
    expect(state.pendingRewind).toEqual({ beforeSeq: 5, prompt: "Restored rewind draft" });
    expect(onRestorePendingRewindPrompt).toHaveBeenCalledWith("Restored rewind draft");

    // Enter aborting state and simulate a non-terminal live-state RPC -> projection must NOT revert to running.
    abortStateRef.current = beginAbortState(params.sessionKey, 0);
    state.updateProjection((prev) => ({ ...prev, status: "cancelling", liveSegments: [] }));
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("cancelling");

    await state.loadLiveState();
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("cancelling");
    expect(state.displayTail).toHaveLength(0);

    // Terminal live-state RPC (idle) MUST apply even while aborting.
    rpc.mockImplementation(async (_mid, action) => {
      if (action === "get_session_live_state") {
        return {
          type: "rpc_response",
          payload: {
            agent_type: "agy",
            session_id: "sess-1",
            status: "idle",
            live_revision: 4,
            config: mockConfig,
            pending_interactions: [],
          } satisfies SessionLiveState,
        };
      }
      return { type: "rpc_response", payload: { messages: [] } };
    });

    await state.loadLiveState();
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("idle");
  });

  it("handles WS live events, filters stale sessions, and applies abort suppression rules", async () => {
    const { client, emit } = makeMockClient();
    const abortStateRef: { current: AbortState } = { current: IDLE_ABORT_STATE };
    const params = makeParams(client, { abortStateRef });

    renderHook(params);
    await flushMicrotasks();
    let state = renderHook(params);

    // Stale-session events must be ignored completely.
    emit({
      type: "event",
      action: "session.live_update",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "other-sess",
        live_revision: 1,
        status: "running",
        live_segments: [
          { segment_id: "seg-other", status: "streaming", markdown: "Wrong session", updated_at: 10 },
        ],
      },
    });
    emit({
      type: "event",
      action: EventSessionQueueUpdated,
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "other-sess",
        queued_prompts: [
          { queue_id: "q-other", text: "nope", preview: "nope", created_at: 10, state: "queued" },
        ],
      },
    });
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("idle");
    expect(state.displayTail).toHaveLength(0);
    expect(state.promptQueue.items).toHaveLength(0);

    // Matching live_update, interaction_requested, interaction_resolved, and queue_updated apply cleanly.
    emit({
      type: "event",
      action: "session.live_update",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        live_revision: 1,
        status: "running",
        live_segments: [
          { segment_id: "seg-a", status: "streaming", markdown: "Streaming hello", updated_at: 20 },
        ],
        available_commands: [{ name: "plan", description: "Plan mode", kind: "command" }],
      },
    });
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("running");
    expect(state.displayTail[0]?.markdown).toBe("Streaming hello");
    expect(state.availableCommands).toEqual([{ name: "plan", description: "Plan mode", kind: "command" }]);

    emit({
      type: "event",
      action: "session.interaction_requested",
      machine_id: "m-1",
      payload: {
        interaction_id: "int-1",
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        kind: "approval",
        title: "Run tests?",
        options: [{ id: "allow", label: "Allow", scope: "once", style: "primary" }],
        created_at: 21,
        live_revision: 2,
        status: "waiting_input",
      },
    });
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("waiting_input");
    expect(state.pendingInteractions).toHaveLength(1);

    emit({
      type: "event",
      action: "session.interaction_resolved",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        interaction_id: "int-1",
        live_revision: 3,
        status: "running",
      },
    });
    emit({
      type: "event",
      action: EventSessionQueueUpdated,
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        queued_prompts: [
          { queue_id: "q-live", text: "Follow up", preview: "Follow up", created_at: 22, state: "queued" },
        ],
        queue_paused: false,
      },
    });
    state = renderHook(params);
    expect(state.pendingInteractions).toHaveLength(0);
    expect(state.effectiveStatus).toBe("running");
    expect(state.promptQueue.items.map((q) => q.queue_id)).toEqual(["q-live"]);

    // While aborting, interaction_requested and non-terminal live_segments are suppressed,
    // while available_commands and terminal idle updates still pass through.
    abortStateRef.current = beginAbortState(params.sessionKey, 0);
    state.updateProjection((prev) => ({ ...prev, status: "cancelling", liveSegments: [] }));
    state = renderHook(params);

    emit({
      type: "event",
      action: "session.interaction_requested",
      machine_id: "m-1",
      payload: {
        interaction_id: "int-suppressed",
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        kind: "approval",
        title: "Should be suppressed",
        options: [],
        created_at: 25,
        live_revision: 4,
        status: "waiting_input",
      },
    });
    emit({
      type: "event",
      action: "session.live_update",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        live_revision: 5,
        status: "running",
        live_segments: [
          { segment_id: "seg-suppressed", status: "streaming", markdown: "Suppressed", updated_at: 26 },
        ],
        available_commands: [{ name: "reset", description: "Reset", kind: "command" }],
      },
    });
    state = renderHook(params);
    expect(state.pendingInteractions).toHaveLength(0);
    expect(state.displayTail).toHaveLength(0);
    expect(state.effectiveStatus).toBe("cancelling");
    expect(state.availableCommands).toEqual([{ name: "reset", description: "Reset", kind: "command" }]);

    emit({
      type: "event",
      action: "session.live_update",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-1",
        live_revision: 6,
        status: "idle",
        reset_stream: true,
      },
    });
    state = renderHook(params);
    expect(state.effectiveStatus).toBe("idle");
  });

  it("gates out-of-order loadMessages responses, retries transient failures once, and cleans up on session switch", async () => {
    vi.useFakeTimers();
    const { client, rpc } = makeMockClient();
    const onError = vi.fn();
    const req1 = createDeferred<{ type: string; payload?: { messages: ContentMessage[] }; error?: { code: string; message: string } }>();
    const req2 = createDeferred<{ type: string; payload?: { messages: ContentMessage[] }; error?: { code: string; message: string } }>();
    let readCallCount = 0;

    rpc.mockImplementation(async (_mid, action) => {
      if (action === "read_messages") {
        readCallCount += 1;
        if (readCallCount === 1) return req1.promise;
        if (readCallCount === 2) return req2.promise;
        if (readCallCount === 3) {
          return { type: "rpc_response", error: { code: "ERR_INTERNAL", message: "transient" } };
        }
        if (readCallCount === 4) {
          return {
            type: "rpc_response",
            payload: {
              messages: [{ seq: 3, role: "assistant", markdown: "Recovered", timestamp: 30, origin: "local" }],
            },
          };
        }
        return { type: "rpc_response", error: { code: "ERR_INTERNAL", message: "before switch" } };
      }
      return {
        type: "rpc_response",
        payload: {
          agent_type: "agy",
          session_id: "sess-1",
          status: "idle",
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      };
    });

    const params = makeParams(client, { onError });
    let state = renderHook(params);
    expect(readCallCount).toBe(1);

    // Start a newer loadMessages before req1 settles.
    const secondLoad = state.loadMessages();
    expect(readCallCount).toBe(2);

    req2.resolve({
      type: "rpc_response",
      payload: {
        messages: [{ seq: 2, role: "assistant", markdown: "Newer", timestamp: 20, origin: "local" }],
      },
    });
    await secondLoad;
    req1.resolve({
      type: "rpc_response",
      payload: {
        messages: [{ seq: 1, role: "assistant", markdown: "Stale", timestamp: 10, origin: "local" }],
      },
    });
    await flushMicrotasks();
    state = renderHook(params);
    expect(state.messages.map((m) => m.markdown)).toEqual(["Newer"]);

    // Transient error schedules a 1500ms retry that succeeds.
    await state.loadMessages();
    expect(onError).toHaveBeenCalledWith("ERR_INTERNAL: transient");
    expect(readCallCount).toBe(3);

    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    state = renderHook(params);
    expect(readCallCount).toBe(4);
    expect(state.messages.map((m) => m.markdown)).toEqual(["Recovered"]);
    expect(onError).toHaveBeenLastCalledWith("");

    // Schedule another retry, then switch sessionKey before 1500ms -> old retry must be cancelled.
    await state.loadMessages();
    expect(readCallCount).toBe(5);
    const nextSession = makeSession({ session_id: "sess-2" });
    const nextKey = "m-1:agy:sess-2";
    params.activeSessionKeyRef.current = nextKey;
    const nextParams = makeParams(client, {
      session: nextSession,
      sessionKey: nextKey,
      activeSessionKeyRef: params.activeSessionKeyRef,
      onError,
    });
    renderHook(nextParams);
    state = renderHook(nextParams);
    expect(state.messages).toEqual([]);
    expect(state.loadingMessages).toBe(true);
    const callsAfterSwitch = readCallCount;
    await vi.advanceTimersByTimeAsync(1499);
    expect(readCallCount).toBe(callsAfterSwitch);
  });

  it("deduplicates auto mark_read while in-flight and after completion", async () => {
    const { client, rpc } = makeMockClient();
    const onSessionChanged = vi.fn();
    const markDeferred = createDeferred<{ type: string; payload: { ok: boolean } }>();
    const unreadMessages: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "Question", timestamp: 10, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "Answer", timestamp: 11, origin: "local" },
    ];

    rpc.mockImplementation(async (_mid, action) => {
      if (action === "read_messages") {
        return { type: "rpc_response", payload: { messages: unreadMessages } };
      }
      if (action === "mark_read") {
        return markDeferred.promise;
      }
      return {
        type: "rpc_response",
        payload: {
          agent_type: "agy",
          session_id: "sess-1",
          status: "idle",
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      };
    });

    const params = makeParams(client, {
      session: makeSession({
        status: "idle",
        has_unread: true,
        last_content_seq: 2,
        last_read_seq: 0,
        content_hash: "h-1",
      }),
      onSessionChanged,
    });

    renderHook(params);
    await flushMicrotasks();
    // Re-render to observe loaded messages and trigger auto mark_read effect.
    renderHook(params);
    await flushMicrotasks();

    const markCalls = () => rpc.mock.calls.filter(([, action]) => action === "mark_read");
    expect(markCalls()).toHaveLength(1);
    expect(markCalls()[0][2]).toEqual({ agent: "agy", session_id: "sess-1", seq: 2 });

    // Re-render while mark_read is still in flight -> must not issue duplicate RPC.
    renderHook(params);
    await flushMicrotasks();
    expect(markCalls()).toHaveLength(1);

    // Resolve mark_read -> onSessionChanged fires once; subsequent render still deduplicates.
    markDeferred.resolve({ type: "rpc_response", payload: { ok: true } });
    await flushMicrotasks();
    expect(onSessionChanged).toHaveBeenCalledTimes(1);

    renderHook(params);
    await flushMicrotasks();
    expect(markCalls()).toHaveLength(1);
  });

  it("optimistically dismisses terminal errors and rolls back on RPC failure", async () => {
    const { client, rpc } = makeMockClient();
    const onError = vi.fn();
    const onSessionChanged = vi.fn();
    const dismissDeferred = createDeferred<{
      type: string;
      payload?: { ok: boolean };
      error?: { code: string; message: string };
    }>();

    rpc.mockImplementation(async (_mid, action) => {
      if (action === ActionDismissError) {
        return dismissDeferred.promise;
      }
      if (action === "read_messages") {
        return { type: "rpc_response", payload: { messages: [] } };
      }
      return {
        type: "rpc_response",
        payload: {
          agent_type: "agy",
          session_id: "sess-1",
          status: "error",
          last_error: "API EOF",
          last_error_at: 1700000500,
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      };
    });

    const params = makeParams(client, {
      session: makeSession({
        status: "error",
        last_error: "API EOF",
        last_error_at: 1700000500,
      }),
      onError,
      onSessionChanged,
    });

    renderHook(params);
    await flushMicrotasks();
    let state = renderHook(params);
    expect(state.showTerminalError).toBe(true);
    expect(state.effectiveErrorMsg).toBe("API EOF");

    // Start dismiss -> optimistically hidden & busy while RPC is pending.
    const dismissPromise = state.handleDismissError();
    state = renderHook(params);
    expect(state.showTerminalError).toBe(false);
    expect(state.dismissBusy).toBe(true);

    // RPC fails -> rolls back dismissedErrorKey and projection, reports error.
    dismissDeferred.resolve({
      type: "rpc_response",
      error: { code: "ERR_DISMISS", message: "permission denied" },
    });
    await dismissPromise;
    state = renderHook(params);
    expect(state.showTerminalError).toBe(true);
    expect(state.dismissBusy).toBe(false);
    expect(onError).toHaveBeenCalledWith("ERR_DISMISS: permission denied");
    expect(onSessionChanged).not.toHaveBeenCalled();

    // Retry with succeeding RPC -> stays dismissed and notifies onSessionChanged.
    rpc.mockImplementation(async (_mid, action) => {
      if (action === ActionDismissError) {
        return { type: "rpc_response", payload: { ok: true } };
      }
      return { type: "rpc_response", payload: { messages: [] } };
    });
    await state.handleDismissError();
    state = renderHook(params);
    expect(state.showTerminalError).toBe(false);
    expect(state.dismissBusy).toBe(false);
    expect(onSessionChanged).toHaveBeenCalledTimes(1);
  });

  it("initialConfigFromSummary preserves all 4 permission modes", () => {
    const base: SessionSummary = {
      machine_id: "m1",
      agent_type: "agy",
      session_id: "s1",
      project_id: "p1",
      project_path: "/proj",
      project_name: "proj",
      is_git_repo: true,
      title: "t",
      status: "idle",
      control_mode: "native",
      watched: false,
      has_unread: false,
      last_content_seq: 0,
      last_read_seq: 0,
    };

    expect(initialConfigFromSummary({ ...base, permission_mode: "read-only" }).permission_mode).toBe(
      "read-only"
    );
    expect(initialConfigFromSummary({ ...base, permission_mode: "default" }).permission_mode).toBe(
      "default"
    );
    expect(
      initialConfigFromSummary({ ...base, permission_mode: "workspace-write" }).permission_mode
    ).toBe("workspace-write");
    expect(
      initialConfigFromSummary({ ...base, permission_mode: "full-access" }).permission_mode
    ).toBe("full-access");
  });

  it("causes 0 state updates over 10s of healthy running idle time and rAF-batches rapid streaming live_update chunks", async () => {
    vi.useFakeTimers();
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(performance.now()));
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const { client, emit } = makeMockClient();
    const params = makeParams(client, {
      session: makeSession({ status: "running" }),
    });

    renderHook(params);
    await flushMicrotasks();
    renderHook(params);

    // Zero 1s nowSec timer updates during 10 seconds of healthy running state.
    hookHarness.stateUpdates = 0;
    vi.advanceTimersByTime(10_000);
    expect(hookHarness.stateUpdates).toBe(0);

    // Multiple streaming session.live_update chunks within one frame coalesce into 1 liveSegments update.
    for (let i = 1; i <= 5; i++) {
      emit({
        type: "event",
        machine_id: "m-1",
        action: "session.live_update",
        payload: {
          agent_type: "agy",
          session_id: "sess-1",
          status: "running",
          live_revision: i,
          live_segments: [
            {
              segment_id: "seg-1",
              status: "streaming",
              markdown: `chunk-${i}`,
              updated_at: 1_700_000_000 + i,
            },
          ],
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      });
    }
    // Not flushed yet until the rAF tick fires.
    expect(rafQueue.length).toBe(1);
    const updatesBeforeRaf = hookHarness.stateUpdates;
    rafQueue.shift()?.();
    expect(hookHarness.stateUpdates - updatesBeforeRaf).toBeGreaterThanOrEqual(1);

    const state = renderHook(params);
    expect(state.projection.segments[0]?.markdown).toBe("chunk-5");

    vi.unstubAllGlobals();
  });

  it("suppresses auto mark_read while keep-alive tab is hidden and marks read once when returning visible", async () => {
    const { client, rpc } = makeMockClient();
    const msgs: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "hello", timestamp: 1, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "world", timestamp: 2, origin: "local" },
      { seq: 3, role: "user", markdown: "follow up", timestamp: 3, origin: "remote" },
      { seq: 4, role: "assistant", markdown: "background reply", timestamp: 4, origin: "local" },
    ];
    rpc.mockImplementation(async (_mid, action) => {
      if (action === "read_messages") {
        return { type: "rpc_response", payload: { messages: msgs } };
      }
      if (action === "get_session_live_state") {
        return {
          type: "rpc_response",
          payload: {
            agent_type: "agy",
            session_id: "sess-1",
            status: "idle",
            config: mockConfig,
            pending_interactions: [],
          } satisfies SessionLiveState,
        };
      }
      return { type: "rpc_response", payload: { ok: true } };
    });

    const unreadSession = makeSession({
      status: "idle",
      has_unread: true,
      last_content_seq: 4,
      last_read_seq: 2,
      content_hash: "hash-4",
    });

    // Render hidden keep-alive tab: messages load, but mark_read MUST NOT fire.
    const hiddenParams = makeParams(client, {
      session: unreadSession,
      isVisible: false,
    });
    renderHook(hiddenParams);
    await flushMicrotasks();
    renderHook(hiddenParams);
    await flushMicrotasks();

    const markReadCallsWhileHidden = rpc.mock.calls.filter(([, action]) => action === "mark_read");
    expect(markReadCallsWhileHidden).toHaveLength(0);

    // Switch tab back to visible: mark_read fires immediately once with seq=4.
    const visibleParams = { ...hiddenParams, isVisible: true };
    renderHook(visibleParams);
    await flushMicrotasks();

    const markReadCallsAfterReturn = rpc.mock.calls.filter(([, action]) => action === "mark_read");
    expect(markReadCallsAfterReturn).toHaveLength(1);
    expect(markReadCallsAfterReturn[0]?.[2]).toMatchObject({
      agent: "agy",
      session_id: "sess-1",
      seq: 4,
    });
  });

  it("prevents #805 first-paint starvation when a 2nd read_messages fires before the 1st resolves", async () => {
    const { client, rpc } = makeMockClient();
    const firstRead = createDeferred<MockRpcResponse>();
    const secondRead = createDeferred<MockRpcResponse>();
    let readCount = 0;

    rpc.mockImplementation(async (_mid, action) => {
      if (action === "read_messages") {
        readCount += 1;
        return readCount === 1 ? firstRead.promise : secondRead.promise;
      }
      if (action === "get_session_live_state") {
        return {
          type: "rpc_response",
          payload: {
            agent_type: "agy",
            session_id: "sess-805",
            status: "running",
            config: mockConfig,
            pending_interactions: [],
          } satisfies SessionLiveState,
        };
      }
      return { type: "rpc_response", payload: { ok: true } };
    });

    const baseSession = makeSession({
      session_id: "sess-805",
      status: "running",
      last_completed_at: 1700000100,
    });
    const params1 = makeParams(client, { session: baseSession });

    // Initial mount starts read_messages #1.
    let state = renderHook(params1);
    expect(state.loadingMessages).toBe(true);
    expect(readCount).toBe(1);

    // Before #1 resolves, last_completed_at changes and triggers read_messages #2 (older bug #805).
    const params2 = makeParams(client, {
      session: { ...baseSession, last_completed_at: 1700000200 },
    });
    state = renderHook(params2);
    expect(readCount).toBe(2);
    expect(state.loadingMessages).toBe(true);

    // First response arrives while #2 is still in flight -> MUST immediately paint & clear loadingMessages!
    const firstMsgs: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "Fix #805", timestamp: 10, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "Working on it", timestamp: 11, origin: "local" },
    ];
    firstRead.resolve({ type: "rpc_response", payload: { messages: firstMsgs } });
    await flushMicrotasks();

    state = renderHook(params2);
    expect(state.loadingMessages).toBe(false);
    expect(state.messages).toEqual(firstMsgs);

    // When #2 arrives later with newer messages, it cleanly supersedes #1.
    const secondMsgs: ContentMessage[] = [
      ...firstMsgs,
      { seq: 3, role: "assistant", markdown: "Done!", timestamp: 12, origin: "local" },
    ];
    secondRead.resolve({ type: "rpc_response", payload: { messages: secondMsgs } });
    await flushMicrotasks();

    state = renderHook(params2);
    expect(state.loadingMessages).toBe(false);
    expect(state.messages).toEqual(secondMsgs);
  });

  it("renders cached session messages in 0ms on remount and reconciles shorter rewind lists", async () => {
    const { client, rpc } = makeMockClient();
    const initialMsgs: ContentMessage[] = [
      { seq: 1, role: "user", markdown: "Hello", timestamp: 10, origin: "remote" },
      { seq: 2, role: "assistant", markdown: "Hi", timestamp: 11, origin: "local" },
      { seq: 3, role: "user", markdown: "Rewind target", timestamp: 12, origin: "remote" },
    ];
    sessionMessagesCache.setSessionMessages("m-1:agy:sess-cached", initialMsgs, "m-1");

    const rewoundMsgs: ContentMessage[] = [initialMsgs[0]!];
    const readDeferred = createDeferred<MockRpcResponse>();
    rpc.mockImplementation(async (_mid, action) => {
      if (action === "read_messages") {
        return readDeferred.promise;
      }
      return {
        type: "rpc_response",
        payload: {
          agent_type: "agy",
          session_id: "sess-cached",
          status: "idle",
          config: mockConfig,
          pending_interactions: [],
        } satisfies SessionLiveState,
      };
    });

    const params = makeParams(client, {
      session: makeSession({ session_id: "sess-cached" }),
    });
    // First render hits RAM cache immediately: 0ms paint, no loading spinner.
    let state = renderHook(params);
    expect(state.loadingMessages).toBe(false);
    expect(state.messages).toEqual(initialMsgs);

    // Background silent fetch returns shorter rewound list -> replaces cleanly & updates cache.
    readDeferred.resolve({ type: "rpc_response", payload: { messages: rewoundMsgs } });
    await flushMicrotasks();

    state = renderHook(params);
    expect(state.messages).toEqual(rewoundMsgs);
    expect(sessionMessagesCache.getSessionMessages("m-1:agy:sess-cached")?.messages).toEqual(
      rewoundMsgs
    );
  });

  it("skips read_messages and live state RPCs while machineOnline is false and resumes on reconnect", async () => {
    const { client, rpc } = makeMockClient();
    const session = makeSession({ session_id: "sess-offline-guard" });

    // Initial render while machine is offline / removed: zero RPCs fired.
    const offlineParams = makeParams(client, {
      session,
      machineOnline: false,
      syncGeneration: 1,
    });
    renderHook(offlineParams);
    await flushMicrotasks();
    expect(rpc).not.toHaveBeenCalled();

    // Sync generation bumps while still offline: still zero doomed 503 RPCs.
    renderHook({ ...offlineParams, syncGeneration: 2 });
    await flushMicrotasks();
    expect(rpc).not.toHaveBeenCalled();

    // Machine returns online: immediately loads live state + messages.
    renderHook({ ...offlineParams, machineOnline: true, syncGeneration: 3 });
    await flushMicrotasks();
    const actions = rpc.mock.calls.map((c) => c[1]);
    expect(actions).toContain("read_messages");
    expect(actions).toContain("get_session_live_state");
  });

  it("cancels pending retry timer on offline and refetches on reconnect even with identical syncGeneration", async () => {
    vi.useFakeTimers();
    try {
      const { client, rpc } = makeMockClient();
      let readCalls = 0;
      rpc.mockImplementation(async (_mid, action) => {
        if (action === "read_messages") {
          readCalls += 1;
          if (readCalls === 1) {
            return {
              type: "rpc_response",
              error: { code: "ERR_INTERNAL", message: "transient error" },
            };
          }
          return {
            type: "rpc_response",
            payload: {
              messages: [
                { seq: 1, role: "assistant", markdown: "Recovered", timestamp: 20, origin: "local" },
              ] satisfies ContentMessage[],
            },
          };
        }
        return {
          type: "rpc_response",
          payload: {
            agent_type: "agy",
            session_id: "sess-retry-offline",
            status: "idle",
            config: mockConfig,
            pending_interactions: [],
          } satisfies SessionLiveState,
        };
      });

      const session = makeSession({ session_id: "sess-retry-offline" });
      const baseParams = makeParams(client, {
        session,
        machineOnline: true,
        syncGeneration: 7,
      });

      // 1. First load fails and schedules the 1500ms retry timer.
      renderHook(baseParams);
      await flushMicrotasks();
      expect(readCalls).toBe(1);

      // 2. Machine goes offline -> pending retry timer must be cancelled immediately.
      renderHook({ ...baseParams, machineOnline: false });
      await vi.advanceTimersByTimeAsync(2000);
      expect(readCalls).toBe(1);

      // 3. Machine reconnects with the EXACT SAME syncGeneration (7) -> must refetch!
      renderHook({ ...baseParams, machineOnline: true });
      await flushMicrotasks();
      expect(readCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps displayTail and liveActivity referentially stable across repeated thinking live_update frames", async () => {
    const { client, emit } = makeMockClient();
    const session = makeSession({ session_id: "sess-think-stable", status: "running" });
    const params = makeParams(client, { session });

    let state = renderHook(params);
    await flushMicrotasks();
    state = renderHook(params);

    // Emit initial thinking event.
    emit({
      type: "event",
      machine_id: "m-1",
      action: "session.live_update",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        session_id: "sess-think-stable",
        live_revision: 1,
        status: "running",
        turn_id: "t-think",
        activity: { phase: "thinking", label: "Thinking...", updated_at: 1700000100 },
      },
    });
    await flushMicrotasks();
    state = renderHook(params);

    const baselineTail = state.displayTail;
    const baselineActivity = state.liveActivity;
    expect(baselineTail).toHaveLength(0);
    expect(baselineActivity?.phase).toBe("thinking");

    // 10 consecutive thinking updates with advancing live_revision & updated_at must NOT churn
    // displayTail or liveActivity references (preventing React.memo invalidation and scroll flicker).
    for (let rev = 2; rev <= 11; rev += 1) {
      emit({
        type: "event",
        machine_id: "m-1",
        action: "session.live_update",
        payload: {
          machine_id: "m-1",
          agent_type: "agy",
          session_id: "sess-think-stable",
          live_revision: rev,
          status: "running",
          turn_id: "t-think",
          activity: { phase: "thinking", label: "Thinking...", updated_at: 1700000100 + rev },
        },
      });
      await flushMicrotasks();
      state = renderHook(params);
      expect(state.projection.liveRevision).toBe(rev);
      expect(state.displayTail).toBe(baselineTail);
      expect(state.liveActivity).toBe(baselineActivity);
    }
  });
});
