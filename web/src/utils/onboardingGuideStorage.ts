/**
 * Non-sensitive UI preference tracking whether the user has seen the
 * Dashboard first-time onboarding guide.
 *
 * Security invariants:
 * - Stored strictly in browser localStorage (never persisted on Pure Relay Hub disk).
 * - Never touches IndexedDB or Web Crypto signing keys (Invariant #6).
 * - Whitelist-validated and wrapped in try/catch for private browsing modes.
 */
export const DASHBOARD_GUIDE_STORAGE_KEY = "hydra.dashboard.guide.seenVersion";
export const DASHBOARD_GUIDE_CURRENT_VERSION = "v1" as const;

export type DashboardGuideVersion = typeof DASHBOARD_GUIDE_CURRENT_VERSION;

export function sanitizeDashboardGuideVersion(raw: unknown): DashboardGuideVersion | null {
  if (typeof raw !== "string") return null;
  if (raw.trim() === DASHBOARD_GUIDE_CURRENT_VERSION) {
    return DASHBOARD_GUIDE_CURRENT_VERSION;
  }
  return null;
}

function getDefaultStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadDashboardGuideSeenVersion(
  storage?: Pick<Storage, "getItem"> | null
): DashboardGuideVersion | null {
  const store = storage === undefined ? getDefaultStorage() : storage;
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
  const store = storage === undefined ? getDefaultStorage() : storage;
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

export interface DashboardGuideAutoOpenState {
  checkedAuth: boolean;
  authenticated: boolean;
  showUnlock: boolean;
  settingsOpen: boolean;
  newSessionOpen: boolean;
  enrollOpen: boolean;
  dismissedInSession: boolean;
  seenVersion: DashboardGuideVersion | null;
}

/**
 * Pure fail-closed gating predicate for auto-opening the first-time Dashboard
 * onboarding guide. Never overlays LoginView, VaultUnlockModal, or any active modal.
 */
export function shouldAutoOpenDashboardGuide(state: DashboardGuideAutoOpenState): boolean {
  if (!state.checkedAuth || !state.authenticated) return false;
  if (state.showUnlock || state.settingsOpen || state.newSessionOpen || state.enrollOpen) {
    return false;
  }
  if (state.dismissedInSession) return false;
  return state.seenVersion !== DASHBOARD_GUIDE_CURRENT_VERSION;
}
