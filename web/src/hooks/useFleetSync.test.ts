import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventCoworkerDraftJobUpdated,
  EventCoworkerGroupsUpdated,
  EventCoworkerRosterUpdated,
  EventCoworkerSetupSessionUpdated,
  EventMachineCLIInstallUpdated,
  EventMachineConfigUpdated,
  EventTaskAskOpened,
  EventTaskHubDraftJobUpdated,
  EventWorkroomDeleted,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomNeedsAttention,
  EventWorkroomSchedulesUpdated,
  EventWorkroomUpdated,
  type MachineInfo,
  type SessionSummary,
  type WireFrame,
} from "@hydra/protocol";
import { executeSessionTeardown } from "../App.js";
import {
  VISIBILITY_RESYNC_MIN_AWAY_MS,
  applyPendingPinOverridesToList,
  areMachineListsEqual,
  areSessionListsEqual,
  createPinMutationController,
  executeParallelFleetRefresh,
  isCoworkerOrWorkroomEvent,
  isFullSessionSummary,
  mergeMachineCapabilities,
  reduceMachineConfigUpdated,
  reduceMachineStatus,
  reduceSessionRebound,
  reduceSessionUpdated,
  startFleetSyncSession,
} from "./useFleetSync.js";

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machine_id: "m-1",
    name: "mac-mini",
    os: "darwin",
    arch: "arm64",
    online: true,
    last_seen_at: 1700000000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    machine_id: "m-1",
    agent_type: "agy",
    project_id: "proj-1",
    project_name: "ACtrls",
    project_path: "/repo/ACtrls",
    is_git_repo: true,
    session_id: "sess-1",
    title: "Refactor App",
    status: "idle",
    control_mode: "managed",
    is_automated: false,
    last_content_seq: 4,
    last_read_seq: 4,
    has_unread: false,
    watched: true,
    last_completed_at: 1700000000,
    ...overrides,
  };
}

describe("isFullSessionSummary", () => {
  it("accepts a valid SessionSummary object", () => {
    expect(isFullSessionSummary(makeSession())).toBe(true);
  });

  it("rejects null, primitives, partial patches, and missing required fields", () => {
    expect(isFullSessionSummary(null)).toBe(false);
    expect(isFullSessionSummary(undefined)).toBe(false);
    expect(isFullSessionSummary("sess-1")).toBe(false);
    expect(isFullSessionSummary({ agent_type: "agy", session_id: "sess-1", pinned: true })).toBe(
      false
    );
    expect(isFullSessionSummary({ ...makeSession(), session_id: "" })).toBe(false);
    expect(isFullSessionSummary({ ...makeSession(), agent_type: "" })).toBe(false);
    expect(isFullSessionSummary({ ...makeSession(), last_content_seq: "4" })).toBe(false);
  });
});

describe("mergeMachineCapabilities", () => {
  it("preserves prior mode and tmux_available for online machines when incoming omits them", () => {
    const prev = [makeMachine({ machine_id: "m-1", mode: "readonly", tmux_available: true })];
    const incoming = [makeMachine({ machine_id: "m-1", online: true })];

    const merged = mergeMachineCapabilities(incoming, prev);
    expect(merged).toEqual([
      makeMachine({ machine_id: "m-1", online: true, mode: "readonly", tmux_available: true }),
    ]);
  });

  it("prefers incoming capability values when explicitly present", () => {
    const prev = [makeMachine({ machine_id: "m-1", mode: "readonly", tmux_available: true })];
    const incoming = [
      makeMachine({ machine_id: "m-1", online: true, mode: "control", tmux_available: false }),
    ];

    const merged = mergeMachineCapabilities(incoming, prev);
    expect(merged[0]?.mode).toBe("control");
    expect(merged[0]?.tmux_available).toBe(false);
  });

  it("does not carry forward capabilities for offline or newly discovered machines", () => {
    const prev = [makeMachine({ machine_id: "m-1", mode: "control", tmux_available: true })];
    const incoming = [
      makeMachine({ machine_id: "m-1", online: false }),
      makeMachine({ machine_id: "m-2", online: true }),
    ];

    const merged = mergeMachineCapabilities(incoming, prev);
    expect(merged[0]?.mode).toBeUndefined();
    expect(merged[0]?.tmux_available).toBeUndefined();
    expect(merged[1]?.mode).toBeUndefined();
  });
});

