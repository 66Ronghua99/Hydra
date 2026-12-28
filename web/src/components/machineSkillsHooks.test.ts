import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionGetMachineConfig,
  ActionRestartMachineAgent,
  ActionUpdateMachineConfig,
  type CLIInstallJobSnapshot,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineInfo,
  type MachineSkillsStatusResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { useAgentRestartFlow } from "./useAgentRestartFlow.js";
import { useMachineCLIInstall } from "./useMachineCLIInstall.js";
import { useMachineConfigState } from "./useMachineConfigState.js";
import { useMachineSkillsState } from "./useMachineSkillsState.js";

const hookHarness = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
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
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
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
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = fn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] =
        typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function unmountHook() {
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

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  unmountHook();
  vi.useRealTimers();
});

const machineA: MachineInfo = {
  machine_id: "m-a",
  name: "Mac Studio",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  online: true,
  last_seen_at: 1700000100,
};

const machineB: MachineInfo = {
  machine_id: "m-b",
  name: "Linux Box",
  os: "linux",
  arch: "amd64",
  mode: "control",
  online: true,
  last_seen_at: 1700000200,
};

function makeVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (machineId: string, action: string, payload: unknown) => ({
        req_id: "req-1",
        machine_id: machineId,
        action,
        issued_at: 1700000100,
        nonce: "nonce-1",
        payload,
        owner_sig: "sig-test",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("useAgentRestartFlow", () => {
  it("transitions scheduled -> timeout after restartTimeoutMs and cleans up timer on dismiss", async () => {
    vi.useFakeTimers();
    const rpc = vi.fn(async () => ({
      type: "rpc_response",
      payload: { status: "restarting", strategy: "launchd", delay_sec: 3 },
    }));
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);
    const onReconnected = vi.fn();

    const run = () =>
      renderHook(() =>
        useAgentRestartFlow({
          client,
          vault,
          machine: machineA,
          restartTimeoutMs: 5_000,
          onRequestUnlock: vi.fn(),
          onReconnected,
        })
      );

    let state = run();
    await state.handleConfirmRestartAgent();
    await flushMicrotasks();
    state = run();
    expect(state.restartState?.phase).toBe("scheduled");

    vi.advanceTimersByTime(5_000);
    state = run();
    expect(state.restartState?.phase).toBe("timeout");
    expect(onReconnected).not.toHaveBeenCalled();

    state.dismissRestartState();
    state = run();
    expect(state.restartState).toBeNull();
  });

  it("preserves restartState across machineOnline toggle, invokes onReconnected, and resets strictly on machineId change", async () => {
    vi.useFakeTimers();
    const rpc = vi.fn(async () => ({
      type: "rpc_response",
      payload: { status: "restarting", strategy: "systemd", delay_sec: 2 },
    }));
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);
    const onReconnected = vi.fn();
    let activeMachine = machineA;

    const run = () =>
      renderHook(() =>
        useAgentRestartFlow({
          client,
          vault,
          machine: activeMachine,
          restartTimeoutMs: 10_000,
          onRequestUnlock: vi.fn(),
          onReconnected,
        })
      );

    let state = run();
    await state.handleConfirmRestartAgent();
    await flushMicrotasks();
    state = run();
    expect(state.restartState?.phase).toBe("scheduled");

    // Offline on same machine -> reconnecting (NOT reset)
    activeMachine = { ...machineA, online: false };
    state = run();
    state = run();
    expect(state.restartState?.phase).toBe("reconnecting");

    // Online on same machine -> reconnected + callback
    activeMachine = { ...machineA, online: true };
    state = run();
    state = run();
    expect(state.restartState?.phase).toBe("reconnected");
    expect(onReconnected).toHaveBeenCalledTimes(1);

    // Switching machineId clears restartState cleanly
    activeMachine = machineB;
    state = run();
    state = run();
    expect(state.restartState).toBeNull();
  });

  it("blocks readonly machines and prompts unlock when vault is locked", async () => {
    const rpc = vi.fn();
    const client = { rpc } as unknown as HydraClient;
    const onRequestUnlock = vi.fn();

    // Locked vault -> prompts unlock without RPC
    const lockedVault = makeVault(false);
    let state = renderHook(() =>
      useAgentRestartFlow({
        client,
        vault: lockedVault,
        machine: machineA,
        restartTimeoutMs: 5_000,
        onRequestUnlock,
      })
    );
    await state.handleConfirmRestartAgent();
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();

    unmountHook();

    // Readonly machine -> no-op even if vault unlocked
    const unlockedVault = makeVault(true);
    state = renderHook(() =>
      useAgentRestartFlow({
        client,
        vault: unlockedVault,
        machine: { ...machineA, mode: "readonly" },
        restartTimeoutMs: 5_000,
        onRequestUnlock,
      })
    );
    await state.handleConfirmRestartAgent();
    expect(rpc).not.toHaveBeenCalledWith(
      machineA.machine_id,
      ActionRestartMachineAgent,
      expect.anything()
    );
  });
});

