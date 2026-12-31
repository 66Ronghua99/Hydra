import React, { useEffect, useRef, useState } from "react";
import { Download, Film, RefreshCw } from "lucide-react";
import type { HydraClient } from "@hydra/protocol";
import {
  formatFileSize,
  getFileBasename,
  PREVIEWABLE_VIDEO_MIMES,
  triggerBlobDownload,
} from "../utils/mediaPreview.js";
import { useTranslation, type TranslateFn } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

export interface VideoFileMetadata {
  mimeType: string;
  size: number;
}

export interface VideoFilePreviewProps {
  client: HydraClient;
  machineId: string;
  projectPath: string;
  filePath: string;
  reloadToken?: number;
  onMetadataLoaded?: (meta: VideoFileMetadata) => void;
}

export interface ReadyVideoStream {
  streamUrl: string;
  downloadUrl: string;
  expiresAt: number;
  mimeType: string;
  size: number;
}

export const MEDIA_TICKET_REFRESH_MARGIN_SEC = 60;
export const MAX_VIDEO_PLAYBACK_RENEWAL_ATTEMPTS = 1;

export interface VideoPlaybackRenewalController {
  /** Attempts to reserve a renewal slot for the current load cycle; returns false if already in-flight or exhausted. */
  tryBegin: () => boolean;
  /** Marks the in-flight renewal request finished without resetting the per-load attempt cap. */
  endInFlight: () => void;
  /** Resets the per-load attempt cap once `<video>` confirms metadata loaded cleanly. */
  markLoadedMetadata: () => void;
  /** Full reset for a new file/probe/manual retry. */
  reset: () => void;
  /** Current number of renewal attempts consumed since the last successful metadata load. */
  getAttempts: () => number;
}

export function createVideoPlaybackRenewalController(
  maxAttempts: number = MAX_VIDEO_PLAYBACK_RENEWAL_ATTEMPTS
): VideoPlaybackRenewalController {
  let inFlight = false;
  let attemptsSinceLastLoad = 0;

  return {
    tryBegin() {
      if (inFlight || attemptsSinceLastLoad >= maxAttempts) {
        return false;
      }
      inFlight = true;
      attemptsSinceLastLoad += 1;
      return true;
    },
    endInFlight() {
      inFlight = false;
    },
    markLoadedMetadata() {
      attemptsSinceLastLoad = 0;
    },
    reset() {
      inFlight = false;
      attemptsSinceLastLoad = 0;
    },
    getAttempts() {
      return attemptsSinceLastLoad;
    },
  };
}

export function isMediaTicketExpiringSoon(
  expiresAtUnixSec: number,
  nowMs: number = Date.now()
): boolean {
  if (!Number.isFinite(expiresAtUnixSec) || expiresAtUnixSec <= 0) {
    return true;
  }
  return nowMs / 1000 >= expiresAtUnixSec - MEDIA_TICKET_REFRESH_MARGIN_SEC;
}

export type VideoStreamProbeResult =
  | { status: "ok"; stream: ReadyVideoStream }
  | { status: "aborted" }
  | { status: "error"; message: string };

export function mapVideoStreamHttpError(
  status: number,
  t: TranslateFn,
  fallbackMsg?: string
): string {
  switch (status) {
    case 415:
      return t("media.videoUnsupportedFormat");
    case 413:
      return t("media.videoTooLarge");
    case 403:
      return t("media.videoForbidden");
    case 404:
      return t("media.videoNotFound");
    case 401:
      return t("media.videoTicketExpired");
    case 501:
      return t("media.videoNotSupported");
    case 503:
      return t("media.videoMachineOffline");
    default:
      return fallbackMsg?.trim() || t("media.videoLoadFailed", { status });
  }
}

