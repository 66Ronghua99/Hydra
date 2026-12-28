import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileContentResponse } from "@hydra/protocol";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import {
  PDF_MAX_CANVAS_PIXELS,
  PDF_MAX_DPR,
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  clampPdfZoom,
  classifyPdfError,
  computeActivePdfPage,
  computePdfPageRenderMetrics,
  computeRenderedPageWindow,
  formatPdfZoomPercent,
  resolvePdfBytes,
  stepPdfZoomIn,
  stepPdfZoomOut,
  supportsNativePdfViewer,
} from "./pdfViewerState.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  let useHarness = false;

  const setHarnessEnabled = (v: boolean) => {
    useHarness = v;
  };

  const useState = ((init: unknown) => {
    if (!useHarness) return actual.useState(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      const prevVal = hookState.slots[idx];
      const nextVal = typeof next === "function" ? (next as (p: unknown) => unknown)(prevVal) : next;
      if (!Object.is(prevVal, nextVal)) {
        hookState.slots[idx] = nextVal;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as typeof actual.useState;

  const useRef = ((init: unknown) => {
    if (!useHarness) return actual.useRef(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as typeof actual.useRef;

  const useMemo = ((factory: () => unknown, deps: React.DependencyList) => {
    if (!useHarness) return actual.useMemo(factory, deps);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { val: unknown; deps?: React.DependencyList } | undefined;
    if (!prev || depsChanged(prev.deps ? Array.from(prev.deps) : undefined, Array.from(deps))) {
      const val = factory();
      hookState.slots[idx] = { val, deps };
      return val;
    }
    return prev.val;
  }) as typeof actual.useMemo;

  const useCallback = ((fn: unknown, deps: React.DependencyList) => {
    if (!useHarness) return actual.useCallback(fn as never, deps);
    return useMemo(() => fn, deps);
  }) as typeof actual.useCallback;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!useHarness) return actual.useEffect(fn, deps);
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as typeof actual.useEffect;

  const patched = {
    ...actual,
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    __setHarnessEnabled: setHarnessEnabled,
  };
  return {
    ...patched,
    default: patched,
  };
});

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  VerbosityLevel: { ERRORS: 0 },
  getDocument: vi.fn(),
}));

import { PdfCanvasViewer, type PdfCanvasViewerProps, type PdfDocumentLoader } from "./PdfCanvasViewer.js";

function resetHooks() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function renderWithHooks<P>(
  Comp: (props: P) => React.ReactElement | null,
  props: P
): Promise<React.ReactElement | null> {
  const reactMod = (await import("react")) as unknown as {
    __setHarnessEnabled: (v: boolean) => void;
  };
  reactMod.__setHarnessEnabled(true);
  let tree: React.ReactElement | null = null;
  try {
    for (let pass = 0; pass < 8; pass += 1) {
      hookState.cursor = 0;
      hookState.effectCursor = 0;
      hookState.dirty = false;
      tree = Comp(props);
      for (const eff of hookState.effects) {
        if (eff.fn) {
          eff.cleanup?.();
          const fn = eff.fn;
          eff.fn = undefined;
          const cleanup = fn();
          eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        }
      }
      await flushMicrotasks();
      if (!hookState.dirty) break;
    }
  } finally {
    reactMod.__setHarnessEnabled(false);
  }
  return tree;
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (predicate(n)) out.push(n);
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return out;
}

const SAMPLE_PDF_BASE64 = "JVBERi0xLjcK";

function makePdfFile(overrides: Partial<FileContentResponse> = {}): FileContentResponse {
  return {
    path: "docs/report.pdf",
    content: SAMPLE_PDF_BASE64,
    encoding: "base64",
    mime_type: "application/pdf",
    truncated: false,
    size: 4096,
    ...overrides,
  };
}

describe("pdfViewerState pure helpers", () => {
  it("clamps and steps zoom safely within bounds", () => {
    expect(clampPdfZoom(0.1)).toBe(PDF_ZOOM_MIN);
    expect(clampPdfZoom(9)).toBe(PDF_ZOOM_MAX);
    expect(clampPdfZoom(Number.NaN)).toBe(PDF_ZOOM_DEFAULT);
    expect(stepPdfZoomIn(1)).toBe(1.25);
    expect(stepPdfZoomIn(PDF_ZOOM_MAX)).toBe(PDF_ZOOM_MAX);
    expect(stepPdfZoomOut(1)).toBe(0.75);
    expect(stepPdfZoomOut(PDF_ZOOM_MIN)).toBe(PDF_ZOOM_MIN);
    expect(formatPdfZoomPercent(1.25)).toBe("125%");
  });

  it("computes Fit-Width HiDPI canvas metrics capped at DPR 2 and max pixel budget", () => {
    const tablet = computePdfPageRenderMetrics({
      pageWidthPt: 612,
      pageHeightPt: 792,
      containerWidthPx: 768,
      zoomScale: 1,
      devicePixelRatio: 3, // Should cap to PDF_MAX_DPR (2)
    });
    expect(tablet.cssWidth).toBe(744);
    expect(tablet.effectiveDpr).toBe(PDF_MAX_DPR);
    expect(tablet.canvasWidth).toBe(1488);
    expect(tablet.canvasWidth * tablet.canvasHeight).toBeLessThanOrEqual(PDF_MAX_CANVAS_PIXELS);

    // Extremely zoomed huge page must downscale effective DPR so canvas stays within pixel budget
    const zoomedHuge = computePdfPageRenderMetrics({
      pageWidthPt: 612,
      pageHeightPt: 792,
      containerWidthPx: 1400,
      zoomScale: 2.5,
      devicePixelRatio: 2,
    });
    expect(zoomedHuge.canvasWidth * zoomedHuge.canvasHeight).toBeLessThanOrEqual(
      PDF_MAX_CANVAS_PIXELS + 10_000
    );
    expect(zoomedHuge.effectiveDpr).toBeLessThan(PDF_MAX_DPR);
  });

  it("computes active page and bounded lazy-render page window for offscreen eviction", () => {
    const ratios = new Map<number, number>([
      [2, 0.2],
      [3, 0.85],
      [4, 0.15],
    ]);
    expect(computeActivePdfPage(ratios, 1, 20)).toBe(3);
    expect(computeActivePdfPage(new Map(), 5, 20)).toBe(5);

    // Visible page 10 of 30 with buffer 1 -> renders only {9, 10, 11}, evicting pages 1..8 & 12..30
    const window = computeRenderedPageWindow(new Set([10]), 10, 30, 1);
    expect(Array.from(window).sort((a, b) => a - b)).toEqual([9, 10, 11]);
    expect(window.has(1)).toBe(false);
    expect(window.has(15)).toBe(false);
  });

  it("hides native new-tab PDF viewer on mobile/tablet UAs and enables it only on supporting desktop browsers", () => {
    expect(
      supportsNativePdfViewer({
        pdfViewerEnabled: true,
        userAgent: "Mozilla/5.0 (Linux; Android 10; SM-T500) AppleWebKit/537.36 Chrome/96.0",
      })
    ).toBe(false);
    expect(
      supportsNativePdfViewer({
        pdfViewerEnabled: true,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148",
      })
    ).toBe(false);
    expect(
      supportsNativePdfViewer({
        pdfViewerEnabled: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0",
      })
    ).toBe(false);
    expect(
      supportsNativePdfViewer({
        pdfViewerEnabled: true,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0",
      })
    ).toBe(true);
  });

  it("classifies password vs corrupt PDF errors and resolves in-memory bytes without fetch", async () => {
    expect(classifyPdfError({ name: "PasswordException", message: "No password given" })).toBe(
      "password"
    );
    expect(classifyPdfError(new Error("Invalid PDF structure"))).toBe("corrupt");

    const rawBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const fromBlob = await resolvePdfBytes({
      blob: new Blob([rawBytes], { type: "application/pdf" }),
      file: makePdfFile({ encoding: "raw", content: "" }),
    });
    expect(Array.from(fromBlob)).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);

    const fromBase64 = await resolvePdfBytes({
      blob: null,
      file: makePdfFile({ encoding: "base64", content: SAMPLE_PDF_BASE64 }),
    });
    expect(new TextDecoder().decode(fromBase64)).toBe("%PDF-1.7\n");

    await expect(
      resolvePdfBytes({ blob: null, file: makePdfFile({ encoding: "raw", content: "" }) })
    ).rejects.toThrow(/unavailable/i);
  });
});

