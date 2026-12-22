import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, VaultKeyManager } from "@hydra/protocol";
import { translate, type TranslateFn } from "../../i18n/index.js";
import {
  useTasksActions,
  type UseTasksActionsOptions,
} from "./useTasksActions.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useCallback,
    },
    useState,
    useCallback,
  };
});

function renderHook<T>(fn: () => T): T {
  hookState.cursor = 0;
  hookState.dirty = false;
  return fn();
}

function resetHarness() {
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
}

const tEn: TranslateFn = (key, params) => translate("en", key, params);

function makeVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: vi.fn(() => unlocked),
    signWriteEnvelope: vi.fn(async (_machineId: string, action: string, payload: unknown) => ({
      action,
      payload,
      nonce: "n-1",
      ts: 1700000000,
      sig: "sig-1",
    })),
  } as unknown as VaultKeyManager;
}

describe("useTasksActions", () => {
  afterEach(() => {
    resetHarness();
    vi.restoreAllMocks();
  });

  it("gates sendSigned on vault unlock without calling RPC", async () => {
    const rpc = vi.fn();
    const onRequestUnlock = vi.fn();
    const refreshAll = vi.fn(async () => {});
    const setErr = vi.fn();

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(false),
      machineId: "m-1",
      refreshAll,
      onRequestUnlock,
      setErr,
      t: tEn,
    };

    const { sendSigned } = renderHook(() => useTasksActions(opts));
    await sendSigned("archive_tasks", { older_than_hours: 0 });

    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
    expect(refreshAll).not.toHaveBeenCalled();
  });

  it("dispatches single signed action and refreshes on success", async () => {
    const rpc = vi.fn(async () => ({ payload: { ok: true } }));
    const onRequestUnlock = vi.fn();
    const refreshAll = vi.fn(async () => {});
    const setErr = vi.fn();
    const vault = makeVault(true);

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault,
      machineId: "m-1",
      refreshAll,
      onRequestUnlock,
      setErr,
      t: tEn,
    };

    const { sendSigned } = renderHook(() => useTasksActions(opts));
    await sendSigned("approve_task_group", { group_id: "tg-1" });

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith("m-1", "approve_task_group", {
      group_id: "tg-1",
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(setErr).toHaveBeenCalledWith("");
    expect(refreshAll).toHaveBeenCalledTimes(1);
    expect(renderHook(() => useTasksActions(opts)).busyAction).toBe(false);
  });

  it("sets error and skips refresh when single signed action fails", async () => {
    const rpc = vi.fn(async () => ({ error: { code: "denied", message: "forbidden" } }));
    const refreshAll = vi.fn(async () => {});
    const setErr = vi.fn();

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m-1",
      refreshAll,
      onRequestUnlock: vi.fn(),
      setErr,
      t: tEn,
    };

    const { sendSigned } = renderHook(() => useTasksActions(opts));
    await sendSigned("cleanup_worktree", { worktree_path: "/tmp/wt" });

    expect(setErr).toHaveBeenCalledWith("forbidden");
    expect(refreshAll).not.toHaveBeenCalled();
  });

  it("executes batch signed actions sequentially and aggregates partial failures", async () => {
    let call = 0;
    const rpc = vi.fn(async () => {
      call++;
      if (call === 1) return { payload: { ok: true } };
      if (call === 2) return { error: { code: "err", message: "bot A failed" } };
      return { error: { code: "err", message: "bot B failed" } };
    });
    const refreshAll = vi.fn(async () => {});
    const setErr = vi.fn();

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m-1",
      refreshAll,
      onRequestUnlock: vi.fn(),
      setErr,
      t: tEn,
    };

    const { sendSignedBatch } = renderHook(() => useTasksActions(opts));
    await sendSignedBatch([
      { action: "trust_bot", payload: { bot_id: "b1" } },
      { action: "trust_bot", payload: { bot_id: "b2" } },
      { action: "trust_bot", payload: { bot_id: "b3" } },
    ]);

    expect(rpc).toHaveBeenCalledTimes(3);
    expect(setErr).toHaveBeenCalledWith(
      tEn("tasks.batchFailed", { failed: 2, total: 3, first: "bot A failed" })
    );
    // At least one succeeded, so refreshAll must run
    expect(refreshAll).toHaveBeenCalledTimes(1);
  });

  it("skips refresh when every item in a batch fails and reports single failure directly", async () => {
    const rpc = vi.fn(async () => ({ error: { code: "err", message: "only failure" } }));
    const refreshAll = vi.fn(async () => {});
    const setErr = vi.fn();

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m-1",
      refreshAll,
      onRequestUnlock: vi.fn(),
      setErr,
      t: tEn,
    };

    const { sendSignedBatch } = renderHook(() => useTasksActions(opts));
    await sendSignedBatch([{ action: "trust_bot", payload: { bot_id: "b1" } }]);

    expect(setErr).toHaveBeenCalledWith("only failure");
    expect(refreshAll).not.toHaveBeenCalled();
  });

  it("aborts remaining batch items immediately if vault locks mid-batch", async () => {
    let unlocked = true;
    const vault = {
      isUnlocked: vi.fn(() => unlocked),
      signWriteEnvelope: vi.fn(async (_machineId: string, action: string, payload: unknown) => {
        if ((payload as { bot_id: string }).bot_id === "b1") {
          return { action, payload, nonce: "n-1", ts: 1, sig: "s-1" };
        }
        // Simulate vault locking before second item completes
        unlocked = false;
        throw new Error("vault locked");
      }),
    } as unknown as VaultKeyManager;

    const rpc = vi.fn(async () => ({ payload: { ok: true } }));
    const refreshAll = vi.fn(async () => {});
    const onRequestUnlock = vi.fn();
    const setErr = vi.fn();

    const opts: UseTasksActionsOptions = {
      client: { rpc } as unknown as HydraClient,
      vault,
      machineId: "m-1",
      refreshAll,
      onRequestUnlock,
      setErr,
      t: tEn,
    };

    const { sendSignedBatch } = renderHook(() => useTasksActions(opts));
    await sendSignedBatch([
      { action: "trust_bot", payload: { bot_id: "b1" } },
      { action: "trust_bot", payload: { bot_id: "b2" } },
      { action: "trust_bot", payload: { bot_id: "b3" } },
    ]);

    // b3 must never be attempted after vault locked on b2
    expect(vault.signWriteEnvelope).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(refreshAll).toHaveBeenCalledTimes(1);
  });
});
