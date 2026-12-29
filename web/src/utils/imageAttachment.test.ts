import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IMAGE_FILE_INPUT_ACCEPT,
  MAX_DECODED_IMAGE_DIMENSION,
  MAX_RAW_IMAGE_INPUT_BYTES,
  MAX_SINGLE_IMAGE_BYTES,
  arrayBufferToBase64,
  fileDraftKey,
  formatAttachmentBytes,
  isAllowedImageMime,
  isSelectableImageFile,
  processImageFile,
  sniffAllowedImageMime,
  toProtocolAttachments,
} from "./imageAttachment.js";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_MAGIC = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_MAGIC = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

function mockBrowserDecodeEnvironment(opts: {
  naturalWidth?: number;
  naturalHeight?: number;
  decodeError?: boolean;
  encodedMime?: string;
  encodedBytes?: Uint8Array<ArrayBuffer>;
}) {
  const prevDocument = globalThis.document;
  const prevImage = globalThis.Image;
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-preview");
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const encodedBytes = opts.encodedBytes ?? JPEG_MAGIC;
  const encodedMime = opts.encodedMime ?? "image/jpeg";

  class MockImage {
    naturalWidth = opts.naturalWidth ?? 800;
    naturalHeight = opts.naturalHeight ?? 600;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => {
        if (opts.decodeError) {
          this.onerror?.();
        } else {
          this.onload?.();
        }
      });
    }
  }

  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({
      drawImage: vi.fn(),
    })),
    toBlob: vi.fn((cb: (b: Blob | null) => void, requestedMime?: string) => {
      const mime = encodedMime || requestedMime || "image/jpeg";
      cb(new Blob([encodedBytes], { type: mime }));
    }),
  };

  Object.defineProperty(globalThis, "Image", {
    configurable: true,
    writable: true,
    value: MockImage,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") return fakeCanvas;
        return {};
      }),
    },
  });

  return {
    fakeCanvas,
    restore() {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          writable: true,
          value: prevDocument,
        });
      }
      if (prevImage === undefined) {
        delete (globalThis as Record<string, unknown>).Image;
      } else {
        Object.defineProperty(globalThis, "Image", {
          configurable: true,
          writable: true,
          value: prevImage,
        });
      }
    },
  };
}

