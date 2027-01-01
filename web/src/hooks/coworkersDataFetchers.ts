import {
  ActionListCoworkerGroups,
  ActionListWorkroomSchedules,
  type CoworkerDraftJob,
  type CoworkerGroup,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type CoworkerTemplate,
  type HydraClient,
  type ListCoworkerGroupsResponse,
  type ListWorkroomSchedulesResponse,
  type WorkroomFeedFilter,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
} from "@hydra/protocol";
import { isGroupsUnsupportedError } from "../components/coworkers/workGroupHelpers.js";
import { coworkerCompositeKey } from "../components/coworkers/coworkerUtils.js";
import { filterWorkroomMessages } from "../lib/workroomFeedFilter.js";
import { normalizeDirPath } from "../utils/pathUtils.js";
import {
  mergeReferencedMessages,
  mergeWorkroomInList,
  mergeWorkroomSummary,
} from "../lib/workroomState.js";
import { captureCacheEpoch, isCacheEpochCurrent } from "../cache/cacheLifecycle.js";
import { buildWorkroomCacheKey, workroomCache } from "../cache/workroomCache.js";
import {
  computeMergedHasMore,
  mergeOlderWorkroomMessages,
  mergeWorkroomMessages,
  pickDefaultWorkroomId,
  saveWorkroomSnapshotToCache,
} from "./coworkersDataHelpers.js";

export interface LoadWorkroomDetailOptions {
  silent?: boolean;
  incremental?: boolean;
  filter?: WorkroomFeedFilter;
}

export interface CoworkersLoadRefs {
  unmountedRef: { current: boolean };
  loadAllSeqRef: { current: number };
  loadRoomSeqRef: { current: number };
  loadMoreSeqRef: { current: number };
  selectedWorkroomIdRef: { current: string | null };
  workroomsInitializedForMachineRef: { current: string | null };
}

export function mergeCoworkerSummaries(
  existing: ReadonlyArray<CoworkerSummary>,
  incoming: ReadonlyArray<CoworkerSummary>
): CoworkerSummary[] {
  const byKey = new Map<string, CoworkerSummary>();
  for (const c of existing) {
    byKey.set(coworkerCompositeKey(c), c);
  }
  for (const c of incoming) {
    byKey.set(coworkerCompositeKey(c), c);
  }
  return Array.from(byKey.values());
}

export function mergeKnownScopeSummaries(
  existing: ReadonlyArray<CoworkerScopeSummary>,
  incoming: ReadonlyArray<CoworkerScopeSummary>
): CoworkerScopeSummary[] {
  const byRoot = new Map<string, CoworkerScopeSummary>();
  for (const s of existing) {
    const norm = normalizeDirPath(s.scope_root);
    if (norm) byRoot.set(norm, { ...s, scope_root: norm });
  }
  for (const s of incoming) {
    const norm = normalizeDirPath(s.scope_root);
    if (norm) byRoot.set(norm, { ...s, scope_root: norm });
  }
  return Array.from(byRoot.values()).sort((a, b) => {
    if (b.coworker_count !== a.coworker_count) {
      return b.coworker_count - a.coworker_count;
    }
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.scope_root.localeCompare(b.scope_root);
  });
}

