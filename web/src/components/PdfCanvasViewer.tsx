import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Loader2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from "pdfjs-dist/types/src/display/api.js";
import type { FileContentResponse } from "@hydra/protocol";
import { formatFileSize, getFileBasename } from "../utils/mediaPreview.js";
import { useTranslation } from "../i18n/index.js";
import {
  PDF_DEFAULT_CONTAINER_WIDTH_PX,
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  classifyPdfError,
  computeActivePdfPage,
  computePdfPageRenderMetrics,
  computeRenderedPageWindow,
  formatPdfZoomPercent,
  resolvePdfBytes,
  stepPdfZoomIn,
  stepPdfZoomOut,
  supportsNativePdfViewer,
  type PdfErrorKind,
  type PdfPageDimensions,
} from "./pdfViewerState.js";

// Self-hosted same-origin worker bundled by Vite (strictly compliant with `worker-src 'self'`
// and zero external CDN requests). Uses pdfjs-dist legacy build for older Android/tablet Chrome.
const PDF_WORKER_URL = new URL(
  "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

if (pdfjsLib.GlobalWorkerOptions.workerSrc !== PDF_WORKER_URL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
}

export interface PdfDocumentLoader {
  load: (data: Uint8Array) => {
    promise: Promise<PDFDocumentProxy>;
    destroy: () => Promise<void> | void;
  };
}

const defaultPdfDocumentLoader: PdfDocumentLoader = {
  load(data: Uint8Array) {
    const task: PDFDocumentLoadingTask = pdfjsLib.getDocument({
      data,
      // Strict CSP compliance: never invoke eval/new Function inside pdf.js.
      isEvalSupported: false,
      // Keep rendering fully offline with local system font fallbacks (zero CDN requests).
      useSystemFonts: true,
      // Avoid older Android Chromium OffscreenCanvas 2D bugs inside Web Workers.
      isOffscreenCanvasSupported: false,
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    });
    return {
      promise: task.promise,
      destroy: () => task.destroy(),
    };
  },
};

export interface PdfCanvasViewerProps {
  file: FileContentResponse;
  filePath: string;
  blob: Blob | null;
  blobUrl: string | null;
  onDownload: () => void;
  onOpenNewTab: () => void;
  /** Optional dependency injection for unit testing without real PDF workers. */
  documentLoader?: PdfDocumentLoader;
  /** Optional override for unit testing native new-tab button visibility. */
  nativePdfViewerOverride?: boolean;
}

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  defaultDimensions: PdfPageDimensions;
  containerWidthPx: number;
  zoomScale: number;
  shouldRender: boolean;
  onRegisterNode: (pageNumber: number, node: HTMLDivElement | null) => void;
}

function isRenderingCancelledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "RenderingCancelledException";
}

