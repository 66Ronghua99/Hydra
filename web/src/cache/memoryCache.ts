import type {
  ContentMessage,
  CoworkerTemplate,
  FileContentResponse,
  WorkroomMemberStatusEvent,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  appendUniqueWorkroomMessage,
  applyMemberStatusToWorkroom,
  mergeWorkroomSummary,
} from "../components/coworkers/coworkersState.js";
import {
  createMediaPreviewBlob,
  type MediaPreviewKind,
} from "../utils/mediaPreview.js";

export const MAX_FILE_CACHE_ENTRIES = 16;
export const MAX_FILE_CACHE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_WORKROOM_CACHE_ENTRIES = 12;
export const MAX_WORKROOM_CACHED_MESSAGES = 200;
export const MAX_SESSION_CACHE_ENTRIES = 16;
export const MAX_SESSION_CACHED_MESSAGES = 200;

export interface FileCacheEntry {
  machineId: string;
  data: FileContentResponse;
  etag?: string;
  blobUrl?: string;
  blobKind?: MediaPreviewKind;
  byteSize: number;
  cachedAt: number;
}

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

export interface SessionMessagesCacheEntry {
  machineId: string;
  sessionKey: string;
  messages: ContentMessage[];
  updatedAt: number;
}

type URLRevokeApi = Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;

function defaultUrlApi(): URLRevokeApi | null {
  if (
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    return URL;
  }
  return null;
}

export function buildWorkroomCacheKey(machineId: string, roomId: string): string {
  return `${machineId}\0${roomId}`;
}

export function extractMachineIdFromSessionKey(sessionKey: string): string {
  const idx = sessionKey.indexOf(":");
  return idx > 0 ? sessionKey.slice(0, idx) : "";
}

export function estimateFileCacheByteSize(data: FileContentResponse, blobSize?: number): number {
  if (typeof blobSize === "number" && Number.isFinite(blobSize) && blobSize >= 0) {
    return Math.max(blobSize, data.content ? data.content.length * 2 : 0);
  }
  const reported = typeof data.size === "number" && Number.isFinite(data.size) && data.size >= 0
    ? data.size
    : 0;
  const contentBytes = data.content
    ? data.encoding === "base64"
      ? Math.ceil((data.content.length * 3) / 4) + data.content.length
      : data.content.length * 2
    : 0;
  return Math.max(reported, contentBytes, 1);
}

export interface CacheClearEpochSnapshot {
  global: number;
  machine: number;
}

/**
 * Returns true for security/not-found errors that must never be negatively cached
 * and must immediately evict any previously cached copy + revoke its blob URL.
 * Includes `ERR_UNAUTHORIZED` because HydraClient maps Hub HTTP 401/403 to it.
 */
export function isEvictingFileErrorCode(code: string | undefined): boolean {
  return (
    code === "ERR_PATH_FORBIDDEN" ||
    code === "ERR_NOT_FOUND" ||
    code === "ERR_UNAUTHORIZED"
  );
}

class RuntimeMemoryCacheStore {
  // All structures below live strictly in JS heap (RAM-only). Never persisted to storage.
  private readonly files = new Map<string, FileCacheEntry>();
  private totalFileBytes = 0;

  // Monotonic clear epochs prevent unmount cleanups or in-flight RPC responses from
  // resurrecting stale entries after logout / 401 / machine revocation ([C2-1]).
  private globalClearEpoch = 0;
  private readonly machineClearEpochs = new Map<string, number>();

  // Ref-counted blob URL ownership so mounted / keep-alive views never observe a
  // revoked blob URL mid-render, while logout / 401 / machine revoke force-revokes all.
  private readonly blobRefCounts = new Map<string, number>();
  private readonly blobMachineByUrl = new Map<string, string>();
  private readonly pendingRevokeBlobUrls = new Set<string>();

  private readonly workrooms = new Map<string, WorkroomCacheEntry>();
  private readonly sessions = new Map<string, SessionMessagesCacheEntry>();
  private readonly lastSelectedWorkroom = new Map<string, string>();
  private readonly coworkerTemplates = new Map<string, CoworkerTemplate[]>();

  captureEpoch(machineId?: string): CacheClearEpochSnapshot {
    if (machineId && !this.machineClearEpochs.has(machineId)) {
      // Register machine so pruneMachines() invalidates in-flight RPCs even before first cache write.
      this.machineClearEpochs.set(machineId, 0);
    }
    return {
      global: this.globalClearEpoch,
      machine: machineId ? (this.machineClearEpochs.get(machineId) ?? 0) : 0,
    };
  }

