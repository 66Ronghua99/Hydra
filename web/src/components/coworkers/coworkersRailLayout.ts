import type { WorkroomMember, WorkroomSummary } from "@hydra/protocol";

export const COWORKERS_WIDE_MIN_WIDTH = 1060;
export const COWORKERS_MEDIUM_MIN_WIDTH = 760;

export const LEFT_RAIL_COLLAPSED_STORAGE_KEY = "hydra.coworkers.leftRailCollapsed";
export const RIGHT_RAIL_COLLAPSED_STORAGE_KEY = "hydra.coworkers.rightRailCollapsed";

export type CoworkersContainerTier = "wide" | "medium" | "narrow";
export type CoworkersLeftRailMode = "expanded" | "collapsed" | "hidden";
export type CoworkersRightRailMode = "expanded" | "hidden";
export type RightRailStatusTone = "error" | "running" | "waiting_input" | null;

export interface CoworkersRailPrefs {
  leftCollapsed: boolean;
  rightCollapsed: boolean;
}

export const DEFAULT_COWORKERS_RAIL_PREFS: CoworkersRailPrefs = {
  leftCollapsed: false,
  rightCollapsed: false,
};

export interface CoworkersRailLayout {
  tier: CoworkersContainerTier;
  leftRailMode: CoworkersLeftRailMode;
  leftExpandUsesDrawer: boolean;
  showLeftDrawerTrigger: boolean;
  rightRailMode: CoworkersRightRailMode;
  rightToggleUsesDrawer: boolean;
  isNarrowContainer: boolean;
}

/**
 * Pure 3-tier container layout resolver driven by CoworkersView's own measured width:
 * - >= 1060px ("wide"): inline left (expanded or 48px collapsed) & inline right (expanded or 0px hidden) per user prefs
 * - 760..1059px ("medium"): left auto-yields to 48px slim strip (drawer on expand), right auto-yields to 0px (drawer on toggle)
 * - < 760px ("narrow"): both rails hide to 0px (overlay drawers on trigger)
 * - null / unmeasured (SSR / no ResizeObserver): falls back to wide default layout
 *
 * Yielding in medium/narrow never mutates persisted desktop preferences.
 */
export function resolveCoworkersContainerTier(
  containerWidth: number | null
): CoworkersContainerTier {
  if (
    containerWidth === null ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    containerWidth >= COWORKERS_WIDE_MIN_WIDTH
  ) {
    return "wide";
  }
  if (containerWidth >= COWORKERS_MEDIUM_MIN_WIDTH) {
    return "medium";
  }
  return "narrow";
}

export function resolveCoworkersRailLayout(
  containerWidth: number | null,
  prefs: CoworkersRailPrefs = DEFAULT_COWORKERS_RAIL_PREFS
): CoworkersRailLayout {
  const tier = resolveCoworkersContainerTier(containerWidth);
  if (tier === "wide") {
    return {
      tier: "wide",
      leftRailMode: prefs.leftCollapsed ? "collapsed" : "expanded",
      leftExpandUsesDrawer: false,
      showLeftDrawerTrigger: false,
      rightRailMode: prefs.rightCollapsed ? "hidden" : "expanded",
      rightToggleUsesDrawer: false,
      isNarrowContainer: false,
    };
  }

  if (tier === "medium") {
    return {
      tier: "medium",
      leftRailMode: "collapsed",
      leftExpandUsesDrawer: true,
      showLeftDrawerTrigger: false,
      rightRailMode: "hidden",
      rightToggleUsesDrawer: true,
      isNarrowContainer: false,
    };
  }

  return {
    tier: "narrow",
    leftRailMode: "hidden",
    leftExpandUsesDrawer: true,
    showLeftDrawerTrigger: true,
    rightRailMode: "hidden",
    rightToggleUsesDrawer: true,
    isNarrowContainer: true,
  };
}

function defaultBrowserStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // localStorage disabled / restricted
  }
  return null;
}

export function loadCoworkersRailPrefs(
  storage: Pick<Storage, "getItem"> | null = defaultBrowserStorage()
): CoworkersRailPrefs {
  if (!storage) {
    return { ...DEFAULT_COWORKERS_RAIL_PREFS };
  }
  try {
    return {
      leftCollapsed: storage.getItem(LEFT_RAIL_COLLAPSED_STORAGE_KEY) === "1",
      rightCollapsed: storage.getItem(RIGHT_RAIL_COLLAPSED_STORAGE_KEY) === "1",
    };
  } catch {
    return { ...DEFAULT_COWORKERS_RAIL_PREFS };
  }
}

export function saveCoworkersRailPref(
  key:
    | typeof LEFT_RAIL_COLLAPSED_STORAGE_KEY
    | typeof RIGHT_RAIL_COLLAPSED_STORAGE_KEY,
  collapsed: boolean,
  storage: Pick<Storage, "setItem"> | null = defaultBrowserStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(key, collapsed ? "1" : "0");
  } catch {
    // ignore storage quota / privacy mode failures
  }
}

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;

/**
 * Compact 1–2 char monogram for collapsed workroom mini items:
 * - CJK title: first CJK character
 * - Latin / multi-word title: first letter of first two words (uppercased), or first 2 chars of single word
 */
export function getWorkroomMiniLabel(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return "?";

  const chars = Array.from(trimmed);
  const firstChar = chars[0] ?? "";
  if (CJK_CHAR_RE.test(firstChar)) {
    return firstChar;
  }

  const words = trimmed
    .split(/[\s\-_/·]+/)
    .map((w) => w.replace(/^[^A-Za-z0-9\u3400-\u9FFF]+/, ""))
    .filter(Boolean);

  if (words.length >= 2) {
    const a = Array.from(words[0]!)[0] ?? "";
    const b = Array.from(words[1]!)[0] ?? "";
    if (CJK_CHAR_RE.test(a)) return a;
    return `${a}${b}`.toUpperCase();
  }

  if (words.length === 1) {
    const wordChars = Array.from(words[0]!);
    if (CJK_CHAR_RE.test(wordChars[0] ?? "")) return wordChars[0]!;
    return wordChars.slice(0, 2).join("").toUpperCase();
  }

  return chars.slice(0, 2).join("").toUpperCase();
}

export function getWorkroomMiniStatusDotClass(
  room: Pick<WorkroomSummary, "status" | "needs_owner_attention">
): string {
  if (room.needs_owner_attention && room.status !== "archived") {
    return "bg-warning-solid animate-pulse";
  }
  if (room.status === "active") {
    return "bg-info-solid";
  }
  if (room.status === "completed") {
    return "bg-success-solid";
  }
  return "bg-fg-faint";
}

export interface RightRailToggleIndicator {
  memberCount: number;
  runningCount: number;
  statusTone: RightRailStatusTone;
}

/**
 * Computes compact micro-indicator state for the collapsed right-rail toggle button:
 * Priority: error (danger) > running (info pulsing) > waiting_input (warning) > none.
 */
export function getRightRailToggleIndicator(
  members: ReadonlyArray<Pick<WorkroomMember, "status">>
): RightRailToggleIndicator {
  let hasError = false;
  let hasWaiting = false;
  let runningCount = 0;

  for (const m of members) {
    if (m.status === "error") hasError = true;
    else if (m.status === "running") runningCount += 1;
    else if (m.status === "waiting_input") hasWaiting = true;
  }

  const statusTone: RightRailStatusTone = hasError
    ? "error"
    : runningCount > 0
      ? "running"
      : hasWaiting
        ? "waiting_input"
        : null;

  return {
    memberCount: members.length,
    runningCount,
    statusTone,
  };
}
