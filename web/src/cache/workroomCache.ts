import type {
  CoworkerTemplate,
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
import { registerCacheClearer } from "./cacheLifecycle.js";

export const MAX_WORKROOM_CACHE_ENTRIES = 12;
export const MAX_WORKROOM_CACHED_MESSAGES = 200;

export interface WorkroomCacheEntry {
  machineId: string;
  roomId: string;
  workroom: WorkroomSummary;
  messages: WorkroomMessage[];
  referencedMessagesById: Record<number, WorkroomMessage>;
  hasMore: boolean;
  appliedEpochMsgId: number;
  appliedEpochCount: number;
  historyExpanded: boolean;
  updatedAt: number;
}

export function buildWorkroomCacheKey(machineId: string, roomId: string): string {
  return `${machineId}\0${roomId}`;
}

class WorkroomCacheStore {
  private readonly workrooms = new Map<string, WorkroomCacheEntry>();
  private readonly lastSelectedWorkroom = new Map<string, string>();
  private readonly coworkerTemplates = new Map<string, CoworkerTemplate[]>();

  getWorkroom(machineId: string, roomId: string): WorkroomCacheEntry | undefined {
    const key = buildWorkroomCacheKey(machineId, roomId);
    const existing = this.workrooms.get(key);
    if (!existing) return undefined;
    this.workrooms.delete(key);
    this.workrooms.set(key, existing);
    return existing;
  }

  setWorkroom(
    entry: Omit<WorkroomCacheEntry, "updatedAt"> & { updatedAt?: number }
  ): WorkroomCacheEntry {
    const key = buildWorkroomCacheKey(entry.machineId, entry.roomId);
    let msgs = entry.messages;
    let hasMore = entry.hasMore;
    if (msgs.length > MAX_WORKROOM_CACHED_MESSAGES) {
      msgs = msgs.slice(msgs.length - MAX_WORKROOM_CACHED_MESSAGES);
      hasMore = true;
    }
    const normalized: WorkroomCacheEntry = {
      ...entry,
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
    this.workrooms.delete(buildWorkroomCacheKey(machineId, roomId));
  }

  applyWorkroomMessageEvent(machineId: string, roomId: string, msg: WorkroomMessage): void {
    const key = buildWorkroomCacheKey(machineId, roomId);
    const existing = this.workrooms.get(key);
    if (!existing) return;
    let nextMsgs = appendUniqueWorkroomMessage(existing.messages, msg);
    let hasMore = existing.hasMore;
    if (nextMsgs.length > MAX_WORKROOM_CACHED_MESSAGES) {
      nextMsgs = nextMsgs.slice(nextMsgs.length - MAX_WORKROOM_CACHED_MESSAGES);
      hasMore = true;
    }
    existing.messages = nextMsgs;
    existing.hasMore = hasMore;
    existing.updatedAt = Date.now();
  }

  applyWorkroomMessageUpdatedEvent(machineId: string, roomId: string, msg: WorkroomMessage): void {
    const key = buildWorkroomCacheKey(machineId, roomId);
    const existing = this.workrooms.get(key);
    if (!existing) return;
    existing.messages = replaceWorkroomMessage(existing.messages, msg);
    if (existing.referencedMessagesById[msg.id]) {
      existing.referencedMessagesById = {
        ...existing.referencedMessagesById,
        [msg.id]: msg,
      };
    }
    existing.updatedAt = Date.now();
  }

  applyWorkroomMessageDeletedEvent(machineId: string, roomId: string, messageId: number): void {
    const key = buildWorkroomCacheKey(machineId, roomId);
    const existing = this.workrooms.get(key);
    if (!existing) return;
    existing.messages = removeWorkroomMessage(existing.messages, messageId);
    if (existing.referencedMessagesById[messageId]) {
      const nextRefs = { ...existing.referencedMessagesById };
      delete nextRefs[messageId];
      existing.referencedMessagesById = nextRefs;
    }
    existing.updatedAt = Date.now();
  }

  applyWorkroomUpdatedEvent(machineId: string, updated: WorkroomSummary): void {
    const key = buildWorkroomCacheKey(machineId, updated.id);
    const existing = this.workrooms.get(key);
    if (!existing) return;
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
    existing.updatedAt = Date.now();
  }

  applyWorkroomMemberStatusEvent(machineId: string, ev: WorkroomMemberStatusEvent): void {
    const key = buildWorkroomCacheKey(machineId, ev.room_id);
    const existing = this.workrooms.get(key);
    if (!existing) return;
    existing.workroom = applyMemberStatusToWorkroom(existing.workroom, ev);
    existing.updatedAt = Date.now();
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
    this.lastSelectedWorkroom.delete(machineId);
    this.coworkerTemplates.delete(machineId);
  }

  pruneMachines(validMachineIds: ReadonlySet<string>): void {
    for (const [key, entry] of Array.from(this.workrooms.entries())) {
      if (!validMachineIds.has(entry.machineId)) {
        this.workrooms.delete(key);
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
