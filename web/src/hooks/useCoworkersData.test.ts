import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventCoworkerDraftJobUpdated,
  EventCoworkerRosterUpdated,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomUpdated,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type WireFrame,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { captureCacheEpoch, clearAllRuntimeMemoryCaches, clearMachineRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";
import { workroomCache } from "../cache/workroomCache.js";
import { buildMemberSessionSummary } from "../lib/workroomState.js";
import {
  computeMergedHasMore,
  mergeOlderWorkroomMessages,
  mergeWorkroomMessages,
  pickDefaultWorkroomId,
  resolveWorkroomEffectLoad,
  saveWorkroomSnapshotToCache,
  upsertDraftJobInList,
} from "./coworkersDataHelpers.js";
import { dispatchCoworkersEventFrame } from "./coworkersEventDispatch.js";
import {
  fetchCoworkersSnapshot,
  fetchOlderWorkroomMessages,
  fetchWorkroomDetail,
  type CoworkersLoadRefs,
} from "./coworkersDataFetchers.js";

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
    members: [
      {
        room_id: "wr-1",
        coworker_id: "staff-eng",
        scope_root: "",
        display_name: "Staff Engineer",
        workspace_access: { "ws-1": "rw" },
        session_agent_type: "agy",
        session_id: "sess-1",
        status: "idle",
        consecutive_failures: 0,
        last_read_msg_id: 0,
        joined_at: 1700000000,
        last_active_at: 1700000000,
      },
    ],
    message_count: 1,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<WorkroomMessage> = {}): WorkroomMessage {
  return {
    id: 10,
    room_id: "wr-1",
    sender_type: "coworker",
    sender_id: "staff-eng",
    recipients: ["owner"],
    kind: "message",
    body_md: "Hello",
    created_at: 1700000200,
    ...overrides,
  };
}

function makeRefs(overrides: Partial<CoworkersLoadRefs> = {}): CoworkersLoadRefs {
  return {
    unmountedRef: { current: false },
    loadAllSeqRef: { current: 0 },
    loadRoomSeqRef: { current: 0 },
    loadMoreSeqRef: { current: 0 },
    selectedWorkroomIdRef: { current: "wr-1" },
    workroomsInitializedForMachineRef: { current: null },
    ...overrides,
  };
}

describe("pickDefaultWorkroomId & mergeOlderWorkroomMessages", () => {
  it("preserves existing selection when still present and otherwise prioritizes needsBoss > active > pausedArchived", () => {
    const archived = makeRoom({ id: "wr-arch", status: "archived" });
    const active = makeRoom({ id: "wr-act", status: "active" });
    const needsBoss = makeRoom({
      id: "wr-boss",
      status: "paused",
      needs_owner_attention: true,
    });

    expect(pickDefaultWorkroomId("wr-act", [archived, active, needsBoss])).toBe("wr-act");
    expect(pickDefaultWorkroomId("wr-missing", [archived, active, needsBoss])).toBe("wr-boss");
    expect(pickDefaultWorkroomId(null, [archived, active])).toBe("wr-act");
    expect(pickDefaultWorkroomId(null, [archived])).toBe("wr-arch");
    expect(pickDefaultWorkroomId(null, [])).toBeNull();
  });

  it("deduplicates overlapping older messages and sorts ascending by id", () => {
    const prev = [makeMessage({ id: 20 }), makeMessage({ id: 30 })];
    const older = [makeMessage({ id: 10 }), makeMessage({ id: 20 }), makeMessage({ id: 5 })];
    const merged = mergeOlderWorkroomMessages(prev, older);
    expect(merged.map((m) => m.id)).toEqual([5, 10, 20, 30]);
  });

  it("merges same-room messages monotonically by id while preserving older pages and newer WS arrivals", () => {
    const prev = [
      makeMessage({ id: 5, body_md: "paginated older" }),
      makeMessage({ id: 10, body_md: "stale copy" }),
      makeMessage({ id: 35, body_md: "concurrent WS arrival" }),
    ];
    const incoming = [
      makeMessage({ id: 10, body_md: "fresh server copy" }),
      makeMessage({ id: 20, body_md: "missed while backgrounded" }),
      makeMessage({ id: 30, body_md: "also missed" }),
    ];
    const merged = mergeWorkroomMessages(prev, incoming);
    expect(merged.map((m) => m.id)).toEqual([5, 10, 20, 30, 35]);
    expect(merged.find((m) => m.id === 10)?.body_md).toBe("fresh server copy");
    expect(merged.find((m) => m.id === 5)?.body_md).toBe("paginated older");
    expect(merged.find((m) => m.id === 35)?.body_md).toBe("concurrent WS arrival");
  });

  it("preserves hasMoreMessages when paginated older messages precede the reloaded window", () => {
    const paginatedPrev = [makeMessage({ id: 1 }), makeMessage({ id: 20 })];
    const latestPage = [makeMessage({ id: 15 }), makeMessage({ id: 30 })];

    // User already paginated to the very beginning (prevHasMore=false), even though server says
    // there are messages before id 15 (loadedHasMore=true).
    expect(computeMergedHasMore(paginatedPrev, latestPage, false, true)).toBe(false);
    // If there were still older messages before id 1, preserve true.
    expect(computeMergedHasMore(paginatedPrev, latestPage, true, false)).toBe(true);
    // When the reloaded page starts at or before prev[0].id, adopt loadedHasMore.
    expect(computeMergedHasMore([makeMessage({ id: 15 })], latestPage, true, false)).toBe(false);
    expect(computeMergedHasMore([], latestPage, false, true)).toBe(true);
    expect(computeMergedHasMore(paginatedPrev, [], true, false)).toBe(true);
  });

  it("resolves workroom effect loading for initial mount, room switch, and syncGeneration resync", () => {
    expect(
      resolveWorkroomEffectLoad({
        selectedWorkroomId: null,
        syncGeneration: 0,
        prevSyncGeneration: 0,
        initialMessagesProvided: false,
      })
    ).toBe("clear");

    // Initial mount with initialMessages skips initial fetch
    expect(
      resolveWorkroomEffectLoad({
        selectedWorkroomId: "wr-1",
        syncGeneration: 0,
        prevSyncGeneration: 0,
        initialMessagesProvided: true,
        initialSelectedWorkroomId: "wr-1",
      })
    ).toBe("skip");

    // Subsequent syncGeneration increment triggers silent_reload even when initialMessages was set
    expect(
      resolveWorkroomEffectLoad({
        selectedWorkroomId: "wr-1",
        syncGeneration: 1,
        prevSyncGeneration: 0,
        initialMessagesProvided: true,
        initialSelectedWorkroomId: "wr-1",
      })
    ).toBe("silent_reload");

    // Normal mount / room switch triggers standard load
    expect(
      resolveWorkroomEffectLoad({
        selectedWorkroomId: "wr-2",
        syncGeneration: 1,
        prevSyncGeneration: 1,
        initialMessagesProvided: true,
        initialSelectedWorkroomId: "wr-1",
      })
    ).toBe("load");
  });
});