describe("reduceSessionUpdated", () => {
  it("prepends a new full session summary and backfills machine_id from frame", () => {
    const existing = makeSession({ session_id: "sess-old" });
    const incoming = makeSession({ machine_id: "", session_id: "sess-new", status: "running" });

    const { next, handled } = reduceSessionUpdated({ "m-1": [existing] }, "m-1", incoming);
    expect(handled).toBe(true);
    expect(next["m-1"]).toHaveLength(2);
    expect(next["m-1"]?.[0]).toEqual({ ...incoming, machine_id: "m-1" });
    expect(next["m-1"]?.[1]).toBe(existing);
  });

  it("replaces an existing full session summary in place", () => {
    const s1 = makeSession({ session_id: "sess-1", status: "idle" });
    const s2 = makeSession({ session_id: "sess-2", status: "idle" });
    const updatedS2 = makeSession({ session_id: "sess-2", status: "running", last_content_seq: 9 });

    const { next, handled } = reduceSessionUpdated({ "m-1": [s1, s2] }, "m-1", updatedS2);
    expect(handled).toBe(true);
    expect(next["m-1"]).toEqual([s1, updatedS2]);
  });

  it("returns handled=false when a full summary has neither payload nor frame machine_id", () => {
    const prev = { "m-1": [makeSession()] };
    const incoming = makeSession({ machine_id: "" });
    const res = reduceSessionUpdated(prev, undefined, incoming);
    expect(res.handled).toBe(false);
    expect(res.next).toBe(prev);
  });

  it("applies partial pinned patch for an existing session", () => {
    const s1 = makeSession({ session_id: "sess-1", pinned: false });
    const { next, handled } = reduceSessionUpdated({ "m-1": [s1] }, "m-1", {
      agent_type: "agy",
      session_id: "sess-1",
      pinned: true,
    });
    expect(handled).toBe(true);
    expect(next["m-1"]?.[0]?.pinned).toBe(true);
  });

  it("applies partial title patch for an existing session", () => {
    const s1 = makeSession({ session_id: "sess-1", title: "Old Title" });
    const { next, handled } = reduceSessionUpdated({ "m-1": [s1] }, "m-1", {
      agent_type: "agy",
      session_id: "sess-1",
      title: "Renamed Session",
    });
    expect(handled).toBe(true);
    expect(next["m-1"]?.[0]?.title).toBe("Renamed Session");
  });

  it("returns handled=false for pin patch targeting an unknown session or invalid payload", () => {
    const prev = { "m-1": [makeSession({ session_id: "sess-1" })] };
    expect(
      reduceSessionUpdated(prev, "m-1", {
        agent_type: "agy",
        session_id: "sess-missing",
        pinned: true,
      })
    ).toEqual({ next: prev, handled: false });
    expect(reduceSessionUpdated(prev, undefined, { agent_type: "agy", session_id: "sess-1", pinned: true })).toEqual({
      next: prev,
      handled: false,
    });
    expect(reduceSessionUpdated(prev, "m-1", null)).toEqual({ next: prev, handled: false });
  });
});

describe("reduceMachineStatus", () => {
  it("marks machine online and reports cameOnline=true", () => {
    const prev = [makeMachine({ machine_id: "m-1", online: false })];
    const res = reduceMachineStatus(prev, "m-1", { online: true });
    expect(res.handled).toBe(true);
    expect(res.cameOnline).toBe(true);
    expect(res.next[0]?.online).toBe(true);
  });

  it("marks machine offline or updates mode without reporting cameOnline", () => {
    const prev = [makeMachine({ machine_id: "m-1", online: true, mode: "control" })];

    const offlineRes = reduceMachineStatus(prev, undefined, { machine_id: "m-1", online: false });
    expect(offlineRes.handled).toBe(true);
    expect(offlineRes.cameOnline).toBe(false);
    expect(offlineRes.next[0]?.online).toBe(false);

    const modeRes = reduceMachineStatus(prev, "m-1", { mode: "readonly" });
    expect(modeRes.handled).toBe(true);
    expect(modeRes.cameOnline).toBe(false);
    expect(modeRes.next[0]?.mode).toBe("readonly");

    const renameRes = reduceMachineStatus(prev, "m-1", {
      online: true,
      mode: "control",
      name: "  Studio Mac M4  ",
    });
    expect(renameRes.handled).toBe(true);
    expect(renameRes.cameOnline).toBe(false);
    expect(renameRes.next[0]?.name).toBe("Studio Mac M4");
  });

  it("updates machine name in place on machine.config_updated without refreshing sessions", () => {
    const prev = [makeMachine({ machine_id: "m-1", name: "mac-mini" })];
    const res = reduceMachineConfigUpdated(prev, "m-1", {
      machine_id: "m-1",
      machine_name: "Mac Studio",
      allowed_roots: ["/srv/work"],
      enabled_clis: ["codex", "agy"],
      unrestricted_root_warning: false,
    });
    expect(res.handled).toBe(true);
    expect(res.next[0]?.name).toBe("Mac Studio");

    // Identical name preserves exact array reference (zero unnecessary re-renders)
    const noop = reduceMachineConfigUpdated(res.next, "m-1", {
      machine_id: "m-1",
      machine_name: "Mac Studio",
    });
    expect(noop.handled).toBe(true);
    expect(noop.next).toBe(res.next);

    // WS session handler routes machine.config_updated without triggering scheduleRefresh
    let wsOnEvent: ((frame: WireFrame) => void) | null = null;
    const scheduleRefresh = vi.fn();
    const applyMachineConfigUpdatedEvent = vi.fn();
    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn().mockResolvedValue(null),
        connectWS: vi.fn((onEvent: (frame: WireFrame) => void) => {
          wsOnEvent = onEvent;
          return vi.fn();
        }),
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      scheduleRefresh,
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn().mockReturnValue(false),
      applyMachineStatusEvent: vi.fn().mockReturnValue(false),
      applyMachineConfigUpdatedEvent,
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
    });
    wsOnEvent!({
      type: "event",
      action: EventMachineConfigUpdated,
      machine_id: "m-1",
      payload: { machine_id: "m-1", machine_name: "Mac Studio" },
    });
    expect(applyMachineConfigUpdatedEvent).toHaveBeenCalledTimes(1);
    expect(scheduleRefresh).not.toHaveBeenCalled();
    stop();
  });

  it("rejects invalid payloads or missing machine IDs without mutating state", () => {
    const prev = [makeMachine({ machine_id: "m-1" })];
    expect(reduceMachineStatus(prev, "m-1", null)).toEqual({
      next: prev,
      handled: false,
      cameOnline: false,
    });
    expect(reduceMachineStatus(prev, undefined, { online: true })).toEqual({
      next: prev,
      handled: false,
      cameOnline: false,
    });
    expect(reduceMachineStatus(prev, "m-1", { mode: "invalid" })).toEqual({
      next: prev,
      handled: false,
      cameOnline: false,
    });
  });
});

