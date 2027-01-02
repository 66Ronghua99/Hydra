import type {
  CoworkerDraftJob,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { groupWorkroomsByAttention } from "../components/coworkers/coworkerUtils.js";
import { isCacheEpochCurrent, type CacheClearEpochSnapshot } from "../cache/cacheLifecycle.js";
import { workroomCache } from "../cache/workroomCache.js";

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
    ordered.paused[0]?.id ??
    ordered.archived[0]?.id ??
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

export interface WorkroomSnapshotCacheInput {
  machineId: string;
  roomId: string | null;
  filter?: WorkroomFeedFilter;
  workroom: WorkroomSummary | null;
  messages: WorkroomMessage[];
  referencedMessagesById?: Record<number, WorkroomMessage>;
  hasMore?: boolean;
  appliedEpochMsgId?: number;
  appliedEpochCount?: number;
  historyExpanded?: boolean;
  cacheEpoch?: CacheClearEpochSnapshot;
}

/**
 * Persists a workroom snapshot into the RAM-only cache while guarding against
 * mismatched room/detail pairs and stale clear epochs after logout/401/revoke ([C2-1]).
 */
export function saveWorkroomSnapshotToCache(input: WorkroomSnapshotCacheInput): boolean {
  const {
    machineId,
    roomId,
    filter = "all",
    workroom,
    messages,
    referencedMessagesById = {},
    hasMore = false,
    appliedEpochMsgId = workroom?.feed_epoch_msg_id ?? 0,
    appliedEpochCount = workroom?.feed_epoch_count ?? 0,
    historyExpanded = false,
    cacheEpoch,
  } = input;
  if (!machineId || !roomId || !workroom || workroom.id !== roomId) {
    return false;
  }
  if (cacheEpoch && !isCacheEpochCurrent(machineId, cacheEpoch)) {
    return false;
  }
  workroomCache.setWorkroom({
    machineId,
    roomId,
    filter,
    workroom,
    messages,
    referencedMessagesById,
    hasMore,
    appliedEpochMsgId,
    appliedEpochCount,
    historyExpanded,
  });
  return true;
}
