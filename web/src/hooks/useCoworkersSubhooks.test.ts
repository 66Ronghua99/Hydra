import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CoworkerScopeSummary,
  CoworkerSummary,
  CoworkerTemplate,
  HydraClient,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSchedule,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  clearAllRuntimeMemoryCaches,
  clearMachineRuntimeMemoryCaches,
} from "../cache/cacheLifecycle.js";
import { buildWorkroomCacheKey, workroomCache } from "../cache/workroomCache.js";
import { useWorkroomSchedules } from "./useWorkroomSchedules.js";
import { useCoworkersDiscovery } from "./useCoworkersDiscovery.js";
import { useWorkroomMutations } from "./useWorkroomMutations.js";

const hookHarness = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as unknown[],
  effects: [] as Array<{ deps?: unknown[]; fn: () => void | (() => void) }>,
  prevEffectDeps: [] as Array<unknown[] | undefined>,
  effectCleanups: [] as Array<void | (() => void)>,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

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
  return { ...actual, useState, useRef, useCallback, useEffect };
});

function resetHarness() {
  for (const cleanup of hookHarness.effectCleanups) {
    if (typeof cleanup === "function") cleanup();
  }
  hookHarness.cursor = 0;
  hookHarness.slots.length = 0;
  hookHarness.effects.length = 0;
  hookHarness.prevEffectDeps.length = 0;
  hookHarness.effectCleanups.length = 0;
}

function renderHarness<T>(fn: () => T): T {
  hookHarness.cursor = 0;
  hookHarness.effects.length = 0;
  const res = fn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevEffectDeps[idx], eff.deps)) {
      const prevCleanup = hookHarness.effectCleanups[idx];
      if (typeof prevCleanup === "function") prevCleanup();
      hookHarness.prevEffectDeps[idx] = eff.deps;
      hookHarness.effectCleanups[idx] = eff.fn();
    }
  });
  return res;
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "wr-1",
    title: "Test Room",
    status: "active",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [],
    message_count: 1,
    active_schedule_count: 0,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeSchedule(overrides: Partial<WorkroomSchedule> = {}): WorkroomSchedule {
  return {
    id: "sch-1",
    room_id: "wr-1",
    name: "Daily Standup",
    cron_expr: "0 9 * * *",
    timezone: "UTC",
    recipients: [],
    prompt_md: "Share status",
    enabled: true,
    skip_if_busy: true,
    created_by_type: "owner",
    created_by_id: "owner",
    run_count: 0,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id: 42,
    room_id: "wr-1",
    sender_type: "owner",
    sender_id: "owner",
    recipients: ["staff-eng"],
    kind: "message",
    body_md: "Ship it",
    created_at: 1700000200,
    ...overrides,
  };
}

afterEach(() => {
  resetHarness();
  clearAllRuntimeMemoryCaches();
});

