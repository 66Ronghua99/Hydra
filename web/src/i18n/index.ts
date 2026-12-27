export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  type Locale,
} from "./types.js";
export { EN_MESSAGES, type MessageKey } from "./locales/en/index.js";
export { ZH_CN_MESSAGES } from "./locales/zh-CN/index.js";
export {
  MESSAGES,
  extractPlaceholders,
  formatRelativeTimeCompact,
  formatRelativeTimeVerbose,
  translate,
} from "./format.js";
export {
  LOCALE_STORAGE_KEY,
  applyLocaleToDocument,
  detectBrowserLocale,
  loadLocalePreference,
  normalizeLocale,
  resolveLocaleFromStorageEvent,
  sanitizeStoredLocale,
  saveLocalePreference,
} from "./storage.js";
export {
  I18nProvider,
  useTranslation,
  type TranslateFn,
} from "./I18nProvider.js";
