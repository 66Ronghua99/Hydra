import type { ContentMessage } from "@hydra/protocol";
import { registerCacheClearer } from "./cacheLifecycle.js";

export const MAX_SESSION_CACHE_ENTRIES = 16;
export const MAX_SESSION_CACHED_MESSAGES = 200;

export interface SessionMessagesCacheEntry {
  machineId: string;
  sessionKey: string;
  messages: ContentMessage[];
  updatedAt: number;
}

export function extractMachineIdFromSessionKey(sessionKey: string): string {
  const idx = sessionKey.indexOf(":");
  return idx > 0 ? sessionKey.slice(0, idx) : "";
}

class SessionMessagesCacheStore {
  private readonly sessions = new Map<string, SessionMessagesCacheEntry>();

  getSessionMessages(sessionKey: string): SessionMessagesCacheEntry | undefined {
    const existing = this.sessions.get(sessionKey);
    if (!existing) return undefined;
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, existing);
    return existing;
  }

  setSessionMessages(
    sessionKey: string,
    messages: ContentMessage[],
    machineId = extractMachineIdFromSessionKey(sessionKey)
  ): SessionMessagesCacheEntry {
    const bounded =
      messages.length > MAX_SESSION_CACHED_MESSAGES
        ? messages.slice(messages.length - MAX_SESSION_CACHED_MESSAGES)
        : messages;
    const entry: SessionMessagesCacheEntry = {
      machineId,
      sessionKey,
      messages: bounded,
      updatedAt: Date.now(),
    };
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, entry);
    while (this.sessions.size > MAX_SESSION_CACHE_ENTRIES) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    return entry;
  }

  deleteSessionMessages(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  get sessionCacheSize(): number {
    return this.sessions.size;
  }

  clearMachine(machineId: string): void {
    for (const [key, entry] of Array.from(this.sessions.entries())) {
      if (entry.machineId === machineId) {
        this.sessions.delete(key);
      }
    }
  }

  pruneMachines(validMachineIds: ReadonlySet<string>): void {
    for (const [key, entry] of Array.from(this.sessions.entries())) {
      if (!validMachineIds.has(entry.machineId)) {
        this.sessions.delete(key);
      }
    }
  }

  clearAll(): void {
    this.sessions.clear();
  }
}

export const sessionMessagesCache = new SessionMessagesCacheStore();

registerCacheClearer({
  clearMachine: (machineId) => sessionMessagesCache.clearMachine(machineId),
  pruneMachines: (validIds) => sessionMessagesCache.pruneMachines(validIds),
  clearAll: () => sessionMessagesCache.clearAll(),
});