describe("reduceSessionRebound", () => {
  it("replaces old session key with rebound summary and deduplicates new key", () => {
    const oldSession = makeSession({ session_id: "temp-1" });
    const duplicateNew = makeSession({ session_id: "real-1", title: "Stale copy" });
    const other = makeSession({ session_id: "other-1" });
    const rebound = makeSession({ session_id: "real-1", title: "Fresh rebound" });

    const next = reduceSessionRebound(
      { "m-1": [oldSession, other, duplicateNew], "m-2": [makeSession({ machine_id: "m-2" })] },
      "m-1:agy:temp-1",
      rebound
    );

    expect(next["m-1"]).toEqual([rebound, other]);
    expect(next["m-2"]).toHaveLength(1);
  });

  it("creates machine entry when none existed previously", () => {
    const rebound = makeSession({ machine_id: "m-new", session_id: "real-2" });
    const next = reduceSessionRebound({}, "m-new:agy:temp-2", rebound);
    expect(next["m-new"]).toEqual([rebound]);
  });
});

describe("startFleetSyncSession teardown lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("disconnects WS, clears timers, removes document/window listeners, and ignores late events idempotently", async () => {
    vi.useFakeTimers();

    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();

    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: (event: string, fn: () => void) => {
        if (!docListeners.has(event)) docListeners.set(event, new Set());
        docListeners.get(event)!.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        docListeners.get(event)?.delete(fn);
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (event: string, fn: () => void) => {
        if (!winListeners.has(event)) winListeners.set(event, new Set());
        winListeners.get(event)!.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        winListeners.get(event)?.delete(fn);
      },
    });

    let resolveSnapshot:
      | ((val: {
          updated_at: number;
          machines: MachineInfo[];
          sessions_by_machine: Record<string, SessionSummary[]>;
        } | null) => void)
      | null = null;
    const loadCachedSnapshot = vi.fn(
      () =>
        new Promise<{
          updated_at: number;
          machines: MachineInfo[];
          sessions_by_machine: Record<string, SessionSummary[]>;
        } | null>((resolve) => {
          resolveSnapshot = resolve;
        })
    );

    let wsOnEvent: ((frame: WireFrame) => void) | null = null;
    let wsOnReconnect: (() => void) | null = null;
    const disconnect = vi.fn();
    const connectWS = vi.fn(
      (onEvent: (frame: WireFrame) => void, onReconnect?: () => void) => {
        wsOnEvent = onEvent;
        wsOnReconnect = onReconnect ?? null;
        return disconnect;
      }
    );

    const applyCachedSnapshot = vi.fn();
    const refreshAll = vi.fn(async () => {});
    const scheduleRefresh = vi.fn();
    const incrementSyncGeneration = vi.fn();
    const applySessionUpdatedEvent = vi.fn(() => true);
    const applyMachineStatusEvent = vi.fn(() => false);
    const applySessionQueueUpdatedEvent = vi.fn();
    const handleSessionRebound = vi.fn();
    const onTaskNeedsYouEvent = vi.fn();
    const onStopCleanup = vi.fn();

    const stop = startFleetSyncSession({
      client: { loadCachedSnapshot, connectWS },
      getSessions: () => ({}),
      applyCachedSnapshot,
      refreshAll,
      scheduleRefresh,
      incrementSyncGeneration,
      applySessionUpdatedEvent,
      applyMachineStatusEvent,
      applySessionQueueUpdatedEvent,
      handleSessionRebound,
      onTaskNeedsYouEvent,
      onStopCleanup,
    });

    expect(connectWS).toHaveBeenCalledTimes(1);
    expect(docListeners.get("visibilitychange")?.size).toBe(1);
    expect(winListeners.get("online")?.size).toBe(1);

    // Active frames are dispatched before stop().
    wsOnEvent!({
      type: "event",
      action: EventTaskAskOpened,
      machine_id: "m-1",
      payload: { task_id: "tsk-1" },
    });
    expect(onTaskNeedsYouEvent).toHaveBeenCalledTimes(1);

    // First stop() (e.g. inside reset() before await client.logout()).
    stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(onStopCleanup).toHaveBeenCalledTimes(1);
    expect(docListeners.get("visibilitychange")?.size).toBe(0);
    expect(winListeners.get("online")?.size).toBe(0);

    // Second stop() (e.g. React useEffect cleanup after setAuthMeta(null)) is idempotent.
    stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(onStopCleanup).toHaveBeenCalledTimes(1);

    // Late cached snapshot resolution must not repopulate state or trigger refreshAll.
    resolveSnapshot!({
      updated_at: Date.now(),
      machines: [makeMachine()],
      sessions_by_machine: { "m-1": [makeSession()] },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(applyCachedSnapshot).not.toHaveBeenCalled();
    expect(refreshAll).not.toHaveBeenCalled();

    // Late WS frames and reconnect callback must be ignored after stop().
    wsOnEvent!({
      type: "event",
      action: "session.updated",
      machine_id: "m-1",
      payload: makeSession(),
    });
    wsOnEvent!({
      type: "event",
      action: "machine.status",
      machine_id: "m-1",
      payload: { online: true },
    });
    wsOnEvent!({
      type: "event",
      action: "session.rebound",
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        agent_type: "agy",
        old_session_id: "old",
        summary: makeSession({ session_id: "new" }),
      },
    });
    wsOnEvent!({
      type: "event",
      action: EventTaskAskOpened,
      machine_id: "m-1",
      payload: { task_id: "tsk-2" },
    });
    wsOnReconnect!();

    expect(applySessionUpdatedEvent).not.toHaveBeenCalled();
    expect(applyMachineStatusEvent).not.toHaveBeenCalled();
    expect(handleSessionRebound).not.toHaveBeenCalled();
    expect(onTaskNeedsYouEvent).toHaveBeenCalledTimes(1);
    expect(scheduleRefresh).not.toHaveBeenCalled();
    expect(incrementSyncGeneration).not.toHaveBeenCalled();

    // Reconcile interval must no longer fire after stop().
    await vi.advanceTimersByTimeAsync(90_000);
    expect(refreshAll).not.toHaveBeenCalled();
  });

  it("ignores coworker and workroom WS events instead of scheduling redundant fleet refreshes", () => {
    const coworkerEvents = [
      EventWorkroomMessage,
      EventWorkroomMemberStatus,
      EventWorkroomUpdated,
      EventWorkroomDeleted,
      EventWorkroomNeedsAttention,
      EventWorkroomSchedulesUpdated,
      EventCoworkerRosterUpdated,
      EventCoworkerDraftJobUpdated,
      EventCoworkerSetupSessionUpdated,
    ];
    for (const action of coworkerEvents) {
      expect(isCoworkerOrWorkroomEvent(action)).toBe(true);
    }
    expect(isCoworkerOrWorkroomEvent("session.updated")).toBe(false);
    expect(isCoworkerOrWorkroomEvent(undefined)).toBe(false);

    let wsOnEvent: ((frame: WireFrame) => void) | null = null;
    const scheduleRefresh = vi.fn();
    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn().mockResolvedValue(null),
        connectWS: vi.fn((onEvent: (frame: WireFrame) => void) => {
          wsOnEvent = onEvent;
          return vi.fn();
        }),
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll: vi.fn(async () => {}),
      scheduleRefresh,
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn(() => true),
      applyMachineStatusEvent: vi.fn(() => false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
    });

    for (const action of coworkerEvents) {
      wsOnEvent!({
        type: "event",
        action,
        machine_id: "m-1",
        payload: { machine_id: "m-1" },
      });
    }
    // Task Hub AI draft job progress events are also non-session frames and must never schedule session list refreshes
    wsOnEvent!({
      type: "event",
      action: EventTaskHubDraftJobUpdated,
      machine_id: "m-1",
      payload: { machine_id: "m-1", job: { job_id: "thdraft-1", status: "running" } },
    });
    expect(scheduleRefresh).not.toHaveBeenCalled();

    // Non-ignored unknown event still triggers scheduleRefresh
    wsOnEvent!({
      type: "event",
      action: "custom.unhandled_event",
      machine_id: "m-1",
      payload: {},
    });
    expect(scheduleRefresh).toHaveBeenCalledTimes(1);

    stop();
  });
});

