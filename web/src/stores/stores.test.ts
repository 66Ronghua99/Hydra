import { afterEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary, WorkroomSummary } from "@hydra/protocol";
import { clearAllRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import { sessionMessagesCache } from "../cache/sessionMessagesCache.js";
import { workroomCache } from "../cache/workroomCache.js";
import {
  FLEET_CONNECTED_SAFETY_RECONCILE_MS,
  FLEET_DISCONNECTED_POLL_INTERVAL_MS,
  startFleetSyncSession,
} from "../hooks/useFleetSync.js";
import { executeSessionTeardown, useAuthVaultStore } from "./authVaultStore.js";
import { useCliInstallStore } from "./cliInstallStore.js";
import { useFleetStore } from "./fleetStore.js";
import { useNavigationStore } from "./navigationStore.js";
import { useNotificationsStore } from "./notificationsStore.js";
import { useUiModalStore } from "./uiModalStore.js";

function makeMachine(id: string, online = true): MachineInfo {
  return {
    machine_id: id,
    name: id,
    os: "darwin",
    arch: "arm64",
    online,
    mode: "control",
    last_seen_at: 1000,
  };
}

function makeSession(machineId: string, sessionId: string): SessionSummary {
  return {
    machine_id: machineId,
    agent_type: "codex",
    project_id: "/repo",
    project_name: "repo",
    project_path: "/repo",
    is_git_repo: true,
    session_id: sessionId,
    title: `Session ${sessionId}`,
    status: "idle",
    control_mode: "native",
    last_content_seq: 1,
    last_read_seq: 1,
    has_unread: false,
    watched: false,
    last_completed_at: 1000,
  };
}

afterEach(() => {
  vi.useRealTimers();
  clearAllRuntimeMemoryCaches();
  useFleetStore.getState().resetFleet();
  useNavigationStore.getState().resetNavigationState();
  useNotificationsStore.getState().resetAllNotifications();
  useUiModalStore.getState().resetModals();
  useAuthVaultStore.getState().resetAuthSession();
});

describe("Headless Zustand stores (R2.3a)", () => {
  it("coordinates fleet, navigation, notifications, and modals without circular refs", () => {
    const m1 = makeMachine("m1");
    const m2 = makeMachine("m2");
    const s1 = makeSession("m1", "s1");

    useFleetStore.getState().setMachines([m1, m2]);
    useFleetStore.getState().setSessionsByMachine({ m1: [s1], m2: [] });
    useFleetStore.getState().setSkillNeedsUpdate("m1", true);
    useNavigationStore.getState().selectSession(s1, "workspace");
    useNavigationStore.getState().syncKeepAliveSession("m1:codex:s1", s1);
    useUiModalStore.getState().setBannerErr("transient");
    useUiModalStore.getState().bumpExternalOpenTasksSeq();

    expect(useNavigationStore.getState().nav.activeSessionKey).toBe("m1:codex:s1");
    expect(useNavigationStore.getState().mobileKeepAliveSessionKeys).toEqual(["m1:codex:s1"]);
    expect(useUiModalStore.getState().externalOpenTasksSeq).toBe(1);

    // Rebinding updates nav, fallback session, and keep-alive maps atomically
    const s1Next = makeSession("m1", "s1-rebound");
    useNavigationStore.getState().applySessionRebound("m1:codex:s1", "m1:codex:s1-rebound", s1Next);
    expect(useNavigationStore.getState().nav.activeSessionKey).toBe("m1:codex:s1-rebound");
    expect(useNavigationStore.getState().fallbackActiveSession?.session_id).toBe("s1-rebound");

    // Revoking m1 prunes fleet, skills badge, and navigation cleanly
    useFleetStore.getState().removeMachine("m1");
    useNavigationStore.getState().pruneForRevokedMachine("m1", [m2]);
    expect(useFleetStore.getState().machines.map((m) => m.machine_id)).toEqual(["m2"]);
    expect(useFleetStore.getState().skillsNeedsUpdateByMachine.m1).toBeUndefined();
    expect(useNavigationStore.getState().nav.activeSessionKey).toBeNull();
    expect(useNavigationStore.getState().nav.selectedMachineId).toBe("m2");
  });

  it("clears all runtime memory caches and store state on executeSessionTeardown without touching localStorage", async () => {
    fileBlobCache.setFile("m1\0/repo\0a.txt", {
      machineId: "m1",
      data: {
        path: "a.txt",
        content: "secret",
        encoding: "utf-8",
        mime_type: "text/plain",
        size: 6,
        truncated: false,
      },
    });
    sessionMessagesCache.setSessionMessages("m1:codex:s1", [
      { seq: 1, role: "user", markdown: "hi", timestamp: 1, origin: "remote" },
    ]);
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "wr-1",
      workroom: {
        id: "wr-1",
        title: "Room",
        goal: "g",
        status: "active",
        members: [],
        workspaces: [],
        max_autonomous_turns: 10,
        soft_escalate_turns: 5,
        autonomous_turns_since_owner: 0,
        message_count: 0,
        needs_owner_attention: false,
        created_at: 1,
        updated_at: 1,
      } as WorkroomSummary,
      messages: [],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    useCliInstallStore.getState().setCliStatus("m1", {
      machine_id: "m1",
      os: "darwin",
      arch: "arm64",
      prereqs: {
        npm: { available: true },
        uv: { available: false },
      },
      proxy: { mode: "direct" },
      clis: [],
      checked_at: 1000,
    });
    useCliInstallStore.getState().setBatchUpdate("m1", {
      running: false,
      queue: ["codex"],
      total: 1,
      currentIndex: 1,
      currentCli: null,
      succeeded: ["codex"],
      failed: [],
      cancelled: false,
      skippedMajorCount: 0,
      finished: true,
    });

    const resetTasks = vi.fn();
    useNotificationsStore.getState().registerHandlers({ resetTasks });

    await executeSessionTeardown(
      {
        resetFleetSync: () => useFleetStore.getState().resetFleet(),
        resetTaskNotifications: () => useNotificationsStore.getState().resetAllNotifications(),
        clearLocalSessionState: () => {
          useUiModalStore.getState().resetModals();
          useNavigationStore.getState().resetNavigationState();
          useAuthVaultStore.getState().resetAuthSession();
        },
        logout: vi.fn(async () => {}),
        clearCachedSnapshot: vi.fn(async () => {}),
        lockVault: vi.fn(async () => {}),
      },
      { callServerLogout: true, clearPersistedVault: true }
    );

    expect(fileBlobCache.fileCacheSize).toBe(0);
    expect(sessionMessagesCache.sessionCacheSize).toBe(0);
    expect(workroomCache.workroomCacheSize).toBe(0);
    expect(useCliInstallStore.getState().byMachine).toEqual({});
    expect(resetTasks).toHaveBeenCalledTimes(2);
    // Client Key Hygiene: signing keys & CLI state are NEVER persisted in Zustand or localStorage.
    expect("persist" in useAuthVaultStore).toBe(false);
    expect("persist" in useCliInstallStore).toBe(false);
  });

  it("skips 30s unconditional fleet poll while WebSocket is healthy, and falls back when disconnected or at 5m safety net", async () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    let wsConnected = true;
    const refreshAll = vi.fn(async () => {});

    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn(async () => null),
        connectWS: vi.fn(() => () => {}),
        isWSConnected: () => wsConnected,
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll,
      scheduleRefresh: vi.fn(),
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn(() => false),
      applyMachineStatusEvent: vi.fn(() => false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
      now: () => now,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(1);

    // Advance 90 seconds while WS is healthy: 0 extra polls!
    for (let i = 0; i < 3; i += 1) {
      now += FLEET_DISCONNECTED_POLL_INTERVAL_MS;
      vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
      await Promise.resolve();
    }
    expect(refreshAll).toHaveBeenCalledTimes(1);

    // Advance past 5m safety-net reconcile window: triggers 1 low-frequency reconcile!
    now += FLEET_CONNECTED_SAFETY_RECONCILE_MS;
    vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(2);

    // When WS disconnects, 30s fallback polling resumes automatically.
    wsConnected = false;
    now += FLEET_DISCONNECTED_POLL_INTERVAL_MS;
    vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(3);

    stop();
  });

  it("retries on the next 30s tick when refreshAll fails (returns false or rejects) even while WS is healthy", async () => {
    vi.useFakeTimers();
    let now = 2_000_000;
    const outcomes: Array<boolean | Error> = [
      false,
      new Error("transient listMachines failure"),
      true,
    ];
    const refreshAll = vi.fn(async () => {
      const next = outcomes.shift();
      if (next instanceof Error) throw next;
      return next ?? true;
    });

    const stop = startFleetSyncSession({
      client: {
        loadCachedSnapshot: vi.fn(async () => null),
        connectWS: vi.fn(() => () => {}),
        isWSConnected: () => true,
      },
      getSessions: () => ({}),
      applyCachedSnapshot: vi.fn(),
      refreshAll,
      scheduleRefresh: vi.fn(),
      incrementSyncGeneration: vi.fn(),
      applySessionUpdatedEvent: vi.fn(() => false),
      applyMachineStatusEvent: vi.fn(() => false),
      applySessionQueueUpdatedEvent: vi.fn(),
      handleSessionRebound: vi.fn(),
      onStopCleanup: vi.fn(),
      now: () => now,
    });

    // Initial refresh fails with `false`.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(1);

    // Next 30s tick retries immediately (does NOT stall for 5 minutes) and rejects.
    now += FLEET_DISCONNECTED_POLL_INTERVAL_MS;
    vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(2);

    // Next 30s tick retries again and succeeds (`true`).
    now += FLEET_DISCONNECTED_POLL_INTERVAL_MS;
    vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(3);

    // Once a refresh has succeeded while WS is healthy, subsequent 30s ticks are skipped.
    now += FLEET_DISCONNECTED_POLL_INTERVAL_MS;
    vi.advanceTimersByTime(FLEET_DISCONNECTED_POLL_INTERVAL_MS);
    await Promise.resolve();
    expect(refreshAll).toHaveBeenCalledTimes(3);

    stop();
  });

  it("short-circuits no-op store updates, deduplicates rebounded keep-alive keys, and honors identity-checked handler cleanup", () => {
    // Low #2: fleetStore Object.is short-circuit
    const m1 = makeMachine("m1");
    useFleetStore.getState().setMachines([m1]);
    let fleetNotifies = 0;
    const unsubFleet = useFleetStore.subscribe(() => {
      fleetNotifies += 1;
    });
    useFleetStore.getState().setMachines((prev) => prev);
    useFleetStore.getState().setSessionsByMachine((prev) => prev);
    expect(fleetNotifies).toBe(0);
    unsubFleet();

    // Medium #3 + Low #1: navigationStore equality short-circuit & dedupe on rebind
    let navNotifies = 0;
    const unsubNav = useNavigationStore.subscribe(() => {
      navNotifies += 1;
    });
    useNavigationStore.getState().setCoworkersMobileImmersive(false);
    expect(navNotifies).toBe(0);
    unsubNav();

    const sOld = makeSession("m1", "old-s");
    const sNew = makeSession("m1", "new-s");
    useNavigationStore.getState().selectSession(sOld, "inbox");
    useNavigationStore.getState().syncKeepAliveSession("m1:codex:old-s", sOld);
    useNavigationStore.getState().syncKeepAliveSession("m1:codex:new-s", sNew);
    useNavigationStore
      .getState()
      .applySessionRebound("m1:codex:old-s", "m1:codex:new-s", sNew);
    expect(useNavigationStore.getState().mobileKeepAliveSessionKeys).toEqual(["m1:codex:new-s"]);

    // Medium #2: StrictMode-safe clearHandlers identity check
    const h1 = { resetTasks: vi.fn() };
    const h2 = { resetTasks: vi.fn() };
    useNotificationsStore.getState().registerHandlers(h1);
    useNotificationsStore.getState().registerHandlers(h2);
    useNotificationsStore.getState().clearHandlers(h1);
    expect(useNotificationsStore.getState().handlers).toBe(h2);
    useNotificationsStore.getState().clearHandlers(h2);
    expect(useNotificationsStore.getState().handlers).toEqual({});
  });
});