export async function probeVideoStreamSource(params: {
  client: Pick<HydraClient, "createMediaStreamTicket" | "buildMediaStreamUrl">;
  machineId: string;
  projectPath: string;
  filePath: string;
  t: TranslateFn;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<VideoStreamProbeResult> {
  const {
    client,
    machineId,
    projectPath,
    filePath,
    t,
    signal,
    fetchImpl = fetch,
  } = params;

  try {
    const ticketRes = await client.createMediaStreamTicket(
      machineId,
      projectPath,
      filePath,
      { signal }
    );
    if (signal?.aborted) {
      return { status: "aborted" };
    }
    if (ticketRes.status === "error") {
      return {
        status: "error",
        message: `${ticketRes.error.code}: ${ticketRes.error.message}`,
      };
    }

    const streamUrl = client.buildMediaStreamUrl(machineId, ticketRes.ticket);
    const downloadUrl = client.buildMediaStreamUrl(machineId, ticketRes.ticket, {
      download: true,
    });

    // Lightweight 0-byte HEAD probe verifies magic bytes, size, and access before mounting <video>.
    const headResp = await fetchImpl(streamUrl, {
      method: "HEAD",
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (signal?.aborted) {
      return { status: "aborted" };
    }

    if (!headResp.ok) {
      return {
        status: "error",
        message: mapVideoStreamHttpError(headResp.status, t),
      };
    }

    const rawCT = headResp.headers.get("Content-Type") || "";
    const mimeType = rawCT.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!PREVIEWABLE_VIDEO_MIMES.has(mimeType)) {
      return {
        status: "error",
        message: t("media.videoUnsupportedFormat"),
      };
    }

    const headerSize = Number(
      headResp.headers.get("X-Hydra-File-Size") ??
        headResp.headers.get("Content-Length")
    );
    const size = Number.isFinite(headerSize) && headerSize >= 0 ? headerSize : 0;

    return {
      status: "ok",
      stream: {
        streamUrl,
        downloadUrl,
        expiresAt: ticketRes.expiresAt,
        mimeType,
        size,
      },
    };
  } catch (err) {
    if (signal?.aborted) {
      return { status: "aborted" };
    }
    return {
      status: "error",
      message: err instanceof Error ? err.message : t("media.videoLoadFailedGeneric"),
    };
  }
}

export interface VideoPlaybackResumeState {
  currentTime: number;
  shouldPlay: boolean;
}

export async function renewExpiredVideoStream(params: {
  client: Pick<HydraClient, "createMediaStreamTicket" | "buildMediaStreamUrl">;
  machineId: string;
  projectPath: string;
  filePath: string;
  prev: ReadyVideoStream;
}): Promise<ReadyVideoStream | null> {
  const { client, machineId, projectPath, filePath, prev } = params;
  const res = await client.createMediaStreamTicket(machineId, projectPath, filePath);
  if (res.status !== "ok") {
    return null;
  }
  return {
    ...prev,
    streamUrl: client.buildMediaStreamUrl(machineId, res.ticket),
    downloadUrl: client.buildMediaStreamUrl(machineId, res.ticket, { download: true }),
    expiresAt: res.expiresAt,
  };
}

export interface VideoFilePreviewViewProps {
  filePath: string;
  loading: boolean;
  ready: ReadyVideoStream | null;
  probeError: string;
  playbackError: boolean;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  onRetry: () => void;
  onLoadedMetadata: () => void;
  onPlaybackError: () => void;
  onPlayStateChange?: (playing: boolean) => void;
  onDownloadClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
}

export function VideoFilePreviewView({
  filePath,
  loading,
  ready,
  probeError,
  playbackError,
  videoRef,
  onRetry,
  onLoadedMetadata,
  onPlaybackError,
  onPlayStateChange,
  onDownloadClick,
}: VideoFilePreviewViewProps) {
  const { t } = useTranslation();
  const basename = getFileBasename(filePath);

  if (loading && !ready && !probeError) {
    return (
      <div
        data-testid="video-preview-loading"
        className="flex flex-1 min-h-0 items-center justify-center p-6 text-xs text-fg-muted"
      >
        {t("media.preparingVideo")}
      </div>
    );
  }

  if (probeError) {
    return (
      <div className="p-4 space-y-3">
        <div
          role="alert"
          data-testid="video-preview-error"
          data-file-path={filePath}
          className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning space-y-2"
        >
          <p className="break-words">{probeError}</p>
          <button
            type="button"
            data-testid="video-retry-btn"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg transition"
          >
            <RefreshCw className="h-3 w-3" />
            <span>{t("media.videoRetry")}</span>
          </button>
        </div>
      </div>
    );
  }

  if (!ready) {
    return null;
  }

  return (
    <div
      data-testid="video-file-preview"
      data-file-path={filePath}
      className="flex flex-1 min-h-0 flex-col bg-canvas"
    >
      {/* Compact Video Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 py-1.5 text-[11px] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Film className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span className="truncate font-mono text-fg" title={basename}>
            {basename}
          </span>
          <span className="text-fg-muted tabular-nums shrink-0">
            {ready.mimeType} · {formatFileSize(ready.size)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {playbackError && (
            <button
              type="button"
              data-testid="video-retry-btn"
              onClick={onRetry}
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
            >
              <RefreshCw className="h-3 w-3" />
              <span>{t("media.videoRetry")}</span>
            </button>
          )}
          <a
            href={ready.downloadUrl}
            download={basename}
            data-testid="video-download-btn"
            onClick={onDownloadClick}
            title={t("media.downloadTitle", { name: basename })}
            className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
          >
            <Download className="h-3 w-3" />
            <span>{t("media.download")}</span>
          </a>
        </div>
      </div>

      {playbackError && (
        <div
          role="alert"
          data-testid="video-playback-error"
          className="mx-3 mt-2.5 shrink-0 rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          {t("media.videoPlaybackFailed", { name: basename })}
        </div>
      )}

      {/* Responsive Theater Video Viewport */}
      <div className="flex-1 min-h-0 flex items-center justify-center overflow-hidden bg-black/90 p-2 sm:p-4">
        <video
          ref={videoRef}
          data-testid="video-preview-player"
          src={ready.streamUrl}
          controls
          playsInline
          preload="metadata"
          onPlay={() => onPlayStateChange?.(true)}
          onPause={() => onPlayStateChange?.(false)}
          onLoadedMetadata={onLoadedMetadata}
          onError={onPlaybackError}
          className="max-h-full max-w-full w-full h-full object-contain rounded"
        />
      </div>
    </div>
  );
}

export function VideoFilePreview({
  client,
  machineId,
  projectPath,
  filePath,
  reloadToken = 0,
  onMetadataLoaded,
}: VideoFilePreviewProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState<ReadyVideoStream | null>(null);
  const [probeError, setProbeError] = useState("");
  const [playbackError, setPlaybackError] = useState(false);
  const [localRetry, setLocalRetry] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const refreshingDownloadRef = useRef(false);
  const playbackRenewalRef = useRef<VideoPlaybackRenewalController>(
    createVideoPlaybackRenewalController()
  );
  const resumeStateRef = useRef<VideoPlaybackResumeState | null>(null);
  const wasPlayingRef = useRef(false);
  const unmountedRef = useRef(false);
  const onMetadataLoadedRef = useRef(onMetadataLoaded);
  onMetadataLoadedRef.current = onMetadataLoaded;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (!isTabVisible && videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
  }, [isTabVisible]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    setLoading(true);
    setReady(null);
    setProbeError("");
    setPlaybackError(false);
    playbackRenewalRef.current.reset();
    resumeStateRef.current = null;
    wasPlayingRef.current = false;

    void probeVideoStreamSource({
      client,
      machineId,
      projectPath,
      filePath,
      t: (key, params) => tRef.current(key, params),
      signal: controller.signal,
    }).then((result) => {
      if (!active || result.status === "aborted") {
        return;
      }
      if (result.status === "error") {
        setProbeError(result.message);
      } else {
        onMetadataLoadedRef.current?.({
          mimeType: result.stream.mimeType,
          size: result.stream.size,
        });
        setReady(result.stream);
      }
      setLoading(false);
    });

    return () => {
      active = false;
      controller.abort();
      const el = videoRef.current;
      if (el) {
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
    };
  }, [client, machineId, projectPath, filePath, reloadToken, localRetry]);

  const handleLoadedMetadata = () => {
    setPlaybackError(false);
    playbackRenewalRef.current.markLoadedMetadata();
    const pendingResume = resumeStateRef.current;
    const el = videoRef.current;
    if (pendingResume && el) {
      resumeStateRef.current = null;
      if (Number.isFinite(pendingResume.currentTime) && pendingResume.currentTime > 0) {
        try {
          el.currentTime = pendingResume.currentTime;
        } catch {
          // ignore seek failure if duration is unavailable
        }
      }
      if (pendingResume.shouldPlay) {
        void Promise.resolve(el.play?.()).catch(() => {});
      }
    }
  };

  const handlePlaybackError = () => {
    if (!ready) {
      setPlaybackError(true);
      return;
    }
    // Auto-renew an expired media ticket at most once per load/successful-playback cycle
    // (bounded across newly minted URLs so corrupt files or unsupported codecs never loop).
    if (!playbackRenewalRef.current.tryBegin()) {
      setPlaybackError(true);
      return;
    }
    const el = videoRef.current;
    const savedTime = el && Number.isFinite(el.currentTime) ? el.currentTime : 0;
    const shouldPlay = Boolean((el && !el.paused) || wasPlayingRef.current);

    void renewExpiredVideoStream({
      client,
      machineId,
      projectPath,
      filePath,
      prev: ready,
    })
      .then((fresh) => {
        if (unmountedRef.current) return;
        if (!fresh) {
          setPlaybackError(true);
          return;
        }
        resumeStateRef.current = { currentTime: savedTime, shouldPlay };
        setPlaybackError(false);
        setReady(fresh);
      })
      .catch(() => {
        if (!unmountedRef.current) {
          setPlaybackError(true);
        }
      })
      .finally(() => {
        playbackRenewalRef.current.endInFlight();
      });
  };

  const handleDownloadClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!ready) return;
    const hasMobileBridge =
      typeof window !== "undefined" &&
      typeof (
        window as Window & {
          __HYDRA_MOBILE_BRIDGE__?: { downloadUrl?: unknown };
        }
      ).__HYDRA_MOBILE_BRIDGE__?.downloadUrl === "function";

    if (!isMediaTicketExpiringSoon(ready.expiresAt)) {
      if (hasMobileBridge) {
        e.preventDefault();
        triggerBlobDownload(ready.downloadUrl, filePath);
      }
      return;
    }
    e.preventDefault();
    if (refreshingDownloadRef.current) {
      return;
    }
    refreshingDownloadRef.current = true;
    void client
      .createMediaStreamTicket(machineId, projectPath, filePath)
      .then((res) => {
        if (unmountedRef.current) return;
        if (res.status !== "ok") {
          setProbeError(`${res.error.code}: ${res.error.message}`);
          return;
        }
        const freshStreamUrl = client.buildMediaStreamUrl(machineId, res.ticket);
        const freshDownloadUrl = client.buildMediaStreamUrl(machineId, res.ticket, {
          download: true,
        });
        setReady((prev) =>
          prev
            ? {
                ...prev,
                streamUrl: freshStreamUrl,
                downloadUrl: freshDownloadUrl,
                expiresAt: res.expiresAt,
              }
            : prev
        );
        triggerBlobDownload(freshDownloadUrl, filePath);
      })
      .finally(() => {
        refreshingDownloadRef.current = false;
      });
  };

  return (
    <VideoFilePreviewView
      filePath={filePath}
      loading={loading}
      ready={ready}
      probeError={probeError}
      playbackError={playbackError}
      videoRef={videoRef}
      onRetry={() => setLocalRetry((n) => n + 1)}
      onLoadedMetadata={handleLoadedMetadata}
      onPlaybackError={handlePlaybackError}
      onPlayStateChange={(playing) => {
        wasPlayingRef.current = playing;
      }}
      onDownloadClick={handleDownloadClick}
    />
  );
}
