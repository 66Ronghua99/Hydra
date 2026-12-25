import type {
  BinaryCheck,
  EffectiveCompanionMode,
  EnvironmentSnapshot,
} from "./tauriApi";

export const DEFAULT_LOCAL_HUB_PORT = 8080;
export const MIN_LOCAL_HUB_PORT = 1024;
export const MAX_LOCAL_HUB_PORT = 65535;
export const COMPANION_ONBOARDING_GUIDE_VERSION = "v2";

export function isLoopbackHostname(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

export function isLoopbackOrigin(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

export function extractLoopbackHttpPort(raw: string | undefined | null): number | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" || !isLoopbackHostname(u.hostname)) return null;
    if (!u.port) return null;
    const p = Number.parseInt(u.port, 10);
    return Number.isInteger(p) && p >= 1 && p <= MAX_LOCAL_HUB_PORT ? p : null;
  } catch {
    return null;
  }
}

export function extractLoopbackAddrPort(raw: string | undefined | null): number | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const u = new URL(`http://${trimmed}`);
    if (!isLoopbackHostname(u.hostname) || !u.port) return null;
    const p = Number.parseInt(u.port, 10);
    return Number.isInteger(p) && p >= 1 && p <= MAX_LOCAL_HUB_PORT ? p : null;
  } catch {
    return null;
  }
}

function isRemoteHttpsOrigin(raw: string | undefined | null): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" && !isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Mirrors Rust `derive_effective_mode_and_url` 5-state derivation (`[L-MODE-2]`):
 * `"unconfigured" | "local" | "hub" | "worker" | "launcher"`.
 */
export function resolveEffectiveMode(snap: EnvironmentSnapshot): EffectiveCompanionMode {
  const m = snap.effective_mode;
  if (
    m === "unconfigured" ||
    m === "local" ||
    m === "hub" ||
    m === "worker" ||
    m === "launcher"
  ) {
    return m;
  }

  const prefs = snap.companion_prefs;
  const hasLocalHub = Boolean(
    snap.hub_db.initialized ||
      snap.hub_service?.installed ||
      snap.hub_service?.running ||
      prefs?.embedded_hub_enabled === true
  );

  if (hasLocalHub) {
    const explicitNet = (snap.hub_network_mode ?? prefs?.hub_network_mode ?? "").toLowerCase();
    if (explicitNet === "local") return "local";
    if (explicitNet === "tailscale") return "hub";

    if (prefs?.role_mode === "local") return "local";

    const hasTailscaleServe =
      snap.tailscale.https_enabled &&
      Object.keys(snap.tailscale.serve_targets).length > 0 &&
      Boolean(snap.tailscale.self_node?.dns_name);
    const hasEmbeddedHttps = isRemoteHttpsOrigin(prefs?.embedded_hub_public_url);
    const hasWorkerHttps = snap.config.config_exists && isRemoteHttpsOrigin(snap.config.hub_url);

    if (hasTailscaleServe || hasEmbeddedHttps || hasWorkerHttps) {
      return "hub";
    }
    if (snap.config.config_exists && extractLoopbackHttpPort(snap.config.hub_url) !== null) {
      return "local";
    }
    return "hub";
  }

  if (snap.config.config_exists && snap.config.hub_url.trim().length > 0) {
    return "worker";
  }
  if ((prefs?.pinned_hub_url ?? "").trim().length > 0) {
    return "launcher";
  }
  return "unconfigured";
}

/**
 * Mirrors Rust `derive_effective_mode_and_url` URL boundary (`[L-MODE-3]`):
 * In `"local"` mode, ALWAYS resolves to canonical `http://127.0.0.1:<port>` and is
 * NEVER hijacked by residual Tailscale Serve origins.
 */
export function resolveEffectiveHubUrl(snap: EnvironmentSnapshot): string {
  const mode = resolveEffectiveMode(snap);
  const direct = (snap.effective_hub_url ?? "").trim();

  if (mode === "local") {
    const directPort = extractLoopbackHttpPort(direct);
    if (directPort !== null) {
      return `http://127.0.0.1:${directPort}`;
    }
    const addrPort = extractLoopbackAddrPort(snap.companion_prefs?.embedded_hub_addr);
    if (addrPort !== null) {
      return `http://127.0.0.1:${addrPort}`;
    }
    const cfgPort = snap.config.config_exists
      ? extractLoopbackHttpPort(snap.config.hub_url)
      : null;
    if (cfgPort !== null) {
      return `http://127.0.0.1:${cfgPort}`;
    }
    return `http://127.0.0.1:${DEFAULT_LOCAL_HUB_PORT}`;
  }

  if (direct) return direct;
  const pinned = snap.pinned_workbench_url.trim();
  if (pinned) return pinned;
  return (snap.companion_prefs?.pinned_hub_url ?? "").trim();
}

export function getBinaryCheck(
  snap: EnvironmentSnapshot,
  id: "hydra" | "agent-server" | "hub"
): BinaryCheck {
  return (
    snap.hydra_binaries.find((b) => b.id === id) ?? {
      id,
      installed: false,
      path: "",
    }
  );
}

export function allCodingClisMissing(snap: EnvironmentSnapshot): boolean {
  return snap.coding_clis.length > 0 && snap.coding_clis.every((c) => !c.installed);
}

export function isTailscaleMagicDnsHost(host: string): boolean {
  const clean = host.trim().replace(/\.$/, "").toLowerCase();
  return clean.length > ".ts.net".length && clean.endsWith(".ts.net");
}

/**
 * Pure client-side preview check for surfacing a non-Tailscale custom HTTPS domain
 * trust notice before saving (authoritative validation always runs in Rust).
 */
export function isNonTailscaleRemoteUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return false;
    return !isLoopbackHostname(u.hostname) && !isTailscaleMagicDnsHost(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Pure trigger check for the Companion Spotlight Tour (`#1419`):
 * returns `true` ONLY when the machine is `"unconfigured"` AND the user has not yet
 * recorded `onboarding_guide_seen_version === "v2"`. Already-configured users (`local`,
 * `hub`, `worker`, `launcher`) are never auto-interrupted after upgrading.
 */
export function shouldAutoOpenCompanionGuide(snap: EnvironmentSnapshot): boolean {
  if (resolveEffectiveMode(snap) !== "unconfigured") {
    return false;
  }
  const seen = (snap.companion_prefs?.onboarding_guide_seen_version ?? "").trim();
  return seen !== COMPANION_ONBOARDING_GUIDE_VERSION;
}

/**
 * Redacts embedded credentials from a proxy URL for safe UI display.
 */
export function redactProxyUrlForDisplay(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) {
      u.username = "***";
      u.password = "***";
    }
    return u.toString();
  } catch {
    return trimmed.includes("@") ? "<redacted-proxy-url>" : trimmed;
  }
}