describe("useWorkroomSchedules", () => {
  it("upserts/removes schedules for the selected room, syncs active_schedule_count, and invalidates in-flight fetches on resetSchedules", async () => {
    let resolveRpc!: (val: unknown) => void;
    const rpc = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        })
    );
    const client = { rpc } as unknown as Pick<HydraClient, "rpc">;

    let rooms = [makeRoom({ id: "wr-1", active_schedule_count: 0 })];
    let detail: WorkroomSummary | null = rooms[0]!;
    const setWorkrooms = (updater: React.SetStateAction<WorkroomSummary[]>) => {
      rooms = typeof updater === "function" ? updater(rooms) : updater;
    };
    const setSelectedWorkroomDetail = (
      updater: React.SetStateAction<WorkroomSummary | null>
    ) => {
      detail = typeof updater === "function" ? updater(detail) : updater;
    };

    const selectedWorkroomIdRef = { current: "wr-1" as string | null };
    const unmountedRef = { current: false };

    const render = () =>
      renderHarness(() =>
        useWorkroomSchedules({
          client,
          activeMachineId: "m1",
          isOnline: true,
          syncGeneration: 0,
          selectedWorkroomId: "wr-1",
          selectedWorkroomIdRef,
          unmountedRef,
          initialSchedules: [],
          initialSelectedWorkroomId: "wr-1",
          setWorkrooms,
          setSelectedWorkroomDetail,
        })
      );

    let hook = render();
    expect(rpc).not.toHaveBeenCalled();

    // Upsert enabled schedule -> count becomes 1
    hook.applyScheduleUpsert(makeSchedule({ id: "sch-1", enabled: true }));
    hook = render();
    expect(hook.workroomSchedules).toHaveLength(1);
    expect(rooms[0]?.active_schedule_count).toBe(1);
    expect(detail?.active_schedule_count).toBe(1);

    // Upsert for another room -> ignored
    hook.applyScheduleUpsert(makeSchedule({ id: "sch-other", room_id: "wr-2", enabled: true }));
    hook = render();
    expect(hook.workroomSchedules).toHaveLength(1);

    // Disable existing schedule -> count becomes 0
    hook.applyScheduleUpsert(makeSchedule({ id: "sch-1", enabled: false }));
    hook = render();
    expect(rooms[0]?.active_schedule_count).toBe(0);

    // Remove schedule -> list empty
    hook.applyScheduleRemoved("wr-1", "sch-1");
    hook = render();
    expect(hook.workroomSchedules).toHaveLength(0);

    // Start an in-flight loadWorkroomSchedules, then call resetSchedules() before it resolves
    const pending = hook.loadWorkroomSchedules("wr-1");
    hook = render();
    expect(hook.loadingSchedules).toBe(true);

    hook.resetSchedules();
    hook = render();
    expect(hook.loadingSchedules).toBe(false);
    expect(hook.workroomSchedules).toEqual([]);

    // Stale RPC resolution must be ignored because resetSchedules bumped loadSchedulesSeqRef
    resolveRpc({
      type: "rpc_response",
      payload: { schedules: [makeSchedule({ id: "sch-stale", enabled: true })] },
    });
    await pending;
    hook = render();
    expect(hook.workroomSchedules).toEqual([]);
    expect(rooms[0]?.active_schedule_count).toBe(0);
  });
});