describe("executeSessionTeardown", () => {
  it("stops sync before async server logout and resets again before clearing local auth state", async () => {
    const order: string[] = [];
    let resolveLogout!: () => void;

    const promise = executeSessionTeardown(
      {
        resetFleetSync: () => order.push("resetFleetSync"),
        resetTaskNotifications: () => order.push("resetTaskNotifications"),
        clearLocalSessionState: () => order.push("clearLocalSessionState"),
        logout: () =>
          new Promise<void>((resolve) => {
            order.push("logout:start");
            resolveLogout = () => {
              order.push("logout:end");
              resolve();
            };
          }),
        clearCachedSnapshot: async () => {
          order.push("clearCachedSnapshot");
        },
        lockVault: async (clearPersisted) => {
          order.push(`lockVault:${clearPersisted}`);
        },
      },
      { callServerLogout: true, clearPersistedVault: true }
    );

    // Before logout() settles, fleet sync and task notifications are already reset.
    expect(order).toEqual(["resetFleetSync", "resetTaskNotifications", "logout:start"]);

    resolveLogout();
    await promise;

    expect(order).toEqual([
      "resetFleetSync",
      "resetTaskNotifications",
      "logout:start",
      "logout:end",
      "clearCachedSnapshot",
      "lockVault:true",
      "resetFleetSync",
      "resetTaskNotifications",
      "clearLocalSessionState",
    ]);
  });

  it("still completes local lock and state cleanup when server logout rejects", async () => {
    const order: string[] = [];

    await executeSessionTeardown(
      {
        resetFleetSync: () => order.push("resetFleetSync"),
        resetTaskNotifications: () => order.push("resetTaskNotifications"),
        clearLocalSessionState: () => order.push("clearLocalSessionState"),
        logout: async () => {
          order.push("logout:reject");
          throw new Error("network down");
        },
        clearCachedSnapshot: async () => {
          order.push("clearCachedSnapshot");
        },
        lockVault: async (clearPersisted) => {
          order.push(`lockVault:${clearPersisted}`);
        },
      },
      { callServerLogout: true, clearPersistedVault: true }
    );

    expect(order).toEqual([
      "resetFleetSync",
      "resetTaskNotifications",
      "logout:reject",
      "clearCachedSnapshot",
      "lockVault:true",
      "resetFleetSync",
      "resetTaskNotifications",
      "clearLocalSessionState",
    ]);
  });

  it("skips server logout and preserves persisted vault on unauthorized teardown", async () => {
    const order: string[] = [];
    const logout = vi.fn(async () => {});

    await executeSessionTeardown(
      {
        resetFleetSync: () => order.push("resetFleetSync"),
        resetTaskNotifications: () => order.push("resetTaskNotifications"),
        clearLocalSessionState: () => order.push("clearLocalSessionState"),
        logout,
        clearCachedSnapshot: async () => {
          order.push("clearCachedSnapshot");
        },
        lockVault: async (clearPersisted) => {
          order.push(`lockVault:${clearPersisted}`);
        },
      },
      { callServerLogout: false, clearPersistedVault: false }
    );

    expect(logout).not.toHaveBeenCalled();
    expect(order).toEqual([
      "resetFleetSync",
      "resetTaskNotifications",
      "clearCachedSnapshot",
      "lockVault:false",
      "clearLocalSessionState",
    ]);
  });
});

