import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionListWorkroomSchedules,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type CoworkerTemplate,
  type HydraClient,
  type WorkroomFeedFilter,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
} from "@hydra/protocol";
import {
  clearAllRuntimeMemoryCaches,
  clearMachineRuntimeMemoryCaches,
} from "../cache/cacheLifecycle.js";
import { buildWorkroomCacheKey, workroomCache } from "../cache/workroomCache.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import { useWorkroomSchedules } from "./useWorkroomSchedules.js";
import { useCoworkersDiscovery } from "./useCoworkersDiscovery.js";
import { useWorkroomMutations } from "./useWorkroomMutations.js";
import { useActiveWorkroomSlot } from "./useActiveWorkroomSlot.js";
import { useCoworkersData } from "./useCoworkersData.js";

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
      const value = typeof init === "function" ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        const slot = hookHarness.slots[idx] as { value: unknown; setState: (n: unknown) => void };
        slot.value =
          typeof next === "function"
            ? (next as (prev: unknown) => unknown)(slot.value)
            : next;
      };
      hookHarness.slots.push({ value, setState });
    }
    const slot = hookHarness.slots[idx] as { value: unknown; setState: (n: unknown) => void };
    return [slot.value, slot.setState];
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
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  return { ...actual, useState, useRef, useCallback, useMemo, useEffect };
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
  const changedIndices: number[] = [];
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevEffectDeps[idx], eff.deps)) {
      changedIndices.push(idx);
    }
  });
  for (const idx of changedIndices) {
    const prevCleanup = hookHarness.effectCleanups[idx];
    if (typeof prevCleanup === "function") prevCleanup();
  }
  for (const idx of changedIndices) {
    const eff = hookHarness.effects[idx]!;
    hookHarness.prevEffectDeps[idx] = eff.deps;
    hookHarness.effectCleanups[idx] = eff.fn();
  }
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
  useUiModalStore.getState().resetModals();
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