describe("useCoworkersDiscovery", () => {
  it("drops stale scanProjectScope and loadTemplatesOnDemand responses when cache epoch advances (C2-1)", async () => {
    let resolveScan!: (val: unknown) => void;
    let resolveTemplates!: (val: unknown) => void;
    const listCoworkers = vi.fn((_machineId: string, params?: Record<string, unknown>) => {
      if (params?.scope_root) {
        return new Promise((resolve) => {
          resolveScan = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveTemplates = resolve;
      });
    });
    const client = { listCoworkers } as unknown as Pick<HydraClient, "listCoworkers">;

    let coworkers: CoworkerSummary[] = [];
    let knownScopes: CoworkerScopeSummary[] = [];
    let templates: CoworkerTemplate[] = [];
    const unmountedRef = { current: false };

    const hook = renderHarness(() =>
      useCoworkersDiscovery({
        client,
        activeMachineId: "m1",
        isOnline: true,
        unmountedRef,
        setCoworkers: (u) => {
          coworkers = typeof u === "function" ? u(coworkers) : u;
        },
        setKnownScopes: (u) => {
          knownScopes = typeof u === "function" ? u(knownScopes) : u;
        },
        setTemplates: (u) => {
          templates = typeof u === "function" ? u(templates) : u;
        },
      })
    );

    const scanPromise = hook.scanProjectScope("/tmp/demo/");
    const tplPromise = hook.loadTemplatesOnDemand();
    // Duplicate in-flight call is deduped by templatesLoadingRef
    const tplDupPromise = hook.loadTemplatesOnDemand();
    expect(listCoworkers).toHaveBeenCalledTimes(2);

    // Advance cache clear epoch (e.g. machine revoked / logout) before RPCs return
    clearMachineRuntimeMemoryCaches("m1");

    resolveScan({
      type: "rpc_response",
      payload: {
        coworkers: [{ id: "c1", scope_root: "/tmp/demo", name: "C1" }],
        known_scopes: [],
      },
    });
    resolveTemplates({
      type: "rpc_response",
      payload: {
        templates: [{ id: "tpl-1", name: "Staff", description: "", prompt_md: "" }],
      },
    });

    const scanRes = await scanPromise;
    await Promise.all([tplPromise, tplDupPromise]);

    expect(scanRes.ok).toBe(false);
    expect(coworkers).toEqual([]);
    expect(knownScopes).toEqual([]);
    expect(templates).toEqual([]);
    expect(workroomCache.getCoworkerTemplates("m1")).toBeUndefined();
  });
});

describe("useWorkroomMutations", () => {
  it("reconciles handleWorkroomCreated and handleMessagePosted across state, seen-set, and workroomCache", () => {
    let workrooms: WorkroomSummary[] = [];
    let selectedId: string | null = null;
    const detailRef: { current: WorkroomSummary | null } = { current: null };
    let messages: WorkroomMessage[] = [];
    let hasMore = true;
    let filter: WorkroomFeedFilter = "all";

    const selectedWorkroomIdRef = { current: null as string | null };
    const feedFilterRef = { current: "all" as WorkroomFeedFilter };
    const hydratedSlotKeyRef = { current: null as string | null };
    const workroomsInitializedForMachineRef = { current: null as string | null };
    const seenMessageIdsByRoomRef = { current: new Map<string, Set<number>>() };
    const resetSchedules = vi.fn();
    const applyEpochAdvanceIfNewer = vi.fn();

    const hook = renderHarness(() =>
      useWorkroomMutations({
        activeMachineId: "m1",
        selectedWorkroomIdRef,
        feedFilterRef,
        hydratedSlotKeyRef,
        workroomsInitializedForMachineRef,
        seenMessageIdsByRoomRef,
        setWorkrooms: (u) => {
          workrooms = typeof u === "function" ? u(workrooms) : u;
        },
        setSelectedWorkroomId: (u) => {
          selectedId = typeof u === "function" ? u(selectedId) : u;
          selectedWorkroomIdRef.current = selectedId;
        },
        setSelectedWorkroomDetail: (u) => {
          detailRef.current = typeof u === "function" ? u(detailRef.current) : u;
        },
        setMessages: (u) => {
          messages = typeof u === "function" ? u(messages) : u;
        },
        setHasMoreMessages: (u) => {
          hasMore = typeof u === "function" ? u(hasMore) : u;
        },
        setFeedFilterState: (u) => {
          filter = typeof u === "function" ? u(filter) : u;
        },
        resetSchedules,
        applyEpochAdvanceIfNewer,
      })
    );

    const createdRoom = makeRoom({ id: "wr-new", message_count: 1 });
    const initMsg = makeMessage({ id: 1, room_id: "wr-new", body_md: "Welcome" });

    hook.handleWorkroomCreated({
      ok: true,
      workroom: createdRoom,
      initial_message: initMsg,
    });

    expect(resetSchedules).toHaveBeenCalledTimes(1);
    expect(selectedId).toBe("wr-new");
    expect(filter).toBe("owner");
    expect(hasMore).toBe(false);
    expect(messages.map((m) => m.id)).toEqual([1]);
    expect(seenMessageIdsByRoomRef.current.get("wr-new")?.has(1)).toBe(true);
    expect(hydratedSlotKeyRef.current).toBe(buildWorkroomCacheKey("m1", "wr-new", "owner"));
    expect(workroomCache.getWorkroom("m1", "wr-new", "owner")?.messages.map((m) => m.id)).toEqual([
      1,
    ]);

    const postedMsg = makeMessage({ id: 2, room_id: "wr-new", body_md: "Follow-up" });
    hook.handleMessagePosted({
      ok: true,
      message: postedMsg,
      workroom: { ...createdRoom, message_count: 2 },
    });

    expect(messages.map((m) => m.id)).toEqual([1, 2]);
    expect(seenMessageIdsByRoomRef.current.get("wr-new")?.has(2)).toBe(true);
    expect(workrooms[0]?.message_count).toBe(2);
    expect(detailRef.current?.message_count).toBe(2);
    expect(workroomCache.getWorkroom("m1", "wr-new", "owner")?.messages.map((m) => m.id)).toEqual([
      1, 2,
    ]);
  });
});
