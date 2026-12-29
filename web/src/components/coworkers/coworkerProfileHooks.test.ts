import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCloseCoworkerSetupSession,
  ActionDeleteCoworker,
  ActionGetCoworkerSetupSession,
  ActionTrustCoworker,
  ActionUpdateCoworker,
  EventCoworkerSetupSessionUpdated,
  type CLICatalog,
  type CoworkerDetail,
  type CoworkerSetupSessionState,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WireFrame,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import { useCoworkerProfileState } from "./useCoworkerProfileState.js";
import { useCoworkerSetupLifecycle } from "./useCoworkerSetupLifecycle.js";

const hookHarness = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{ deps?: unknown[]; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    if (!hookHarness.active) {
      return (actual.useState as (i: unknown) => unknown)(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookHarness.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookHarness.slots[idx] = computed;
        hookHarness.dirty = true;
      }
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    if (!hookHarness.active) {
      return actual.useRef(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useMemo(fn, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { val: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useCallback(fn as () => void, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useEffect(fn, deps as React.DependencyList);
    }
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useCallback,
      useEffect,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function renderHook<T>(fn: () => T): T {
  hookHarness.active = true;
  let res!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookHarness.cursor = 0;
    hookHarness.dirty = false;
    hookHarness.effects = [];
    res = fn();
    hookHarness.effects.forEach((eff, idx) => {
      if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
        hookHarness.cleanups[idx]?.();
        const cleanup = eff.fn();
        hookHarness.cleanups[idx] =
          typeof cleanup === "function" ? cleanup : undefined;
        hookHarness.prevDeps[idx] = eff.deps;
      }
    });
    if (!hookHarness.dirty) break;
  }
  return res;
}

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.active = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

afterEach(() => {
  resetHarness();
});

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

const tStub: TranslateFn = ((key: string) => key) as TranslateFn;

function makeCoworker(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "dev-lead",
    scope_root: "",
    name: "Dev Lead",
    title: "Staff Engineer",
    runtime: { cli: "agy", model: "gemini-2.5-pro", effort: "high" },
    permissions: { cli_permission: "workspace-write" },
    skills: ["go", "react"],
    private_skill_count: 0,
    pending_memory_candidates: 0,
    trust_status: "trusted",
    config_hash: "hash-1234567890",
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeDetail(
  summaryOverrides: Partial<CoworkerSummary> = {},
  soulMd = "# Dev Lead",
  memoryMd = "- Notes"
): CoworkerDetail {
  return {
    summary: makeCoworker(summaryOverrides),
    soul_md: soulMd,
    memory_md: memoryMd,
  };
}

function makeSetupSession(
  overrides: Partial<CoworkerSetupSessionState> = {}
): CoworkerSetupSessionState {
  return {
    setup_id: "setup-1",
    machine_id: "m1",
    coworker_id: "dev-lead",
    scope_root: "",
    work_dir: "/home/.hydra/coworkers/dev-lead",
    agent_type: "agy",
    status: "idle",
    revision: 1,
    messages: [],
    pending_interactions: [],
    created_at: 1700000100,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (_machineId: string, _action: string, payload: unknown) => ({
        payload,
        timestamp: 1700000100,
        nonce: "nonce-1",
        signature: "sig-1",
      })
    ),
  } as unknown as VaultKeyManager;
}

function makeClient() {
  const listeners = new Set<(frame: WireFrame) => void>();
  const rpc = vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} });
  const getCoworker = vi.fn().mockResolvedValue({
    type: "rpc_response",
    payload: { coworker: makeDetail() },
  });
  const listMemoryCandidates = vi.fn().mockResolvedValue({
    type: "rpc_response",
    payload: { candidates: [] },
  });
  const subscribeEvent = vi.fn((fn: (frame: WireFrame) => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  });
  const emitEvent = (frame: WireFrame) => {
    for (const fn of listeners) fn(frame);
  };
  const client = {
    rpc,
    getCoworker,
    listMemoryCandidates,
    subscribeEvent,
  } as unknown as HydraClient;
  return { client, rpc, getCoworker, listMemoryCandidates, subscribeEvent, emitEvent };
}

const agyCatalog: CLICatalog = {
  agent_type: "agy",
  native_supported: true,
  allow_full_access: false,
  default_permission: "default",
  default_model: "gemini-2.5-pro",
  default_effort: "high",
  models: [
    {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      supported_efforts: ["low", "medium", "high"],
      default_effort: "high",
    },
  ],
};

const codexCatalog: CLICatalog = {
  agent_type: "codex",
  native_supported: true,
  allow_full_access: true,
  default_permission: "workspace-write",
  default_model: "gpt-5.4",
  default_effort: "medium",
  models: [
    {
      id: "gpt-5.4",
      name: "GPT-5.4",
      supported_efforts: ["low", "medium", "high"],
      default_effort: "medium",
    },
  ],
};

describe("useCoworkerProfileState", () => {
  it("loads coworker detail and pending memory candidates on mount and recovers via triggerReload", async () => {
    const { client, getCoworker, listMemoryCandidates } = makeClient();
    const loadedDetail = makeDetail(
      { id: "dev-lead", private_skill_count: 2 },
      "# Loaded Soul",
      "# Loaded Memory"
    );
    getCoworker
      .mockResolvedValueOnce({
        type: "rpc_response",
        error: { code: "ERR_TEMP", message: "temporary load error" },
      })
      .mockResolvedValueOnce({
        type: "rpc_response",
        payload: { coworker: loadedDetail },
      });
    listMemoryCandidates.mockResolvedValue({
      type: "rpc_response",
      payload: { candidates: [{ id: "c1" }, { id: "c2" }] },
    });

    const onPendingMemoryCountChanged = vi.fn();
    const run = () =>
      renderHook(() =>
        useCoworkerProfileState({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworker: makeCoworker(),
          onUpdated: vi.fn(),
          onDeleted: vi.fn(),
          onPendingMemoryCountChanged,
          onRequestUnlock: vi.fn(),
          t: tStub,
        })
      );

    run();
    await flushMicrotasks();
    let state = run();
    expect(state.detailLoaded).toBe(false);
    expect(state.error).toBe("temporary load error");
    expect(state.pendingCandidateCount).toBe(2);
    expect(onPendingMemoryCountChanged).toHaveBeenCalledWith("dev-lead", "", 2);

    // Retry load
    state.triggerReload();
    run();
    await flushMicrotasks();
    state = run();
    expect(state.detailLoaded).toBe(true);
    expect(state.error).toBe("");
    expect(state.loadedSoulMd).toBe("# Loaded Soul");
    expect(state.loadedMemoryMd).toBe("# Loaded Memory");
    expect(state.privateSkillCount).toBe(2);
  });

  it("discards stale refreshCoworkerDetailSilently across A->B and A->B->A switches via detailSeqRef (MF-3)", async () => {
    const cwA = makeCoworker({ id: "cw-a", name: "Coworker A" });
    const detA = makeDetail({ id: "cw-a", name: "Coworker A" }, "# Soul A", "# Mem A");
    const cwB = makeCoworker({ id: "cw-b", name: "Coworker B" });
    const detB = makeDetail({ id: "cw-b", name: "Coworker B" }, "# Soul B", "# Mem B");

    const lateA: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    const { client, getCoworker } = makeClient();
    getCoworker.mockImplementation(async () => {
      return await new Promise((resolve) => {
        lateA.resolve = resolve;
      });
    });

    const onUpdated = vi.fn();
    let currentCw = cwA;
    let currentDet = detA;
    const run = () =>
      renderHook(() =>
        useCoworkerProfileState({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworker: currentCw,
          initialDetail: currentDet,
          onUpdated,
          onDeleted: vi.fn(),
          onRequestUnlock: vi.fn(),
          t: tStub,
        })
      );

    const stateA = run();
    const pendingRefresh = stateA.refreshCoworkerDetailSilently();

    // Switch A -> B -> A while the first A silent refresh is still in-flight
    currentCw = cwB;
    currentDet = detB;
    run();
    currentCw = cwA;
    currentDet = detA;
    run();

    lateA.resolve?.({
      type: "rpc_response",
      payload: {
        coworker: makeDetail(
          { id: "cw-a", name: "Stale A" },
          "# STALE A",
          "# STALE MEM A"
        ),
      },
    });
    await pendingRefresh;
    await flushMicrotasks();

    const finalStateA = run();
    expect(onUpdated).not.toHaveBeenCalled();
    expect(finalStateA.fields.soulMd).toBe("# Soul A");
  });

  it("sets Re-Trust notice when refreshCoworkerDetailSilently observes modified Project-Local coworker", async () => {
    const localCw = makeCoworker({
      id: "repo-dev",
      scope_root: "/repo/hydra",
      trust_status: "trusted",
    });
    const initialDet = makeDetail(
      { id: "repo-dev", scope_root: "/repo/hydra", trust_status: "trusted" },
      "# Original",
      ""
    );
    const modifiedDet = makeDetail(
      {
        id: "repo-dev",
        scope_root: "/repo/hydra",
        trust_status: "modified",
        private_skill_count: 3,
      },
      "# Updated by Setup",
      ""
    );

    const { client, getCoworker } = makeClient();
    getCoworker.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { coworker: modifiedDet },
    });
    const onUpdated = vi.fn();

    const run = () =>
      renderHook(() =>
        useCoworkerProfileState({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworker: localCw,
          initialDetail: initialDet,
          onUpdated,
          onDeleted: vi.fn(),
          onRequestUnlock: vi.fn(),
          t: tStub,
        })
      );

    const s0 = run();
    await s0.refreshCoworkerDetailSilently();
    const s1 = run();
    expect(onUpdated).toHaveBeenCalledWith(modifiedDet);
    expect(s1.needsTrust).toBe(true);
    expect(s1.privateSkillCount).toBe(3);
    expect(s1.notice).toBe("profile.setupModifiedReTrustNotice");
  });

  it("preserves stored runtime on open and only initializes defaults + downgrades full-access on active CLI switch", async () => {
    const { client, rpc } = makeClient();
    rpc.mockImplementation(
      async (_m: string, action: string, payload: unknown) => {
        if (action === "get_cli_catalog") {
          const agent = (payload as { agent: string }).agent;
          return { payload: agent === "codex" ? codexCatalog : agyCatalog };
        }
        return { payload: {} };
      }
    );

    const existing = makeCoworker({
      runtime: { cli: "agy", model: "legacy-model", effort: "ultra" },
      permissions: { cli_permission: "full-access" },
    });
    const det = makeDetail(existing);

    const run = () =>
      renderHook(() =>
        useCoworkerProfileState({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworker: existing,
          initialDetail: det,
          onUpdated: vi.fn(),
          onDeleted: vi.fn(),
          onRequestUnlock: vi.fn(),
          t: tStub,
        })
      );

    run();
    await flushMicrotasks();
    let s = run();
    expect(s.fields.model).toBe("legacy-model");
    expect(s.fields.effort).toBe("ultra");
    expect(s.fields.cliPermission).toBe("full-access");

    // Switch to codex (allow_full_access=true)
    s.handleCliChange("codex");
    run();
    await flushMicrotasks();
    s = run();
    expect(s.fields.cli).toBe("codex");
    expect(s.fields.model).toBe("gpt-5.4");
    expect(s.fields.effort).toBe("medium");
    expect(s.fields.cliPermission).toBe("full-access");

    // Switch back to agy (allow_full_access=false) -> downgrades to default
    s.handleCliChange("agy");
    run();
    await flushMicrotasks();
    s = run();
    expect(s.fields.cli).toBe("agy");
    expect(s.fields.model).toBe("gemini-2.5-pro");
    expect(s.fields.effort).toBe("high");
    expect(s.fields.cliPermission).toBe("default");
  });

  it("handles signed save, trust, and delete flows cleanly", async () => {
    const { client, rpc } = makeClient();
    const repoCw = makeCoworker({
      id: "sec-bot",
      scope_root: "/repo/app",
      trust_status: "untrusted",
    });
    const det = makeDetail(repoCw, "# Soul", "# Mem");
    const onUpdated = vi.fn();
    const onTrusted = vi.fn();
    const onDeleted = vi.fn();
    const onRequestUnlock = vi.fn();

    const run = (unlocked = true) =>
      renderHook(() =>
        useCoworkerProfileState({
          client,
          vault: makeVault(unlocked),
          machineId: "m1",
          coworker: repoCw,
          initialDetail: det,
          onUpdated,
          onTrusted,
          onDeleted,
          onRequestUnlock,
          t: tStub,
        })
      );

    // Save with blank name fails validation before RPC
    let s = run();
    s.setFields((prev) => ({ ...prev, name: "   " }));
    s = run();
    await s.handleSave();
    s = run();
    expect(s.error).toBe("profile.errNameRequired");
    expect(rpc).not.toHaveBeenCalledWith("m1", ActionUpdateCoworker, expect.anything());

    // Restore name & save with locked vault -> calls onRequestUnlock
    s.setFields((prev) => ({ ...prev, name: "Security Bot" }));
    s = run(false);
    await s.handleSave();
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);

    // Save with unlocked vault succeeds
    const updatedDet = makeDetail(
      { id: "sec-bot", scope_root: "/repo/app", name: "Security Bot", trust_status: "untrusted" },
      "# Soul",
      "# Mem"
    );
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { coworker: updatedDet },
    });
    s = run(true);
    await s.handleSave();
    s = run(true);
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionUpdateCoworker,
      expect.objectContaining({
        payload: expect.objectContaining({ id: "sec-bot", name: "Security Bot" }),
      })
    );
    expect(onUpdated).toHaveBeenCalledWith(updatedDet);
    expect(s.notice).toBe("profile.noticeSaved");
    expect(s.memoryRefreshSignal).toBe(1);

    // Trust flow
    const trustedCw = makeCoworker({
      id: "sec-bot",
      scope_root: "/repo/app",
      trust_status: "trusted",
    });
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { coworker: trustedCw },
    });
    await s.handleTrust();
    s = run(true);
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionTrustCoworker,
      expect.objectContaining({
        payload: expect.objectContaining({ id: "sec-bot", trusted: true }),
      })
    );
    expect(onTrusted).toHaveBeenCalledWith(trustedCw);
    expect(s.notice).toBe("profile.noticeTrusted");

    // Delete flow
    rpc.mockResolvedValueOnce({ type: "rpc_response", payload: { ok: true } });
    await s.handleDelete();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionDeleteCoworker,
      expect.objectContaining({
        payload: { id: "sec-bot", scope_root: "/repo/app" },
      })
    );
    expect(onDeleted).toHaveBeenCalledWith("sec-bot", "/repo/app");
  });
});

