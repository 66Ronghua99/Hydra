import type {
  CoworkerTemplate,
  WorkroomFeedFilter,
  WorkroomMemberStatusEvent,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  appendUniqueWorkroomMessage,
  applyMemberStatusToWorkroom,
  mergeWorkroomSummary,
  removeWorkroomMessage,
  replaceWorkroomMessage,
} from "../lib/workroomState.js";
import {
  DEFAULT_WORKROOM_FEED_FILTER,
  matchesWorkroomFeedFilter,
} from "../lib/workroomFeedFilter.js";
import { registerCacheClearer } from "./cacheLifecycle.js";

export const MAX_WORKROOM_CACHE_ENTRIES = 12;
export const MAX_WORKROOM_CACHED_MESSAGES = 200;

export interface WorkroomCacheEntry {
  machineId: string;
  roomId: string;
  filter?: WorkroomFeedFilter;
  workroom: WorkroomSummary;
  messages: WorkroomMessage[];
  referencedMessagesById: Record<number, WorkroomMessage>;
  hasMore: boolean;
  appliedEpochMsgId: number;
  appliedEpochCount: number;
  historyExpanded: boolean;
  updatedAt: number;
}

export function buildWorkroomCacheKey(
  machineId: string,
  roomId: string,
  filter: WorkroomFeedFilter = "all"
): string {
  return filter === "all" ? `${machineId}\0${roomId}` : `${machineId}\0${roomId}\0${filter}`;
}

function buildRoomFilterKey(machineId: string, roomId: string): string {
  return `${machineId}\0${roomId}`;
}

class WorkroomCacheStore {
  private readonly workrooms = new Map<string, WorkroomCacheEntry>();
  private readonly lastSelectedWorkroom = new Map<string, string>();
  private readonly roomFeedFilters = new Map<string, WorkroomFeedFilter>();
  private readonly coworkerTemplates = new Map<string, CoworkerTemplate[]>();

  getWorkroom(
    machineId: string,
    roomId: string,
    filter: WorkroomFeedFilter = "all"
  ): WorkroomCacheEntry | undefined {
    const key = buildWorkroomCacheKey(machineId, roomId, filter);
    const existing = this.workrooms.get(key);
    if (!existing) return undefined;
    this.workrooms.delete(key);
    this.workrooms.set(key, existing);
    return existing;
  }

  setWorkroom(
    entry: Omit<WorkroomCacheEntry, "updatedAt"> & { updatedAt?: number }
  ): WorkroomCacheEntry {
    const filter = entry.filter ?? "all";
    const key = buildWorkroomCacheKey(entry.machineId, entry.roomId, filter);
    let msgs = entry.messages;
    let hasMore = entry.hasMore;
    if (msgs.length > MAX_WORKROOM_CACHED_MESSAGES) {
      msgs = msgs.slice(msgs.length - MAX_WORKROOM_CACHED_MESSAGES);
      hasMore = true;
    }
    const normalized: WorkroomCacheEntry = {
      ...entry,
      filter,
      messages: msgs,
      hasMore,
      updatedAt: entry.updatedAt ?? Date.now(),
    };
    this.workrooms.delete(key);
    this.workrooms.set(key, normalized);
    while (this.workrooms.size > MAX_WORKROOM_CACHE_ENTRIES) {
      const oldest = this.workrooms.keys().next();
      if (oldest.done) break;
      this.workrooms.delete(oldest.value);
    }
    return normalized;
  }

  deleteWorkroom(machineId: string, roomId: string): void {
    for (const [key, entry] of Array.from(this.workrooms.entries())) {
      if (entry.machineId === machineId && entry.roomId === roomId) {
        this.workrooms.delete(key);
      }
    }
    this.roomFeedFilters.delete(buildRoomFilterKey(machineId, roomId));
    if (this.lastSelectedWorkroom.get(machineId) === roomId) {
      this.lastSelectedWorkroom.delete(machineId);
    }
  }

  getRoomFeedFilter(machineId: string, roomId: string): WorkroomFeedFilter {
    if (!machineId || !roomId) return DEFAULT_WORKROOM_FEED_FILTER;
    return this.roomFeedFilters.get(buildRoomFilterKey(machineId, roomId)) ?? DEFAULT_WORKROOM_FEED_FILTER;
  }

  setRoomFeedFilter(machineId: string, roomId: string, filter: WorkroomFeedFilter): void {
    if (!machineId || !roomId) return;
    this.roomFeedFilters.set(buildRoomFilterKey(machineId, roomId), filter);
  }

  applyWorkroomMessageEvent(machineId: string, roomId: string, msg: WorkroomMessage): void {
    const now = Date.now();
    for (const existing of this.workrooms.values()) {
      if (existing.machineId !== machineId || existing.roomId !== roomId) continue;
      const entryFilter = existing.filter ?? "all";
      if (!matchesWorkroomFeedFilter(msg, entryFilter)) continue;
      let nextMsgs = appendUniqueWorkroomMessage(existing.messages, msg);
      let hasMore = existing.hasMore;
      if (nextMsgs.length > MAX_WORKROOM_CACHED_MESSAGES) {
        nextMsgs = nextMsgs.slice(nextMsgs.length - MAX_WORKROOM_CACHED_MESSAGES);
        hasMore = true;
      }
      existing.messages = nextMsgs;
      existing.hasMore = hasMore;
      existing.updatedAt = now;
    }
  }