describe("pending pin override shielding & createPinMutationController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shields full and partial session.updated frames and streamSessions lists with pending pin overrides", () => {
    const s1 = makeSession({ session_id: "sess-1", pinned: false });
    const overrides = new Map<string, boolean>([["m-1:agy:sess-1", false]]);

    // Stale full summary (e.g. from mark_read emitted before set_pin) must not flip pinned back to true.
    const fullRes = reduceSessionUpdated(
      { "m-1": [s1] },
      "m-1",
      makeSession({ session_id: "sess-1", pinned: true, has_unread: false }),
      overrides
    );
    expect(fullRes.handled).toBe(true);
    expect(fullRes.next["m-1"]?.[0]?.pinned).toBe(false);

    // Stale partial patch must also respect the pending override.
    const patchRes = reduceSessionUpdated(
      { "m-1": [s1] },
      "m-1",
      { agent_type: "agy", session_id: "sess-1", pinned: true },
      overrides
    );
    expect(patchRes.handled).toBe(true);
    expect(patchRes.next["m-1"]?.[0]?.pinned).toBe(false);

    // Stale streamSessions snapshot must preserve pending override without mutating unaffected items.
    const s2 = makeSession({ session_id: "sess-2", pinned: true });
    const list = [makeSession({ session_id: "sess-1", pinned: true }), s2];
    const masked = applyPendingPinOverridesToList(list, overrides);
    expect(masked[0]?.pinned).toBe(false);
    expect(masked[1]).toBe(s2);
  });

  it("keeps unpin shielded across in-flight refreshAll even after grace timer expires, then prunes on refresh completion", async () => {
    vi.useFakeTimers();

    let currentRefreshSeq = 1;
    let activeRefreshSeq: number | null = 1;
    let resolveRpc!: (val: { error?: { code: string; message: string } }) => void;

    const optimistic: boolean[] = [];
    const controller = createPinMutationController({
      getCurrentRefreshSeq: () => currentRefreshSeq,
      getActiveRefreshSeq: () => activeRefreshSeq,
      sendSetPin: () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
      applyOptimistic: (_s, pinned) => optimistic.push(pinned),
      onError: vi.fn(),
      onRevert: vi.fn(),
      graceMs: 1500,
    });

    const session = makeSession({ session_id: "sess-1", pinned: true });
    const p = controller.toggle(session);
    expect(optimistic).toEqual([false]);
    expect(controller.getOverridesForEvent().get("m-1:agy:sess-1")).toBe(false);
    expect(controller.getOverridesForRefresh(1).get("m-1:agy:sess-1")).toBe(false);

    resolveRpc({});
    await p;

    // Still shielded for WS events during grace window.
    expect(controller.getOverridesForEvent().get("m-1:agy:sess-1")).toBe(false);
    // Still shielded for refresh #1 (started before settlement), not for a future refresh #2.
    expect(controller.getOverridesForRefresh(1).get("m-1:agy:sess-1")).toBe(false);
    expect(controller.getOverridesForRefresh(2).has("m-1:agy:sess-1")).toBe(false);

    // Even if refresh #1 takes longer than graceMs, the override stays alive until refresh #1 completes.
    vi.advanceTimersByTime(2000);
    expect(controller.getOverridesForRefresh(1).get("m-1:agy:sess-1")).toBe(false);

    activeRefreshSeq = null;
    controller.onRefreshComplete(1);
    expect(controller.getOverridesForEvent().size).toBe(0);
    expect(controller.getOverridesForRefresh(1).size).toBe(0);
  });

  it("serializes rapid toggles for the same session and computes next state from latest desired value", async () => {
    const sent: boolean[] = [];
    const resolvers: Array<() => void> = [];
    const optimistic: boolean[] = [];

    const controller = createPinMutationController({
      getCurrentRefreshSeq: () => 0,
      getActiveRefreshSeq: () => null,
      sendSetPin: (_s, pinned) => {
        sent.push(pinned);
        return new Promise((resolve) => {
          resolvers.push(() => resolve({}));
        });
      },
      applyOptimistic: (_s, pinned) => optimistic.push(pinned),
      onError: vi.fn(),
      onRevert: vi.fn(),
      graceMs: 1500,
    });

    // Even if callers pass a stale session prop with pinned=true, rapid clicks toggle from latest desired state.
    const stalePinnedSession = makeSession({ session_id: "sess-1", pinned: true });
    const p1 = controller.toggle(stalePinnedSession);
    const p2 = controller.toggle(stalePinnedSession);
    const p3 = controller.toggle(stalePinnedSession);

    expect(optimistic).toEqual([false, true, false]);
    // Only the first RPC is sent while in flight; intermediate toggles coalesce.
    expect(sent).toEqual([false]);

    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([false, false]);

    resolvers.shift()!();
    await Promise.all([p1, p2, p3]);
    expect(controller.getOverridesForEvent().get("m-1:agy:sess-1")).toBe(false);
  });

  it("reverts optimistic pin state, reports error, and triggers onRevert when set_pin fails", async () => {
    const optimistic: boolean[] = [];
    const onError = vi.fn();
    const onRevert = vi.fn();

    const controller = createPinMutationController({
      getCurrentRefreshSeq: () => 0,
      getActiveRefreshSeq: () => null,
      sendSetPin: async () => ({ error: { code: "ERR_MACHINE_OFFLINE", message: "machine is offline" } }),
      applyOptimistic: (_s, pinned) => optimistic.push(pinned),
      onError,
      onRevert,
    });

    await controller.toggle(makeSession({ session_id: "sess-1", pinned: true }));

    expect(optimistic).toEqual([false, true]);
    expect(onError).toHaveBeenCalledWith("ERR_MACHINE_OFFLINE: machine is offline");
    expect(onRevert).toHaveBeenCalledTimes(1);
    expect(controller.getOverridesForEvent().size).toBe(0);
  });

  it("clears timers and ignores late RPC resolution after reset()", async () => {
    vi.useFakeTimers();
    let resolveRpc!: (val: { error?: { code: string; message: string } }) => void;
    const onError = vi.fn();
    const onRevert = vi.fn();

    const controller = createPinMutationController({
      getCurrentRefreshSeq: () => 0,
      getActiveRefreshSeq: () => null,
      sendSetPin: () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
      applyOptimistic: vi.fn(),
      onError,
      onRevert,
    });

    const p = controller.toggle(makeSession({ session_id: "sess-1", pinned: true }));
    controller.reset();

    resolveRpc({ error: { code: "ERR_INTERNAL", message: "stale" } });
    await p;

    expect(onError).not.toHaveBeenCalled();
    expect(onRevert).not.toHaveBeenCalled();
    expect(controller.getOverridesForEvent().size).toBe(0);
  });
});

