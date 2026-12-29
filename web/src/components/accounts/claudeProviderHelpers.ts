import type {
  ClaudeProviderAuthMode,
  ClaudeProviderPreset,
  ClaudeProviderProfileView,
  ListClaudeProfilesResponse,
} from "@hydra/protocol";

export const CLAUDE_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export const CLAUDE_BASE_URL_MAX_BYTES = 256;

export const DEFAULT_CLAUDE_PROVIDER_PRESETS: ReadonlyArray<ClaudeProviderPreset> = [
  {
    preset_id: "anthropic_api",
    name: "Anthropic Official API",
    base_url: "https://api.anthropic.com",
    auth_mode: "api_key",
    disable_nonessential_traffic: false,
  },
  {
    preset_id: "minimax",
    name: "MiniMax",
    base_url: "https://api.minimaxi.com/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "qwen_dashscope",
    name: "Qwen / DashScope",
    base_url: "https://dashscope.aliyuncs.com/apps/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "kimi",
    name: "Kimi for Coding",
    base_url: "https://api.kimi.com/coding",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "deepseek",
    name: "DeepSeek",
    base_url: "https://api.deepseek.com/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "custom",
    name: "Custom Anthropic-Compatible",
    base_url: "",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
];

export function isUnsupportedClaudeProfilesError(code?: string, message?: string): boolean {
  if (code === "ERR_NOT_SUPPORTED") return true;
  if (code === "ERR_BAD_REQUEST") {
    return /unknown action|not supported|unsupported/i.test(message ?? "");
  }
  return false;
}

function isBlockedSSRFHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "metadata" ||
    host === "instance-data"
  ) {
    return true;
  }
  if (host === "0.0.0.0" || host === "::" || host === "::0") return true;
  if (
    host.startsWith("169.254.") ||
    host.startsWith("0.") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:a9fe:") ||
    host.startsWith("::ffff:0.") ||
    host === "::ffff:0:0"
  ) {
    return true;
  }
  // IPv6 link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

export function validateClaudeBaseURL(
  raw: string
): "empty" | "invalid_https" | "blocked_host" | null {
  const trimmed = raw.trim();
  if (!trimmed) return "empty";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "invalid_https";
  const byteLen =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(trimmed).length
      : trimmed.length;
  if (byteLen > CLAUDE_BASE_URL_MAX_BYTES) return "invalid_https";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "invalid_https";
  }
  if (parsed.protocol !== "https:") return "invalid_https";
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return "invalid_https";
  }
  if (isBlockedSSRFHost(parsed.hostname)) return "blocked_host";
  return null;
}

export function validateClaudeModelOverride(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return CLAUDE_MODEL_NAME_RE.test(trimmed);
}

export function normalizeClaudeAuthMode(raw?: string): ClaudeProviderAuthMode {
  return raw === "api_key" ? "api_key" : "auth_token";
}

export function validateClaudeProfileName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return Array.from(trimmed).length <= 64;
}

export function sortClaudeProfiles(
  profiles: ReadonlyArray<ClaudeProviderProfileView>
): ClaudeProviderProfileView[] {
  return [...profiles].sort((a, b) => {
    const aBuiltIn = Boolean(a.built_in || a.id === "official");
    const bBuiltIn = Boolean(b.built_in || b.id === "official");
    if (aBuiltIn !== bBuiltIn) return aBuiltIn ? -1 : 1;
    return 0;
  });
}

export function getActiveClaudeProviderDisplayName(
  resp: ListClaudeProfilesResponse | null | undefined,
  officialLabel: string
): string | null {
  if (!resp || !Array.isArray(resp.profiles) || resp.profiles.length === 0) return null;
  const active =
    resp.profiles.find((p) => p.active || p.id === resp.active_profile_id) ??
    resp.profiles.find((p) => p.id === "official");
  if (!active) return null;
  if (active.built_in || active.id === "official") return officialLabel;
  return active.name || active.id;
}