describe("useCoworkerSetupLifecycle", () => {
  it("isolates WS events by machine_id, coworker_id, and scope_root and merges revisions monotonically", async () => {
    const { client, rpc, emitEvent } = makeClient();
    const rev2Running = makeSetupSession({
      setup_id: "setup-iso",
      coworker_id: "dev-lead",
      scope_root: "/repo/a",
      status: "running",
      revision: 2,
    });
    rpc.mockResolvedValue({
      type: "rpc_response",
      payload: { active: true, session: rev2Running },
    });

    const onSetupSettled = vi.fn();
    const run = () =>
      renderHook(() =>
        useCoworkerSetupLifecycle({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworkerId: "dev-lead",
          coworkerScopeRoot: "/repo/a",
          summaryId: "dev-lead",
          summaryScopeRoot: "/repo/a",
          initialSetupSession: rev2Running,
          onClose: vi.fn(),
          onRequestUnlock: vi.fn(),
          onSetupSettled,
          onSetupDestroyed: vi.fn(),
          onError: vi.fn(),
          t: tStub,
        })
      );

    run();
    expect(rpc).toHaveBeenCalledWith("m1", ActionGetCoworkerSetupSession, {
      id: "dev-lead",
      scope_root: "/repo/a",
    });

    // Wrong machine, wrong coworker, and wrong scope must all be ignored
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m2",
        coworker_id: "dev-lead",
        scope_root: "/repo/a",
        closed: true,
      },
    });
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "other-cw",
        scope_root: "/repo/a",
        closed: true,
      },
    });
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "dev-lead",
        scope_root: "/repo/b",
        closed: true,
      },
    });
    expect(onSetupSettled).not.toHaveBeenCalled();

    // Matching WS revision 4 idle settles turn -> calls onSetupSettled
    const rev4Idle = makeSetupSession({
      setup_id: "setup-iso",
      coworker_id: "dev-lead",
      scope_root: "/repo/a",
      status: "idle",
      revision: 4,
    });
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "dev-lead",
        scope_root: "/repo/a",
        session: rev4Idle,
      },
    });
    expect(onSetupSettled).toHaveBeenCalledTimes(1);

    // Late out-of-order revision 3 running via WS or handleSetupSessionChange is ignored
    const rev3Stale = makeSetupSession({
      setup_id: "setup-iso",
      coworker_id: "dev-lead",
      scope_root: "/repo/a",
      status: "running",
      revision: 3,
    });
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "dev-lead",
        scope_root: "/repo/a",
        session: rev3Stale,
      },
    });
    let s = run();
    s.handleSetupSessionChange(rev3Stale);
    s = run();
    expect(s.setupSession?.revision).toBe(4);
    expect(s.setupSession?.status).toBe("idle");

    // Closed event clears session and triggers onSetupSettled again
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "dev-lead",
        scope_root: "/repo/a",
        closed: true,
      },
    });
    s = run();
    expect(s.setupSession).toBeNull();
    expect(s.hasActiveSetupSession).toBe(false);
    expect(onSetupSettled).toHaveBeenCalledTimes(2);
  });

  it("supports close-guard keep-running vs destroy-and-close and closes directly when inactive", async () => {
    const { client, rpc } = makeClient();
    const activeSess = makeSetupSession({ status: "running", revision: 2 });
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { active: true, session: activeSess },
    });

    const onClose = vi.fn();
    const onSummaryUpdated = vi.fn();
    const onError = vi.fn();

    const run = () =>
      renderHook(() =>
        useCoworkerSetupLifecycle({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworkerId: "dev-lead",
          coworkerScopeRoot: "",
          summaryId: "dev-lead",
          summaryScopeRoot: "",
          initialSetupSession: activeSess,
          onClose,
          onRequestUnlock: vi.fn(),
          onSetupSettled: vi.fn(),
          onSetupDestroyed: vi.fn(),
          onSummaryUpdated,
          onError,
          t: tStub,
        })
      );

    // Active session -> handleRequestClose opens guard instead of closing
    let s = run();
    s.handleRequestClose();
    s = run();
    expect(s.showCloseGuard).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // Keep running -> closes without calling ActionCloseCoworkerSetupSession
    s.handleKeepRunningAndClose();
    s = run();
    expect(s.showCloseGuard).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalledWith(
      "m1",
      ActionCloseCoworkerSetupSession,
      expect.anything()
    );

    // Destroy & close -> dispatches signed RPC, forwards updated summary, and closes
    const updatedSummary = makeCoworker({ private_skill_count: 1 });
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, coworker: updatedSummary },
    });
    s.handleRequestClose();
    s = run();
    expect(s.showCloseGuard).toBe(true);

    await s.handleDestroyAndClose();
    s = run();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionCloseCoworkerSetupSession,
      expect.objectContaining({
        payload: { id: "dev-lead", scope_root: undefined },
      })
    );
    expect(onSummaryUpdated).toHaveBeenCalledWith(updatedSummary);
    expect(s.setupSession).toBeNull();
    expect(s.showCloseGuard).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2);

    // Now inactive -> handleRequestClose closes directly without guard
    s.handleRequestClose();
    s = run();
    expect(s.showCloseGuard).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledWith("");
  });
});