describe("useMachineSkillsState", () => {
  const statusA: MachineSkillsStatusResponse = {
    managed_dir: "/Users/a/.hydra/skills",
    bundle_hash: "aaaa1111",
    needs_update: true,
    hydra_cli_available: true,
    hydra_cli_path: "/usr/local/bin/hydra",
    skills: [
      {
        name: "hydra-dispatch",
        description: "Dispatch tasks",
        sha256: "1234567890",
        managed_status: "installed",
      },
    ],
    targets: [
      {
        agent: "codex",
        label: "Codex",
        enabled: true,
        skills_dir: "/Users/a/.codex/skills",
        dir_exists: true,
        is_symlink_dir: false,
        resolved_dir: "/Users/a/.codex/skills",
        status: "outdated",
        skills: [],
      },
      {
        agent: "omp",
        label: "OMP",
        enabled: false,
        skills_dir: "/Users/a/.omp/skills",
        dir_exists: false,
        is_symlink_dir: false,
        resolved_dir: "/Users/a/.omp/skills",
        status: "not_installed",
        skills: [],
      },
    ],
  };

  const statusB: MachineSkillsStatusResponse = {
    managed_dir: "/home/b/.hydra/skills",
    bundle_hash: "bbbb2222",
    needs_update: false,
    hydra_cli_available: true,
    hydra_cli_path: "/usr/bin/hydra",
    skills: [],
    targets: [
      {
        agent: "agy",
        label: "AGY",
        enabled: true,
        skills_dir: "/home/b/.gemini/skills",
        dir_exists: true,
        is_symlink_dir: false,
        resolved_dir: "/home/b/.gemini/skills",
        status: "installed",
        skills: [],
      },
    ],
  };

  it("discards late status response from Machine A after switching to Machine B", async () => {
    let resolveA!: (v: unknown) => void;
    const rpc = vi.fn(async (machineId: string) => {
      if (machineId === "m-a") {
        return await new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return { type: "rpc_response", payload: statusB };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);
    const onStatusUpdated = vi.fn();
    let activeMachine: MachineInfo | null = machineA;

    const run = () =>
      renderHook(() =>
        useMachineSkillsState({
          client,
          vault,
          machine: activeMachine,
          onRequestUnlock: vi.fn(),
          onStatusUpdated,
        })
      );

    let state = run();
    await flushMicrotasks(2);
    state = run();
    expect(state.loading).toBe(true);

    // Switch to Machine B before Machine A responds
    activeMachine = machineB;
    state = run();
    await flushMicrotasks();
    state = run();

    expect(state.status?.bundle_hash).toBe("bbbb2222");
    expect(state.selectedAgents).toEqual(["agy"]);
    expect(state.loading).toBe(false);

    // Late response from Machine A must be discarded
    resolveA({ type: "rpc_response", payload: statusA });
    await flushMicrotasks();
    state = run();

    expect(state.status?.bundle_hash).toBe("bbbb2222");
    expect(state.selectedAgents).toEqual(["agy"]);
    expect(onStatusUpdated).toHaveBeenCalledTimes(1);
    expect(onStatusUpdated).toHaveBeenCalledWith("m-b", statusB);

    // Switching to null resets state cleanly
    activeMachine = null;
    state = run();
    state = run();
    expect(state.status).toBeNull();
    expect(state.selectedAgents).toEqual([]);
    expect(state.initializedSelection).toBe(false);
  });

  it("toggles agent selection and executes signed sync action only when vault is unlocked", async () => {
    const syncedStatus: MachineSkillsStatusResponse = {
      ...statusA,
      needs_update: false,
      targets: statusA.targets.map((tg) => ({ ...tg, status: "installed" })),
    };
    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === "sync_machine_skills") {
        return { type: "rpc_response", payload: syncedStatus };
      }
      return { type: "rpc_response", payload: statusA };
    });
    const client = { rpc } as unknown as HydraClient;
    let unlocked = false;
    const vault: VaultKeyManager = {
      isUnlocked: () => unlocked,
      signWriteEnvelope: vi.fn(
        async (machineId: string, action: string, payload: unknown) => ({
          machine_id: machineId,
          action,
          payload,
          owner_sig: "sig-ok",
        })
      ),
    } as unknown as VaultKeyManager;
    const onRequestUnlock = vi.fn();

    const run = () =>
      renderHook(() =>
        useMachineSkillsState({
          client,
          vault,
          machine: machineA,
          onRequestUnlock,
          initialStatus: statusA,
        })
      );

    let state = run();
    expect(state.selectedAgents).toEqual(["codex"]);
    expect(state.hasInstalledInSelection).toBe(true);
    expect(state.anyUpdateInSelection).toBe(true);

    // Toggle omp on
    state.toggleAgent("omp");
    state = run();
    expect(state.selectedAgents).toEqual(["codex", "omp"]);

    // Locked vault -> prompts unlock without RPC
    await state.runSignedAction("sync");
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(vault.signWriteEnvelope).not.toHaveBeenCalled();

    // Unlocked vault -> signs & syncs
    unlocked = true;
    await state.runSignedAction("sync");
    await flushMicrotasks();
    state = run();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-a",
      "sync_machine_skills",
      { agents: ["codex", "omp"] }
    );
    expect(state.status?.needs_update).toBe(false);
    expect(state.anyUpdateInSelection).toBe(false);
    expect(state.notice).toContain("codex, omp");
  });

  it("never orphans busy flag when loadStatus() runs concurrently during runSignedAction() on the same machine", async () => {
    const syncedStatus: MachineSkillsStatusResponse = {
      ...statusA,
      bundle_hash: "synced-1111",
      needs_update: false,
      targets: statusA.targets.map((tg) => ({ ...tg, status: "installed" })),
    };
    const staleReadStatus: MachineSkillsStatusResponse = {
      ...statusA,
      bundle_hash: "stale-read-0000",
      needs_update: true,
    };

    let resolveSync!: (v: unknown) => void;
    let resolveLoad1!: (v: unknown) => void;
    let resolveLoad2!: (v: unknown) => void;
    let loadCount = 0;

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === "sync_machine_skills") {
        return await new Promise((resolve) => {
          resolveSync = resolve;
        });
      }
      loadCount += 1;
      if (loadCount === 1) {
        return await new Promise((resolve) => {
          resolveLoad1 = resolve;
        });
      }
      return await new Promise((resolve) => {
        resolveLoad2 = resolve;
      });
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);

    const run = () =>
      renderHook(() =>
        useMachineSkillsState({
          client,
          vault,
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialStatus: statusA,
        })
      );

    let state = run();

    // Start sync action
    const syncPromise = state.runSignedAction("sync");
    await flushMicrotasks(2);
    state = run();
    expect(state.busy).toBe("sync");

    // Duplicate concurrent runSignedAction must be ignored
    await state.runSignedAction("uninstall");
    expect(vault.signWriteEnvelope).toHaveBeenCalledTimes(1);

    // Concurrent loadStatus #1 resolves BEFORE sync finishes
    const load1Promise = state.loadStatus();
    await flushMicrotasks(2);
    resolveLoad1({ type: "rpc_response", payload: staleReadStatus });
    await load1Promise;
    state = run();
    expect(state.loading).toBe(false);
    expect(state.busy).toBe("sync");

    // Concurrent loadStatus #2 starts while sync is in flight and resolves AFTER sync finishes
    const load2Promise = state.loadStatus();
    await flushMicrotasks(2);
    state = run();
    expect(state.loading).toBe(true);

    // Sync resolves -> applies syncedStatus and clears busy + loading
    resolveSync({ type: "rpc_response", payload: syncedStatus });
    await syncPromise;
    await flushMicrotasks();
    state = run();
    expect(state.busy).toBeNull();
    expect(state.loading).toBe(false);
    expect(state.status?.bundle_hash).toBe("synced-1111");
    expect(state.notice).toContain("codex");

    // Late loadStatus #2 must be discarded and must not overwrite syncedStatus or stick loading
    resolveLoad2({ type: "rpc_response", payload: staleReadStatus });
    await load2Promise;
    await flushMicrotasks();
    state = run();
    expect(state.status?.bundle_hash).toBe("synced-1111");
    expect(state.loading).toBe(false);
    expect(state.busy).toBeNull();
  });

  it("discards late runSignedAction response from Machine A without clearing Machine B busy state", async () => {
    let resolveSyncA!: (v: unknown) => void;
    let resolveSyncB!: (v: unknown) => void;
    const rpc = vi.fn(async (machineId: string, action: string) => {
      if (action === "sync_machine_skills" && machineId === "m-a") {
        return await new Promise((resolve) => {
          resolveSyncA = resolve;
        });
      }
      if (action === "sync_machine_skills" && machineId === "m-b") {
        return await new Promise((resolve) => {
          resolveSyncB = resolve;
        });
      }
      return { type: "rpc_response", payload: machineId === "m-a" ? statusA : statusB };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);
    let activeMachine: MachineInfo = machineA;

    const run = () =>
      renderHook(() =>
        useMachineSkillsState({
          client,
          vault,
          machine: activeMachine,
          onRequestUnlock: vi.fn(),
          initialStatus: statusA,
        })
      );

    let state = run();
    const syncAPromise = state.runSignedAction("sync");
    await flushMicrotasks(2);
    state = run();
    expect(state.busy).toBe("sync");

    // Switch to Machine B (loads statusB) and start sync on Machine B
    activeMachine = machineB;
    state = run();
    await flushMicrotasks();
    state = run();
    expect(state.busy).toBeNull();
    expect(state.status?.bundle_hash).toBe("bbbb2222");

    const syncBPromise = state.runSignedAction("sync");
    await flushMicrotasks(2);
    state = run();
    expect(state.busy).toBe("sync");

    // Machine A's late sync response must be ignored and must NOT clear Machine B's busy
    resolveSyncA({ type: "rpc_response", payload: statusA });
    await syncAPromise;
    await flushMicrotasks();
    state = run();
    expect(state.busy).toBe("sync");
    expect(state.status?.bundle_hash).toBe("bbbb2222");

    // Machine B's sync finishes cleanly
    resolveSyncB({ type: "rpc_response", payload: { ...statusB, bundle_hash: "bbbb3333" } });
    await syncBPromise;
    await flushMicrotasks();
    state = run();
    expect(state.busy).toBeNull();
    expect(state.status?.bundle_hash).toBe("bbbb3333");
  });
});