function PdfPageCanvas({
  doc,
  pageNumber,
  defaultDimensions,
  containerWidthPx,
  zoomScale,
  shouldRender,
  onRegisterNode,
}: PdfPageCanvasProps) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const [dimensions, setDimensions] = useState<PdfPageDimensions>(defaultDimensions);
  const [rendered, setRendered] = useState(false);
  const [pageError, setPageError] = useState(false);

  useEffect(() => {
    setDimensions(defaultDimensions);
  }, [defaultDimensions.heightPt, defaultDimensions.widthPt]);

  const metrics = useMemo(
    () =>
      computePdfPageRenderMetrics({
        pageWidthPt: dimensions.widthPt,
        pageHeightPt: dimensions.heightPt,
        containerWidthPx,
        zoomScale,
        devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
      }),
    [containerWidthPx, dimensions.heightPt, dimensions.widthPt, zoomScale]
  );

  useEffect(() => {
    let cancelled = false;

    const cancelActiveRender = () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // Ignore cancellation errors on already-settled render tasks.
        }
        renderTaskRef.current = null;
      }
    };

    if (!shouldRender) {
      cancelActiveRender();
      const canvas = canvasRef.current;
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0;
        canvas.height = 0;
      }
      setRendered(false);
      setPageError(false);
      return;
    }

    const renderPage = async () => {
      setPageError(false);
      try {
        const page: PDFPageProxy = await doc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const nextDims: PdfPageDimensions = {
          widthPt: baseViewport.width,
          heightPt: baseViewport.height,
        };
        if (
          Math.abs(nextDims.widthPt - dimensions.widthPt) > 1 ||
          Math.abs(nextDims.heightPt - dimensions.heightPt) > 1
        ) {
          setDimensions(nextDims);
        }

        const pageMetrics = computePdfPageRenderMetrics({
          pageWidthPt: nextDims.widthPt,
          pageHeightPt: nextDims.heightPt,
          containerWidthPx,
          zoomScale,
          devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
        });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        cancelActiveRender();

        canvas.width = pageMetrics.canvasWidth;
        canvas.height = pageMetrics.canvasHeight;
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx || cancelled) return;

        // Paint crisp white paper backdrop before PDF.js draws page content.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderViewport = page.getViewport({ scale: pageMetrics.renderScale });
        const task = page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          intent: "display",
        });
        renderTaskRef.current = task;
        await task.promise;
        if (!cancelled && renderTaskRef.current === task) {
          renderTaskRef.current = null;
          setRendered(true);
        }
      } catch (err) {
        if (cancelled || isRenderingCancelledError(err)) {
          return;
        }
        setPageError(true);
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      cancelActiveRender();
    };
  }, [
    containerWidthPx,
    dimensions.heightPt,
    dimensions.widthPt,
    doc,
    pageNumber,
    shouldRender,
    zoomScale,
  ]);

  return (
    <div
      ref={(node) => onRegisterNode(pageNumber, node)}
      data-testid={`pdf-page-${pageNumber}`}
      data-pdf-page={pageNumber}
      data-pdf-rendered={rendered ? "true" : "false"}
      style={{
        width: `${metrics.cssWidth}px`,
        height: `${metrics.cssHeight}px`,
      }}
      className="relative shrink-0 mx-auto rounded-sm bg-white shadow-md ring-1 ring-black/10 overflow-hidden"
    >
      <canvas
        ref={canvasRef}
        data-testid={`pdf-canvas-${pageNumber}`}
        aria-label={t("media.pdfPageAria", { page: pageNumber })}
        style={{
          width: `${metrics.cssWidth}px`,
          height: `${metrics.cssHeight}px`,
        }}
        className="block"
      />
      {!rendered && (
        <div
          aria-hidden={!pageError || undefined}
          role={pageError ? "alert" : undefined}
          className="absolute inset-0 flex items-center justify-center bg-surface-subtle/80 text-[11px] text-fg-muted px-3 text-center"
        >
          {pageError ? (
            <span className="text-warning">{t("media.pdfPageAria", { page: pageNumber })}</span>
          ) : shouldRender ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <span className="tabular-nums">{pageNumber}</span>
          )}
        </div>
      )}
    </div>
  );
}

