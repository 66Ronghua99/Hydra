import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  DirectImageFileInput,
  createFilePickerReentryController,
  type FilePickerReentryEnv,
} from "./DirectImageFileInput.js";

function createFakeEnv() {
  const windowListeners: Record<"blur" | "focus", Set<() => void>> = {
    blur: new Set(),
    focus: new Set(),
  };
  const visibilityListeners = new Set<() => void>();
  let visibilityState: DocumentVisibilityState = "visible";
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const env: FilePickerReentryEnv = {
    addWindowListener: (type, fn) => {
      windowListeners[type].add(fn);
    },
    removeWindowListener: (type, fn) => {
      windowListeners[type].delete(fn);
    },
    addDocumentVisibilityListener: (fn) => {
      visibilityListeners.add(fn);
    },
    removeDocumentVisibilityListener: (fn) => {
      visibilityListeners.delete(fn);
    },
    getVisibilityState: () => visibilityState,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      timers.delete(id as unknown as number);
    },
  };

  return {
    env,
    emitWindow(type: "blur" | "focus") {
      for (const fn of Array.from(windowListeners[type])) fn();
    },
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
      for (const fn of Array.from(visibilityListeners)) fn();
    },
    flushTimers() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of entries) {
        t.fn();
      }
    },
    pendingTimerCount: () => timers.size,
    listenerCounts: () => ({
      blur: windowListeners.blur.size,
      focus: windowListeners.focus.size,
      visibility: visibilityListeners.size,
    }),
  };
}

function createFakeInput() {
  const cancelListeners = new Set<() => void>();
  return {
    el: {
      addEventListener: (type: string, fn: () => void) => {
        if (type === "cancel") cancelListeners.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        if (type === "cancel") cancelListeners.delete(fn);
      },
    } as unknown as Pick<HTMLInputElement, "addEventListener" | "removeEventListener">,
    emitCancel() {
      for (const fn of Array.from(cancelListeners)) fn();
    },
    cancelListenerCount: () => cancelListeners.size,
  };
}

describe("createFilePickerReentryController", () => {
  it("blocks rapid duplicate taps until change (complete) or native cancel fires", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const changes: boolean[] = [];
    const ctrl = createFilePickerReentryController((p) => changes.push(p), {
      env: fakeEnv.env,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    expect(ctrl.isPending()).toBe(true);
    // Duplicate tap while pending MUST be blocked.
    expect(ctrl.tryBegin(fakeInput.el)).toBe(false);
    expect(changes).toEqual([true]);

    // Native `cancel` event releases immediately and cleans up listeners.
    fakeInput.emitCancel();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(fakeInput.cancelListenerCount()).toBe(0);
    expect(fakeEnv.listenerCounts()).toEqual({ blur: 0, focus: 0, visibility: 0 });

    // Next tap is allowed again and completes cleanly on file selection.
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    ctrl.complete();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false, true, false]);
  });

  it("holds lock while OS gallery hides/blurs the page and recovers cleanly on window focus or visibilitychange", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const changes: boolean[] = [];
    const ctrl = createFilePickerReentryController((p) => changes.push(p), {
      env: fakeEnv.env,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    // OS gallery opens -> page blurs -> idle fallback timer is cleared so long gallery browsing stays guarded.
    fakeEnv.emitWindow("blur");
    expect(fakeEnv.pendingTimerCount()).toBe(0);
    expect(ctrl.isPending()).toBe(true);

    // User cancels gallery on older WebView that emits focus (without cancel event).
    fakeEnv.emitWindow("focus");
    expect(fakeEnv.pendingTimerCount()).toBe(1);
    fakeEnv.flushTimers();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false]);

    // Also covers visibilitychange hidden -> visible recovery.
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    fakeEnv.setVisibility("hidden");
    expect(fakeEnv.pendingTimerCount()).toBe(0);
    fakeEnv.setVisibility("visible");
    expect(fakeEnv.pendingTimerCount()).toBe(1);
    fakeEnv.flushTimers();
    expect(ctrl.isPending()).toBe(false);
  });

  it("recovers via idle fallback if browser suppresses the picker without blur/cancel", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const ctrl = createFilePickerReentryController(vi.fn(), {
      env: fakeEnv.env,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    expect(fakeEnv.pendingTimerCount()).toBe(1);
    fakeEnv.flushTimers();
    expect(ctrl.isPending()).toBe(false);
    expect(fakeEnv.listenerCounts()).toEqual({ blur: 0, focus: 0, visibility: 0 });
  });
});

describe("DirectImageFileInput", () => {
  it("renders a full-bleed transparent <input type=file accept=image/*> without sr-only or aria-hidden", () => {
    const html = renderToStaticMarkup(
      <DirectImageFileInput
        disabled={false}
        ariaLabel="Upload Image"
        containerTestId="mobile-attach-image-label"
        inputTestId="feed-image-input"
        onFilesSelected={vi.fn()}
      >
        {() => <span className="pointer-events-none">Upload Image</span>}
      </DirectImageFileInput>
    );

    expect(html).toContain('data-testid="mobile-attach-image-label"');
    expect(html).toContain("relative overflow-hidden");
    expect(html).toMatch(
      /<input[^>]*type="file"[^>]*data-testid="feed-image-input"[^>]*accept="image\/\*"[^>]*multiple=""/
    );
    expect(html).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(html).not.toContain('aria-hidden="true"');
    expect(html).not.toContain("sr-only");
    expect(html).not.toContain("for=");
  });

  it("marks both container and overlaid input disabled when disabled=true", () => {
    const html = renderToStaticMarkup(
      <DirectImageFileInput
        disabled={true}
        ariaLabel="Upload Image"
        containerTestId="mobile-attach-image-label"
        inputTestId="feed-image-input"
        onFilesSelected={vi.fn()}
      >
        {() => <span>Upload Image</span>}
      </DirectImageFileInput>
    );

    expect(html).toMatch(/<div[^>]*data-testid="mobile-attach-image-label"[^>]*aria-disabled="true"/);
    expect(html).toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*disabled=""/);
    expect(html).toContain("pointer-events-none cursor-not-allowed");
  });
});