export async function fetchCoworkersSnapshot(opts: {
  client: Pick<HydraClient, "listWorkrooms" | "listCoworkers"> &
    Partial<Pick<HydraClient, "rpc">>;
  activeMachineId: string;
  isOnline: boolean;
  includeTemplates?: boolean;
  prewarmedWorkrooms?: ReadonlyArray<WorkroomSummary>;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  refs: Pick<
    CoworkersLoadRefs,
    "unmountedRef" | "loadAllSeqRef" | "workroomsInitializedForMachineRef"
  >;
  setLoading: (loading: boolean) => void;
  setError: (err: string) => void;
  setWorkrooms: (rooms: WorkroomSummary[]) => void;
  setSelectedWorkroomId: (updater: (prev: string | null) => string | null) => void;
  setCoworkers: (coworkers: CoworkerSummary[]) => void;
  setKnownScopes?: (scopes: CoworkerScopeSummary[]) => void;
  setTemplates: (templates: CoworkerTemplate[]) => void;
  setDraftJobs?: (jobs: CoworkerDraftJob[]) => void;
  setGroups?: (groups: CoworkerGroup[]) => void;
  setGroupsSupported?: (supported: boolean) => void;
}): Promise<void> {
  const {
    client,
    activeMachineId,
    isOnline,
    includeTemplates = false,
    prewarmedWorkrooms,
    fetchWorkroomsShared,
    refs,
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
  } = opts;
  const seq = ++refs.loadAllSeqRef.current;
  if (!activeMachineId || !isOnline) {
    setLoading(false);
    return;
  }
  setLoading(true);
  setError("");
  const cacheEpoch = captureCacheEpoch(activeMachineId);
  try {
    const workroomsPromise =
      prewarmedWorkrooms !== undefined
        ? Promise.resolve({
            payload: { workrooms: [...prewarmedWorkrooms] },
            error: undefined,
          })
        : fetchWorkroomsShared
          ? fetchWorkroomsShared(activeMachineId).then((rooms) =>
              rooms !== null
                ? { payload: { workrooms: rooms }, error: undefined }
                : { payload: undefined, error: { message: "Failed to load workrooms" } }
            )
          : client.listWorkrooms(activeMachineId, { include_archived: true });
    const groupsPromise =
      setGroups && typeof client.rpc === "function"
        ? client
            .rpc<ListCoworkerGroupsResponse>(activeMachineId, ActionListCoworkerGroups, {})
            .catch(() => null)
        : Promise.resolve(null);
    const [roomsResp, rosterResp, groupsResp] = await Promise.all([
      workroomsPromise,
      client.listCoworkers(activeMachineId, { include_templates: includeTemplates }),
      groupsPromise,
    ]);
    if (
      refs.unmountedRef.current ||
      refs.loadAllSeqRef.current !== seq ||
      !isCacheEpochCurrent(activeMachineId, cacheEpoch)
    ) {
      return;
    }
    if (roomsResp.error) {
      setError(roomsResp.error.message);
    } else if (roomsResp.payload) {
      const nextRooms = roomsResp.payload.workrooms ?? [];
      refs.workroomsInitializedForMachineRef.current = activeMachineId;
      setWorkrooms(nextRooms);
      setSelectedWorkroomId((prev) => {
        const preferred = prev ?? workroomCache.getLastSelectedWorkroom(activeMachineId);
        return pickDefaultWorkroomId(preferred, nextRooms);
      });
    }
    if (!rosterResp.error && rosterResp.payload) {
      setCoworkers(rosterResp.payload.coworkers ?? []);
      setKnownScopes?.(rosterResp.payload.known_scopes ?? []);
      if (rosterResp.payload.templates && rosterResp.payload.templates.length > 0) {
        workroomCache.setCoworkerTemplates(activeMachineId, rosterResp.payload.templates);
        setTemplates(rosterResp.payload.templates);
      }
      setDraftJobs?.(rosterResp.payload.draft_jobs ?? []);
    }
    if (groupsResp && setGroups) {
      if (groupsResp.error) {
        if (isGroupsUnsupportedError(groupsResp.error.code, groupsResp.error.message)) {
          setGroupsSupported?.(false);
          setGroups([]);
        }
      } else if (groupsResp.payload) {
        setGroupsSupported?.(true);
        setGroups(groupsResp.payload.groups ?? []);
      }
    }
  } catch (e: unknown) {
    if (refs.unmountedRef.current || refs.loadAllSeqRef.current !== seq) return;
    setError(e instanceof Error ? e.message : "Failed to load coworkers");
  } finally {
    if (!refs.unmountedRef.current && refs.loadAllSeqRef.current === seq) {
      setLoading(false);
    }
  }
}