export function PdfCanvasViewer({
  file,
  filePath,
  blob,
  blobUrl,
  onDownload,
  onOpenNewTab,
  documentLoader = defaultPdfDocumentLoader,
  nativePdfViewerOverride,
}: PdfCanvasViewerProps) {
  const { t } = useTranslation();
  const basename = getFileBasename(filePath);
  const formattedSize = formatFileSize(file.size);
  const showOpenNewTab = nativePdfViewerOverride ?? supportsNativePdfViewer();

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const visibilityRatiosRef = useRef<Map<number, number>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [defaultPageDims, setDefaultPageDims] = useState<PdfPageDimensions>({
    widthPt: 612,
    heightPt: 792,
  });
  const [activePage, setActivePage] = useState(1);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1]));
  const [zoomScale, setZoomScale] = useState(PDF_ZOOM_DEFAULT);
  const [containerWidthPx, setContainerWidthPx] = useState(PDF_DEFAULT_CONTAINER_WIDTH_PX);
  const [loading, setLoading] = useState(true);
  const [errorKind, setErrorKind] = useState<PdfErrorKind | null>(null);
  const [errorDetail, setErrorDetail] = useState("");

  // Track scroll container width for Fit-Width scaling across mobile/tablet/desktop resizes.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const syncWidth = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 0) {
        setContainerWidthPx((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
      }
    };
    syncWidth();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(syncWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    if (typeof window !== "undefined") {
      window.addEventListener("resize", syncWidth);
      return () => window.removeEventListener("resize", syncWidth);
    }
    return undefined;
  }, [pdfDoc]);

  // Load PDF purely from local in-memory bytes and destroy document + worker on file change/unmount.
  useEffect(() => {
    let cancelled = false;
    let activeTask: ReturnType<PdfDocumentLoader["load"]> | null = null;
    let loadedDoc: PDFDocumentProxy | null = null;

    setLoading(true);
    setErrorKind(null);
    setErrorDetail("");
    setPdfDoc(null);
    setNumPages(0);
    setActivePage(1);
    setVisiblePages(new Set([1]));
    setZoomScale(PDF_ZOOM_DEFAULT);
    visibilityRatiosRef.current.clear();

    const run = async () => {
      try {
        const bytes = await resolvePdfBytes({ blob, file });
        if (cancelled) return;

        // Pass a fresh Uint8Array so PDF.js worker ownership transfer never detaches caller buffers.
        activeTask = documentLoader.load(bytes);
        const doc = await activeTask.promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        loadedDoc = doc;
        if (doc.numPages <= 0) {
          throw new Error("PDF document contains no pages");
        }

        const firstPage = await doc.getPage(1);
        if (cancelled) {
          void doc.destroy();
          return;
        }
        const vp = firstPage.getViewport({ scale: 1 });
        setDefaultPageDims({
          widthPt: vp.width > 0 ? vp.width : 612,
          heightPt: vp.height > 0 ? vp.height : 792,
        });
        setNumPages(doc.numPages);
        setActivePage(1);
        setVisiblePages(new Set([1]));
        setPdfDoc(doc);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setErrorKind(classifyPdfError(err));
        setErrorDetail(err instanceof Error ? err.message : "");
        setLoading(false);
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (activeTask) {
        try {
          void activeTask.destroy();
        } catch {
          // Ignore destroy errors during teardown.
        }
      }
      if (loadedDoc) {
        try {
          void loadedDoc.destroy();
        } catch {
          // Ignore destroy errors during teardown.
        }
      }
    };
  }, [blob, documentLoader, file]);

  // Observe visible PDF pages inside the scroll container for lazy rendering + offscreen eviction.
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || numPages <= 0 || typeof IntersectionObserver === "undefined") {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const rawPage = (entry.target as HTMLElement).dataset.pdfPage;
          const pageNum = rawPage ? Number.parseInt(rawPage, 10) : Number.NaN;
          if (!Number.isFinite(pageNum)) continue;
          if (entry.isIntersecting && entry.intersectionRatio > 0) {
            visibilityRatiosRef.current.set(pageNum, entry.intersectionRatio);
          } else {
            visibilityRatiosRef.current.delete(pageNum);
          }
        }
        const nextVisible = new Set<number>(visibilityRatiosRef.current.keys());
        setVisiblePages((prev) => {
          if (prev.size === nextVisible.size && Array.from(prev).every((p) => nextVisible.has(p))) {
            return prev;
          }
          return nextVisible;
        });
        setActivePage((prev) =>
          computeActivePdfPage(visibilityRatiosRef.current, prev, numPages)
        );
      },
      {
        root,
        rootMargin: "300px 0px",
        threshold: [0, 0.1, 0.25, 0.5, 0.75, 1],
      }
    );
    observerRef.current = observer;

    for (const node of pageNodesRef.current.values()) {
      observer.observe(node);
    }

    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
      }
    };
  }, [numPages]);

  const registerPageNode = useCallback((pageNumber: number, node: HTMLDivElement | null) => {
    const prev = pageNodesRef.current.get(pageNumber);
    if (prev && prev !== node) {
      observerRef.current?.unobserve(prev);
      pageNodesRef.current.delete(pageNumber);
    }
    if (node) {
      pageNodesRef.current.set(pageNumber, node);
      observerRef.current?.observe(node);
    }
  }, []);

  const renderedWindow = useMemo(
    () => computeRenderedPageWindow(visiblePages, activePage, numPages),
    [activePage, numPages, visiblePages]
  );

  const pageNumbers = useMemo(
    () => Array.from({ length: numPages }, (_, idx) => idx + 1),
    [numPages]
  );

  return (
    <div
      data-testid="media-pdf-preview"
      className="flex flex-col h-full min-h-0 bg-canvas"
    >
      {/* Responsive PDF Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-2 min-w-0 text-fg-muted tabular-nums">
          {numPages > 0 && (
            <span
              data-testid="pdf-page-indicator"
              className="font-medium text-fg-secondary shrink-0"
            >
              {activePage} / {numPages}
            </span>
          )}
          {numPages > 0 && <span aria-hidden="true" className="hidden sm:inline">·</span>}
          <span className="hidden sm:inline shrink-0">{formattedSize}</span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div
            role="group"
            aria-label={t("media.pdfZoomControlsAria")}
            className="inline-flex items-center rounded-md border border-line bg-surface p-0.5"
          >
            <button
              type="button"
              data-testid="pdf-zoom-out-btn"
              disabled={loading || !!errorKind || zoomScale <= PDF_ZOOM_MIN}
              onClick={() => setZoomScale((z) => stepPdfZoomOut(z))}
              title={t("media.pdfZoomOutTitle")}
              aria-label={t("media.pdfZoomOutAria")}
              className="h-5 w-6 inline-flex items-center justify-center rounded text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
            >
              <ZoomOut className="h-3 w-3" />
            </button>
            <button
              type="button"
              data-testid="pdf-zoom-reset-btn"
              disabled={loading || !!errorKind}
              onClick={() => setZoomScale(PDF_ZOOM_DEFAULT)}
              title={t("media.pdfFitWidthTitle")}
              aria-label={t("media.pdfFitWidthAria")}
              className="h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] tabular-nums text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
            >
              <span>{formatPdfZoomPercent(zoomScale)}</span>
              {zoomScale !== PDF_ZOOM_DEFAULT && <RotateCcw className="h-2.5 w-2.5" />}
            </button>
            <button
              type="button"
              data-testid="pdf-zoom-in-btn"
              disabled={loading || !!errorKind || zoomScale >= PDF_ZOOM_MAX}
              onClick={() => setZoomScale((z) => stepPdfZoomIn(z))}
              title={t("media.pdfZoomInTitle")}
              aria-label={t("media.pdfZoomInAria")}
              className="h-5 w-6 inline-flex items-center justify-center rounded text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
            >
              <ZoomIn className="h-3 w-3" />
            </button>
          </div>

          {showOpenNewTab && (
            <button
              type="button"
              data-testid="pdf-open-new-tab-btn"
              disabled={!blobUrl}
              onClick={onOpenNewTab}
              title={t("media.openPdfNewTabTitle")}
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
            >
              <ExternalLink className="h-3 w-3" />
              <span className="hidden sm:inline">{t("media.openInNewTab")}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="pdf-download-btn"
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

      {/* Scrollable PDF Canvas Viewport */}
      <div
        ref={scrollContainerRef}
        data-testid="pdf-scroll-container"
        className="flex-1 min-h-0 overflow-auto bg-surface-subtle/70 px-3 py-4"
      >
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-fg-muted">
            <Loader2 className="h-5 w-5 animate-spin text-accent-text" />
            <span>{t("media.preparingPdf")}</span>
          </div>
        ) : errorKind ? (
          <div className="max-w-md mx-auto py-8">
            <div
              role="alert"
              data-testid="pdf-render-error"
              className="rounded-xl border border-warning-line bg-warning-subtle p-4 text-xs text-warning space-y-3"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <p className="font-medium">
                    {errorKind === "password"
                      ? t("media.pdfPasswordProtected", { name: basename })
                      : t("media.pdfRenderFailed", { name: basename })}
                  </p>
                  {errorDetail && (
                    <p className="text-[11px] opacity-80 break-words">{errorDetail}</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={!blobUrl}
                onClick={onDownload}
                className="inline-flex items-center gap-1.5 rounded-lg border border-warning-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-40 transition"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{t("media.download")}</span>
              </button>
            </div>
          </div>
        ) : pdfDoc ? (
          <div className="flex flex-col items-center gap-3">
            {pageNumbers.map((pageNum) => (
              <PdfPageCanvas
                key={pageNum}
                doc={pdfDoc}
                pageNumber={pageNum}
                defaultDimensions={defaultPageDims}
                containerWidthPx={containerWidthPx}
                zoomScale={zoomScale}
                shouldRender={renderedWindow.has(pageNum)}
                onRegisterNode={registerPageNode}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
