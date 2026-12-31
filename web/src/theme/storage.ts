import {
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  THEME_REGISTRY,
  getThemeById,
  resolveAppearanceFallback,
  resolveValidThemeId,
  type ThemeAppearance,
  type ThemeDefinition,
  type ThemeId,
} from "./registry.js";

export const THEME_STORAGE_KEY = "hydra.theme.v1";
export const APPEARANCE_STORAGE_KEY = "hydra.appearance.v1";

export type ThemeMode = "system" | "fixed";

export interface ThemePreference {
  mode: ThemeMode;
  themeId: ThemeId;
  lightThemeId: ThemeId;
  darkThemeId: ThemeId;
}

export const DEFAULT_THEME_PREFERENCE: ThemePreference = {
  mode: "system",
  themeId: DEFAULT_DARK_THEME_ID,
  lightThemeId: DEFAULT_LIGHT_THEME_ID,
  darkThemeId: DEFAULT_DARK_THEME_ID,
};

export const UI_FONT_SIZES = [13, 14, 15, 16] as const;
export type UiFontSize = (typeof UI_FONT_SIZES)[number];

export const CODE_FONT_SIZES = [12, 13, 14, 15] as const;
export type CodeFontSize = (typeof CODE_FONT_SIZES)[number];

export const UI_DENSITIES = ["compact", "comfortable"] as const;
export type UiDensity = (typeof UI_DENSITIES)[number];

export const REDUCED_MOTION_MODES = ["system", "reduce"] as const;
export type ReducedMotionMode = (typeof REDUCED_MOTION_MODES)[number];

export interface AppearanceDisplayPreference {
  uiFontSize: UiFontSize;
  codeFontSize: CodeFontSize;
  density: UiDensity;
  reducedMotion: ReducedMotionMode;
}

export const DEFAULT_APPEARANCE_DISPLAY_PREFERENCE: AppearanceDisplayPreference = {
  uiFontSize: 14,
  codeFontSize: 13,
  density: "comfortable",
  reducedMotion: "system",
};

export interface MobileThemeSyncPayload {
  theme: string;
  isDark: boolean;
  backgroundColor: string;
}

export interface HydraMobileBridge {
  syncTheme?: (payload: MobileThemeSyncPayload) => void;
}

declare global {
  interface Window {
    __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Blocked storage (private mode / restricted WebView) degrades cleanly.
  }
  return null;
}

function resolvePairThemeId(
  candidate: unknown,
  appearance: ThemeAppearance,
  registry: readonly ThemeDefinition[]
): ThemeId {
  if (typeof candidate === "string") {
    const match = getThemeById(candidate, registry);
    if (match && match.appearance === appearance) {
      return match.id;
    }
  }
  return resolveAppearanceFallback(appearance, registry).id;
}

export function sanitizeThemePreference(
  raw: unknown,
  registry: readonly ThemeDefinition[] = THEME_REGISTRY
): ThemePreference {
  const defaultLight = resolveAppearanceFallback("light", registry).id;
  const defaultDark = resolveAppearanceFallback("dark", registry).id;

  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        mode: "system",
        themeId: defaultDark,
        lightThemeId: defaultLight,
        darkThemeId: defaultDark,
      };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      mode: "system",
      themeId: defaultDark,
      lightThemeId: defaultLight,
      darkThemeId: defaultDark,
    };
  }

  const record = parsed as Record<string, unknown>;
  const mode: ThemeMode = record.mode === "fixed" ? "fixed" : "system";
  const lightThemeId = resolvePairThemeId(record.lightThemeId, "light", registry);
  const darkThemeId = resolvePairThemeId(record.darkThemeId, "dark", registry);
  const themeId = resolveValidThemeId(
    typeof record.themeId === "string" ? record.themeId : undefined,
    darkThemeId,
    registry
  );

  return { mode, themeId, lightThemeId, darkThemeId };
}

export function resolveEffectiveTheme(
  preference: ThemePreference,
  systemAppearance: ThemeAppearance,
  registry: readonly ThemeDefinition[] = THEME_REGISTRY
): ThemeDefinition {
  if (preference.mode === "fixed") {
    const fixed = getThemeById(preference.themeId, registry);
    if (fixed) return fixed;
  } else {
    const pairedId =
      systemAppearance === "light"
        ? preference.lightThemeId
        : preference.darkThemeId;
    const paired = getThemeById(pairedId, registry);
    if (paired && paired.appearance === systemAppearance) {
      return paired;
    }
  }
  return resolveAppearanceFallback(systemAppearance, registry);
}

