import { describe, expect, it, vi } from "vitest";
import {
  attachTourHashChangeListener,
  capturePendingTourHandoffFromLocation,
  clearPendingTourHandoff,
  DASHBOARD_GUIDE_CURRENT_VERSION,
  DASHBOARD_GUIDE_STORAGE_KEY,
  DASHBOARD_TOUR_PENDING_SESSION_KEY,
  hasPendingTourHandoff,
  hasSeenDashboardGuide,
  hasTourHashParam,
  loadDashboardGuideSeenVersion,
  sanitizeDashboardGuideVersion,
  saveDashboardGuideSeenVersion,
  shouldAutoOpenDashboardGuide,
  stripTourHashParam,
} from "./onboardingGuideStorage.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("onboardingGuideStorage (v2 + Companion -> Hub handoff)", () => {
  it("whitelists v1 and v2 version values and rejects malformed values", () => {
    expect(DASHBOARD_GUIDE_CURRENT_VERSION).toBe("v2");
    expect(sanitizeDashboardGuideVersion("v1")).toBe("v1");
    expect(sanitizeDashboardGuideVersion("  v2  ")).toBe("v2");
    expect(sanitizeDashboardGuideVersion("v3")).toBeNull();
    expect(sanitizeDashboardGuideVersion("true")).toBeNull();
    expect(sanitizeDashboardGuideVersion("")).toBeNull();
    expect(sanitizeDashboardGuideVersion(null)).toBeNull();
    expect(sanitizeDashboardGuideVersion(undefined)).toBeNull();
    expect(sanitizeDashboardGuideVersion(2)).toBeNull();
  });

  it("loads and persists v2 seen version safely in localStorage", () => {
    const store = createMemoryStorage();
    expect(loadDashboardGuideSeenVersion(store)).toBeNull();
    expect(hasSeenDashboardGuide(store)).toBe(false);

    // v1 users have NOT seen v2 interactive tour yet
    store.setItem(DASHBOARD_GUIDE_STORAGE_KEY, "v1");
    expect(loadDashboardGuideSeenVersion(store)).toBe("v1");
    expect(hasSeenDashboardGuide(store)).toBe(false);

    saveDashboardGuideSeenVersion(DASHBOARD_GUIDE_CURRENT_VERSION, store);
    expect(store.dump()).toEqual({
      [DASHBOARD_GUIDE_STORAGE_KEY]: "v2",
    });
    expect(loadDashboardGuideSeenVersion(store)).toBe("v2");
    expect(hasSeenDashboardGuide(store)).toBe(true);
  });

  it("ignores malformed stored values and degrades cleanly when storage throws", () => {
    const corruptStore = createMemoryStorage({
      [DASHBOARD_GUIDE_STORAGE_KEY]: "invalid-version",
    });
    expect(loadDashboardGuideSeenVersion(corruptStore)).toBeNull();
    expect(hasSeenDashboardGuide(corruptStore)).toBe(false);

    const throwingStore = {
      getItem() {
        throw new Error("SecurityError: blocked");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
      removeItem() {
        throw new Error("SecurityError: blocked");
      },
    };
    expect(loadDashboardGuideSeenVersion(throwingStore)).toBeNull();
    expect(() => saveDashboardGuideSeenVersion("v2", throwingStore)).not.toThrow();
    expect(hasPendingTourHandoff(throwingStore)).toBe(false);
    expect(() => clearPendingTourHandoff(throwingStore)).not.toThrow();
  });

  it("enforces fail-closed auto-open gating against auth, Vault unlock, active modals, and v1->v2 upgrade", () => {
    const base = {
      checkedAuth: true,
      authenticated: true,
      showUnlock: false,
      settingsOpen: false,
      newSessionOpen: false,
      enrollOpen: false,
      dismissedInSession: false,
      seenVersion: null as "v1" | "v2" | null,
      pendingTourHandoff: false,
    };

    expect(shouldAutoOpenDashboardGuide(base)).toBe(true);
    // Strict v2 upgrade policy (#1419): users who only saw legacy v1 experience v2 once
    expect(shouldAutoOpenDashboardGuide({ ...base, seenVersion: "v1" })).toBe(true);
    expect(shouldAutoOpenDashboardGuide({ ...base, seenVersion: "v2" })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, checkedAuth: false })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, authenticated: false })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, showUnlock: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, settingsOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, newSessionOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, enrollOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, dismissedInSession: true })).toBe(false);

    // Explicit /#tour=1 handoff overrides seenVersion=v2 once auth is ready & no modal is open,
    // but STILL never overlays LoginView or VaultUnlockModal!
    expect(
      shouldAutoOpenDashboardGuide({ ...base, seenVersion: "v2", pendingTourHandoff: true })
    ).toBe(true);
    expect(
      shouldAutoOpenDashboardGuide({
        ...base,
        authenticated: false,
        pendingTourHandoff: true,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenDashboardGuide({
        ...base,
        showUnlock: true,
        pendingTourHandoff: true,
      })
    ).toBe(false);

    // Native mobile cold start with 0 machines defers the 8-step tour until the first host is paired,
    // leaving mobile-zero-machine-onboarding clean and unobstructed.
    expect(
      shouldAutoOpenDashboardGuide({
        ...base,
        isNativeMobile: true,
        machineCount: 0,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenDashboardGuide({
        ...base,
        isNativeMobile: true,
        machineCount: 1,
      })
    ).toBe(true);
    // Desktop / non-native mobile browser with 0 machines is NOT deferred.
    expect(
      shouldAutoOpenDashboardGuide({
        ...base,
        isNativeMobile: false,
        machineCount: 0,
      })
    ).toBe(true);

    // Implicit window.__HYDRA_MOBILE_BRIDGE__.isNativeMobile detection when isNativeMobile is omitted.
    const origWin = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        __HYDRA_MOBILE_BRIDGE__: { isNativeMobile: true },
      };
      expect(shouldAutoOpenDashboardGuide({ ...base, machineCount: 0 })).toBe(false);
      expect(shouldAutoOpenDashboardGuide({ ...base, machineCount: 1 })).toBe(true);
    } finally {
      if (origWin === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWin;
      }
    }
  });

  it("parses, scrubs, and persists /#tour=1 Companion -> Hub handoff strictly in transient sessionStorage", () => {
    expect(hasTourHashParam("#tour=1")).toBe(true);
    expect(hasTourHashParam("#s=inbox&tour=1")).toBe(true);
    expect(hasTourHashParam("#tour=0")).toBe(false);
    expect(hasTourHashParam("#other")).toBe(false);
    expect(stripTourHashParam("#tour=1")).toBe("");
    expect(stripTourHashParam("#s=inbox&tour=1&tab=2")).toBe("#s=inbox&tab=2");

    const sessionStore = createMemoryStorage();
    const replaceState = vi.fn();

    const captured = capturePendingTourHandoffFromLocation(
      { pathname: "/", search: "?x=1", hash: "#tour=1" },
      { replaceState },
      sessionStore
    );
    expect(captured).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/?x=1");
    expect(sessionStore.dump()).toEqual({ [DASHBOARD_TOUR_PENDING_SESSION_KEY]: "1" });
    expect(hasPendingTourHandoff(sessionStore)).toBe(true);

    clearPendingTourHandoff(sessionStore);
    expect(hasPendingTourHandoff(sessionStore)).toBe(false);
  });

  it("handles same-page hashchange to /#tour=1, scrubs hash, persists marker, and cleans up listener", () => {
    const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const location = { pathname: "/", search: "", hash: "" };
    const replaceState = vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
      const next = String(url ?? "");
      const hashIdx = next.indexOf("#");
      location.hash = hashIdx >= 0 ? next.slice(hashIdx) : "";
    });
    const fakeWin = {
      location,
      history: { replaceState },
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        listeners.get(type)?.delete(listener);
      },
    } as unknown as Pick<
      Window,
      "addEventListener" | "removeEventListener" | "location" | "history"
    >;

    const emitHashChange = (nextHash: string) => {
      location.hash = nextHash;
      for (const fn of listeners.get("hashchange") ?? []) {
        if (typeof fn === "function") fn(new Event("hashchange"));
      }
    };

    const sessionStore = createMemoryStorage();
    const onTourRequested = vi.fn();
    const detach = attachTourHashChangeListener(onTourRequested, fakeWin, sessionStore);

    // Unrelated hash must not trigger tour handoff
    emitHashChange("#tasks");
    expect(onTourRequested).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();
    expect(hasPendingTourHandoff(sessionStore)).toBe(false);

    // Same-page navigation to /#tour=1 scrubs hash, writes session marker, and notifies caller
    emitHashChange("#tour=1");
    expect(onTourRequested).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(location.hash).toBe("");
    expect(hasPendingTourHandoff(sessionStore)).toBe(true);

    // Detaching removes the listener cleanly
    detach();
    emitHashChange("#tour=1");
    expect(onTourRequested).toHaveBeenCalledTimes(1);
    expect(listeners.get("hashchange")?.size ?? 0).toBe(0);
  });
});
