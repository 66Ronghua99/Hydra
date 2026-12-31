import { useCallback, useEffect, useRef } from "react";
import {
  ActionSetPin,
  EventMachineCLIInstallUpdated,
  EventMachineConfigUpdated,
  EventPeersUpdated,
  EventSessionQueueUpdated,
  EventTaskHubDraftJobUpdated,
  type HydraClient,
  type MachineInfo,
  type SessionQueueUpdatedEvent,
  type SessionReboundEvent,
  type SessionSummary,
  type WireFrame,
} from "@hydra/protocol";
import { classifyGlobalTaskEvent } from "../components/tasks/tasksUtils.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { patchSessionsQueueCount } from "../utils/promptQueue.js";
import { sessionCompositeKey } from "../views/sorting.js";
import {
  applyPendingPinOverridesToList,
  createPinMutationController,
  executeParallelFleetRefresh,
  isCoworkerOrWorkroomEvent,
  reduceMachineConfigUpdated,
  reduceMachineStatus,
  reduceSessionRebound,
  reduceSessionUpdated,
  type PinMutationController,
  type QueueCountUpdate,
  type ReboundEventState,
  type StreamMachineCapabilities,
} from "./fleetSyncReducers.js";

export {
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
} from "./fleetSyncReducers.js";

export const VISIBILITY_RESYNC_MIN_AWAY_MS = 15_000;
export const FLEET_DISCONNECTED_POLL_INTERVAL_MS = 30_000;
export const FLEET_CONNECTED_SAFETY_RECONCILE_MS = 5 * 60_000;

export interface FleetSyncSessionDeps {
  client: Pick<HydraClient, "loadCachedSnapshot" | "connectWS"> & {
    isWSConnected?: () => boolean;
    reconnectNow?: (opts?: { force?: boolean; staleAfterMs?: number }) => boolean;
  };
  getSessions: () => Record<string, SessionSummary[]>;
  applyCachedSnapshot: (cached: {
    machines: MachineInfo[];
    sessions_by_machine: Record<string, SessionSummary[]>;
  }) => void;
  refreshAll: () => Promise<boolean | void>;
  scheduleRefresh: () => void;
  incrementSyncGeneration: () => void;
  applySessionUpdatedEvent: (frameMachineId: string | undefined, payload: unknown) => boolean;
  applyMachineStatusEvent: (frameMachineId: string | undefined, payload: unknown) => boolean;
  applyMachineConfigUpdatedEvent?: (
    frameMachineId: string | undefined,
    payload: unknown
  ) => void;
  applySessionQueueUpdatedEvent: (frameMachineId: string | undefined, payload: unknown) => void;
  handleSessionRebound: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  onTaskNeedsYouEvent?: (machineId: string, frame: WireFrame) => void;
  onStopCleanup: () => void;
  reconcileIntervalMs?: number;
  connectedSafetyReconcileMs?: number;
  visibilityResyncMinAwayMs?: number;
  now?: () => number;
}

/**
 * Starts the active fleet WebSocket, cache hydration, visibility/online listeners,
 * and health-aware reconciliation timer, returning an idempotent teardown closure.
 *
 * When the WebSocket is healthy (`client.isWSConnected() === true`), skips the
 * 30s unconditional fleet poll and relies on WS events + reconnect sync +
 * visibility resync + low-frequency 5m safety-net reconciliation.
 */