describe("imageAttachment utilities", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses broad image/* accept attribute and validates allowed image MIME types", () => {
    expect(IMAGE_FILE_INPUT_ACCEPT).toBe("image/*");
    expect(isAllowedImageMime("image/png")).toBe(true);
    expect(isAllowedImageMime("IMAGE/JPEG")).toBe(true);
    expect(isAllowedImageMime("image/webp; charset=binary")).toBe(true);
    expect(isAllowedImageMime("image/gif")).toBe(true);
    expect(isAllowedImageMime("image/svg+xml")).toBe(false);
    expect(isAllowedImageMime("image/svg+xml; charset=utf-8")).toBe(false);
    expect(isAllowedImageMime("image/heic")).toBe(false);
    expect(isAllowedImageMime("application/pdf")).toBe(false);
  });

  it("filters selectable image files while rejecting SVG (including MIME params) and non-images", () => {
    expect(isSelectableImageFile({ type: "image/png", name: "a.png" })).toBe(true);
    expect(isSelectableImageFile({ type: "image/heic", name: "IMG_1.HEIC" })).toBe(true);
    expect(isSelectableImageFile({ type: "", name: "IMG_2.heif" })).toBe(true);
    expect(isSelectableImageFile({ type: "", name: "shot.avif" })).toBe(true);
    expect(isSelectableImageFile({ type: "image/svg+xml", name: "icon.svg" })).toBe(false);
    expect(
      isSelectableImageFile({ type: "image/svg+xml; charset=utf-8", name: "icon.png" })
    ).toBe(false);
    expect(isSelectableImageFile({ type: "image/xml", name: "x.png" })).toBe(false);
    expect(isSelectableImageFile({ type: "", name: "icon.svg" })).toBe(false);
    expect(isSelectableImageFile({ type: "application/pdf", name: "doc.pdf" })).toBe(false);
    expect(isSelectableImageFile({ type: "", name: "notes.txt" })).toBe(false);
  });

  it("sniffs PNG, JPEG, GIF, and WebP from leading magic bytes", () => {
    expect(sniffAllowedImageMime(PNG_MAGIC)).toBe("image/png");
    expect(sniffAllowedImageMime(JPEG_MAGIC)).toBe("image/jpeg");
    expect(sniffAllowedImageMime(GIF_MAGIC)).toBe("image/gif");
    expect(sniffAllowedImageMime(WEBP_MAGIC)).toBe("image/webp");
    expect(sniffAllowedImageMime(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull();
  });

  it("encodes ArrayBuffer to standard base64", () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer;
    expect(arrayBufferToBase64(bytes)).toBe("iVBORw==");
  });

  it("builds stable file draft keys and protocol attachments", () => {
    expect(fileDraftKey("src/a.ts")).toBe("src/a.ts");
    expect(fileDraftKey("src/a.ts", 10)).toBe("src/a.ts#L10");
    expect(fileDraftKey("src/a.ts", 10, 25)).toBe("src/a.ts#L10-L25");
    expect(formatAttachmentBytes(512)).toBe("512 B");
    expect(formatAttachmentBytes(4096)).toBe("4 KB");
    expect(formatAttachmentBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");

    const out = toProtocolAttachments(
      [
        {
          id: "i1",
          name: "shot.png",
          mimeType: "image/png",
          dataBase64: "iVBORw==",
          sizeBytes: 4,
          previewUrl: "blob:test",
        },
      ],
      [
        { id: "f1", path: "src/app.ts", startLine: 10, endLine: 20 },
        { id: "f2", path: "README.md" },
      ]
    );
    expect(out).toEqual([
      { type: "image", mime_type: "image/png", data_base64: "iVBORw==", name: "shot.png" },
      { type: "project_file", path: "src/app.ts", start_line: 10, end_line: 20 },
      { type: "project_file", path: "README.md" },
    ]);
  });

  it("accepts empty-MIME Android gallery PNG/JPEG files via magic-byte sniffing", async () => {
    const pngNoMime = new File([PNG_MAGIC], "Screenshot_20261228.png", { type: "" });
    const draft = await processImageFile(pngNoMime);
    expect(draft.mimeType).toBe("image/png");
    expect(draft.name).toBe("Screenshot_20261228.png");
    expect(draft.sizeBytes).toBe(PNG_MAGIC.length);

    const jpgAlias = new File([JPEG_MAGIC], "camera.jpg", { type: "image/jpg" });
    const jpgDraft = await processImageFile(jpgAlias);
    expect(jpgDraft.mimeType).toBe("image/jpeg");
    expect(jpgDraft.sizeBytes).toBe(JPEG_MAGIC.length);
  });

  it("transcodes HEIC, HEIF, AVIF, BMP, and empty-MIME browser-decodable images into allowed MIME types", async () => {
    const env = mockBrowserDecodeEnvironment({
      naturalWidth: 1600,
      naturalHeight: 1200,
      encodedMime: "image/jpeg",
      encodedBytes: JPEG_MAGIC,
    });
    try {
      const heic = new File([new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])], "IMG_001.HEIC", {
        type: "image/heic",
      });
      const heicDraft = await processImageFile(heic);
      expect(heicDraft.mimeType).toBe("image/jpeg");
      expect(heicDraft.name).toBe("IMG_001.jpg");
      expect(env.fakeCanvas.toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.85);

      const bmpEmptyMime = new File([new Uint8Array([0x42, 0x4d, 0x10, 0x00])], "capture.bmp", {
        type: "",
      });
      const bmpDraft = await processImageFile(bmpEmptyMime);
      expect(isAllowedImageMime(bmpDraft.mimeType)).toBe(true);
      expect(bmpDraft.name).toBe("capture.jpg");

      const avif = new File([new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70])], "photo.avif", {
        type: "image/avif",
      });
      const avifDraft = await processImageFile(avif);
      expect(isAllowedImageMime(avifDraft.mimeType)).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("blocks SVG MIME parameters, UTF-8/UTF-16 BOM, comment-prefixed SVG, whitespace-padded SVG, and spoofed image/gif payloads", async () => {
    // 1. Parameterized SVG MIME bypass attempt
    await expect(
      processImageFile(
        new File([PNG_MAGIC], "bypass.png", { type: "image/svg+xml; charset=utf-8" })
      )
    ).rejects.toThrow(/Unsupported image format/);

    // 2. UTF-8 BOM + <svg>
    const utf8BomSvg = new Uint8Array([
      0xef, 0xbb, 0xbf,
      ...Array.from(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")),
    ]);
    await expect(
      processImageFile(new File([utf8BomSvg], "bom.png", { type: "" }))
    ).rejects.toThrow(/Unsupported image format/);

    // 3. UTF-16LE BOM + <svg>
    const svgText = "<svg></svg>";
    const utf16LeBytes = new Uint8Array(2 + svgText.length * 2);
    utf16LeBytes[0] = 0xff;
    utf16LeBytes[1] = 0xfe;
    for (let i = 0; i < svgText.length; i += 1) {
      utf16LeBytes[2 + i * 2] = svgText.charCodeAt(i);
      utf16LeBytes[2 + i * 2 + 1] = 0;
    }
    await expect(
      processImageFile(new File([utf16LeBytes], "bom16.png", { type: "" }))
    ).rejects.toThrow(/Unsupported image format/);

    // 4. HTML/XML comment prefix before <svg>
    await expect(
      processImageFile(
        new File(["<!-- benign comment --><svg onload=alert(1)></svg>"], "comment.png", { type: "" })
      )
    ).rejects.toThrow(/Unsupported image format/);

    // 5. > 64B leading whitespace padding before <svg>
    await expect(
      processImageFile(
        new File([`${" ".repeat(120)}<svg></svg>`], "padded.png", { type: "" })
      )
    ).rejects.toThrow(/Unsupported image format/);

    // 6. Spoofed `image/gif` MIME with non-GIF bytes MUST NOT take the GIF passthrough fast path
    await expect(
      processImageFile(
        new File([new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])], "spoof.gif", {
          type: "image/gif",
        })
      )
    ).rejects.toThrow(/Unsupported image format/);

    // Even in a browser environment, spoofed `image/gif` with undecodable bytes fails decode instead of passing through
    const decodeFailEnv = mockBrowserDecodeEnvironment({ decodeError: true });
    try {
      await expect(
        processImageFile(
          new File([new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])], "spoof.gif", {
            type: "image/gif",
          })
        )
      ).rejects.toThrow(/Could not decode image/);
    } finally {
      decodeFailEnv.restore();
    }

    // Spoofed `image/jpeg` on genuine PNG bytes obeys magic bytes and emits `image/png`
    const pngClaimedJpeg = new File([PNG_MAGIC], "actually-png.jpg", { type: "image/jpeg" });
    const sniffedDraft = await processImageFile(pngClaimedJpeg);
    expect(sniffedDraft.mimeType).toBe("image/png");
  });

  it("enforces raw file size ceiling (25 MiB), decoded pixel-bomb ceilings, and standard rejections", async () => {
    await expect(
      processImageFile(new File(["%PDF-1.7"], "manual.pdf", { type: "application/pdf" }))
    ).rejects.toThrow(/Unsupported image format/);

    await expect(
      processImageFile(new File(["hello"], "notes.txt", { type: "" }))
    ).rejects.toThrow(/Unsupported image format/);

    await expect(
      processImageFile(new File([], "empty.png", { type: "image/png" }))
    ).rejects.toThrow(/empty/i);

    // Oversized raw input (> 25 MiB) rejected before decode
    const hugeFile = {
      name: "huge-camera.heic",
      type: "image/heic",
      size: MAX_RAW_IMAGE_INPUT_BYTES + 1,
    } as File;
    await expect(processImageFile(hugeFile)).rejects.toThrow(/25 MB/);

    // Genuine GIF > 2 MiB rejected
    const oversizedGifBytes = new Uint8Array(MAX_SINGLE_IMAGE_BYTES + 1);
    oversizedGifBytes.set(GIF_MAGIC, 0);
    await expect(
      processImageFile(new File([oversizedGifBytes], "huge.gif", { type: "image/gif" }))
    ).rejects.toThrow(/2 MB/);

    // Decoded single-edge dimension bomb (> 16,384px) rejected before canvas draw
    const dimBombEnv = mockBrowserDecodeEnvironment({
      naturalWidth: MAX_DECODED_IMAGE_DIMENSION + 1,
      naturalHeight: 100,
    });
    try {
      await expect(
        processImageFile(new File([PNG_MAGIC], "wide-bomb.png", { type: "image/png" }))
      ).rejects.toThrow(/dimensions .* exceed/i);
      expect(dimBombEnv.fakeCanvas.getContext).not.toHaveBeenCalled();
    } finally {
      dimBombEnv.restore();
    }

    // Decoded total pixel area bomb (10,000 x 10,000 = 100 MP > 64 MP) rejected before canvas draw
    const areaBombEnv = mockBrowserDecodeEnvironment({
      naturalWidth: 10_000,
      naturalHeight: 10_000,
    });
    try {
      await expect(
        processImageFile(new File([PNG_MAGIC], "area-bomb.png", { type: "image/png" }))
      ).rejects.toThrow(/dimensions .* exceed/i);
      expect(areaBombEnv.fakeCanvas.getContext).not.toHaveBeenCalled();
    } finally {
      areaBombEnv.restore();
    }
  });
});