describe("dispatchCoworkersEventFrame", () => {
  it("ignores non-event frames and events targeting a different machine", () => {
    let coworkers: CoworkerSummary[] = [];
    const handlers = {
      getSelectedWorkroomId: () => "wr-1",
      seenMessageIdsByRoom: new Map<string, Set<number>>(),
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: (next: CoworkerSummary[]) => {
        coworkers = next;
      },
      setWorkrooms: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages: vi.fn(),
    };

    const nonEvent: WireFrame = {
      type: "rpc_response",
      machine_id: "m1",
      action: EventCoworkerRosterUpdated,
      payload: { coworkers: [] },
    };
    expect(dispatchCoworkersEventFrame(nonEvent, "m1", handlers)).toBe(false);

    const otherMachine: WireFrame = {
      type: "event",
      machine_id: "m2",
      action: EventCoworkerRosterUpdated,
      payload: { machine_id: "m2", coworkers: [{ id: "c1" }] },
    };
    expect(dispatchCoworkersEventFrame(otherMachine, "m1", handlers)).toBe(false);
    expect(coworkers).toHaveLength(0);
    expect(handlers.markWorkroomsInitialized).not.toHaveBeenCalled();
  });

  it("reconciles workroom updates, deduplicates WS message echoes, and applies member status", () => {
    let rooms: WorkroomSummary[] = [makeRoom({ id: "wr-1", message_count: 1, updated_at: 100 })];
    let detail: WorkroomSummary | null = rooms[0]!;
    let messages: WorkroomMessage[] = [makeMessage({ id: 1, room_id: "wr-1" })];
    const seenByRoom = new Map<string, Set<number>>([["wr-1", new Set([1])]]);
    const markInitialized = vi.fn();

    const handlers = {
      getSelectedWorkroomId: () => "wr-1",
      seenMessageIdsByRoom: seenByRoom,
      markWorkroomsInitialized: markInitialized,
      setCoworkers: vi.fn(),
      setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => {
        rooms = updater(rooms);
      },
      setSelectedWorkroomDetail: (
        updater:
          | WorkroomSummary
          | null
          | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
      ) => {
        detail = typeof updater === "function" ? updater(detail) : updater;
      },
      setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => {
        messages = updater(messages);
      },
    };

    // 1. New message increments message_count once and appends to selected room feed
    const msgFrame: WireFrame = {
      type: "event",
      machine_id: "m1",
      action: EventWorkroomMessage,
      payload: {
        machine_id: "m1",
        room_id: "wr-1",
        message: makeMessage({ id: 501, room_id: "wr-1", created_at: 500 }),
      },
    };
    expect(dispatchCoworkersEventFrame(msgFrame, "m1", handlers)).toBe(true);
    expect(messages.map((m) => m.id)).toEqual([1, 501]);
    expect(rooms[0]?.message_count).toBe(2);
    expect(rooms[0]?.updated_at).toBe(500);

    // 2. Duplicate WS echo for message 501 must not double-increment or duplicate feed entry
    expect(dispatchCoworkersEventFrame(msgFrame, "m1", handlers)).toBe(true);
    expect(messages.map((m) => m.id)).toEqual([1, 501]);
    expect(rooms[0]?.message_count).toBe(2);

    // 3. Member status event updates both list and selected detail
    const statusFrame: WireFrame = {
      type: "event",
      machine_id: "m1",
      action: EventWorkroomMemberStatus,
      payload: {
        machine_id: "m1",
        room_id: "wr-1",
        member: {
          ...rooms[0]!.members[0]!,
          status: "running",
          session_id: "sess-2",
        },
      },
    };
    expect(dispatchCoworkersEventFrame(statusFrame, "m1", handlers)).toBe(true);
    expect(rooms[0]?.members[0]?.status).toBe("running");
    expect(detail?.members[0]?.session_id).toBe("sess-2");

    // 4. WorkroomUpdated marks initialized and updates selected detail
    const updatedFrame: WireFrame = {
      type: "event",
      machine_id: "m1",
      action: EventWorkroomUpdated,
      payload: {
        machine_id: "m1",
        workroom: makeRoom({ id: "wr-1", title: "Renamed Room" }),
      },
    };
    expect(dispatchCoworkersEventFrame(updatedFrame, "m1", handlers)).toBe(true);
    expect(markInitialized).toHaveBeenCalledWith("m1");
    expect(detail?.title).toBe("Renamed Room");
  });
});