interface InitialWorkroomPage {
  workroom: WorkroomSummary;
  messages: WorkroomMessage[];
  hasMore: boolean;
  referencedMessages?: WorkroomMessage[];
}

interface ReconciledWorkroomDetail {
  loadedRoom: WorkroomSummary;
  loadedReferenced?: WorkroomMessage[];
  finalMessages: WorkroomMessage[];
  finalHasMore: boolean;
  finalHistoryExpanded: boolean;
  epochAdvanced: boolean;
  mergedEpochMsgId: number;
  mergedEpochCount: number;
}

function hasFeedEpochAdvanced(
  prevEpochMsgId: number,
  prevEpochCount: number,
  nextEpochMsgId: number,
  nextEpochCount: number
): boolean {
  // Dual-criterion epoch advancement check (#810 / [C2-4]).
  return nextEpochMsgId > prevEpochMsgId || nextEpochCount > prevEpochCount;
}

async function reconcileIncrementalWorkroomDelta(opts: {
  client: Pick<HydraClient, "getWorkroom">;
  activeMachineId: string;
  roomId: string;
  filter: WorkroomFeedFilter;
  silent: boolean;
  isStale: () => boolean;
  initial: InitialWorkroomPage;
  prevEpochMsgId: number;
  prevEpochCount: number;
  getMessages?: () => ReadonlyArray<WorkroomMessage>;
  getHasMoreMessages?: () => boolean;
  getHistoryExpanded?: () => boolean;
  setRoomActionErr: (err: string) => void;
}): Promise<ReconciledWorkroomDetail | null> {
  const {
    client,
    activeMachineId,
    roomId,
    filter,
    silent,
    isStale,
    initial,
    prevEpochMsgId,
    prevEpochCount,
    getMessages,
    getHasMoreMessages,
    getHistoryExpanded,
    setRoomActionErr,
  } = opts;

  const filterParam = filter !== "all" ? { filter } : {};
  let loadedRoom = initial.workroom;
  let loadedMsgs = filterWorkroomMessages(initial.messages, filter);
  let loadedHasMore = initial.hasMore;
  let loadedReferenced = initial.referencedMessages;

  let nextEpochMsgId = loadedRoom.feed_epoch_msg_id ?? 0;
  let nextEpochCount = loadedRoom.feed_epoch_count ?? 0;
  let epochAdvanced = hasFeedEpochAdvanced(
    prevEpochMsgId,
    prevEpochCount,
    nextEpochMsgId,
    nextEpochCount
  );

  let finalMessages: WorkroomMessage[];
  let finalHasMore: boolean;
  let finalHistoryExpanded = getHistoryExpanded?.() ?? false;

  if (epochAdvanced && !loadedHasMore) {
    // Branch 1: Epoch advanced while away and <= 80 new messages in new cycle -> atomic switch, 0 extra RTT.
    const filteredNewCycle = loadedMsgs.filter((m) => m.id > nextEpochMsgId);
    const liveInNewCycle = filterWorkroomMessages(
      (getMessages?.() ?? []).filter((m) => m.room_id === roomId && m.id > nextEpochMsgId),
      filter
    );
    finalMessages = mergeWorkroomMessages(liveInNewCycle, filteredNewCycle);
    finalHasMore = false;
    finalHistoryExpanded = false;
  } else if (epochAdvanced && loadedHasMore) {
    // Branch 2: Epoch advanced and > 80 messages arrived -> fetch authoritative latest 80 in current epoch.
    const fullResp = await client.getWorkroom(activeMachineId, {
      room_id: roomId,
      limit: 80,
      ...filterParam,
    });
    if (isStale()) return null;
    if (fullResp.error || !fullResp.payload) {
      if (!silent && fullResp.error) setRoomActionErr(fullResp.error.message);
      return null;
    }
    loadedRoom = fullResp.payload.workroom;
    loadedMsgs = filterWorkroomMessages(fullResp.payload.messages ?? [], filter);
    loadedHasMore = Boolean(fullResp.payload.has_more);
    loadedReferenced = fullResp.payload.referenced_messages;
    nextEpochMsgId = Math.max(nextEpochMsgId, loadedRoom.feed_epoch_msg_id ?? 0);
    nextEpochCount = Math.max(nextEpochCount, loadedRoom.feed_epoch_count ?? 0);
    const liveInNewCycle = filterWorkroomMessages(
      (getMessages?.() ?? []).filter((m) => m.room_id === roomId && m.id > nextEpochMsgId),
      filter
    );
    finalMessages = mergeWorkroomMessages(liveInNewCycle, loadedMsgs);
    finalHasMore = loadedHasMore;
    finalHistoryExpanded = false;
  } else if (!epochAdvanced && !loadedHasMore) {
    // Branch 3: Same epoch and fully caught up -> merge delta, strictly preserve existing top `hasMoreMessages`.
    const prevSameRoom = filterWorkroomMessages(
      (getMessages?.() ?? []).filter((m) => m.room_id === roomId),
      filter
    );
    finalMessages = mergeWorkroomMessages(prevSameRoom, loadedMsgs);
    finalHasMore = getHasMoreMessages?.() ?? false;
  } else {
    // Branch 4: Same epoch but > 80 messages arrived while away (gap risk) -> reset to latest 80 authoritative window.
    const fullResp = await client.getWorkroom(activeMachineId, {
      room_id: roomId,
      limit: 80,
      ...filterParam,
    });
    if (isStale()) return null;
    if (fullResp.error || !fullResp.payload) {
      if (!silent && fullResp.error) setRoomActionErr(fullResp.error.message);
      return null;
    }
    loadedRoom = fullResp.payload.workroom;
    loadedMsgs = filterWorkroomMessages(fullResp.payload.messages ?? [], filter);
    loadedReferenced = fullResp.payload.referenced_messages;
    nextEpochMsgId = Math.max(nextEpochMsgId, loadedRoom.feed_epoch_msg_id ?? 0);
    nextEpochCount = Math.max(nextEpochCount, loadedRoom.feed_epoch_count ?? 0);
    epochAdvanced = hasFeedEpochAdvanced(
      prevEpochMsgId,
      prevEpochCount,
      nextEpochMsgId,
      nextEpochCount
    );
    finalMessages = [...loadedMsgs].sort((a, b) => a.id - b.id);
    finalHasMore = epochAdvanced ? Boolean(fullResp.payload.has_more) : true;
    if (epochAdvanced) {
      finalHistoryExpanded = false;
    }
  }

  return {
    loadedRoom,
    loadedReferenced,
    finalMessages,
    finalHasMore,
    finalHistoryExpanded,
    epochAdvanced,
    mergedEpochMsgId: Math.max(prevEpochMsgId, nextEpochMsgId),
    mergedEpochCount: Math.max(prevEpochCount, nextEpochCount),
  };
}

