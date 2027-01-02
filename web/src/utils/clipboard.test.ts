import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextWithFallback } from "./clipboard.js";

describe("copyTextWithFallback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    expect(await copyTextWithFallback("hello hydra")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello hydra");
  });

  it("falls back to hidden textarea + document.execCommand('copy') when writeText rejects or is missing", async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException("NotAllowedError", "NotAllowedError");
    });
    const prevFocus = vi.fn();
    const removeChild = vi.fn();
    const appended: unknown[] = [];
    const textareaMock = {
      value: "",
      style: {} as Record<string, string>,
      parentNode: { removeChild },
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const execCommand = vi.fn(() => true);

    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("document", {
      activeElement: { focus: prevFocus },
      body: {
        appendChild: vi.fn((el: unknown) => appended.push(el)),
      },
      createElement: vi.fn(() => textareaMock),
      execCommand,
    });

    expect(await copyTextWithFallback("fallback-secret-token")).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(textareaMock.value).toBe("fallback-secret-token");
    expect(textareaMock.setAttribute).toHaveBeenCalledWith("readonly", "");
    expect(textareaMock.select).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(removeChild).toHaveBeenCalledWith(textareaMock);
    expect(prevFocus).toHaveBeenCalledTimes(1);
  });

  it("returns false cleanly when neither Clipboard API nor execCommand succeeds", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", undefined);
    expect(await copyTextWithFallback("cannot-copy")).toBe(false);
  });
});
