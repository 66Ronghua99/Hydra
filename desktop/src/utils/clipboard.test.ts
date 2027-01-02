import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTextWithFallback } from "./clipboard";

describe("copyTextWithFallback", () => {
  const originalNavigator = globalThis.navigator;
  const originalDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: originalNavigator,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    await expect(copyTextWithFallback("hello hydra")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello hydra");
  });

  it("falls back to document.execCommand('copy') when clipboard API rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    const removed = vi.fn();
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: removed,
    };
    const appendChild = vi.fn();
    const execCommand = vi.fn().mockReturnValue(true);

    Object.defineProperty(globalThis, "document", {
      value: {
        body: { appendChild },
        createElement: vi.fn().mockReturnValue(fakeTextarea),
        execCommand,
      },
      configurable: true,
    });

    await expect(copyTextWithFallback("fallback-cmd")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("fallback-cmd");
    expect(fakeTextarea.value).toBe("fallback-cmd");
    expect(appendChild).toHaveBeenCalledWith(fakeTextarea);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it("returns false cleanly when neither clipboard API nor DOM fallback is available", async () => {
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: undefined,
      configurable: true,
    });

    await expect(copyTextWithFallback("noop")).resolves.toBe(false);
  });
});
