import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { HydraClient, WorkroomSchedule, WorkroomSummary } from "@hydra/protocol";
import { fetchWorkroomSchedules } from "./coworkersDataFetchers.js";

interface UseWorkroomSchedulesOptions {
  client: Pick<HydraClient, "rpc">;
  activeMachineId: string;
  isOnline: boolean;
  syncGeneration: number;
  selectedWorkroomId: string | null;
  selectedWorkroomIdRef: { current: string | null };
  unmountedRef: { current: boolean };
  initialSchedules?: WorkroomSchedule[];
  initialSelectedWorkroomId?: string | null;
  setWorkrooms: Dispatch<SetStateAction<WorkroomSummary[]>>;
  setSelectedWorkroomDetail: Dispatch<SetStateAction<WorkroomSummary | null>>;
}

export function useWorkroomSchedules({
  client,
  activeMachineId,
  isOnline,
  syncGeneration,
  selectedWorkroomId,
  selectedWorkroomIdRef,
  unmountedRef,
  initialSchedules,
  initialSelectedWorkroomId,
  setWorkrooms,
  setSelectedWorkroomDetail,
}: UseWorkroomSchedulesOptions) {
  const [workroomSchedules, setWorkroomSchedules] = useState<WorkroomSchedule[]>(
    () => initialSchedules ?? []
  );
  const [loadingSchedules, setLoadingSchedules] = useState(false);
  const workroomSchedulesRef = useRef(workroomSchedules);
  workroomSchedulesRef.current = workroomSchedules;
  const loadSchedulesSeqRef = useRef(0);
  const prevSchedulesSyncGenRef = useRef(syncGeneration);
  const prevMachineIdRef = useRef(activeMachineId);

  const resetSchedules = useCallback(() => {
    loadSchedulesSeqRef.current += 1;
    workroomSchedulesRef.current = [];
    setWorkroomSchedules([]);
    setLoadingSchedules(false);
  }, []);

  const syncRoomActiveScheduleCount = useCallback(
    (roomId: string, nextList: WorkroomSchedule[]) => {
      const activeCount = nextList.filter((s) => s.enabled).length;
      setWorkrooms((prev) =>
        prev.map((r) => (r.id === roomId ? { ...r, active_schedule_count: activeCount } : r))
      );
      setSelectedWorkroomDetail((prev) =>
        prev && prev.id === roomId ? { ...prev, active_schedule_count: activeCount } : prev
      );
    },
    [setWorkrooms, setSelectedWorkroomDetail]
  );

  const loadWorkroomSchedules = useCallback(
    async (roomId: string | null) => {
      await fetchWorkroomSchedules({
        client,
        activeMachineId,
        isOnline,
        roomId,
        refs: {
          unmountedRef,
          loadSchedulesSeqRef,
          selectedWorkroomIdRef,
        },
        setLoadingSchedules,
        setWorkroomSchedules,
        onSchedulesLoaded: syncRoomActiveScheduleCount,
      });
    },
    [
      client,
      activeMachineId,
      isOnline,
      unmountedRef,
      selectedWorkroomIdRef,
      syncRoomActiveScheduleCount,
    ]
  );

  const applyScheduleUpsert = useCallback(
    (schedule: WorkroomSchedule) => {
      if (selectedWorkroomIdRef.current !== schedule.room_id) return;
      const prev = workroomSchedulesRef.current;
      const exists = prev.some((s) => s.id === schedule.id);
      const next = exists
        ? prev.map((s) => (s.id === schedule.id ? schedule : s))
        : [...prev, schedule];
      workroomSchedulesRef.current = next;
      setWorkroomSchedules((cur) => {
        const curExists = cur.some((s) => s.id === schedule.id);
        return curExists
          ? cur.map((s) => (s.id === schedule.id ? schedule : s))
          : [...cur, schedule];
      });
      syncRoomActiveScheduleCount(schedule.room_id, next);
    },
    [selectedWorkroomIdRef, syncRoomActiveScheduleCount]
  );

  const applyScheduleRemoved = useCallback(
    (roomId: string, scheduleId: string) => {
      if (selectedWorkroomIdRef.current !== roomId) return;
      const next = workroomSchedulesRef.current.filter((s) => s.id !== scheduleId);
      workroomSchedulesRef.current = next;
      setWorkroomSchedules((cur) => cur.filter((s) => s.id !== scheduleId));
      syncRoomActiveScheduleCount(roomId, next);
    },
    [selectedWorkroomIdRef, syncRoomActiveScheduleCount]
  );

  // Clear schedules strictly on machine switch before the schedule-load effect below
  // so the new machine's fetch is never invalidated by a late resetSchedules().
  useEffect(() => {
    if (prevMachineIdRef.current !== activeMachineId) {
      prevMachineIdRef.current = activeMachineId;
      resetSchedules();
    }
  }, [activeMachineId, resetSchedules]);

  // Load selected workroom schedules whenever room selection or sync generation changes.
  useEffect(() => {
    const isSyncResync = syncGeneration !== prevSchedulesSyncGenRef.current;
    prevSchedulesSyncGenRef.current = syncGeneration;
    if (!selectedWorkroomId) {
      resetSchedules();
      return;
    }
    if (
      !isSyncResync &&
      initialSchedules !== undefined &&
      selectedWorkroomId === initialSelectedWorkroomId
    ) {
      return;
    }
    void loadWorkroomSchedules(selectedWorkroomId);
  }, [
    selectedWorkroomId,
    syncGeneration,
    loadWorkroomSchedules,
    resetSchedules,
    initialSchedules,
    initialSelectedWorkroomId,
  ]);

  return {
    workroomSchedules,
    setWorkroomSchedules,
    loadingSchedules,
    loadWorkroomSchedules,
    applyScheduleUpsert,
    applyScheduleRemoved,
    resetSchedules,
  };
}