function reconcileFullWorkroomPage(opts: {
  roomId: string;
  filter: WorkroomFeedFilter;
  initial: InitialWorkroomPage;
  prevEpochMsgId: number;
  prevEpochCount: number;
  getMessages?: () => ReadonlyArray<WorkroomMessage>;
  getHasMoreMessages?: () => boolean;
  getHistoryExpanded?: () => boolean;
}): ReconciledWorkroomDetail {
  const {
    roomId,
    filter,
    initial,
    prevEpochMsgId,
    prevEpochCount,
    getMessages,
    getHasMoreMessages,
    getHistoryExpanded,
  } = opts;
  const loadedRoom = initial.workroom;
  const loadedMsgs = filterWorkroomMessages(initial.messages, filter);
  const loadedHasMore = initial.hasMore;
  const nextEpochMsgId = loadedRoom.feed_epoch_msg_id ?? 0;
  const nextEpochCount = loadedRoom.feed_epoch_count ?? 0;
  const epochAdvanced = hasFeedEpochAdvanced(
    prevEpochMsgId,
    prevEpochCount,
    nextEpochMsgId,
    nextEpochCount
  );

  const prevSameRoom = filterWorkroomMessages(
    (getMessages?.() ?? []).filter((m) => m.room_id === roomId),
    filter
  );
  let finalMessages: WorkroomMessage[];
  let finalHasMore: boolean;
  let finalHistoryExpanded = getHistoryExpanded?.() ?? false;

  if (epochAdvanced) {
    finalHistoryExpanded = false;
    finalMessages = mergeWorkroomMessages(
      prevSameRoom.filter((m) => m.id > nextEpochMsgId),
      loadedMsgs
    );
    finalHasMore = loadedHasMore;
  } else {
    finalMessages = mergeWorkroomMessages(prevSameRoom, loadedMsgs);
    finalHasMore = computeMergedHasMore(
      prevSameRoom,
      loadedMsgs,
      getHasMoreMessages?.() ?? false,
      loadedHasMore
    );
  }

  return {
    loadedRoom,
    loadedReferenced: initial.referencedMessages,
    finalMessages,
    finalHasMore,
    finalHistoryExpanded,
    epochAdvanced,
    mergedEpochMsgId: Math.max(prevEpochMsgId, nextEpochMsgId),
    mergedEpochCount: Math.max(prevEpochCount, nextEpochCount),
  };
}

