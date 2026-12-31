import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
} from "pdfjs-dist/types/src/display/api.js";

// Self-hosted same-origin worker bundled by Vite (strictly compliant with `worker-src 'self'`
// and zero external CDN requests). Uses pdfjs-dist legacy build for older Android/tablet Chrome.
const PDF_WORKER_URL = new URL(
  "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

if (pdfjsLib.GlobalWorkerOptions.workerSrc !== PDF_WORKER_URL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
}

export interface PdfLoadingHandle {
  promise: Promise<PDFDocumentProxy>;
  destroy: () => Promise<void> | void;
}

export interface PdfDocumentLoader {
  load: (data: Uint8Array) => PdfLoadingHandle;
}

export function isRenderingCancelledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "RenderingCancelledException";
}

/** Cap individual embedded raster images decoded inside the PDF.js worker to 16 MP. */
export const PDF_MAX_WORKER_IMAGE_PIXELS = 16_777_216;

/** Same-origin static PDF.js CMap and standard font asset roots copied at build time. */
export const PDF_CMAP_URL = "/cmaps/";
export const PDF_STANDARD_FONT_DATA_URL = "/standard_fonts/";

/**
 * Isolated pdfjs-dist/legacy engine adapter. Keeps worker URL, strict CSP flags
 * (`isEvalSupported: false`), self-hosted CMaps/standard fonts, worker image pixel cap,
 * and older Chromium workarounds encapsulated in a single module so future engine
 * upgrades touch only this file.
 */
export const defaultPdfDocumentLoader: PdfDocumentLoader = {
  load(data: Uint8Array): PdfLoadingHandle {
    const task: PDFDocumentLoadingTask = pdfjsLib.getDocument({
      data,
      // Strict CSP compliance: never invoke eval/new Function inside pdf.js.
      isEvalSupported: false,
      // Same-origin bundled CMaps + standard fonts prevent CJK / unembedded-font blank pages.
      cMapUrl: PDF_CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: PDF_STANDARD_FONT_DATA_URL,
      // Keep rendering fully offline with local system font fallbacks (zero CDN requests).
      useSystemFonts: true,
      // Avoid older Android Chromium OffscreenCanvas 2D bugs inside Web Workers.
      isOffscreenCanvasSupported: false,
      // Guard worker heap against decompression-bomb raster images inside malicious PDFs.
      maxImageSize: PDF_MAX_WORKER_IMAGE_PIXELS,
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    });
    return {
      promise: task.promise,
      destroy: () => task.destroy(),
    };
  },
};
