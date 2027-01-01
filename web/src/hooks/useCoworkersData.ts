import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CoworkerDraftJob,
  CoworkerGroup,
  CoworkerScopeSummary,
  CoworkerSummary,
  CoworkerTemplate,
  HydraClient,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSchedule,
  WorkroomSummary,
} from "@hydra/protocol";
import { DEFAULT_WORKROOM_FEED_FILTER } from "../lib/workroomFeedFilter.js";
import { groupWorkroomsByAttention } from "../components/coworkers/coworkerUtils.js";
import { countNeedsBossWorkrooms } from "./useCoworkerNotifications.js";
import { workroomCache } from "../cache/workroomCache.js";
import { pickDefaultWorkroomId } from "./coworkersDataHelpers.js";
import { dispatchCoworkersEventFrame } from "./coworkersEventDispatch.js";
import { fetchCoworkersSnapshot } from "./coworkersDataFetchers.js";
import { useWorkroomSchedules } from "./useWorkroomSchedules.js";
import { useCoworkersDiscovery } from "./useCoworkersDiscovery.js";
import { useActiveWorkroomSlot } from "./useActiveWorkroomSlot.js";
import { useWorkroomMutations } from "./useWorkroomMutations.js";

export type { LoadWorkroomDetailOptions } from "./coworkersDataFetchers.js";

export interface UseCoworkersDataOptions {
  client: HydraClient;
  activeMachineId: string;
  isOnline: boolean;
  syncGeneration: number;
  onNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  onDraftJobCompleted?: (coworker: CoworkerSummary) => void;
  onExternalWorkroomSelected?: () => void;
  sharedWorkrooms?: WorkroomSummary[];
  sharedWorkroomsSyncGeneration?: number;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  initialWorkrooms?: WorkroomSummary[];
  initialCoworkers?: CoworkerSummary[];
  initialGroups?: CoworkerGroup[];
  initialGroupsSupported?: boolean;
  initialKnownScopes?: CoworkerScopeSummary[];
  initialSelectedWorkroomId?: string | null;
  initialMessages?: WorkroomMessage[];
  initialFeedFilter?: WorkroomFeedFilter;
  initialSchedules?: WorkroomSchedule[];
}

