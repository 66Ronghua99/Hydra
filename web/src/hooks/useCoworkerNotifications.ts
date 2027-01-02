import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EventCoworkerRosterUpdated,
  EventWorkroomDeleted,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomUpdated,
  type HydraClient,
  type WireFrame,
  type WorkroomDeletedEvent,
  type WorkroomSummary,
  type WorkroomUpdatedEvent,
} from "@hydra/protocol";

import { mergeWorkroomInList } from "../lib/workroomState.js";
import { useUiModalStore } from "../stores/uiModalStore.js";

export function countNeedsBossWorkrooms(
  rooms: ReadonlyArray<Pick<WorkroomSummary, "status" | "needs_owner_attention">>
): number {
  let count = 0;
  for (const room of rooms) {
    if (room.status !== "archived" && Boolean(room.needs_owner_attention)) {
      count += 1;
    }
  }
  return count;
}

export function buildAttentionMapFromWorkrooms(
  rooms: ReadonlyArray<Pick<WorkroomSummary, "id" | "status" | "needs_owner_attention">>
): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const room of rooms) {
    if (room.status !== "archived" && Boolean(room.needs_owner_attention)) {
      next[room.id] = true;
    }
  }
  return next;
}

export function applyWorkroomUpdatedAttentionMap(
  prev: Readonly<Record<string, boolean>>,
  room: Pick<WorkroomSummary, "id" | "status" | "needs_owner_attention">
): Record<string, boolean> {
  if (!room.id) return { ...prev };
  const needsBoss = room.status !== "archived" && Boolean(room.needs_owner_attention);
  const had = Boolean(prev[room.id]);
  if (needsBoss === had) {
    return { ...prev };
  }
  const next: Record<string, boolean> = { ...prev };
  if (needsBoss) {
    next[room.id] = true;
  } else {
    delete next[room.id];
  }
  return next;
}

export function countAttentionMap(map: Readonly<Record<string, boolean>>): number {
  let count = 0;
  for (const val of Object.values(map)) {
    if (val) count += 1;
  }
  return count;
}

/**
 * Anti-noise contract: routine internal coworker messages, member status pulses,
 * and roster updates NEVER increment owner badges or fire toasts.
 * Only `workroom.updated` and `workroom.deleted` frames may update the badge.
 */
export function isCoworkerBadgeEvent(action?: string): boolean {
  return action === EventWorkroomUpdated || action === EventWorkroomDeleted;
}

export function isCoworkerAntiNoiseIgnoredEvent(action?: string): boolean {
  return (
    action === EventWorkroomMessage ||
    action === EventWorkroomMemberStatus ||
    action === EventCoworkerRosterUpdated
  );
}

export function applyCoworkerWireFrameToAttentionState(
  prevByMachine: Readonly<Record<string, Record<string, boolean>>>,
  frame: WireFrame
): {
  changed: boolean;
  machineId?: string;
  nextByMachine: Record<string, Record<string, boolean>>;
  nextCount?: number;
} {
  if (frame.type !== "event") {
    return { changed: false, nextByMachine: { ...prevByMachine } };
  }
  if (isCoworkerAntiNoiseIgnoredEvent(frame.action) || !isCoworkerBadgeEvent(frame.action)) {
    return { changed: false, nextByMachine: { ...prevByMachine } };
  }
  if (frame.action === EventWorkroomDeleted) {
    const payload = frame.payload as WorkroomDeletedEvent | undefined;
    const roomId = payload?.room_id;
    const machineId = payload?.machine_id || frame.machine_id;
    if (!machineId || !roomId) {
      return { changed: false, nextByMachine: { ...prevByMachine } };
    }
    const prevMap = prevByMachine[machineId] ?? {};
    const prevCount = countAttentionMap(prevMap);
    const nextMap: Record<string, boolean> = { ...prevMap };
    const hadRoom = Object.hasOwn(nextMap, roomId);
    delete nextMap[roomId];
    const mapCount = countAttentionMap(nextMap);
    const nextCount =
      Object.keys(prevMap).length === 0 && typeof payload.needs_boss_count === "number"
        ? Math.max(0, Math.floor(payload.needs_boss_count))
        : mapCount;
    const nextByMachine: Record<string, Record<string, boolean>> = {
      ...prevByMachine,
      [machineId]: nextMap,
    };
    return {
      changed: hadRoom || nextCount !== prevCount,
      machineId,
      nextByMachine,
      nextCount,
    };
  }

  const payload = frame.payload as WorkroomUpdatedEvent | undefined;
  const room = payload?.workroom;
  const machineId = payload?.machine_id || frame.machine_id;
  if (!machineId || !room || !room.id) {
    return { changed: false, nextByMachine: { ...prevByMachine } };
  }

  const prevMap = prevByMachine[machineId] ?? {};
  const prevCount = countAttentionMap(prevMap);
  const nextMap = applyWorkroomUpdatedAttentionMap(prevMap, room);
  const nextCount = countAttentionMap(nextMap);

  const nextByMachine: Record<string, Record<string, boolean>> = {
    ...prevByMachine,
    [machineId]: nextMap,
  };
  return {
    changed: nextCount !== prevCount || Object.keys(nextMap).length !== Object.keys(prevMap).length,
    machineId,
    nextByMachine,
    nextCount,
  };
}