describe("areMachineListsEqual & areSessionListsEqual (PR-F2 reconcile dedupe)", () => {
  it("returns true for structurally identical machine lists and false on any field change", () => {
    const a = [makeMachine({ machine_id: "m-1", online: true, mode: "control" })];
    const b = [makeMachine({ machine_id: "m-1", online: true, mode: "control" })];
    expect(areMachineListsEqual(a, b)).toBe(true);
    expect(
      areMachineListsEqual(a, [makeMachine({ machine_id: "m-1", online: false, mode: "control" })])
    ).toBe(false);
    expect(
      areMachineListsEqual(a, [makeMachine({ machine_id: "m-1", online: true, mode: "readonly" })])
    ).toBe(false);
    expect(areMachineListsEqual(a, [...b, makeMachine({ machine_id: "m-2" })])).toBe(false);
  });

  it("returns true for structurally identical session lists and false on unread/status/title change", () => {
    const a = [
      makeSession({ session_id: "s-1", title: "Alpha", status: "idle", has_unread: false }),
      makeSession({ session_id: "s-2", title: "Beta", status: "running", has_unread: true }),
    ];
    const b = [
      makeSession({ session_id: "s-1", title: "Alpha", status: "idle", has_unread: false }),
      makeSession({ session_id: "s-2", title: "Beta", status: "running", has_unread: true }),
    ];
    expect(areSessionListsEqual(a, b)).toBe(true);
    expect(
      areSessionListsEqual(a, [
        makeSession({ session_id: "s-1", title: "Alpha", status: "idle", has_unread: true }),
        b[1]!,
      ])
    ).toBe(false);
    expect(
      areSessionListsEqual(a, [
        b[0]!,
        makeSession({ session_id: "s-2", title: "Beta updated", status: "running", has_unread: true }),
      ])
    ).toBe(false);
  });
});