  applyWorkroomMessageUpdatedEvent(machineId: string, roomId: string, msg: WorkroomMessage): void {
    const now = Date.now();
    for (const existing of this.workrooms.values()) {
      if (existing.machineId !== machineId || existing.roomId !== roomId) continue;
      const entryFilter = existing.filter ?? "all";
      existing.messages = matchesWorkroomFeedFilter(msg, entryFilter)
        ? replaceWorkroomMessage(existing.messages, msg)
        : removeWorkroomMessage(existing.messages, msg.id);
      if (existing.referencedMessagesById[msg.id]) {
        existing.referencedMessagesById = {
          ...existing.referencedMessagesById,
          [msg.id]: msg,
        };
      }
      existing.updatedAt = now;
    }
  }

  applyWorkroomMessageDeletedEvent(machineId: string, roomId: string, messageId: number): void {
    const now = Date.now();
    for (const existing of this.workrooms.values()) {
      if (existing.machineId !== machineId || existing.roomId !== roomId) continue;
      existing.messages = removeWorkroomMessage(existing.messages, messageId);
      if (existing.referencedMessagesById[messageId]) {
        const nextRefs = { ...existing.referencedMessagesById };
        delete nextRefs[messageId];
        existing.referencedMessagesById = nextRefs;
      }
      existing.updatedAt = now;
    }
  }

  applyWorkroomUpdatedEvent(machineId: string, updated: WorkroomSummary): void {
    const now = Date.now();
    for (const existing of this.workrooms.values()) {
      if (existing.machineId !== machineId || existing.roomId !== updated.id) continue;
      const merged = mergeWorkroomSummary(existing.workroom, updated);
      const nextEpochMsgId = merged.feed_epoch_msg_id ?? 0;
      const nextEpochCount = merged.feed_epoch_count ?? 0;
      const epochAdvanced =
        nextEpochMsgId > existing.appliedEpochMsgId ||
        nextEpochCount > existing.appliedEpochCount;
      existing.workroom = merged;
      if (epochAdvanced) {
        existing.appliedEpochMsgId = Math.max(existing.appliedEpochMsgId, nextEpochMsgId);
        existing.appliedEpochCount = Math.max(existing.appliedEpochCount, nextEpochCount);
        existing.messages =
          nextEpochMsgId > 0
            ? existing.messages.filter((m) => m.id > nextEpochMsgId)
            : [];
        existing.historyExpanded = false;
        existing.hasMore = false;
      }
      existing.updatedAt = now;
    }
  }

  applyWorkroomMemberStatusEvent(machineId: string, ev: WorkroomMemberStatusEvent): void {
    const now = Date.now();
    for (const existing of this.workrooms.values()) {
      if (existing.machineId !== machineId || existing.roomId !== ev.room_id) continue;
      existing.workroom = applyMemberStatusToWorkroom(existing.workroom, ev);
      existing.updatedAt = now;
    }
  }

  get workroomCacheSize(): number {
    return this.workrooms.size;
  }

  getLastSelectedWorkroom(machineId: string): string | null {
    return this.lastSelectedWorkroom.get(machineId) ?? null;
  }

  setLastSelectedWorkroom(machineId: string, roomId: string | null): void {
    if (!machineId) return;
    if (!roomId) {
      this.lastSelectedWorkroom.delete(machineId);
    } else {
      this.lastSelectedWorkroom.set(machineId, roomId);
    }
  }

  get lastSelectedWorkroomSize(): number {
    return this.lastSelectedWorkroom.size;
  }

  getCoworkerTemplates(machineId: string): CoworkerTemplate[] | undefined {
    return this.coworkerTemplates.get(machineId);
  }

  setCoworkerTemplates(machineId: string, templates: CoworkerTemplate[]): void {
    if (!machineId) return;
    this.coworkerTemplates.set(machineId, templates);
  }

  get coworkerTemplatesCacheSize(): number {
    return this.coworkerTemplates.size;
  }

  clearMachine(machineId: string): void {
    for (const [key, entry] of Array.from(this.workrooms.entries())) {
      if (entry.machineId === machineId) {
        this.workrooms.delete(key);
      }
    }
    const prefix = `${machineId}\0`;
    for (const key of Array.from(this.roomFeedFilters.keys())) {
      if (key.startsWith(prefix)) {
        this.roomFeedFilters.delete(key);
      }
    }
    this.lastSelectedWorkroom.delete(machineId);
    this.coworkerTemplates.delete(machineId);
  }

  pruneMachines(validMachineIds: ReadonlySet<string>): void {
    for (const [key, entry] of Array.from(this.workrooms.entries())) {
      if (!validMachineIds.has(entry.machineId)) {
        this.workrooms.delete(key);
      }
    }
    for (const key of Array.from(this.roomFeedFilters.keys())) {
      const mid = key.split("\0", 1)[0] ?? "";
      if (!validMachineIds.has(mid)) {
        this.roomFeedFilters.delete(key);
      }
    }
    for (const mid of Array.from(this.lastSelectedWorkroom.keys())) {
      if (!validMachineIds.has(mid)) {
        this.lastSelectedWorkroom.delete(mid);
      }
    }
    for (const mid of Array.from(this.coworkerTemplates.keys())) {
      if (!validMachineIds.has(mid)) {
        this.coworkerTemplates.delete(mid);
      }
    }
  }

  clearAll(): void {
    this.workrooms.clear();
    this.roomFeedFilters.clear();
    this.lastSelectedWorkroom.clear();
    this.coworkerTemplates.clear();
  }
}

export const workroomCache = new WorkroomCacheStore();

registerCacheClearer({
  clearMachine: (machineId) => workroomCache.clearMachine(machineId),
  pruneMachines: (validIds) => workroomCache.pruneMachines(validIds),
  clearAll: () => workroomCache.clearAll(),
});
