import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FileContentResponse } from "@hydra/protocol";
import {
  PREVIEWABLE_IMAGE_MIMES,
  PREVIEWABLE_PDF_MIME,
  SVG_MIME,
  buildFileTargetKey,
  classifyFilePreview,
  decodeBase64ToBlob,
  deriveFileViewerState,
  formatFileSize,
  getFileBasename,
  resolveScopedFile,
} from "../utils/mediaPreview.js";
import {
  MediaFilePreview,
  MediaFilePreviewView,
  bindMediaPreviewObjectUrl,
  openBlobUrlInNewTab,
} from "./MediaFilePreview.js";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import type { PdfCanvasViewerProps } from "./pdf/PdfCanvasViewer.js";

const SAMPLE_PNG_BASE64 = "iVBORw0KGgo="; // PNG 8-byte magic header: 89 50 4E 47 0D 0A 1A 0A
const SAMPLE_PDF_BASE64 = "JVBERi0xLjcK"; // "%PDF-1.7\n"

function makeFile(overrides: Partial<FileContentResponse>): FileContentResponse {
  return {
    path: "assets/sample.png",
    content: SAMPLE_PNG_BASE64,
    encoding: "base64",
    mime_type: "image/png",
    truncated: false,
    size: 2048,
    ...overrides,
  };
}

describe("mediaPreview utilities", () => {
  it("classifies allowlisted base64 images, PDFs, UTF-8 SVGs, Markdown, text, and rejects unrecognized base64 MIMEs", () => {
    for (const mime of PREVIEWABLE_IMAGE_MIMES) {
      expect(
        classifyFilePreview(
          makeFile({ encoding: "base64", mime_type: mime }),
          "assets/image.bin"
        )
      ).toBe("image");
    }

    // Case-insensitive and whitespace-trimmed MIME handling
    expect(
      classifyFilePreview(
        makeFile({ encoding: "base64", mime_type: "  IMAGE/WEBP " }),
        "assets/photo.webp"
      )
    ).toBe("image");

    expect(
      classifyFilePreview(
        makeFile({
          path: "docs/spec.pdf",
          content: SAMPLE_PDF_BASE64,
          encoding: "base64",
          mime_type: PREVIEWABLE_PDF_MIME,
        }),
        "docs/spec.pdf"
      )
    ).toBe("pdf");

    // Unrecognized or unsafe base64 MIME types must be rejected safely
    expect(
      classifyFilePreview(
        makeFile({ encoding: "base64", mime_type: "application/octet-stream" }),
        "bin/app"
      )
    ).toBe("unsupported_binary");
    expect(
      classifyFilePreview(
        makeFile({ encoding: "base64", mime_type: "text/html" }),
        "index.html"
      )
    ).toBe("unsupported_binary");
    expect(
      classifyFilePreview(
        makeFile({ encoding: "base64", mime_type: SVG_MIME }),
        "icon.svg"
      )
    ).toBe("unsupported_binary");
    expect(
      classifyFilePreview(
        makeFile({ encoding: "base64", mime_type: undefined }),
        "unknown.bin"
      )
    ).toBe("unsupported_binary");

    // UTF-8 SVG (by MIME or extension)
    expect(
      classifyFilePreview(
        makeFile({
          path: "icons/logo.svg",
          content: "<svg></svg>",
          encoding: "utf-8",
          mime_type: SVG_MIME,
        }),
        "icons/logo.svg"
      )
    ).toBe("svg");
    expect(
      classifyFilePreview(
        makeFile({
          path: "icons/logo.SVG",
          content: "<svg></svg>",
          encoding: undefined,
          mime_type: undefined,
        }),
        "icons/logo.SVG"
      )
    ).toBe("svg");

    // Markdown and plain text
    expect(
      classifyFilePreview(
        makeFile({
          path: "README.md",
          content: "# Hello",
          encoding: "utf-8",
          mime_type: "text/markdown",
        }),
        "README.md"
      )
    ).toBe("markdown");
    expect(
      classifyFilePreview(
        makeFile({
          path: "src/main.ts",
          content: "export const x = 1;",
          encoding: "utf-8",
          mime_type: "text/plain",
        }),
        "src/main.ts"
      )
    ).toBe("text");

    // Null file fallback
    expect(classifyFilePreview(null, "docs/guide.md")).toBe("markdown");
    expect(classifyFilePreview(null, "assets/icon.svg")).toBe("svg");
    expect(classifyFilePreview(null, "src/app.go")).toBe("text");
  });

  it("decodes base64 to Blob accurately and preserves MIME type", async () => {
    const blob = decodeBase64ToBlob(` ${SAMPLE_PNG_BASE64}\n`, "image/png");
    expect(blob.type).toBe("image/png");
    expect(blob.size).toBe(8);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    expect(() => decodeBase64ToBlob("!!!not-valid-base64!!!", "image/png")).toThrow();
  });

  it("formats file sizes and extracts file basenames cleanly", () => {
    expect(formatFileSize(-10)).toBe("0 B");
    expect(formatFileSize(Number.NaN)).toBe("0 B");
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1024)).toBe("1.0 KB");
    expect(formatFileSize(12698)).toBe("12.4 KB");
    expect(formatFileSize(2_202_010)).toBe("2.1 MB");
    expect(formatFileSize(1_610_612_736)).toBe("1.5 GB");

    expect(getFileBasename("docs/diagrams/arch.png")).toBe("arch.png");
    expect(getFileBasename("assets\\icons\\logo.svg")).toBe("logo.svg");
    expect(getFileBasename("")).toBe("download");
  });
});

