import { isNativeMobileApp } from "./mobileBridge.js";

/**
 * Non-sensitive UI preference tracking whether the user has seen the
 * Dashboard interactive spotlight tour, plus transient Companion -> Hub
 * `/#tour=1` handoff helpers.
 *
 * Security invariants:
 * - Seen version stored strictly in browser localStorage (never persisted on Pure Relay Hub disk).
 * - Companion -> Hub tour handoff stored strictly in transient sessionStorage (current tab only).
 * - Never touches IndexedDB or Web Crypto signing keys (Invariant #6).
 * - Whitelist-validated and wrapped in try/catch for private browsing modes.
 */
export const DASHBOARD_GUIDE_STORAGE_KEY = "hydra.dashboard.guide.seenVersion";
export const DASHBOARD_GUIDE_CURRENT_VERSION = "v2" as const;
export const DASHBOARD_TOUR_PENDING_SESSION_KEY = "hydra.dashboard.tour.pendingHandoff";

export type DashboardGuideVersion = "v1" | "v2";

const VALID_GUIDE_VERSIONS = new Set<string>(["v1", "v2"]);

export function sanitizeDashboardGuideVersion(raw: unknown): DashboardGuideVersion | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (VALID_GUIDE_VERSIONS.has(trimmed)) {
    return trimmed as DashboardGuideVersion;
  }
  return null;
}

function getDefaultLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getDefaultSessionStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadDashboardGuideSeenVersion(
  storage?: Pick<Storage, "getItem"> | null
): DashboardGuideVersion | null {
  const store = storage === undefined ? getDefaultLocalStorage() : storage;
  if (!store) return null;
  try {
    return sanitizeDashboardGuideVersion(store.getItem(DASHBOARD_GUIDE_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveDashboardGuideSeenVersion(
  version: DashboardGuideVersion = DASHBOARD_GUIDE_CURRENT_VERSION,
  storage?: Pick<Storage, "setItem"> | null
): void {
  const safeVersion = sanitizeDashboardGuideVersion(version);
  if (!safeVersion) return;
  const store = storage === undefined ? getDefaultLocalStorage() : storage;
  if (!store) return;
  try {
    store.setItem(DASHBOARD_GUIDE_STORAGE_KEY, safeVersion);
  } catch {
    // Ignore storage quota or security errors in restricted browsing modes.
  }
}

export function hasSeenDashboardGuide(
  storage?: Pick<Storage, "getItem"> | null
): boolean {
  return loadDashboardGuideSeenVersion(storage) === DASHBOARD_GUIDE_CURRENT_VERSION;
}

/**
 * Checks whether a URL hash contains the explicit Companion -> Hub handoff token `tour=1`
 * (e.g. `#tour=1` or `#foo&tour=1`).
 */
export function hasTourHashParam(hash: string): boolean {
  if (typeof hash !== "string") return false;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return false;
  return body.split("&").some((part) => part.trim() === "tour=1");
}

/**
 * Strips `tour=1` from a URL hash while preserving any other hash segments.
 */
export function stripTourHashParam(hash: string): string {
  if (typeof hash !== "string") return "";
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body) return "";
  const remaining = body
    .split("&")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== "tour=1");
  return remaining.length > 0 ? `#${remaining.join("&")}` : "";
}

export function hasPendingTourHandoff(
  sessionStore?: Pick<Storage, "getItem"> | null
): boolean {
  const store = sessionStore === undefined ? getDefaultSessionStorage() : sessionStore;
  if (!store) return false;
  try {
    return store.getItem(DASHBOARD_TOUR_PENDING_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

export function clearPendingTourHandoff(
  sessionStore?: Pick<Storage, "removeItem"> | null
): void {
  const store = sessionStore === undefined ? getDefaultSessionStorage() : sessionStore;
  if (!store) return;
  try {
    store.removeItem(DASHBOARD_TOUR_PENDING_SESSION_KEY);
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

/**
 * Captures `/#tour=1` on initial load, immediately scrubs the hash via `history.replaceState`,
 * and stores a transient sessionStorage marker so the tour auto-starts strictly after login
 * and once no blocking modal is open.
 */
export function capturePendingTourHandoffFromLocation(
  loc?: Pick<Location, "pathname" | "search" | "hash"> | null,
  hist?: Pick<History, "replaceState"> | null,
  sessionStore?: Pick<Storage, "getItem" | "setItem"> | null
): boolean {
  const locationObj = loc === undefined ? (typeof window !== "undefined" ? window.location : null) : loc;
  const historyObj = hist === undefined ? (typeof window !== "undefined" ? window.history : null) : hist;
  const store = sessionStore === undefined ? getDefaultSessionStorage() : sessionStore;

  if (locationObj && hasTourHashParam(locationObj.hash)) {
    const cleanHash = stripTourHashParam(locationObj.hash);
    const nextUrl = `${locationObj.pathname}${locationObj.search}${cleanHash}`;
    try {
      historyObj?.replaceState(null, "", nextUrl);
    } catch {
      // Ignore History API errors in restricted contexts.
    }
    try {
      store?.setItem(DASHBOARD_TOUR_PENDING_SESSION_KEY, "1");
    } catch {
      // Ignore storage errors in restricted browsing modes.
    }
    return true;
  }

  return hasPendingTourHandoff(store);
}

/**
 * Listens for same-page `hashchange` navigations to `/#tour=1` (e.g. Companion opening
 * an already-loaded Hub tab or Playwright `page.goto("${hubUrl}/#tour=1")`), scrubs the
 * hash immediately via `replaceState`, persists the transient session marker, and notifies
 * the caller so the interactive tour launches once auth & modal gates allow.
 */
export function attachTourHashChangeListener(
  onTourRequested: () => void,
  win?: Pick<Window, "addEventListener" | "removeEventListener" | "location" | "history"> | null,
  sessionStore?: Pick<Storage, "getItem" | "setItem"> | null
): () => void {
  const targetWin = win === undefined ? (typeof window !== "undefined" ? window : null) : win;
  if (!targetWin) return () => {};

  const handleHashChange = () => {
    if (!hasTourHashParam(targetWin.location.hash)) return;
    const captured = capturePendingTourHandoffFromLocation(
      targetWin.location,
      targetWin.history,
      sessionStore
    );
    if (captured) {
      onTourRequested();
    }
  };

  targetWin.addEventListener("hashchange", handleHashChange);
  return () => {
    targetWin.removeEventListener("hashchange", handleHashChange);
  };
}

export interface DashboardGuideAutoOpenState {
  checkedAuth: boolean;
  authenticated: boolean;
  showUnlock: boolean;
  settingsOpen: boolean;
  newSessionOpen: boolean;
  enrollOpen: boolean;
  dismissedInSession: boolean;
  seenVersion: DashboardGuideVersion | null;
  pendingTourHandoff?: boolean;
  isNativeMobile?: boolean;
  machineCount?: number;
}

/**
 * Pure fail-closed gating predicate for auto-opening the Dashboard interactive tour.
 * Never overlays LoginView, VaultUnlockModal, or any active modal.
 * Defers auto-open on native mobile cold starts while 0 machines are paired so the
 * zero-machine QR onboarding card stays unobstructed until the first host connects.
 * Strictly checks `seenVersion !== "v2"` (unless an explicit `/#tour=1` handoff is pending).
 */
export function shouldAutoOpenDashboardGuide(state: DashboardGuideAutoOpenState): boolean {
  if (!state.checkedAuth || !state.authenticated) return false;
  if (state.showUnlock || state.settingsOpen || state.newSessionOpen || state.enrollOpen) {
    return false;
  }
  const nativeMobile = state.isNativeMobile ?? isNativeMobileApp();
  if (nativeMobile && state.machineCount === 0) {
    return false;
  }
  if (state.pendingTourHandoff) return true;
  if (state.dismissedInSession) return false;
  return state.seenVersion !== DASHBOARD_GUIDE_CURRENT_VERSION;
}
