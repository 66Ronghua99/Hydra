import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EventCoworkerDraftJobUpdated,
  EventCoworkerRosterUpdated,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomUpdated,
  type CoworkerDraftJob,
  type CoworkerDraftJobEvent,
  type CoworkerRosterUpdatedEvent,
  type CoworkerSummary,
  type CoworkerTemplate,
  type CreateWorkroomResponse,
  type HydraClient,
  type PostWorkroomMessageResponse,
  type WireFrame,
  type WorkroomMemberStatusEvent,
  type WorkroomMessage,
  type WorkroomMessageEvent,
  type WorkroomSummary,
  type WorkroomUpdatedEvent,
} from "@hydra/protocol";
import {
  appendUniqueWorkroomMessage,
  applyMemberStatusToWorkroom,
  applyWorkroomMessageToList,
  markRoomMessageSeen,
  mergePostMessageWorkroomSnapshot,
  mergeReferencedMessages,
  mergeWorkroomInList,
  mergeWorkroomSummary,
} from "../components/coworkers/coworkersState.js";
import { groupWorkroomsByAttention } from "../components/coworkers/coworkerUtils.js";
import { countNeedsBossWorkrooms } from "./useCoworkerNotifications.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";

export function pickDefaultWorkroomId(
  prevSelectedId: string | null,
  nextRooms: ReadonlyArray<WorkroomSummary>
): string | null {
  if (prevSelectedId && nextRooms.some((r) => r.id === prevSelectedId)) {
    return prevSelectedId;
  }
  const ordered = groupWorkroomsByAttention(nextRooms);
  return (
    ordered.needsBoss[0]?.id ??
    ordered.active[0]?.id ??
    ordered.pausedArchived[0]?.id ??
    null
  );
}

export function mergeOlderWorkroomMessages(
  prev: ReadonlyArray<WorkroomMessage>,
  older: ReadonlyArray<WorkroomMessage>
): WorkroomMessage[] {
  const seen = new Set(prev.map((m) => m.id));
  const merged = [...older.filter((m) => !seen.has(m.id)), ...prev];
  return merged.sort((a, b) => a.id - b.id);
}

/**
 * Monotonically merges a fresh page of workroom messages into existing messages
 * for the same room, deduplicating by message id (preferring the latest server
 * copy on overlap) and sorting ascending by id. Preserves both paginated older
 * messages and concurrent real-time EventWorkroomMessage arrivals.
 */
