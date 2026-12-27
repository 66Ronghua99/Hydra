import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileLinkCandidatesModal } from "./FileLinkCandidatesModal.js";
import { MOBILE_BACK_PRIORITY } from "./mobile/MobileBackStackContext.js";

const hookHarness = vi.hoisted(() => ({
  tabVisible: true,
  isCompactMobile: false,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  backLayerCalls: [] as Array<{ id: string; active: boolean; priority: number; onBack: () => void }>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.refCursor++;
    if (idx >= hookHarness.refs.length) {
      hookHarness.refs.push({ current: init });
    }
    return hookHarness.refs[idx];
  }) as unknown as typeof actual.useRef;
  const useId = (() => ":test-id:") as typeof actual.useId;
  const useMemo = ((fn: () => unknown) => fn()) as unknown as typeof actual.useMemo;
  return {
    ...actual,
    default: {
      ...actual,
      useEffect,
      useRef,
      useId,
      useMemo,
    },
    useEffect,
    useRef,
    useId,
    useMemo,
  };
});

vi.mock("../workbench/tabVisibilityContext.js", () => ({
  useTabVisibility: () => hookHarness.tabVisible,
}));

vi.mock("./mobile/useIsMobile.js", () => ({
  useIsCompactMobile: () => hookHarness.isCompactMobile,
}));

vi.mock("./mobile/MobileBackStackContext.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mobile/MobileBackStackContext.js")>();
  return {
    ...actual,
    useMobileBackLayer: (cfg: {
      id: string;
      active: boolean;
      priority: number;
      onBack: () => void;
    }) => {
      hookHarness.backLayerCalls.push(cfg);
    },
  };
});

vi.mock("../i18n/index.js", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    locale: "en",
  }),
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderModal(props: React.ComponentProps<typeof FileLinkCandidatesModal>) {
  hookHarness.refCursor = 0;
  hookHarness.effects = [];
  hookHarness.backLayerCalls = [];
  const tree = FileLinkCandidatesModal(props);
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return tree;
}

afterEach(() => {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
  hookHarness.refs = [];
  hookHarness.refCursor = 0;
  hookHarness.backLayerCalls = [];
  hookHarness.tabVisible = true;
  hookHarness.isCompactMobile = false;
  vi.unstubAllGlobals();
});

const sampleState = {
  requestedPath: "script-v1.md",
  link: { path: "script-v1.md" },
  candidates: [
    {
      projectPath: "/repo/a",
      projectName: "Repo A",
      filePath: "episodes/ep01/script-v1.md",
      isPrimary: true,
    },
    {
      projectPath: "/repo/a",
      projectName: "Repo A",
      filePath: "episodes/ep02/script-v1.md",
      isPrimary: true,
    },
  ],
};

describe("FileLinkCandidatesModal Keep-Alive visibility & listener stability", () => {
  it("does NOT register Escape listener or tablet Back layer when TabVisibilityContext is false", () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal("window", { addEventListener, removeEventListener });

    hookHarness.tabVisible = false;
    hookHarness.isCompactMobile = false;
    const onClose = vi.fn();

    renderModal({ state: sampleState, onSelect: vi.fn(), onClose });

    expect(addEventListener).not.toHaveBeenCalled();
    expect(hookHarness.backLayerCalls).toHaveLength(1);
    expect(hookHarness.backLayerCalls[0]).toMatchObject({
      active: false,
      priority: MOBILE_BACK_PRIORITY.sheet,
    });
  });

  it("activates Escape & Back layer when visible, uses latest onCloseRef without re-attaching keydown, and cleans up on hide", () => {
    const keydownListeners = new Set<(e: KeyboardEvent) => void>();
    const addEventListener = vi.fn((type: string, fn: (e: KeyboardEvent) => void) => {
      if (type === "keydown") keydownListeners.add(fn);
    });
    const removeEventListener = vi.fn((type: string, fn: (e: KeyboardEvent) => void) => {
      if (type === "keydown") keydownListeners.delete(fn);
    });
    vi.stubGlobal("window", { addEventListener, removeEventListener });

    hookHarness.tabVisible = true;
    hookHarness.isCompactMobile = false;
    const onClose1 = vi.fn();
    const onClose2 = vi.fn();

    renderModal({ state: sampleState, onSelect: vi.fn(), onClose: onClose1 });
    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(hookHarness.backLayerCalls[0]?.active).toBe(true);

    // Re-render with a fresh inline onClose identity -> listener MUST NOT be torn down/re-added
    renderModal({ state: sampleState, onSelect: vi.fn(), onClose: onClose2 });
    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener).not.toHaveBeenCalled();

    // Pressing Escape invokes latest onClose2 via ref
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    for (const fn of keydownListeners) {
      fn({ key: "Escape", preventDefault, stopPropagation } as unknown as KeyboardEvent);
    }
    expect(onClose1).not.toHaveBeenCalled();
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    // Hiding the Keep-Alive tab immediately tears down Escape listener and deactivates Back layer
    hookHarness.tabVisible = false;
    renderModal({ state: sampleState, onSelect: vi.fn(), onClose: onClose2 });
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(keydownListeners.size).toBe(0);
    expect(hookHarness.backLayerCalls[0]?.active).toBe(false);
  });
});
