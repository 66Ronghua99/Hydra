import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  HydraClient,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { DEFAULT_WORKROOM_FEED_FILTER } from "../lib/workroomFeedFilter.js";
import { markRoomMessageSeen } from "../lib/workroomState.js";
import { captureCacheEpoch, type CacheClearEpochSnapshot } from "../cache/cacheLifecycle.js";
import {
  buildWorkroomCacheKey,
  workroomCache,
  type WorkroomCacheEntry,
} from "../cache/workroomCache.js";
import { resolveWorkroomEffectLoad, saveWorkroomSnapshotToCache } from "./coworkersDataHelpers.js";
import {
  fetchOlderWorkroomMessages,
  fetchWorkroomDetail,
  type LoadWorkroomDetailOptions,
} from "./coworkersDataFetchers.js";
import { useUiModalStore } from "../stores/uiModalStore.js";

interface UseActiveWorkroomSlotOptions {
  client: HydraClient;
  activeMachineId: string;
  isOnline: boolean;
  syncGeneration: number;
  seedWorkrooms?: ReadonlyArray<WorkroomSummary>;
  resolvedInitialRoomId: string | null;
  resolvedInitialFilter: WorkroomFeedFilter;
  initialCachedRoom?: WorkroomCacheEntry;
  initialSelectedWorkroomId?: string | null;
  initialMessages?: WorkroomMessage[];
  initialFeedFilter?: WorkroomFeedFilter;
  selectedWorkroomId: string | null;
  selectedWorkroomIdRef: { current: string | null };
  selectedWorkroomDetail: WorkroomSummary | null;
  selectedWorkroomEpochMsgId: number;
  setSelectedWorkroomDetail: Dispatch<SetStateAction<WorkroomSummary | null>>;
  setSelectedWorkroomId: Dispatch<SetStateAction<string | null>>;
  setWorkrooms: Dispatch<SetStateAction<WorkroomSummary[]>>;
  setRoomActionErr: Dispatch<SetStateAction<string>>;
  unmountedRef: { current: boolean };
  workroomsInitializedForMachineRef: { current: string | null };
  onExternalWorkroomSelectedRef: { current: (() => void) | undefined };
  resetSchedules: () => void;
}

