import type { DesktopMessages } from "../i18n/en";
import { redactProxyUrlForDisplay } from "../utils/companionHelpers";
import type {
  CodingCliUpdateItem,
  CodingCliUpdatesSnapshot,
  EnvironmentSnapshot,
} from "../utils/tauriApi";

export interface WindowsCliInstallGuideItem {
  id: string;
  command: string;
  requiresGitBash: boolean;
}

export interface CompanionBatchUpdateState {
  running: boolean;
  total: number;
  currentIndex: number;
  currentCli: string | null;
  succeeded: string[];
  failed: Array<{ cli: string; error: string }>;
  cancelled: boolean;
  skippedMajorCount: number;
  finished: boolean;
}

/**
 * Strictly allows only `https://` documentation links with a valid hostname.
 * Rejects `javascript:`, `data:`, `http:`, control characters, and malformed URLs.
 */
export function sanitizeSafeHttpsUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function formatCliVersionBadge(rawVersion?: string): string {
  const firstLine = (rawVersion ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "";
  const match = firstLine.match(/\b(v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/i);
  if (match?.[1]) {
    const tok = match[1];
    return /^[vV]/.test(tok) ? `v${tok.slice(1)}` : `v${tok}`;
  }
  return firstLine.length > 24 ? `${firstLine.slice(0, 21)}...` : firstLine;
}

export function isAutoManagedCompanionStrategy(strategy?: string): boolean {
  return strategy === "auto_package" || strategy === "auto_native";
}

export function getCompanionCliOriginLabel(
  origin: string | undefined,
  t: DesktopMessages
): string | null {
  switch ((origin ?? "").trim().toLowerCase()) {
    case "npm_global":
      return t.codingClis.originNpmGlobal;
    case "uv_tool":
      return t.codingClis.originUvTool;
    case "native_self_update":
      return t.codingClis.originNativeSelfUpdate;
    case "native_installer":
      return t.codingClis.originNativeInstaller;
    case "homebrew":
      return t.codingClis.originHomebrew;
    case "pinned_custom":
      return t.codingClis.originPinnedCustom;
    default:
      return null;
  }
}

export function shouldShowCompanionCLIOriginBadge(
  strategy: string | undefined,
  packageManager: string | undefined,
  origin: string | undefined,
  t: DesktopMessages
): boolean {
  const normOrigin = (origin ?? "").trim().toLowerCase();
  if (!getCompanionCliOriginLabel(normOrigin, t)) return false;
  const normPm = (packageManager ?? "").trim().toLowerCase();
  if (strategy === "auto_native" && normOrigin === "native_self_update") {
    return false;
  }
  if (strategy === "auto_package" && normPm === "npm" && normOrigin === "npm_global") {
    return false;
  }
  if (strategy === "auto_package" && normPm === "uv" && normOrigin === "uv_tool") {
    return false;
  }
  return true;
}

/**
 * Strict filter for Companion "Update All":
 * only installed, auto-managed (`auto_package` or `auto_native`), no missing prereq,
 * update_available, and patch/minor bump.
 * Never includes major, unknown, agy (guided_copy), or missing-prereq items.
 */
export function isSafeCompanionUpdateAllItem(item: CodingCliUpdateItem): boolean {
  return Boolean(
    item.installed &&
      isAutoManagedCompanionStrategy(item.install_strategy) &&
      !item.prereq_missing &&
      item.update_available &&
      (item.bump_kind === "patch" || item.bump_kind === "minor")
  );
}

export function selectSafeCompanionUpdateAll(
  clis: ReadonlyArray<CodingCliUpdateItem> | null | undefined
): CodingCliUpdateItem[] {
  if (!Array.isArray(clis)) return [];
  return clis.filter(isSafeCompanionUpdateAllItem);
}

export function countCompanionSkippedMajor(
  clis: ReadonlyArray<CodingCliUpdateItem> | null | undefined
): number {
  if (!Array.isArray(clis)) return 0;
  return clis.filter(
    (item) => item.installed && item.update_available && item.bump_kind === "major"
  ).length;
}

export function formatCompanionRelativeChecked(
  unixSec: number | undefined,
  t: DesktopMessages,
  nowMs: number = Date.now()
): string {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - Math.floor(unixSec));
  if (diffSec < 60) return t.codingClis.relJustNow;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}${t.codingClis.relMinutesSuffix}`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}${t.codingClis.relHoursSuffix}`;
  return `${Math.floor(hours / 24)}${t.codingClis.relDaysSuffix}`;
}

/**
 * Builds a zero-regression fallback snapshot from legacy `EnvironmentSnapshot.coding_clis`
 * and `cli_specs` before or when `check_coding_cli_updates` IPC is unavailable.
 */
export function buildFallbackCodingClisSnapshot(
  snapshot: EnvironmentSnapshot
): CodingCliUpdatesSnapshot {
  const specById = new Map((snapshot.cli_specs ?? []).map((s) => [s.id, s]));
  const proxyRaw = snapshot.companion_prefs?.update_proxy_url?.trim() ?? "";
  const proxyActive = Boolean(proxyRaw);

  const clis: CodingCliUpdateItem[] = (snapshot.coding_clis ?? []).map((c) => {
    const spec = specById.get(c.id);
    const isAgy = c.id === "agy";
    return {
      cli: c.id,
      display_name: spec?.display_name || c.id,
      installed: c.installed,
      binary_path: c.path || undefined,
      update_available: false,
      bump_kind: "none",
      check_status: isAgy ? "unsupported" : "unchecked",
      install_strategy: "guided_copy",
      guided_command: spec?.windows_install_command || undefined,
    };
  });

  return {
    platform: snapshot.platform || "unknown",
    checked_at: 0,
    update_available_count: 0,
    safe_update_available_count: 0,
    proxy_active: proxyActive,
    proxy_summary: proxyActive ? redactProxyUrlForDisplay(proxyRaw) : undefined,
    prereqs: {},
    clis,
  };
}
