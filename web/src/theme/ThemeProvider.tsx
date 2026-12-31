import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  DEFAULT_DARK_THEME_ID,
  THEME_REGISTRY,
  getThemeById,
  resolveAppearanceFallback,
  type ThemeAppearance,
  type ThemeDefinition,
  type ThemeId,
} from "./registry.js";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_DISPLAY_PREFERENCE,
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  applyAppearanceDisplayToDocument,
  applyThemeToDocument,
  detectSystemAppearance,
  loadAppearanceDisplayPreference,
  loadThemePreference,
  resolveEffectiveTheme,
  sanitizeAppearanceDisplayPreference,
  sanitizeThemePreference,
  saveAppearanceDisplayPreference,
  saveThemePreference,
  type AppearanceDisplayPreference,
  type CodeFontSize,
  type ReducedMotionMode,
  type ThemeMode,
  type ThemePreference,
  type UiDensity,
  type UiFontSize,
} from "./storage.js";

export interface ThemeContextValue {
  /** User's stored theme preference (mode + fixed theme + system light/dark pair). */
  preference: ThemePreference;
  /** Currently active resolved theme definition. */
  resolvedTheme: ThemeDefinition;
  /** Effective light/dark polarity of the active theme. */
  appearance: ThemeAppearance;
  /** Current OS prefers-color-scheme polarity. */
  systemAppearance: ThemeAppearance;
  /** All registered theme presets available to UI selectors. */
  themes: readonly ThemeDefinition[];
  /** Stored typography, density, and reduced-motion display preferences. */
  displayPreference: AppearanceDisplayPreference;
  setMode: (mode: ThemeMode) => void;
  setTheme: (themeId: ThemeId) => void;
  setSystemPair: (appearance: ThemeAppearance, themeId: ThemeId) => void;
  setUiFontSize: (size: UiFontSize) => void;
  setCodeFontSize: (size: CodeFontSize) => void;
  setDensity: (density: UiDensity) => void;
  setReducedMotion: (mode: ReducedMotionMode) => void;
  resetDisplayPreferences: () => void;
}

const noop = () => {};

const SSR_DEFAULT_THEME: ThemeDefinition =
  getThemeById(DEFAULT_DARK_THEME_ID) ?? THEME_REGISTRY[0];

const DEFAULT_CONTEXT_VALUE: ThemeContextValue = {
  preference: DEFAULT_THEME_PREFERENCE,
  resolvedTheme: SSR_DEFAULT_THEME,
  appearance: SSR_DEFAULT_THEME.appearance,
  systemAppearance: "dark",
  themes: THEME_REGISTRY,
  displayPreference: DEFAULT_APPEARANCE_DISPLAY_PREFERENCE,
  setMode: noop,
  setTheme: noop,
  setSystemPair: noop,
  setUiFontSize: noop,
  setCodeFontSize: noop,
  setDensity: noop,
  setReducedMotion: noop,
  resetDisplayPreferences: noop,
};

const ThemeContext = createContext<ThemeContextValue>(DEFAULT_CONTEXT_VALUE);

export interface ThemeProviderProps {
  children?: React.ReactNode;
  registry?: readonly ThemeDefinition[];
}