describe("MediaFilePreview object URL lifecycle", () => {
  it("creates and revokes Object URLs cleanly for images, SVGs, and PDFs", async () => {
    const createdBlobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return `blob:https://hydra.local/${createdBlobs.length}`;
    });
    const revokeObjectURL = vi.fn();
    const urlApi = { createObjectURL, revokeObjectURL };

    const onUrl = vi.fn();
    const onError = vi.fn();

    // Image
    const cleanupImg = bindMediaPreviewObjectUrl(
      makeFile({ encoding: "base64", mime_type: "image/png", content: SAMPLE_PNG_BASE64 }),
      "image",
      { onUrl, onError },
      urlApi
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createdBlobs[0].type).toBe("image/png");
    expect(onUrl).toHaveBeenLastCalledWith("blob:https://hydra.local/1");
    expect(onError).not.toHaveBeenCalled();

    cleanupImg();
    // Idempotent cleanup: revoking twice only revokes once
    cleanupImg();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://hydra.local/1");

    // SVG (UTF-8 blob with image/svg+xml)
    const svgContent = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>';
    const cleanupSvg = bindMediaPreviewObjectUrl(
      makeFile({
        path: "icon.svg",
        content: svgContent,
        encoding: "utf-8",
        mime_type: SVG_MIME,
      }),
      "svg",
      { onUrl, onError },
      urlApi
    );
    expect(createdBlobs[1].type).toBe(SVG_MIME);
    expect(await createdBlobs[1].text()).toBe(svgContent);
    cleanupSvg();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://hydra.local/2");

    // PDF
    const cleanupPdf = bindMediaPreviewObjectUrl(
      makeFile({
        path: "spec.pdf",
        content: SAMPLE_PDF_BASE64,
        encoding: "base64",
        mime_type: PREVIEWABLE_PDF_MIME,
      }),
      "pdf",
      { onUrl, onError },
      urlApi
    );
    expect(createdBlobs[2].type).toBe(PREVIEWABLE_PDF_MIME);
    expect(await createdBlobs[2].text()).toBe("%PDF-1.7\n");
    cleanupPdf();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://hydra.local/3");
  });

  it("reports decode errors without leaking Object URLs", () => {
    const createObjectURL = vi.fn(() => "blob:should-not-happen");
    const revokeObjectURL = vi.fn();
    const onUrl = vi.fn();
    const onError = vi.fn();

    const cleanup = bindMediaPreviewObjectUrl(
      makeFile({ content: "!!!bad-base64!!!", encoding: "base64", mime_type: "image/png" }),
      "image",
      { onUrl, onError },
      { createObjectURL, revokeObjectURL }
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onUrl).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    cleanup();
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe("MediaFilePreview rendering", () => {
  const noop = () => {};

  it("renders allowlisted images via <img> with Fit/100% zoom, natural dimensions, file size, and Download", () => {
    const html = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: makeFile({ path: "assets/diagram.png", size: 12698 }),
        filePath: "assets/diagram.png",
        kind: "image",
        blobUrl: "blob:https://hydra.local/img-1",
        decodeErr: "",
        imgLoadErr: false,
        zoomMode: "fit",
        naturalSize: { width: 1280, height: 720 },
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
      })
    );

    expect(html).toContain('<img src="blob:https://hydra.local/img-1" alt="diagram.png"');
    expect(html).toContain("object-contain");
    expect(html).toContain("1280 × 720");
    expect(html).toContain("12.4 KB");
    expect(html).toContain("Fit");
    expect(html).toContain("100%");
    expect(html).toContain("Download");

    const actualHtml = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: makeFile({ path: "assets/diagram.png", size: 12698 }),
        filePath: "assets/diagram.png",
        kind: "image",
        blobUrl: "blob:https://hydra.local/img-1",
        decodeErr: "",
        imgLoadErr: false,
        zoomMode: "actual",
        naturalSize: { width: 1280, height: 720 },
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
      })
    );
    expect(actualHtml).toContain("max-w-none");
  });

  it("renders SVG strictly via <img> and never injects raw SVG markup or scripts", () => {
    const maliciousSvg =
      '<svg id="untrusted-inline-svg" xmlns="http://www.w3.org/2000/svg"><script>alert("xss")</script></svg>';
    const svgFile = makeFile({
      path: "icons/untrusted.svg",
      content: maliciousSvg,
      encoding: "utf-8",
      mime_type: SVG_MIME,
      size: maliciousSvg.length,
    });

    const html = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: svgFile,
        filePath: "icons/untrusted.svg",
        kind: "svg",
        blobUrl: "blob:https://hydra.local/svg-1",
        decodeErr: "",
        imgLoadErr: false,
        zoomMode: "fit",
        naturalSize: null,
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
      })
    );

    expect(html).toContain('<img src="blob:https://hydra.local/svg-1" alt="untrusted.svg"');
    expect(html).not.toContain("untrusted-inline-svg");
    expect(html).not.toContain("<script");
    expect(html).not.toContain('alert("xss")');

    // Stateful wrapper also never leaks raw SVG markup on initial render
    const ssrWrapperHtml = renderToStaticMarkup(
      React.createElement(MediaFilePreview, {
        file: svgFile,
        filePath: "icons/untrusted.svg",
        kind: "svg",
      })
    );
    expect(ssrWrapperHtml).not.toContain("untrusted-inline-svg");
    expect(ssrWrapperHtml).not.toContain("<script");
  });

  it("renders PDF via inline PdfCanvasViewer (never native <iframe>) and wires Download + blob access", () => {
    const pdfFile = makeFile({
      path: "docs/architecture.pdf",
      content: SAMPLE_PDF_BASE64,
      encoding: "base64",
      mime_type: PREVIEWABLE_PDF_MIME,
      size: 2_202_010,
    });
    const pdfBlob = new Blob(["%PDF-1.7\n"], { type: PREVIEWABLE_PDF_MIME });

    const StubPdfViewer = (props: PdfCanvasViewerProps) =>
      React.createElement(
        "div",
        {
          "data-testid": "media-pdf-preview",
          "data-path": props.filePath,
          "data-has-blob": props.blob ? "true" : "false",
        },
        `Inline PDF ${props.file.size}`
      );

    const html = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: pdfFile,
        filePath: "docs/architecture.pdf",
        kind: "pdf",
        blob: pdfBlob,
        blobUrl: "blob:https://hydra.local/pdf-1",
        decodeErr: "",
        imgLoadErr: false,
        zoomMode: "fit",
        naturalSize: null,
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
        pdfViewerComponent: StubPdfViewer,
      })
    );

    expect(html).toContain('data-testid="media-pdf-preview"');
    expect(html).toContain('data-path="docs/architecture.pdf"');
    expect(html).toContain('data-has-blob="true"');
    expect(html).not.toContain("<iframe");

    // fileBlobCache stores and revokes the raw Blob reference alongside its object URL
    const createObjectURL = vi.fn(() => "blob:https://hydra.local/raw-pdf-1");
    const revokeObjectURL = vi.fn();
    const rawEntry = fileBlobCache.setRawMediaBlob(
      "m1\0/repo\0docs/architecture.pdf",
      {
        machineId: "m1",
        data: makeFile({ encoding: "raw", content: "", mime_type: PREVIEWABLE_PDF_MIME }),
        blob: pdfBlob,
        blobKind: "pdf",
      },
      { createObjectURL, revokeObjectURL }
    );
    expect(fileBlobCache.getBlobByUrl(rawEntry.blobUrl)).toBe(pdfBlob);
    fileBlobCache.clearAll({ createObjectURL, revokeObjectURL });
    expect(fileBlobCache.getBlobByUrl(rawEntry.blobUrl)).toBeNull();
  });

  it("renders accessible error fallbacks on decode or image load failure", () => {
    const decodeErrHtml = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: makeFile({ path: "assets/broken.png" }),
        filePath: "assets/broken.png",
        kind: "image",
        blobUrl: null,
        decodeErr: "Invalid base64 payload",
        imgLoadErr: false,
        zoomMode: "fit",
        naturalSize: null,
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
      })
    );
    expect(decodeErrHtml).toContain('role="alert"');
    expect(decodeErrHtml).toContain("Invalid base64 payload");

    const imgErrHtml = renderToStaticMarkup(
      React.createElement(MediaFilePreviewView, {
        file: makeFile({ path: "assets/corrupt.png" }),
        filePath: "assets/corrupt.png",
        kind: "image",
        blobUrl: "blob:https://hydra.local/bad-img",
        decodeErr: "",
        imgLoadErr: true,
        zoomMode: "fit",
        naturalSize: null,
        onZoomChange: noop,
        onImageLoad: noop,
        onImageError: noop,
        onDownload: noop,
        onOpenNewTab: noop,
      })
    );
    expect(imgErrHtml).toContain('role="alert"');
    expect(imgErrHtml).toContain("Failed to render image preview for corrupt.png");
    expect(imgErrHtml).toContain("Download");
  });
});

