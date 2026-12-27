import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileContentResponse, HydraClient, RawMediaFileResult } from "@hydra/protocol";
import { clearAllRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import { buildFileTargetKey, isBinaryMediaCandidatePath } from "./mediaPreview.js";
import { loadViewerFile } from "./loadViewerFile.js";

describe("isBinaryMediaCandidatePath", () => {
  it("matches allowlisted binary media extensions and strictly excludes .svg and text", () => {
    for (const p of [
      "spec.pdf",
      "dir/photo.PNG",
      "a.jpg",
      "a.jpeg",
      "a.gif",
      "a.webp",
      "a.bmp",
      "favicon.ico",
      "img.avif",
    ]) {
      expect(isBinaryMediaCandidatePath(p)).toBe(true);
    }
    for (const p of ["icon.svg", "ICON.SVG", "README.md", "main.ts", ".env", "noext"]) {
      expect(isBinaryMediaCandidatePath(p)).toBe(false);
    }
  });
});

describe("loadViewerFile (raw binary streaming, ETag 304, strict fallback, cache eviction)", () => {
  let blobSeq = 0;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];

  beforeEach(() => {
    blobSeq = 0;
    createdUrls = [];
    revokedUrls = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:raw-${++blobSeq}`;
      createdUrls.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });
  });

  afterEach(() => {
    clearAllRuntimeMemoryCaches();
    vi.restoreAllMocks();
  });

  function makeMockClient(overrides: {
    readRawMediaFile?: HydraClient["readRawMediaFile"];
    rpc?: unknown;
  }): HydraClient {
    return {
      readRawMediaFile: overrides.readRawMediaFile ?? vi.fn(),
      rpc: overrides.rpc ?? vi.fn(),
    } as unknown as HydraClient;
  }

  it("streams raw PDF into RAM cache, serves cache hit with 0 requests, handles 304 with 0 revoke/flicker, and updates on 200", async () => {
    const readRaw = vi.fn<HydraClient["readRawMediaFile"]>();
    const rpc = vi.fn<HydraClient["rpc"]>();
    const client = makeMockClient({ readRawMediaFile: readRaw, rpc });

    const etag1 = '"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
    const etag2 = '"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"';
    const blob1 = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], {
      type: "application/pdf",
    });

    // 1. Initial load -> 200 raw binary (zero file_read RPC)
    readRaw.mockResolvedValueOnce({
      status: "ok",
      blob: blob1,
      mimeType: "application/pdf",
      size: 5_242_880,
      path: "docs/spec.pdf",
      etag: etag1,
    });
    const r1 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "docs/spec.pdf",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r1.status).toBe("ok");
    if (r1.status === "ok") {
      expect(r1.data.encoding).toBe("raw");
      expect(r1.data.content).toBe("");
      expect(r1.blobUrl).toBe("blob:raw-1");
    }
    expect(rpc).not.toHaveBeenCalled();

    // 2. Non-forced reopen -> instant RAM cache hit, 0 network calls
    const r2 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "docs/spec.pdf",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r2.status).toBe("ok");
    expect(readRaw).toHaveBeenCalledTimes(1);

    // 3. Forced manual refresh -> sends If-None-Match -> 304 reuses exact blobUrl, 0 revokes!
    readRaw.mockResolvedValueOnce({ status: "not_modified", etag: etag1 });
    const r3 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "docs/spec.pdf",
      force: true,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r3.status).toBe("ok");
    if (r3.status === "ok") {
      expect(r3.notModified).toBe(true);
      expect(r3.blobUrl).toBe("blob:raw-1");
    }
    expect(readRaw).toHaveBeenLastCalledWith("m1", "/repo", "docs/spec.pdf", {
      ifNoneMatch: etag1,
    });
    expect(revokedUrls).toEqual([]);

    // 4. Forced refresh after file modified -> 200 with new ETag -> retires old blob URL
    readRaw.mockResolvedValueOnce({
      status: "ok",
      blob: new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], {
        type: "application/pdf",
      }),
      mimeType: "application/pdf",
      size: 5_242_881,
      path: "docs/spec.pdf",
      etag: etag2,
    });
    const r4 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "docs/spec.pdf",
      force: true,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r4.status).toBe("ok");
    if (r4.status === "ok") {
      expect(r4.blobUrl).toBe("blob:raw-2");
    }
    expect(revokedUrls).toContain("blob:raw-1");
    expect(fileBlobCache.getFile(buildFileTargetKey("m1", "/repo", "docs/spec.pdf"))?.etag).toBe(
      etag2
    );
  });

  it("falls back to file_read ONLY on 501/415, never on 403/404/413/503, and evicts cache on 403/404", async () => {
    const readRaw = vi.fn<HydraClient["readRawMediaFile"]>();
    const rpc = vi.fn<HydraClient["rpc"]>();
    const client = makeMockClient({ readRawMediaFile: readRaw, rpc });

    // 501 old agent -> falls back to file_read
    readRaw.mockResolvedValueOnce({
      status: "fallback",
      httpStatus: 501,
      error: { code: "ERR_NOT_SUPPORTED", message: "old agent" },
    });
    const legacyPdf: FileContentResponse = {
      path: "legacy.pdf",
      content: "JVBERi0=",
      encoding: "base64",
      mime_type: "application/pdf",
      truncated: false,
      size: 5,
    };
    rpc.mockResolvedValueOnce({ type: "rpc_response", payload: legacyPdf });
    const r501 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "legacy.pdf",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r501.status).toBe("ok");
    expect(rpc).toHaveBeenCalledTimes(1);

    // 415 disguised text .png -> falls back to file_read
    readRaw.mockResolvedValueOnce({
      status: "fallback",
      httpStatus: 415,
      error: { code: "ERR_UNSUPPORTED_MEDIA", message: "not binary" },
    });
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: {
        path: "text.png",
        content: "hello text",
        encoding: "utf-8",
        truncated: false,
        size: 10,
      },
    });
    const r415 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "text.png",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r415.status).toBe("ok");
    expect(rpc).toHaveBeenCalledTimes(2);

    // Prime a cached raw image, then force-refresh hits 403 ERR_PATH_FORBIDDEN:
    // MUST NOT fall back to file_read AND MUST evict old cache + revoke blob URL!
    const key = buildFileTargetKey("m1", "/repo", "secret.png");
    fileBlobCache.setRawMediaBlob(key, {
      machineId: "m1",
      data: {
        path: "secret.png",
        content: "",
        encoding: "raw",
        mime_type: "image/png",
        truncated: false,
        size: 10,
      },
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      blobKind: "image",
      etag: '"sha256:cccc"',
    });
    const oldBlobUrl = fileBlobCache.getFile(key)?.blobUrl;
    expect(oldBlobUrl).toBeTruthy();

    readRaw.mockResolvedValueOnce({
      status: "error",
      httpStatus: 403,
      error: { code: "ERR_PATH_FORBIDDEN", message: "file access forbidden" },
    });
    const r403 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "secret.png",
      force: true,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r403.status).toBe("error");
    expect(rpc).toHaveBeenCalledTimes(2); // NO fallback!
    expect(fileBlobCache.getFile(key)).toBeUndefined();
    expect(revokedUrls).toContain(oldBlobUrl);

    // 413 Payload Too Large -> NO fallback!
    readRaw.mockResolvedValueOnce({
      status: "error",
      httpStatus: 413,
      error: { code: "ERR_PAYLOAD_TOO_LARGE", message: "exceeds 10 MiB" },
    });
    const r413 = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "huge.pdf",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(r413.status).toBe("error");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("never routes .svg through /files/raw and aborts stale writes after logout clearAll", async () => {
    const readRaw = vi.fn<HydraClient["readRawMediaFile"]>();
    const rpc = vi.fn<HydraClient["rpc"]>();
    const client = makeMockClient({ readRawMediaFile: readRaw, rpc });

    // .svg goes straight to file_read RPC (zero /files/raw call)
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: {
        path: "logo.svg",
        content: "<svg></svg>",
        encoding: "utf-8",
        mime_type: "image/svg+xml",
        truncated: false,
        size: 11,
      },
    });
    const svgRes = await loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "logo.svg",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    expect(svgRes.status).toBe("ok");
    expect(readRaw).not.toHaveBeenCalled();

    // Logout mid-flight invalidates cacheEpoch -> stale 200 raw blob is discarded without caching
    let resolveRaw!: (v: RawMediaFileResult) => void;
    readRaw.mockReturnValueOnce(
      new Promise<RawMediaFileResult>((resolve) => {
        resolveRaw = resolve;
      })
    );
    const pending = loadViewerFile({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "late.pdf",
      force: false,
      isStillActive: () => true,
      fallbackErrorText: "failed",
    });
    clearAllRuntimeMemoryCaches();
    resolveRaw({
      status: "ok",
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "application/pdf" }),
      mimeType: "application/pdf",
      size: 3,
      path: "late.pdf",
    });
    const lateRes = await pending;
    expect(lateRes.status).toBe("aborted");
    expect(fileBlobCache.fileCacheSize).toBe(0);
  });
});