export function startFleetSyncSession(deps: FleetSyncSessionDeps): () => void {
  let cancelled = false;
  let hiddenAt: number | null = null;
  const nowFn = deps.now ?? Date.now;
  let lastSuccessfulRefreshAt: number | null = null;
  let refreshAttemptSeq = 0;
  const minAwayMs = deps.visibilityResyncMinAwayMs ?? VISIBILITY_RESYNC_MIN_AWAY_MS;
  const safetyReconcileMs =
    deps.connectedSafetyReconcileMs ?? FLEET_CONNECTED_SAFETY_RECONCILE_MS;

  const runRefresh = () => {
    const attemptId = ++refreshAttemptSeq;
    void Promise.resolve(deps.refreshAll())
      .then((ok) => {
        if (cancelled || attemptId !== refreshAttemptSeq) return;
        if (ok === false) {
          lastSuccessfulRefreshAt = null;
        } else {
          lastSuccessfulRefreshAt = nowFn();
        }
      })
      .catch(() => {
        if (cancelled || attemptId !== refreshAttemptSeq) return;
        lastSuccessfulRefreshAt = null;
      });
  };

  void (async () => {
    try {
      const cached = await deps.client.loadCachedSnapshot();
      if (!cancelled && cached) {
        deps.applyCachedSnapshot(cached);
      }
    } catch {
      // ignore cache read errors
    }
  })();
  queueMicrotask(() => {
    if (!cancelled) {
      runRefresh();
    }
  });

  const triggerFullResync = () => {
    if (cancelled) return;
    deps.incrementSyncGeneration();
    runRefresh();
  };

  const disconnect = deps.client.connectWS(
    (frame) => {
      if (cancelled) return;
      if (frame.type !== "event") return;
      if (frame.action === "session.updated") {
        if (deps.applySessionUpdatedEvent(frame.machine_id, frame.payload)) {
          return;
        }
      } else if (frame.action === "session.rebound") {
        const ev = frame.payload as Partial<SessionReboundEvent> | undefined;
        if (
          ev &&
          typeof ev.machine_id === "string" &&
          typeof ev.agent_type === "string" &&
          typeof ev.old_session_id === "string" &&
          ev.summary &&
          typeof ev.summary.session_id === "string"
        ) {
          const oldKey = `${ev.machine_id}:${ev.agent_type}:${ev.old_session_id}`;
          deps.handleSessionRebound(oldKey, ev.summary);
          return;
        }
      } else if (frame.action === "machine.status") {
        const cameOnline = deps.applyMachineStatusEvent(frame.machine_id, frame.payload);
        if (!cameOnline) {
          return;
        }
      } else if (frame.action === EventPeersUpdated) {
        deps.scheduleRefresh();
        return;
      } else if (frame.action === EventMachineConfigUpdated) {
        deps.applyMachineConfigUpdatedEvent?.(frame.machine_id, frame.payload);
        return;
      } else if (frame.action === EventSessionQueueUpdated) {
        deps.applySessionQueueUpdatedEvent(frame.machine_id, frame.payload);
        return;
      } else if (
        frame.action === "session.live_update" ||
        frame.action === "session.interaction_requested" ||
        frame.action === "session.interaction_resolved" ||
        frame.action === "system.fleet_update" ||
        frame.action === EventMachineCLIInstallUpdated ||
        frame.action === EventTaskHubDraftJobUpdated ||
        isCoworkerOrWorkroomEvent(frame.action)
      ) {
        return;
      } else if (frame.action === "session.turn_completed") {
        const p = frame.payload as { agent_type?: string; session_id?: string } | undefined;
        const mid = frame.machine_id;
        if (
          mid &&
          p?.agent_type &&
          p?.session_id &&
          (deps.getSessions()[mid] ?? []).some(
            (s) => s.agent_type === p.agent_type && s.session_id === p.session_id
          )
        ) {
          return;
        }
      } else {
        const globalTaskEvent = classifyGlobalTaskEvent(frame.action);
        if (globalTaskEvent === "ignore") {
          return;
        }
        if (globalTaskEvent === "needs_you_refresh") {
          const targetMachineId =
            frame.machine_id ||
            (frame.payload &&
            typeof frame.payload === "object" &&
            typeof (frame.payload as { machine_id?: unknown }).machine_id === "string"
              ? (frame.payload as { machine_id: string }).machine_id
              : "");
          deps.onTaskNeedsYouEvent?.(targetMachineId, frame);
          return;
        }
      }
      deps.scheduleRefresh();
    },
    triggerFullResync
  );

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      hiddenAt = nowFn();
      return;
    }
    if (document.visibilityState === "visible") {
      const awayMs = hiddenAt !== null ? Math.max(0, nowFn() - hiddenAt) : Infinity;
      hiddenAt = null;
      const reconnecting =
        typeof deps.client.reconnectNow === "function"
          ? deps.client.reconnectNow({
              force: awayMs >= minAwayMs,
              staleAfterMs: minAwayMs,
            })
          : false;
      const wsConnected =
        !reconnecting &&
        (typeof deps.client.isWSConnected === "function" ? deps.client.isWSConnected() : false);
      if (wsConnected && awayMs < minAwayMs) {
        return;
      }
      triggerFullResync();
    }
  };
  const onOnline = () => {
    deps.client.reconnectNow?.({ force: true });
    triggerFullResync();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }

  const reconcileTimer = setInterval(() => {
    if (cancelled) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }
    const wsConnected =
      typeof deps.client.isWSConnected === "function" ? deps.client.isWSConnected() : false;
    if (
      wsConnected &&
      lastSuccessfulRefreshAt !== null &&
      nowFn() - lastSuccessfulRefreshAt < safetyReconcileMs
    ) {
      // WS is healthy and the last refresh succeeded within the 5m safety-net window.
      return;
    }
    runRefresh();
  }, deps.reconcileIntervalMs ?? FLEET_DISCONNECTED_POLL_INTERVAL_MS);

  return () => {
    if (cancelled) return;
    cancelled = true;
    disconnect();
    clearInterval(reconcileTimer);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onOnline);
    }
    deps.onStopCleanup();
  };
}