describe("File viewer stale-file target-key scoping", () => {
  const machineId = "machine-1";
  const projectPath = "/workspace/hydra";

  it("synchronously clears stale text/Markdown payloads when switching to an SVG file", () => {
    const markdownFile = makeFile({
      path: "README.md",
      content: "# Project Overview\nNot an SVG",
      encoding: "utf-8",
      mime_type: "text/markdown",
      size: 29,
    });
    const loadedFile = {
      key: buildFileTargetKey(machineId, projectPath, "README.md"),
      data: markdownFile,
    };

    const switched = deriveFileViewerState({
      loadedFile,
      machineId,
      projectPath,
      filePath: "icons/logo.svg",
      previewMode: true,
    });

    expect(switched.activeFile).toBeNull();
    expect(switched.previewKind).toBe("svg");
    expect(switched.showMediaPreview).toBe(false);
    expect(switched.isBinaryMedia).toBe(false);
  });

  it("synchronously clears stale binary image or PDF payloads when switching to another file", () => {
    const pngFile = makeFile({
      path: "assets/diagram.png",
      content: SAMPLE_PNG_BASE64,
      encoding: "base64",
      mime_type: "image/png",
      size: 1024 * 1024,
    });
    const loadedPng = {
      key: buildFileTargetKey(machineId, projectPath, "assets/diagram.png"),
      data: pngFile,
    };

    const switchedFromPng = deriveFileViewerState({
      loadedFile: loadedPng,
      machineId,
      projectPath,
      filePath: "src/main.ts",
      previewMode: true,
    });

    expect(switchedFromPng.activeFile).toBeNull();
    expect(switchedFromPng.previewKind).toBe("text");
    expect(switchedFromPng.isBinaryMedia).toBe(false);
    expect(switchedFromPng.isUnsupportedBinary).toBe(false);
    expect(switchedFromPng.showMediaPreview).toBe(false);

    const pdfFile = makeFile({
      path: "docs/spec.pdf",
      content: SAMPLE_PDF_BASE64,
      encoding: "base64",
      mime_type: PREVIEWABLE_PDF_MIME,
      size: 2_000_000,
    });
    const loadedPdf = {
      key: buildFileTargetKey(machineId, projectPath, "docs/spec.pdf"),
      data: pdfFile,
    };

    const switchedFromPdf = deriveFileViewerState({
      loadedFile: loadedPdf,
      machineId,
      projectPath,
      filePath: "assets/other.png",
      previewMode: true,
    });

    expect(switchedFromPdf.activeFile).toBeNull();
    expect(switchedFromPdf.isBinaryMedia).toBe(false);
    expect(switchedFromPdf.showMediaPreview).toBe(false);
  });

  it("invalidates scoped file state when machineId, projectPath, or selectedPath changes", () => {
    const pngFile = makeFile({ path: "assets/logo.png" });
    const loadedFile = {
      key: buildFileTargetKey("machine-a", "/repo-a", "assets/logo.png"),
      data: pngFile,
    };

    expect(resolveScopedFile(loadedFile, "machine-b", "/repo-a", "assets/logo.png")).toBeNull();
    expect(resolveScopedFile(loadedFile, "machine-a", "/repo-b", "assets/logo.png")).toBeNull();
    expect(resolveScopedFile(loadedFile, "machine-a", "/repo-a", "")).toBeNull();
    expect(resolveScopedFile(loadedFile, "machine-a", "/repo-a", "assets/logo.png")).toBe(pngFile);
  });

  it("preserves activeFile during same-target manual Reload and suppresses modal controls while loading", () => {
    const pngFile = makeFile({ path: "assets/diagram.png" });
    const loadedFile = {
      key: buildFileTargetKey(machineId, projectPath, "assets/diagram.png"),
      data: pngFile,
    };

    // FileViewerContent manual reload keeps displaying the same target smoothly
    const sameTargetReload = deriveFileViewerState({
      loadedFile,
      machineId,
      projectPath,
      filePath: "assets/diagram.png",
      previewMode: true,
    });
    expect(sameTargetReload.activeFile).toBe(pngFile);
    expect(sameTargetReload.isBinaryMedia).toBe(true);
    expect(sameTargetReload.showMediaPreview).toBe(true);

    // FileViewerModal suppresses header controls and preview whenever loadingFile is true
    const modalLoading = deriveFileViewerState({
      loadedFile,
      machineId,
      projectPath,
      filePath: "assets/diagram.png",
      previewMode: true,
      suppressWhileLoading: true,
    });
    expect(modalLoading.activeFile).toBeNull();
    expect(modalLoading.isBinaryMedia).toBe(false);
    expect(modalLoading.showMediaPreview).toBe(false);
  });
});