describe("PdfCanvasViewer lifecycle, zoom, error fallback, and cleanup", () => {
  afterEach(() => {
    resetHooks();
    vi.restoreAllMocks();
  });

  it("renders initial loading state on SSR without <iframe> and respects nativePdfViewerOverride", () => {
    const mobileHtml = renderToStaticMarkup(
      React.createElement(PdfCanvasViewer, {
        file: makePdfFile(),
        filePath: "docs/report.pdf",
        blob: null,
        blobUrl: "blob:https://hydra.local/pdf-1",
        onDownload: vi.fn(),
        onOpenNewTab: vi.fn(),
        nativePdfViewerOverride: false,
      })
    );
    expect(mobileHtml).toContain('data-testid="media-pdf-preview"');
    expect(mobileHtml).toContain('data-testid="pdf-download-btn"');
    expect(mobileHtml).not.toContain("<iframe");
    expect(mobileHtml).not.toContain('data-testid="pdf-open-new-tab-btn"');

    const desktopHtml = renderToStaticMarkup(
      React.createElement(PdfCanvasViewer, {
        file: makePdfFile(),
        filePath: "docs/report.pdf",
        blob: null,
        blobUrl: "blob:https://hydra.local/pdf-1",
        onDownload: vi.fn(),
        onOpenNewTab: vi.fn(),
        nativePdfViewerOverride: true,
      })
    );
    expect(desktopHtml).toContain('data-testid="pdf-open-new-tab-btn"');
    expect(desktopHtml).not.toContain("<iframe");
  });

  it("loads a multi-page PDF, updates zoom controls, and calls destroy() on unmount", async () => {
    const destroyDoc = vi.fn(async () => {});
    const destroyTask = vi.fn(async () => {});
    const fakeDoc = {
      numPages: 3,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale,
          height: 792 * scale,
        }),
        render: vi.fn(),
      })),
      destroy: destroyDoc,
    } as unknown as PDFDocumentProxy;

    const loader: PdfDocumentLoader = {
      load: vi.fn(() => ({
        promise: Promise.resolve(fakeDoc),
        destroy: destroyTask,
      })),
    };

    const props: PdfCanvasViewerProps = {
      file: makePdfFile(),
      filePath: "docs/report.pdf",
      blob: new Blob(["%PDF-1.7\n"], { type: "application/pdf" }),
      blobUrl: "blob:https://hydra.local/pdf-2",
      onDownload: vi.fn(),
      onOpenNewTab: vi.fn(),
      documentLoader: loader,
      nativePdfViewerOverride: false,
    };

    let tree = await renderWithHooks(PdfCanvasViewer, props);
    expect(loader.load).toHaveBeenCalledTimes(1);

    const indicator = findElements(
      tree,
      (el) => el.props["data-testid"] === "pdf-page-indicator"
    )[0];
    expect(indicator).toBeDefined();
    expect(indicator!.props.children).toEqual([1, " / ", 3]);

    const zoomInBtn = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-testid"] === "pdf-zoom-in-btn"
    )[0]!;
    (zoomInBtn.props.onClick as () => void)();
    tree = await renderWithHooks(PdfCanvasViewer, props);

    const zoomResetBtn = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-testid"] === "pdf-zoom-reset-btn"
    )[0]!;
    const resetSpans = findElements(zoomResetBtn, (el) => el.type === "span");
    expect(resetSpans[0]?.props.children).toBe("125%");

    // Reset back to Fit Width (100%)
    (zoomResetBtn.props.onClick as () => void)();
    tree = await renderWithHooks(PdfCanvasViewer, props);
    const resetBtnAfter = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-testid"] === "pdf-zoom-reset-btn"
    )[0]!;
    expect(findElements(resetBtnAfter, (el) => el.type === "span")[0]?.props.children).toBe("100%");

    // Unmount cleans up loading task and destroys PDFDocumentProxy to prevent worker/memory leaks
    resetHooks();
    expect(destroyTask).toHaveBeenCalledTimes(1);
    expect(destroyDoc).toHaveBeenCalledTimes(1);
  });

  it("shows accessible error fallback with Download button for corrupt or password-protected PDFs", async () => {
    const onDownload = vi.fn();
    const corruptLoader: PdfDocumentLoader = {
      load: vi.fn(() => ({
        promise: Promise.reject(new Error("Invalid PDF structure")),
        destroy: vi.fn(),
      })),
    };

    const props: PdfCanvasViewerProps = {
      file: makePdfFile({ path: "docs/corrupt.pdf" }),
      filePath: "docs/corrupt.pdf",
      blob: new Blob(["not a pdf"], { type: "application/pdf" }),
      blobUrl: "blob:https://hydra.local/pdf-bad",
      onDownload,
      onOpenNewTab: vi.fn(),
      documentLoader: corruptLoader,
      nativePdfViewerOverride: false,
    };

    const tree = await renderWithHooks(PdfCanvasViewer, props);
    const alertBox = findElements(tree, (el) => el.props["data-testid"] === "pdf-render-error")[0];
    expect(alertBox).toBeDefined();
    expect(alertBox!.props.role).toBe("alert");

    const fallbackDownloadBtn = findElements(alertBox, (el) => el.type === "button")[0]!;
    (fallbackDownloadBtn.props.onClick as () => void)();
    expect(onDownload).toHaveBeenCalledTimes(1);
  });
});
