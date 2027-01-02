import type { FileContentResponse } from "@hydra/protocol";
import { decodeBase64ToBlob, PREVIEWABLE_PDF_MIME } from "../../utils/mediaPreview.js";
import { isNativeWebViewShell, type NativeWebViewShellWindow } from "../../utils/pwa.js";

export const PDF_ZOOM_MIN = 0.5;
export const PDF_ZOOM_MAX = 2.5;
export const PDF_ZOOM_STEP = 0.25;
export const PDF_ZOOM_DEFAULT = 1;

/** Cap HiDPI backing store at 2x and 8.4 MP per page (4.2 MP on mobile viewports) to prevent OOM. */
export const PDF_MAX_DPR = 2;
export const PDF_MAX_CANVAS_PIXELS = 8_388_608;
export const PDF_MOBILE_VIEWPORT_BREAKPOINT_PX = 768;
export const PDF_MOBILE_MAX_CANVAS_PIXELS = 4_194_304;
export const PDF_RENDER_BUFFER_PAGES = 1;
export const PDF_MOBILE_RENDER_BUFFER_PAGES = 0;
export const PDF_MOBILE_MAX_CONCURRENT_PAGES = 2;
/** Hard cap on inline rendered page nodes to prevent DOM / IntersectionObserver amplification DoS. */
export const PDF_MAX_INLINE_PAGES = 500;

export function isMobilePdfViewport(containerWidthPx: number): boolean {
  return (
    Number.isFinite(containerWidthPx) &&
    containerWidthPx > 0 &&
    containerWidthPx < PDF_MOBILE_VIEWPORT_BREAKPOINT_PX
  );
}

export const PDF_DEFAULT_CONTAINER_WIDTH_PX = 640;
export const PDF_CONTAINER_HORIZONTAL_PADDING_PX = 24;
export const PDF_MIN_DISPLAY_WIDTH_PX = 240;

export interface PdfPageDimensions {
  widthPt: number;
  heightPt: number;
}

export interface PdfPageRenderMetrics {
  cssWidth: number;
  cssHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  displayScale: number;
  renderScale: number;
  effectiveDpr: number;
}

export function clampPdfZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return PDF_ZOOM_DEFAULT;
  const clamped = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function stepPdfZoomIn(current: number): number {
  return clampPdfZoom(current + PDF_ZOOM_STEP);
}

export function stepPdfZoomOut(current: number): number {
  return clampPdfZoom(current - PDF_ZOOM_STEP);
}

export function formatPdfZoomPercent(zoom: number): string {
  return `${Math.round(clampPdfZoom(zoom) * 100)}%`;
}

/**
 * Computes responsive Fit-Width CSS dimensions and HiDPI backing-store pixel dimensions
 * for a single PDF page while capping DPR and total canvas pixels to protect older devices.
 */
export function computePdfPageRenderMetrics(opts: {
  pageWidthPt: number;
  pageHeightPt: number;
  containerWidthPx: number;
  zoomScale: number;
  devicePixelRatio?: number;
  isMobile?: boolean;
}): PdfPageRenderMetrics {
  const safeWidthPt =
    opts.pageWidthPt > 0 && Number.isFinite(opts.pageWidthPt) ? opts.pageWidthPt : 612;
  const safeHeightPt =
    opts.pageHeightPt > 0 && Number.isFinite(opts.pageHeightPt) ? opts.pageHeightPt : 792;
  const rawContainer =
    opts.containerWidthPx > 0 && Number.isFinite(opts.containerWidthPx)
      ? opts.containerWidthPx
      : PDF_DEFAULT_CONTAINER_WIDTH_PX;
  const mobile = opts.isMobile ?? isMobilePdfViewport(rawContainer);
  const maxCanvasPixels = mobile ? PDF_MOBILE_MAX_CANVAS_PIXELS : PDF_MAX_CANVAS_PIXELS;
  const availableWidth = Math.max(
    PDF_MIN_DISPLAY_WIDTH_PX,
    rawContainer - PDF_CONTAINER_HORIZONTAL_PADDING_PX
  );
  const zoom = clampPdfZoom(opts.zoomScale);
  const fitScale = availableWidth / safeWidthPt;
  const displayScale = fitScale * zoom;
  const cssWidth = Math.max(1, Math.round(safeWidthPt * displayScale));
  const cssHeight = Math.max(1, Math.round(safeHeightPt * displayScale));

  const rawDpr =
    typeof opts.devicePixelRatio === "number" &&
    Number.isFinite(opts.devicePixelRatio) &&
    opts.devicePixelRatio > 0
      ? opts.devicePixelRatio
      : 1;
  let effectiveDpr = Math.min(PDF_MAX_DPR, Math.max(1, rawDpr));

  const rawPixels = cssWidth * effectiveDpr * (cssHeight * effectiveDpr);
  if (rawPixels > maxCanvasPixels) {
    effectiveDpr = Math.max(
      0.5,
      Math.sqrt(maxCanvasPixels / Math.max(1, cssWidth * cssHeight))
    );
  }

  const canvasWidth = Math.max(1, Math.round(cssWidth * effectiveDpr));
  const canvasHeight = Math.max(1, Math.round(cssHeight * effectiveDpr));
  const renderScale = displayScale * effectiveDpr;

  return {
    cssWidth,
    cssHeight,
    canvasWidth,
    canvasHeight,
    displayScale,
    renderScale,
    effectiveDpr,
  };
}