export async function fetchWorkroomDetail(opts: {
  client: Pick<HydraClient, "getWorkroom">;
  activeMachineId: string;
  isOnline: boolean;
  roomId: string;
  filter?: WorkroomFeedFilter;
  getFeedFilter?: () => WorkroomFeedFilter;
  silent?: boolean;
  incremental?: boolean;
  getMessages?: () => ReadonlyArray<WorkroomMessage>;
  getHasMoreMessages?: () => boolean;
  getHistoryExpanded?: () => boolean;
  getReferencedMessagesById?: () => Record<number, WorkroomMessage>;
  getSelectedWorkroomDetail?: () => WorkroomSummary | null;
  getAppliedEpochMsgId?: (roomId: string) => number;
  setAppliedEpochMsgId?: (roomId: string, epochMsgId: number) => void;
  getAppliedEpochCount?: (roomId: string) => number;
  setAppliedEpochCount?: (roomId: string, epochCount: number) => void;
  setHistoryExpanded?: (expanded: boolean) => void;
  setReferencedMessagesById?: (
    updater: (prev: Record<number, WorkroomMessage>) => Record<number, WorkroomMessage>
  ) => void;
  refs: Pick<
    CoworkersLoadRefs,
    | "unmountedRef"
    | "loadRoomSeqRef"
    | "loadMoreSeqRef"
    | "selectedWorkroomIdRef"
    | "workroomsInitializedForMachineRef"
  >;
  recordSeenMessages: (roomId: string, list: ReadonlyArray<Pick<WorkroomMessage, "id">>) => void;
  setLoadingRoom: (loading: boolean) => void;
  setLoadingMoreMessages: (loading: boolean) => void;
  setRoomActionErr: (err: string) => void;
  setSelectedWorkroomDetail: (
    updater:
      | WorkroomSummary
      | null
      | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
  ) => void;
  setMessages: (
    updater: WorkroomMessage[] | ((prev: WorkroomMessage[]) => WorkroomMessage[])
  ) => void;
  setHasMoreMessages: (updater: boolean | ((prev: boolean) => boolean)) => void;
  setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => void;
  onHydrated?: (slotKey: string) => void;
}): Promise<void> {
  const {
    client,
    activeMachineId,
    isOnline,
    roomId,
    filter = "all",
    getFeedFilter,
    silent = false,
    incremental = false,
    getMessages,
    getHasMoreMessages,
    getHistoryExpanded,
    getReferencedMessagesById,
    getSelectedWorkroomDetail,
    getAppliedEpochMsgId,
    setAppliedEpochMsgId,
    getAppliedEpochCount,
    setAppliedEpochCount,
    setHistoryExpanded,
    setReferencedMessagesById,
    refs,
    recordSeenMessages,
    setLoadingRoom,
    setLoadingMoreMessages,
    setRoomActionErr,
    setSelectedWorkroomDetail,
    setMessages,
    setHasMoreMessages,
    setWorkrooms,
    onHydrated,
  } = opts;
  const seq = ++refs.loadRoomSeqRef.current;
  refs.loadMoreSeqRef.current += 1;
  setLoadingMoreMessages(false);
  if (!activeMachineId || !isOnline || !roomId) {
    setLoadingRoom(false);
    return;
  }
  const initialSameRoom = filterWorkroomMessages(
    (getMessages?.() ?? []).filter((m) => m.room_id === roomId),
    filter
  );
  const hasExistingSameRoomMessages = initialSameRoom.length > 0;
  if (!silent && !hasExistingSameRoomMessages) {
    setLoadingRoom(true);
  }
  if (!silent) {
    setRoomActionErr("");
  }

  const cacheEpoch = captureCacheEpoch(activeMachineId);
  const isStale = () =>
    refs.unmountedRef.current ||
    refs.loadRoomSeqRef.current !== seq ||
    refs.selectedWorkroomIdRef.current !== roomId ||
    (getFeedFilter !== undefined && getFeedFilter() !== filter) ||
    !isCacheEpochCurrent(activeMachineId, cacheEpoch);

  const localMaxId =
    incremental && hasExistingSameRoomMessages
      ? initialSameRoom.reduce((max, m) => Math.max(max, m.id), 0)
      : 0;
  const usedIncrementalCursor = incremental && localMaxId > 0;
  const filterParam = filter !== "all" ? { filter } : {};

  try {
    const resp = await client.getWorkroom(
      activeMachineId,
      usedIncrementalCursor
        ? { room_id: roomId, after_msg_id: localMaxId, limit: 80, ...filterParam }
        : { room_id: roomId, limit: 80, ...filterParam }
    );
    if (isStale()) return;
    if (resp.error) {
      if (!silent) {
        setRoomActionErr(resp.error.message);
      }
      return;
    }
    if (!resp.payload) return;

    const initial: InitialWorkroomPage = {
      workroom: resp.payload.workroom,
      messages: resp.payload.messages ?? [],
      hasMore: Boolean(resp.payload.has_more),
      referencedMessages: resp.payload.referenced_messages,
    };
    const prevEpochMsgId = getAppliedEpochMsgId?.(roomId) ?? 0;
    const prevEpochCount = getAppliedEpochCount?.(roomId) ?? 0;

    const reconciled = usedIncrementalCursor
      ? await reconcileIncrementalWorkroomDelta({
          client,
          activeMachineId,
          roomId,
          filter,
          silent,
          isStale,
          initial,
          prevEpochMsgId,
          prevEpochCount,
          getMessages,
          getHasMoreMessages,
          getHistoryExpanded,
          setRoomActionErr,
        })
      : reconcileFullWorkroomPage({
          roomId,
          filter,
          initial,
          prevEpochMsgId,
          prevEpochCount,
          getMessages,
          getHasMoreMessages,
          getHistoryExpanded,
        });
    if (!reconciled) return;

    const {
      loadedRoom,
      loadedReferenced,
      finalMessages,
      finalHasMore,
      finalHistoryExpanded,
      epochAdvanced,
      mergedEpochMsgId,
      mergedEpochCount,
    } = reconciled;

    setAppliedEpochMsgId?.(roomId, mergedEpochMsgId);
    setAppliedEpochCount?.(roomId, mergedEpochCount);

    recordSeenMessages(roomId, finalMessages);
    refs.workroomsInitializedForMachineRef.current = activeMachineId;
    const livePrevDetail = getSelectedWorkroomDetail?.();
    const cachedPrevRoom = workroomCache.getWorkroom(activeMachineId, roomId, filter)?.workroom;
    const basePrevRoom =
      livePrevDetail && livePrevDetail.id === loadedRoom.id
        ? livePrevDetail
        : cachedPrevRoom && cachedPrevRoom.id === loadedRoom.id
          ? cachedPrevRoom
          : null;
    const staleReadMergeOpts = { preserveNewerRoomState: true };
    const mergedRoomForCache = basePrevRoom
      ? mergeWorkroomSummary(basePrevRoom, loadedRoom, staleReadMergeOpts)
      : loadedRoom;
    setSelectedWorkroomDetail((prev) =>
      prev && prev.id === loadedRoom.id
        ? mergeWorkroomSummary(prev, loadedRoom, staleReadMergeOpts)
        : loadedRoom
    );

    let nextReferenced = getReferencedMessagesById?.() ?? {};
    if (loadedReferenced && loadedReferenced.length > 0) {
      nextReferenced = mergeReferencedMessages(nextReferenced, loadedReferenced);
      setReferencedMessagesById?.((prev) => mergeReferencedMessages(prev, loadedReferenced));
    }

    if (epochAdvanced) {
      setHistoryExpanded?.(false);
    }
    setMessages(finalMessages);
    setHasMoreMessages(finalHasMore);
    setWorkrooms((prev) => mergeWorkroomInList(prev, loadedRoom, staleReadMergeOpts));

    saveWorkroomSnapshotToCache({
      machineId: activeMachineId,
      roomId,
      filter,
      workroom: mergedRoomForCache,
      messages: finalMessages,
      referencedMessagesById: nextReferenced,
      hasMore: finalHasMore,
      appliedEpochMsgId: mergedEpochMsgId,
      appliedEpochCount: mergedEpochCount,
      historyExpanded: finalHistoryExpanded,
      cacheEpoch,
    });
    onHydrated?.(buildWorkroomCacheKey(activeMachineId, roomId, filter));
  } catch (e: unknown) {
    if (isStale()) return;
    if (!silent) {
      setRoomActionErr(e instanceof Error ? e.message : "Failed to load workroom");
    }
  } finally {
    if (!isStale()) {
      setLoadingRoom(false);
    }
  }
}