describe("useMachineConfigState & useMachineCLIInstall concurrency", () => {
  const configA: GetMachineConfigResponse = {
    machine_id: "m-a",
    machine_name: "Mac Studio",
    mode: "control",
    os: "darwin",
    home_dir: "/Users/a",
    allowed_roots: ["/Users/a/codes"],
    unrestricted_root_warning: false,
    enabled_clis: ["agy"],
    supported_clis: ["codex", "omp", "kimi-code", "agy"],
    cli_policies: {},
  };

  const configB: GetMachineConfigResponse = {
    machine_id: "m-b",
    machine_name: "Linux Box",
    mode: "control",
    os: "linux",
    home_dir: "/home/b",
    allowed_roots: ["/home/b/work"],
    unrestricted_root_warning: false,
    enabled_clis: ["agy"],
    supported_clis: ["codex", "omp", "kimi-code", "agy"],
    cli_policies: {},
  };

  const quickEnableJob: CLIInstallJobSnapshot = {
    job_id: "job-1",
    machine_id: "m-a",
    cli: "codex",
    action: "install",
    status: "succeeded",
    used_proxy: false,
    started_at: 1700000100,
    updated_at: 1700000110,
    finished_at: 1700000110,
    resolved_path: "/usr/local/bin/codex",
    needs_binary_path_pin: true,
  };

  it("clears savingConfig cleanly when loadMachineConfig() runs concurrently during executeSaveConfig()", async () => {
    const savedConfigA: GetMachineConfigResponse = {
      ...configA,
      machine_name: "Mac Studio Renamed",
    };
    const staleConfigA: GetMachineConfigResponse = {
      ...configA,
      machine_name: "Stale Config Name",
    };

    let resolveSave!: (v: unknown) => void;
    let resolveLoad1!: (v: unknown) => void;
    let resolveLoad2!: (v: unknown) => void;
    let getConfigCount = 0;

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionUpdateMachineConfig) {
        return await new Promise((resolve) => {
          resolveSave = resolve;
        });
      }
      if (action === ActionGetMachineConfig) {
        getConfigCount += 1;
        if (getConfigCount === 1) {
          return await new Promise((resolve) => {
            resolveLoad1 = resolve;
          });
        }
        return await new Promise((resolve) => {
          resolveLoad2 = resolve;
        });
      }
      return { type: "rpc_response", payload: { clis: [] } };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);

    const run = () =>
      renderHook(() =>
        useMachineConfigState({
          client,
          vault,
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialMachineConfig: configA,
          skipInitialFetch: true,
        })
      );

    let state = run();
    state.setConfigDraft((prev) =>
      prev ? { ...prev, machineName: "Mac Studio Renamed" } : prev
    );
    state = run();

    // Start save
    const savePromise = state.executeSaveConfig(false);
    await flushMicrotasks(2);
    state = run();
    expect(state.savingConfig).toBe(true);

    // Concurrent loadMachineConfig #1 resolves BEFORE save finishes
    const load1Promise = state.loadMachineConfig();
    await flushMicrotasks(2);
    resolveLoad1({ type: "rpc_response", payload: staleConfigA });
    await load1Promise;
    state = run();
    expect(state.loadingConfig).toBe(false);
    expect(state.savingConfig).toBe(true);

    // Concurrent loadMachineConfig #2 starts while save is in flight and resolves AFTER save finishes
    const load2Promise = state.loadMachineConfig();
    await flushMicrotasks(2);
    state = run();
    expect(state.loadingConfig).toBe(true);

    // Save finishes -> commits savedConfigA and clears savingConfig + loadingConfig
    resolveSave({
      type: "rpc_response",
      payload: { config: savedConfigA, backup_created: false, warnings: [] },
    });
    await savePromise;
    await flushMicrotasks();
    state = run();
    expect(state.savingConfig).toBe(false);
    expect(state.loadingConfig).toBe(false);
    expect(state.machineConfig?.machine_name).toBe("Mac Studio Renamed");

    // Late loadMachineConfig #2 must be discarded without overwriting saved config or sticking loadingConfig
    resolveLoad2({ type: "rpc_response", payload: staleConfigA });
    await load2Promise;
    await flushMicrotasks();
    state = run();
    expect(state.machineConfig?.machine_name).toBe("Mac Studio Renamed");
    expect(state.loadingConfig).toBe(false);
    expect(state.savingConfig).toBe(false);
  });

  it("prevents overlapping executeSaveConfig and handleQuickEnableCLI from sticking savingConfig or quickEnablingCli", async () => {
    const quickEnabledConfigA: GetMachineConfigResponse = {
      ...configA,
      enabled_clis: ["agy", "codex"],
    };
    const renamedConfigA: GetMachineConfigResponse = {
      ...configA,
      machine_name: "Mac Studio Renamed",
    };

    let resolveWrite!: (v: unknown) => void;
    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionUpdateMachineConfig) {
        return await new Promise((resolve) => {
          resolveWrite = resolve;
        });
      }
      return { type: "rpc_response", payload: { clis: [] } };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);

    const run = () =>
      renderHook(() => {
        const config = useMachineConfigState({
          client,
          vault,
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialMachineConfig: configA,
          skipInitialFetch: true,
        });
        const cli = useMachineCLIInstall({
          client,
          vault,
          machine: machineA,
          machineConfig: config.machineConfig,
          savingConfig: config.savingConfig,
          commitSignedConfigUpdate: config.commitSignedConfigUpdate,
          onDiscoveryNeeded: config.loadBinaryDiscovery,
          onRequestUnlock: vi.fn(),
          skipInitialFetch: true,
        });
        return { config, cli };
      });

    let state = run();
    state.config.setConfigDraft((prev) =>
      prev ? { ...prev, machineName: "Mac Studio Renamed" } : prev
    );
    state = run();

    // Case 1: handleQuickEnableCLI in flight, overlapping executeSaveConfig invoked before re-render
    const quickPromise = state.cli.handleQuickEnableCLI("codex", quickEnableJob);
    const overlappingSavePromise = state.config.executeSaveConfig(false);
    await overlappingSavePromise;
    await flushMicrotasks(2);
    state = run();

    // Overlapping save must clear savingConfig immediately without invalidating quick-enable
    expect(state.config.savingConfig).toBe(false);
    expect(state.cli.quickEnablingCli).toBe("codex");
    expect(vault.signWriteEnvelope).toHaveBeenCalledTimes(1);

    resolveWrite({
      type: "rpc_response",
      payload: { config: quickEnabledConfigA, backup_created: false, warnings: [] },
    });
    await quickPromise;
    await flushMicrotasks();
    state = run();
    expect(state.cli.quickEnablingCli).toBeNull();
    expect(state.config.machineConfig?.enabled_clis).toEqual(["agy", "codex"]);

    // Case 2: executeSaveConfig in flight, overlapping handleQuickEnableCLI invoked before re-render
    state.config.setConfigDraft((prev) =>
      prev ? { ...prev, machineName: "Mac Studio Renamed" } : prev
    );
    state = run();

    const savePromise = state.config.executeSaveConfig(false);
    const overlappingQuickPromise = state.cli.handleQuickEnableCLI("omp", {
      ...quickEnableJob,
      job_id: "job-2",
      cli: "omp",
      resolved_path: "/usr/local/bin/omp",
    });
    await overlappingQuickPromise;
    await flushMicrotasks(2);
    state = run();

    // Overlapping quick-enable must clear quickEnablingCli immediately without invalidating save
    expect(state.cli.quickEnablingCli).toBeNull();
    expect(state.config.savingConfig).toBe(true);
    expect(vault.signWriteEnvelope).toHaveBeenCalledTimes(2);

    resolveWrite({
      type: "rpc_response",
      payload: { config: renamedConfigA, backup_created: false, warnings: [] },
    });
    await savePromise;
    await flushMicrotasks();
    state = run();
    expect(state.config.savingConfig).toBe(false);
    expect(state.config.machineConfig?.machine_name).toBe("Mac Studio Renamed");
  });

  it("preserves MF-2 cross-machine isolation so Machine A late save never clears Machine B savingConfig", async () => {
    let resolveSaveA!: (v: unknown) => void;
    let resolveSaveB!: (v: unknown) => void;
    const rpc = vi.fn(async (machineId: string, action: string) => {
      if (action === ActionUpdateMachineConfig && machineId === "m-a") {
        return await new Promise((resolve) => {
          resolveSaveA = resolve;
        });
      }
      if (action === ActionUpdateMachineConfig && machineId === "m-b") {
        return await new Promise((resolve) => {
          resolveSaveB = resolve;
        });
      }
      if (action === ActionGetMachineConfig && machineId === "m-b") {
        return { type: "rpc_response", payload: configB };
      }
      return { type: "rpc_response", payload: { clis: [] } };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);
    let activeMachine: MachineInfo = machineA;

    const run = () =>
      renderHook(() =>
        useMachineConfigState({
          client,
          vault,
          machine: activeMachine,
          onRequestUnlock: vi.fn(),
          initialMachineConfig: configA,
          skipInitialFetch: true,
        })
      );

    let state = run();
    state.setConfigDraft((prev) =>
      prev ? { ...prev, machineName: "Mac Studio A2" } : prev
    );
    state = run();

    const saveAPromise = state.executeSaveConfig(false);
    await flushMicrotasks(2);
    state = run();
    expect(state.savingConfig).toBe(true);

    // Switch to Machine B -> resets savingConfig and loads configB
    activeMachine = machineB;
    state = run();
    await flushMicrotasks();
    state = run();
    expect(state.savingConfig).toBe(false);
    expect(state.machineConfig?.machine_id).toBe("m-b");

    // Start save on Machine B
    state.setConfigDraft((prev) =>
      prev ? { ...prev, machineName: "Linux Box B2" } : prev
    );
    state = run();
    const saveBPromise = state.executeSaveConfig(false);
    await flushMicrotasks(2);
    state = run();
    expect(state.savingConfig).toBe(true);

    // Machine A's late response arrives -> must be discarded and must NOT clear Machine B's savingConfig
    resolveSaveA({
      type: "rpc_response",
      payload: {
        config: { ...configA, machine_name: "Mac Studio A2" },
        backup_created: false,
        warnings: [],
      },
    });
    await saveAPromise;
    await flushMicrotasks();
    state = run();
    expect(state.savingConfig).toBe(true);
    expect(state.machineConfig?.machine_id).toBe("m-b");

    // Machine B's save finishes cleanly
    resolveSaveB({
      type: "rpc_response",
      payload: {
        config: { ...configB, machine_name: "Linux Box B2" },
        backup_created: false,
        warnings: [],
      },
    });
    await saveBPromise;
    await flushMicrotasks();
    state = run();
    expect(state.savingConfig).toBe(false);
    expect(state.machineConfig?.machine_name).toBe("Linux Box B2");
  });
});
