import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileContentResponse } from "@hydra/protocol";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api.js";
import {
  PDF_MAX_CANVAS_PIXELS,
  PDF_MAX_DPR,
  PDF_MAX_INLINE_PAGES,
  PDF_MOBILE_MAX_CANVAS_PIXELS,
  PDF_MOBILE_MAX_CONCURRENT_PAGES,
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  clampPdfZoom,
  classifyPdfError,
  computeActivePdfPage,
  computePdfPageRenderMetrics,
  computeRenderedPageWindow,
  formatPdfZoomPercent,
  getInlinePdfPageCount,
  isMobilePdfViewport,
  resolvePdfBytes,
  stepPdfZoomIn,
  stepPdfZoomOut,
  supportsNativePdfViewer,
} from "./pdfViewerState.js";
import { computePinchZoomScale, computeTouchDistance } from "../MediaFilePreviewGestures.js";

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

const pdfjsMock = vi.hoisted(() => ({
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({}),
    destroy: vi.fn(async () => {}),
  })),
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
  getDocument: pdfjsMock.getDocument,
}));

import { PdfCanvasViewer, type PdfCanvasViewerProps } from "./PdfCanvasViewer.js";
import { PdfPageCanvas, type PdfPageCanvasProps } from "./PdfPageCanvas.js";
import { PdfToolbar } from "./PdfToolbar.js";
import {
  PDF_CMAP_URL,
  PDF_MAX_WORKER_IMAGE_PIXELS,
  PDF_STANDARD_FONT_DATA_URL,
  defaultPdfDocumentLoader,
  isRenderingCancelledError,
  type PdfDocumentLoader,
} from "./pdfDocumentLoader.js";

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
  props: P,
  opts?: { onRender?: (tree: React.ReactElement | null) => void }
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
      opts?.onRender?.(tree);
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

