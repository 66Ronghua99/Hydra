import React, { Suspense, useEffect, useRef, useState } from "react";
import { Download, Loader2, Maximize2, Minimize2 } from "lucide-react";
import type { FileContentResponse } from "@hydra/protocol";
import {
  createMediaPreviewBlob,
  formatFileSize,
  getFileBasename,
  triggerBlobDownload,
  type MediaPreviewKind,
} from "../utils/mediaPreview.js";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import { DEFAULT_LOCALE, translate, useTranslation, type Locale } from "../i18n/index.js";
import type { PdfCanvasViewerProps } from "./pdf/PdfCanvasViewer.js";
import { attachPinchZoomAndPan } from "./MediaFilePreviewGestures.js";

const IMAGE_PINCH_ZOOM_MIN = 1;
const IMAGE_PINCH_ZOOM_MAX = 4;

const LazyPdfCanvasViewer = React.lazy(() =>
  import("./pdf/PdfCanvasViewer.js").then((m) => ({ default: m.PdfCanvasViewer }))
);

export type ImageZoomMode = "fit" | "actual";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface MediaFilePreviewProps {
  file: FileContentResponse;
  filePath: string;
  kind: MediaPreviewKind;
  /**
   * Optional cache-owned `blob:` URL (managed by `runtimeMemoryCache`).
   * When provided, this component pins the URL for its mounted lifetime and
   * NEVER revokes it on unmount; ownership & eviction stay with the cache.
   */
  cachedBlobUrl?: string | null;
  /** Optional decode error precomputed when creating `cachedBlobUrl`. */
  cachedDecodeErr?: string;
  /** Machine scope for cache-owned blob URL pinning. */
  machineId?: string;
}

export interface MediaFilePreviewViewProps {
  file: FileContentResponse;
  filePath: string;
  kind: MediaPreviewKind;
  blob?: Blob | null;
  blobUrl: string | null;
  decodeErr: string;
  imgLoadErr: boolean;
  zoomMode: ImageZoomMode;
  zoomScale?: number;
  naturalSize: ImageDimensions | null;
  onZoomChange: (mode: ImageZoomMode) => void;
  onZoomScaleChange?: (scale: number) => void;
  onImageLoad: (size: ImageDimensions) => void;
  onImageError: () => void;
  onDownload: () => void;
  onOpenNewTab: () => void;
  /** Optional override for synchronous unit tests of PDF rendering without React.lazy suspense. */
  pdfViewerComponent?: React.ComponentType<PdfCanvasViewerProps>;
}

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "linear-gradient(45deg, rgba(128, 128, 128, 0.08) 25%, transparent 25%), " +
    "linear-gradient(-45deg, rgba(128, 128, 128, 0.08) 25%, transparent 25%), " +
    "linear-gradient(45deg, transparent 75%, rgba(128, 128, 128, 0.08) 75%), " +
    "linear-gradient(-45deg, transparent 75%, rgba(128, 128, 128, 0.08) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
};

export function bindMediaPreviewObjectUrl(
  file: FileContentResponse,
  kind: MediaPreviewKind,
  callbacks: {
    onUrl: (url: string) => void;
    onBlob?: (blob: Blob) => void;
    onError: (message: string) => void;
  },
  urlApi: Pick<typeof URL, "createObjectURL" | "revokeObjectURL"> = URL,
  locale: Locale = DEFAULT_LOCALE
): () => void {
  let createdUrl: string | null = null;
  try {
    const blob = createMediaPreviewBlob(file, kind);
    createdUrl = urlApi.createObjectURL(blob);
    callbacks.onBlob?.(blob);
    callbacks.onUrl(createdUrl);
  } catch (err) {
    if (createdUrl !== null) {
      urlApi.revokeObjectURL(createdUrl);
      createdUrl = null;
    }
    callbacks.onError(
      err instanceof Error ? err.message : translate(locale, "media.decodeFailed")
    );
    return () => {};
  }

  return () => {
    if (createdUrl !== null) {
      urlApi.revokeObjectURL(createdUrl);
      createdUrl = null;
    }
  };
}