export async function fetchOlderWorkroomMessages(opts: {
  client: Pick<HydraClient, "getWorkroom">;
  activeMachineId: string;
  roomId: string | null;
  filter?: WorkroomFeedFilter;
  getFeedFilter?: () => WorkroomFeedFilter;
  loadingMoreMessages: boolean;
  messages: ReadonlyArray<WorkroomMessage>;
  feedEpochMsgId?: number;
  refs: Pick<CoworkersLoadRefs, "unmountedRef" | "loadMoreSeqRef" | "selectedWorkroomIdRef">;
  recordSeenMessages: (roomId: string, list: ReadonlyArray<Pick<WorkroomMessage, "id">>) => void;
  setLoadingMoreMessages: (loading: boolean) => void;
  setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => void;
  setHasMoreMessages: (hasMore: boolean) => void;
  setHistoryExpanded?: (expanded: boolean) => void;
  setReferencedMessagesById?: (
    updater: (prev: Record<number, WorkroomMessage>) => Record<number, WorkroomMessage>
  ) => void;
}): Promise<WorkroomMessage[]> {
  const {
    client,
    activeMachineId,
    roomId,
    filter = "all",
    getFeedFilter,
    loadingMoreMessages,
    messages,
    feedEpochMsgId = 0,
    refs,
    recordSeenMessages,
    setLoadingMoreMessages,
    setMessages,
    setHasMoreMessages,
    setHistoryExpanded,
    setReferencedMessagesById,
  } = opts;
  if (!activeMachineId || !roomId || loadingMoreMessages) {
    return [];
  }
  // Empty current cycle boundary (#694): when current epoch has 0 messages,
  // expand history using `before_msg_id = workroom.feed_epoch_msg_id`.
  const oldestId = messages[0]?.id ?? (feedEpochMsgId > 0 ? feedEpochMsgId : 0);
  if (!oldestId) return [];
  const seq = ++refs.loadMoreSeqRef.current;
  const filterParam = filter !== "all" ? { filter } : {};
  setLoadingMoreMessages(true);
  try {
    const resp = await client.getWorkroom(activeMachineId, {
      room_id: roomId,
      before_msg_id: oldestId,
      limit: 80,
      ...filterParam,
    });
    if (
      refs.unmountedRef.current ||
      refs.loadMoreSeqRef.current !== seq ||
      refs.selectedWorkroomIdRef.current !== roomId ||
      (getFeedFilter !== undefined && getFeedFilter() !== filter)
    ) {
      return [];
    }
    if (!resp.error && resp.payload) {
      const older = filterWorkroomMessages(resp.payload.messages ?? [], filter);
      recordSeenMessages(roomId, older);
      if (resp.payload.referenced_messages && resp.payload.referenced_messages.length > 0) {
        setReferencedMessagesById?.((prev) =>
          mergeReferencedMessages(prev, resp.payload!.referenced_messages)
        );
      }
      setMessages((prev) => mergeOlderWorkroomMessages(prev, older));
      setHasMoreMessages(Boolean(resp.payload.has_more));
      if (
        feedEpochMsgId > 0 &&
        (oldestId <= feedEpochMsgId || older.some((m) => m.id <= feedEpochMsgId))
      ) {
        setHistoryExpanded?.(true);
      }
      return older;
    }
    return [];
  } finally {
    if (
      !refs.unmountedRef.current &&
      refs.loadMoreSeqRef.current === seq &&
      refs.selectedWorkroomIdRef.current === roomId
    ) {
      setLoadingMoreMessages(false);
    }
  }
}