export interface UseFleetSyncOptions {
  client: HydraClient;
  authenticated: boolean;
  onMachinesPruned?: (validIds: ReadonlySet<string>) => void;
  onStreamMachineCaps?: (machineId: string, caps: StreamMachineCapabilities | undefined) => void;
  onTaskNeedsYouEvent?: (machineId: string, frame: WireFrame) => void;
  onQueueCountUpdated?: (update: QueueCountUpdate) => void;
  onSessionReboundApplied?: (
    oldSessionKey: string,
    newSessionKey: string,
    nextSummary: SessionSummary
  ) => void;
  onRefreshError?: (message: string) => void;
  onPinError?: (message: string) => void;
  onPinOptimistic?: (session: SessionSummary, pinned: boolean) => void;
  onCleanupBeforeResync?: () => void;
}

export interface UseFleetSyncResult {
  machines: MachineInfo[];
  sessionsByMachine: Record<string, SessionSummary[]>;
  syncGeneration: number;
  reboundEvent: ReboundEventState | null;
  refreshAll: () => Promise<boolean>;
  togglePin: (session: SessionSummary) => Promise<void>;
  handleSessionChanged: () => void;
  handleSessionRebound: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  removeMachine: (machineId: string) => void;
  reset: () => void;
}

export function useFleetSync(options: UseFleetSyncOptions): UseFleetSyncResult {
  const { client, authenticated } = options;

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const machines = useFleetStore((s) => s.machines);
  const sessionsByMachine = useFleetStore((s) => s.sessionsByMachine);
  const syncGeneration = useFleetStore((s) => s.syncGeneration);
  const reboundEvent = useFleetStore((s) => s.reboundEvent);

  const reboundSeqRef = useRef(0);
  const refreshEpochRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const activeRefreshSeqRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedEpochRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const stopActiveSyncRef = useRef<(() => void) | null>(null);
  const refreshAllRef = useRef<() => Promise<boolean>>(async () => false);
  const hasSavedSnapshotRef = useRef(false);

  const pinControllerRef = useRef<PinMutationController | null>(null);
  if (pinControllerRef.current === null) {
    pinControllerRef.current = createPinMutationController({
      getCurrentRefreshSeq: () => refreshSeqRef.current,
      getActiveRefreshSeq: () => activeRefreshSeqRef.current,
      sendSetPin: (session, pinned) =>
        callbacksRef.current.client.rpc(session.machine_id, ActionSetPin, {
          agent: session.agent_type,
          session_id: session.session_id,
          pinned,
        }),
      applyOptimistic: (session, pinned) => {
        useFleetStore.getState().setSessionsByMachine((prev) => {
          const list = prev[session.machine_id];
          if (!list) return prev;
          return {
            ...prev,
            [session.machine_id]: list.map((item) =>
              item.agent_type === session.agent_type && item.session_id === session.session_id
                ? { ...item, pinned }
                : item
            ),
          };
        });
        callbacksRef.current.onPinOptimistic?.(session, pinned);
      },
      onError: (message) => callbacksRef.current.onPinError?.(message),
      onRevert: () => void refreshAllRef.current(),
    });
  }

  const refreshAll = useCallback(async (): Promise<boolean> => {
    const epoch = refreshEpochRef.current;
    if (refreshInFlightRef.current) {
      refreshQueuedEpochRef.current = epoch;
      return false;
    }
    refreshInFlightRef.current = true;
    const myRefreshSeq = ++refreshSeqRef.current;
    activeRefreshSeqRef.current = myRefreshSeq;
    const abortCtrl = new AbortController();
    streamAbortRef.current = abortCtrl;
    let succeeded = false;

    try {
      const { aborted, snapshotDirty } = await executeParallelFleetRefresh({
        listMachines: (sig) => client.listMachines(sig),
        streamSessions: (onChunk, sig) => client.streamSessions(onChunk, sig),
        signal: abortCtrl.signal,
        abort: () => abortCtrl.abort(),
        isStale: () => epoch !== refreshEpochRef.current,
        getPrevMachines: () => useFleetStore.getState().machines,
        setMachines: (nextMachines) => useFleetStore.getState().setMachines(nextMachines),
        getPrevSessions: () => useFleetStore.getState().sessionsByMachine,
        setSessions: (nextSessions) => useFleetStore.getState().setSessionsByMachine(nextSessions),
        applySessionList: (_machineId, list) =>
          applyPendingPinOverridesToList(
            list,
            pinControllerRef.current?.getOverridesForRefresh(myRefreshSeq)
          ),
        onMachinesPruned: (validIds) => callbacksRef.current.onMachinesPruned?.(validIds),
        onStreamMachineCaps: (machineId, caps) =>
          callbacksRef.current.onStreamMachineCaps?.(machineId, caps),
        initialDirty: !hasSavedSnapshotRef.current,
      });

      if (!aborted) {
        succeeded = true;
        if (snapshotDirty) {
          hasSavedSnapshotRef.current = true;
          const latest = useFleetStore.getState();
          await client
            .saveCachedSnapshot({
              updated_at: Date.now(),
              machines: latest.machines,
              sessions_by_machine: latest.sessionsByMachine,
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      succeeded = false;
      const wasAbortedBeforeCatch = abortCtrl.signal.aborted;
      abortCtrl.abort();
      if (!wasAbortedBeforeCatch && epoch === refreshEpochRef.current) {
        callbacksRef.current.onRefreshError?.(
          e instanceof Error ? e.message : "Failed to refresh machines"
        );
      }
    } finally {
      if (streamAbortRef.current === abortCtrl) {
        streamAbortRef.current = null;
      }
      if (activeRefreshSeqRef.current === myRefreshSeq) {
        activeRefreshSeqRef.current = null;
      }
      pinControllerRef.current?.onRefreshComplete(myRefreshSeq);
      refreshInFlightRef.current = false;
      const queuedEpoch = refreshQueuedEpochRef.current;
      if (queuedEpoch !== null) {
        refreshQueuedEpochRef.current = null;
        if (queuedEpoch === refreshEpochRef.current) {
          void refreshAll();
        }
      }
    }
    return succeeded;
  }, [client]);
  refreshAllRef.current = refreshAll;

  const togglePin = useCallback(async (session: SessionSummary) => {
    await pinControllerRef.current?.toggle(session);
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (debounceTimerRef.current !== null) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void refreshAll();
    }, 250);
  }, [refreshAll]);

  const applySessionUpdatedEvent = useCallback(
    (frameMachineId: string | undefined, payload: unknown): boolean => {
      const overrides = pinControllerRef.current?.getOverridesForEvent();
      const check = reduceSessionUpdated(
        useFleetStore.getState().sessionsByMachine,
        frameMachineId,
        payload,
        overrides
      );
      if (!check.handled) return false;
      useFleetStore.getState().setSessionsByMachine((prev) =>
        reduceSessionUpdated(
          prev,
          frameMachineId,
          payload,
          pinControllerRef.current?.getOverridesForEvent()
        ).next
      );
      return true;
    },
    []
  );

  const applyMachineStatusEvent = useCallback(
    (frameMachineId: string | undefined, payload: unknown): boolean => {
      const check = reduceMachineStatus(
        useFleetStore.getState().machines,
        frameMachineId,
        payload
      );
      if (!check.handled) return false;
      useFleetStore.getState().setMachines((prev) =>
        reduceMachineStatus(prev, frameMachineId, payload).next
      );
      return check.cameOnline;
    },
    []
  );

  const applyMachineConfigUpdatedEvent = useCallback(
    (frameMachineId: string | undefined, payload: unknown) => {
      useFleetStore.getState().setMachines((prev) =>
        reduceMachineConfigUpdated(prev, frameMachineId, payload).next
      );
    },
    []
  );

  const applySessionQueueUpdatedEvent = useCallback(
    (frameMachineId: string | undefined, payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const ev = payload as Partial<SessionQueueUpdatedEvent>;
      const targetMachineId =
        typeof ev.machine_id === "string" && ev.machine_id ? ev.machine_id : frameMachineId;
      if (
        !targetMachineId ||
        typeof ev.agent_type !== "string" ||
        !ev.agent_type ||
        typeof ev.session_id !== "string" ||
        !ev.session_id
      ) {
        return;
      }
      const nextCount = Array.isArray(ev.queued_prompts) ? ev.queued_prompts.length : 0;
      useFleetStore.getState().setSessionsByMachine((prev) =>
        patchSessionsQueueCount(prev, frameMachineId, payload)
      );
      callbacksRef.current.onQueueCountUpdated?.({
        machineId: targetMachineId,
        agentType: ev.agent_type,
        sessionId: ev.session_id,
        queuedPromptCount: nextCount,
      });
    },
    []
  );

  const handleSessionChanged = useCallback(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleSessionRebound = useCallback((oldSessionKey: string, nextSummary: SessionSummary) => {
    const newKey = sessionCompositeKey(nextSummary);
    useFleetStore.getState().setSessionsByMachine((prev) =>
      reduceSessionRebound(prev, oldSessionKey, nextSummary)
    );
    callbacksRef.current.onSessionReboundApplied?.(oldSessionKey, newKey, nextSummary);
    reboundSeqRef.current += 1;
    useFleetStore.getState().setReboundEvent({
      oldKey: oldSessionKey,
      next: nextSummary,
      seq: reboundSeqRef.current,
    });
  }, []);

  const reset = useCallback(() => {
    stopActiveSyncRef.current?.();
    pinControllerRef.current?.reset();
    refreshEpochRef.current += 1;
    refreshQueuedEpochRef.current = null;
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    streamAbortRef.current?.abort();
    useFleetStore.getState().resetFleet();
  }, []);

  const removeMachine = useCallback((machineId: string) => {
    useFleetStore.getState().removeMachine(machineId);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    refreshEpochRef.current += 1;

    const stopSession = startFleetSyncSession({
      client,
      getSessions: () => useFleetStore.getState().sessionsByMachine,
      applyCachedSnapshot: (cached) => {
        const st = useFleetStore.getState();
        if (st.machines.length === 0) st.setMachines(cached.machines);
        if (Object.keys(st.sessionsByMachine).length === 0) {
          st.setSessionsByMachine(cached.sessions_by_machine);
        }
      },
      refreshAll,
      scheduleRefresh,
      incrementSyncGeneration: () => useFleetStore.getState().incrementSyncGeneration(),
      applySessionUpdatedEvent,
      applyMachineStatusEvent,
      applyMachineConfigUpdatedEvent,
      applySessionQueueUpdatedEvent,
      handleSessionRebound,
      onTaskNeedsYouEvent: (machineId, frame) => {
        callbacksRef.current.onTaskNeedsYouEvent?.(machineId, frame);
      },
      onStopCleanup: () => {
        pinControllerRef.current?.reset();
        refreshEpochRef.current += 1;
        if (debounceTimerRef.current !== null) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        callbacksRef.current.onCleanupBeforeResync?.();
        refreshQueuedEpochRef.current = null;
        streamAbortRef.current?.abort();
      },
    });

    const stopActiveSync = () => {
      if (stopActiveSyncRef.current === stopActiveSync) {
        stopActiveSyncRef.current = null;
      }
      stopSession();
    };
    stopActiveSyncRef.current = stopActiveSync;

    return stopActiveSync;
  }, [
    authenticated,
    client,
    refreshAll,
    scheduleRefresh,
    applySessionUpdatedEvent,
    applySessionQueueUpdatedEvent,
    applyMachineStatusEvent,
    applyMachineConfigUpdatedEvent,
    handleSessionRebound,
  ]);

  return {
    machines,
    sessionsByMachine,
    syncGeneration,
    reboundEvent,
    refreshAll,
    togglePin,
    handleSessionChanged,
    handleSessionRebound,
    removeMachine,
    reset,
  };
}