describe("sequence-guarded async loaders", () => {
  it("drops stale fetchCoworkersSnapshot responses when superseded by a newer load", async () => {
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    let call = 0;

    const client = {
      listWorkrooms: vi.fn(() => {
        call += 1;
        return new Promise((resolve) => {
          if (call === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        });
      }),
      listCoworkers: vi.fn().mockResolvedValue({ payload: { coworkers: [], templates: [] } }),
    };

    const refs = makeRefs();
    let rooms: WorkroomSummary[] = [];
    let loading = false;

    const firstPromise = fetchCoworkersSnapshot({
      client: client as never,
      activeMachineId: "m1",
      isOnline: true,
      refs,
      setLoading: (v) => {
        loading = v;
      },
      setError: vi.fn(),
      setWorkrooms: (next) => {
        rooms = next;
      },
      setSelectedWorkroomId: vi.fn(),
      setCoworkers: vi.fn(),
      setTemplates: vi.fn(),
    });

    const secondPromise = fetchCoworkersSnapshot({
      client: client as never,
      activeMachineId: "m1",
      isOnline: true,
      refs,
      setLoading: (v) => {
        loading = v;
      },
      setError: vi.fn(),
      setWorkrooms: (next) => {
        rooms = next;
      },
      setSelectedWorkroomId: vi.fn(),
      setCoworkers: vi.fn(),
      setTemplates: vi.fn(),
    });

    // Second finishes first with fresh data
    resolveSecond({ payload: { workrooms: [makeRoom({ id: "wr-fresh" })] } });
    await secondPromise;
    expect(rooms.map((r) => r.id)).toEqual(["wr-fresh"]);
    expect(loading).toBe(false);

    // First resolves late with stale data — must be ignored
    resolveFirst({ payload: { workrooms: [makeRoom({ id: "wr-stale" })] } });
    await firstPromise;
    expect(rooms.map((r) => r.id)).toEqual(["wr-fresh"]);
    expect(refs.workroomsInitializedForMachineRef.current).toBe("m1");
  });

  it("drops fetchWorkroomDetail response if selected room changed mid-flight", async () => {
    let resolveRoom!: (v: unknown) => void;
    const client = {
      getWorkroom: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRoom = resolve;
          })
      ),
    };

    const refs = makeRefs({ selectedWorkroomIdRef: { current: "wr-1" } });
    const setSelectedWorkroomDetail = vi.fn();
    const setMessages = vi.fn();
    const recordSeenMessages = vi.fn();

    const p = fetchWorkroomDetail({
      client: client as never,
      activeMachineId: "m1",
      isOnline: true,
      roomId: "wr-1",
      refs,
      recordSeenMessages,
      setLoadingRoom: vi.fn(),
      setLoadingMoreMessages: vi.fn(),
      setRoomActionErr: vi.fn(),
      setSelectedWorkroomDetail,
      setMessages,
      setHasMoreMessages: vi.fn(),
      setWorkrooms: vi.fn(),
    });

    // User switches to wr-2 before wr-1 response arrives
    refs.selectedWorkroomIdRef.current = "wr-2";
    resolveRoom({
      payload: {
        workroom: makeRoom({ id: "wr-1" }),
        messages: [makeMessage({ id: 99, room_id: "wr-1" })],
        has_more: false,
      },
    });
    await p;

    expect(setSelectedWorkroomDetail).not.toHaveBeenCalled();
    expect(setMessages).not.toHaveBeenCalled();
    expect(recordSeenMessages).not.toHaveBeenCalled();
  });

  it("silently reloads same room without loading flash, merges missed + concurrent WS messages, and preserves pagination", async () => {
    let resolveRoom!: (v: unknown) => void;
    const client = {
      getWorkroom: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRoom = resolve;
          })
      ),
    };

    const refs = makeRefs({ selectedWorkroomIdRef: { current: "wr-1" } });
    // User already paginated back to id=1 (no more older messages) and has id=10
    let messages: WorkroomMessage[] = [
      makeMessage({ id: 1, room_id: "wr-1", body_md: "oldest" }),
      makeMessage({ id: 10, room_id: "wr-1", body_md: "existing" }),
    ];
    let hasMore = false;
    const loadingRoomCalls: boolean[] = [];
    const seenByRoom = new Map<string, Set<number>>([["wr-1", new Set([1, 10])]]);
    const recordSeenMessages = vi.fn((roomId: string, list: ReadonlyArray<Pick<WorkroomMessage, "id">>) => {
      const set = seenByRoom.get(roomId) ?? new Set<number>();
      for (const m of list) set.add(m.id);
      seenByRoom.set(roomId, set);
    });

    const p = fetchWorkroomDetail({
      client: client as never,
      activeMachineId: "m1",
      isOnline: true,
      roomId: "wr-1",
      silent: true,
      getMessages: () => messages,
      refs,
      recordSeenMessages,
      setLoadingRoom: (v) => loadingRoomCalls.push(v),
      setLoadingMoreMessages: vi.fn(),
      setRoomActionErr: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages: (updater) => {
        messages = typeof updater === "function" ? updater(messages) : updater;
      },
      setHasMoreMessages: (updater) => {
        hasMore = typeof updater === "function" ? updater(hasMore) : updater;
      },
      setWorkrooms: vi.fn(),
    });

    // While getWorkroom is in flight, a real-time WS message id=25 arrives
    messages = [...messages, makeMessage({ id: 25, room_id: "wr-1", body_md: "live ws" })];
    seenByRoom.get("wr-1")!.add(25);

    // Server returns latest page [10, 15, 20] (missed 15 and 20) with has_more=true before id=10
    resolveRoom({
      payload: {
        workroom: makeRoom({ id: "wr-1", message_count: 5 }),
        messages: [
          makeMessage({ id: 10, room_id: "wr-1", body_md: "existing" }),
          makeMessage({ id: 15, room_id: "wr-1", body_md: "missed-1" }),
          makeMessage({ id: 20, room_id: "wr-1", body_md: "missed-2" }),
        ],
        has_more: true,
      },
    });
    await p;

    // Never flashed loadingRoom=true
    expect(loadingRoomCalls).not.toContain(true);
    // Preserved paginated id=1, merged missed 15 & 20, preserved concurrent live WS id=25
    expect(messages.map((m) => m.id)).toEqual([1, 10, 15, 20, 25]);
    // Preserved hasMore=false because id=1 < loaded[0].id (10)
    expect(hasMore).toBe(false);
    // Newly fetched IDs recorded in seenMessageIdsByRoom
    expect(seenByRoom.get("wr-1")?.has(15)).toBe(true);
    expect(seenByRoom.get("wr-1")?.has(20)).toBe(true);
  });

  it("drops stale fetchOlderWorkroomMessages response when loadMoreSeqRef is bumped", async () => {
    let resolveOlder!: (v: unknown) => void;
    const client = {
      getWorkroom: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveOlder = resolve;
          })
      ),
    };

    const refs = makeRefs({ selectedWorkroomIdRef: { current: "wr-1" } });
    const setMessages = vi.fn();
    const setHasMoreMessages = vi.fn();

    const p = fetchOlderWorkroomMessages({
      client: client as never,
      activeMachineId: "m1",
      roomId: "wr-1",
      loadingMoreMessages: false,
      messages: [makeMessage({ id: 20, room_id: "wr-1" })],
      refs,
      recordSeenMessages: vi.fn(),
      setLoadingMoreMessages: vi.fn(),
      setMessages,
      setHasMoreMessages,
    });

    // Simulate room reload bumping loadMoreSeqRef
    refs.loadMoreSeqRef.current += 1;
    resolveOlder({
      payload: {
        workroom: makeRoom({ id: "wr-1" }),
        messages: [makeMessage({ id: 5, room_id: "wr-1" })],
        has_more: true,
      },
    });
    await p;

    expect(setMessages).not.toHaveBeenCalled();
    expect(setHasMoreMessages).not.toHaveBeenCalled();
  });

  it("retains failed and concurrent running draft jobs across events and removes completed jobs", () => {
    let jobs: CoworkerDraftJob[] = [];
    const onDraftJobCompleted = vi.fn();
    const handlers = {
      getSelectedWorkroomId: () => null,
      seenMessageIdsByRoom: new Map<string, Set<number>>(),
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: vi.fn(),
      setDraftJobs: (updater: (prev: CoworkerDraftJob[]) => CoworkerDraftJob[]) => {
        jobs = updater(jobs);
      },
      onDraftJobCompleted,
      setWorkrooms: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages: vi.fn(),
    };

    const prof: CoworkerDraftJob = {
      job_id: "draft-prof",
      machine_id: "m1",
      status: "running",
      prompt: "Create Professor",
      cli: "agy",
      started_at: 100,
      updated_at: 100,
    };
    const danny: CoworkerDraftJob = {
      job_id: "draft-danny",
      machine_id: "m1",
      status: "running",
      prompt: "Create Danny",
      cli: "agy",
      started_at: 200,
      updated_at: 200,
    };

    dispatchCoworkersEventFrame(
      { type: "event", action: EventCoworkerDraftJobUpdated, machine_id: "m1", payload: { machine_id: "m1", job: prof } },
      "m1",
      handlers
    );
    dispatchCoworkersEventFrame(
      { type: "event", action: EventCoworkerDraftJobUpdated, machine_id: "m1", payload: { machine_id: "m1", job: danny } },
      "m1",
      handlers
    );
    expect(jobs.map((j) => j.job_id)).toEqual(["draft-danny", "draft-prof"]);

    // Professor fails -> must stay in draftJobs alongside running Danny
    dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventCoworkerDraftJobUpdated,
        machine_id: "m1",
        payload: { machine_id: "m1", job: { ...prof, status: "failed", error: "boom", updated_at: 210 } },
      },
      "m1",
      handlers
    );
    expect(jobs).toHaveLength(2);
    expect(jobs.find((j) => j.job_id === "draft-prof")?.status).toBe("failed");

    // Danny completes -> removed from draftJobs and triggers onDraftJobCompleted
    const createdDanny: CoworkerSummary = {
      id: "danny",
      scope_root: "",
      name: "Danny",
      title: "Writer",
      runtime: { cli: "agy" },
      permissions: { cli_permission: "workspace-write" },
      trust_status: "trusted",
      config_hash: "hash-danny",
      updated_at: 220,
    };
    dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventCoworkerDraftJobUpdated,
        machine_id: "m1",
        payload: { machine_id: "m1", job: { ...danny, status: "completed", coworker: createdDanny, updated_at: 220 } },
      },
      "m1",
      handlers
    );
    expect(jobs.map((j) => j.job_id)).toEqual(["draft-prof"]);
    expect(onDraftJobCompleted).toHaveBeenCalledWith(createdDanny);
  });
});