describe("PR-2 visibilitychange debounce & M1 cold-start parallelization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("skips full resync on short (<15s) backgrounding when WS stays OPEN, and resyncs on >=15s or disconnected WS", async () => {
    const docListeners = new Map<string, Set<EventListener>>();
    const winListeners = new Map<string, Set<EventListener>>();
    let visibilityState: DocumentVisibilityState = "visible";

    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        docListeners.get(type)?.delete(cb);
      }),
    });
    vi.stubGlobal("window", {
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        winListeners.get(type)?.delete(cb);
      }),
    });

    let currentTime = 100_000;
    let wsConnected = true;
    const refreshAll = vi.fn(async () => {});
    const incrementSyncGeneration = vi.fn();

    // Slow snapshot never blocks cold-start refreshAll (M1).
    let resolveSlowIdb!: (v: null) => void;
    const loadCachedSnapshot = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          resolveSlowIdb = resolve;
        })
    );

    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot,
        connectWS: vi.fn(() => () => {}),
        isWSConnected: () => wsConnected,
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll,
      scheduleRefresh: vi.fn(),
      incrementSyncGeneration,
      applySessionUpdatedEvent: vi.fn(() => false),
      applyMachineStatusEvent: vi.fn(() => false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
      now: () => currentTime,
    });

    // M1: refreshAll starts on the very first microtask without awaiting loadCachedSnapshot!
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(1);
    resolveSlowIdb(null);
    await Promise.resolve();

    const fireVis = (next: DocumentVisibilityState) => {
      visibilityState = next;
      for (const cb of docListeners.get("visibilitychange") ?? []) {
        cb(new Event("visibilitychange"));
      }
    };

    // Short backgrounding (5s < 15s) while WS is OPEN -> 0 resync!
    fireVis("hidden");
    currentTime += 5_000;
    fireVis("visible");
    expect(incrementSyncGeneration).not.toHaveBeenCalled();
    expect(refreshAll).toHaveBeenCalledTimes(1);

    // Long backgrounding (20s >= 15s) while WS is OPEN -> triggers full resync!
    expect(VISIBILITY_RESYNC_MIN_AWAY_MS).toBe(15_000);
    fireVis("hidden");
    currentTime += 20_000;
    fireVis("visible");
    expect(incrementSyncGeneration).toHaveBeenCalledTimes(1);
    expect(refreshAll).toHaveBeenCalledTimes(2);

    // Short backgrounding (2s < 15s) when WS is disconnected -> triggers full resync!
    wsConnected = false;
    fireVis("hidden");
    currentTime += 2_000;
    fireVis("visible");
    expect(incrementSyncGeneration).toHaveBeenCalledTimes(2);
    expect(refreshAll).toHaveBeenCalledTimes(3);

    stop();
  });

  it("M1: runs listMachines() and streamSessions() concurrently and deterministically prunes revoked machines even when stream arrives first", async () => {
    let machines: MachineInfo[] = [
      makeMachine({ machine_id: "m-1", mode: "control", tmux_available: true }),
      makeMachine({ machine_id: "m-revoked", mode: "control" }),
    ];
    let sessionsByMachine: Record<string, SessionSummary[]> = {
      "m-revoked": [makeSession({ machine_id: "m-revoked", session_id: "s-old" })],
    };
    const prunedCallback = vi.fn();
    const capsCallback = vi.fn();
    let resolveMachines!: (ms: MachineInfo[]) => void;
    let streamStartedBeforeMachinesResolved = false;
    let machinesResolved = false;

    const abortCtrl = new AbortController();
    const refreshPromise = executeParallelFleetRefresh({
      listMachines: () =>
        new Promise<MachineInfo[]>((resolve) => {
          resolveMachines = (ms) => {
            machinesResolved = true;
            resolve(ms);
          };
        }),
      streamSessions: async (onChunk) => {
        streamStartedBeforeMachinesResolved = !machinesResolved;
        // Stream beats listMachines(): emits BOTH a revoked machine chunk AND an updated valid machine chunk!
        onChunk("m-revoked", "control", [makeSession({ machine_id: "m-revoked", session_id: "s-zombie" })]);
        onChunk(
          "m-1",
          "readonly",
          [makeSession({ machine_id: "m-1", session_id: "s-fresh" })],
          { tmux_available: false, tasks_needs_you: 2 }
        );
      },
      signal: abortCtrl.signal,
      isStale: () => false,
      getPrevMachines: () => machines,
      setMachines: (next) => {
        machines = next;
      },
      getPrevSessions: () => sessionsByMachine,
      setSessions: (next) => {
        sessionsByMachine = next;
      },
      applySessionList: (_mid, list) => list,
      onMachinesPruned: prunedCallback,
      onStreamMachineCaps: capsCallback,
      initialDirty: false,
    });

    // Wait one tick so streamSessions has already emitted its chunks before listMachines resolves.
    await Promise.resolve();
    expect(streamStartedBeforeMachinesResolved).toBe(true);
    // Revoked zombie chunk must NOT be applied before listMachines resolves!
    expect(sessionsByMachine["m-revoked"]?.[0]?.session_id).toBe("s-old");

    // Now listMachines resolves without m-revoked.
    resolveMachines([makeMachine({ machine_id: "m-1", online: true })]);
    const res = await refreshPromise;

    expect(res.aborted).toBe(false);
    expect(res.snapshotDirty).toBe(true);
    expect(prunedCallback).toHaveBeenCalledWith(new Set(["m-1"]));
    expect(machines).toHaveLength(1);
    // Replayed buffered stream chunk updated mode & tmux_available deterministically on m-1
    expect(machines[0]?.mode).toBe("readonly");
    expect(machines[0]?.tmux_available).toBe(false);
    // Revoked machine sessions are pruned and zombie chunk was dropped
    expect(sessionsByMachine["m-revoked"]).toBeUndefined();
    expect(sessionsByMachine["m-1"]?.map((s) => s.session_id)).toEqual(["s-fresh"]);
    expect(capsCallback).toHaveBeenCalledTimes(1);
    expect(capsCallback).toHaveBeenCalledWith("m-1", { tmux_available: false, tasks_needs_you: 2 });
  });

  it("M1: aborts streamSessions immediately when listMachines rejects", async () => {
    const abortCtrl = new AbortController();
    let streamAborted = false;

    await expect(
      executeParallelFleetRefresh({
        listMachines: async () => {
          throw new Error("hub 500");
        },
        streamSessions: (_onChunk, sig) =>
          new Promise<void>((_resolve, reject) => {
            sig?.addEventListener("abort", () => {
              streamAborted = true;
              reject(new Error("aborted"));
            });
          }),
        signal: abortCtrl.signal,
        abort: () => abortCtrl.abort(),
        isStale: () => false,
        getPrevMachines: () => [],
        setMachines: vi.fn(),
        getPrevSessions: () => ({}),
        setSessions: vi.fn(),
        applySessionList: (_mid, list) => list,
        initialDirty: false,
      })
    ).rejects.toThrow("hub 500");

    expect(streamAborted).toBe(true);
    expect(abortCtrl.signal.aborted).toBe(true);
  });

  it("ignores machine.cli_install_updated events without scheduling a full session refresh", () => {
    const wsHolder: { onEvent: ((frame: WireFrame) => void) | null } = { onEvent: null };
    const scheduleRefresh = vi.fn();
    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn().mockResolvedValue(null),
        connectWS: (onEvent) => {
          wsHolder.onEvent = onEvent;
          return () => {};
        },
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      scheduleRefresh,
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn().mockReturnValue(false),
      applyMachineStatusEvent: vi.fn().mockReturnValue(false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
    });

    wsHolder.onEvent?.({
      type: "event",
      action: EventMachineCLIInstallUpdated,
      machine_id: "m-1",
      payload: {
        job_id: "job-1",
        machine_id: "m-1",
        cli: "codex",
        action: "install",
        status: "running",
        used_proxy: true,
        started_at: 1700000000,
        updated_at: 1700000005,
        log_tail: "added 10 packages",
      },
    });

    expect(scheduleRefresh).not.toHaveBeenCalled();
    stop();
  });

  it("classifies coworker.groups_updated as a local coworker event and does not trigger session refresh", () => {
    expect(isCoworkerOrWorkroomEvent(EventCoworkerGroupsUpdated)).toBe(true);
    const wsHolder: { onEvent: ((frame: WireFrame) => void) | null } = { onEvent: null };
    const scheduleRefresh = vi.fn();
    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn().mockResolvedValue(null),
        connectWS: (onEvent) => {
          wsHolder.onEvent = onEvent;
          return () => {};
        },
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll: vi.fn().mockResolvedValue(undefined),
      scheduleRefresh,
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn().mockReturnValue(false),
      applyMachineStatusEvent: vi.fn().mockReturnValue(false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
    });

    wsHolder.onEvent?.({
      type: "event",
      action: EventCoworkerGroupsUpdated,
      machine_id: "m-1",
      payload: { machine_id: "m-1", groups: [] },
    });

    expect(scheduleRefresh).not.toHaveBeenCalled();
    stop();
  });

  it("immediately calls client.reconnectNow() on visibilitychange (visible) and online events", () => {
    const reconnectNow = vi.fn().mockReturnValue(true);
    const refreshAll = vi.fn().mockResolvedValue(true);
    const incrementSyncGeneration = vi.fn();
    let nowMs = 1_000_000;
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      visibilityState: "visible",
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (!docListeners.has(ev)) docListeners.set(ev, new Set());
        docListeners.get(ev)!.add(fn);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      }),
    };
    const fakeWin = {
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (!winListeners.has(ev)) winListeners.set(ev, new Set());
        winListeners.get(ev)!.add(fn);
      }),
      removeEventListener: vi.fn((ev: string, fn: () => void) => {
        winListeners.get(ev)?.delete(fn);
      }),
    };
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origWin = (globalThis as Record<string, unknown>).window;
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", { value: fakeWin, configurable: true, writable: true });
    try {
      const stop = startFleetSyncSession({
        client: {
          loadCachedSnapshot: vi.fn().mockResolvedValue(null),
          connectWS: () => () => {},
          isWSConnected: () => true,
          reconnectNow,
        },
        getSessions: () => ({}),
        applyCachedSnapshot: vi.fn(),
        refreshAll,
        scheduleRefresh: vi.fn(),
        incrementSyncGeneration,
        applySessionUpdatedEvent: vi.fn().mockReturnValue(false),
        applyMachineStatusEvent: vi.fn().mockReturnValue(false),
        applySessionQueueUpdatedEvent: vi.fn(),
        handleSessionRebound: vi.fn(),
        onStopCleanup: vi.fn(),
        now: () => nowMs,
      });

      // Go hidden -> return visible after 20s -> forces immediate reconnectNow
      fakeDoc.visibilityState = "hidden";
      docListeners.get("visibilitychange")?.forEach((fn) => fn());
      nowMs += VISIBILITY_RESYNC_MIN_AWAY_MS + 5_000;
      fakeDoc.visibilityState = "visible";
      docListeners.get("visibilitychange")?.forEach((fn) => fn());
      expect(reconnectNow).toHaveBeenCalledWith({
        force: true,
        staleAfterMs: VISIBILITY_RESYNC_MIN_AWAY_MS,
      });
      expect(incrementSyncGeneration).toHaveBeenCalledTimes(1);

      // Network online event -> forces immediate reconnectNow({ force: true })
      winListeners.get("online")?.forEach((fn) => fn());
      expect(reconnectNow).toHaveBeenLastCalledWith({ force: true });
      expect(incrementSyncGeneration).toHaveBeenCalledTimes(2);

      stop();
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDoc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: origWin, configurable: true, writable: true });
    }
  });
});