export function MediaFilePreviewView({
  file,
  filePath,
  kind,
  blob = null,
  blobUrl,
  decodeErr,
  imgLoadErr,
  zoomMode,
  zoomScale = 1,
  naturalSize,
  onZoomChange,
  onZoomScaleChange,
  onImageLoad,
  onImageError,
  onDownload,
  onOpenNewTab,
  pdfViewerComponent,
}: MediaFilePreviewViewProps) {
  const { t } = useTranslation();
  const basename = getFileBasename(filePath);
  const formattedSize = formatFileSize(file.size);
  const imgViewportRef = useRef<HTMLDivElement | null>(null);
  const zoomScaleRef = useRef(zoomScale);
  zoomScaleRef.current = zoomScale;
  const zoomModeRef = useRef(zoomMode);
  zoomModeRef.current = zoomMode;
  const onZoomScaleChangeRef = useRef(onZoomScaleChange);
  onZoomScaleChangeRef.current = onZoomScaleChange;

  useEffect(() => {
    const el = imgViewportRef.current;
    if (!el || kind === "pdf" || !onZoomScaleChangeRef.current) return;
    return attachPinchZoomAndPan(el, {
      minZoom: IMAGE_PINCH_ZOOM_MIN,
      maxZoom: IMAGE_PINCH_ZOOM_MAX,
      getZoom: () => zoomScaleRef.current,
      setZoom: (next) => onZoomScaleChangeRef.current?.(next),
      canPan: () => zoomModeRef.current === "actual" || zoomScaleRef.current > 1,
    });
  }, [kind, blobUrl]);

  if (decodeErr) {
    return (
      <div className="p-4">
        <div
          role="alert"
          className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
        >
          {t("media.unableToPreview", { name: basename, error: decodeErr })}
        </div>
      </div>
    );
  }

  if (kind === "pdf") {
    const PdfViewer = pdfViewerComponent ?? LazyPdfCanvasViewer;
    const loadingFallback = (
      <div
        data-testid="media-pdf-preview"
        className="flex flex-col h-full min-h-0 bg-canvas items-center justify-center gap-2 p-6 text-xs text-fg-muted"
      >
        <Loader2 className="h-5 w-5 animate-spin text-accent-text" />
        <span>{t("media.preparingPdf")}</span>
      </div>
    );

    if (!blob && !blobUrl && file.encoding !== "base64") {
      return loadingFallback;
    }

    return (
      <Suspense fallback={loadingFallback}>
        <PdfViewer
          file={file}
          filePath={filePath}
          blob={blob}
          blobUrl={blobUrl}
          onDownload={onDownload}
          onOpenNewTab={onOpenNewTab}
        />
      </Suspense>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-canvas">
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-2 text-fg-muted tabular-nums">
          {naturalSize && (
            <span>
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
          {naturalSize && <span aria-hidden="true">·</span>}
          <span>{formattedSize}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <div
            role="group"
            aria-label={t("media.imageZoomModeAria")}
            className="inline-flex items-center rounded-md border border-line bg-surface p-0.5"
          >
            <button
              type="button"
              aria-pressed={zoomMode === "fit"}
              onClick={() => onZoomChange("fit")}
              title={t("media.fitTitle")}
              className={`h-5 inline-flex items-center gap-1 rounded px-2 text-[11px] transition ${
                zoomMode === "fit"
                  ? "bg-accent-subtle text-accent-text font-medium"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <Minimize2 className="h-3 w-3" />
              <span>{t("media.fit")}</span>
            </button>
            <button
              type="button"
              aria-pressed={zoomMode === "actual"}
              onClick={() => onZoomChange("actual")}
              title={t("media.actualTitle")}
              className={`h-5 inline-flex items-center gap-1 rounded px-2 text-[11px] transition ${
                zoomMode === "actual"
                  ? "bg-accent-subtle text-accent-text font-medium"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <Maximize2 className="h-3 w-3" />
              <span>100%</span>
            </button>
          </div>
          <button
            type="button"
            disabled={!blobUrl}
            onClick={onDownload}
            title={t("media.downloadTitle", { name: basename })}
            className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            <Download className="h-3 w-3" />
            <span>{t("media.download")}</span>
          </button>
        </div>
      </div>

      <div
        ref={imgViewportRef}
        data-testid="media-image-viewport"
        className={`flex-1 min-h-0 overflow-auto p-4 bg-surface-subtle ${
          zoomMode === "fit" && zoomScale <= 1
            ? "flex items-center justify-center"
            : "flex items-start justify-start"
        }`}
        style={CHECKERBOARD_STYLE}
      >
        {imgLoadErr ? (
          <div
            role="alert"
            className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
          >
            {t("media.imageRenderFailed", { name: basename })}
          </div>
        ) : blobUrl ? (
          <img
            src={blobUrl}
            alt={basename}
            draggable={false}
            style={
              zoomScale > 1
                ? zoomMode === "actual" && naturalSize
                  ? {
                      width: `${Math.round(naturalSize.width * zoomScale)}px`,
                      height: `${Math.round(naturalSize.height * zoomScale)}px`,
                    }
                  : {
                      width: `${Math.round(zoomScale * 100)}%`,
                      maxWidth: "none",
                      height: "auto",
                    }
                : undefined
            }
            onLoad={(ev) => {
              const img = ev.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                onImageLoad({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onError={onImageError}
            className={
              zoomMode === "fit" && zoomScale <= 1
                ? "max-w-full max-h-full w-auto h-auto object-contain rounded shadow-sm select-none"
                : "max-w-none rounded shadow-sm select-none"
            }
          />
        ) : (
          <p className="text-xs text-fg-muted">{t("media.preparingImage")}</p>
        )}
      </div>
    </div>
  );
}

/**
 * Opens a same-origin `blob:` URL in a new tab safely on iOS Safari / PWA.
 * CRITICAL: Never pass `"noopener,noreferrer"` for `blob:` URLs — doing so severs
 * the browsing context on iOS WebKit and causes a blank white tab.
 * Falls back to a synthetic same-origin `<a target="_blank">` click if `window.open`
 * returns `null` (e.g., iOS standalone PWA popup suppression).
 */
export function openBlobUrlInNewTab(
  blobUrl: string,
  win: (Pick<Window, "open"> & {
    location?: Pick<Location, "origin">;
    __TAURI_INTERNALS__?: unknown;
    __HYDRA_MOBILE_BRIDGE__?: unknown;
  }) | undefined = typeof window !== "undefined" ? window : undefined,
  doc: Pick<Document, "createElement" | "body"> | undefined = typeof document !== "undefined"
    ? document
    : undefined
): boolean {
  if (!blobUrl || !blobUrl.startsWith("blob:")) return false;
  if (win && ("__TAURI_INTERNALS__" in win || "__HYDRA_MOBILE_BRIDGE__" in win)) {
    return false;
  }
  const currentOrigin = win?.location?.origin;
  if (currentOrigin && currentOrigin !== "null") {
    if (!blobUrl.startsWith(`blob:${currentOrigin}/`)) {
      return false;
    }
  }
  if (win && typeof win.open === "function") {
    const opened = win.open(blobUrl, "_blank");
    if (opened) return true;
  }
  if (doc && typeof doc.createElement === "function" && doc.body) {
    const a = doc.createElement("a");
    a.href = blobUrl;
    a.target = "_blank";
    a.style.display = "none";
    doc.body.appendChild(a);
    try {
      a.click();
    } finally {
      doc.body.removeChild(a);
    }
    return true;
  }
  return false;
}

export function MediaFilePreview({
  file,
  filePath,
  kind,
  cachedBlobUrl,
  cachedDecodeErr,
  machineId,
}: MediaFilePreviewProps) {
  const { locale, t } = useTranslation();
  const usesExternalCache = cachedBlobUrl !== undefined || cachedDecodeErr !== undefined;
  const [localBlobUrl, setLocalBlobUrl] = useState<string | null>(null);
  const [localBlob, setLocalBlob] = useState<Blob | null>(null);
  const [localDecodeErr, setLocalDecodeErr] = useState("");
  const [downloadWarn, setDownloadWarn] = useState("");
  const [imgLoadErr, setImgLoadErr] = useState(false);
  const [zoomMode, setZoomMode] = useState<ImageZoomMode>("fit");
  const [zoomScale, setZoomScale] = useState(1);
  const [naturalSize, setNaturalSize] = useState<ImageDimensions | null>(null);

  useEffect(() => {
    setImgLoadErr(false);
    setDownloadWarn("");
    setNaturalSize(null);
    setZoomMode("fit");
    setZoomScale(1);

    if (usesExternalCache) {
      setLocalBlobUrl(null);
      setLocalBlob(null);
      setLocalDecodeErr("");
      if (!cachedBlobUrl) {
        return;
      }
      return fileBlobCache.pinBlobUrl(cachedBlobUrl, machineId);
    }

    setLocalBlobUrl(null);
    setLocalBlob(null);
    setLocalDecodeErr("");

    return bindMediaPreviewObjectUrl(
      file,
      kind,
      {
        onUrl: setLocalBlobUrl,
        onBlob: setLocalBlob,
        onError: setLocalDecodeErr,
      },
      URL,
      locale
    );
  }, [cachedBlobUrl, cachedDecodeErr, file, kind, locale, machineId, usesExternalCache]);

  const blobUrl = usesExternalCache ? (cachedBlobUrl ?? null) : localBlobUrl;
  const blob = usesExternalCache ? fileBlobCache.getBlobByUrl(cachedBlobUrl) : localBlob;
  const decodeErr = usesExternalCache ? (cachedDecodeErr ?? "") : localDecodeErr;

  const handleDownload = () => {
    if (!blob && !blobUrl) return;
    setDownloadWarn("");
    void triggerBlobDownload(blob ?? blobUrl!, filePath, file.mime_type, {
      onTooLarge: () => setDownloadWarn(t("media.downloadTooLargeNative")),
    });
  };

  const handleOpenNewTab = () => {
    if (!blobUrl) return;
    openBlobUrlInNewTab(blobUrl);
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {downloadWarn && (
        <div
          role="alert"
          data-testid="media-download-warning"
          className="shrink-0 border-b border-warning-line bg-warning-subtle px-3 py-1.5 text-[11px] text-warning"
        >
          {downloadWarn}
        </div>
      )}
      <MediaFilePreviewView
        file={file}
        filePath={filePath}
        kind={kind}
        blob={blob}
        blobUrl={blobUrl}
        decodeErr={decodeErr}
        imgLoadErr={imgLoadErr}
        zoomMode={zoomMode}
        zoomScale={zoomScale}
        naturalSize={naturalSize}
        onZoomChange={(mode) => {
          setZoomMode(mode);
          setZoomScale(1);
        }}
        onZoomScaleChange={setZoomScale}
        onImageLoad={setNaturalSize}
        onImageError={() => setImgLoadErr(true)}
        onDownload={handleDownload}
        onOpenNewTab={handleOpenNewTab}
      />
    </div>
  );
}