  isEpochCurrent(machineId: string | undefined, snapshot: CacheClearEpochSnapshot): boolean {
    if (this.globalClearEpoch !== snapshot.global) {
      return false;
    }
    if (machineId && (this.machineClearEpochs.get(machineId) ?? 0) !== snapshot.machine) {
      return false;
    }
    return true;
  }

  private safeRevoke(url: string, api?: URLRevokeApi | null): void {
    const resolved = api ?? defaultUrlApi();
    try {
      resolved?.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors in non-browser or already-revoked environments.
    }
    this.blobRefCounts.delete(url);
    this.blobMachineByUrl.delete(url);
    this.pendingRevokeBlobUrls.delete(url);
  }

  private retireBlobUrl(url: string | undefined, api?: URLRevokeApi | null): void {
    if (!url) return;
    const refs = this.blobRefCounts.get(url) ?? 0;
    if (refs <= 0) {
      this.safeRevoke(url, api);
    } else {
      this.pendingRevokeBlobUrls.add(url);
    }
  }

  private isEntryPinned(entry: FileCacheEntry): boolean {
    return Boolean(entry.blobUrl && (this.blobRefCounts.get(entry.blobUrl) ?? 0) > 0);
  }

  private evictFileKeyInternal(key: string, forceRevoke: boolean, api?: URLRevokeApi | null): void {
    const existing = this.files.get(key);
    if (!existing) return;
    this.files.delete(key);
    this.totalFileBytes = Math.max(0, this.totalFileBytes - existing.byteSize);
    if (existing.blobUrl) {
      if (forceRevoke) {
        this.safeRevoke(existing.blobUrl, api);
      } else {
        this.retireBlobUrl(existing.blobUrl, api);
      }
    }
  }

  private enforceFileLimits(api?: URLRevokeApi | null): void {
    while (
      this.files.size > MAX_FILE_CACHE_ENTRIES ||
      (this.totalFileBytes > MAX_FILE_CACHE_BYTES && this.files.size > 1)
    ) {
      // Prefer evicting the oldest unpinned entry first so active/kept-alive views keep their blobs.
      let victimKey: string | null = null;
      for (const [k, entry] of this.files) {
        if (!this.isEntryPinned(entry)) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === null) {
        // Every entry is pinned; evict oldest from LRU map but defer actual revoke until unpinned.
        const first = this.files.keys().next();
        if (first.done) break;
        victimKey = first.value;
      }
      this.evictFileKeyInternal(victimKey, false, api);
    }
    // Single-entry hard byte guard (> 32 MiB single entry should never stay cached)
    if (this.files.size === 1 && this.totalFileBytes > MAX_FILE_CACHE_BYTES) {
      const only = this.files.keys().next();
      if (!only.done) {
        this.evictFileKeyInternal(only.value, false, api);
      }
    }
  }

  // -------------------- File Read Cache --------------------

  getFile(key: string): FileCacheEntry | undefined {
    const existing = this.files.get(key);
    if (!existing) return undefined;
    // Touch LRU position (most-recently-used at end of Map).
    this.files.delete(key);
    this.files.set(key, existing);
    return existing;
  }

  setFile(
    key: string,
    input: {
      machineId: string;
      data: FileContentResponse;
      etag?: string;
      blobUrl?: string;
      blobKind?: MediaPreviewKind;
      byteSize?: number;
      cachedAt?: number;
    },
    api?: URLRevokeApi | null
  ): FileCacheEntry {
    const prev = this.files.get(key);
    if (prev) {
      this.files.delete(key);
      this.totalFileBytes = Math.max(0, this.totalFileBytes - prev.byteSize);
      if (prev.blobUrl && prev.blobUrl !== input.blobUrl) {
        this.retireBlobUrl(prev.blobUrl, api);
      }
    }
    const byteSize = input.byteSize ?? estimateFileCacheByteSize(input.data);
    const entry: FileCacheEntry = {
      machineId: input.machineId,
      data: input.data,
      etag: input.etag,
      blobUrl: input.blobUrl,
      blobKind: input.blobKind,
      byteSize,
      cachedAt: input.cachedAt ?? Date.now(),
    };
    if (entry.blobUrl) {
      this.blobMachineByUrl.set(entry.blobUrl, entry.machineId);
      this.pendingRevokeBlobUrls.delete(entry.blobUrl);
    }
    this.files.set(key, entry);
    this.totalFileBytes += byteSize;
    this.enforceFileLimits(api);
    return entry;
  }

  evictFile(key: string, api?: URLRevokeApi | null): void {
    this.evictFileKeyInternal(key, false, api);
  }

