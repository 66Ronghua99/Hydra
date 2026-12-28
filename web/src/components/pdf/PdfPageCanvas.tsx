import React, { useEffect, useMemo, useRef, useState } from "react";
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
 * teardown on zoom/resize/unmount, and offscreen canvas bitmap eviction when scrolled out
 * of the active viewport buffer window.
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