export function ThemeProvider({
  children,
  registry = THEME_REGISTRY,
}: ThemeProviderProps) {
  const [preference, setPreference] = useState<ThemePreference>(() =>
    loadThemePreference(undefined, registry)
  );
  const [displayPreference, setDisplayPreference] =
    useState<AppearanceDisplayPreference>(() => loadAppearanceDisplayPreference());
  const [systemAppearance, setSystemAppearance] = useState<ThemeAppearance>(() =>
    detectSystemAppearance()
  );

  // Keep preference sanitized if the injected registry changes.
  useEffect(() => {
    setPreference((prev) => sanitizeThemePreference(prev, registry));
  }, [registry]);

  // Listen to OS light/dark changes.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const sync = () => setSystemAppearance(mq.matches ? "light" : "dark");
    sync();

    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    // Safari < 14 fallback.
    if (typeof mq.addListener === "function") {
      mq.addListener(sync);
      return () => mq.removeListener(sync);
    }
    return undefined;
  }, []);

  // Cross-tab synchronization when theme or display settings change in another tab.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY) {
        setPreference(sanitizeThemePreference(e.newValue, registry));
      } else if (e.key === APPEARANCE_STORAGE_KEY) {
        setDisplayPreference(sanitizeAppearanceDisplayPreference(e.newValue));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [registry]);

  const resolvedTheme = useMemo(
    () => resolveEffectiveTheme(preference, systemAppearance, registry),
    [preference, systemAppearance, registry]
  );

  // Apply active theme tokens to document root and notify native mobile bridge.
  useEffect(() => {
    applyThemeToDocument(resolvedTheme);
  }, [resolvedTheme]);

  // Apply typography, density, and reduced-motion preferences to document root.
  useEffect(() => {
    applyAppearanceDisplayToDocument(displayPreference);
  }, [displayPreference]);

  const updatePreference = useCallback(
    (updater: (prev: ThemePreference) => ThemePreference) => {
      setPreference((prev) => {
        const next = sanitizeThemePreference(updater(prev), registry);
        saveThemePreference(next, undefined, registry);
        return next;
      });
    },
    [registry]
  );

  const updateDisplayPreference = useCallback(
    (updater: (prev: AppearanceDisplayPreference) => AppearanceDisplayPreference) => {
      setDisplayPreference((prev) => {
        const next = sanitizeAppearanceDisplayPreference(updater(prev));
        saveAppearanceDisplayPreference(next);
        return next;
      });
    },
    []
  );

  const setMode = useCallback(
    (mode: ThemeMode) => {
      updatePreference((prev) => {
        if (mode === "fixed") {
          const current = resolveEffectiveTheme(prev, systemAppearance, registry);
          return { ...prev, mode: "fixed", themeId: current.id };
        }
        return { ...prev, mode: "system" };
      });
    },
    [updatePreference, systemAppearance, registry]
  );

  const setTheme = useCallback(
    (themeId: ThemeId) => {
      const target = getThemeById(themeId, registry);
      if (!target) return;
      updatePreference((prev) => ({
        ...prev,
        mode: "fixed",
        themeId: target.id,
        lightThemeId:
          target.appearance === "light" ? target.id : prev.lightThemeId,
        darkThemeId:
          target.appearance === "dark" ? target.id : prev.darkThemeId,
      }));
    },
    [updatePreference, registry]
  );

  const setSystemPair = useCallback(
    (targetAppearance: ThemeAppearance, themeId: ThemeId) => {
      const target = getThemeById(themeId, registry);
      const validId =
        target && target.appearance === targetAppearance
          ? target.id
          : resolveAppearanceFallback(targetAppearance, registry).id;
      updatePreference((prev) =>
        targetAppearance === "light"
          ? { ...prev, lightThemeId: validId }
          : { ...prev, darkThemeId: validId }
      );
    },
    [updatePreference, registry]
  );

  const setUiFontSize = useCallback(
    (uiFontSize: UiFontSize) => {
      updateDisplayPreference((prev) => ({ ...prev, uiFontSize }));
    },
    [updateDisplayPreference]
  );

  const setCodeFontSize = useCallback(
    (codeFontSize: CodeFontSize) => {
      updateDisplayPreference((prev) => ({ ...prev, codeFontSize }));
    },
    [updateDisplayPreference]
  );

  const setDensity = useCallback(
    (density: UiDensity) => {
      updateDisplayPreference((prev) => ({ ...prev, density }));
    },
    [updateDisplayPreference]
  );

  const setReducedMotion = useCallback(
    (reducedMotion: ReducedMotionMode) => {
      updateDisplayPreference((prev) => ({ ...prev, reducedMotion }));
    },
    [updateDisplayPreference]
  );

  const resetDisplayPreferences = useCallback(() => {
    updateDisplayPreference(() => ({ ...DEFAULT_APPEARANCE_DISPLAY_PREFERENCE }));
  }, [updateDisplayPreference]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      preference,
      resolvedTheme,
      appearance: resolvedTheme.appearance,
      systemAppearance,
      themes: registry,
      displayPreference,
      setMode,
      setTheme,
      setSystemPair,
      setUiFontSize,
      setCodeFontSize,
      setDensity,
      setReducedMotion,
      resetDisplayPreferences,
    }),
    [
      preference,
      resolvedTheme,
      systemAppearance,
      registry,
      displayPreference,
      setMode,
      setTheme,
      setSystemPair,
      setUiFontSize,
      setCodeFontSize,
      setDensity,
      setReducedMotion,
      resetDisplayPreferences,
    ]
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
