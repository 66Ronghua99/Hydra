import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from "pdfjs-dist/types/src/display/api.js";
import { useTranslation } from "../../i18n/index.js";
import { isRenderingCancelledError } from "./pdfDocumentLoader.js";
import {
  computePdfPageRenderMetrics,
  type PdfPageDimensions,
} from "./pdfViewerState.js";

export interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  defaultDimensions: PdfPageDimensions;
  containerWidthPx: number;
  zoomScale: number;
  shouldRender: boolean;
  onRegisterNode: (pageNumber: number, node: HTMLDivElement | null) => void;
}

/**
 * Single-page lazy PDF `<canvas>` renderer with HiDPI scaling, active `renderTask.cancel()`
 * teardown on zoom/resize/unmount, offscreen canvas bitmap & worker page resource eviction,
 * and guaranteed canvas GPU backing-store release on unmount.
 */
export function PdfPageCanvas({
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
  const pageProxyRef = useRef<PDFPageProxy | null>(null);
  const [dimensions, setDimensions] = useState<PdfPageDimensions>(defaultDimensions);
  const [rendered, setRendered] = useState(false);
  const [pageError, setPageError] = useState(false);

  // Memoize ref callback so zoom/re-renders never churn IntersectionObserver unobserve/observe.
  const handleContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      onRegisterNode(pageNumber, node);
    },
    [onRegisterNode, pageNumber]
  );

  // Capture canvas node before React 19 passive cleanup nulls canvasRef.current so
  // switching files or closing FileViewerModal always releases GPU/RAM bitmap backing stores.
  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (pageProxyRef.current) {
        try {
          pageProxyRef.current.cleanup();
        } catch {
          // Ignore cleanup errors during teardown.
        }
        pageProxyRef.current = null;
      }
    };
  }, []);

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

    const releasePageProxy = () => {
      if (pageProxyRef.current) {
        try {
          pageProxyRef.current.cleanup();
        } catch {
          // Ignore cleanup errors on already-released page proxies.
        }
        pageProxyRef.current = null;
      }
    };

    if (!shouldRender) {
      cancelActiveRender();
      const canvas = canvasRef.current;
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        canvas.width = 0;
        canvas.height = 0;
      }
      releasePageProxy();
      setRendered(false);
      setPageError(false);
      return;
    }

    const renderPage = async () => {
      setPageError(false);
      try {
        const page: PDFPageProxy = await doc.getPage(pageNumber);
        if (cancelled) return;
        pageProxyRef.current = page;

        const baseViewport = page.getViewport({ scale: 1 });
        const nextDims: PdfPageDimensions = {
          widthPt: baseViewport.width,
          heightPt: baseViewport.height,
        };
        // If a mixed-size page differs from the current box dimensions, update state and let
        // the re-render trigger a single clean page.render() instead of starting one to cancel.
        if (
          Math.abs(nextDims.widthPt - dimensions.widthPt) > 1 ||
          Math.abs(nextDims.heightPt - dimensions.heightPt) > 1
        ) {
          setDimensions(nextDims);
          return;
        }

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        cancelActiveRender();

        canvas.width = metrics.canvasWidth;
        canvas.height = metrics.canvasHeight;
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx || cancelled) return;

        // Paint crisp white paper backdrop before PDF.js draws page content.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderViewport = page.getViewport({ scale: metrics.renderScale });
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
    doc,
    metrics.canvasHeight,
    metrics.canvasWidth,
    metrics.renderScale,
    dimensions.heightPt,
    dimensions.widthPt,
    pageNumber,
    shouldRender,
  ]);

  return (
    <div
      ref={handleContainerRef}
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
        width={0}
        height={0}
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