describe("pdfViewerState & pdfDocumentLoader", () => {
  afterEach(() => {
    pdfjsMock.getDocument.mockClear();
  });

  it("enforces strict CSP/offline/maxImageSize and same-origin CMap/standardFont flags in defaultPdfDocumentLoader", () => {
    const sample = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    defaultPdfDocumentLoader.load(sample);
    expect(pdfjsMock.getDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        data: sample,
        isEvalSupported: false,
        cMapUrl: PDF_CMAP_URL,
        cMapPacked: true,
        standardFontDataUrl: PDF_STANDARD_FONT_DATA_URL,
        useSystemFonts: true,
        isOffscreenCanvasSupported: false,
        maxImageSize: PDF_MAX_WORKER_IMAGE_PIXELS,
      })
    );
    expect(PDF_CMAP_URL).toBe("/cmaps/");
    expect(PDF_STANDARD_FONT_DATA_URL).toBe("/standard_fonts/");
    expect(PDF_MAX_WORKER_IMAGE_PIXELS).toBe(16_777_216);
  });

  it("clamps zoom, caps inline pages at PDF_MAX_INLINE_PAGES (500), and detects cancellation errors", () => {
    expect(clampPdfZoom(0.1)).toBe(PDF_ZOOM_MIN);
    expect(clampPdfZoom(9)).toBe(PDF_ZOOM_MAX);
    expect(clampPdfZoom(Number.NaN)).toBe(PDF_ZOOM_DEFAULT);
    expect(stepPdfZoomIn(1)).toBe(1.25);
    expect(stepPdfZoomIn(PDF_ZOOM_MAX)).toBe(PDF_ZOOM_MAX);
    expect(stepPdfZoomOut(1)).toBe(0.75);
    expect(stepPdfZoomOut(PDF_ZOOM_MIN)).toBe(PDF_ZOOM_MIN);
    expect(formatPdfZoomPercent(1.25)).toBe("125%");
    expect(isRenderingCancelledError({ name: "RenderingCancelledException" })).toBe(true);
    expect(isRenderingCancelledError(new Error("boom"))).toBe(false);

    expect(getInlinePdfPageCount(0)).toEqual({ renderedPages: 0, truncated: false });
    expect(getInlinePdfPageCount(12)).toEqual({ renderedPages: 12, truncated: false });
    expect(getInlinePdfPageCount(PDF_MAX_INLINE_PAGES)).toEqual({
      renderedPages: PDF_MAX_INLINE_PAGES,
      truncated: false,
    });
    expect(getInlinePdfPageCount(50_000)).toEqual({
      renderedPages: PDF_MAX_INLINE_PAGES,
      truncated: true,
    });
  });

  it("computes Fit-Width HiDPI canvas metrics capped at DPR 2 and max pixel budget", () => {
    const tablet = computePdfPageRenderMetrics({
      pageWidthPt: 612,
      pageHeightPt: 792,
      containerWidthPx: 768,
      zoomScale: 1,
      devicePixelRatio: 3,
    });
    expect(tablet.cssWidth).toBe(744);
    expect(tablet.effectiveDpr).toBe(PDF_MAX_DPR);
    expect(tablet.canvasWidth).toBe(1488);
    expect(tablet.canvasWidth * tablet.canvasHeight).toBeLessThanOrEqual(PDF_MAX_CANVAS_PIXELS);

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

    // Mobile viewports (<768px) tighten canvas pixel budget to 4.2 MP and cap concurrent pages to 2
    expect(isMobilePdfViewport(390)).toBe(true);
    expect(isMobilePdfViewport(768)).toBe(false);
    const mobileZoomed = computePdfPageRenderMetrics({
      pageWidthPt: 612,
      pageHeightPt: 792,
      containerWidthPx: 412,
      zoomScale: 2.5,
      devicePixelRatio: 3,
    });
    expect(mobileZoomed.canvasWidth * mobileZoomed.canvasHeight).toBeLessThanOrEqual(
      PDF_MOBILE_MAX_CANVAS_PIXELS + 10_000
    );
    const mobileWindow = computeRenderedPageWindow(
      new Set([4, 5, 6, 7]),
      5,
      20,
      0,
      PDF_MOBILE_MAX_CONCURRENT_PAGES
    );
    expect(mobileWindow.size).toBe(PDF_MOBILE_MAX_CONCURRENT_PAGES);
    expect(mobileWindow.has(5)).toBe(true);

    // Pinch-to-zoom math clamps cleanly
    expect(computeTouchDistance({ clientX: 0, clientY: 0 }, { clientX: 30, clientY: 40 })).toBe(50);
    expect(
      computePinchZoomScale({
        startZoom: 1,
        startDistance: 100,
        currentDistance: 175,
        minZoom: PDF_ZOOM_MIN,
        maxZoom: PDF_ZOOM_MAX,
      })
    ).toBe(1.75);
    expect(
      computePinchZoomScale({
        startZoom: 2,
        startDistance: 100,
        currentDistance: 300,
        minZoom: PDF_ZOOM_MIN,
        maxZoom: PDF_ZOOM_MAX,
      })
    ).toBe(PDF_ZOOM_MAX);
  });

  it("computes active page and bounded lazy-render page window for offscreen eviction", () => {
    const ratios = new Map<number, number>([
      [2, 0.2],
      [3, 0.85],
      [4, 0.15],
    ]);
    expect(computeActivePdfPage(ratios, 1, 20)).toBe(3);
    expect(computeActivePdfPage(new Map(), 5, 20)).toBe(5);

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

describe("PdfCanvasViewer & PdfPageCanvas lifecycle, DoS cap, memory release, and cleanup", () => {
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

  it("loads a multi-page PDF, updates zoom controls, and destroys loadedDoc once on unmount without double-destroy", async () => {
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

    let toolbar = findElements(tree, (el) => el.type === PdfToolbar)[0];
    expect(toolbar).toBeDefined();
    expect(toolbar!.props.activePage).toBe(1);
    expect(toolbar!.props.numPages).toBe(3);
    expect(toolbar!.props.zoomScale).toBe(1);

    (toolbar!.props.onZoomIn as () => void)();
    tree = await renderWithHooks(PdfCanvasViewer, props);
    toolbar = findElements(tree, (el) => el.type === PdfToolbar)[0]!;
    expect(toolbar.props.zoomScale).toBe(1.25);

    (toolbar.props.onZoomReset as () => void)();
    tree = await renderWithHooks(PdfCanvasViewer, props);
    toolbar = findElements(tree, (el) => el.type === PdfToolbar)[0]!;
    expect(toolbar.props.zoomScale).toBe(1);

    // Unmount destroys loadedDoc cleanly once (no redundant activeTask.destroy() call)
    resetHooks();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
    expect(destroyTask).not.toHaveBeenCalled();
  });

  it("caps inline DOM page nodes at PDF_MAX_INLINE_PAGES (500) for huge crafted PDFs and displays truncation banner with Download", async () => {
    const onDownload = vi.fn();
    const destroyDoc = vi.fn(async () => {});
    const hugeDoc = {
      numPages: 50_000,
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
        promise: Promise.resolve(hugeDoc),
        destroy: vi.fn(),
      })),
    };

    const tree = await renderWithHooks(PdfCanvasViewer, {
      file: makePdfFile({ path: "docs/huge.pdf" }),
      filePath: "docs/huge.pdf",
      blob: new Blob(["%PDF-1.7\n"], { type: "application/pdf" }),
      blobUrl: "blob:https://hydra.local/pdf-huge",
      onDownload,
      onOpenNewTab: vi.fn(),
      documentLoader: loader,
      nativePdfViewerOverride: false,
    });

    const pageNodes = findElements(tree, (el) => el.type === PdfPageCanvas);
    expect(pageNodes).toHaveLength(PDF_MAX_INLINE_PAGES);

    const banner = findElements(
      tree,
      (el) => el.props["data-testid"] === "pdf-truncated-banner"
    )[0];
    expect(banner).toBeDefined();
    expect(banner!.props.role).toBe("status");
    const dlBtn = findElements(banner, (el) => el.type === "button")[0]!;
    (dlBtn.props.onClick as () => void)();
    expect(onDownload).toHaveBeenCalledTimes(1);

    resetHooks();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
  });

  it("destroys loadedDoc on numPages <= 0 or getPage(1) failure without leaking worker or throwing unhandled rejections", async () => {
    const destroyZero = vi.fn(() => Promise.reject(new Error("already closed")));
    const zeroPagesDoc = {
      numPages: 0,
      getPage: vi.fn(),
      destroy: destroyZero,
    } as unknown as PDFDocumentProxy;

    const tree = await renderWithHooks(PdfCanvasViewer, {
      file: makePdfFile({ path: "docs/empty-pages.pdf" }),
      filePath: "docs/empty-pages.pdf",
      blob: new Blob(["%PDF-1.7\n"], { type: "application/pdf" }),
      blobUrl: "blob:https://hydra.local/pdf-zero",
      onDownload: vi.fn(),
      onOpenNewTab: vi.fn(),
      documentLoader: {
        load: () => ({ promise: Promise.resolve(zeroPagesDoc), destroy: vi.fn() }),
      },
      nativePdfViewerOverride: false,
    });

    expect(destroyZero).toHaveBeenCalledTimes(1);
    const errBox = findElements(tree, (el) => el.props["data-testid"] === "pdf-render-error")[0];
    expect(errBox).toBeDefined();
    expect(errBox!.props.role).toBe("alert");
  });

  it("PdfPageCanvas initializes <canvas width=0 height=0>, memoizes ref callback across zoom, zeroes canvas & cleans up page on unmount, and avoids wasted render on mixed-size pages", async () => {
    const ssrHtml = renderToStaticMarkup(
      React.createElement(PdfPageCanvas, {
        doc: {} as PDFDocumentProxy,
        pageNumber: 1,
        defaultDimensions: { widthPt: 612, heightPt: 792 },
        containerWidthPx: 640,
        zoomScale: 1,
        shouldRender: false,
        onRegisterNode: vi.fn(),
      })
    );
    expect(ssrHtml).toMatch(/<canvas[^>]*width="0"[^>]*height="0"/);

    // Drive PdfPageCanvas with mixed-size page (landscape 842x595 vs portrait default 612x792)
    // and verify:
    // 1. Only ONE page.render() is called (after dimensions settle, zero wasted cancelled render).
    // 2. Container ref callback identity stays stable across zoom changes (no observer churn).
    // 3. Unmount zeroes captured canvas width/height and invokes page.cleanup().
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({
        fillStyle: "",
        fillRect: vi.fn(),
      })),
    };
    const cleanupPage = vi.fn();
    const renderPageMock = vi.fn(() => ({
      promise: Promise.resolve(),
      cancel: vi.fn(),
    }));
    const fakeDoc = {
      numPages: 2,
      getPage: vi.fn(async () => ({
        getViewport: ({ scale }: { scale: number }) => ({
          width: 842 * scale,
          height: 595 * scale,
        }),
        render: renderPageMock,
        cleanup: cleanupPage,
      })),
    } as unknown as PDFDocumentProxy;

    const onRegisterNode = vi.fn();
    const baseProps: PdfPageCanvasProps = {
      doc: fakeDoc,
      pageNumber: 2,
      defaultDimensions: { widthPt: 612, heightPt: 792 },
      containerWidthPx: 640,
      zoomScale: 1,
      shouldRender: true,
      onRegisterNode,
    };

    const bindCanvasRef = (tree: React.ReactElement | null) => {
      const canvasEl = findElements(tree, (el) => el.type === "canvas")[0];
      const refObj = canvasEl?.props.ref as { current: unknown } | undefined;
      if (refObj && !refObj.current) {
        refObj.current = fakeCanvas;
      }
    };

    const tree1 = await renderWithHooks(PdfPageCanvas, baseProps, { onRender: bindCanvasRef });
    expect(renderPageMock).toHaveBeenCalledTimes(1);
    expect(fakeCanvas.width).toBeGreaterThan(0);
    expect(fakeCanvas.height).toBeGreaterThan(0);
    const ref1 = (tree1 as React.ReactElement<Record<string, unknown>>).props.ref;

    const tree2 = await renderWithHooks(
      PdfPageCanvas,
      { ...baseProps, zoomScale: 1.5 },
      { onRender: bindCanvasRef }
    );
    const ref2 = (tree2 as React.ReactElement<Record<string, unknown>>).props.ref;
    expect(ref2).toBe(ref1);

    // Unmount releases canvas backing store even if React 19 nulls ref before passive cleanup
    resetHooks();
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);
    expect(cleanupPage).toHaveBeenCalledTimes(1);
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
