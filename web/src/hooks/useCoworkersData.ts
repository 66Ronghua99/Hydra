import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CoworkerDraftJob,
  CoworkerGroup,
  CoworkerScopeSummary,
  CoworkerSummary,
  CoworkerTemplate,
  CreateWorkroomResponse,
  EditWorkroomMessageResponse,
  HydraClient,
  PostWorkroomMessageResponse,
  WithdrawWorkroomMessageResponse,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSchedule,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  DEFAULT_WORKROOM_FEED_FILTER,
  matchesWorkroomFeedFilter,
} from "../lib/workroomFeedFilter.js";
import {
  appendUniqueWorkroomMessage,
  markRoomMessageSeen,
  mergePostMessageWorkroomSnapshot,
  mergeWorkroomInList,
  mergeWorkroomSummary,
  removeWorkroomMessage,
  replaceWorkroomMessage,
  unmarkRoomMessageSeen,
} from "../lib/workroomState.js";
import { groupWorkroomsByAttention } from "../components/coworkers/coworkerUtils.js";
import { countNeedsBossWorkrooms } from "./useCoworkerNotifications.js";
import { captureCacheEpoch, isCacheEpochCurrent } from "../cache/cacheLifecycle.js";
import { buildWorkroomCacheKey, workroomCache } from "../cache/workroomCache.js";
import {
  pickDefaultWorkroomId,
  resolveWorkroomEffectLoad,
  saveWorkroomSnapshotToCache,
} from "./coworkersDataHelpers.js";
import { dispatchCoworkersEventFrame } from "./coworkersEventDispatch.js";
import {
  fetchCoworkersSnapshot,
  fetchOlderWorkroomMessages,
  fetchWorkroomDetail,
  fetchWorkroomSchedules,
  mergeCoworkerSummaries,
  mergeKnownScopeSummaries,
  type LoadWorkroomDetailOptions,
} from "./coworkersDataFetchers.js";
import { normalizeDirPath, pathBaseName } from "../utils/pathUtils.js";
import { useUiModalStore } from "../stores/uiModalStore.js";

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
  onWorkroomDeleted?: (roomId: string, wasSelected: boolean) => void;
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
  onWorkroomDeleted,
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
  const workroomsRef = useRef(workrooms);
  workroomsRef.current = workrooms;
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
  const [feedFilter, setFeedFilterState] = useState<WorkroomFeedFilter>(resolvedInitialFilter);
  const [selectedWorkroomDetail, setSelectedWorkroomDetail] = useState<WorkroomSummary | null>(
    () => {
      if (initialCachedRoom) return initialCachedRoom.workroom;
      return seedWorkrooms?.find((r) => r.id === resolvedInitialRoomId) ?? null;
    }
  );
  const [messages, setMessages] = useState<WorkroomMessage[]>(
    () => initialMessages ?? initialCachedRoom?.messages ?? []
  );
  const [referencedMessagesById, setReferencedMessagesById] = useState<
    Record<number, WorkroomMessage>
  >(() => initialCachedRoom?.referencedMessagesById ?? {});
  const [historyExpanded, setHistoryExpanded] = useState<boolean>(
    () => initialCachedRoom?.historyExpanded ?? false
  );
  const [hasMoreMessages, setHasMoreMessages] = useState<boolean>(
    () => initialCachedRoom?.hasMore ?? false
  );
  const [loadingRoom, setLoadingRoom] = useState(false);
  const [loadingMoreMessages, setLoadingMoreMessages] = useState(false);
  const [workroomSchedules, setWorkroomSchedules] = useState<WorkroomSchedule[]>(
    () => initialSchedules ?? []
  );
  const [loadingSchedules, setLoadingSchedules] = useState(false);
  const workroomSchedulesRef = useRef(workroomSchedules);
  workroomSchedulesRef.current = workroomSchedules;

  const onNeedsBossCountChangeRef = useRef(onNeedsBossCountChange);
  onNeedsBossCountChangeRef.current = onNeedsBossCountChange;
  const onDraftJobCompletedRef = useRef(onDraftJobCompleted);
  onDraftJobCompletedRef.current = onDraftJobCompleted;
  const onExternalWorkroomSelectedRef = useRef(onExternalWorkroomSelected);
  onExternalWorkroomSelectedRef.current = onExternalWorkroomSelected;
  const onWorkroomDeletedRef = useRef(onWorkroomDeleted);
  onWorkroomDeletedRef.current = onWorkroomDeleted;
  const selectedWorkroomIdRef = useRef(selectedWorkroomId);
  selectedWorkroomIdRef.current = selectedWorkroomId;
  const feedFilterRef = useRef<WorkroomFeedFilter>(feedFilter);
  feedFilterRef.current = feedFilter;
  const selectedWorkroomDetailRef = useRef(selectedWorkroomDetail);
  selectedWorkroomDetailRef.current = selectedWorkroomDetail;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const referencedMessagesRef = useRef(referencedMessagesById);
  referencedMessagesRef.current = referencedMessagesById;
  const historyExpandedRef = useRef(historyExpanded);
  historyExpandedRef.current = historyExpanded;
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  hasMoreMessagesRef.current = hasMoreMessages;
  const appliedEpochByRoomRef = useRef<Map<string, number>>(
    (() => {
      const map = new Map<string, number>();
      if (seedWorkrooms) {
        for (const r of seedWorkrooms) {
          if ((r.feed_epoch_msg_id ?? 0) > 0) {
            map.set(r.id, r.feed_epoch_msg_id!);
          }
        }
      }
      if (initialCachedRoom) {
        map.set(initialCachedRoom.roomId, initialCachedRoom.appliedEpochMsgId);
      }
      return map;
    })()
  );
  const appliedEpochCountByRoomRef = useRef<Map<string, number>>(
    (() => {
      const map = new Map<string, number>();
      if (seedWorkrooms) {
        for (const r of seedWorkrooms) {
          if ((r.feed_epoch_count ?? 0) > 0) {
            map.set(r.id, r.feed_epoch_count!);
          }
        }
      }
      if (initialCachedRoom) {
        map.set(initialCachedRoom.roomId, initialCachedRoom.appliedEpochCount);
      }
      return map;
    })()
  );
  const nextRoomLoadHintRef = useRef<{ roomId: string; silent: boolean; incremental: boolean } | null>(
    initialCachedRoom
      ? { roomId: initialCachedRoom.roomId, silent: true, incremental: true }
      : null
  );
  const templatesLoadingRef = useRef(false);
  const prevSnapshotSyncGenRef = useRef(syncGeneration);
  const prevRoomSyncGenRef = useRef(syncGeneration);
  const prevRoomIdForFilterRef = useRef<string | null>(resolvedInitialRoomId);
  const hydratedSlotKeyRef = useRef<string | null>(
    activeMachineId &&
      resolvedInitialRoomId &&
      (initialMessages !== undefined || initialCachedRoom !== undefined)
      ? buildWorkroomCacheKey(activeMachineId, resolvedInitialRoomId, resolvedInitialFilter)
      : null
  );
  const unmountedRef = useRef(false);
  const loadAllSeqRef = useRef(0);
  const loadRoomSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
  const loadSchedulesSeqRef = useRef(0);
  const prevSchedulesSyncGenRef = useRef(syncGeneration);
  const prevMachineIdForSchedulesRef = useRef(activeMachineId);
  const workroomsInitializedForMachineRef = useRef<string | null>(
    seedWorkrooms !== undefined ? activeMachineId : null
  );
  const seenMessageIdsByRoomRef = useRef<Map<string, Set<number>>>(
    (() => {
      const map = new Map<string, Set<number>>();
      const initMsgs = initialMessages ?? initialCachedRoom?.messages;
      if (initMsgs) {
        for (const msg of initMsgs) {
          markRoomMessageSeen(map, msg.room_id, msg.id);
        }
      }
      return map;
    })()
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const recordSeenMessages = useCallback(
    (roomId: string, list: ReadonlyArray<Pick<WorkroomMessage, "id">>) => {
      for (const msg of list) {
        markRoomMessageSeen(seenMessageIdsByRoomRef.current, roomId, msg.id);
      }
    },
    []
  );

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

  // Scan an arbitrary allowed project directory on-demand for `.hydra/coworkers/` and merge results.
  const scanProjectScope = useCallback(
    async (
      rawScopeRoot: string
    ): Promise<{ ok: boolean; scopeRoot: string; foundCount: number; error?: string }> => {
      const scopeRoot = normalizeDirPath(rawScopeRoot);
      if (!activeMachineId || !isOnline || !scopeRoot) {
        return { ok: false, scopeRoot, foundCount: 0, error: "Machine offline or empty path" };
      }
      const cacheEpoch = captureCacheEpoch(activeMachineId);
      try {
        const resp = await client.listCoworkers(activeMachineId, { scope_root: scopeRoot });
        if (
          unmountedRef.current ||
          !isCacheEpochCurrent(activeMachineId, cacheEpoch)
        ) {
          return { ok: false, scopeRoot, foundCount: 0 };
        }
        if (resp.error || !resp.payload) {
          return {
            ok: false,
            scopeRoot,
            foundCount: 0,
            error: resp.error?.message || "Failed to scan project directory",
          };
        }
        const returnedCoworkers = resp.payload.coworkers ?? [];
        const matchedInScope = returnedCoworkers.filter(
          (c) => normalizeDirPath(c.scope_root) === scopeRoot
        );
        setCoworkers((prev) => mergeCoworkerSummaries(prev, returnedCoworkers));
        const returnedScopes = resp.payload.known_scopes ?? [];
        const fallbackScope: CoworkerScopeSummary = {
          scope_root: scopeRoot,
          name: pathBaseName(scopeRoot, scopeRoot) || scopeRoot,
          is_git_repo: false,
          coworker_count: matchedInScope.length,
        };
        const scopesToMerge = returnedScopes.some(
          (s) => normalizeDirPath(s.scope_root) === scopeRoot
        )
          ? returnedScopes
          : [...returnedScopes, fallbackScope];
        setKnownScopes((prev) => mergeKnownScopeSummaries(prev, scopesToMerge));
        return { ok: true, scopeRoot, foundCount: matchedInScope.length };
      } catch (e: unknown) {
        return {
          ok: false,
          scopeRoot,
          foundCount: 0,
          error: e instanceof Error ? e.message : "Failed to scan project directory",
        };
      }
    },
    [client, activeMachineId, isOnline]
  );

  // M13: Lazy-load recruit templates once per machine on modal open & keep in RAM cache.
  const loadTemplatesOnDemand = useCallback(async () => {
    if (!activeMachineId || !isOnline) return;
    const cached = workroomCache.getCoworkerTemplates(activeMachineId);
    if (cached && cached.length > 0) {
      setTemplates(cached);
      return;
    }
    if (templatesLoadingRef.current) return;
    templatesLoadingRef.current = true;
    const cacheEpoch = captureCacheEpoch(activeMachineId);
    try {
      const resp = await client.listCoworkers(activeMachineId, { include_templates: true });
      if (unmountedRef.current || !isCacheEpochCurrent(activeMachineId, cacheEpoch)) {
        return;
      }
      if (!resp.error && resp.payload?.templates) {
        workroomCache.setCoworkerTemplates(activeMachineId, resp.payload.templates);
        setTemplates(resp.payload.templates);
      }
    } catch {
      // Keep starter fallback templates in RecruitCoworkerModal
    } finally {
      templatesLoadingRef.current = false;
    }
  }, [client, activeMachineId, isOnline]);

  const applyEpochAdvanceIfNewer = useCallback(
    (roomId: string, nextEpochMsgId: number, nextEpochCount = 0) => {
      const prevEpochMsgId = appliedEpochByRoomRef.current.get(roomId) ?? 0;
      const prevEpochCount = appliedEpochCountByRoomRef.current.get(roomId) ?? 0;
      if (nextEpochMsgId <= prevEpochMsgId && nextEpochCount <= prevEpochCount) return;
      appliedEpochByRoomRef.current.set(roomId, Math.max(prevEpochMsgId, nextEpochMsgId));
      appliedEpochCountByRoomRef.current.set(roomId, Math.max(prevEpochCount, nextEpochCount));
      if (selectedWorkroomIdRef.current === roomId) {
        setMessages((prev) =>
          nextEpochMsgId > 0 ? prev.filter((m) => m.id > nextEpochMsgId) : []
        );
        setHistoryExpanded(false);
        setHasMoreMessages(false);
      }
    },
    []
  );

  const loadWorkroomDetail = useCallback(
    async (roomId: string, opts?: LoadWorkroomDetailOptions) => {
      const targetFilter = opts?.filter ?? feedFilterRef.current;
      await fetchWorkroomDetail({
        client,
        activeMachineId,
        isOnline,
        roomId,
        filter: targetFilter,
        getFeedFilter: () => feedFilterRef.current,
        silent: opts?.silent,
        incremental: opts?.incremental,
        getMessages: () => messagesRef.current,
        getHasMoreMessages: () => hasMoreMessagesRef.current,
        getHistoryExpanded: () => historyExpandedRef.current,
        getReferencedMessagesById: () => referencedMessagesRef.current,
        getSelectedWorkroomDetail: () => selectedWorkroomDetailRef.current,
        getAppliedEpochMsgId: (id) => appliedEpochByRoomRef.current.get(id) ?? 0,
        setAppliedEpochMsgId: (id, epochId) => {
          appliedEpochByRoomRef.current.set(id, epochId);
        },
        getAppliedEpochCount: (id) => appliedEpochCountByRoomRef.current.get(id) ?? 0,
        setAppliedEpochCount: (id, epochCount) => {
          appliedEpochCountByRoomRef.current.set(id, epochCount);
        },
        setHistoryExpanded,
        setReferencedMessagesById,
        refs: {
          unmountedRef,
          loadRoomSeqRef,
          loadMoreSeqRef,
          selectedWorkroomIdRef,
          workroomsInitializedForMachineRef,
        },
        recordSeenMessages,
        setLoadingRoom,
        setLoadingMoreMessages,
        setRoomActionErr,
        setSelectedWorkroomDetail,
        setMessages,
        setHasMoreMessages,
        setWorkrooms,
        onHydrated: (slotKey) => {
          hydratedSlotKeyRef.current = slotKey;
        },
      });
    },
    [client, activeMachineId, isOnline, recordSeenMessages]
  );

  const syncRoomActiveScheduleCount = useCallback((roomId: string, nextList: WorkroomSchedule[]) => {
    const activeCount = nextList.filter((s) => s.enabled).length;
    setWorkrooms((prev) =>
      prev.map((r) => (r.id === roomId ? { ...r, active_schedule_count: activeCount } : r))
    );
    setSelectedWorkroomDetail((prev) =>
      prev && prev.id === roomId ? { ...prev, active_schedule_count: activeCount } : prev
    );
  }, []);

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
    [client, activeMachineId, isOnline, syncRoomActiveScheduleCount]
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
    [syncRoomActiveScheduleCount]
  );

  const applyScheduleRemoved = useCallback(
    (roomId: string, scheduleId: string) => {
      if (selectedWorkroomIdRef.current !== roomId) return;
      const next = workroomSchedulesRef.current.filter((s) => s.id !== scheduleId);
      workroomSchedulesRef.current = next;
      setWorkroomSchedules((cur) => cur.filter((s) => s.id !== scheduleId));
      syncRoomActiveScheduleCount(roomId, next);
    },
    [syncRoomActiveScheduleCount]
  );

  const selectedWorkroomEpochMsgId = selectedWorkroom?.feed_epoch_msg_id ?? 0;

  const handleLoadMoreMessages = useCallback(async () => {
    const targetFilter = feedFilterRef.current;
    await fetchOlderWorkroomMessages({
      client,
      activeMachineId,
      roomId: selectedWorkroomId,
      filter: targetFilter,
      getFeedFilter: () => feedFilterRef.current,
      loadingMoreMessages,
      messages: messagesRef.current,
      feedEpochMsgId: selectedWorkroomEpochMsgId,
      refs: {
        unmountedRef,
        loadMoreSeqRef,
        selectedWorkroomIdRef,
      },
      recordSeenMessages,
      setLoadingMoreMessages,
      setMessages,
      setHasMoreMessages,
      setHistoryExpanded,
      setReferencedMessagesById,
    });
  }, [
    client,
    activeMachineId,
    selectedWorkroomId,
    loadingMoreMessages,
    selectedWorkroomEpochMsgId,
    recordSeenMessages,
  ]);

  const handleCollapseHistory = useCallback(() => {
    if (selectedWorkroomEpochMsgId <= 0) return;
    setMessages((prev) => prev.filter((m) => m.id > selectedWorkroomEpochMsgId));
    setHistoryExpanded(false);
    setHasMoreMessages(false);
  }, [selectedWorkroomEpochMsgId]);

  // Initial load on machine change / reconnect
  useEffect(() => {
    const isSyncResync = syncGeneration !== prevSnapshotSyncGenRef.current;
    prevSnapshotSyncGenRef.current = syncGeneration;
    if (!isSyncResync && (initialWorkrooms !== undefined || initialCoworkers !== undefined)) {
      return;
    }
    void loadAll();
  }, [loadAll, syncGeneration, initialWorkrooms, initialCoworkers]);

  // Remember last selected workroom per machine in RAM-only cache (cleared on logout/revoke).
  useEffect(() => {
    if (activeMachineId && selectedWorkroomId) {
      workroomCache.setLastSelectedWorkroom(activeMachineId, selectedWorkroomId);
    }
  }, [activeMachineId, selectedWorkroomId]);

  // Persist current active room state back into RAM cache on normal unmount / machine switch
  // so returning is 0ms, while strictly skipping write-back if logout / 401 / machine revocation
  // advanced the cache clear epoch ([C2-1]).
  useEffect(() => {
    const mountEpoch = captureCacheEpoch(activeMachineId);
    return () => {
      const curRoomId = selectedWorkroomIdRef.current;
      const curSlotKey =
        activeMachineId && curRoomId
          ? buildWorkroomCacheKey(activeMachineId, curRoomId, feedFilterRef.current)
          : null;
      if (!curSlotKey || hydratedSlotKeyRef.current !== curSlotKey) {
        return;
      }
      saveWorkroomSnapshotToCache({
        machineId: activeMachineId,
        roomId: curRoomId,
        filter: feedFilterRef.current,
        workroom: selectedWorkroomDetailRef.current,
        messages: messagesRef.current,
        referencedMessagesById: referencedMessagesRef.current,
        hasMore: hasMoreMessagesRef.current,
        appliedEpochMsgId: curRoomId ? (appliedEpochByRoomRef.current.get(curRoomId) ?? 0) : 0,
        appliedEpochCount: curRoomId ? (appliedEpochCountByRoomRef.current.get(curRoomId) ?? 0) : 0,
        historyExpanded: historyExpandedRef.current,
        cacheEpoch: mountEpoch,
      });
    };
  }, [activeMachineId]);

  // Load selected workroom messages & member detail (and silently resync on reconnect/resume)
  useEffect(() => {
    const action = resolveWorkroomEffectLoad({
      selectedWorkroomId,
      syncGeneration,
      prevSyncGeneration: prevRoomSyncGenRef.current,
      initialMessagesProvided: initialMessages !== undefined,
      initialSelectedWorkroomId,
    });
    prevRoomSyncGenRef.current = syncGeneration;
    if (action === "clear") {
      hydratedSlotKeyRef.current = null;
      setSelectedWorkroomDetail(null);
      setMessages([]);
      setHasMoreMessages(false);
      return;
    }
    if (action === "skip") {
      return;
    }
    if (
      selectedWorkroomId &&
      prevRoomIdForFilterRef.current !== selectedWorkroomId &&
      initialFeedFilter === undefined
    ) {
      prevRoomIdForFilterRef.current = selectedWorkroomId;
      const rememberedFilter = activeMachineId
        ? workroomCache.getRoomFeedFilter(activeMachineId, selectedWorkroomId)
        : DEFAULT_WORKROOM_FEED_FILTER;
      if (rememberedFilter !== feedFilterRef.current) {
        feedFilterRef.current = rememberedFilter;
        setFeedFilterState(rememberedFilter);
      }
    }
    const hint = nextRoomLoadHintRef.current;
    if (hint && hint.roomId === selectedWorkroomId) {
      nextRoomLoadHintRef.current = null;
      void loadWorkroomDetail(selectedWorkroomId!, {
        filter: feedFilterRef.current,
        silent: hint.silent || action === "silent_reload",
        incremental: hint.incremental,
      });
      return;
    }
    if (
      action !== "silent_reload" &&
      activeMachineId &&
      selectedWorkroomId &&
      hydratedSlotKeyRef.current !==
        buildWorkroomCacheKey(activeMachineId, selectedWorkroomId, feedFilterRef.current)
    ) {
      hydratedSlotKeyRef.current = null;
    }
    void loadWorkroomDetail(selectedWorkroomId!, {
      filter: feedFilterRef.current,
      silent: action === "silent_reload",
      incremental: action === "silent_reload",
    });
  }, [
    activeMachineId,
    selectedWorkroomId,
    syncGeneration,
    loadWorkroomDetail,
    initialMessages,
    initialFeedFilter,
    initialSelectedWorkroomId,
  ]);

  // Clear schedules, knownScopes & groups strictly on machine switch to avoid cross-machine state leakage.
  useEffect(() => {
    if (prevMachineIdForSchedulesRef.current !== activeMachineId) {
      prevMachineIdForSchedulesRef.current = activeMachineId;
      hydratedSlotKeyRef.current = null;
      loadSchedulesSeqRef.current += 1;
      setWorkroomSchedules([]);
      setLoadingSchedules(false);
      setKnownScopes([]);
      setGroups([]);
      setGroupsSupported(true);
    }
  }, [activeMachineId]);

  // Load selected workroom schedules whenever room selection or sync generation changes.
  useEffect(() => {
    const isSyncResync = syncGeneration !== prevSchedulesSyncGenRef.current;
    prevSchedulesSyncGenRef.current = syncGeneration;
    if (!selectedWorkroomId) {
      loadSchedulesSeqRef.current += 1;
      setWorkroomSchedules([]);
      setLoadingSchedules(false);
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
    initialSchedules,
    initialSelectedWorkroomId,
  ]);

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
        onWorkroomDeleted: (roomId) => handleWorkroomDeletedRef.current(roomId),
      });
    });
  }, [client, activeMachineId, applyEpochAdvanceIfNewer]);

  const handleWorkroomUpdated = useCallback(
    (updated: WorkroomSummary) => {
      workroomsInitializedForMachineRef.current = activeMachineId;
      workroomCache.applyWorkroomUpdatedEvent(activeMachineId, updated);
      setWorkrooms((prev) => mergeWorkroomInList(prev, updated));
      if (selectedWorkroomIdRef.current === updated.id) {
        setSelectedWorkroomDetail((prev) =>
          prev && prev.id === updated.id ? mergeWorkroomSummary(prev, updated) : updated
        );
        const nextEpochMsgId = updated.feed_epoch_msg_id ?? 0;
        const nextEpochCount = updated.feed_epoch_count ?? 0;
        if (nextEpochMsgId > 0 || nextEpochCount > 0) {
          applyEpochAdvanceIfNewer(updated.id, nextEpochMsgId, nextEpochCount);
        }
      }
    },
    [activeMachineId, applyEpochAdvanceIfNewer]
  );

  const handleMessagePosted = useCallback(
    (resp: PostWorkroomMessageResponse) => {
      if (resp.message) {
        markRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.message.room_id,
          resp.message.id
        );
        workroomCache.applyWorkroomMessageEvent(
          activeMachineId,
          resp.message.room_id,
          resp.message
        );
        if (
          selectedWorkroomIdRef.current === resp.message.room_id &&
          matchesWorkroomFeedFilter(resp.message, feedFilterRef.current)
        ) {
          setMessages((prev) => appendUniqueWorkroomMessage(prev, resp.message));
        }
      }
      if (resp.workroom) {
        const incoming = resp.workroom;
        const postedMsgId = resp.message?.id;
        workroomsInitializedForMachineRef.current = activeMachineId;
        const cachedRoom = workroomCache.getWorkroom(
          activeMachineId,
          incoming.id,
          feedFilterRef.current
        )?.workroom;
        workroomCache.applyWorkroomUpdatedEvent(
          activeMachineId,
          mergePostMessageWorkroomSnapshot(cachedRoom, incoming, postedMsgId)
        );
        setWorkrooms((prev) => {
          const existing = prev.find((r) => r.id === incoming.id);
          return mergeWorkroomInList(
            prev,
            mergePostMessageWorkroomSnapshot(existing, incoming, postedMsgId)
          );
        });
        if (selectedWorkroomIdRef.current === incoming.id) {
          setSelectedWorkroomDetail((prev) =>
            mergePostMessageWorkroomSnapshot(prev, incoming, postedMsgId)
          );
        }
      }
    },
    [activeMachineId]
  );

  const handleMessageUpdated = useCallback(
    (resp: EditWorkroomMessageResponse) => {
      if (resp.message) {
        workroomCache.applyWorkroomMessageUpdatedEvent(
          activeMachineId,
          resp.message.room_id,
          resp.message
        );
        if (selectedWorkroomIdRef.current === resp.message.room_id) {
          setMessages((prev) =>
            matchesWorkroomFeedFilter(resp.message, feedFilterRef.current)
              ? replaceWorkroomMessage(prev, resp.message)
              : removeWorkroomMessage(prev, resp.message.id)
          );
        }
      }
      if (resp.workroom) {
        handleWorkroomUpdated(resp.workroom);
      }
    },
    [activeMachineId, handleWorkroomUpdated]
  );

  const handleMessageDeleted = useCallback(
    (resp: WithdrawWorkroomMessageResponse) => {
      if (resp.room_id && resp.message_id) {
        unmarkRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.room_id,
          resp.message_id
        );
        workroomCache.applyWorkroomMessageDeletedEvent(
          activeMachineId,
          resp.room_id,
          resp.message_id
        );
        if (selectedWorkroomIdRef.current === resp.room_id) {
          setMessages((prev) => removeWorkroomMessage(prev, resp.message_id));
        }
      }
      if (resp.workroom) {
        handleWorkroomUpdated(resp.workroom);
      }
    },
    [activeMachineId, handleWorkroomUpdated]
  );

  const handleWorkroomCreated = useCallback(
    (resp: CreateWorkroomResponse) => {
      if (!resp.workroom) return;
      workroomsInitializedForMachineRef.current = activeMachineId;
      setWorkrooms((prev) => mergeWorkroomInList(prev, resp.workroom));
      setSelectedWorkroomDetail(resp.workroom);
      setSelectedWorkroomId(resp.workroom.id);
      setWorkroomSchedules([]);
      if (resp.initial_message) {
        markRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.workroom.id,
          resp.initial_message.id
        );
      }
      const initMsgs = resp.initial_message
        ? matchesWorkroomFeedFilter(resp.initial_message, DEFAULT_WORKROOM_FEED_FILTER)
          ? [resp.initial_message]
          : []
        : [];
      workroomCache.setRoomFeedFilter(
        activeMachineId,
        resp.workroom.id,
        DEFAULT_WORKROOM_FEED_FILTER
      );
      feedFilterRef.current = DEFAULT_WORKROOM_FEED_FILTER;
      setFeedFilterState(DEFAULT_WORKROOM_FEED_FILTER);
      setMessages(initMsgs);
      setHasMoreMessages(false);
      workroomCache.setLastSelectedWorkroom(activeMachineId, resp.workroom.id);
      saveWorkroomSnapshotToCache({
        machineId: activeMachineId,
        roomId: resp.workroom.id,
        filter: DEFAULT_WORKROOM_FEED_FILTER,
        workroom: resp.workroom,
        messages: initMsgs,
        referencedMessagesById: {},
        hasMore: false,
        appliedEpochMsgId: resp.workroom.feed_epoch_msg_id ?? 0,
        appliedEpochCount: resp.workroom.feed_epoch_count ?? 0,
        historyExpanded: false,
      });
      hydratedSlotKeyRef.current = activeMachineId
        ? buildWorkroomCacheKey(activeMachineId, resp.workroom.id, DEFAULT_WORKROOM_FEED_FILTER)
        : null;
    },
    [activeMachineId]
  );

  const setFeedFilter = useCallback(
    (nextFilter: WorkroomFeedFilter) => {
      const roomId = selectedWorkroomIdRef.current;
      const prevFilter = feedFilterRef.current;
      if (nextFilter === prevFilter) return;

      if (activeMachineId && roomId) {
        const prevSlotKey = buildWorkroomCacheKey(activeMachineId, roomId, prevFilter);
        if (hydratedSlotKeyRef.current === prevSlotKey) {
          saveWorkroomSnapshotToCache({
            machineId: activeMachineId,
            roomId,
            filter: prevFilter,
            workroom: selectedWorkroomDetailRef.current,
            messages: messagesRef.current,
            referencedMessagesById: referencedMessagesRef.current,
            hasMore: hasMoreMessagesRef.current,
            appliedEpochMsgId: appliedEpochByRoomRef.current.get(roomId) ?? 0,
            appliedEpochCount: appliedEpochCountByRoomRef.current.get(roomId) ?? 0,
            historyExpanded: historyExpandedRef.current,
          });
        }
        workroomCache.setRoomFeedFilter(activeMachineId, roomId, nextFilter);
      }

      feedFilterRef.current = nextFilter;
      setFeedFilterState(nextFilter);
      loadRoomSeqRef.current += 1;
      loadMoreSeqRef.current += 1;
      setLoadingMoreMessages(false);

      if (!roomId) {
        hydratedSlotKeyRef.current = null;
        return;
      }

      const cached = activeMachineId
        ? workroomCache.getWorkroom(activeMachineId, roomId, nextFilter)
        : undefined;
      if (cached) {
        hydratedSlotKeyRef.current = activeMachineId
          ? buildWorkroomCacheKey(activeMachineId, roomId, nextFilter)
          : null;
        appliedEpochByRoomRef.current.set(roomId, cached.appliedEpochMsgId);
        appliedEpochCountByRoomRef.current.set(roomId, cached.appliedEpochCount);
        recordSeenMessages(roomId, cached.messages);
        messagesRef.current = cached.messages;
        referencedMessagesRef.current = cached.referencedMessagesById;
        historyExpandedRef.current = cached.historyExpanded;
        hasMoreMessagesRef.current = cached.hasMore;
        setMessages(cached.messages);
        setReferencedMessagesById(cached.referencedMessagesById);
        setHistoryExpanded(cached.historyExpanded);
        setHasMoreMessages(cached.hasMore);
        setLoadingRoom(false);
        void loadWorkroomDetail(roomId, {
          filter: nextFilter,
          silent: true,
          incremental: true,
        });
      } else {
        hydratedSlotKeyRef.current = null;
        messagesRef.current = [];
        referencedMessagesRef.current = {};
        historyExpandedRef.current = false;
        hasMoreMessagesRef.current = false;
        setMessages([]);
        setReferencedMessagesById({});
        setHistoryExpanded(false);
        setHasMoreMessages(false);
        void loadWorkroomDetail(roomId, {
          filter: nextFilter,
          silent: false,
          incremental: false,
        });
      }
    },
    [activeMachineId, loadWorkroomDetail, recordSeenMessages]
  );

  const selectWorkroom = useCallback(
    (roomId: string) => {
      const prevRoomId = selectedWorkroomIdRef.current;
      if (roomId !== prevRoomId) {
        // Snapshot leaving room into RAM LRU cache before switching (only if hydrated).
        const prevSlotKey =
          activeMachineId && prevRoomId
            ? buildWorkroomCacheKey(activeMachineId, prevRoomId, feedFilterRef.current)
            : null;
        if (prevSlotKey && hydratedSlotKeyRef.current === prevSlotKey) {
          saveWorkroomSnapshotToCache({
            machineId: activeMachineId,
            roomId: prevRoomId,
            filter: feedFilterRef.current,
            workroom: selectedWorkroomDetailRef.current,
            messages: messagesRef.current,
            referencedMessagesById: referencedMessagesRef.current,
            hasMore: hasMoreMessagesRef.current,
            appliedEpochMsgId: prevRoomId ? (appliedEpochByRoomRef.current.get(prevRoomId) ?? 0) : 0,
            appliedEpochCount: prevRoomId ? (appliedEpochCountByRoomRef.current.get(prevRoomId) ?? 0) : 0,
            historyExpanded: historyExpandedRef.current,
          });
        }
        loadRoomSeqRef.current += 1;
        loadMoreSeqRef.current += 1;
        loadSchedulesSeqRef.current += 1;
        setLoadingMoreMessages(false);
        setWorkroomSchedules([]);
        setRoomActionErr("");

        const nextFilter = activeMachineId
          ? workroomCache.getRoomFeedFilter(activeMachineId, roomId)
          : DEFAULT_WORKROOM_FEED_FILTER;
        prevRoomIdForFilterRef.current = roomId;
        feedFilterRef.current = nextFilter;
        setFeedFilterState(nextFilter);

        const cached = activeMachineId
          ? workroomCache.getWorkroom(activeMachineId, roomId, nextFilter)
          : undefined;
        if (cached) {
          // Cache hit: render in 0ms without clearing messages or flashing loadingRoom,
          // then silently catch up via `after_msg_id` delta sync.
          hydratedSlotKeyRef.current = activeMachineId
            ? buildWorkroomCacheKey(activeMachineId, roomId, nextFilter)
            : null;
          appliedEpochByRoomRef.current.set(roomId, cached.appliedEpochMsgId);
          appliedEpochCountByRoomRef.current.set(roomId, cached.appliedEpochCount);
          recordSeenMessages(roomId, cached.messages);
          selectedWorkroomDetailRef.current = cached.workroom;
          messagesRef.current = cached.messages;
          referencedMessagesRef.current = cached.referencedMessagesById;
          historyExpandedRef.current = cached.historyExpanded;
          hasMoreMessagesRef.current = cached.hasMore;
          setSelectedWorkroomDetail(cached.workroom);
          setMessages(cached.messages);
          setReferencedMessagesById(cached.referencedMessagesById);
          setHistoryExpanded(cached.historyExpanded);
          setHasMoreMessages(cached.hasMore);
          setLoadingRoom(false);
          nextRoomLoadHintRef.current = { roomId, silent: true, incremental: true };
        } else {
          hydratedSlotKeyRef.current = null;
          selectedWorkroomDetailRef.current = null;
          messagesRef.current = [];
          referencedMessagesRef.current = {};
          historyExpandedRef.current = false;
          hasMoreMessagesRef.current = false;
          setSelectedWorkroomDetail(null);
          setMessages([]);
          setReferencedMessagesById({});
          setHistoryExpanded(false);
          setHasMoreMessages(false);
          nextRoomLoadHintRef.current = null;
        }
      }
      if (activeMachineId) {
        workroomCache.setLastSelectedWorkroom(activeMachineId, roomId);
      }
      setSelectedWorkroomId(roomId);
    },
    [activeMachineId, recordSeenMessages]
  );

  const handleWorkroomDeleted = useCallback(
    (roomId: string) => {
      if (!roomId) return;
      workroomsInitializedForMachineRef.current = activeMachineId;
      seenMessageIdsByRoomRef.current.delete(roomId);
      appliedEpochByRoomRef.current.delete(roomId);
      appliedEpochCountByRoomRef.current.delete(roomId);
      if (activeMachineId) {
        workroomCache.deleteWorkroom(activeMachineId, roomId);
        useUiModalStore.getState().clearPendingWorkroomTargetIfRoom(activeMachineId, roomId);
      }
      const remaining = workroomsRef.current.filter((r) => r.id !== roomId);
      workroomsRef.current = remaining;
      setWorkrooms((prev) => prev.filter((r) => r.id !== roomId));

      const wasSelected = selectedWorkroomIdRef.current === roomId;
      if (wasSelected) {
        hydratedSlotKeyRef.current = null;
        loadRoomSeqRef.current += 1;
        loadMoreSeqRef.current += 1;
        loadSchedulesSeqRef.current += 1;
        setLoadingRoom(false);
        setLoadingMoreMessages(false);
        setRoomActionErr("");
        const nextRoomId = pickDefaultWorkroomId(null, remaining);
        if (nextRoomId) {
          selectWorkroom(nextRoomId);
        } else {
          selectedWorkroomIdRef.current = null;
          selectedWorkroomDetailRef.current = null;
          messagesRef.current = [];
          referencedMessagesRef.current = {};
          historyExpandedRef.current = false;
          hasMoreMessagesRef.current = false;
          setSelectedWorkroomId(null);
          setSelectedWorkroomDetail(null);
          setMessages([]);
          setReferencedMessagesById({});
          setHistoryExpanded(false);
          setHasMoreMessages(false);
          setWorkroomSchedules([]);
          if (activeMachineId) {
            workroomCache.setLastSelectedWorkroom(activeMachineId, null);
          }
        }
      }
      onWorkroomDeletedRef.current?.(roomId, wasSelected);
    },
    [activeMachineId, selectWorkroom]
  );
  const handleWorkroomDeletedRef = useRef(handleWorkroomDeleted);
  handleWorkroomDeletedRef.current = handleWorkroomDeleted;

  useEffect(() => {
    if (!activeMachineId) return;
    const applyPendingTarget = (
      target: ReturnType<typeof useUiModalStore.getState>["pendingWorkroomTarget"]
    ) => {
      if (!target || target.machineId !== activeMachineId) return;
      selectWorkroom(target.roomId);
      onExternalWorkroomSelectedRef.current?.();
      useUiModalStore.getState().consumePendingWorkroomTarget(target.seq);
    };
    applyPendingTarget(useUiModalStore.getState().pendingWorkroomTarget);
    return useUiModalStore.subscribe((state) => {
      applyPendingTarget(state.pendingWorkroomTarget);
    });
  }, [activeMachineId, selectWorkroom]);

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
    handleWorkroomDeleted,
    handleMessagePosted,
    handleMessageUpdated,
    handleMessageDeleted,
    handleWorkroomCreated,
    selectWorkroom,
  };
}