export function useActiveWorkroomSlot({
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
  selectedWorkroomEpochMsgId,
  setSelectedWorkroomDetail,
  setSelectedWorkroomId,
  setWorkrooms,
  setRoomActionErr,
  unmountedRef,
  workroomsInitializedForMachineRef,
  onExternalWorkroomSelectedRef,
  resetSchedules,
}: UseActiveWorkroomSlotOptions) {
  const [feedFilter, setFeedFilterState] = useState<WorkroomFeedFilter>(resolvedInitialFilter);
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
  const nextRoomLoadHintRef = useRef<{
    roomId: string;
    silent: boolean;
    incremental: boolean;
  } | null>(
    initialCachedRoom
      ? { roomId: initialCachedRoom.roomId, silent: true, incremental: true }
      : null
  );
  const prevRoomSyncGenRef = useRef(syncGeneration);
  const prevMachineIdRef = useRef(activeMachineId);
  const prevRoomIdForFilterRef = useRef<string | null>(resolvedInitialRoomId);
  const hydratedSlotKeyRef = useRef<string | null>(
    activeMachineId &&
      resolvedInitialRoomId &&
      (initialMessages !== undefined || initialCachedRoom !== undefined)
      ? buildWorkroomCacheKey(activeMachineId, resolvedInitialRoomId, resolvedInitialFilter)
      : null
  );
  const loadRoomSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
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

  const recordSeenMessages = useCallback(
    (roomId: string, list: ReadonlyArray<Pick<WorkroomMessage, "id">>) => {
      for (const msg of list) {
        markRoomMessageSeen(seenMessageIdsByRoomRef.current, roomId, msg.id);
      }
    },
    []
  );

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
    [selectedWorkroomIdRef]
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
    [
      client,
      activeMachineId,
      isOnline,
      unmountedRef,
      selectedWorkroomIdRef,
      workroomsInitializedForMachineRef,
      recordSeenMessages,
      setRoomActionErr,
      setSelectedWorkroomDetail,
      setWorkrooms,
    ]
  );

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
    unmountedRef,
    selectedWorkroomIdRef,
    recordSeenMessages,
  ]);

  const handleCollapseHistory = useCallback(() => {
    if (selectedWorkroomEpochMsgId <= 0) return;
    setMessages((prev) => prev.filter((m) => m.id > selectedWorkroomEpochMsgId));
    setHistoryExpanded(false);
    setHasMoreMessages(false);
  }, [selectedWorkroomEpochMsgId]);

  const persistHydratedSlotSnapshot = useCallback(
    (
      roomId: string | null,
      filter: WorkroomFeedFilter,
      cacheEpoch?: CacheClearEpochSnapshot
    ): boolean => {
      if (!activeMachineId || !roomId) {
        return false;
      }
      const slotKey = buildWorkroomCacheKey(activeMachineId, roomId, filter);
      if (hydratedSlotKeyRef.current !== slotKey) {
        return false;
      }
      return saveWorkroomSnapshotToCache({
        machineId: activeMachineId,
        roomId,
        filter,
        workroom: selectedWorkroomDetailRef.current,
        messages: messagesRef.current,
        referencedMessagesById: referencedMessagesRef.current,
        hasMore: hasMoreMessagesRef.current,
        appliedEpochMsgId: appliedEpochByRoomRef.current.get(roomId) ?? 0,
        appliedEpochCount: appliedEpochCountByRoomRef.current.get(roomId) ?? 0,
        historyExpanded: historyExpandedRef.current,
        cacheEpoch,
      });
    },
    [activeMachineId]
  );

  const hydrateSlotFromCache = useCallback(
    (
      roomId: string,
      filter: WorkroomFeedFilter,
      cached: WorkroomCacheEntry,
      opts?: { includeWorkroomDetail?: boolean }
    ) => {
      hydratedSlotKeyRef.current = activeMachineId
        ? buildWorkroomCacheKey(activeMachineId, roomId, filter)
        : null;
      appliedEpochByRoomRef.current.set(roomId, cached.appliedEpochMsgId);
      appliedEpochCountByRoomRef.current.set(roomId, cached.appliedEpochCount);
      recordSeenMessages(roomId, cached.messages);
      if (opts?.includeWorkroomDetail) {
        selectedWorkroomDetailRef.current = cached.workroom;
        setSelectedWorkroomDetail(cached.workroom);
      }
      messagesRef.current = cached.messages;
      referencedMessagesRef.current = cached.referencedMessagesById;
      historyExpandedRef.current = cached.historyExpanded;
      hasMoreMessagesRef.current = cached.hasMore;
      setMessages(cached.messages);
      setReferencedMessagesById(cached.referencedMessagesById);
      setHistoryExpanded(cached.historyExpanded);
      setHasMoreMessages(cached.hasMore);
      setLoadingRoom(false);
    },
    [activeMachineId, recordSeenMessages, setSelectedWorkroomDetail]
  );

  const resetActiveRoomSlot = useCallback(
    (opts?: { includeWorkroomDetail?: boolean }) => {
      hydratedSlotKeyRef.current = null;
      if (opts?.includeWorkroomDetail) {
        selectedWorkroomDetailRef.current = null;
        setSelectedWorkroomDetail(null);
      }
      messagesRef.current = [];
      referencedMessagesRef.current = {};
      historyExpandedRef.current = false;
      hasMoreMessagesRef.current = false;
      setMessages([]);
      setReferencedMessagesById({});
      setHistoryExpanded(false);
      setHasMoreMessages(false);
    },
    [setSelectedWorkroomDetail]
  );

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
      persistHydratedSlotSnapshot(
        selectedWorkroomIdRef.current,
        feedFilterRef.current,
        mountEpoch
      );
    };
  }, [activeMachineId, selectedWorkroomIdRef, persistHydratedSlotSnapshot]);

  // Clear hydratedSlotKeyRef strictly on machine switch after the previous machine's
  // persist cleanup runs and before the new machine's load/target effects run.
  useEffect(() => {
    if (prevMachineIdRef.current !== activeMachineId) {
      prevMachineIdRef.current = activeMachineId;
      hydratedSlotKeyRef.current = null;
    }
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
      resetActiveRoomSlot({ includeWorkroomDetail: true });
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
    resetActiveRoomSlot,
    initialMessages,
    initialFeedFilter,
    initialSelectedWorkroomId,
  ]);

  const setFeedFilter = useCallback(
    (nextFilter: WorkroomFeedFilter) => {
      const roomId = selectedWorkroomIdRef.current;
      const prevFilter = feedFilterRef.current;
      if (nextFilter === prevFilter) return;

      if (activeMachineId && roomId) {
        persistHydratedSlotSnapshot(roomId, prevFilter);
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
        hydrateSlotFromCache(roomId, nextFilter, cached);
        void loadWorkroomDetail(roomId, {
          filter: nextFilter,
          silent: true,
          incremental: true,
        });
      } else {
        resetActiveRoomSlot();
        void loadWorkroomDetail(roomId, {
          filter: nextFilter,
          silent: false,
          incremental: false,
        });
      }
    },
    [
      activeMachineId,
      selectedWorkroomIdRef,
      persistHydratedSlotSnapshot,
      hydrateSlotFromCache,
      resetActiveRoomSlot,
      loadWorkroomDetail,
    ]
  );

  const selectWorkroom = useCallback(
    (roomId: string) => {
      const prevRoomId = selectedWorkroomIdRef.current;
      if (roomId !== prevRoomId) {
        // Snapshot leaving room into RAM LRU cache before switching (only if hydrated).
        persistHydratedSlotSnapshot(prevRoomId, feedFilterRef.current);
        loadRoomSeqRef.current += 1;
        loadMoreSeqRef.current += 1;
        setLoadingMoreMessages(false);
        resetSchedules();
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
          hydrateSlotFromCache(roomId, nextFilter, cached, { includeWorkroomDetail: true });
          nextRoomLoadHintRef.current = { roomId, silent: true, incremental: true };
        } else {
          resetActiveRoomSlot({ includeWorkroomDetail: true });
          nextRoomLoadHintRef.current = null;
        }
      }
      if (activeMachineId) {
        workroomCache.setLastSelectedWorkroom(activeMachineId, roomId);
      }
      setSelectedWorkroomId(roomId);
    },
    [
      activeMachineId,
      selectedWorkroomIdRef,
      persistHydratedSlotSnapshot,
      resetSchedules,
      setRoomActionErr,
      hydrateSlotFromCache,
      resetActiveRoomSlot,
      setSelectedWorkroomId,
    ]
  );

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
  }, [activeMachineId, onExternalWorkroomSelectedRef, selectWorkroom]);

  return {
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
  };
}
