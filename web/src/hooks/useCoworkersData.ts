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
  onWorkroomEpochAdvanced?: (roomId: string, nextEpochMsgId: number) => void;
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
    handlers.setWorkrooms((prev) => mergeWorkroomInList(prev, updatedRoom));
    if (handlers.getSelectedWorkroomId() === updatedRoom.id) {
      handlers.setSelectedWorkroomDetail((prev) =>
        prev && prev.id === updatedRoom.id ? mergeWorkroomSummary(prev, updatedRoom) : updatedRoom
      );
      if ((updatedRoom.feed_epoch_msg_id ?? 0) > 0) {
        handlers.onWorkroomEpochAdvanced?.(updatedRoom.id, updatedRoom.feed_epoch_msg_id!);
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
  try {
    const [roomsResp, rosterResp] = await Promise.all([
      client.listWorkrooms(activeMachineId, { include_archived: true }),
      client.listCoworkers(activeMachineId, { include_templates: true }),
    ]);
    if (refs.unmountedRef.current || refs.loadAllSeqRef.current !== seq) return;
    if (roomsResp.error) {
      setError(roomsResp.error.message);
    } else if (roomsResp.payload) {
      const nextRooms = roomsResp.payload.workrooms ?? [];
      refs.workroomsInitializedForMachineRef.current = activeMachineId;
      setWorkrooms(nextRooms);
      setSelectedWorkroomId((prev) => pickDefaultWorkroomId(prev, nextRooms));
    }
    if (!rosterResp.error && rosterResp.payload) {
      setCoworkers(rosterResp.payload.coworkers ?? []);
      if (rosterResp.payload.templates) {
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
  getMessages?: () => ReadonlyArray<WorkroomMessage>;
  getAppliedEpochMsgId?: (roomId: string) => number;
  setAppliedEpochMsgId?: (roomId: string, epochMsgId: number) => void;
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
    getMessages,
    getAppliedEpochMsgId,
    setAppliedEpochMsgId,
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
  const hasExistingSameRoomMessages = (getMessages?.() ?? []).some(
    (m) => m.room_id === roomId
  );
  if (!silent && !hasExistingSameRoomMessages) {
    setLoadingRoom(true);
  }
  if (!silent) {
    setRoomActionErr("");
  }
  try {
    const resp = await client.getWorkroom(activeMachineId, { room_id: roomId, limit: 80 });
    if (
      refs.unmountedRef.current ||
      refs.loadRoomSeqRef.current !== seq ||
      refs.selectedWorkroomIdRef.current !== roomId
    ) {
      return;
    }
    if (resp.error) {
      if (!silent) {
        setRoomActionErr(resp.error.message);
      }
    } else if (resp.payload) {
      const loadedMsgs = resp.payload.messages ?? [];
      const loadedRoom = resp.payload.workroom;
      const nextEpoch = loadedRoom.feed_epoch_msg_id ?? 0;
      const prevEpoch = getAppliedEpochMsgId?.(roomId) ?? 0;
      const epochAdvanced = nextEpoch > prevEpoch;
      setAppliedEpochMsgId?.(roomId, Math.max(prevEpoch, nextEpoch));

      recordSeenMessages(roomId, loadedMsgs);
      refs.workroomsInitializedForMachineRef.current = activeMachineId;
      setSelectedWorkroomDetail(loadedRoom);
      if (resp.payload.referenced_messages && resp.payload.referenced_messages.length > 0) {
        setReferencedMessagesById?.((prev) =>
          mergeReferencedMessages(prev, resp.payload!.referenced_messages)
        );
      }

      const prevSameRoom = (getMessages?.() ?? []).filter((m) => m.room_id === roomId);
      if (epochAdvanced) {
        // New Refresh All epoch occurred (locally or while disconnected): switch atomically to new cycle.
        setHistoryExpanded?.(false);
        setMessages((prev) =>
          mergeWorkroomMessages(
            prev.filter((m) => m.room_id === roomId && m.id > nextEpoch),
            loadedMsgs
          )
        );
        setHasMoreMessages(Boolean(resp.payload.has_more));
      } else {
        setMessages((prev) =>
          mergeWorkroomMessages(
            prev.filter((m) => m.room_id === roomId),
            loadedMsgs
          )
        );
        setHasMoreMessages((prevHasMore) =>
          computeMergedHasMore(
            prevSameRoom,
            loadedMsgs,
            prevHasMore,
            Boolean(resp.payload!.has_more)
          )
        );
      }
      setWorkrooms((prev) => mergeWorkroomInList(prev, loadedRoom));
    }
  } catch (e: unknown) {
    if (
      refs.unmountedRef.current ||
      refs.loadRoomSeqRef.current !== seq ||
      refs.selectedWorkroomIdRef.current !== roomId
    ) {
      return;
    }
    if (!silent) {
      setRoomActionErr(e instanceof Error ? e.message : "Failed to load workroom");
    }
  } finally {
    if (
      !refs.unmountedRef.current &&
      refs.loadRoomSeqRef.current === seq &&
      refs.selectedWorkroomIdRef.current === roomId
    ) {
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
  initialWorkrooms,
  initialCoworkers,
  initialSelectedWorkroomId,
  initialMessages,
}: UseCoworkersDataOptions) {
  const [workrooms, setWorkrooms] = useState<WorkroomSummary[]>(initialWorkrooms ?? []);
  const [coworkers, setCoworkers] = useState<CoworkerSummary[]>(initialCoworkers ?? []);
  const [templates, setTemplates] = useState<CoworkerTemplate[]>([]);
  const [draftJobs, setDraftJobs] = useState<CoworkerDraftJob[]>([]);
  const [loading, setLoading] = useState(
    initialWorkrooms === undefined && initialCoworkers === undefined
  );
  const [error, setError] = useState("");
  const [roomActionErr, setRoomActionErr] = useState("");

  const [selectedWorkroomId, setSelectedWorkroomId] = useState<string | null>(
    () => initialSelectedWorkroomId ?? initialWorkrooms?.[0]?.id ?? null
  );
  const [selectedWorkroomDetail, setSelectedWorkroomDetail] = useState<WorkroomSummary | null>(
    () => {
      const targetId = initialSelectedWorkroomId ?? initialWorkrooms?.[0]?.id;
      return initialWorkrooms?.find((r) => r.id === targetId) ?? null;
    }
  );
  const [messages, setMessages] = useState<WorkroomMessage[]>(initialMessages ?? []);
  const [referencedMessagesById, setReferencedMessagesById] = useState<
    Record<number, WorkroomMessage>
  >({});
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingRoom, setLoadingRoom] = useState(false);
  const [loadingMoreMessages, setLoadingMoreMessages] = useState(false);

  const onNeedsBossCountChangeRef = useRef(onNeedsBossCountChange);
  onNeedsBossCountChangeRef.current = onNeedsBossCountChange;
  const onDraftJobCompletedRef = useRef(onDraftJobCompleted);
  onDraftJobCompletedRef.current = onDraftJobCompleted;
  const selectedWorkroomIdRef = useRef(selectedWorkroomId);
  selectedWorkroomIdRef.current = selectedWorkroomId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const appliedEpochByRoomRef = useRef<Map<string, number>>(
    (() => {
      const map = new Map<string, number>();
      if (initialWorkrooms) {
        for (const r of initialWorkrooms) {
          if ((r.feed_epoch_msg_id ?? 0) > 0) {
            map.set(r.id, r.feed_epoch_msg_id!);
          }
        }
      }
      return map;
    })()
  );
  const prevSnapshotSyncGenRef = useRef(syncGeneration);
  const prevRoomSyncGenRef = useRef(syncGeneration);
  const unmountedRef = useRef(false);
  const loadAllSeqRef = useRef(0);
  const loadRoomSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
  const workroomsInitializedForMachineRef = useRef<string | null>(
    initialWorkrooms !== undefined ? activeMachineId : null
  );
  const seenMessageIdsByRoomRef = useRef<Map<string, Set<number>>>(
    (() => {
      const map = new Map<string, Set<number>>();
      if (initialMessages) {
        for (const msg of initialMessages) {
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

  const loadAll = useCallback(async () => {
    await fetchCoworkersSnapshot({
      client,
      activeMachineId,
      isOnline,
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
  }, [client, activeMachineId, isOnline]);

  const applyEpochAdvanceIfNewer = useCallback((roomId: string, nextEpochMsgId: number) => {
    const prevEpoch = appliedEpochByRoomRef.current.get(roomId) ?? 0;
    if (nextEpochMsgId <= prevEpoch) return;
    appliedEpochByRoomRef.current.set(roomId, nextEpochMsgId);
    if (selectedWorkroomIdRef.current === roomId) {
      setMessages((prev) => prev.filter((m) => m.id > nextEpochMsgId));
      setHistoryExpanded(false);
      setHasMoreMessages(false);
    }
  }, []);

  const loadWorkroomDetail = useCallback(
    async (roomId: string, opts?: LoadWorkroomDetailOptions) => {
      await fetchWorkroomDetail({
        client,
        activeMachineId,
        isOnline,
        roomId,
        silent: opts?.silent,
        getMessages: () => messagesRef.current,
        getAppliedEpochMsgId: (id) => appliedEpochByRoomRef.current.get(id) ?? 0,
        setAppliedEpochMsgId: (id, epochId) => {
          appliedEpochByRoomRef.current.set(id, epochId);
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
    void loadWorkroomDetail(selectedWorkroomId!, {
      silent: action === "silent_reload",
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
      setWorkrooms((prev) => mergeWorkroomInList(prev, updated));
      if (selectedWorkroomIdRef.current === updated.id) {
        setSelectedWorkroomDetail((prev) =>
          prev && prev.id === updated.id ? mergeWorkroomSummary(prev, updated) : updated
        );
        if ((updated.feed_epoch_msg_id ?? 0) > 0) {
          applyEpochAdvanceIfNewer(updated.id, updated.feed_epoch_msg_id!);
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
        if (selectedWorkroomIdRef.current === resp.message.room_id) {
          setMessages((prev) => appendUniqueWorkroomMessage(prev, resp.message));
        }
      }
      if (resp.workroom) {
        const incoming = resp.workroom;
        workroomsInitializedForMachineRef.current = activeMachineId;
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
      setMessages(resp.initial_message ? [resp.initial_message] : []);
      setHasMoreMessages(false);
    },
    [activeMachineId]
  );

  const selectWorkroom = useCallback((roomId: string) => {
    if (roomId !== selectedWorkroomIdRef.current) {
      loadRoomSeqRef.current += 1;
      loadMoreSeqRef.current += 1;
      setSelectedWorkroomDetail(null);
      setMessages([]);
      setReferencedMessagesById({});
      setHistoryExpanded(false);
      setHasMoreMessages(false);
      setLoadingMoreMessages(false);
      setRoomActionErr("");
    }
    setSelectedWorkroomId(roomId);
  }, []);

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
    loadWorkroomDetail,
    handleLoadMoreMessages,
    handleCollapseHistory,
    handleWorkroomUpdated,
    handleMessagePosted,
    handleWorkroomCreated,
    selectWorkroom,
  };
}
