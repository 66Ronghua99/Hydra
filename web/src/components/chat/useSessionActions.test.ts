import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCancelQueuedPrompt,
  ActionInsertQueuedPrompt,
  ActionRenameSession,
  type ContentMessage,
  type HydraClient,
  type MachineInfo,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  ABORT_SAFETY_TIMEOUT_MS,
  IDLE_ABORT_STATE,
  isAbortingSession,
  type AbortState,
} from "../../utils/abortControl.js";
import {
  createInitialLiveProjectionState,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import {
  useSessionActions,
  type UseSessionActionsParams,
  type UseSessionActionsResult,
} from "./useSessionActions.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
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

function renderHook(params: UseSessionActionsParams): UseSessionActionsResult {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = useSessionActions(params);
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

type MockRpcResponse = {
  type: string;
  payload?: unknown;
  error?: { code: string; message: string };
};

const defaultConfig: SessionConfigState = {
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
    last_content_seq: 2,
    last_read_seq: 2,
    last_user_seq: 1,
    has_unread: false,
    watched: false,
    last_completed_at: 1700000000,
    ...overrides,
  };
}

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machine_id: "m-1",
    name: "dev-mac",
    os: "darwin",
    arch: "arm64",
    online: true,
    mode: "control",
    last_seen_at: 1700000000,
    ...overrides,
  };
}