/**
 * Bounds the number of inline page containers mounted in the DOM so a crafted PDF
 * declaring tens of thousands of pages cannot freeze mobile/tablet browsers.
 */
export function getInlinePdfPageCount(numPages: number): {
  renderedPages: number;
  truncated: boolean;
} {
  if (!Number.isFinite(numPages) || numPages <= 0) {
    return { renderedPages: 0, truncated: false };
  }
  const safeTotal = Math.floor(numPages);
  if (safeTotal > PDF_MAX_INLINE_PAGES) {
    return { renderedPages: PDF_MAX_INLINE_PAGES, truncated: true };
  }
  return { renderedPages: safeTotal, truncated: false };
}

/**
 * Picks the currently active page number from IntersectionObserver visibility ratios.
 */
export function computeActivePdfPage(
  visibilityRatios: ReadonlyMap<number, number>,
  fallbackPage: number,
  numPages: number
): number {
  if (numPages <= 0) return 1;
  let bestPage = -1;
  let bestRatio = 0;
  for (const [pageNum, ratio] of visibilityRatios.entries()) {
    if (pageNum < 1 || pageNum > numPages || ratio <= 0) continue;
    if (ratio > bestRatio || (ratio === bestRatio && (bestPage === -1 || pageNum < bestPage))) {
      bestRatio = ratio;
      bestPage = pageNum;
    }
  }
  if (bestPage !== -1) return bestPage;
  return Math.min(numPages, Math.max(1, fallbackPage));
}

/**
 * Computes the bounded set of page numbers that should keep rendered `<canvas>` bitmaps
 * (visible pages plus +/- `buffer` neighbors). Pages outside this window release their
 * canvas backing store to prevent OOM on long PDFs.
 */
export function computeRenderedPageWindow(
  visiblePages: ReadonlySet<number>,
  activePage: number,
  numPages: number,
  buffer = PDF_RENDER_BUFFER_PAGES,
  maxConcurrentPages?: number
): Set<number> {
  const out = new Set<number>();
  if (numPages <= 0) return out;
  const safeBuffer = Math.max(0, Math.floor(buffer));
  const anchors = visiblePages.size > 0 ? Array.from(visiblePages) : [activePage];

  for (const anchor of anchors) {
    if (anchor < 1 || anchor > numPages) continue;
    const start = Math.max(1, anchor - safeBuffer);
    const end = Math.min(numPages, anchor + safeBuffer);
    for (let p = start; p <= end; p += 1) {
      out.add(p);
    }
  }
  if (out.size === 0) {
    out.add(1);
  }
  if (
    typeof maxConcurrentPages === "number" &&
    Number.isFinite(maxConcurrentPages) &&
    maxConcurrentPages >= 1 &&
    out.size > maxConcurrentPages
  ) {
    const cap = Math.floor(maxConcurrentPages);
    const prioritized = Array.from(out).sort(
      (a, b) => Math.abs(a - activePage) - Math.abs(b - activePage) || a - b
    );
    return new Set(prioritized.slice(0, cap));
  }
  return out;
}

/**
 * Detects whether the current browser reliably supports opening a `blob:` PDF inline
 * in a new tab. Returns `false` inside Desktop Tauri / Android native WebView shells
 * (where `blob:` new-tab popups are blocked), on mobile/tablet user agents (where
 * Android Chrome turns `blob:` tabs into forced downloads), and whenever
 * `navigator.pdfViewerEnabled` is not explicitly `true`.
 */
export function supportsNativePdfViewer(
  nav: { pdfViewerEnabled?: boolean; userAgent?: string } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
  win: NativeWebViewShellWindow | undefined =
    typeof window !== "undefined"
      ? (window as unknown as NativeWebViewShellWindow)
      : undefined
): boolean {
  if (isNativeWebViewShell(win)) {
    return false;
  }
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) {
    return false;
  }
  return nav.pdfViewerEnabled === true;
}

export type PdfErrorKind = "password" | "corrupt";

export function classifyPdfError(err: unknown): PdfErrorKind {
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; message?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    const msg = typeof rec.message === "string" ? rec.message : "";
    if (name === "PasswordException" || /password|encrypted/i.test(msg)) {
      return "password";
    }
  }
  return "corrupt";
}

/**
 * Extracts a fresh `Uint8Array` copy of PDF bytes purely in memory (never calling `fetch(blobUrl)`,
 * which would violate Hydra's strict `connect-src 'self'` CSP).
 */
export async function resolvePdfBytes(opts: {
  blob?: Blob | null;
  file: FileContentResponse;
}): Promise<Uint8Array> {
  const { blob, file } = opts;
  if (blob && typeof blob.arrayBuffer === "function") {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0) {
      throw new Error("PDF file is empty");
    }
    return bytes;
  }
  if (file.encoding === "base64" && file.content) {
    const decoded = decodeBase64ToBlob(file.content, PREVIEWABLE_PDF_MIME);
    const buf = await decoded.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0) {
      throw new Error("PDF file is empty");
    }
    return bytes;
  }
  throw new Error("PDF binary data unavailable; reload file");
}