  evictFilesByPrefix(prefix: string, api?: URLRevokeApi | null): void {
    if (!prefix) return;
    const toEvict: string[] = [];
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) {
        toEvict.push(key);
      }
    }
    for (const key of toEvict) {
      this.evictFileKeyInternal(key, false, api);
    }
  }

  /**
   * Stores a zero-Base64 binary media Blob fetched from GET /api/machines/{id}/files/raw,
   * creating and owning its `blob:` URL under the standard RAM LRU + ref-counted lifecycle.
   */
  setRawMediaBlob(
    key: string,
    input: {
      machineId: string;
      data: FileContentResponse;
      blob: Blob;
      blobKind: MediaPreviewKind;
      etag?: string;
      cachedAt?: number;
    },
    api?: URLRevokeApi | null
  ): FileCacheEntry {
    const resolvedApi = api ?? defaultUrlApi();
    if (!resolvedApi) {
      throw new Error("URL.createObjectURL is unavailable");
    }
    const createdUrl = resolvedApi.createObjectURL(input.blob);
    this.blobMachineByUrl.set(createdUrl, input.machineId);
    const byteSize = estimateFileCacheByteSize(input.data, input.blob.size);
    return this.setFile(
      key,
      {
        machineId: input.machineId,
        data: input.data,
        etag: input.etag,
        blobUrl: createdUrl,
        blobKind: input.blobKind,
        byteSize,
        cachedAt: input.cachedAt,
      },
      resolvedApi
    );
  }

  /**
   * Refreshes LRU position, timestamp, and optional ETag on 304 Not Modified without
   * rebuilding or revoking the existing `blob:` URL (zero PDF/image flicker).
   */
  touchFileEtag(key: string, etag?: string): FileCacheEntry | undefined {
    const existing = this.getFile(key);
    if (!existing) return undefined;
    if (etag) {
      existing.etag = etag;
    }
    existing.cachedAt = Date.now();
    return existing;
  }

  ensureMediaBlobUrl(
    key: string,
    machineId: string,
    file: FileContentResponse,
    kind: MediaPreviewKind,
    api?: URLRevokeApi | null
  ): string {
    const existing = this.getFile(key);
    if (
      existing &&
      existing.data === file &&
      existing.blobUrl &&
      existing.blobKind === kind &&
      !this.pendingRevokeBlobUrls.has(existing.blobUrl)
    ) {
      return existing.blobUrl;
    }
    if (file.encoding === "raw") {
      throw new Error("Raw media blob is no longer cached; reload file");
    }
    const resolvedApi = api ?? defaultUrlApi();
    if (!resolvedApi) {
      throw new Error("URL.createObjectURL is unavailable");
    }
    const blob = createMediaPreviewBlob(file, kind);
    const createdUrl = resolvedApi.createObjectURL(blob);
    this.blobMachineByUrl.set(createdUrl, machineId);
    const nextByteSize = estimateFileCacheByteSize(file, blob.size);
    if (existing && existing.data === file) {
      if (existing.blobUrl && existing.blobUrl !== createdUrl) {
        this.retireBlobUrl(existing.blobUrl, resolvedApi);
      }
      this.totalFileBytes = Math.max(0, this.totalFileBytes - existing.byteSize) + nextByteSize;
      existing.blobUrl = createdUrl;
      existing.blobKind = kind;
      existing.byteSize = nextByteSize;
      this.enforceFileLimits(resolvedApi);
    } else {
      this.setFile(
        key,
        {
          machineId,
          data: file,
          blobUrl: createdUrl,
          blobKind: kind,
          byteSize: nextByteSize,
        },
        resolvedApi
      );
    }
    return createdUrl;
  }

  pinBlobUrl(url: string | null | undefined, machineId?: string): () => void {
    if (!url) return () => {};
    this.blobRefCounts.set(url, (this.blobRefCounts.get(url) ?? 0) + 1);
    if (machineId && !this.blobMachineByUrl.has(url)) {
      this.blobMachineByUrl.set(url, machineId);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.unpinBlobUrl(url);
    };
  }

  unpinBlobUrl(url: string | null | undefined, api?: URLRevokeApi | null): void {
    if (!url) return;
    const cur = this.blobRefCounts.get(url) ?? 0;
    if (cur <= 1) {
      this.blobRefCounts.delete(url);
      if (this.pendingRevokeBlobUrls.has(url)) {
        this.safeRevoke(url, api);
      }
    } else {
      this.blobRefCounts.set(url, cur - 1);
    }
  }

  get fileCacheSize(): number {
    return this.files.size;
  }

  get fileCacheBytes(): number {
    return this.totalFileBytes;
  }

  get trackedBlobUrlCount(): number {
    return this.blobMachineByUrl.size;
  }

  // -------------------- Workroom Cache --------------------

  getWorkroom(machineId: string, roomId: string): WorkroomCacheEntry | undefined {
    const key = buildWorkroomCacheKey(machineId, roomId);
    const existing = this.workrooms.get(key);
    if (!existing) return undefined;
    this.workrooms.delete(key);
    this.workrooms.set(key, existing);
    return existing;
  }

  setWorkroom(entry: Omit<WorkroomCacheEntry, "updatedAt"> & { updatedAt?: number }): WorkroomCacheEntry {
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

  // -------------------- Session Messages Cache --------------------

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

  // -------------------- Last Selected Workroom (RAM-only) --------------------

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

  // -------------------- Coworker Templates Cache (M13, RAM-only) --------------------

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

  // -------------------- Lifecycle Teardown / Machine Isolation --------------------

  clearMachine(machineId: string, api?: URLRevokeApi | null): void {
    if (!machineId) return;
    this.machineClearEpochs.set(machineId, (this.machineClearEpochs.get(machineId) ?? 0) + 1);
    for (const [key, entry] of Array.from(this.files.entries())) {
      if (entry.machineId === machineId) {
        this.evictFileKeyInternal(key, true, api);
      }
    }
    // Force-revoke any remaining tracked blob URLs belonging to this machine (even if pinned/retired).
    for (const [url, ownerMachine] of Array.from(this.blobMachineByUrl.entries())) {
      if (ownerMachine === machineId) {
        this.safeRevoke(url, api);
      }
    }
    for (const [key, entry] of Array.from(this.workrooms.entries())) {
      if (entry.machineId === machineId) {
        this.workrooms.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.sessions.entries())) {
      if (entry.machineId === machineId) {
        this.sessions.delete(key);
      }
    }
    this.lastSelectedWorkroom.delete(machineId);
    this.coworkerTemplates.delete(machineId);
  }

  pruneMachines(validMachineIds: ReadonlySet<string>, api?: URLRevokeApi | null): void {
    const staleMachines = new Set<string>();
    for (const entry of this.files.values()) {
      if (!validMachineIds.has(entry.machineId)) staleMachines.add(entry.machineId);
    }
    for (const ownerMachine of this.blobMachineByUrl.values()) {
      if (!validMachineIds.has(ownerMachine)) staleMachines.add(ownerMachine);
    }
    for (const entry of this.workrooms.values()) {
      if (!validMachineIds.has(entry.machineId)) staleMachines.add(entry.machineId);
    }
    for (const entry of this.sessions.values()) {
      if (!validMachineIds.has(entry.machineId)) staleMachines.add(entry.machineId);
    }
    for (const mid of this.lastSelectedWorkroom.keys()) {
      if (!validMachineIds.has(mid)) staleMachines.add(mid);
    }
    for (const mid of this.coworkerTemplates.keys()) {
      if (!validMachineIds.has(mid)) staleMachines.add(mid);
    }
    for (const mid of this.machineClearEpochs.keys()) {
      if (!validMachineIds.has(mid)) staleMachines.add(mid);
    }
    for (const stale of staleMachines) {
      this.clearMachine(stale, api);
    }
  }

  clearAll(api?: URLRevokeApi | null): void {
    this.globalClearEpoch += 1;
    const urlsToRevoke = new Set<string>();
    for (const entry of this.files.values()) {
      if (entry.blobUrl) urlsToRevoke.add(entry.blobUrl);
    }
    for (const url of this.blobMachineByUrl.keys()) {
      urlsToRevoke.add(url);
    }
    for (const url of this.pendingRevokeBlobUrls) {
      urlsToRevoke.add(url);
    }
    this.files.clear();
    this.totalFileBytes = 0;
    this.workrooms.clear();
    this.sessions.clear();
    this.lastSelectedWorkroom.clear();
    this.coworkerTemplates.clear();
    this.blobRefCounts.clear();
    this.blobMachineByUrl.clear();
    this.pendingRevokeBlobUrls.clear();

    const resolved = api ?? defaultUrlApi();
    for (const url of urlsToRevoke) {
      try {
        resolved?.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
  }
}

export const runtimeMemoryCache = new RuntimeMemoryCacheStore();

export function clearAllRuntimeMemoryCaches(api?: URLRevokeApi | null): void {
  runtimeMemoryCache.clearAll(api);
}

export function clearMachineRuntimeMemoryCaches(
  machineId: string,
  api?: URLRevokeApi | null
): void {
  runtimeMemoryCache.clearMachine(machineId, api);
}

export function pruneRuntimeMemoryCaches(
  validMachineIds: ReadonlySet<string>,
  api?: URLRevokeApi | null
): void {
  runtimeMemoryCache.pruneMachines(validMachineIds, api);
}
