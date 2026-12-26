import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionRestartMachineAgent,
  type HydraClient,
  type MachineInfo,
  type MachineSkillsStatusResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { useAgentRestartFlow } from "./useAgentRestartFlow.js";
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
    actrl_cli_available: true,
    actrl_cli_path: "/usr/local/bin/hydra",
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
    actrl_cli_available: true,
    actrl_cli_path: "/usr/bin/hydra",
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
});
