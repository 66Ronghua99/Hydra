import { ActionFileRead, type FileContentResponse, type HydraClient } from "@hydra/protocol";
import { captureCacheEpoch, isCacheEpochCurrent } from "../cache/cacheLifecycle.js";
import { fileBlobCache, isEvictingFileErrorCode } from "../cache/fileBlobCache.js";
import {
  PREVIEWABLE_IMAGE_MIMES,
  PREVIEWABLE_PDF_MIME,
  buildFileTargetKey,
  isBinaryMediaCandidatePath,
  type MediaPreviewKind,
} from "./mediaPreview.js";

export type LoadViewerFileResult =
  | { status: "ok"; data: FileContentResponse; blobUrl?: string; notModified?: boolean }
  | { status: "error"; message: string }
  | { status: "aborted" };

/**
 * Loads a read-only project file with RAM-only LRU caching, direct zero-Base64
 * binary streaming + ETag 304 validation for allowlisted binary media candidates,
 * and strict fail-closed fallback (ONLY 501 / 415 fall back to `file_read`).
 */
export async function loadViewerFile(params: {
  client: HydraClient;
  machineId: string;
  projectPath: string;
  filePath: string;
  force: boolean;
  isStillActive: () => boolean;
  fallbackErrorText: string;
}): Promise<LoadViewerFileResult> {
  const {
    client,
    machineId,
    projectPath,
    filePath,
    force,
    isStillActive,
    fallbackErrorText,
  } = params;
  const reqKey = buildFileTargetKey(machineId, projectPath, filePath);
  const cacheEpoch = captureCacheEpoch(machineId);
  const existing = fileBlobCache.getFile(reqKey);

  if (!force && existing) {
    return { status: "ok", data: existing.data, blobUrl: existing.blobUrl };
  }

  const isStale = () =>
    !isStillActive() || !isCacheEpochCurrent(machineId, cacheEpoch);

  if (
    isBinaryMediaCandidatePath(filePath) &&
    typeof client.readRawMediaFile === "function"
  ) {
    try {
      let rawRes = await client.readRawMediaFile(machineId, projectPath, filePath, {
        ifNoneMatch: force ? existing?.etag : undefined,
      });
      if (isStale()) {
        return { status: "aborted" };
      }

      if (rawRes.status === "not_modified") {
        const current = fileBlobCache.touchFileEtag(reqKey, rawRes.etag);
        if (current) {
          return {
            status: "ok",
            data: current.data,
            blobUrl: current.blobUrl,
            notModified: true,
          };
        }
        // Entry was evicted while revalidating; re-fetch full binary without If-None-Match.
        rawRes = await client.readRawMediaFile(machineId, projectPath, filePath);
        if (isStale()) {
          return { status: "aborted" };
        }
      }

      if (rawRes.status === "ok") {
        const kind: MediaPreviewKind | null =
          rawRes.mimeType === PREVIEWABLE_PDF_MIME
            ? "pdf"
            : PREVIEWABLE_IMAGE_MIMES.has(rawRes.mimeType)
              ? "image"
              : null;
        if (!kind) {
          return {
            status: "error",
            message: `ERR_UNSUPPORTED_MEDIA: unsupported binary media type ${rawRes.mimeType || "unknown"}`,
          };
        }
        const data: FileContentResponse = {
          path: rawRes.path,
          content: "",
          encoding: "raw",
          mime_type: rawRes.mimeType,
          truncated: false,
          size: rawRes.size,
        };
        const stored = fileBlobCache.setRawMediaBlob(reqKey, {
          machineId,
          data,
          blob: rawRes.blob,
          blobKind: kind,
          etag: rawRes.etag,
        });
        return { status: "ok", data, blobUrl: stored.blobUrl };
      }

      if (rawRes.status === "error") {
        if (
          rawRes.httpStatus === 401 ||
          rawRes.httpStatus === 403 ||
          rawRes.httpStatus === 404 ||
          isEvictingFileErrorCode(rawRes.error.code)
        ) {
          fileBlobCache.evictFile(reqKey);
        }
        return {
          status: "error",
          message: `${rawRes.error.code}: ${rawRes.error.message}`,
        };
      }

      // rawRes.status === "fallback" (strictly 501 ERR_NOT_SUPPORTED or 415 ERR_UNSUPPORTED_MEDIA):
      // fall through to standard file_read RPC below.
    } catch (err) {
      if (isStale()) {
        return { status: "aborted" };
      }
      return {
        status: "error",
        message: err instanceof Error ? err.message : fallbackErrorText,
      };
    }
  }

  try {
    const resp = await client.rpc<FileContentResponse>(machineId, ActionFileRead, {
      project_path: projectPath,
      path: filePath,
    });
    if (isStale()) {
      return { status: "aborted" };
    }
    if (resp.error) {
      if (isEvictingFileErrorCode(resp.error.code)) {
        fileBlobCache.evictFile(reqKey);
      }
      return {
        status: "error",
        message: `${resp.error.code}: ${resp.error.message}`,
      };
    }
    if (resp.payload) {
      fileBlobCache.setFile(reqKey, {
        machineId,
        data: resp.payload,
      });
      return { status: "ok", data: resp.payload };
    }
    return { status: "error", message: fallbackErrorText };
  } catch (err) {
    if (isStale()) {
      return { status: "aborted" };
    }
    return {
      status: "error",
      message: err instanceof Error ? err.message : fallbackErrorText,
    };
  }
}
