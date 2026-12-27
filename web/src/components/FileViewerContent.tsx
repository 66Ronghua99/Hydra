import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Code2, Copy, Eye, Plus, RefreshCw } from "lucide-react";
import type {
  HydraClient,
  ParsedFileLink,
} from "@hydra/protocol";
import { MarkdownContent } from "./MarkdownContent.js";
import { MediaFilePreview } from "./MediaFilePreview.js";
import { VideoFilePreview, type VideoFileMetadata } from "./VideoFilePreview.js";
import {
  buildFileTargetKey,
  deriveFileViewerState,
  formatFileSize,
  isVideoMediaCandidatePath,
  type MediaPreviewKind,
  type ScopedFileContent,
} from "../utils/mediaPreview.js";
import { loadViewerFile } from "../utils/loadViewerFile.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";
import { useTranslation } from "../i18n/index.js";

interface Props {
  client: HydraClient;
  machineId: string;
  projectPath: string;
  filePath: string;
  highlightStart?: number;
  highlightEnd?: number;
  onOpenFileLink: (link: ParsedFileLink) => void;
  onAttachToChat?: (filePath: string, startLine?: number, endLine?: number) => void;
}

export function FileViewerContent({
  client,
  machineId,
  projectPath,
  filePath,
  highlightStart,
  highlightEnd,
  onOpenFileLink,
  onAttachToChat,
}: Props) {
  const { t } = useTranslation();
  const isVideoCandidate = Boolean(filePath) && isVideoMediaCandidatePath(filePath);
  const initialKey = buildFileTargetKey(machineId, projectPath, filePath);
  const [loadedFile, setLoadedFile] = useState<ScopedFileContent | null>(() => {
    if (isVideoCandidate) return null;
    const cached = runtimeMemoryCache.getFile(initialKey);
    return cached ? { key: initialKey, data: cached.data, blobUrl: cached.blobUrl } : null;
  });
  const [loading, setLoading] = useState<boolean>(() =>
    isVideoCandidate ? false : !runtimeMemoryCache.getFile(initialKey)
  );
  const [loadedErr, setLoadedErr] = useState<{ key: string; message: string } | null>(null);
  const [videoMeta, setVideoMeta] = useState<(VideoFileMetadata & { key: string }) | null>(null);
  const [videoReloadToken, setVideoReloadToken] = useState(0);
  const [previewMode, setPreviewMode] = useState(highlightStart === undefined);
  const [copied, setCopied] = useState(false);
  const [attached, setAttached] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const attachedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      reqSeqRef.current += 1;
      if (attachedTimerRef.current !== null) {
        clearTimeout(attachedTimerRef.current);
      }
    };
  }, []);

  const {
    targetKey,
    activeFile,
    previewKind,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    showMediaPreview,
  } = deriveFileViewerState({
    loadedFile,
    machineId,
    projectPath,
    filePath,
    previewMode,
  });
  const activeErr = loadedErr?.key === targetKey ? loadedErr.message : "";

  const mediaPreviewKind: MediaPreviewKind | null = showMediaPreview
    ? previewKind === "svg"
      ? "svg"
      : previewKind === "pdf"
        ? "pdf"
        : "image"
    : null;

  const scopedBlobUrl = loadedFile?.key === targetKey ? loadedFile.blobUrl : undefined;

  const cachedMedia = useMemo(() => {
    if (!activeFile || !mediaPreviewKind) {
      return { url: null as string | null, error: "" };
    }
    if (activeFile.encoding === "raw" && scopedBlobUrl) {
      return { url: scopedBlobUrl, error: "" };
    }
    try {
      const url = runtimeMemoryCache.ensureMediaBlobUrl(
        targetKey,
        machineId,
        activeFile,
        mediaPreviewKind
      );
      return { url, error: "" };
    } catch (err) {
      return {
        url: null,
        error: err instanceof Error ? err.message : t("media.decodeFailed"),
      };
    }
  }, [activeFile, machineId, mediaPreviewKind, scopedBlobUrl, t, targetKey]);

  const loadFile = useCallback(
    async (force = false) => {
      if (isVideoCandidate) {
        reqSeqRef.current += 1;
        setLoadedFile(null);
        setLoadedErr(null);
        setLoading(false);
        if (force) {
          setVideoReloadToken((n) => n + 1);
        }
        return;
      }
      const reqId = ++reqSeqRef.current;
      const reqKey = buildFileTargetKey(machineId, projectPath, filePath);
      if (!force) {
        const cached = runtimeMemoryCache.getFile(reqKey);
        if (cached) {
          setLoadedErr(null);
          setLoadedFile({ key: reqKey, data: cached.data, blobUrl: cached.blobUrl });
          setLoading(false);
          return;
        }
      }
      setLoading(true);
      setLoadedErr(null);
      try {
        const result = await loadViewerFile({
          client,
          machineId,
          projectPath,
          filePath,
          force,
          isStillActive: () => !unmountedRef.current && reqId === reqSeqRef.current,
          fallbackErrorText: t("files.readFileFailed"),
        });
        if (result.status === "aborted") {
          return;
        }
        if (result.status === "error") {
          setLoadedFile(null);
          setLoadedErr({ key: reqKey, message: result.message });
        } else {
          setLoadedFile({ key: reqKey, data: result.data, blobUrl: result.blobUrl });
        }
      } finally {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [client, machineId, projectPath, filePath, isVideoCandidate, t]
  );

  const activeVideoMeta = videoMeta?.key === targetKey ? videoMeta : null;

  useEffect(() => {
    setPreviewMode(highlightStart === undefined);
  }, [filePath, highlightStart]);

  useEffect(() => {
    void loadFile(false);
  }, [loadFile]);

  const lines = useMemo(
    () =>
      activeFile && !isBinaryMedia && !isUnsupportedBinary ? activeFile.content.split("\n") : [],
    [activeFile, isBinaryMedia, isUnsupportedBinary]
  );

  const showRawLines =
    Boolean(activeFile) &&
    !isUnsupportedBinary &&
    !showMediaPreview &&
    !(previewKind === "markdown" && previewMode);

  const lineVirtualizer = useVirtualizer({
    count: showRawLines ? lines.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 20,
    overscan: 25,
    initialRect: { width: 900, height: 700 },
  });

  useEffect(() => {
    if (
      showRawLines &&
      highlightStart !== undefined &&
      highlightStart >= 1 &&
      highlightStart <= lines.length
    ) {
      lineVirtualizer.scrollToIndex(highlightStart - 1, { align: "center" });
    }
  }, [activeFile, highlightStart, lines.length, lineVirtualizer, showRawLines]);

  const copyContent = async () => {
    if (!activeFile || isBinaryMedia || isUnsupportedBinary) return;
    try {
      await navigator.clipboard.writeText(activeFile.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="flex flex-col h-full bg-canvas">
      {/* Compact Read-Only File Sub-Header */}
      <div className="h-9 shrink-0 flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-fg truncate" title={filePath}>
            {filePath}
          </span>
          {isVideoCandidate && activeVideoMeta ? (
            <span className="text-fg-muted tabular-nums shrink-0">
              {t("files.binaryMetaReadOnly", {
                mime: activeVideoMeta.mimeType,
                size: formatFileSize(activeVideoMeta.size),
              })}
            </span>
          ) : (
            activeFile && (
              <span className="text-fg-muted tabular-nums shrink-0">
                {isBinaryMedia || isUnsupportedBinary
                  ? t("files.binaryMetaReadOnly", {
                      mime: activeFile.mime_type || "application/octet-stream",
                      size: formatFileSize(activeFile.size),
                    })
                  : t("files.linesReadOnly", { count: lines.length })}
              </span>
            )
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isPreviewableText && activeFile && (
            <button
              type="button"
              onClick={() => setPreviewMode((p) => !p)}
              title={
                previewMode
                  ? t("files.viewRawTitle", {
                      kind: previewKind === "svg" ? "SVG" : "Markdown",
                    })
                  : t("files.previewRenderedTitle", {
                      kind: previewKind === "svg" ? "SVG" : "Markdown",
                    })
              }
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
            >
              {previewMode ? <Code2 className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              <span>{previewMode ? t("files.raw") : t("files.preview")}</span>
            </button>
          )}
          {activeFile && onAttachToChat && !isBinaryMedia && !isUnsupportedBinary && (
            <button
              type="button"
              onClick={() => {
                onAttachToChat(filePath, highlightStart, highlightEnd);
                setAttached(true);
                if (attachedTimerRef.current !== null) {
                  clearTimeout(attachedTimerRef.current);
                }
                attachedTimerRef.current = setTimeout(() => {
                  attachedTimerRef.current = null;
                  setAttached(false);
                }, 1500);
              }}
              title={
                highlightStart
                  ? t("files.attachRangeToChat", {
                      path: filePath,
                      range: `${highlightStart}${highlightEnd && highlightEnd > highlightStart ? `-L${highlightEnd}` : ""}`,
                    })
                  : t("files.attachFileToChat", { path: filePath })
              }
              className="h-6 inline-flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle hover:bg-surface px-2 text-[11px] text-accent-text transition"
            >
              {attached ? <Check className="h-3 w-3 text-success" /> : <Plus className="h-3 w-3" />}
              <span>{attached ? t("files.added") : t("files.attach")}</span>
            </button>
          )}
          {activeFile && !isBinaryMedia && !isUnsupportedBinary && (
            <button
              type="button"
              onClick={() => void copyContent()}
              title={t("files.copyFileContent")}
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
            >
              {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? t("files.copiedShort") : t("common.copy")}</span>
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadFile(true)}
            title={t("files.reloadFile")}
            aria-label={t("files.reloadFile")}
            className="h-6 w-6 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {activeFile?.truncated && (
        <div
          data-testid="file-truncated-banner"
          className="mx-4 mt-3 shrink-0 rounded-lg border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-warning"
        >
          {t("files.truncatedTab")}
        </div>
      )}

      {/* Scrollable File Body */}
      <div
        ref={scrollContainerRef}
        className={`flex-1 min-h-0 ${
          isVideoCandidate || showMediaPreview ? "flex flex-col overflow-hidden" : "overflow-auto"
        }`}
      >
        {isVideoCandidate ? (
          <VideoFilePreview
            key={targetKey}
            client={client}
            machineId={machineId}
            projectPath={projectPath}
            filePath={filePath}
            reloadToken={videoReloadToken}
            onMetadataLoaded={(meta) => setVideoMeta({ key: targetKey, ...meta })}
          />
        ) : (
          <>
            {activeErr && (
          <div className="p-4">
            <div
              role="alert"
              className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning font-mono"
            >
              {activeErr}
            </div>
          </div>
        )}
        {loading && !activeFile && !activeErr && (
          <p className="p-5 text-xs text-fg-muted">
            {t("files.loadingFile", { path: filePath })}
          </p>
        )}
        {activeFile && (
          <>
            {isUnsupportedBinary ? (
              <div className="p-4">
                <div
                  role="alert"
                  className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
                >
                  {t("files.unsupportedBinary", {
                    mime: activeFile.mime_type || t("files.unknownMime"),
                    size: formatFileSize(activeFile.size),
                  })}
                </div>
              </div>
            ) : showMediaPreview && mediaPreviewKind ? (
              <div className="flex-1 min-h-0 flex flex-col">
                <MediaFilePreview
                  key={`${targetKey}:${mediaPreviewKind}`}
                  file={activeFile}
                  filePath={filePath}
                  kind={mediaPreviewKind}
                  cachedBlobUrl={cachedMedia.url}
                  cachedDecodeErr={cachedMedia.error}
                  machineId={machineId}
                />
              </div>
            ) : previewKind === "markdown" && previewMode ? (
              <div className="max-w-[68ch] mx-auto px-5 py-6">
                <MarkdownContent
                  markdown={activeFile.content}
                  projectPath={projectPath}
                  onOpenFileLink={onOpenFileLink}
                />
              </div>
            ) : (
              <div className="min-h-full bg-code py-3 font-mono text-xs leading-5">
                <div
                  style={{
                    height: `${lineVirtualizer.getTotalSize()}px`,
                    width: "100%",
                    position: "relative",
                    flexShrink: 0,
                  }}
                >
                  {lineVirtualizer.getVirtualItems().map((vRow) => {
                    const num = vRow.index + 1;
                    const line = lines[vRow.index] ?? "";
                    const highlighted =
                      highlightStart !== undefined &&
                      num >= highlightStart &&
                      num <= (highlightEnd ?? highlightStart);
                    return (
                      <div
                        key={vRow.key}
                        data-index={vRow.index}
                        ref={lineVirtualizer.measureElement}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          transform: `translateY(${vRow.start}px)`,
                        }}
                        className={`flex gap-4 px-3 ${
                          highlighted ? "bg-accent-subtle border-l-2 border-accent" : ""
                        }`}
                      >
                        <span className="w-10 shrink-0 select-none text-right tabular-nums text-fg-faint">
                          {num}
                        </span>
                        <span className="whitespace-pre-wrap break-all text-code-fg">
                          {line || " "}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
          </>
        )}
      </div>
    </div>
  );
}