export function loadThemePreference(
  storage: StorageLike | null | undefined = getBrowserStorage(),
  registry: readonly ThemeDefinition[] = THEME_REGISTRY
): ThemePreference {
  if (!storage) {
    return sanitizeThemePreference(null, registry);
  }
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return sanitizeThemePreference(raw, registry);
  } catch {
    return sanitizeThemePreference(null, registry);
  }
}

export function saveThemePreference(
  preference: ThemePreference,
  storage: StorageLike | null | undefined = getBrowserStorage(),
  registry: readonly ThemeDefinition[] = THEME_REGISTRY
): void {
  if (!storage) return;
  try {
    const clean = sanitizeThemePreference(preference, registry);
    storage.setItem(THEME_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota or storage security errors.
  }
}

function isUiFontSize(value: unknown): value is UiFontSize {
  return typeof value === "number" && (UI_FONT_SIZES as readonly number[]).includes(value);
}

function isCodeFontSize(value: unknown): value is CodeFontSize {
  return typeof value === "number" && (CODE_FONT_SIZES as readonly number[]).includes(value);
}

export function sanitizeAppearanceDisplayPreference(
  raw: unknown
): AppearanceDisplayPreference {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_APPEARANCE_DISPLAY_PREFERENCE };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_APPEARANCE_DISPLAY_PREFERENCE };
  }
  const record = parsed as Record<string, unknown>;
  return {
    uiFontSize: isUiFontSize(record.uiFontSize)
      ? record.uiFontSize
      : DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.uiFontSize,
    codeFontSize: isCodeFontSize(record.codeFontSize)
      ? record.codeFontSize
      : DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.codeFontSize,
    density: record.density === "compact" ? "compact" : "comfortable",
    reducedMotion: record.reducedMotion === "reduce" ? "reduce" : "system",
  };
}

export function loadAppearanceDisplayPreference(
  storage: StorageLike | null | undefined = getBrowserStorage()
): AppearanceDisplayPreference {
  if (!storage) {
    return { ...DEFAULT_APPEARANCE_DISPLAY_PREFERENCE };
  }
  try {
    return sanitizeAppearanceDisplayPreference(storage.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_APPEARANCE_DISPLAY_PREFERENCE };
  }
}

export function saveAppearanceDisplayPreference(
  preference: AppearanceDisplayPreference,
  storage: StorageLike | null | undefined = getBrowserStorage()
): void {
  if (!storage) return;
  try {
    const clean = sanitizeAppearanceDisplayPreference(preference);
    storage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore quota or storage security errors.
  }
}

export function notifyMobileThemeBridge(theme: ThemeDefinition): void {
  try {
    if (typeof window === "undefined") return;
    window.__HYDRA_MOBILE_BRIDGE__?.syncTheme?.({
      theme: theme.id,
      isDark: theme.appearance === "dark",
      backgroundColor: theme.preview.canvas,
    });
  } catch {
    // Native bridge errors must never break Web UI rendering.
  }
}

export function applyThemeToDocument(
  theme: ThemeDefinition,
  root: HTMLElement | null =
    typeof document !== "undefined" ? document.documentElement : null
): void {
  if (root) {
    root.dataset.theme = theme.id;
    root.dataset.appearance = theme.appearance;
    root.style.colorScheme = theme.appearance;
  }
  notifyMobileThemeBridge(theme);
}

export function applyAppearanceDisplayToDocument(
  preference: AppearanceDisplayPreference,
  root: HTMLElement | null =
    typeof document !== "undefined" ? document.documentElement : null
): void {
  if (!root) return;
  const clean = sanitizeAppearanceDisplayPreference(preference);
  const scale = Number((clean.uiFontSize / 14).toFixed(4));
  root.dataset.uiFontSize = String(clean.uiFontSize);
  root.dataset.codeFontSize = String(clean.codeFontSize);
  root.dataset.density = clean.density;
  root.dataset.reducedMotion = clean.reducedMotion;
  if (typeof root.style?.setProperty === "function") {
    root.style.setProperty("--hydra-ui-font-size", `${clean.uiFontSize}px`);
    root.style.setProperty("--hydra-ui-font-scale", String(scale));
    root.style.setProperty("--hydra-code-font-size", `${clean.codeFontSize}px`);
  }
}

export function detectSystemAppearance(): ThemeAppearance {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    try {
      return window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
    } catch {
      return "dark";
    }
  }
  return "dark";
}
