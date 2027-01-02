import React, { createContext, useContext, useEffect, useMemo, useRef } from "react";
import {
  registerNativeBackHandler,
  type NativeBackWindow,
} from "../../utils/mobileBridge.js";

export const HYDRA_MOBILE_DEPTH_KEY = "__hydraMobileDepth";

export const MOBILE_BACK_PRIORITY = {
  project: 10,
  view: 20,
  subview: 30,
  drawer: 40,
  settings_index: 50,
  settings_detail: 60,
  sheet: 70,
  confirm: 80,
} as const;

export type MobileBackPriority =
  | (typeof MOBILE_BACK_PRIORITY)[keyof typeof MOBILE_BACK_PRIORITY]
  | number;

export interface MobileBackLayerConfig {
  id: string;
  active: boolean;
  priority: MobileBackPriority;
  onBack: () => void;
}

export interface MobileBackStackWindow extends NativeBackWindow {
  history: Pick<History, "state" | "pushState" | "replaceState" | "go"> & {
    scrollRestoration?: ScrollRestoration;
  };
  addEventListener: (type: "popstate", listener: (ev: PopStateEvent) => void) => void;
  removeEventListener: (type: "popstate", listener: (ev: PopStateEvent) => void) => void;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

interface RegisteredLayer {
  id: string;
  priority: number;
  seq: number;
  onBackRef: React.MutableRefObject<() => void>;
}

export function readMobileHistoryDepth(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const raw = (state as Record<string, unknown>)[HYDRA_MOBILE_DEPTH_KEY];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return null;
  }
  return raw;
}

export function withMobileHistoryDepth(state: unknown, depth: number): Record<string, unknown> {
  const base =
    state && typeof state === "object" && !Array.isArray(state)
      ? { ...(state as Record<string, unknown>) }
      : {};
  base[HYDRA_MOBILE_DEPTH_KEY] = depth;
  return base;
}

function scheduleMicrotask(fn: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(fn);
  } else {
    void Promise.resolve().then(fn);
  }
}

export interface MobileBackStackEngine {
  enable: () => void;
  disable: () => void;
  register: (id: string, priority: number, onBackRef: React.MutableRefObject<() => void>) => void;
  unregister: (id: string) => void;
  handleNativeBack: () => boolean;
  flushNow: () => void;
  getDebugState: () => {
    enabled: boolean;
    initialized: boolean;
    syncedDepth: number;
    desiredDepth: number;
    pendingGoTarget: number | null;
    layerIds: string[];
  };
}

