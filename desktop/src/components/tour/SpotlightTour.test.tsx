import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findVisibleTourTarget,
  normalizeTargetSelectors,
  resolveTourKeyboardAction,
  SpotlightTour,
  type SpotlightTourLabels,
  type SpotlightTourStep,
} from "./SpotlightTour";

const hookHarness = vi.hoisted(() => ({
  enabled: false,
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
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  const useState = ((init: unknown) => {
    if (!hookHarness.enabled) return actual.useState(init as never);
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      const prev = hookHarness.slots[idx];
      const computed =
        typeof next === "function" ? (next as (p: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, computed)) {
        hookHarness.slots[idx] = computed;
        hookHarness.dirty = true;
      }
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    if (!hookHarness.enabled) return actual.useRef(init as never);
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.enabled) return actual.useCallback(fn as never, deps as never);
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.enabled) return actual.useMemo(fn as never, deps as never);
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.enabled) return actual.useEffect(fn as never, deps as never);
    const idx = hookHarness.effectCursor++;
    const prev = hookHarness.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useId = (() => {
    if (!hookHarness.enabled) return actual.useId();
    return "test-mask";
  }) as typeof actual.useId;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
      useId,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
    useId,
  };
});

function resetHarness() {
  for (const eff of hookHarness.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
  hookHarness.enabled = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.dirty = false;
  hookHarness.effects = [];
  hookHarness.effectCursor = 0;
}

function renderWithHarness<T>(fn: () => T): T {
  hookHarness.enabled = true;
  let result!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookHarness.cursor = 0;
    hookHarness.effectCursor = 0;
    hookHarness.dirty = false;
    result = fn();
    for (const eff of hookHarness.effects) {
      if (eff.fn) {
        eff.cleanup?.();
        const run = eff.fn;
        eff.fn = undefined;
        const cleanup = run();
        eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    }
    if (!hookHarness.dirty) break;
  }
  hookHarness.enabled = false;
  return result;
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

const TEST_LABELS: SpotlightTourLabels = {
  stepCounterPrefix: "Step",
  skipBtn: "Skip",
  prevBtn: "Back",
  nextBtn: "Next",
  finishBtn: "Done",
  closeAria: "Close guide",
  stepDotsAria: "Tour progress",
};

const SAMPLE_STEPS: SpotlightTourStep[] = [
  {
    id: "step-welcome",
    target: null,
    placement: "center",
    title: "Welcome",
    body: "Quick tour intro",
    note: "Press arrow keys to navigate.",
  },
  {
    id: "step-middle",
    target: '[data-tour="mid"]',
    placement: "bottom",
    title: "Middle Step",
    body: "Middle details",
    bullets: ["Point A", "Point B"],
  },
  {
    id: "step-end",
    target: '[data-tour="end"]',
    placement: "top",
    title: "All Set",
    body: "Ready to go",
    quickAction: {
      label: "Launch Action",
      variant: "primary",
      testId: "tour-sample-cta",
      onClick: () => {},
    },
  },
];

describe("SpotlightTour engine", () => {
  afterEach(() => {
    resetHarness();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      <SpotlightTour
        open={false}
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(html).toBe("");
  });

  it("renders SVG mask scrim, step counter, dots, and proper first/middle/last controls", () => {
    const htmlStep0 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={0}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep0).toContain('data-testid="spotlight-tour-overlay"');
    expect(htmlStep0).toContain('data-testid="tour-scrim-svg"');
    expect(htmlStep0).toContain('role="dialog"');
    expect(htmlStep0).toContain('aria-modal="true"');
    expect(htmlStep0).toContain('data-step-id="step-welcome"');
    expect(htmlStep0).toContain("Step 1 / 3");
    expect(htmlStep0).toContain('data-testid="tour-step-dot-0"');
    expect(htmlStep0).toContain('data-testid="tour-step-dot-2"');
    expect(htmlStep0).toContain('data-testid="tour-skip-btn"');
    expect(htmlStep0).toContain('data-testid="tour-next-btn"');
    expect(htmlStep0).not.toContain('data-testid="tour-prev-btn"');
    expect(htmlStep0).not.toContain('data-testid="tour-finish-btn"');

    const htmlStep1 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={1}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep1).toContain("Step 2 / 3");
    expect(htmlStep1).toContain('data-testid="tour-prev-btn"');
    expect(htmlStep1).toContain('data-testid="tour-next-btn"');
    expect(htmlStep1).toContain('data-testid="tour-step-bullets"');
    expect(htmlStep1).toContain("Point A");

    const htmlStep2 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={2}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep2).toContain("Step 3 / 3");
    expect(htmlStep2).toContain('data-testid="tour-prev-btn"');
    expect(htmlStep2).toContain('data-testid="tour-finish-btn"');
    expect(htmlStep2).not.toContain('data-testid="tour-next-btn"');
    expect(htmlStep2).toContain('data-testid="tour-sample-cta"');
    expect(htmlStep2).toContain("Launch Action");
  });

  it("resolves keyboard shortcuts safely and ignores arrows inside editable controls", () => {
    expect(resolveTourKeyboardAction("Escape", null, 0, 3)).toBe("close");
    expect(resolveTourKeyboardAction("ArrowRight", null, 0, 3)).toBe("next");
    expect(resolveTourKeyboardAction("ArrowRight", null, 2, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", null, 0, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", null, 1, 3)).toBe("prev");

    const fakeInput = { tagName: "INPUT" } as unknown as EventTarget;
    const fakeTextarea = { tagName: "TEXTAREA" } as unknown as EventTarget;
    const fakeEditable = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    expect(resolveTourKeyboardAction("ArrowRight", fakeInput, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", fakeTextarea, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowRight", fakeEditable, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("Escape", fakeInput, 1, 3)).toBe("close");
  });

  it("normalizes selectors and skips hidden 0x0 elements when probing targets", () => {
    expect(normalizeTargetSelectors(null)).toEqual([]);
    expect(normalizeTargetSelectors(["  [data-tour='a'] ", "", "[data-tour='b']"])).toEqual([
      "[data-tour='a']",
      "[data-tour='b']",
    ]);

    const hiddenEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    };
    const visibleEl = {
      getBoundingClientRect: () => ({ left: 40, top: 80, width: 120, height: 36 }),
    };
    const fakeRoot = {
      querySelector: (sel: string) => {
        if (sel === "[data-tour='hidden']") return hiddenEl;
        if (sel === "[data-tour='visible']") return visibleEl;
        return null;
      },
    } as unknown as ParentNode;

    const match = findVisibleTourTarget(
      ["[data-tour='missing']", "[data-tour='hidden']", "[data-tour='visible']"],
      fakeRoot
    );
    expect(match).not.toBeNull();
    expect(match?.rect).toEqual({ left: 40, top: 80, width: 120, height: 36 });

    expect(
      findVisibleTourTarget(["[data-tour='missing']", "[data-tour='hidden']"], fakeRoot)
    ).toBeNull();
  });

  it("[MF-1] runs beforeEnter only once and preserves matched targetRect across parent re-renders with new step object references", async () => {
    const rafQueue: Array<() => void> = [];
    const targetEl = {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 40, top: 140, width: 280, height: 64 }),
      scrollIntoView: vi.fn(),
    };

    vi.stubGlobal("window", {
      innerWidth: 780,
      innerHeight: 660,
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelAnimationFrame: vi.fn(),
      setTimeout,
      clearTimeout,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("document", {
      querySelector: (sel: string) => (sel === '[data-tour="allowed-roots"]' ? targetEl : null),
    });

    const beforeEnter = vi.fn();
    let renderCount = 0;

    // Recreate fresh steps array & step object references on every parent render (simulating drawer state updates).
    const renderFreshParent = () => {
      renderCount += 1;
      const freshSteps: SpotlightTourStep[] = [
        {
          id: "step-drawer",
          target: '[data-tour="allowed-roots"]',
          placement: "bottom",
          title: `Allowed Roots (${renderCount})`,
          body: "Drawer body",
          beforeEnter: () => {
            beforeEnter();
          },
        },
      ];
      return renderWithHarness(() =>
        SpotlightTour({
          open: true,
          steps: freshSteps,
          labels: TEST_LABELS,
          initialStep: 0,
          onSkip: () => {},
          onFinish: () => {},
        })
      );
    };

    // 1. Initial mount executes beforeEnter once and queues rAF probe
    renderFreshParent();
    await flushMicrotasks();
    expect(beforeEnter).toHaveBeenCalledTimes(1);

    // 2. Parent re-renders mid-probe (e.g. setSettingsOpen(true) triggered by beforeEnter)
    renderFreshParent();
    await flushMicrotasks();
    expect(beforeEnter).toHaveBeenCalledTimes(1);

    // 3. Flush double-rAF probe -> resolves targetRect and renders tour-spotlight-ring
    while (rafQueue.length > 0) {
      const fn = rafQueue.shift();
      fn?.();
    }
    const afterProbeTree = renderFreshParent();
    const hasSpotlightRing = (node: React.ReactNode): boolean => {
      if (!node || typeof node !== "object") return false;
      if (Array.isArray(node)) return node.some(hasSpotlightRing);
      if (React.isValidElement<{ "data-testid"?: string; children?: React.ReactNode }>(node)) {
        if (node.props["data-testid"] === "tour-spotlight-ring") return true;
        return hasSpotlightRing(node.props.children);
      }
      return false;
    };
    expect(hasSpotlightRing(afterProbeTree)).toBe(true);

    // 4. Subsequent parent re-renders with new step objects MUST NOT re-run beforeEnter or clear targetRect back to null
    const afterAnotherRerender = renderFreshParent();
    await flushMicrotasks();
    expect(beforeEnter).toHaveBeenCalledTimes(1);
    expect(hasSpotlightRing(afterAnotherRerender)).toBe(true);
  });
});