export function useCoworkersData({
  client,
  activeMachineId,
  isOnline,
  syncGeneration,
  onNeedsBossCountChange,
  onDraftJobCompleted,
  onExternalWorkroomSelected,
  sharedWorkrooms,
  sharedWorkroomsSyncGeneration,
  fetchWorkroomsShared,
  initialWorkrooms,
  initialCoworkers,
  initialGroups,
  initialGroupsSupported,
  initialKnownScopes,
  initialSelectedWorkroomId,
  initialMessages,
  initialFeedFilter,
  initialSchedules,
}: UseCoworkersDataOptions) {
  const seedWorkrooms = initialWorkrooms ?? sharedWorkrooms;
  const resolvedInitialRoomId = useMemo(() => {
    if (initialSelectedWorkroomId !== undefined) return initialSelectedWorkroomId;
    const remembered = activeMachineId
      ? workroomCache.getLastSelectedWorkroom(activeMachineId)
      : null;
    if (seedWorkrooms && seedWorkrooms.length > 0) {
      return pickDefaultWorkroomId(remembered, seedWorkrooms);
    }
    return remembered ?? initialWorkrooms?.[0]?.id ?? null;
    // Only computed for initial state seed on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolvedInitialFilter: WorkroomFeedFilter = useMemo(() => {
    if (initialFeedFilter !== undefined) return initialFeedFilter;
    if (activeMachineId && resolvedInitialRoomId) {
      return workroomCache.getRoomFeedFilter(activeMachineId, resolvedInitialRoomId);
    }
    return DEFAULT_WORKROOM_FEED_FILTER;
    // Only computed for initial state seed on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialCachedRoom =
    !initialMessages && activeMachineId && resolvedInitialRoomId
      ? workroomCache.getWorkroom(activeMachineId, resolvedInitialRoomId, resolvedInitialFilter)
      : undefined;

  const [workrooms, setWorkrooms] = useState<WorkroomSummary[]>(seedWorkrooms ?? []);
  const [coworkers, setCoworkers] = useState<CoworkerSummary[]>(initialCoworkers ?? []);
  const [groups, setGroups] = useState<CoworkerGroup[]>(initialGroups ?? []);
  const [groupsSupported, setGroupsSupported] = useState<boolean>(
    initialGroupsSupported ?? true
  );
  const [knownScopes, setKnownScopes] = useState<CoworkerScopeSummary[]>(
    initialKnownScopes ?? []
  );
  const [templates, setTemplates] = useState<CoworkerTemplate[]>(() =>
    activeMachineId ? (workroomCache.getCoworkerTemplates(activeMachineId) ?? []) : []
  );
  const [draftJobs, setDraftJobs] = useState<CoworkerDraftJob[]>([]);
  const [loading, setLoading] = useState(
    seedWorkrooms === undefined && initialCoworkers === undefined
  );
  const [error, setError] = useState("");
  const [roomActionErr, setRoomActionErr] = useState("");

  const [selectedWorkroomId, setSelectedWorkroomId] = useState<string | null>(
    resolvedInitialRoomId
  );
  const [selectedWorkroomDetail, setSelectedWorkroomDetail] = useState<WorkroomSummary | null>(
    () => {
      if (initialCachedRoom) return initialCachedRoom.workroom;
      return seedWorkrooms?.find((r) => r.id === resolvedInitialRoomId) ?? null;
    }
  );

  const onNeedsBossCountChangeRef = useRef(onNeedsBossCountChange);
  onNeedsBossCountChangeRef.current = onNeedsBossCountChange;
  const onDraftJobCompletedRef = useRef(onDraftJobCompleted);
  onDraftJobCompletedRef.current = onDraftJobCompleted;
  const onExternalWorkroomSelectedRef = useRef(onExternalWorkroomSelected);
  onExternalWorkroomSelectedRef.current = onExternalWorkroomSelected;
  const selectedWorkroomIdRef = useRef(selectedWorkroomId);
  selectedWorkroomIdRef.current = selectedWorkroomId;

  const prevSnapshotSyncGenRef = useRef(syncGeneration);
  const unmountedRef = useRef(false);
  const loadAllSeqRef = useRef(0);
  const prevMachineIdRef = useRef(activeMachineId);
  const workroomsInitializedForMachineRef = useRef<string | null>(
    seedWorkrooms !== undefined ? activeMachineId : null
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const groupedWorkrooms = useMemo(() => groupWorkroomsByAttention(workrooms), [workrooms]);
  const needsBossCount = useMemo(() => countNeedsBossWorkrooms(workrooms), [workrooms]);
  const untrustedCoworkerCount = useMemo(
    () => coworkers.filter((c) => c.trust_status !== "trusted").length,
    [coworkers]
  );

  const selectedWorkroom = useMemo(() => {
    if (!selectedWorkroomId) return null;
    if (selectedWorkroomDetail && selectedWorkroomDetail.id === selectedWorkroomId) {
      return selectedWorkroomDetail;
    }
    return workrooms.find((r) => r.id === selectedWorkroomId) ?? null;
  }, [selectedWorkroomId, selectedWorkroomDetail, workrooms]);

  // Notify parent of Needs Boss count outside state updaters (React 19 / StrictMode safe)
  useEffect(() => {
    if (!activeMachineId) return;
    if (workroomsInitializedForMachineRef.current !== activeMachineId) return;
    onNeedsBossCountChangeRef.current?.(
      activeMachineId,
      countNeedsBossWorkrooms(workrooms),
      workrooms
    );
  }, [activeMachineId, workrooms]);

  const sharedWorkroomsRef = useRef(sharedWorkrooms);
  sharedWorkroomsRef.current = sharedWorkrooms;
  const sharedWorkroomsSyncGenRef = useRef(sharedWorkroomsSyncGeneration);
  sharedWorkroomsSyncGenRef.current = sharedWorkroomsSyncGeneration;
  const syncGenerationRef = useRef(syncGeneration);
  syncGenerationRef.current = syncGeneration;

  const loadAll = useCallback(
    async (opts?: { forceWorkrooms?: boolean }) => {
      const canReusePrewarmedWorkrooms =
        !opts?.forceWorkrooms &&
        sharedWorkroomsRef.current !== undefined &&
        sharedWorkroomsSyncGenRef.current === syncGenerationRef.current;
      await fetchCoworkersSnapshot({
        client,
        activeMachineId,
        isOnline,
        includeTemplates: false,
        prewarmedWorkrooms: canReusePrewarmedWorkrooms ? sharedWorkroomsRef.current : undefined,
        fetchWorkroomsShared,
        refs: {
          unmountedRef,
          loadAllSeqRef,
          workroomsInitializedForMachineRef,
        },
        setLoading,
        setError,
        setWorkrooms,
        setSelectedWorkroomId,
        setCoworkers,
        setKnownScopes,
        setTemplates,
        setDraftJobs,
        setGroups,
        setGroupsSupported,
      });
    },
    [client, activeMachineId, isOnline, fetchWorkroomsShared]
  );

  const { scanProjectScope, loadTemplatesOnDemand } = useCoworkersDiscovery({
    client,
    activeMachineId,
    isOnline,
    unmountedRef,
    setCoworkers,
    setKnownScopes,
    setTemplates,
  });

  const {
    workroomSchedules,
    setWorkroomSchedules,
    loadingSchedules,
    loadWorkroomSchedules,
    applyScheduleUpsert,
    applyScheduleRemoved,
    resetSchedules,
  } = useWorkroomSchedules({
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
  });

  const {
    feedFilter,
    feedFilterRef,
    setFeedFilter,
    setFeedFilterState,
    messages,
    setMessages,
    referencedMessagesById,
    historyExpanded,
    hasMoreMessages,
    setHasMoreMessages,
    loadingRoom,
    loadingMoreMessages,
    hydratedSlotKeyRef,
    seenMessageIdsByRoomRef,
    applyEpochAdvanceIfNewer,
    loadWorkroomDetail,
    handleLoadMoreMessages,
    handleCollapseHistory,
    selectWorkroom,
  } = useActiveWorkroomSlot({
    client,
    activeMachineId,
    isOnline,
    syncGeneration,
    seedWorkrooms,
    resolvedInitialRoomId,
    resolvedInitialFilter,
    initialCachedRoom,
    initialSelectedWorkroomId,
    initialMessages,
    initialFeedFilter,
    selectedWorkroomId,
    selectedWorkroomIdRef,
    selectedWorkroomDetail,
    selectedWorkroomEpochMsgId: selectedWorkroom?.feed_epoch_msg_id ?? 0,
    setSelectedWorkroomDetail,
    setSelectedWorkroomId,
    setWorkrooms,
    setRoomActionErr,
    unmountedRef,
    workroomsInitializedForMachineRef,
    onExternalWorkroomSelectedRef,
    resetSchedules,
  });

  const {
    handleWorkroomUpdated,
    handleMessagePosted,
    handleMessageUpdated,
    handleMessageDeleted,
    handleWorkroomCreated,
  } = useWorkroomMutations({
    activeMachineId,
    selectedWorkroomIdRef,
    feedFilterRef,
    hydratedSlotKeyRef,
    workroomsInitializedForMachineRef,
    seenMessageIdsByRoomRef,
    setWorkrooms,
    setSelectedWorkroomId,
    setSelectedWorkroomDetail,
    setMessages,
    setHasMoreMessages,
    setFeedFilterState,
    resetSchedules,
    applyEpochAdvanceIfNewer,
  });

  // Initial load on machine change / reconnect
  useEffect(() => {
    const isSyncResync = syncGeneration !== prevSnapshotSyncGenRef.current;
    prevSnapshotSyncGenRef.current = syncGeneration;
    if (!isSyncResync && (initialWorkrooms !== undefined || initialCoworkers !== undefined)) {
      return;
    }
    void loadAll();
  }, [loadAll, syncGeneration, initialWorkrooms, initialCoworkers]);

  // Clear schedules, knownScopes & groups strictly on machine switch to avoid cross-machine state leakage.
  useEffect(() => {
    if (prevMachineIdRef.current !== activeMachineId) {
      prevMachineIdRef.current = activeMachineId;
      hydratedSlotKeyRef.current = null;
      resetSchedules();
      setKnownScopes([]);
      setGroups([]);
      setGroupsSupported(true);
    }
  }, [activeMachineId, hydratedSlotKeyRef, resetSchedules]);

  // Real-time WebSocket subscriptions
  useEffect(() => {
    if (!activeMachineId) return;
    return client.subscribeEvent((frame) => {
      dispatchCoworkersEventFrame(frame, activeMachineId, {
        getSelectedWorkroomId: () => selectedWorkroomIdRef.current,
        getFeedFilter: () => feedFilterRef.current,
        seenMessageIdsByRoom: seenMessageIdsByRoomRef.current,
        markWorkroomsInitialized: (machineId) => {
          workroomsInitializedForMachineRef.current = machineId;
        },
        setCoworkers,
        setGroups,
        setGroupsSupported,
        setKnownScopes,
        setDraftJobs,
        onDraftJobCompleted: (coworker) => {
          onDraftJobCompletedRef.current?.(coworker);
        },
        setWorkrooms,
        setSelectedWorkroomDetail,
        setMessages,
        setWorkroomSchedules,
        onWorkroomEpochAdvanced: applyEpochAdvanceIfNewer,
      });
    });
  }, [
    client,
    activeMachineId,
    feedFilterRef,
    seenMessageIdsByRoomRef,
    setMessages,
    setWorkroomSchedules,
    applyEpochAdvanceIfNewer,
  ]);

  return {
    workrooms,
    coworkers,
    setCoworkers,
    groups,
    setGroups,
    groupsSupported,
    knownScopes,
    setKnownScopes,
    scanProjectScope,
    templates,
    draftJobs,
    setDraftJobs,
    loading,
    error,
    setError,
    roomActionErr,
    setRoomActionErr,
    selectedWorkroomId,
    selectedWorkroom,
    feedFilter,
    setFeedFilter,
    messages,
    referencedMessagesById,
    historyExpanded,
    hasMoreMessages,
    loadingRoom,
    loadingMoreMessages,
    workroomSchedules,
    loadingSchedules,
    groupedWorkrooms,
    needsBossCount,
    untrustedCoworkerCount,
    loadAll,
    loadTemplatesOnDemand,
    loadWorkroomDetail,
    loadWorkroomSchedules,
    applyScheduleUpsert,
    applyScheduleRemoved,
    handleLoadMoreMessages,
    handleCollapseHistory,
    handleWorkroomUpdated,
    handleMessagePosted,
    handleMessageUpdated,
    handleMessageDeleted,
    handleWorkroomCreated,
    selectWorkroom,
  };
}