export async function fetchWorkroomSchedules(opts: {
  client: Pick<HydraClient, "rpc">;
  activeMachineId: string;
  isOnline: boolean;
  roomId: string | null;
  refs: {
    unmountedRef: { current: boolean };
    loadSchedulesSeqRef: { current: number };
    selectedWorkroomIdRef: { current: string | null };
  };
  setLoadingSchedules: (loading: boolean) => void;
  setWorkroomSchedules: (schedules: WorkroomSchedule[]) => void;
  onSchedulesLoaded?: (roomId: string, schedules: WorkroomSchedule[]) => void;
}): Promise<void> {
  const {
    client,
    activeMachineId,
    isOnline,
    roomId,
    refs,
    setLoadingSchedules,
    setWorkroomSchedules,
    onSchedulesLoaded,
  } = opts;
  const seq = ++refs.loadSchedulesSeqRef.current;
  if (!activeMachineId || !isOnline || !roomId) {
    setLoadingSchedules(false);
    if (!roomId) {
      setWorkroomSchedules([]);
    }
    return;
  }
  const cacheEpoch = captureCacheEpoch(activeMachineId);
  setLoadingSchedules(true);
  try {
    const resp = await client.rpc<ListWorkroomSchedulesResponse>(
      activeMachineId,
      ActionListWorkroomSchedules,
      { room_id: roomId }
    );
    if (
      refs.unmountedRef.current ||
      refs.loadSchedulesSeqRef.current !== seq ||
      refs.selectedWorkroomIdRef.current !== roomId ||
      !isCacheEpochCurrent(activeMachineId, cacheEpoch)
    ) {
      return;
    }
    if (!resp.error && resp.payload) {
      const loaded = resp.payload.schedules ?? [];
      setWorkroomSchedules(loaded);
      onSchedulesLoaded?.(roomId, loaded);
    }
  } catch {
    // Non-fatal: keep existing schedules list until next sync/refresh
  } finally {
    if (
      !refs.unmountedRef.current &&
      refs.loadSchedulesSeqRef.current === seq &&
      refs.selectedWorkroomIdRef.current === roomId
    ) {
      setLoadingSchedules(false);
    }
  }
}