describe("openBlobUrlInNewTab (iOS Safari / PWA Bug A fix)", () => {
  it("opens blob URL via window.open(url, '_blank') WITHOUT noopener or noreferrer", () => {
    const fakePopup = {} as Window;
    const openSpy = vi.fn(() => fakePopup);
    const fakeWin = { open: openSpy } as unknown as Pick<Window, "open">;

    const opened = openBlobUrlInNewTab("blob:https://hydra.local/pdf-123", fakeWin);

    expect(opened).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith("blob:https://hydra.local/pdf-123", "_blank");
    // Must NEVER pass a 3rd windowFeatures arg containing noopener/noreferrer
    expect(openSpy.mock.calls[0]?.length).toBe(2);
  });

  it("falls back to synthetic same-origin <a target='_blank'> when window.open returns null (iOS PWA block)", () => {
    const openSpy = vi.fn(() => null);
    const clickSpy = vi.fn();
    const removeSpy = vi.fn();
    const appendSpy = vi.fn();
    const createdAnchor: Record<string, unknown> = {
      href: "",
      target: "",
      rel: "",
      style: { display: "" },
      click: clickSpy,
      remove: removeSpy,
    };
    const fakeDoc = {
      createElement: vi.fn(() => createdAnchor),
      body: { appendChild: appendSpy, removeChild: removeSpy },
    } as unknown as Pick<Document, "createElement" | "body">;

    const opened = openBlobUrlInNewTab(
      "blob:https://hydra.local/pdf-ios-pwa",
      { open: openSpy },
      fakeDoc
    );

    expect(opened).toBe(true);
    expect(openSpy).toHaveBeenCalledWith("blob:https://hydra.local/pdf-ios-pwa", "_blank");
    expect(createdAnchor.href).toBe("blob:https://hydra.local/pdf-ios-pwa");
    expect(createdAnchor.target).toBe("_blank");
    expect(createdAnchor.rel).toBe("");
    expect(appendSpy).toHaveBeenCalledWith(createdAnchor);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it("fails closed on non-blob schemes and cross-origin blob URLs without calling window.open or createElement", () => {
    const openSpy = vi.fn(() => ({} as Window));
    const createElementSpy = vi.fn();
    const fakeWin = {
      open: openSpy,
      location: { origin: "https://hydra.local" },
    };
    const fakeDoc = {
      createElement: createElementSpy,
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    } as unknown as Pick<Document, "createElement" | "body">;

    const blockedUrls = [
      "",
      "https://evil.example",
      "https://evil.example/doc.pdf",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://evil.example/123",
      "blob:https://hydra.local.evil.example/123",
    ];

    for (const url of blockedUrls) {
      expect(openBlobUrlInNewTab(url, fakeWin, fakeDoc), `should reject ${url}`).toBe(false);
    }
    expect(openSpy).not.toHaveBeenCalled();
    expect(createElementSpy).not.toHaveBeenCalled();

    // Same-origin blob URL passes cleanly
    expect(
      openBlobUrlInNewTab("blob:https://hydra.local/same-origin-pdf", fakeWin, fakeDoc)
    ).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith("blob:https://hydra.local/same-origin-pdf", "_blank");
  });

  it("routes triggerBlobDownload across Android saveFileBase64, Desktop Tauri save_desktop_download, 10 MiB guard, and browser fallback", async () => {
    const {
      MAX_NATIVE_BLOB_DOWNLOAD_BYTES,
      isStrictStandardBase64,
      normalizeNativeDownloadMimeType,
      triggerBlobDownload,
    } = await import("../utils/mediaPreview.js");
    const { supportsNativePdfViewer } = await import("./pdf/pdfViewerState.js");
    const origWin = (globalThis as Record<string, unknown>).window;
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origFetch = globalThis.fetch;
    const origCreateObj = URL.createObjectURL;
    const origRevokeObj = URL.revokeObjectURL;

    // Truthful Android mobileWebBridge contract: downloadUrl rejects blob:/data: returning false,
    // while saveFileBase64 persists decoded base64 bytes (<= 10 MiB) to MediaStore Downloads.
    const androidDownloadUrl = vi.fn((url: string) => !/^(?:blob|data):/i.test(url));
    const saveFileBase64 = vi.fn(async () => true);
    const createElementSpy = vi.fn();

    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "http://127.0.0.1:18443" },
        __HYDRA_MOBILE_BRIDGE__: {
          isNativeMobile: true,
          downloadUrl: androidDownloadUrl,
          saveFileBase64,
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { createElement: createElementSpy },
      configurable: true,
      writable: true,
    });

    try {
      // 1. Android shell hides dead "open blob in new tab" button and blocks openBlobUrlInNewTab
      expect(
        supportsNativePdfViewer(
          { pdfViewerEnabled: true, userAgent: "Mozilla/5.0" },
          globalThis.window as unknown as Record<string, unknown>
        )
      ).toBe(false);
      expect(
        openBlobUrlInNewTab(
          "blob:http://127.0.0.1:18443/doc-1",
          globalThis.window as unknown as Window
        )
      ).toBe(false);

      // 2. Android shell: in-memory Blob routes directly to saveFileBase64 (not downloadUrl)
      const pdfBlob = new Blob(["%PDF-1.4\nhello"], { type: "application/pdf" });
      expect(await triggerBlobDownload(pdfBlob, "docs/quarterly.pdf", "application/pdf")).toBe(
        true
      );
      expect(saveFileBase64).toHaveBeenCalledTimes(1);
      expect(saveFileBase64).toHaveBeenCalledWith(
        btoa("%PDF-1.4\nhello"),
        "quarterly.pdf",
        "application/pdf"
      );
      expect(androidDownloadUrl).not.toHaveBeenCalled();
      expect(createElementSpy).not.toHaveBeenCalled();

      // 2b. Android shell fail-closed guards: 0-byte Blob never calls saveFileBase64, and
      //     saveFileBase64 returning false/throwing returns false (never falls through to <a download>)
      saveFileBase64.mockClear();
      const emptyBlob = new Blob([], { type: "application/pdf" });
      expect(await triggerBlobDownload(emptyBlob, "docs/empty.pdf", "application/pdf")).toBe(false);
      expect(saveFileBase64).not.toHaveBeenCalled();
      expect(createElementSpy).not.toHaveBeenCalled();

      saveFileBase64.mockResolvedValueOnce(false);
      expect(await triggerBlobDownload(pdfBlob, "docs/denied.pdf", "application/pdf")).toBe(false);
      expect(createElementSpy).not.toHaveBeenCalled();

      saveFileBase64.mockRejectedValueOnce(new Error("storage full"));
      expect(await triggerBlobDownload(pdfBlob, "docs/error.pdf", "application/pdf")).toBe(false);
      expect(createElementSpy).not.toHaveBeenCalled();

      // 2c. Non-native theme-only bridge (without isNativeMobile) is not misclassified as native shell
      expect(
        supportsNativePdfViewer(
          { pdfViewerEnabled: true, userAgent: "Mozilla/5.0" },
          { __TAURI_INTERNALS__: undefined, __HYDRA_MOBILE_BRIDGE__: {} }
        )
      ).toBe(true);

      // 3. Android shell: loopback HTTP URL still delegates to downloadUrl
      expect(
        await triggerBlobDownload("/api/machines/m1/files/stream?download=1", "clips/demo.mp4")
      ).toBe(true);
      expect(androidDownloadUrl).toHaveBeenCalledWith(
        "/api/machines/m1/files/stream?download=1",
        "demo.mp4"
      );

      // 4. Desktop Tauri v2 shell: hides new-tab blob button & invokes save_desktop_download
      const tauriInvoke = vi.fn(async () => "bundle.json");
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { origin: "http://127.0.0.1:18443" },
          __TAURI_INTERNALS__: { invoke: tauriInvoke },
        },
        configurable: true,
        writable: true,
      });
      expect(
        supportsNativePdfViewer(
          { pdfViewerEnabled: true, userAgent: "Mozilla/5.0" },
          globalThis.window as unknown as Record<string, unknown>
        )
      ).toBe(false);

      expect(isStrictStandardBase64(btoa("%PDF-1.4\nhello"))).toBe(true);
      expect(isStrictStandardBase64("data:application/pdf;base64,AAAA")).toBe(false);
      expect(isStrictStandardBase64("AAAA\nBBBB")).toBe(false);
      expect(normalizeNativeDownloadMimeType("application/json;charset=utf-8")).toBe(
        "application/json"
      );
      expect(normalizeNativeDownloadMimeType("bad mime")).toBe("application/octet-stream");

      const jsonBlob = new Blob(['{"ok":true}'], { type: "application/json;charset=utf-8" });
      expect(
        await triggerBlobDownload(jsonBlob, "export/bundle.json", "application/json;charset=utf-8")
      ).toBe(true);
      expect(tauriInvoke).toHaveBeenCalledWith("save_desktop_download", {
        payload: {
          filename: "bundle.json",
          data_base64: btoa('{"ok":true}'),
          mime_type: "application/json",
        },
      });

      // 5. Desktop Tauri fallback when command is unavailable on older binary or Blob exceeds 10 MiB
      const clickSpy = vi.fn();
      const removeSpy = vi.fn();
      const anchor = {
        href: "",
        download: "",
        rel: "",
        style: { display: "" },
        click: clickSpy,
        remove: removeSpy,
      };
      Object.defineProperty(globalThis, "document", {
        value: {
          createElement: vi.fn(() => anchor),
          body: { appendChild: vi.fn() },
        },
        configurable: true,
        writable: true,
      });
      URL.createObjectURL = vi.fn(() => "blob:http://127.0.0.1:18443/fallback-1");
      URL.revokeObjectURL = vi.fn();

      tauriInvoke.mockRejectedValueOnce(new Error("command save_desktop_download not found"));
      expect(await triggerBlobDownload(jsonBlob, "export/fallback.json")).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(anchor.download).toBe("fallback.json");
      expect(removeSpy).toHaveBeenCalledTimes(1);

      // Oversized (> 10 MiB) blob aborts BEFORE arrayBuffer/base64 encoding and invokes onTooLarge
      tauriInvoke.mockClear();
      const onTooLarge = vi.fn();
      const hugeArrayBufferSpy = vi.fn();
      const hugeBlob = {
        size: MAX_NATIVE_BLOB_DOWNLOAD_BYTES + 1,
        type: "application/octet-stream",
        arrayBuffer: hugeArrayBufferSpy,
      } as unknown as Blob;
      expect(await triggerBlobDownload(hugeBlob, "huge.bin", undefined, { onTooLarge })).toBe(
        false
      );
      expect(hugeArrayBufferSpy).not.toHaveBeenCalled();
      expect(tauriInvoke).not.toHaveBeenCalled();
      expect(onTooLarge).toHaveBeenCalledWith(MAX_NATIVE_BLOB_DOWNLOAD_BYTES);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: origWin,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
        writable: true,
      });
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObj;
      URL.revokeObjectURL = origRevokeObj;
    }
  });

  it("downloads any non-sensitive file via triggerRawFileDownload (native bridge first, X-Hydra-Fetch fallback, fail-closed on 403)", async () => {
    const {
      buildRawFileDownloadUrl,
      isUnsupportedBinaryReadError,
      sanitizeDownloadFilename,
      triggerRawFileDownload,
    } = await import("../utils/mediaPreview.js");

    expect(sanitizeDownloadFilename("../../evil/\x00foo:bar*?.zip")).toBe("foo_bar__.zip");
    expect(sanitizeDownloadFilename("..")).toBe("download");
    expect(sanitizeDownloadFilename(".")).toBe("download");
    expect(sanitizeDownloadFilename("\x00\x1f")).toBe("download");
    expect(sanitizeDownloadFilename("a".repeat(250)).length).toBe(180);

    expect(buildRawFileDownloadUrl("m 1", "/Users/dev/my repo", "dist/报告 1.zip")).toBe(
      "/api/machines/m%201/files/raw?project_path=%2FUsers%2Fdev%2Fmy%20repo&path=dist%2F%E6%8A%A5%E5%91%8A%201.zip&download=1"
    );

    expect(
      isUnsupportedBinaryReadError("ERR_BAD_REQUEST: binary files are not supported in read-only viewer")
    ).toBe(true);
    expect(isUnsupportedBinaryReadError("ERR_UNSUPPORTED_MEDIA: not binary media")).toBe(true);
    expect(isUnsupportedBinaryReadError("ERR_PATH_FORBIDDEN: secret file .env blocked")).toBe(false);
    expect(isUnsupportedBinaryReadError("HTTP 403 forbidden")).toBe(false);

    const origWin = (globalThis as Record<string, unknown>).window;
    const origDoc = (globalThis as Record<string, unknown>).document;
    const origFetch = globalThis.fetch;
    const origCreateObj = URL.createObjectURL;
    const origRevokeObj = URL.revokeObjectURL;

    const bridgeDownload = vi.fn(() => true);
    const fetchMock = vi.fn();
    Object.defineProperty(globalThis, "window", {
      value: { __HYDRA_MOBILE_BRIDGE__: { downloadUrl: bridgeDownload } },
      configurable: true,
      writable: true,
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // 1. Native Android/WebView bridge takes precedence with zero fetch call
      const viaBridge = await triggerRawFileDownload("m1", "/repo", "archives/report.zip");
      expect(viaBridge).toBe(true);
      expect(bridgeDownload).toHaveBeenCalledWith(
        "/api/machines/m1/files/raw?project_path=%2Frepo&path=archives%2Freport.zip&download=1",
        "report.zip"
      );
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. When bridge returns false, falls back to same-origin fetch with X-Hydra-Fetch: 1 + Blob anchor
      bridgeDownload.mockReturnValueOnce(false);
      const clickSpy = vi.fn();
      const removeSpy = vi.fn();
      const anchor = {
        href: "",
        download: "",
        rel: "",
        style: { display: "" },
        click: clickSpy,
        remove: removeSpy,
      };
      Object.defineProperty(globalThis, "document", {
        value: {
          createElement: vi.fn(() => anchor),
          body: { appendChild: vi.fn() },
        },
        configurable: true,
        writable: true,
      });
      URL.createObjectURL = vi.fn(() => "blob:https://hydra.local/zip-1");
      URL.revokeObjectURL = vi.fn();
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200 })
      );

      const viaBrowser = await triggerRawFileDownload("m1", "/repo", "archives/report.zip");
      expect(viaBrowser).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/machines/m1/files/raw?project_path=%2Frepo&path=archives%2Freport.zip&download=1",
        expect.objectContaining({
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "X-Hydra-Fetch": "1" },
        })
      );
      expect(anchor.href).toBe("blob:https://hydra.local/zip-1");
      expect(anchor.download).toBe("report.zip");
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      // 3. Native bridge throwing or returning Promise.resolve(false) safely degrades to fetch fallback
      bridgeDownload.mockImplementationOnce(() => {
        throw new Error("bridge crashed");
      });
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([0x50, 0x4b]), { status: 200 })
      );
      expect(
        await triggerRawFileDownload("m1", "/repo", "archives/report.zip", "../bad\x07:name.zip")
      ).toBe(true);
      expect(anchor.download).toBe("bad_name.zip");
      expect(clickSpy).toHaveBeenCalledTimes(2);

      bridgeDownload.mockReturnValueOnce(Promise.resolve(false) as unknown as boolean);
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([0x50, 0x4b]), { status: 200 })
      );
      expect(await triggerRawFileDownload("m1", "/repo", "archives/report.zip")).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(3);

      // 4. Non-200 (403 Forbidden / 204) fails closed and never triggers a download click
      bridgeDownload.mockReturnValueOnce(false);
      fetchMock.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
      const denied = await triggerRawFileDownload("m1", "/repo", ".env");
      expect(denied).toBe(false);
      expect(clickSpy).toHaveBeenCalledTimes(3);

      bridgeDownload.mockReturnValueOnce(false);
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect(await triggerRawFileDownload("m1", "/repo", "archives/empty.zip")).toBe(false);
      expect(clickSpy).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: origWin,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: origDoc,
        configurable: true,
        writable: true,
      });
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObj;
      URL.revokeObjectURL = origRevokeObj;
    }
  });
});