describe("useActiveWorkroomSlot", () => {
  it("handles cache-hit and cache-miss transitions across setFeedFilter and selectWorkroom while enforcing #3787 H1", () => {
    const getWorkroomCalls: Array<{ machineId: string; params: Record<string, unknown> }> = [];
    const getWorkroom = vi.fn((machineId: string, params: Record<string, unknown>) => {
      getWorkroomCalls.push({ machineId, params });
      return new Promise(() => {});
    });
    const client = { getWorkroom } as unknown as HydraClient;

    const room1 = makeRoom({ id: "wr-1", title: "Room 1" });
    const room2 = makeRoom({ id: "wr-2", title: "Room 2" });
    const msg1 = makeMessage({ id: 10, room_id: "wr-1", body_md: "Room 1 owner msg" });
    const msg1All = makeMessage({ id: 11, room_id: "wr-1", body_md: "Room 1 all msg" });
    const msg2Owner = makeMessage({ id: 20, room_id: "wr-2", body_md: "Room 2 cached msg" });

    // Pre-seed cache for wr-1 ("all" filter) and wr-2 ("owner" filter)
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "wr-1",
      filter: "all",
      workroom: room1,
      messages: [msg1All],
      referencedMessagesById: { 10: msg1 },
      hasMore: true,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: true,
    });
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "wr-2",
      filter: "owner",
      workroom: room2,
      messages: [msg2Owner],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });

    let selectedWorkroomId: string | null = "wr-1";
    const selectedWorkroomIdRef = { current: "wr-1" as string | null };
    let selectedWorkroomDetail: WorkroomSummary | null = room1;
    let workrooms: WorkroomSummary[] = [room1, room2];
    const unmountedRef = { current: false };
    const workroomsInitializedForMachineRef = { current: "m1" as string | null };
    const onExternalWorkroomSelectedRef = { current: undefined as (() => void) | undefined };
    const resetSchedules = vi.fn();

    const render = () =>
      renderHarness(() =>
        useActiveWorkroomSlot({
          client,
          activeMachineId: "m1",
          isOnline: true,
          syncGeneration: 0,
          seedWorkrooms: [room1, room2],
          resolvedInitialRoomId: "wr-1",
          resolvedInitialFilter: "owner",
          initialSelectedWorkroomId: "wr-1",
          initialMessages: [msg1],
          selectedWorkroomId,
          selectedWorkroomIdRef,
          selectedWorkroomDetail,
          selectedWorkroomEpochMsgId: 0,
          setSelectedWorkroomDetail: (u) => {
            selectedWorkroomDetail =
              typeof u === "function" ? u(selectedWorkroomDetail) : u;
          },
          setSelectedWorkroomId: (u) => {
            selectedWorkroomId = typeof u === "function" ? u(selectedWorkroomId) : u;
            selectedWorkroomIdRef.current = selectedWorkroomId;
          },
          setWorkrooms: (u) => {
            workrooms = typeof u === "function" ? u(workrooms) : u;
          },
          setRoomActionErr: vi.fn(),
          unmountedRef,
          workroomsInitializedForMachineRef,
          onExternalWorkroomSelectedRef,
          resetSchedules,
        })
      );

    let slot = render();
    expect(slot.hydratedSlotKeyRef.current).toBe(buildWorkroomCacheKey("m1", "wr-1", "owner"));
    expect(slot.messages.map((m) => m.id)).toEqual([10]);

    // 1. Cache-hit setFeedFilter ("owner" -> "all"):
    // persists previous hydrated ("owner") slot, hydrates ("all") slot in 0ms, fires silent incremental load.
    slot.setFeedFilter("all");
    slot = render();
    expect(workroomCache.getWorkroom("m1", "wr-1", "owner")?.messages.map((m) => m.id)).toEqual([
      10,
    ]);
    expect(slot.feedFilter).toBe("all");
    expect(slot.messages.map((m) => m.id)).toEqual([11]);
    expect(slot.referencedMessagesById[10]?.id).toBe(10);
    expect(slot.hasMoreMessages).toBe(true);
    expect(slot.historyExpanded).toBe(true);
    expect(slot.loadingRoom).toBe(false);
    expect(slot.hydratedSlotKeyRef.current).toBe(buildWorkroomCacheKey("m1", "wr-1", "all"));
    expect(getWorkroomCalls.at(-1)?.params).not.toHaveProperty("filter");
    expect(getWorkroomCalls.at(-1)).toMatchObject({
      machineId: "m1",
      params: { room_id: "wr-1", after_msg_id: 11 },
    });

    // 2. Cache-miss selectWorkroom ("wr-1" -> "wr-3"):
    // persists leaving hydrated slot, resets schedules, clears active slot + detail, leaves hydratedSlotKeyRef null.
    slot.selectWorkroom("wr-3");
    slot = render();
    expect(resetSchedules).toHaveBeenCalledTimes(1);
    expect(workroomCache.getWorkroom("m1", "wr-1", "all")?.messages.map((m) => m.id)).toEqual([11]);
    expect(selectedWorkroomId).toBe("wr-3");
    expect(selectedWorkroomDetail).toBeNull();
    expect(slot.messages).toEqual([]);
    expect(slot.hydratedSlotKeyRef.current).toBeNull();

    // 3. #3787 H1 guard: switching from unhydrated wr-3 to cached wr-2 before wr-3 RPC resolves
    // must NOT write an empty snapshot for wr-3 into workroomCache.
    slot.selectWorkroom("wr-2");
    slot = render();
    expect(workroomCache.getWorkroom("m1", "wr-3", "owner")).toBeUndefined();
    expect(selectedWorkroomId).toBe("wr-2");
    expect(selectedWorkroomDetail?.id).toBe("wr-2");
    expect(slot.messages.map((m) => m.id)).toEqual([20]);
    expect(slot.loadingRoom).toBe(false);
    expect(slot.hydratedSlotKeyRef.current).toBe(buildWorkroomCacheKey("m1", "wr-2", "owner"));
    // Cache-hit selectWorkroom triggers silent incremental delta sync via nextRoomLoadHintRef
    expect(getWorkroomCalls.at(-1)).toMatchObject({
      machineId: "m1",
      params: { room_id: "wr-2", filter: "owner", after_msg_id: 20 },
    });

    // 4. Cache-miss setFeedFilter on wr-2 ("owner" -> "all"):
    // persists wr-2 ("owner"), clears slot, sets hydratedSlotKeyRef null, fires non-incremental load.
    slot.setFeedFilter("all");
    slot = render();
    expect(workroomCache.getWorkroom("m1", "wr-2", "owner")?.messages.map((m) => m.id)).toEqual([
      20,
    ]);
    expect(slot.messages).toEqual([]);
    expect(slot.hydratedSlotKeyRef.current).toBeNull();
    expect(getWorkroomCalls.at(-1)?.params).not.toHaveProperty("after_msg_id");
    expect(getWorkroomCalls.at(-1)?.params).not.toHaveProperty("filter");
    expect(getWorkroomCalls.at(-1)).toMatchObject({
      machineId: "m1",
      params: { room_id: "wr-2" },
    });
  });
});

