import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  DirectImageFileInput,
  createFilePickerReentryController,
  type FilePickerReentryEnv,
} from "./DirectImageFileInput.js";

function createFakeEnv() {
  const windowListeners: Record<"blur" | "focus" | "pageshow", Set<() => void>> = {
    blur: new Set(),
    focus: new Set(),
    pageshow: new Set(),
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
    emitWindow(type: "blur" | "focus" | "pageshow") {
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
    flushTimersMatching(predicate: (ms: number) => boolean) {
      const entries = Array.from(timers.entries()).filter(([, t]) => predicate(t.ms));
      for (const [id] of entries) timers.delete(id);
      for (const [, t] of entries) t.fn();
    },
    pendingTimerDelays: () => Array.from(timers.values()).map((t) => t.ms),
    listenerCounts: () => ({
      blur: windowListeners.blur.size,
      focus: windowListeners.focus.size,
      pageshow: windowListeners.pageshow.size,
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

    // Native `cancel` event releases immediately and cleans up all listeners and timers.
    fakeInput.emitCancel();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(fakeInput.cancelListenerCount()).toBe(0);
    expect(fakeEnv.pendingTimerDelays()).toEqual([]);
    expect(fakeEnv.listenerCounts()).toEqual({ blur: 0, focus: 0, pageshow: 0, visibility: 0 });

    // Next tap is allowed again and completes cleanly on file selection.
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    ctrl.complete();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false, true, false]);
  });

  it("holds lock across blur/hidden while preserving bounded max-pending timeout, and recovers on focus, pageshow, or visibilitychange", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const changes: boolean[] = [];
    const ctrl = createFilePickerReentryController((p) => changes.push(p), {
      env: fakeEnv.env,
      focusRecoveryDelayMs: 400,
      idleFallbackDelayMs: 2500,
      maxPendingDelayMs: 20_000,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    expect(fakeEnv.pendingTimerDelays()).toEqual([2500, 20_000]);

    // OS gallery opens -> page blurs -> idle timer cleared, bounded 20s ceiling remains active!
    fakeEnv.emitWindow("blur");
    expect(fakeEnv.pendingTimerDelays()).toEqual([20_000]);
    expect(ctrl.isPending()).toBe(true);

    // User cancels gallery on older WebView that emits focus (without cancel event).
    fakeEnv.emitWindow("focus");
    expect(fakeEnv.pendingTimerDelays()).toEqual([20_000, 400]);
    fakeEnv.flushTimersMatching((ms) => ms === 400);
    expect(ctrl.isPending()).toBe(false);
    expect(fakeEnv.pendingTimerDelays()).toEqual([]);
    expect(changes).toEqual([true, false]);

    // Covers pageshow recovery (e.g. mobile/bfcache return without focus).
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    fakeEnv.emitWindow("blur");
    fakeEnv.emitWindow("pageshow");
    fakeEnv.flushTimersMatching((ms) => ms === 400);
    expect(ctrl.isPending()).toBe(false);

    // Covers visibilitychange hidden -> visible recovery.
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    fakeEnv.setVisibility("hidden");
    expect(fakeEnv.pendingTimerDelays()).toEqual([20_000]);
    fakeEnv.setVisibility("visible");
    fakeEnv.flushTimersMatching((ms) => ms === 400);
    expect(ctrl.isPending()).toBe(false);
  });

  it("never deadlocks permanently if blur occurs and neither cancel nor focus/pageshow ever fires (bounded max-pending fallback)", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const changes: boolean[] = [];
    const ctrl = createFilePickerReentryController((p) => changes.push(p), {
      env: fakeEnv.env,
      maxPendingDelayMs: 20_000,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    fakeEnv.emitWindow("blur");
    expect(ctrl.isPending()).toBe(true);
    expect(fakeEnv.pendingTimerDelays()).toEqual([20_000]);

    // Bounded max-pending timer fires -> releases guard and cleans up listeners.
    fakeEnv.flushTimers();
    expect(ctrl.isPending()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(fakeEnv.listenerCounts()).toEqual({ blur: 0, focus: 0, pageshow: 0, visibility: 0 });
    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
  });

  it("recovers via idle fallback if browser suppresses the picker without blur/cancel", () => {
    const fakeEnv = createFakeEnv();
    const fakeInput = createFakeInput();
    const ctrl = createFilePickerReentryController(vi.fn(), {
      env: fakeEnv.env,
      idleFallbackDelayMs: 2500,
      maxPendingDelayMs: 20_000,
    });

    expect(ctrl.tryBegin(fakeInput.el)).toBe(true);
    fakeEnv.flushTimersMatching((ms) => ms === 2500);
    expect(ctrl.isPending()).toBe(false);
    expect(fakeEnv.pendingTimerDelays()).toEqual([]);
    expect(fakeEnv.listenerCounts()).toEqual({ blur: 0, focus: 0, pageshow: 0, visibility: 0 });
  });
});

describe("DirectImageFileInput", () => {
  it("renders a full-bleed transparent <input type=file accept=image/*> with empty title suppression and forwarded aria-describedby", () => {
    const html = renderToStaticMarkup(
      <DirectImageFileInput
        disabled={false}
        ariaLabel="Upload Image"
        aria-describedby="tooltip-id-123"
        containerTestId="mobile-attach-image-label"
        inputTestId="feed-image-input"
        onFilesSelected={vi.fn()}
      >
        {() => <span className="pointer-events-none">Upload Image</span>}
      </DirectImageFileInput>
    );

    expect(html).toContain('data-testid="mobile-attach-image-label"');
    expect(html).toContain("relative overflow-hidden");
    // aria-describedby is forwarded onto the focusable <input type="file"> (not left on the non-focusable <div>)
    expect(html).not.toMatch(/<div[^>]*aria-describedby="tooltip-id-123"/);
    expect(html).toMatch(
      /<input[^>]*type="file"[^>]*data-testid="feed-image-input"[^>]*accept="image\/\*"[^>]*multiple=""[^>]*aria-label="Upload Image"[^>]*aria-describedby="tooltip-id-123"[^>]*title=""/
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
