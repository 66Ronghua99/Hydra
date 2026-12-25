import { describe, expect, it } from "vitest";
import {
  DASHBOARD_GUIDE_CURRENT_VERSION,
  DASHBOARD_GUIDE_STORAGE_KEY,
  hasSeenDashboardGuide,
  loadDashboardGuideSeenVersion,
  sanitizeDashboardGuideVersion,
  saveDashboardGuideSeenVersion,
  shouldAutoOpenDashboardGuide,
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
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("onboardingGuideStorage", () => {
  it("strictly whitelists only v1 version values", () => {
    expect(sanitizeDashboardGuideVersion("v1")).toBe("v1");
    expect(sanitizeDashboardGuideVersion("  v1  ")).toBe("v1");
    expect(sanitizeDashboardGuideVersion("v2")).toBeNull();
    expect(sanitizeDashboardGuideVersion("true")).toBeNull();
    expect(sanitizeDashboardGuideVersion("")).toBeNull();
    expect(sanitizeDashboardGuideVersion(null)).toBeNull();
    expect(sanitizeDashboardGuideVersion(undefined)).toBeNull();
    expect(sanitizeDashboardGuideVersion(1)).toBeNull();
  });

  it("loads and persists seen version safely in storage", () => {
    const store = createMemoryStorage();
    expect(loadDashboardGuideSeenVersion(store)).toBeNull();
    expect(hasSeenDashboardGuide(store)).toBe(false);

    saveDashboardGuideSeenVersion(DASHBOARD_GUIDE_CURRENT_VERSION, store);
    expect(store.dump()).toEqual({
      [DASHBOARD_GUIDE_STORAGE_KEY]: "v1",
    });
    expect(loadDashboardGuideSeenVersion(store)).toBe("v1");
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
    };
    expect(loadDashboardGuideSeenVersion(throwingStore)).toBeNull();
    expect(() => saveDashboardGuideSeenVersion("v1", throwingStore)).not.toThrow();
    expect(loadDashboardGuideSeenVersion(null)).toBeNull();
    expect(() => saveDashboardGuideSeenVersion("v1", null)).not.toThrow();
  });

  it("enforces fail-closed auto-open gating against auth, Vault unlock, and active modals", () => {
    const base = {
      checkedAuth: true,
      authenticated: true,
      showUnlock: false,
      settingsOpen: false,
      newSessionOpen: false,
      enrollOpen: false,
      dismissedInSession: false,
      seenVersion: null as "v1" | null,
    };

    expect(shouldAutoOpenDashboardGuide(base)).toBe(true);
    expect(shouldAutoOpenDashboardGuide({ ...base, checkedAuth: false })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, authenticated: false })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, showUnlock: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, settingsOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, newSessionOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, enrollOpen: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, dismissedInSession: true })).toBe(false);
    expect(shouldAutoOpenDashboardGuide({ ...base, seenVersion: "v1" })).toBe(false);
  });
});