describe("useCoworkersData machine-switch effect ordering", () => {
  function makeMockClient(
    rpcImpl: (machineId: string, action: string, params: Record<string, unknown>) => Promise<unknown>
  ): HydraClient {
    return {
      rpc: vi.fn(rpcImpl),
      getWorkroom: vi.fn(() => new Promise(() => {})),
      listWorkrooms: vi.fn(() => new Promise(() => {})),
      subscribeEvent: vi.fn(() => () => {}),
      listCoworkers: vi.fn(async () => ({
        type: "rpc_response",
        payload: { coworkers: [], known_scopes: [] },
      })),
    } as unknown as HydraClient;
  }

  it("does not cancel the new machine's ActionListWorkroomSchedules RPC on in-place activeMachineId transitions", async () => {
    const scheduleResolvers: Array<{ machineId: string; resolve: (val: unknown) => void }> = [];
    const client = makeMockClient((machineId, action) => {
      if (action === ActionListWorkroomSchedules) {
        return new Promise((resolve) => {
          scheduleResolvers.push({ machineId, resolve });
        });
      }
      return new Promise(() => {});
    });

    const initialWorkrooms = [makeRoom({ id: "wr-1" })];
    const initialMessages = [makeMessage({ id: 1, room_id: "wr-1" })];
    let activeMachineId = "";

    const render = () =>
      renderHarness(() =>
        useCoworkersData({
          client,
          activeMachineId,
          isOnline: true,
          syncGeneration: 0,
          initialWorkrooms,
          initialCoworkers: [],
          initialSelectedWorkroomId: "wr-1",
          initialMessages,
        })
      );

    // Mount with empty machineId (async machines hydration), then transition "" -> "m1"
    let data = render();
    expect(scheduleResolvers).toHaveLength(0);

    activeMachineId = "m1";
    data = render();
    expect(scheduleResolvers).toHaveLength(1);
    expect(scheduleResolvers[0]?.machineId).toBe("m1");

    scheduleResolvers[0]!.resolve({
      type: "rpc_response",
      payload: { schedules: [makeSchedule({ id: "sch-m1", room_id: "wr-1", enabled: true })] },
    });
    await Promise.resolve();
    await Promise.resolve();
    data = render();
    expect(data.workroomSchedules.map((s) => s.id)).toEqual(["sch-m1"]);

    // Transition "m1" -> "m2" in-place: old schedules are cleared before m2's fetch,
    // and m2's schedules response is accepted (not invalidated by a late resetSchedules()).
    activeMachineId = "m2";
    data = render();
    expect(scheduleResolvers).toHaveLength(2);
    expect(scheduleResolvers[1]?.machineId).toBe("m2");

    scheduleResolvers[1]!.resolve({
      type: "rpc_response",
      payload: { schedules: [makeSchedule({ id: "sch-m2", room_id: "wr-1", enabled: true })] },
    });
    await Promise.resolve();
    await Promise.resolve();
    data = render();
    expect(data.workroomSchedules.map((s) => s.id)).toEqual(["sch-m2"]);
  });

  it("preserves hydratedSlotKeyRef when pendingWorkroomTarget hydrates a cached room on machine switch while keeping #3787 H1 and C2-1 guards", () => {
    const client = makeMockClient(() => new Promise(() => {}));

    const roomM1 = makeRoom({ id: "wr-m1", title: "M1 Room" });
    const msgM1 = makeMessage({ id: 1, room_id: "wr-m1", body_md: "M1 message" });

    const roomM2 = makeRoom({ id: "wr-m2", title: "M2 Cached Room" });
    const msgM2 = makeMessage({ id: 99, room_id: "wr-m2", body_md: "M2 cached message" });

    workroomCache.setWorkroom({
      machineId: "m2",
      roomId: "wr-m2",
      filter: "owner",
      workroom: roomM2,
      messages: [msgM2],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });

    let activeMachineId = "m1";
    const onExternalWorkroomSelected = vi.fn();

    const render = () =>
      renderHarness(() =>
        useCoworkersData({
          client,
          activeMachineId,
          isOnline: true,
          syncGeneration: 0,
          onExternalWorkroomSelected,
          initialWorkrooms: [roomM1],
          initialCoworkers: [],
          initialSelectedWorkroomId: "wr-m1",
          initialMessages: [msgM1],
        })
      );

    let data = render();
    expect(data.selectedWorkroomId).toBe("wr-m1");
    expect(data.messages.map((m) => m.id)).toEqual([1]);

    // Queue a pendingWorkroomTarget for m2's cached room, then switch activeMachineId m1 -> m2
    useUiModalStore.getState().requestOpenWorkroom("m2", "wr-m2");
    activeMachineId = "m2";
    data = render();
    // Re-render to observe state committed by selectWorkroom inside pendingWorkroomTarget effect
    data = render();

    // 1. m1's room was persisted by m1's cleanup; m2::wr-m1 was NOT polluted with m1's messages.
    expect(workroomCache.getWorkroom("m1", "wr-m1", "owner")?.messages.map((m) => m.id)).toEqual([
      1,
    ]);
    expect(workroomCache.getWorkroom("m2", "wr-m1", "owner")).toBeUndefined();
    expect(onExternalWorkroomSelected).toHaveBeenCalledTimes(1);
    expect(useUiModalStore.getState().pendingWorkroomTarget).toBeNull();
    expect(data.selectedWorkroomId).toBe("wr-m2");
    expect(data.messages.map((m) => m.id)).toEqual([99]);

    // 2. Evict m2::wr-m2::owner from cache, then switch filter ("owner" -> "all") BEFORE
    // background delta sync resolves. Because hydratedSlotKeyRef was NOT clobbered to null
    // by the parent's machine-switch effect, persistHydratedSlotSnapshot writes it back!
    workroomCache.deleteWorkroom("m2", "wr-m2");
    expect(workroomCache.getWorkroom("m2", "wr-m2", "owner")).toBeUndefined();

    data.setFeedFilter("all");
    data = render();
    expect(workroomCache.getWorkroom("m2", "wr-m2", "owner")?.messages.map((m) => m.id)).toEqual([
      99,
    ]);

    // 3. #3787 H1 guard: "all" filter on wr-m2 was a cache miss (unhydrated), so switching back
    // to "owner" before its RPC resolves must NOT write an empty snapshot to m2::wr-m2::all.
    data.setFeedFilter("owner");
    data = render();
    expect(workroomCache.getWorkroom("m2", "wr-m2", "all")).toBeUndefined();
    expect(data.messages.map((m) => m.id)).toEqual([99]);

    // 4. C2-1 cache-epoch guard: clearing m2's caches before unmount prevents unmount cleanup
    // from resurrecting m2::wr-m2::owner in workroomCache.
    clearMachineRuntimeMemoryCaches("m2");
    resetHarness();
    expect(workroomCache.getWorkroom("m2", "wr-m2", "owner")).toBeUndefined();
  });
});