export function mergeWorkroomMessages(
  prev: ReadonlyArray<WorkroomMessage>,
  incoming: ReadonlyArray<WorkroomMessage>
): WorkroomMessage[] {
  if (prev.length === 0) {
    return [...incoming].sort((a, b) => a.id - b.id);
  }
  if (incoming.length === 0) {
    return prev as WorkroomMessage[];
  }
  const byId = new Map<number, WorkroomMessage>();
  for (const msg of prev) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

/**
 * Computes the merged `hasMoreMessages` flag for a same-room reload.
 * When `prevSameRoom` already contains messages older than `loadedMsgs`
 * (e.g. from earlier pagination), the server's `loadedHasMore` only describes
 * whether messages exist before `loadedMsgs[0].id`, so `prevHasMore` is preserved.
 */
export function computeMergedHasMore(
  prevSameRoom: ReadonlyArray<WorkroomMessage>,
  loadedMsgs: ReadonlyArray<WorkroomMessage>,
  prevHasMore: boolean,
  loadedHasMore: boolean
): boolean {
  if (prevSameRoom.length === 0) {
    return loadedHasMore;
  }
  if (loadedMsgs.length === 0) {
    return prevHasMore;
  }
  const prevOldestId = prevSameRoom.reduce((min, m) => Math.min(min, m.id), prevSameRoom[0]!.id);
  const loadedOldestId = loadedMsgs.reduce((min, m) => Math.min(min, m.id), loadedMsgs[0]!.id);
  if (prevOldestId < loadedOldestId) {
    return prevHasMore;
  }
  return loadedHasMore;
}

export interface LoadWorkroomDetailOptions {
  silent?: boolean;
  incremental?: boolean;
}

export function resolveWorkroomEffectLoad(opts: {
  selectedWorkroomId: string | null;
  syncGeneration: number;
  prevSyncGeneration: number;
  initialMessagesProvided: boolean;
  initialSelectedWorkroomId?: string | null;
}): "clear" | "skip" | "load" | "silent_reload" {
  const {
    selectedWorkroomId,
    syncGeneration,
    prevSyncGeneration,
    initialMessagesProvided,
    initialSelectedWorkroomId,
  } = opts;
  if (!selectedWorkroomId) {
    return "clear";
  }
  if (syncGeneration !== prevSyncGeneration) {
    return "silent_reload";
  }
  if (initialMessagesProvided && selectedWorkroomId === initialSelectedWorkroomId) {
    return "skip";
  }
  return "load";
}

export function upsertDraftJobInList(
  prev: ReadonlyArray<CoworkerDraftJob>,
  job: CoworkerDraftJob,
  removed = false
): CoworkerDraftJob[] {
  const without = prev.filter((item) => item.job_id !== job.job_id);
  if (removed || job.status === "cancelled" || job.status === "completed") {
    return without;
  }
  return [job, ...without].sort((a, b) => b.started_at - a.started_at);
}

export interface CoworkersEventHandlers {
  getSelectedWorkroomId: () => string | null;
  seenMessageIdsByRoom: Map<string, Set<number>>;
  markWorkroomsInitialized: (machineId: string) => void;
  setCoworkers: (coworkers: CoworkerSummary[]) => void;
  setDraftJobs?: (updater: (prev: CoworkerDraftJob[]) => CoworkerDraftJob[]) => void;
  onDraftJobCompleted?: (coworker: CoworkerSummary) => void;
  setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => void;
  setSelectedWorkroomDetail: (
    updater:
      | WorkroomSummary
      | null
      | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
  ) => void;
  setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => void;
  onWorkroomEpochAdvanced?: (
    roomId: string,
    nextEpochMsgId: number,
    nextEpochCount?: number
  ) => void;
}

export function dispatchCoworkersEventFrame(
  frame: WireFrame,
  activeMachineId: string,
  handlers: CoworkersEventHandlers
): boolean {
  if (frame.type !== "event") return false;
  const frameMachineId =
    (frame.payload as { machine_id?: string } | undefined)?.machine_id || frame.machine_id;
  if (frameMachineId && frameMachineId !== activeMachineId) return false;

  if (frame.action === EventCoworkerRosterUpdated) {
    const payload = frame.payload as CoworkerRosterUpdatedEvent | undefined;
    if (payload?.coworkers) {
      handlers.setCoworkers(payload.coworkers);
      return true;
    }
    return false;
  }

  if (frame.action === EventCoworkerDraftJobUpdated) {
    const payload = frame.payload as CoworkerDraftJobEvent | undefined;
    if (!payload?.job?.job_id) return false;
    handlers.setDraftJobs?.((prev) =>
      upsertDraftJobInList(prev, payload.job, Boolean(payload.removed))
    );
    if (payload.job.status === "completed" && payload.job.coworker) {
      handlers.onDraftJobCompleted?.(payload.job.coworker);
    }
    return true;
  }

  if (frame.action === EventWorkroomUpdated) {
    const payload = frame.payload as WorkroomUpdatedEvent | undefined;
    if (!payload?.workroom) return false;
    const updatedRoom = payload.workroom;
    handlers.markWorkroomsInitialized(activeMachineId);
    runtimeMemoryCache.applyWorkroomUpdatedEvent(activeMachineId, updatedRoom);
    handlers.setWorkrooms((prev) => mergeWorkroomInList(prev, updatedRoom));
    if (handlers.getSelectedWorkroomId() === updatedRoom.id) {
      handlers.setSelectedWorkroomDetail((prev) =>
        prev && prev.id === updatedRoom.id ? mergeWorkroomSummary(prev, updatedRoom) : updatedRoom
      );
      const nextEpochMsgId = updatedRoom.feed_epoch_msg_id ?? 0;
      const nextEpochCount = updatedRoom.feed_epoch_count ?? 0;
      if (nextEpochMsgId > 0 || nextEpochCount > 0) {
        handlers.onWorkroomEpochAdvanced?.(updatedRoom.id, nextEpochMsgId, nextEpochCount);
      }
    }
    return true;
  }

  if (frame.action === EventWorkroomMessage) {
    const payload = frame.payload as WorkroomMessageEvent | undefined;
    if (!payload?.message || !payload.room_id) return false;
    const isNewMessage = markRoomMessageSeen(
      handlers.seenMessageIdsByRoom,
      payload.room_id,
      payload.message.id
    );
    runtimeMemoryCache.applyWorkroomMessageEvent(
      activeMachineId,
      payload.room_id,
      payload.message
    );
    if (handlers.getSelectedWorkroomId() === payload.room_id) {
      handlers.setMessages((prev) => appendUniqueWorkroomMessage(prev, payload.message));
    }
    handlers.setWorkrooms((prev) =>
      applyWorkroomMessageToList(prev, payload.room_id, payload.message, isNewMessage)
    );
    return true;
  }

  if (frame.action === EventWorkroomMemberStatus) {
    const payload = frame.payload as WorkroomMemberStatusEvent | undefined;
    if (!payload?.room_id || !payload.member?.coworker_id) return false;
    runtimeMemoryCache.applyWorkroomMemberStatusEvent(activeMachineId, payload);
    handlers.setWorkrooms((prev) => prev.map((r) => applyMemberStatusToWorkroom(r, payload)));
    handlers.setSelectedWorkroomDetail((prev) =>
      prev ? applyMemberStatusToWorkroom(prev, payload) : prev
    );
    return true;
  }

  return false;
}

export interface CoworkersLoadRefs {
  unmountedRef: { current: boolean };
  loadAllSeqRef: { current: number };
  loadRoomSeqRef: { current: number };
  loadMoreSeqRef: { current: number };
  selectedWorkroomIdRef: { current: string | null };
  workroomsInitializedForMachineRef: { current: string | null };
}

export async function fetchCoworkersSnapshot(opts: {
  client: Pick<HydraClient, "listWorkrooms" | "listCoworkers">;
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
  setTemplates: (templates: CoworkerTemplate[]) => void;
  setDraftJobs?: (jobs: CoworkerDraftJob[]) => void;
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
    setTemplates,
    setDraftJobs,
  } = opts;
  const seq = ++refs.loadAllSeqRef.current;
  if (!activeMachineId || !isOnline) {
    setLoading(false);
    return;
  }
  setLoading(true);
  setError("");
  const cacheEpoch = runtimeMemoryCache.captureEpoch(activeMachineId);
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
    const [roomsResp, rosterResp] = await Promise.all([
      workroomsPromise,
      client.listCoworkers(activeMachineId, { include_templates: includeTemplates }),
    ]);
    if (
      refs.unmountedRef.current ||
      refs.loadAllSeqRef.current !== seq ||
      !runtimeMemoryCache.isEpochCurrent(activeMachineId, cacheEpoch)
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
        const preferred = prev ?? runtimeMemoryCache.getLastSelectedWorkroom(activeMachineId);
        return pickDefaultWorkroomId(preferred, nextRooms);
      });
    }
    if (!rosterResp.error && rosterResp.payload) {
      setCoworkers(rosterResp.payload.coworkers ?? []);
      if (rosterResp.payload.templates && rosterResp.payload.templates.length > 0) {
        runtimeMemoryCache.setCoworkerTemplates(activeMachineId, rosterResp.payload.templates);
        setTemplates(rosterResp.payload.templates);
      }
      setDraftJobs?.(rosterResp.payload.draft_jobs ?? []);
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

export async function fetchWorkroomDetail(opts: {
  client: Pick<HydraClient, "getWorkroom">;
  activeMachineId: string;
  isOnline: boolean;
  roomId: string;
  silent?: boolean;
  incremental?: boolean;
  getMessages?: () => ReadonlyArray<WorkroomMessage>;
  getHasMoreMessages?: () => boolean;
  getHistoryExpanded?: () => boolean;
  getReferencedMessagesById?: () => Record<number, WorkroomMessage>;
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
  setSelectedWorkroomDetail: (room: WorkroomSummary | null) => void;
  setMessages: (
    updater: WorkroomMessage[] | ((prev: WorkroomMessage[]) => WorkroomMessage[])
  ) => void;
  setHasMoreMessages: (updater: boolean | ((prev: boolean) => boolean)) => void;
  setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => void;
}): Promise<void> {
  const {
    client,
    activeMachineId,
    isOnline,
    roomId,
    silent = false,
    incremental = false,
    getMessages,
    getHasMoreMessages,
    getHistoryExpanded,
    getReferencedMessagesById,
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
  } = opts;
  const seq = ++refs.loadRoomSeqRef.current;
  refs.loadMoreSeqRef.current += 1;
  setLoadingMoreMessages(false);
  if (!activeMachineId || !isOnline || !roomId) {
    setLoadingRoom(false);
    return;
  }
  const initialSameRoom = (getMessages?.() ?? []).filter((m) => m.room_id === roomId);
  const hasExistingSameRoomMessages = initialSameRoom.length > 0;
  if (!silent && !hasExistingSameRoomMessages) {
    setLoadingRoom(true);
  }
  if (!silent) {
    setRoomActionErr("");
  }

  const cacheEpoch = runtimeMemoryCache.captureEpoch(activeMachineId);
  const isStale = () =>
    refs.unmountedRef.current ||
    refs.loadRoomSeqRef.current !== seq ||
    refs.selectedWorkroomIdRef.current !== roomId ||
    !runtimeMemoryCache.isEpochCurrent(activeMachineId, cacheEpoch);

  const localMaxId =
    incremental && hasExistingSameRoomMessages
      ? initialSameRoom.reduce((max, m) => Math.max(max, m.id), 0)
      : 0;
  const usedIncrementalCursor = incremental && localMaxId > 0;

  try {
    const resp = await client.getWorkroom(
      activeMachineId,
      usedIncrementalCursor
        ? { room_id: roomId, after_msg_id: localMaxId, limit: 80 }
        : { room_id: roomId, limit: 80 }
    );
    if (isStale()) return;
    if (resp.error) {
      if (!silent) {
        setRoomActionErr(resp.error.message);
      }
      return;
    }
    if (!resp.payload) return;

    let loadedMsgs = resp.payload.messages ?? [];
    let loadedRoom = resp.payload.workroom;
    let loadedHasMore = Boolean(resp.payload.has_more);
    let loadedReferenced = resp.payload.referenced_messages;

    const prevEpochMsgId = getAppliedEpochMsgId?.(roomId) ?? 0;
    const prevEpochCount = getAppliedEpochCount?.(roomId) ?? 0;
    let nextEpochMsgId = loadedRoom.feed_epoch_msg_id ?? 0;
    let nextEpochCount = loadedRoom.feed_epoch_count ?? 0;
    // Dual-criterion epoch advancement check (#810 / [C2-4]).
    let epochAdvanced =
      nextEpochMsgId > prevEpochMsgId || nextEpochCount > prevEpochCount;

    let finalMessages: WorkroomMessage[];
    let finalHasMore: boolean;
    let finalHistoryExpanded = getHistoryExpanded?.() ?? false;

    if (usedIncrementalCursor) {
      if (epochAdvanced && !loadedHasMore) {
        // Branch 1: Epoch advanced while away and <= 80 new messages in new cycle -> atomic switch, 0 extra RTT.
        const filteredNewCycle = loadedMsgs.filter((m) => m.id > nextEpochMsgId);
        const liveInNewCycle = (getMessages?.() ?? []).filter(
          (m) => m.room_id === roomId && m.id > nextEpochMsgId
        );
        finalMessages = mergeWorkroomMessages(liveInNewCycle, filteredNewCycle);
        finalHasMore = false;
        finalHistoryExpanded = false;
      } else if (epochAdvanced && loadedHasMore) {
        // Branch 2: Epoch advanced and > 80 messages arrived -> fetch authoritative latest 80 in current epoch.
        const fullResp = await client.getWorkroom(activeMachineId, { room_id: roomId, limit: 80 });
        if (isStale()) return;
        if (fullResp.error || !fullResp.payload) {
          if (!silent && fullResp.error) setRoomActionErr(fullResp.error.message);
          return;
        }
        loadedRoom = fullResp.payload.workroom;
        loadedMsgs = fullResp.payload.messages ?? [];
        loadedHasMore = Boolean(fullResp.payload.has_more);
        loadedReferenced = fullResp.payload.referenced_messages;
        nextEpochMsgId = Math.max(nextEpochMsgId, loadedRoom.feed_epoch_msg_id ?? 0);
        nextEpochCount = Math.max(nextEpochCount, loadedRoom.feed_epoch_count ?? 0);
        const liveInNewCycle = (getMessages?.() ?? []).filter(
          (m) => m.room_id === roomId && m.id > nextEpochMsgId
        );
        finalMessages = mergeWorkroomMessages(liveInNewCycle, loadedMsgs);
        finalHasMore = loadedHasMore;
        finalHistoryExpanded = false;
      } else if (!epochAdvanced && !loadedHasMore) {
        // Branch 3: Same epoch and fully caught up -> merge delta, strictly preserve existing top `hasMoreMessages`.
        const prevSameRoom = (getMessages?.() ?? []).filter((m) => m.room_id === roomId);
        finalMessages = mergeWorkroomMessages(prevSameRoom, loadedMsgs);
        finalHasMore = getHasMoreMessages?.() ?? false;
      } else {
        // Branch 4: Same epoch but > 80 messages arrived while away (gap risk) -> reset to latest 80 authoritative window.
        const fullResp = await client.getWorkroom(activeMachineId, { room_id: roomId, limit: 80 });
        if (isStale()) return;
        if (fullResp.error || !fullResp.payload) {
          if (!silent && fullResp.error) setRoomActionErr(fullResp.error.message);
          return;
        }
        loadedRoom = fullResp.payload.workroom;
        loadedMsgs = fullResp.payload.messages ?? [];
        loadedReferenced = fullResp.payload.referenced_messages;
        nextEpochMsgId = Math.max(nextEpochMsgId, loadedRoom.feed_epoch_msg_id ?? 0);
        nextEpochCount = Math.max(nextEpochCount, loadedRoom.feed_epoch_count ?? 0);
        epochAdvanced = nextEpochMsgId > prevEpochMsgId || nextEpochCount > prevEpochCount;
        finalMessages = [...loadedMsgs].sort((a, b) => a.id - b.id);
        finalHasMore = epochAdvanced ? Boolean(fullResp.payload.has_more) : true;
        if (epochAdvanced) {
          finalHistoryExpanded = false;
        }
      }
    } else {
      const prevSameRoom = (getMessages?.() ?? []).filter((m) => m.room_id === roomId);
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
    }

    const mergedEpochMsgId = Math.max(prevEpochMsgId, nextEpochMsgId);
    const mergedEpochCount = Math.max(prevEpochCount, nextEpochCount);
    setAppliedEpochMsgId?.(roomId, mergedEpochMsgId);
    setAppliedEpochCount?.(roomId, mergedEpochCount);

    recordSeenMessages(roomId, finalMessages);
    refs.workroomsInitializedForMachineRef.current = activeMachineId;
    setSelectedWorkroomDetail(loadedRoom);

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
    setWorkrooms((prev) => mergeWorkroomInList(prev, loadedRoom));

    runtimeMemoryCache.setWorkroom({
      machineId: activeMachineId,
      roomId,
      workroom: loadedRoom,
      messages: finalMessages,
      referencedMessagesById: nextReferenced,
      hasMore: finalHasMore,
      appliedEpochMsgId: mergedEpochMsgId,
      appliedEpochCount: mergedEpochCount,
      historyExpanded: finalHistoryExpanded,
    });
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
  setLoadingMoreMessages(true);
  try {
    const resp = await client.getWorkroom(activeMachineId, {
      room_id: roomId,
      before_msg_id: oldestId,
      limit: 80,
    });
    if (
      refs.unmountedRef.current ||
      refs.loadMoreSeqRef.current !== seq ||
      refs.selectedWorkroomIdRef.current !== roomId
    ) {
      return [];
    }
    if (!resp.error && resp.payload) {
      const older = resp.payload.messages ?? [];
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
  sharedWorkrooms?: WorkroomSummary[];
  sharedWorkroomsSyncGeneration?: number;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  initialWorkrooms?: WorkroomSummary[];
  initialCoworkers?: CoworkerSummary[];
  initialSelectedWorkroomId?: string | null;
  initialMessages?: WorkroomMessage[];
}

export function useCoworkersData({
  client,
  activeMachineId,
  isOnline,
  syncGeneration,
  onNeedsBossCountChange,
  onDraftJobCompleted,
  sharedWorkrooms,
  sharedWorkroomsSyncGeneration,
  fetchWorkroomsShared,
  initialWorkrooms,
  initialCoworkers,
  initialSelectedWorkroomId,
  initialMessages,
}: UseCoworkersDataOptions) {
  const seedWorkrooms = initialWorkrooms ?? sharedWorkrooms;
  const resolvedInitialRoomId = useMemo(() => {
    if (initialSelectedWorkroomId !== undefined) return initialSelectedWorkroomId;
    const remembered = activeMachineId
      ? runtimeMemoryCache.getLastSelectedWorkroom(activeMachineId)
      : null;
    if (seedWorkrooms && seedWorkrooms.length > 0) {
      return pickDefaultWorkroomId(remembered, seedWorkrooms);
    }
    return remembered ?? initialWorkrooms?.[0]?.id ?? null;
    // Only computed for initial state seed on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialCachedRoom =
    !initialMessages && activeMachineId && resolvedInitialRoomId
      ? runtimeMemoryCache.getWorkroom(activeMachineId, resolvedInitialRoomId)
      : undefined;

  const [workrooms, setWorkrooms] = useState<WorkroomSummary[]>(seedWorkrooms ?? []);
  const [coworkers, setCoworkers] = useState<CoworkerSummary[]>(initialCoworkers ?? []);
  const [templates, setTemplates] = useState<CoworkerTemplate[]>(() =>
    activeMachineId ? (runtimeMemoryCache.getCoworkerTemplates(activeMachineId) ?? []) : []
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

  const onNeedsBossCountChangeRef = useRef(onNeedsBossCountChange);
  onNeedsBossCountChangeRef.current = onNeedsBossCountChange;
  const onDraftJobCompletedRef = useRef(onDraftJobCompleted);
  onDraftJobCompletedRef.current = onDraftJobCompleted;
  const selectedWorkroomIdRef = useRef(selectedWorkroomId);
  selectedWorkroomIdRef.current = selectedWorkroomId;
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
  const unmountedRef = useRef(false);
  const loadAllSeqRef = useRef(0);
  const loadRoomSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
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
        setTemplates,
        setDraftJobs,
      });
    },
    [client, activeMachineId, isOnline, fetchWorkroomsShared]
  );

  // M13: Lazy-load recruit templates once per machine on modal open & keep in RAM cache.
  const loadTemplatesOnDemand = useCallback(async () => {
    if (!activeMachineId || !isOnline) return;
    const cached = runtimeMemoryCache.getCoworkerTemplates(activeMachineId);
    if (cached && cached.length > 0) {
      setTemplates(cached);
      return;
    }
    if (templatesLoadingRef.current) return;
    templatesLoadingRef.current = true;
    const cacheEpoch = runtimeMemoryCache.captureEpoch(activeMachineId);
    try {
      const resp = await client.listCoworkers(activeMachineId, { include_templates: true });
      if (unmountedRef.current || !runtimeMemoryCache.isEpochCurrent(activeMachineId, cacheEpoch)) {
        return;
      }
      if (!resp.error && resp.payload?.templates) {
        runtimeMemoryCache.setCoworkerTemplates(activeMachineId, resp.payload.templates);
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
      await fetchWorkroomDetail({
        client,
        activeMachineId,
        isOnline,
        roomId,
        silent: opts?.silent,
        incremental: opts?.incremental,
        getMessages: () => messagesRef.current,
        getHasMoreMessages: () => hasMoreMessagesRef.current,
        getHistoryExpanded: () => historyExpandedRef.current,
        getReferencedMessagesById: () => referencedMessagesRef.current,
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
      });
    },
    [client, activeMachineId, isOnline, recordSeenMessages]
  );

  const selectedWorkroomEpochMsgId = selectedWorkroom?.feed_epoch_msg_id ?? 0;

  const handleLoadMoreMessages = useCallback(async () => {
    await fetchOlderWorkroomMessages({
      client,
      activeMachineId,
      roomId: selectedWorkroomId,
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
      runtimeMemoryCache.setLastSelectedWorkroom(activeMachineId, selectedWorkroomId);
    }
  }, [activeMachineId, selectedWorkroomId]);

  // Persist current active room state back into RAM cache on normal unmount / machine switch
  // so returning is 0ms, while strictly skipping write-back if logout / 401 / machine revocation
  // advanced the cache clear epoch ([C2-1]).
  useEffect(() => {
    const mountEpoch = runtimeMemoryCache.captureEpoch(activeMachineId);
    return () => {
      if (!activeMachineId || !runtimeMemoryCache.isEpochCurrent(activeMachineId, mountEpoch)) {
        return;
      }
      const curRoomId = selectedWorkroomIdRef.current;
      const curDetail = selectedWorkroomDetailRef.current;
      if (curRoomId && curDetail && curDetail.id === curRoomId) {
        runtimeMemoryCache.setWorkroom({
          machineId: activeMachineId,
          roomId: curRoomId,
          workroom: curDetail,
          messages: messagesRef.current,
          referencedMessagesById: referencedMessagesRef.current,
          hasMore: hasMoreMessagesRef.current,
          appliedEpochMsgId: appliedEpochByRoomRef.current.get(curRoomId) ?? 0,
          appliedEpochCount: appliedEpochCountByRoomRef.current.get(curRoomId) ?? 0,
          historyExpanded: historyExpandedRef.current,
        });
      }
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
      setSelectedWorkroomDetail(null);
      setMessages([]);
      setHasMoreMessages(false);
      return;
    }
    if (action === "skip") {
      return;
    }
    const hint = nextRoomLoadHintRef.current;
    if (hint && hint.roomId === selectedWorkroomId) {
      nextRoomLoadHintRef.current = null;
      void loadWorkroomDetail(selectedWorkroomId!, {
        silent: hint.silent || action === "silent_reload",
        incremental: hint.incremental,
      });
      return;
    }
    void loadWorkroomDetail(selectedWorkroomId!, {
      silent: action === "silent_reload",
      incremental: action === "silent_reload",
    });
  }, [
    selectedWorkroomId,
    syncGeneration,
    loadWorkroomDetail,
    initialMessages,
    initialSelectedWorkroomId,
  ]);

  // Real-time WebSocket subscriptions
  useEffect(() => {
    if (!activeMachineId) return;
    return client.subscribeEvent((frame) => {
      dispatchCoworkersEventFrame(frame, activeMachineId, {
        getSelectedWorkroomId: () => selectedWorkroomIdRef.current,
        seenMessageIdsByRoom: seenMessageIdsByRoomRef.current,
        markWorkroomsInitialized: (machineId) => {
          workroomsInitializedForMachineRef.current = machineId;
        },
        setCoworkers,
        setDraftJobs,
        onDraftJobCompleted: (coworker) => {
          onDraftJobCompletedRef.current?.(coworker);
        },
        setWorkrooms,
        setSelectedWorkroomDetail,
        setMessages,
        onWorkroomEpochAdvanced: applyEpochAdvanceIfNewer,
      });
    });
  }, [client, activeMachineId, applyEpochAdvanceIfNewer]);

  const handleWorkroomUpdated = useCallback(
    (updated: WorkroomSummary) => {
      workroomsInitializedForMachineRef.current = activeMachineId;
      runtimeMemoryCache.applyWorkroomUpdatedEvent(activeMachineId, updated);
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
        runtimeMemoryCache.applyWorkroomMessageEvent(
          activeMachineId,
          resp.message.room_id,
          resp.message
        );
        if (selectedWorkroomIdRef.current === resp.message.room_id) {
          setMessages((prev) => appendUniqueWorkroomMessage(prev, resp.message));
        }
      }
      if (resp.workroom) {
        const incoming = resp.workroom;
        workroomsInitializedForMachineRef.current = activeMachineId;
        runtimeMemoryCache.applyWorkroomUpdatedEvent(activeMachineId, incoming);
        setWorkrooms((prev) => {
          const existing = prev.find((r) => r.id === incoming.id);
          return mergeWorkroomInList(
            prev,
            mergePostMessageWorkroomSnapshot(existing, incoming)
          );
        });
        if (selectedWorkroomIdRef.current === incoming.id) {
          setSelectedWorkroomDetail((prev) =>
            mergePostMessageWorkroomSnapshot(prev, incoming)
          );
        }
      }
    },
    [activeMachineId]
  );

  const handleWorkroomCreated = useCallback(
    (resp: CreateWorkroomResponse) => {
      if (!resp.workroom) return;
      workroomsInitializedForMachineRef.current = activeMachineId;
      setWorkrooms((prev) => mergeWorkroomInList(prev, resp.workroom));
      setSelectedWorkroomDetail(resp.workroom);
      setSelectedWorkroomId(resp.workroom.id);
      if (resp.initial_message) {
        markRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.workroom.id,
          resp.initial_message.id
        );
      }
      const initMsgs = resp.initial_message ? [resp.initial_message] : [];
      setMessages(initMsgs);
      setHasMoreMessages(false);
      runtimeMemoryCache.setLastSelectedWorkroom(activeMachineId, resp.workroom.id);
      runtimeMemoryCache.setWorkroom({
        machineId: activeMachineId,
        roomId: resp.workroom.id,
        workroom: resp.workroom,
        messages: initMsgs,
        referencedMessagesById: {},
        hasMore: false,
        appliedEpochMsgId: resp.workroom.feed_epoch_msg_id ?? 0,
        appliedEpochCount: resp.workroom.feed_epoch_count ?? 0,
        historyExpanded: false,
      });
    },
    [activeMachineId]
  );

  const selectWorkroom = useCallback(
    (roomId: string) => {
      const prevRoomId = selectedWorkroomIdRef.current;
      if (roomId !== prevRoomId) {
        // Snapshot leaving room into RAM LRU cache before switching.
        const prevDetail = selectedWorkroomDetailRef.current;
        if (activeMachineId && prevRoomId && prevDetail && prevDetail.id === prevRoomId) {
          runtimeMemoryCache.setWorkroom({
            machineId: activeMachineId,
            roomId: prevRoomId,
            workroom: prevDetail,
            messages: messagesRef.current,
            referencedMessagesById: referencedMessagesRef.current,
            hasMore: hasMoreMessagesRef.current,
            appliedEpochMsgId: appliedEpochByRoomRef.current.get(prevRoomId) ?? 0,
            appliedEpochCount: appliedEpochCountByRoomRef.current.get(prevRoomId) ?? 0,
            historyExpanded: historyExpandedRef.current,
          });
        }
        loadRoomSeqRef.current += 1;
        loadMoreSeqRef.current += 1;
        setLoadingMoreMessages(false);
        setRoomActionErr("");

        const cached = activeMachineId
          ? runtimeMemoryCache.getWorkroom(activeMachineId, roomId)
          : undefined;
        if (cached) {
          // Cache hit: render in 0ms without clearing messages or flashing loadingRoom,
          // then silently catch up via `after_msg_id` delta sync.
          appliedEpochByRoomRef.current.set(roomId, cached.appliedEpochMsgId);
          appliedEpochCountByRoomRef.current.set(roomId, cached.appliedEpochCount);
          recordSeenMessages(roomId, cached.messages);
          setSelectedWorkroomDetail(cached.workroom);
          setMessages(cached.messages);
          setReferencedMessagesById(cached.referencedMessagesById);
          setHistoryExpanded(cached.historyExpanded);
          setHasMoreMessages(cached.hasMore);
          setLoadingRoom(false);
          nextRoomLoadHintRef.current = { roomId, silent: true, incremental: true };
        } else {
          setSelectedWorkroomDetail(null);
          setMessages([]);
          setReferencedMessagesById({});
          setHistoryExpanded(false);
          setHasMoreMessages(false);
          nextRoomLoadHintRef.current = null;
        }
      }
      if (activeMachineId) {
        runtimeMemoryCache.setLastSelectedWorkroom(activeMachineId, roomId);
      }
      setSelectedWorkroomId(roomId);
    },
    [activeMachineId, recordSeenMessages]
  );

  return {
    workrooms,
    coworkers,
    setCoworkers,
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
    messages,
    referencedMessagesById,
    historyExpanded,
    hasMoreMessages,
    loadingRoom,
    loadingMoreMessages,
    groupedWorkrooms,
    needsBossCount,
    untrustedCoworkerCount,
    loadAll,
    loadTemplatesOnDemand,
    loadWorkroomDetail,
    handleLoadMoreMessages,
    handleCollapseHistory,
    handleWorkroomUpdated,
    handleMessagePosted,
    handleWorkroomCreated,
    selectWorkroom,
  };
}
