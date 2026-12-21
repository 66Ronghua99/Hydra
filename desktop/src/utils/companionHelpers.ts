import type {
  BinaryCheck,
  EffectiveCompanionMode,
  EnvironmentSnapshot,
} from "./tauriApi";

export function resolveEffectiveMode(snap: EnvironmentSnapshot): EffectiveCompanionMode {
  const m = snap.effective_mode;
  if (m === "unconfigured" || m === "launcher" || m === "worker" || m === "hub") {
    return m;
  }
  if (snap.hub_db.initialized || snap.hub_service?.installed || snap.hub_service?.running) {
    return "hub";
  }
  if (snap.config.config_exists && snap.config.hub_url.trim().length > 0) {
    return "worker";
  }
  if ((snap.companion_prefs?.pinned_hub_url ?? "").trim().length > 0) {
    return "launcher";
  }
  return "unconfigured";
}

export function resolveEffectiveHubUrl(snap: EnvironmentSnapshot): string {
  const direct = (snap.effective_hub_url ?? "").trim();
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

export function isLoopbackHostname(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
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