export function createMobileBackStackEngine(
  win: MobileBackStackWindow | null = typeof window !== "undefined" ? window : null,
  opts?: { pendingGoFallbackMs?: number }
): MobileBackStackEngine {
  const fallbackMs = opts?.pendingGoFallbackMs ?? 300;
  const layers = new Map<string, RegisteredLayer>();
  let nextSeq = 0;
  let enabled = false;
  let initialized = false;
  let syncedDepth = 0;
  let pendingGoTarget: number | null = null;
  let pendingGoTimer: ReturnType<typeof setTimeout> | null = null;
  let postBackReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileScheduled = false;
  let prevScrollRestoration: ScrollRestoration | null = null;
  let unregisterNativeBack: (() => void) | null = null;

  const clearPendingGoTimer = () => {
    if (pendingGoTimer !== null && win) {
      win.clearTimeout(pendingGoTimer);
    }
    pendingGoTimer = null;
  };

  const clearPostBackReconcileTimer = () => {
    if (postBackReconcileTimer !== null && win) {
      win.clearTimeout(postBackReconcileTimer);
    }
    postBackReconcileTimer = null;
  };

  const pickTopLayer = (): RegisteredLayer | null => {
    let best: RegisteredLayer | null = null;
    for (const layer of layers.values()) {
      if (
        !best ||
        layer.priority > best.priority ||
        (layer.priority === best.priority && layer.seq > best.seq)
      ) {
        best = layer;
      }
    }
    return best;
  };

  const reconcileNow = () => {
    if (!enabled || !initialized || !win) return;
    if (pendingGoTarget !== null) return;

    const desiredDepth = layers.size;
    if (desiredDepth > syncedDepth) {
      while (syncedDepth < desiredDepth) {
        const nextDepth = syncedDepth + 1;
        try {
          win.history.pushState(withMobileHistoryDepth(win.history.state, nextDepth), "");
          syncedDepth = nextDepth;
        } catch {
          break;
        }
      }
      return;
    }

    if (desiredDepth < syncedDepth) {
      const delta = desiredDepth - syncedDepth;
      pendingGoTarget = desiredDepth;
      clearPendingGoTimer();
      pendingGoTimer = win.setTimeout(() => {
        pendingGoTimer = null;
        if (!enabled || pendingGoTarget === null) return;
        pendingGoTarget = null;
        syncedDepth = readMobileHistoryDepth(win.history.state) ?? desiredDepth;
        reconcileNow();
      }, fallbackMs);
      try {
        win.history.go(delta);
      } catch {
        clearPendingGoTimer();
        pendingGoTarget = null;
        syncedDepth = desiredDepth;
      }
    }
  };

  const scheduleReconcile = () => {
    if (!enabled || reconcileScheduled) return;
    reconcileScheduled = true;
    scheduleMicrotask(() => {
      reconcileScheduled = false;
      reconcileNow();
    });
  };

  const onPopState = (event: PopStateEvent) => {
    if (!enabled || !initialized || !win) return;
    const eventDepth = readMobileHistoryDepth(event?.state ?? win.history.state);

    // 1. Programmatic history.go(-delta) settling: never invoke onBack(), just reconcile.
    if (pendingGoTarget !== null) {
      clearPendingGoTimer();
      pendingGoTarget = null;
      syncedDepth = eventDepth ?? 0;
      reconcileNow();
      return;
    }

    // 2. Browser Forward (or non-decreasing state): never pop a layer, gently re-sync depth.
    if (eventDepth !== null && eventDepth >= syncedDepth) {
      syncedDepth = eventDepth;
      scheduleReconcile();
      return;
    }

    // 3. Real user Back gesture / hardware Back / page.goBack():
    //    sync depth down and pop the single highest-priority (LIFO) active layer.
    clearPostBackReconcileTimer();
    const prevSynced = syncedDepth;
    syncedDepth = eventDepth !== null ? eventDepth : Math.max(0, prevSynced - 1);
    const top = pickTopLayer();
    if (top) {
      top.onBackRef.current();
      // Safety reconcile on the next turn: if onBack() intercepted closing (e.g. unsaved-changes
      // confirmation) without unmounting the layer, restore the consumed history entry so
      // repeated Back gestures never leak depth down to 0 and exit the app.
      // Normal unmounts call unregister() first, which clears this timer with zero bounce.
      postBackReconcileTimer = win.setTimeout(() => {
        postBackReconcileTimer = null;
        reconcileNow();
      }, 0);
    }
  };

  const handleNativeBack = (): boolean => {
    if (!enabled) return false;
    const top = pickTopLayer();
    if (!top) {
      return false;
    }
    clearPostBackReconcileTimer();
    top.onBackRef.current();
    return true;
  };

  const enable = () => {
    if (enabled) return;
    enabled = true;
    if (!win) return;
    if (prevScrollRestoration === null && "scrollRestoration" in win.history) {
      try {
        prevScrollRestoration = win.history.scrollRestoration ?? null;
        win.history.scrollRestoration = "manual";
      } catch {
        prevScrollRestoration = null;
      }
    }
    if (!initialized) {
      try {
        win.history.replaceState(withMobileHistoryDepth(win.history.state, 0), "");
      } catch {
        // Ignore History API errors in restricted browsing contexts.
      }
      syncedDepth = 0;
      initialized = true;
    }
    win.addEventListener("popstate", onPopState);
    unregisterNativeBack = registerNativeBackHandler(handleNativeBack, win);
    scheduleReconcile();
  };

  const disable = () => {
    if (!enabled) return;
    enabled = false;
    initialized = false;
    syncedDepth = 0;
    pendingGoTarget = null;
    reconcileScheduled = false;
    clearPendingGoTimer();
    clearPostBackReconcileTimer();
    if (unregisterNativeBack) {
      unregisterNativeBack();
      unregisterNativeBack = null;
    }
    if (win) {
      win.removeEventListener("popstate", onPopState);
      if (prevScrollRestoration !== null && "scrollRestoration" in win.history) {
        try {
          win.history.scrollRestoration = prevScrollRestoration;
        } catch {
          // Ignore History API errors in restricted browsing contexts.
        }
      }
    }
    prevScrollRestoration = null;
  };

  const register = (
    id: string,
    priority: number,
    onBackRef: React.MutableRefObject<() => void>
  ) => {
    clearPostBackReconcileTimer();
    const existing = layers.get(id);
    if (existing) {
      existing.priority = priority;
      existing.onBackRef = onBackRef;
    } else {
      layers.set(id, {
        id,
        priority,
        seq: ++nextSeq,
        onBackRef,
      });
    }
    if (enabled) {
      scheduleReconcile();
    }
  };

  const unregister = (id: string) => {
    clearPostBackReconcileTimer();
    if (layers.delete(id) && enabled) {
      scheduleReconcile();
    }
  };

  return {
    enable,
    disable,
    register,
    unregister,
    handleNativeBack,
    flushNow: reconcileNow,
    getDebugState: () => ({
      enabled,
      initialized,
      syncedDepth,
      desiredDepth: layers.size,
      pendingGoTarget,
      layerIds: Array.from(layers.keys()),
    }),
  };
}

const MobileBackStackContext = createContext<MobileBackStackEngine | null>(null);

export interface MobileBackStackProviderProps {
  enabled: boolean;
  engine?: MobileBackStackEngine;
  children: React.ReactNode;
}

export function MobileBackStackProvider({
  enabled,
  engine: externalEngine,
  children,
}: MobileBackStackProviderProps) {
  const internalEngine = useMemo(
    () => externalEngine ?? createMobileBackStackEngine(),
    [externalEngine]
  );

  useEffect(() => {
    if (enabled) {
      internalEngine.enable();
      return () => {
        internalEngine.disable();
      };
    }
    internalEngine.disable();
    return undefined;
  }, [enabled, internalEngine]);

  return (
    <MobileBackStackContext.Provider value={internalEngine}>
      {children}
    </MobileBackStackContext.Provider>
  );
}

function useSafeMobileBackStack(): MobileBackStackEngine | null {
  try {
    return useContext(MobileBackStackContext);
  } catch {
    return null;
  }
}

/**
 * Registers a mobile hierarchical back-stack layer while `active` is true.
 * Safe no-op during SSR, on desktop (`enabled={false}`), or when rendered without a provider.
 * Uses a ref for `onBack` so callback identity changes never churn history entries.
 */
export function useMobileBackLayer({
  id,
  active,
  priority,
  onBack,
}: MobileBackLayerConfig): void {
  const engine = useSafeMobileBackStack();
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!engine || !active) return;
    engine.register(id, priority, onBackRef);
    return () => {
      engine.unregister(id);
    };
  }, [engine, id, active, priority]);
}
