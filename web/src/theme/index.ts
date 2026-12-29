export {
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  THEME_REGISTRY,
  getThemeById,
  getThemesByAppearance,
  resolveAppearanceFallback,
  resolveValidThemeId,
  type ThemeAppearance,
  type ThemeDefinition,
} from "./registry.js";

export {
  DEFAULT_THEME_PREFERENCE,
  THEME_STORAGE_KEY,
  applyThemeToDocument,
  loadThemePreference,
  resolveEffectiveTheme,
  sanitizeThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./storage.js";

export {
  ThemeProvider,
  useTheme,
} from "./ThemeProvider.js";
