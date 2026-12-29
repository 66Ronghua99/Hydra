import type { FileContentResponse } from "@hydra/protocol";
import {
  createMediaPreviewBlob,
  type MediaPreviewKind,
} from "../utils/mediaPreview.js";
import {
  defaultUrlApi,
  registerCacheClearer,
  type URLRevokeApi,
} from "./cacheLifecycle.js";

export const MAX_FILE_CACHE_ENTRIES = 16;
export const MAX_FILE_CACHE_BYTES = 32 * 1024 * 1024; // 32 MiB

export interface FileCacheEntry {
  machineId: string;
  data: FileContentResponse;
  etag?: string;
  blobUrl?: string;
  blobKind?: MediaPreviewKind;
  byteSize: number;
  cachedAt: number;
}

export function estimateFileCacheByteSize(data: FileContentResponse, blobSize?: number): number {
  if (typeof blobSize === "number" && Number.isFinite(blobSize) && blobSize >= 0) {
    return Math.max(blobSize, data.content ? data.content.length * 2 : 0);
  }
  const reported =
    typeof data.size === "number" && Number.isFinite(data.size) && data.size >= 0
      ? data.size
      : 0;
  const contentBytes = data.content
    ? data.encoding === "base64"
      ? Math.ceil((data.content.length * 3) / 4) + data.content.length
      : data.content.length * 2
    : 0;
  return Math.max(reported, contentBytes, 1);
}

/**
 * Returns true for security/not-found errors that must never be negatively cached
 * and must immediately evict any previously cached copy + revoke its blob URL.
 */
export function isEvictingFileErrorCode(code: string | undefined): boolean {
  return (
    code === "ERR_PATH_FORBIDDEN" ||
    code === "ERR_NOT_FOUND" ||
    code === "ERR_UNAUTHORIZED"
  );
}

class FileBlobCacheStore {
  private readonly files = new Map<string, FileCacheEntry>();
  private totalFileBytes = 0;

  // Ref-counted blob URL ownership so mounted / keep-alive views never observe a
  // revoked blob URL mid-render, while logout / 401 / machine revoke force-revokes all.
  private readonly blobRefCounts = new Map<string, number>();
  private readonly blobMachineByUrl = new Map<string, string>();
  private readonly blobByUrl = new Map<string, Blob>();
  private readonly pendingRevokeBlobUrls = new Set<string>();

  private safeRevoke(url: string, api?: URLRevokeApi | null): void {
    const resolved = api ?? defaultUrlApi();
    try {
      resolved?.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors in non-browser or already-revoked environments.
    }
    this.blobRefCounts.delete(url);
    this.blobMachineByUrl.delete(url);
    this.blobByUrl.delete(url);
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
      let victimKey: string | null = null;
      for (const [k, entry] of this.files) {
        if (!this.isEntryPinned(entry)) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === null) {
        const first = this.files.keys().next();
        if (first.done) break;
        victimKey = first.value;
      }
      this.evictFileKeyInternal(victimKey, false, api);
    }
    if (this.files.size === 1 && this.totalFileBytes > MAX_FILE_CACHE_BYTES) {
      const only = this.files.keys().next();
      if (!only.done) {
        this.evictFileKeyInternal(only.value, false, api);
      }
    }
  }

  getFile(key: string): FileCacheEntry | undefined {
    const existing = this.files.get(key);
    if (!existing) return undefined;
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
    this.blobByUrl.set(createdUrl, input.blob);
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
    this.blobByUrl.set(createdUrl, blob);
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

  getBlobByUrl(url: string | null | undefined): Blob | null {
    if (!url) return null;
    return this.blobByUrl.get(url) ?? null;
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

  clearMachine(machineId: string, api?: URLRevokeApi | null): void {
    for (const [key, entry] of Array.from(this.files.entries())) {
      if (entry.machineId === machineId) {
        this.evictFileKeyInternal(key, true, api);
      }
    }
    for (const [url, ownerMachine] of Array.from(this.blobMachineByUrl.entries())) {
      if (ownerMachine === machineId) {
        this.safeRevoke(url, api);
      }
    }
  }

  pruneMachines(validMachineIds: ReadonlySet<string>, api?: URLRevokeApi | null): void {
    const stale = new Set<string>();
    for (const entry of this.files.values()) {
      if (!validMachineIds.has(entry.machineId)) stale.add(entry.machineId);
    }
    for (const ownerMachine of this.blobMachineByUrl.values()) {
      if (!validMachineIds.has(ownerMachine)) stale.add(ownerMachine);
    }
    for (const mid of stale) {
      this.clearMachine(mid, api);
    }
  }

  clearAll(api?: URLRevokeApi | null): void {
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
    this.blobRefCounts.clear();
    this.blobMachineByUrl.clear();
    this.blobByUrl.clear();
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

export const fileBlobCache = new FileBlobCacheStore();

registerCacheClearer({
  clearMachine: (machineId, api) => fileBlobCache.clearMachine(machineId, api),
  pruneMachines: (validIds, api) => fileBlobCache.pruneMachines(validIds, api),
  clearAll: (api) => fileBlobCache.clearAll(api),
});