function makeHarness(overrides: Partial<UseSessionActionsParams> = {}) {
  const rpc = vi.fn<
    (machineId: string, action: string, payload?: unknown) => Promise<MockRpcResponse>
  >(async () => ({ type: "rpc_response", payload: { ok: true } }));
  const client = { rpc } as unknown as HydraClient;

  let unlocked = true;
  const signWriteEnvelope = vi.fn(
    async (machineId: string, action: string, payload: Record<string, unknown>) => ({
      signed: true,
      machineId,
      action,
      payload,
    })
  );
  const vault = {
    isUnlocked: vi.fn(() => unlocked),
    signWriteEnvelope,
  } as unknown as VaultKeyManager;

  const session = overrides.session ?? makeSession();
  const sessionKey = overrides.sessionKey ?? `${session.machine_id}:${session.agent_type}:${session.session_id}`;
  let errValue = "";
  const setErr = vi.fn((next: string | ((prev: string) => string)) => {
    errValue = typeof next === "function" ? next(errValue) : next;
  });
  let inputValue = overrides.input ?? "";
  const setInput = vi.fn((next: string | ((prev: string) => string)) => {
    inputValue = typeof next === "function" ? next(inputValue) : next;
  });
  let liveConfigValue = overrides.liveConfig ?? defaultConfig;
  const setLiveConfig = vi.fn(
    (next: SessionConfigState | ((prev: SessionConfigState) => SessionConfigState)) => {
      liveConfigValue = typeof next === "function" ? next(liveConfigValue) : next;
    }
  );
  let pendingRewindValue = overrides.pendingRewind ?? null;
  const setPendingRewind = vi.fn(
    (
      next:
        | { beforeSeq: number; prompt: string }
        | null
        | ((
            prev: { beforeSeq: number; prompt: string } | null
          ) => { beforeSeq: number; prompt: string } | null)
    ) => {
      pendingRewindValue = typeof next === "function" ? next(pendingRewindValue) : next;
    }
  );
  let projectionState: LiveProjectionState = createInitialLiveProjectionState("idle");
  const updateProjection = vi.fn(
    (updater: (prev: LiveProjectionState) => LiveProjectionState) => {
      projectionState = updater(projectionState);
    }
  );

  const abortStateRef = overrides.abortStateRef ?? { current: IDLE_ABORT_STATE as AbortState };
  const activeSessionKeyRef = overrides.activeSessionKeyRef ?? { current: sessionKey };
  const unmountedRef = overrides.unmountedRef ?? { current: false };
  const messagesRef = overrides.messagesRef ?? { current: [] as ContentMessage[] };
  const attachedImagesRef = overrides.attachedImagesRef ?? { current: [] };
  const attachedFilesRef = overrides.attachedFilesRef ?? { current: [] };
  const textareaRef = overrides.textareaRef ?? { current: null };

  const tryExecuteControlSlashCommand = vi.fn(async () => false);
  const clearSentDraft = vi.fn();
  const markOwnSendScroll = vi.fn();
  const beginQueueMutationSync = vi.fn(() => ({
    kind: "mutation" as const,
    syncGen: 1,
    mutationSeq: 1,
  }));
  const commitSendPromptQueueMutation = vi.fn();
  const commitQueueActionMutation = vi.fn();
  const appendOptimisticUserMessageForSend = vi.fn();
  const clearOptimisticUserMessages = vi.fn();
  const clearDismissedError = vi.fn();
  const markSignalNow = vi.fn();
  const loadMessages = vi.fn(async () => {});
  const loadLiveState = vi.fn(async () => {});
  const onRequestUnlock = vi.fn();
  const onSessionChanged = vi.fn();
  const onSessionRebound = vi.fn();
  const onSessionRenamed = vi.fn();
  const onSelectSession = vi.fn();
  const onCloseTmux = vi.fn();
  const t = ((key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key) as UseSessionActionsParams["t"];

  const baseParams: UseSessionActionsParams = {
    client,
    vault,
    session,
    sessionKey,
    machine: makeMachine(),
    liveConfig: liveConfigValue,
    setLiveConfig,
    isActiveTurn: false,
    messagesRef,
    pendingRewind: pendingRewindValue,
    setPendingRewind,
    abortStateRef,
    activeSessionKeyRef,
    unmountedRef,
    input: inputValue,
    setInput,
    attachedImagesRef,
    attachedFilesRef,
    textareaRef,
    composerDisabled: false,
    customSendSupportsAttachments: false,
    tryExecuteControlSlashCommand,
    clearSentDraft,
    markOwnSendScroll,
    beginQueueMutationSync,
    commitSendPromptQueueMutation,
    commitQueueActionMutation,
    appendOptimisticUserMessageForSend,
    clearOptimisticUserMessages,
    updateProjection,
    clearDismissedError,
    markSignalNow,
    loadMessages,
    loadLiveState,
    setErr,
    onRequestUnlock,
    onSessionChanged,
    onSessionRebound,
    onSessionRenamed,
    onSelectSession,
    onCloseTmux,
    t,
    ...overrides,
  };

  const render = (nextOverrides: Partial<UseSessionActionsParams> = {}) => {
    const merged: UseSessionActionsParams = {
      ...baseParams,
      input: inputValue,
      liveConfig: liveConfigValue,
      pendingRewind: pendingRewindValue,
      ...nextOverrides,
    };
    activeSessionKeyRef.current = merged.sessionKey;
    return renderHook(merged);
  };

  return {
    render,
    setUnlocked(val: boolean) {
      unlocked = val;
    },
    getErr: () => errValue,
    getInput: () => inputValue,
    setInputValue: (val: string) => {
      inputValue = val;
    },
    getLiveConfig: () => liveConfigValue,
    getPendingRewind: () => pendingRewindValue,
    getProjection: () => projectionState,
    rpc,
    signWriteEnvelope,
    abortStateRef,
    activeSessionKeyRef,
    unmountedRef,
    messagesRef,
    attachedImagesRef,
    attachedFilesRef,
    textareaRef,
    tryExecuteControlSlashCommand,
    clearSentDraft,
    markOwnSendScroll,
    beginQueueMutationSync,
    commitSendPromptQueueMutation,
    commitQueueActionMutation,
    appendOptimisticUserMessageForSend,
    clearOptimisticUserMessages,
    updateProjection,
    clearDismissedError,
    markSignalNow,
    loadMessages,
    loadLiveState,
    setErr,
    setInput,
    setPendingRewind,
    onRequestUnlock,
    onSessionChanged,
    onSessionRebound,
    onSessionRenamed,
    onSelectSession,
    onCloseTmux,
  };
}

afterEach(() => {
  unmountHarness();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSessionActions", () => {
  describe("vault unlock guards & signed write envelopes", () => {
    it("requests unlock and never signs or sends write RPCs when vault is locked", async () => {
      const h = makeHarness();
      h.setUnlocked(false);
      let actions = h.render();

      actions.setRewindTarget({
        seq: 3,
        role: "user",
        markdown: "earlier prompt",
        timestamp: 1700000100,
        origin: "local",
      });
      actions.setUndoRestoreCheckpointId("ckpt-1");
      actions = h.render();

      expect(await actions.updateSessionConfig({ model: "gpt-5" })).toBe(false);
      await actions.takeoverNative();
      await actions.respondToInteraction({ interaction_id: "int-1", decision: "approve" });
      expect(await actions.handleRenameSession("New Title")).toBe(false);
      await actions.sendPrompt("hello");
      await actions.insertQueuedPrompt("q-1");
      await actions.cancelQueuedPrompt("q-1");
      await actions.confirmRewind({ rewindConversation: true, restoreWorkspace: false });
      await actions.cancelPendingRewind();
      await actions.undoWorkspaceRestore();
      expect(await actions.forkFrom(2)).toBe(false);
      await actions.abortRun();

      expect(h.onRequestUnlock).toHaveBeenCalledTimes(12);
      expect(h.signWriteEnvelope).not.toHaveBeenCalled();
      expect(h.rpc).not.toHaveBeenCalled();
    });

    it("signs write envelopes for set_session_config, takeover_native, respond_interaction, and fork_session", async () => {
      const h = makeHarness();
      const updatedCfg: SessionConfigState = {
        ...defaultConfig,
        current_model: "claude-opus",
        current_effort: "high",
      };
      const forkedSummary = makeSession({ session_id: "sess-fork", title: "Forked" });
      h.rpc.mockImplementation(async (_m, action) => {
        if (action === "set_session_config") {
          return { type: "rpc_response", payload: updatedCfg };
        }
        if (action === "fork_session") {
          return { type: "rpc_response", payload: { summary: forkedSummary } };
        }
        return { type: "rpc_response", payload: { ok: true } };
      });

      const actions = h.render();

      const cfgOk = await actions.updateSessionConfig({
        permission_mode: "workspace-write",
        model: "claude-opus",
        effort: "high",
        agent_mode: "plan",
      });
      expect(cfgOk).toBe(true);
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "set_session_config", {
        agent: "agy",
        session_id: "sess-1",
        project_path: "/tmp/Hydra",
        permission_mode: "workspace-write",
        model: "claude-opus",
        effort: "high",
        agent_mode: "plan",
      });
      expect(h.getLiveConfig()).toEqual(updatedCfg);

      await actions.takeoverNative();
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "takeover_native", {
        agent: "agy",
        session_id: "sess-1",
        project_path: "/tmp/Hydra",
      });
      expect(h.onCloseTmux).toHaveBeenCalledTimes(1);
      expect(h.loadLiveState).toHaveBeenCalledTimes(1);

      await actions.respondToInteraction({
        interaction_id: "int-42",
        decision: "allow",
        answers: { q1: ["yes"] },
        custom_texts: { q1: "custom" },
      });
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "respond_interaction", {
        agent: "agy",
        session_id: "sess-1",
        interaction_id: "int-42",
        decision: "allow",
        answers: { q1: ["yes"] },
        custom_texts: { q1: "custom" },
      });
      expect(h.updateProjection).toHaveBeenCalledTimes(1);

      const forkOk = await actions.forkFrom(4);
      expect(forkOk).toBe(true);
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "fork_session", {
        agent: "agy",
        session_id: "sess-1",
        at_seq: 4,
      });
      expect(h.onSelectSession).toHaveBeenCalledWith(forkedSummary);
    });
  });

  describe("offline, readonly, and stale-session guards", () => {
    it("blocks offline actions with machineOffline error and disables queue actions when readonly", async () => {
      const hOffline = makeHarness({ machine: makeMachine({ online: false }) });
      const offlineActions = hOffline.render();
      expect(offlineActions.machineOffline).toBe(true);
      expect(offlineActions.queueActionsDisabled).toBe(true);
      expect(offlineActions.queueDisabledReason).toBe("chat.view.machineOffline");

      expect(await offlineActions.toggleWatch()).toBe(false);
      expect(hOffline.getErr()).toBe("chat.view.machineOffline");
      expect(await offlineActions.updateSessionConfig({ model: "gpt-5" })).toBe(false);
      expect(await offlineActions.handleRenameSession("Renamed")).toBe(false);
      await offlineActions.sendPrompt("hello");
      await offlineActions.insertQueuedPrompt("q-1");
      expect(hOffline.rpc).not.toHaveBeenCalled();

      unmountHarness();

      const hRo = makeHarness({ machine: makeMachine({ online: true, mode: "readonly" }) });
      const roActions = hRo.render();
      expect(roActions.machineReadOnly).toBe(true);
      expect(roActions.queueActionsDisabled).toBe(true);
      expect(roActions.queueDisabledReason).toBe("chat.view.machineReadOnly");

      await roActions.sendPrompt("blocked in readonly");
      await roActions.cancelQueuedPrompt("q-1");
      expect(hRo.rpc).not.toHaveBeenCalled();
    });

    it("ignores stale RPC completions after switching to another session", async () => {
      const h = makeHarness();
      const deferred = createDeferred<MockRpcResponse>();
      h.rpc.mockReturnValueOnce(deferred.promise);

      const actions = h.render();
      const pendingToggle = actions.toggleWatch();

      // Switch active session while RPC is still in flight.
      const nextSession = makeSession({ session_id: "sess-2" });
      h.render({ session: nextSession, sessionKey: "m-1:agy:sess-2" });

      deferred.resolve({
        type: "rpc_response",
        error: { code: "ERR_FAIL", message: "stale failure" },
      });

      expect(await pendingToggle).toBe(false);
      expect(h.getErr()).toBe("");
      expect(h.render({ session: nextSession, sessionKey: "m-1:agy:sess-2" }).watchBusy).toBe(
        false
      );
    });

    it("deduplicates concurrent queued prompt actions for the same queueId", async () => {
      const h = makeHarness();
      const deferred = createDeferred<MockRpcResponse>();
      h.rpc.mockReturnValueOnce(deferred.promise);

      const actions = h.render();
      const first = actions.insertQueuedPrompt("q-dup");
      const second = actions.insertQueuedPrompt("q-dup");

      expect(h.signWriteEnvelope).toHaveBeenCalledTimes(1);
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", ActionInsertQueuedPrompt, {
        agent: "agy",
        session_id: "sess-1",
        queue_id: "q-dup",
      });

      deferred.resolve({
        type: "rpc_response",
        payload: { queued_prompts: [], queue_paused: false },
      });
      await Promise.all([first, second]);

      expect(h.commitQueueActionMutation).toHaveBeenCalledTimes(1);
      expect(h.clearDismissedError).toHaveBeenCalledTimes(1);
      expect(h.render().queueBusyIds.size).toBe(0);
    });

    it("signs cancel_queued_prompt and commits queue mutation without clearing projection", async () => {
      const h = makeHarness();
      h.rpc.mockResolvedValueOnce({
        type: "rpc_response",
        payload: { queued_prompts: [], queue_paused: true },
      });

      const actions = h.render();
      await actions.cancelQueuedPrompt("q-cancel");

      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", ActionCancelQueuedPrompt, {
        agent: "agy",
        session_id: "sess-1",
        queue_id: "q-cancel",
      });
      expect(h.commitQueueActionMutation).toHaveBeenCalledTimes(1);
      expect(h.updateProjection).not.toHaveBeenCalled();
    });
  });

  describe("sendPrompt flows", () => {
    it("routes through onCustomSendPrompt and handles ok, locked, and error results", async () => {
      const customSend = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, locked: true })
        .mockResolvedValueOnce({ ok: false, error: "custom failed" })
        .mockResolvedValueOnce({ ok: true });

      const h = makeHarness({ onCustomSendPrompt: customSend });
      const actions = h.render();

      await actions.sendPrompt("first");
      expect(h.getErr()).toBe("");
      expect(h.clearSentDraft).not.toHaveBeenCalled();

      await actions.sendPrompt("second");
      expect(h.getErr()).toBe("custom failed");
      expect(h.clearSentDraft).not.toHaveBeenCalled();

      await actions.sendPrompt("third");
      expect(h.getErr()).toBe("");
      expect(h.clearSentDraft).toHaveBeenCalledTimes(1);
      expect(h.markOwnSendScroll).toHaveBeenCalledWith(true);
      expect(h.onSessionChanged).toHaveBeenCalledTimes(1);
      expect(h.rpc).not.toHaveBeenCalled();
    });

    it("intercepts control slash commands before signing send_prompt", async () => {
      const h = makeHarness();
      h.tryExecuteControlSlashCommand.mockResolvedValueOnce(true);

      const actions = h.render();
      await actions.sendPrompt("/rename My Session");

      expect(h.tryExecuteControlSlashCommand).toHaveBeenCalledWith("/rename My Session", false);
      expect(h.signWriteEnvelope).not.toHaveBeenCalled();
      expect(h.rpc).not.toHaveBeenCalled();
    });

    it("handles queued send_prompt response without appending optimistic user message", async () => {
      const h = makeHarness();
      const queuedResp: SendPromptResponse = {
        ok: true,
        queued: true,
        queued_prompts: [
          {
            queue_id: "q-1",
            text: "queued msg",
            preview: "queued msg",
            created_at: 1700000100,
            state: "queued",
          },
        ],
      };
      h.rpc.mockResolvedValueOnce({ type: "rpc_response", payload: queuedResp });

      const actions = h.render();
      await actions.sendPrompt("queued msg");

      expect(h.clearSentDraft).toHaveBeenCalledTimes(1);
      expect(h.commitSendPromptQueueMutation).toHaveBeenCalledWith(
        { kind: "mutation", syncGen: 1, mutationSeq: 1 },
        queuedResp
      );
      expect(h.appendOptimisticUserMessageForSend).not.toHaveBeenCalled();
      expect(h.loadMessages).not.toHaveBeenCalled();
    });

    it("handles immediate send_prompt with optimistic message append and managed permission_mode", async () => {
      const h = makeHarness({
        session: makeSession({ control_mode: "managed" }),
        liveConfig: { ...defaultConfig, permission_mode: "full_access" },
      });
      h.messagesRef.current = [
        { seq: 1, role: "user", markdown: "hi", timestamp: 1700000000, origin: "local" },
        { seq: 2, role: "assistant", markdown: "hello", timestamp: 1700000001, origin: "local" },
      ];
      h.rpc.mockResolvedValueOnce({ type: "rpc_response", payload: { ok: true } });

      const actions = h.render();
      await actions.sendPrompt("ship it");

      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "send_prompt", {
        agent: "agy",
        session_id: "sess-1",
        project_path: "/tmp/Hydra",
        text: "ship it",
        permission_mode: "full_access",
      });
      expect(h.clearSentDraft).toHaveBeenCalledTimes(1);
      expect(h.setPendingRewind).toHaveBeenCalledWith(null);
      expect(h.clearDismissedError).toHaveBeenCalledTimes(1);
      expect(h.markSignalNow).toHaveBeenCalledTimes(1);
      expect(h.markOwnSendScroll).toHaveBeenCalledWith(false);
      expect(h.appendOptimisticUserMessageForSend).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "m-1:agy:sess-1",
          markdown: "ship it",
          baseUserCount: 1,
          baseLastSeq: 2,
        })
      );
      expect(h.onSessionChanged).toHaveBeenCalledTimes(1);
      expect(h.loadMessages).toHaveBeenCalledTimes(1);
    });

    it("handles rebound session response by clearing optimistic messages and notifying onSessionRebound", async () => {
      const h = makeHarness();
      const reboundSummary = makeSession({ session_id: "sess-rebound" });
      h.rpc.mockResolvedValueOnce({
        type: "rpc_response",
        payload: { rebound_session_id: "sess-rebound", summary: reboundSummary },
      });

      const actions = h.render();
      await actions.sendPrompt("after rewind");

      expect(h.clearOptimisticUserMessages).toHaveBeenCalledTimes(1);
      expect(h.onSessionRebound).toHaveBeenCalledWith("m-1:agy:sess-1", reboundSummary);
      expect(h.appendOptimisticUserMessageForSend).not.toHaveBeenCalled();
      expect(h.loadMessages).not.toHaveBeenCalled();
    });
  });

  describe("rename, rewind, undo, and per-session reset", () => {
    it("handles rename, empty-quote reset, and 4000ms notice auto-clear", async () => {
      vi.useFakeTimers();
      const h = makeHarness();
      h.rpc
        .mockResolvedValueOnce({
          type: "rpc_response",
          payload: { custom_title: "Custom Name", title: "Custom Name" },
        })
        .mockResolvedValueOnce({
          type: "rpc_response",
          payload: { title: "Disk Title" },
        });

      let actions = h.render();
      actions.setEditingTitle(true);
      actions = h.render();

      expect(await actions.handleRenameSession("Custom Name")).toBe(true);
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", ActionRenameSession, {
        agent: "agy",
        session_id: "sess-1",
        title: "Custom Name",
      });
      expect(h.onSessionRenamed).toHaveBeenCalledWith("m-1:agy:sess-1", "Custom Name", undefined);

      actions = h.render();
      expect(actions.editingTitle).toBe(false);
      expect(actions.titleOverride).toEqual({ key: "m-1:agy:sess-1", title: "Custom Name" });
      expect(actions.ctrlNotice).toContain("chat.ctrlCmd.notice.renamed");

      vi.advanceTimersByTime(4000);
      expect(h.render().ctrlNotice).toBe("");

      // Reset with ""
      expect(await h.render().handleRenameSession('""')).toBe(true);
      expect(h.signWriteEnvelope).toHaveBeenLastCalledWith("m-1", ActionRenameSession, {
        agent: "agy",
        session_id: "sess-1",
        title: "",
      });
      expect(h.render().ctrlNotice).toBe("chat.ctrlCmd.notice.renameReset");
    });

    it("handles confirmRewind, cancelPendingRewind, and undoWorkspaceRestore flows", async () => {
      const focus = vi.fn();
      const setSelectionRange = vi.fn();
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });

      const h = makeHarness({
        textareaRef: {
          current: { focus, setSelectionRange } as unknown as HTMLTextAreaElement,
        },
      });
      h.rpc
        .mockResolvedValueOnce({
          type: "rpc_response",
          payload: {
            workspace_restored: true,
            pre_restore_checkpoint_id: "ckpt-undo-9",
            conversation_rewound: true,
            restored_prompt_text: "restored text",
            pending_rebind: true,
          },
        })
        .mockResolvedValueOnce({ type: "rpc_response", payload: { ok: true } })
        .mockResolvedValueOnce({ type: "rpc_response", payload: { ok: true } });

      let actions = h.render();
      actions.setRewindTarget({
        seq: 5,
        role: "user",
        markdown: "fallback text",
        timestamp: 1700000200,
        origin: "local",
      });
      actions = h.render();

      await actions.confirmRewind({ rewindConversation: true, restoreWorkspace: true });
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "rewind_session", {
        agent: "agy",
        session_id: "sess-1",
        target_seq: 5,
        rewind_conversation: true,
        restore_workspace: true,
      });
      expect(h.clearOptimisticUserMessages).toHaveBeenCalledTimes(1);
      expect(h.getInput()).toBe("restored text");
      expect(h.getPendingRewind()).toEqual({ beforeSeq: 5, prompt: "restored text" });
      expect(focus).toHaveBeenCalledTimes(1);
      expect(setSelectionRange).toHaveBeenCalledWith(13, 13);

      actions = h.render();
      expect(actions.rewindTarget).toBeNull();
      expect(actions.undoRestoreCheckpointId).toBe("ckpt-undo-9");

      await actions.cancelPendingRewind();
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "rewind_session", {
        agent: "agy",
        session_id: "sess-1",
        cancel_pending_rewind: true,
      });
      expect(h.getInput()).toBe("");
      expect(h.getPendingRewind()).toBeNull();

      await h.render().undoWorkspaceRestore();
      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "rewind_session", {
        agent: "agy",
        session_id: "sess-1",
        restore_checkpoint_id: "ckpt-undo-9",
      });
      expect(h.render().undoRestoreCheckpointId).toBeNull();
    });

    it("resets per-session action state and timers when sessionKey changes", () => {
      vi.useFakeTimers();
      const h = makeHarness();
      let actions = h.render();

      actions.setEditingTitle(true);
      actions.setRewindTarget({
        seq: 1,
        role: "user",
        markdown: "prompt",
        timestamp: 1700000000,
        origin: "local",
      });
      actions.setRewindErr("boom");
      actions.setUndoRestoreCheckpointId("ckpt-1");
      actions.showCtrlNotice("notice");
      h.setErr("some err");

      actions = h.render();
      expect(actions.editingTitle).toBe(true);
      expect(actions.rewindTarget).not.toBeNull();
      expect(actions.ctrlNotice).toBe("notice");

      const nextSession = makeSession({ session_id: "sess-2" });
      h.render({ session: nextSession, sessionKey: "m-1:agy:sess-2" });
      actions = h.render({ session: nextSession, sessionKey: "m-1:agy:sess-2" });
      expect(actions.editingTitle).toBe(false);
      expect(actions.rewindTarget).toBeNull();
      expect(actions.rewindErr).toBe("");
      expect(actions.undoRestoreCheckpointId).toBeNull();
      expect(actions.ctrlNotice).toBe("");
      expect(h.getErr()).toBe("");
    });
  });

  describe("abortRun & reconciliation", () => {
    it("applies optimistic abort on success and clears abort state when safety timeout fires", async () => {
      vi.useFakeTimers();
      const h = makeHarness({ isActiveTurn: true, session: makeSession({ status: "running" }) });
      h.rpc.mockResolvedValueOnce({ type: "rpc_response", payload: { ok: true } });

      let actions = h.render();
      await actions.abortRun();

      expect(h.signWriteEnvelope).toHaveBeenCalledWith("m-1", "abort_session", {
        agent: "agy",
        session_id: "sess-1",
      });
      expect(h.updateProjection).toHaveBeenCalledTimes(1);
      expect(h.clearOptimisticUserMessages).toHaveBeenCalledTimes(1);

      actions = h.render();
      expect(actions.abortBusy).toBe(true);
      expect(isAbortingSession(h.abortStateRef.current, "m-1:agy:sess-1")).toBe(true);

      // Duplicate abort while already aborting is ignored.
      await actions.abortRun();
      expect(h.signWriteEnvelope).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(ABORT_SAFETY_TIMEOUT_MS);
      expect(h.abortStateRef.current).toEqual(IDLE_ABORT_STATE);
      expect(h.onSessionChanged).toHaveBeenCalledTimes(1);
      expect(h.render().abortBusy).toBe(false);
    });

    it("clears abort state and sets error when abort_session RPC returns an error", async () => {
      const h = makeHarness({ isActiveTurn: true, session: makeSession({ status: "running" }) });
      h.rpc.mockResolvedValueOnce({
        type: "rpc_response",
        error: { code: "ERR_ABORT", message: "failed to abort" },
      });

      const actions = h.render();
      await actions.abortRun();

      expect(h.getErr()).toBe("ERR_ABORT: failed to abort");
      expect(h.abortStateRef.current).toEqual(IDLE_ABORT_STATE);
      expect(h.render().abortBusy).toBe(false);
    });

    it("reconciles abort state when turn settles and invalidates stale in-flight abort response", async () => {
      vi.useFakeTimers();
      const h = makeHarness({ isActiveTurn: true, session: makeSession({ status: "running" }) });
      const deferred = createDeferred<MockRpcResponse>();
      h.rpc.mockReturnValueOnce(deferred.promise);

      let actions = h.render();
      const pendingAbort = actions.abortRun();
      expect(isAbortingSession(h.abortStateRef.current, "m-1:agy:sess-1")).toBe(true);

      // Re-render with settled idle session -> reconcileAbortState clears abort and bumps abortReqSeqRef.
      h.render({
        isActiveTurn: false,
        session: makeSession({ status: "idle" }),
      });
      actions = h.render({
        isActiveTurn: false,
        session: makeSession({ status: "idle" }),
      });
      expect(actions.abortBusy).toBe(false);
      expect(h.abortStateRef.current).toEqual(IDLE_ABORT_STATE);

      // Now the stale in-flight abort resolves with an error; it must be ignored.
      deferred.resolve({
        type: "rpc_response",
        error: { code: "ERR_STALE", message: "late error" },
      });
      await pendingAbort;

      expect(h.getErr()).toBe("");
      vi.advanceTimersByTime(ABORT_SAFETY_TIMEOUT_MS);
      expect(h.onSessionChanged).not.toHaveBeenCalled();
    });
  });
});
