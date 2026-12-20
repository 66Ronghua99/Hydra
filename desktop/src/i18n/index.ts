import { en, type DesktopMessages } from "./en";
import { zhCN } from "./zh-CN";

export type Locale = "en" | "zh-CN";

export function detectDefaultLocale(): Locale {
  if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("zh")) {
    return "zh-CN";
  }
  return "en";
}

export function getMessages(locale: Locale): DesktopMessages {
  return locale === "zh-CN" ? zhCN : en;
}