export function pruneCoworkersNeedsBossByValidMachines(
  prev: Record<string, number>,
  validIds: ReadonlySet<string>
): Record<string, number> {
  let changed = false;
  const next: Record<string, number> = {};
  for (const [id, count] of Object.entries(prev)) {
    if (validIds.has(id)) {
      next[id] = count;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

export interface CoworkerHydrationTracker {
  syncGeneration: number;
  hydratedMachineIds: Set<string>;
}

/**
 * Pure planner that selects which online machines need a `listWorkrooms`
 * hydration pass while avoiding duplicate fetches on unrelated renders.
 *
 * - On a new `syncGeneration` (initial load or reconnect), all currently online
 *   machines are returned.
 * - Within the same `syncGeneration`, only newly-online machines (including
 *   machines that went offline and came back online) are returned.
 */
export function selectMachinesToHydrateCoworkerAttention(
  tracker: CoworkerHydrationTracker,
  onlineMachineIds: ReadonlyArray<string>,
  syncGeneration: number
): string[] {
  const uniqueOnline: string[] = [];
  const onlineSet = new Set<string>();
  for (const id of onlineMachineIds) {
    if (id && !onlineSet.has(id)) {
      onlineSet.add(id);
      uniqueOnline.push(id);
    }
  }

  if (tracker.syncGeneration !== syncGeneration) {
    tracker.syncGeneration = syncGeneration;
    tracker.hydratedMachineIds = new Set(uniqueOnline);
    return uniqueOnline;
  }

  // Drop machines that went offline so coming back online triggers a fresh hydration.
  for (const id of Array.from(tracker.hydratedMachineIds)) {
    if (!onlineSet.has(id)) {
      tracker.hydratedMachineIds.delete(id);
    }
  }

  const toFetch: string[] = [];
  for (const id of uniqueOnline) {
    if (!tracker.hydratedMachineIds.has(id)) {
      tracker.hydratedMachineIds.add(id);
      toFetch.push(id);
    }
  }
  return toFetch;
}

export function createCoworkerHydrationTracker(): CoworkerHydrationTracker {
  return {
    syncGeneration: -1,
    hydratedMachineIds: new Set(),
  };
}

export async function hydrateOnlineMachinesNeedsBoss(
  tracker: CoworkerHydrationTracker,
  onlineMachineIds: ReadonlyArray<string>,
  syncGeneration: number,
  refreshMachine: (machineId: string) => Promise<boolean>
): Promise<string[]> {
  const toFetch = selectMachinesToHydrateCoworkerAttention(
    tracker,
    onlineMachineIds,
    syncGeneration
  );
  await Promise.all(
    toFetch.map(async (machineId) => {
      const ok = await refreshMachine(machineId);
      if (!ok && tracker.syncGeneration === syncGeneration) {
        tracker.hydratedMachineIds.delete(machineId);
      }
    })
  );
  return toFetch;
}

export function createWorkroomsSingleflight() {
  const inFlight = new Map<string, Promise<WorkroomSummary[] | null>>();
  return {
    run(
      machineId: string,
      loader: () => Promise<WorkroomSummary[] | null>
    ): Promise<WorkroomSummary[] | null> {
      const existing = inFlight.get(machineId);
      if (existing) return existing;
      const pending = loader().finally(() => {
        if (inFlight.get(machineId) === pending) {
          inFlight.delete(machineId);
        }
      });
      inFlight.set(machineId, pending);
      return pending;
    },
    delete(machineId: string) {
      inFlight.delete(machineId);
    },
    clear() {
      inFlight.clear();
    },
  };
}

export interface UseCoworkerNotificationsOptions {
  client: HydraClient;
  authenticated: boolean;
  activeMachineId: string | null;
  activeMachineOnline: boolean;
  onlineMachineIds?: readonly string[];
  syncGeneration: number;
}

export interface UseCoworkerNotificationsResult {
  coworkersNeedsBossByMachine: Record<string, number>;
  workroomsByMachine: Record<string, WorkroomSummary[]>;
  workroomsSyncGenByMachine: Record<string, number>;
  fetchWorkroomsShared: (machineId: string) => Promise<WorkroomSummary[] | null>;
  refreshMachineNeedsBoss: (machineId: string) => Promise<boolean>;
  handleCoworkersNeedsBossCountChange: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  pruneRemovedMachines: (validIds: ReadonlySet<string>) => void;
  reset: () => void;
}

export function useCoworkerNotifications(
  options: UseCoworkerNotificationsOptions
): UseCoworkerNotificationsResult {
  const {
    client,
    authenticated,
    activeMachineId,
    activeMachineOnline,
    onlineMachineIds,
    syncGeneration,
  } = options;

  const [coworkersNeedsBossByMachine, setCoworkersNeedsBossByMachine] = useState<
    Record<string, number>
  >({});
  const [workroomsByMachine, setWorkroomsByMachine] = useState<
    Record<string, WorkroomSummary[]>
  >({});
  const [workroomsSyncGenByMachine, setWorkroomsSyncGenByMachine] = useState<
    Record<string, number>
  >({});

  const epochRef = useRef(0);
  const syncGenerationRef = useRef(syncGeneration);
  syncGenerationRef.current = syncGeneration;
  const reqSeqRef = useRef<Record<string, number>>({});
  const attentionByMachineRef = useRef<Record<string, Record<string, boolean>>>({});
  const hydrationTrackerRef = useRef<CoworkerHydrationTracker>(createCoworkerHydrationTracker());
  const inFlightWorkroomsRef = useRef(createWorkroomsSingleflight());

  const reset = useCallback(() => {
    epochRef.current += 1;
    reqSeqRef.current = {};
    attentionByMachineRef.current = {};
    hydrationTrackerRef.current = createCoworkerHydrationTracker();
    inFlightWorkroomsRef.current.clear();
    setCoworkersNeedsBossByMachine({});
    setWorkroomsByMachine({});
    setWorkroomsSyncGenByMachine({});
  }, []);

  useEffect(() => {
    return () => {
      epochRef.current += 1;
      hydrationTrackerRef.current = createCoworkerHydrationTracker();
      inFlightWorkroomsRef.current.clear();
    };
  }, []);

  const fetchWorkroomsShared = useCallback(
    async (machineId: string): Promise<WorkroomSummary[] | null> => {
      if (!machineId) return null;
      return inFlightWorkroomsRef.current.run(machineId, async () => {
        const epoch = epochRef.current;
        const capturedSyncGen = syncGenerationRef.current;
        const seq = (reqSeqRef.current[machineId] ?? 0) + 1;
        reqSeqRef.current[machineId] = seq;
        try {
          const resp = await client.listWorkrooms(machineId, { include_archived: true });
          if (epoch !== epochRef.current || seq !== reqSeqRef.current[machineId]) {
            return resp.payload?.workrooms ?? null;
          }
          if (resp.error || !resp.payload) return null;
          const rooms = resp.payload.workrooms ?? [];
          const map = buildAttentionMapFromWorkrooms(rooms);
          attentionByMachineRef.current[machineId] = map;
          const count = countAttentionMap(map);
          setCoworkersNeedsBossByMachine((prev) =>
            prev[machineId] === count ? prev : { ...prev, [machineId]: count }
          );
          setWorkroomsByMachine((prev) => ({ ...prev, [machineId]: rooms }));
          setWorkroomsSyncGenByMachine((prev) =>
            prev[machineId] === capturedSyncGen ? prev : { ...prev, [machineId]: capturedSyncGen }
          );
          return rooms;
        } catch {
          // Fail silently on transient offline/RPC errors; signal failure so hydration can retry
          return null;
        }
      });
    },
    [client]
  );

  const refreshMachineNeedsBoss = useCallback(
    async (machineId: string): Promise<boolean> => {
      if (!machineId) return true;
      const rooms = await fetchWorkroomsShared(machineId);
      return rooms !== null;
    },
    [fetchWorkroomsShared]
  );

  const handleCoworkersNeedsBossCountChange = useCallback(
    (
      machineId: string,
      count: number,
      rooms?: ReadonlyArray<WorkroomSummary>
    ) => {
      if (!machineId) return;
      reqSeqRef.current[machineId] = (reqSeqRef.current[machineId] ?? 0) + 1;
      let resolvedCount = Math.max(0, Math.floor(count));
      if (rooms) {
        const map = buildAttentionMapFromWorkrooms(rooms);
        attentionByMachineRef.current[machineId] = map;
        resolvedCount = countAttentionMap(map);
        setWorkroomsByMachine((prev) =>
          prev[machineId] === rooms ? prev : { ...prev, [machineId]: [...rooms] }
        );
        const curSyncGen = syncGenerationRef.current;
        setWorkroomsSyncGenByMachine((prev) =>
          prev[machineId] === curSyncGen ? prev : { ...prev, [machineId]: curSyncGen }
        );
      }
      setCoworkersNeedsBossByMachine((prev) =>
        prev[machineId] === resolvedCount ? prev : { ...prev, [machineId]: resolvedCount }
      );
    },
    []
  );

  const pruneRemovedMachines = useCallback((validIds: ReadonlySet<string>) => {
    for (const id of Object.keys(reqSeqRef.current)) {
      if (!validIds.has(id)) {
        delete reqSeqRef.current[id];
      }
    }
    for (const id of Object.keys(attentionByMachineRef.current)) {
      if (!validIds.has(id)) {
        delete attentionByMachineRef.current[id];
        inFlightWorkroomsRef.current.delete(id);
      }
    }
    for (const id of Array.from(hydrationTrackerRef.current.hydratedMachineIds)) {
      if (!validIds.has(id)) {
        hydrationTrackerRef.current.hydratedMachineIds.delete(id);
      }
    }
    setCoworkersNeedsBossByMachine((prev) =>
      pruneCoworkersNeedsBossByValidMachines(prev, validIds)
    );
    setWorkroomsByMachine((prev) => {
      let changed = false;
      const next: Record<string, WorkroomSummary[]> = {};
      for (const [id, list] of Object.entries(prev)) {
        if (validIds.has(id)) {
          next[id] = list;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setWorkroomsSyncGenByMachine((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [id, gen] of Object.entries(prev)) {
        if (validIds.has(id)) {
          next[id] = gen;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Subscribe to WS events for real-time anti-noise badge updates & shared list freshness
  useEffect(() => {
    if (!authenticated) return;
    return client.subscribeEvent((frame) => {
      const result = applyCoworkerWireFrameToAttentionState(
        attentionByMachineRef.current,
        frame
      );
      if (!result.machineId) return;
      attentionByMachineRef.current = result.nextByMachine;
      if (result.nextCount !== undefined) {
        const mid = result.machineId;
        const count = result.nextCount;
        setCoworkersNeedsBossByMachine((prev) =>
          prev[mid] === count ? prev : { ...prev, [mid]: count }
        );
      }
      if (frame.action === EventWorkroomDeleted) {
        const deletedRoomId = (frame.payload as WorkroomDeletedEvent | undefined)?.room_id;
        if (deletedRoomId) {
          const mid = result.machineId;
          useUiModalStore.getState().clearPendingWorkroomTargetIfRoom(mid, deletedRoomId);
          setWorkroomsByMachine((prev) => {
            const existing = prev[mid];
            if (!existing) return prev;
            const filtered = existing.filter((r) => r.id !== deletedRoomId);
            return filtered.length === existing.length ? prev : { ...prev, [mid]: filtered };
          });
        }
        return;
      }
      const updatedRoom = (frame.payload as WorkroomUpdatedEvent | undefined)?.workroom;
      if (updatedRoom?.id) {
        const mid = result.machineId;
        setWorkroomsByMachine((prev) => {
          const existing = prev[mid];
          if (!existing) return prev;
          return { ...prev, [mid]: mergeWorkroomInList(existing, updatedRoom) };
        });
      }
    });
  }, [client, authenticated]);

  const onlineMachineIdsKey = useMemo(() => {
    const ids = new Set<string>();
    if (onlineMachineIds) {
      for (const id of onlineMachineIds) {
        if (id) ids.add(id);
      }
    }
    if (activeMachineId && activeMachineOnline) {
      ids.add(activeMachineId);
    }
    return Array.from(ids).sort().join("\0");
  }, [onlineMachineIds, activeMachineId, activeMachineOnline]);

  // Initial, reconnect, and newly-online hydration across all online machines
  useEffect(() => {
    if (!authenticated) {
      hydrationTrackerRef.current = createCoworkerHydrationTracker();
      return;
    }
    const onlineIds = onlineMachineIdsKey ? onlineMachineIdsKey.split("\0") : [];
    void hydrateOnlineMachinesNeedsBoss(
      hydrationTrackerRef.current,
      onlineIds,
      syncGeneration,
      refreshMachineNeedsBoss
    );
  }, [authenticated, onlineMachineIdsKey, syncGeneration, refreshMachineNeedsBoss]);

  return {
    coworkersNeedsBossByMachine,
    workroomsByMachine,
    workroomsSyncGenByMachine,
    fetchWorkroomsShared,
    refreshMachineNeedsBoss,
    handleCoworkersNeedsBossCountChange,
    pruneRemovedMachines,
    reset,
  };
}