describe("PR-2 after_msg_id delta sync (all 4 branches + dual epoch check), M13 templates & #805 member summary", () => {
  afterEach(() => {
    clearAllRuntimeMemoryCaches();
  });

  function makeLoadHarness(
    initialMessages: WorkroomMessage[],
    initialHasMore: boolean,
    initialEpochMsgId = 0,
    initialEpochCount = 0
  ) {
    let messages = [...initialMessages];
    let hasMore = initialHasMore;
    let historyExpanded = false;
    let epochMsgId = initialEpochMsgId;
    let epochCount = initialEpochCount;
    const refs: CoworkersLoadRefs = {
      unmountedRef: { current: false },
      loadAllSeqRef: { current: 0 },
      loadRoomSeqRef: { current: 0 },
      loadMoreSeqRef: { current: 0 },
      selectedWorkroomIdRef: { current: "wr-1" },
      workroomsInitializedForMachineRef: { current: "m1" },
    };
    return {
      refs,
      getState: () => ({ messages, hasMore, historyExpanded, epochMsgId, epochCount }),
      opts: {
        activeMachineId: "m1",
        isOnline: true,
        roomId: "wr-1",
        silent: true,
        incremental: true,
        getMessages: () => messages,
        getHasMoreMessages: () => hasMore,
        getHistoryExpanded: () => historyExpanded,
        getAppliedEpochMsgId: () => epochMsgId,
        setAppliedEpochMsgId: (_id: string, next: number) => {
          epochMsgId = next;
        },
        getAppliedEpochCount: () => epochCount,
        setAppliedEpochCount: (_id: string, next: number) => {
          epochCount = next;
        },
        setHistoryExpanded: (v: boolean) => {
          historyExpanded = v;
        },
        refs,
        recordSeenMessages: vi.fn(),
        setLoadingRoom: vi.fn(),
        setLoadingMoreMessages: vi.fn(),
        setRoomActionErr: vi.fn(),
        setSelectedWorkroomDetail: vi.fn(),
        setMessages: (next: WorkroomMessage[] | ((p: WorkroomMessage[]) => WorkroomMessage[])) => {
          messages = typeof next === "function" ? next(messages) : next;
        },
        setHasMoreMessages: (next: boolean | ((p: boolean) => boolean)) => {
          hasMore = typeof next === "function" ? next(hasMore) : next;
        },
        setWorkrooms: vi.fn(),
      },
    };
  }

  it("Branch 3 (!epochAdvanced && !has_more): merges delta and strictly preserves top hasMoreMessages=true", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 }), makeMessage({ id: 11 })], true, 0, 0);
    const getWorkroom = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: {
        machine_id: "m1",
        workroom: makeRoom(),
        messages: [makeMessage({ id: 12 })],
        has_more: false,
      },
    }));

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts });

    expect(getWorkroom).toHaveBeenCalledTimes(1);
    expect(getWorkroom).toHaveBeenCalledWith("m1", { room_id: "wr-1", after_msg_id: 11, limit: 80 });
    expect(h.getState().messages.map((m) => m.id)).toEqual([10, 11, 12]);
    expect(h.getState().hasMore).toBe(true);
  });

  it("Branch 1 (epochAdvanced && !has_more): atomically switches to new cycle with 0 extra RTT (detects feed_epoch_count too)", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 }), makeMessage({ id: 11 })], true, 5, 1);
    const getWorkroom = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: {
        machine_id: "m1",
        workroom: makeRoom({ feed_epoch_msg_id: 15, feed_epoch_count: 2 }),
        messages: [makeMessage({ id: 15 }), makeMessage({ id: 16 })],
        has_more: false,
      },
    }));

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts });

    expect(getWorkroom).toHaveBeenCalledTimes(1);
    expect(h.getState().messages.map((m) => m.id)).toEqual([16]);
    expect(h.getState().hasMore).toBe(false);
    expect(h.getState().epochMsgId).toBe(15);
    expect(h.getState().epochCount).toBe(2);
  });

  it("Branch 2 (epochAdvanced && has_more): issues 1 cursorless follow-up to fetch authoritative latest 80 in new epoch", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 })], false, 0, 0);
    const getWorkroom = vi
      .fn()
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom({ feed_epoch_msg_id: 20, feed_epoch_count: 1 }),
          messages: [makeMessage({ id: 21 })],
          has_more: true,
        },
      })
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom({ feed_epoch_msg_id: 20, feed_epoch_count: 1 }),
          messages: [makeMessage({ id: 120 }), makeMessage({ id: 121 })],
          has_more: true,
        },
      });

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts });

    expect(getWorkroom).toHaveBeenCalledTimes(2);
    expect(getWorkroom).toHaveBeenNthCalledWith(1, "m1", { room_id: "wr-1", after_msg_id: 10, limit: 80 });
    expect(getWorkroom).toHaveBeenNthCalledWith(2, "m1", { room_id: "wr-1", limit: 80 });
    expect(h.getState().messages.map((m) => m.id)).toEqual([120, 121]);
    expect(h.getState().hasMore).toBe(true);
  });

  it("Branch 4 (!epochAdvanced && has_more): resets cleanly to authoritative latest 80 with hasMore=true (no mid-gap)", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 })], false, 0, 0);
    const getWorkroom = vi
      .fn()
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom(),
          messages: [makeMessage({ id: 11 })],
          has_more: true,
        },
      })
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom(),
          messages: [makeMessage({ id: 200 }), makeMessage({ id: 201 })],
          has_more: false,
        },
      });

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts });

    expect(getWorkroom).toHaveBeenCalledTimes(2);
    expect(h.getState().messages.map((m) => m.id)).toEqual([200, 201]);
    expect(h.getState().hasMore).toBe(true);
    expect(workroomCache.getWorkroom("m1", "wr-1")?.messages.map((m) => m.id)).toEqual([
      200, 201,
    ]);
  });

  it("M13: fetchCoworkersSnapshot defaults to include_templates=false and reuses shared workrooms fetcher", async () => {
    const listWorkrooms = vi.fn();
    const listCoworkers = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: { machine_id: "m1", coworkers: [], templates: [], draft_jobs: [] },
    }));
    const fetchWorkroomsShared = vi.fn(async () => [makeRoom()]);

    await fetchCoworkersSnapshot({
      client: { listWorkrooms, listCoworkers },
      activeMachineId: "m1",
      isOnline: true,
      fetchWorkroomsShared,
      refs: {
        unmountedRef: { current: false },
        loadAllSeqRef: { current: 0 },
        workroomsInitializedForMachineRef: { current: null },
      },
      setLoading: vi.fn(),
      setError: vi.fn(),
      setWorkrooms: vi.fn(),
      setSelectedWorkroomId: vi.fn(),
      setCoworkers: vi.fn(),
      setTemplates: vi.fn(),
    });

    expect(fetchWorkroomsShared).toHaveBeenCalledWith("m1");
    expect(listWorkrooms).not.toHaveBeenCalled();
    expect(listCoworkers).toHaveBeenCalledWith("m1", { include_templates: false });

    // Prewarmed workrooms for current syncGeneration skips even fetchWorkroomsShared (0 extra list_workrooms RPC).
    fetchWorkroomsShared.mockClear();
    listCoworkers.mockClear();
    const setWorkrooms = vi.fn();
    await fetchCoworkersSnapshot({
      client: { listWorkrooms, listCoworkers },
      activeMachineId: "m1",
      isOnline: true,
      prewarmedWorkrooms: [makeRoom({ id: "wr-warm" })],
      fetchWorkroomsShared,
      refs: {
        unmountedRef: { current: false },
        loadAllSeqRef: { current: 0 },
        workroomsInitializedForMachineRef: { current: null },
      },
      setLoading: vi.fn(),
      setError: vi.fn(),
      setWorkrooms,
      setSelectedWorkroomId: vi.fn(),
      setCoworkers: vi.fn(),
      setTemplates: vi.fn(),
    });
    expect(fetchWorkroomsShared).not.toHaveBeenCalled();
    expect(listWorkrooms).not.toHaveBeenCalled();
    expect(listCoworkers).toHaveBeenCalledWith("m1", { include_templates: false });
    expect(setWorkrooms).toHaveBeenCalledWith([expect.objectContaining({ id: "wr-warm" })]);
  });

  it("#805: buildMemberSessionSummary ignores volatile workroom.updated_at and running member.last_active_at", () => {
    const room1 = makeRoom({ updated_at: 1700000100 });
    const room2 = makeRoom({ updated_at: 1700000999 });
    const runningMember = { ...room1.members[0]!, status: "running" as const, last_active_at: 1700000555 };
    const idleMember = { ...room1.members[0]!, status: "idle" as const, last_active_at: 1700000333 };

    const sRun1 = buildMemberSessionSummary({ machineId: "m1", workroom: room1, member: runningMember });
    const sRun2 = buildMemberSessionSummary({
      machineId: "m1",
      workroom: room2,
      member: { ...runningMember, last_active_at: 1700000888 },
    });
    expect(sRun1?.last_completed_at).toBe(0);
    expect(sRun2?.last_completed_at).toBe(0);

    const sIdle = buildMemberSessionSummary({ machineId: "m1", workroom: room2, member: idleMember });
    expect(sIdle?.last_completed_at).toBe(1700000333);
  });

  it("saveWorkroomSnapshotToCache guards room/detail match and stale cache epochs ([C2-1])", () => {
    const room = makeRoom({ id: "wr-1", feed_epoch_msg_id: 12, feed_epoch_count: 2 });
    const msg = makeMessage({ id: 15, room_id: "wr-1" });

    // Rejects mismatched or missing room/detail
    expect(
      saveWorkroomSnapshotToCache({
        machineId: "m1",
        roomId: "wr-2",
        workroom: room,
        messages: [msg],
      })
    ).toBe(false);
    expect(workroomCache.getWorkroom("m1", "wr-2")).toBeUndefined();

    // Persists snapshot when epoch is current
    const epoch = captureCacheEpoch("m1");
    expect(
      saveWorkroomSnapshotToCache({
        machineId: "m1",
        roomId: "wr-1",
        workroom: room,
        messages: [msg],
        hasMore: true,
        historyExpanded: true,
        cacheEpoch: epoch,
      })
    ).toBe(true);
    const cached = workroomCache.getWorkroom("m1", "wr-1");
    expect(cached?.messages.map((m) => m.id)).toEqual([15]);
    expect(cached?.appliedEpochMsgId).toBe(12);
    expect(cached?.appliedEpochCount).toBe(2);
    expect(cached?.hasMore).toBe(true);
    expect(cached?.historyExpanded).toBe(true);

    // Rejects write-back after machine cache clear (revoke) or global cache clear (logout/401)
    clearMachineRuntimeMemoryCaches("m1");
    expect(
      saveWorkroomSnapshotToCache({
        machineId: "m1",
        roomId: "wr-1",
        workroom: room,
        messages: [msg],
        cacheEpoch: epoch,
      })
    ).toBe(false);
    expect(workroomCache.getWorkroom("m1", "wr-1")).toBeUndefined();
  });

  it("upsertDraftJobInList sorts active/failed jobs newest-first and removes completed/cancelled/removed", () => {
    const j1: CoworkerDraftJob = {
      job_id: "j1",
      machine_id: "m1",
      status: "running",
      prompt: "First",
      cli: "agy",
      started_at: 100,
      updated_at: 100,
    };
    const j2: CoworkerDraftJob = {
      job_id: "j2",
      machine_id: "m1",
      status: "failed",
      prompt: "Second",
      cli: "agy",
      started_at: 200,
      updated_at: 200,
    };
    let list = upsertDraftJobInList([], j1);
    list = upsertDraftJobInList(list, j2);
    expect(list.map((j) => j.job_id)).toEqual(["j2", "j1"]);

    list = upsertDraftJobInList(list, { ...j1, status: "cancelled" });
    expect(list.map((j) => j.job_id)).toEqual(["j2"]);

    list = upsertDraftJobInList(list, j2, true);
    expect(list).toEqual([]);
  });

  it("Branch 4 follow-up detects epoch advance between RPCs and resets historyExpanded/hasMore", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 })], false, 0, 0);
    h.opts.setHistoryExpanded(true);
    const getWorkroom = vi
      .fn()
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom({ feed_epoch_msg_id: 0, feed_epoch_count: 0 }),
          messages: [makeMessage({ id: 11 })],
          has_more: true,
        },
      })
      .mockResolvedValueOnce({
        type: "rpc_response" as const,
        payload: {
          machine_id: "m1",
          workroom: makeRoom({ feed_epoch_msg_id: 150, feed_epoch_count: 1 }),
          messages: [makeMessage({ id: 151 })],
          has_more: false,
        },
      });

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts });

    expect(getWorkroom).toHaveBeenCalledTimes(2);
    expect(h.getState().messages.map((m) => m.id)).toEqual([151]);
    expect(h.getState().hasMore).toBe(false);
    expect(h.getState().historyExpanded).toBe(false);
    expect(h.getState().epochMsgId).toBe(150);
    expect(h.getState().epochCount).toBe(1);
  });

  it("non-incremental fetchWorkroomDetail drops old-epoch messages and resets historyExpanded when epoch advances", async () => {
    const h = makeLoadHarness([makeMessage({ id: 10 }), makeMessage({ id: 25 })], true, 5, 1);
    h.opts.setHistoryExpanded(true);
    const getWorkroom = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: {
        machine_id: "m1",
        workroom: makeRoom({ feed_epoch_msg_id: 20, feed_epoch_count: 2 }),
        messages: [makeMessage({ id: 22 })],
        has_more: false,
      },
    }));

    await fetchWorkroomDetail({ client: { getWorkroom }, ...h.opts, incremental: false });

    expect(getWorkroom).toHaveBeenCalledTimes(1);
    expect(getWorkroom).toHaveBeenCalledWith("m1", { room_id: "wr-1", limit: 80 });
    expect(h.getState().messages.map((m) => m.id)).toEqual([22, 25]);
    expect(h.getState().hasMore).toBe(false);
    expect(h.getState().historyExpanded).toBe(false);
  });

  it("late stale fetchWorkroomDetail does not clobber newer WS idle status, message_count, or needs_owner_attention in detail, list, or cache", async () => {
    const liveRoom = makeRoom({
      id: "wr-1",
      status: "active",
      message_count: 4,
      updated_at: 1798793516,
      needs_owner_attention: true,
      members: [
        {
          room_id: "wr-1",
          coworker_id: "att-lead",
          scope_root: "",
          display_name: "Lead Dev",
          status: "idle",
          session_id: "fake-acp-1",
          session_agent_type: "agy",
          last_read_msg_id: 3,
          unread_count: 0,
          joined_at: 1798793511,
          last_active_at: 1798793516,
          consecutive_failures: 0,
        },
      ],
    });
    const staleFetchedRoom = makeRoom({
      id: "wr-1",
      status: "active",
      message_count: 3,
      updated_at: 1798793516,
      needs_owner_attention: false,
      members: [
        {
          room_id: "wr-1",
          coworker_id: "att-lead",
          scope_root: "",
          display_name: "Lead Dev",
          status: "running",
          session_id: "fake-acp-1",
          session_agent_type: "agy",
          last_read_msg_id: 3,
          unread_count: 0,
          joined_at: 1798793511,
          last_active_at: 1798793516,
          consecutive_failures: 0,
        },
      ],
    });

    let selectedDetail: WorkroomSummary | null = liveRoom;
    let workrooms: WorkroomSummary[] = [liveRoom];
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "wr-1",
      workroom: liveRoom,
      messages: [makeMessage({ id: 3 }), makeMessage({ id: 4 })],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });

    const h = makeLoadHarness([makeMessage({ id: 3 }), makeMessage({ id: 4 })], false, 0, 0);
    const getWorkroom = vi.fn(async () => ({
      type: "rpc_response" as const,
      payload: {
        machine_id: "m1",
        workroom: staleFetchedRoom,
        messages: [makeMessage({ id: 3 })],
        has_more: false,
      },
    }));

    await fetchWorkroomDetail({
      client: { getWorkroom },
      ...h.opts,
      incremental: false,
      getSelectedWorkroomDetail: () => selectedDetail,
      setSelectedWorkroomDetail: (
        next: WorkroomSummary | null | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
      ) => {
        selectedDetail = typeof next === "function" ? next(selectedDetail) : next;
      },
      setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => {
        workrooms = updater(workrooms);
      },
    });

    expect(selectedDetail?.members[0]?.status).toBe("idle");
    expect(selectedDetail?.message_count).toBe(4);
    expect(selectedDetail?.needs_owner_attention).toBe(true);

    expect(workrooms[0]?.members[0]?.status).toBe("idle");
    expect(workrooms[0]?.message_count).toBe(4);
    expect(workrooms[0]?.needs_owner_attention).toBe(true);

    const cached = workroomCache.getWorkroom("m1", "wr-1");
    expect(cached?.workroom.members[0]?.status).toBe("idle");
    expect(cached?.workroom.message_count).toBe(4);
    expect(cached?.workroom.needs_owner_attention).toBe(true);
  });
});
