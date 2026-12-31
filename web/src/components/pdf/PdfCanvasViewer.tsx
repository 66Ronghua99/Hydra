import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Download, Loader2 } from "lucide-react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import type { FileContentResponse } from "@hydra/protocol";
import { formatFileSize, getFileBasename } from "../../utils/mediaPreview.js";
import { useTranslation } from "../../i18n/index.js";
import {
  defaultPdfDocumentLoader,
  type PdfDocumentLoader,
  type PdfLoadingHandle,
} from "./pdfDocumentLoader.js";
import { PdfPageCanvas } from "./PdfPageCanvas.js";
import { PdfToolbar } from "./PdfToolbar.js";
import { attachPinchZoomAndPan } from "../MediaFilePreviewGestures.js";
import {
  PDF_DEFAULT_CONTAINER_WIDTH_PX,
  PDF_MOBILE_MAX_CONCURRENT_PAGES,
  PDF_MOBILE_RENDER_BUFFER_PAGES,
  PDF_RENDER_BUFFER_PAGES,
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  classifyPdfError,
  computeActivePdfPage,
  computeRenderedPageWindow,
  getInlinePdfPageCount,
  isMobilePdfViewport,
  resolvePdfBytes,
  stepPdfZoomIn,
  stepPdfZoomOut,
  supportsNativePdfViewer,
  type PdfErrorKind,
  type PdfPageDimensions,
} from "./pdfViewerState.js";

function safeDestroy(target: { destroy: () => Promise<void> | void } | null | undefined): void {
  if (!target) return;
  try {
    void Promise.resolve(target.destroy()).catch(() => {});
  } catch {
    // Ignore synchronous teardown errors.
  }
}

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
  const zoomScaleRef = useRef(zoomScale);
  zoomScaleRef.current = zoomScale;
  const [containerWidthPx, setContainerWidthPx] = useState(PDF_DEFAULT_CONTAINER_WIDTH_PX);
  const [loading, setLoading] = useState(true);
  const [errorKind, setErrorKind] = useState<PdfErrorKind | null>(null);
  const [errorDetail, setErrorDetail] = useState("");

  const { renderedPages, truncated: pagesTruncated } = useMemo(
    () => getInlinePdfPageCount(numPages),
    [numPages]
  );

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

  useEffect(() => {
    let cancelled = false;
    let activeTask: PdfLoadingHandle | null = null;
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

        activeTask = documentLoader.load(bytes);
        const doc = await activeTask.promise;
        if (cancelled) {
          safeDestroy(doc);
          return;
        }
        loadedDoc = doc;
        if (doc.numPages <= 0) {
          throw new Error("PDF document contains no pages");
        }

        const firstPage = await doc.getPage(1);
        if (cancelled) {
          safeDestroy(doc);
          loadedDoc = null;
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
        if (loadedDoc) {
          safeDestroy(loadedDoc);
          loadedDoc = null;
          activeTask = null;
        }
        if (cancelled) return;
        setErrorKind(classifyPdfError(err));
        setErrorDetail(err instanceof Error ? err.message : "");
        setLoading(false);
      }
    };

    void run();

    return () => {
      cancelled = true;
      const target = loadedDoc ?? activeTask;
      loadedDoc = null;
      activeTask = null;
      safeDestroy(target);
    };
  }, [blob, documentLoader, file]);

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || renderedPages <= 0 || typeof IntersectionObserver === "undefined") {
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
        setVisiblePages((prev) =>
          prev.size === nextVisible.size && Array.from(prev).every((p) => nextVisible.has(p))
            ? prev
            : nextVisible
        );
        setActivePage((prev) =>
          computeActivePdfPage(visibilityRatiosRef.current, prev, renderedPages)
        );
      },
      { root, rootMargin: "300px 0px", threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] }
    );
    observerRef.current = observer;
    for (const node of pageNodesRef.current.values()) {
      observer.observe(node);
    }

    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [renderedPages]);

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

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    return attachPinchZoomAndPan(el, {
      minZoom: PDF_ZOOM_MIN,
      maxZoom: PDF_ZOOM_MAX,
      getZoom: () => zoomScaleRef.current,
      setZoom: setZoomScale,
    });
  }, [pdfDoc]);

  const mobileViewport = isMobilePdfViewport(containerWidthPx);
  const renderedWindow = useMemo(
    () =>
      computeRenderedPageWindow(
        visiblePages,
        activePage,
        renderedPages,
        mobileViewport ? PDF_MOBILE_RENDER_BUFFER_PAGES : PDF_RENDER_BUFFER_PAGES,
        mobileViewport ? PDF_MOBILE_MAX_CONCURRENT_PAGES : undefined
      ),
    [activePage, mobileViewport, renderedPages, visiblePages]
  );
  const pageNumbers = useMemo(
    () => Array.from({ length: renderedPages }, (_, idx) => idx + 1),
    [renderedPages]
  );

  return (
    <div data-testid="media-pdf-preview" className="flex flex-col h-full min-h-0 bg-canvas">
      <PdfToolbar
        basename={basename}
        formattedSize={formattedSize}
        activePage={activePage}
        numPages={numPages}
        zoomScale={zoomScale}
        controlsDisabled={loading || !!errorKind}
        canDownload={Boolean(blobUrl)}
        showOpenNewTab={showOpenNewTab}
        onZoomOut={() => setZoomScale((z) => stepPdfZoomOut(z))}
        onZoomReset={() => setZoomScale(PDF_ZOOM_DEFAULT)}
        onZoomIn={() => setZoomScale((z) => stepPdfZoomIn(z))}
        onOpenNewTab={onOpenNewTab}
        onDownload={onDownload}
      />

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
            {pagesTruncated && (
              <div
                role="status"
                data-testid="pdf-truncated-banner"
                className="w-full max-w-2xl flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-[11px] text-warning"
              >
                <span className="min-w-0">
                  {t("media.pdfPagesTruncated", { shown: renderedPages, total: numPages })}
                </span>
                <button
                  type="button"
                  disabled={!blobUrl}
                  onClick={onDownload}
                  className="shrink-0 inline-flex items-center gap-1 rounded-md border border-warning-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg disabled:opacity-40 transition"
                >
                  <Download className="h-3 w-3" />
                  <span>{t("media.download")}</span>
                </button>
              </div>
            )}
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
