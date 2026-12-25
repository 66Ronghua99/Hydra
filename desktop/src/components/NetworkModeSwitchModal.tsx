import React, { useEffect, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  DEFAULT_LOCAL_HUB_PORT,
  extractLoopbackAddrPort,
  MAX_LOCAL_HUB_PORT,
  MIN_LOCAL_HUB_PORT,
} from "../utils/companionHelpers";
import { isForbiddenWorkspaceRoot } from "../utils/enrollParser";
import {
  openTailscaleGuideUrl,
  pickWorkspaceDirectory,
  switchHubNetworkMode,
  type EnvironmentSnapshot,
  type HubNetworkMode,
  type SwitchHubNetworkModeRequest,
  type SwitchHubNetworkModeResult,
  type TailscaleStatus,
} from "../utils/tauriApi";

export interface TailscaleSwitchReadiness {
  ready: boolean;
  funnelBlocked: boolean;
  blockingReason: string | null;
  targetOrigin: string;
}

/**
 * Pure Tailscale pre-flight readiness evaluator for `local -> tailscale` (`[L-SW-3]`):
 * blocks when Tailscale is uninstalled, logged out, MagicDNS/HTTPS disabled, or Funnel enabled.
 */
export function evaluateTailscaleSwitchReadiness(
  ts: TailscaleStatus,
  t: DesktopMessages,
  httpsPort = 443
): TailscaleSwitchReadiness {
  if (!ts.installed) {
    return {
      ready: false,
      funnelBlocked: false,
      blockingReason: t.networkSwitch.errNotInstalled,
      targetOrigin: "",
    };
  }
  if (ts.funnel_enabled) {
    return {
      ready: false,
      funnelBlocked: true,
      blockingReason: t.networkSwitch.errFunnelEnabled,
      targetOrigin: "",
    };
  }
  if (!ts.running || !ts.logged_in) {
    return {
      ready: false,
      funnelBlocked: false,
      blockingReason: t.networkSwitch.errNotLoggedIn,
      targetOrigin: "",
    };
  }
  if (!ts.magic_dns_enabled) {
    return {
      ready: false,
      funnelBlocked: false,
      blockingReason: t.networkSwitch.errMagicDnsOff,
      targetOrigin: "",
    };
  }
  if (!ts.https_enabled || !ts.self_node?.dns_name) {
    return {
      ready: false,
      funnelBlocked: false,
      blockingReason: t.networkSwitch.errHttpsOff,
      targetOrigin: "",
    };
  }
  const dns = ts.self_node.dns_name.trim().replace(/\.$/, "");
  const targetOrigin = httpsPort === 443 ? `https://${dns}` : `https://${dns}:${httpsPort}`;
  return {
    ready: true,
    funnelBlocked: false,
    blockingReason: null,
    targetOrigin,
  };
}

function parseStrictPort(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function extractHttpsPortFromUrl(raw: string | undefined | null): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return 443;
  try {
    const u = new URL(trimmed);
    if (u.port) {
      const p = parseStrictPort(u.port, 1, MAX_LOCAL_HUB_PORT);
      if (p !== null) return p;
    }
  } catch {
    // Fallback to default 443
  }
  return 443;
}

export interface RunNetworkModeSwitchParams {
  targetMode: HubNetworkMode;
  localPortRaw: string;
  httpsPortRaw?: string;
  allowedTailscaleUsers?: string;
  confirmDisconnectRemoteWorkers: boolean;
  allowedRootsForLocalAgent: string[];
  machineName?: string;
  platform: string;
  tailscale: TailscaleStatus;
  t: DesktopMessages;
  switchFn?: (req: SwitchHubNetworkModeRequest) => Promise<SwitchHubNetworkModeResult>;
}

export interface RunNetworkModeSwitchOutcome {
  ok: boolean;
  serveAuthUrl: string | null;
  result: SwitchHubNetworkModeResult | null;
  error: string | null;
}

/**
 * Pure testable orchestration for bidirectional Local <-> Tailscale mode switching (`[L-SW-3..4]`).
 */
export async function runNetworkModeSwitch(
  params: RunNetworkModeSwitchParams
): Promise<RunNetworkModeSwitchOutcome> {
  const { t } = params;
  const localPort = parseStrictPort(params.localPortRaw, MIN_LOCAL_HUB_PORT, MAX_LOCAL_HUB_PORT);
  if (localPort === null) {
    return {
      ok: false,
      serveAuthUrl: null,
      result: null,
      error: t.wizard.localPortInvalidError,
    };
  }

  const switchFn = params.switchFn ?? switchHubNetworkMode;

  if (params.targetMode === "tailscale") {
    const httpsPort = parseStrictPort(params.httpsPortRaw?.trim() || "443", 1, MAX_LOCAL_HUB_PORT);
    if (httpsPort === null) {
      return {
        ok: false,
        serveAuthUrl: null,
        result: null,
        error: t.setup.invalidPortError,
      };
    }

    const readiness = evaluateTailscaleSwitchReadiness(params.tailscale, t, httpsPort);
    if (!readiness.ready) {
      return {
        ok: false,
        serveAuthUrl: null,
        result: null,
        error: readiness.blockingReason || t.networkSwitch.errNotLoggedIn,
      };
    }

    const res = await switchFn({
      target_mode: "tailscale",
      local_port: localPort,
      https_port: httpsPort,
      ...(params.allowedTailscaleUsers?.trim()
        ? { allowed_tailscale_users: params.allowedTailscaleUsers.trim() }
        : {}),
    });

    if (res.status === "serve_auth_required" && res.serve_auth_url) {
      return {
        ok: false,
        serveAuthUrl: res.serve_auth_url,
        result: res,
        error: t.wizard.serveAuthRequired,
      };
    }
    return { ok: true, serveAuthUrl: null, result: res, error: null };
  }

  // targetMode === "local": intentionally OMIT `https_port` (`[MF-1]`, `[LM-SWITCH-4]`) so
  // Rust authoritatively resolves any custom non-443 Tailscale Serve port from `companion.json`.
  if (!params.confirmDisconnectRemoteWorkers) {
    return {
      ok: false,
      serveAuthUrl: null,
      result: null,
      error: t.networkSwitch.toLocalConfirmCheckbox,
    };
  }
  if (params.allowedRootsForLocalAgent.some((r) => isForbiddenWorkspaceRoot(r, params.platform))) {
    return {
      ok: false,
      serveAuthUrl: null,
      result: null,
      error: t.config.rootSlashWarning,
    };
  }

  const res = await switchFn({
    target_mode: "local",
    local_port: localPort,
    confirm_disconnect_remote_workers: true,
    ...(params.allowedRootsForLocalAgent.length > 0
      ? { allowed_roots_for_local_agent: params.allowedRootsForLocalAgent }
      : {}),
    ...(params.machineName?.trim() ? { machine_name: params.machineName.trim() } : {}),
  });

  return { ok: true, serveAuthUrl: null, result: res, error: null };
}

export interface NetworkModeSwitchModalProps {
  open: boolean;
  targetMode: HubNetworkMode;
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
  /** Optional initial serve auth URL for deterministic tests. */
  initialServeAuthUrl?: string;
}

export function NetworkModeSwitchModal({
  open,
  targetMode,
  snapshot,
  t,
  onClose,
  onRefresh,
  onBanner,
  initialServeAuthUrl = "",
}: NetworkModeSwitchModalProps) {
  const defaultLocalPort =
    extractLoopbackAddrPort(snapshot.companion_prefs?.embedded_hub_addr) ??
    DEFAULT_LOCAL_HUB_PORT;
  const defaultHttpsPort = extractHttpsPortFromUrl(
    snapshot.companion_prefs?.embedded_hub_public_url
  );
  const [localPortRaw, setLocalPortRaw] = useState(String(defaultLocalPort));
  const [httpsPortRaw, setHttpsPortRaw] = useState(String(defaultHttpsPort));
  const [allowedUsers, setAllowedUsers] = useState(
    snapshot.companion_prefs?.embedded_hub_allowed_users ?? ""
  );
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [localRoots, setLocalRoots] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serveAuthUrl, setServeAuthUrl] = useState(
    initialServeAuthUrl || snapshot.tailscale.serve_auth_url || ""
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmDisconnect(false);
    setLocalPortRaw(String(defaultLocalPort));
    setHttpsPortRaw(String(defaultHttpsPort));
    setServeAuthUrl(initialServeAuthUrl || snapshot.tailscale.serve_auth_url || "");
  }, [
    open,
    defaultLocalPort,
    defaultHttpsPort,
    initialServeAuthUrl,
    snapshot.tailscale.serve_auth_url,
  ]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  if (!open) return null;

  const isManaged = Boolean(snapshot.managed_mode || snapshot.platform === "windows");
  const tsDownloadUrl = isManaged
    ? t.wizard.tailscaleWindowsDownloadUrl
    : t.wizard.tailscaleDownloadUrl;
  const parsedHttpsPort = parseStrictPort(httpsPortRaw.trim() || "443", 1, MAX_LOCAL_HUB_PORT);
  const readiness = evaluateTailscaleSwitchReadiness(
    snapshot.tailscale,
    t,
    parsedHttpsPort ?? 443
  );

  const handleOpenGuide = async (url: string) => {
    try {
      await openTailscaleGuideUrl(url);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleAddLocalFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (isForbiddenWorkspaceRoot(picked, snapshot.platform)) {
        setError(t.config.rootSlashWarning);
        return;
      }
      if (!localRoots.includes(picked)) {
        setLocalRoots([...localRoots, picked]);
      }
    } catch (err) {
      setError(String(err));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const outcome = await runNetworkModeSwitch({
        targetMode,
        localPortRaw,
        httpsPortRaw,
        allowedTailscaleUsers: allowedUsers,
        confirmDisconnectRemoteWorkers: confirmDisconnect,
        allowedRootsForLocalAgent: localRoots,
        machineName: snapshot.hostname,
        platform: snapshot.platform,
        tailscale: snapshot.tailscale,
        t,
      });

      if (outcome.serveAuthUrl) {
        setServeAuthUrl(outcome.serveAuthUrl);
        // Banner already displays `t.wizard.serveAuthRequired` + URL + Open button; avoid duplicate error alert.
        setError(null);
        return;
      }
      if (!outcome.ok || !outcome.result) {
        setError(outcome.error || "Network mode switch failed");
        return;
      }

      setServeAuthUrl("");
      await onRefresh();
      onBanner(
        "ok",
        targetMode === "tailscale"
          ? `${t.networkSwitch.switchedToTailscaleBanner} (${outcome.result.effective_hub_url})`
          : `${t.networkSwitch.switchedToLocalBanner} (${outcome.result.effective_hub_url})`
      );
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    targetMode === "tailscale" ? t.networkSwitch.toTailscaleTitle : t.networkSwitch.toLocalTitle;
  const desc =
    targetMode === "tailscale" ? t.networkSwitch.toTailscaleDesc : t.networkSwitch.toLocalDesc;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={`network-switch-modal-${targetMode}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="modal-sheet">
        <div className="modal-header">
          <strong>{title}</strong>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting}
            onClick={onClose}
            data-testid="network-switch-close-btn"
          >
            {t.close}
          </button>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>
          {desc}
        </p>

        {error && (
          <div className="alert alert-danger" role="alert" data-testid="network-switch-error">
            <span>{error}</span>
          </div>
        )}

        {targetMode === "tailscale" ? (
          <form className="form-grid" onSubmit={handleSubmit}>
            <div className="cmd-box" style={{ marginTop: 0 }}>
              <div className="update-row" style={{ marginBottom: 6 }}>
                <strong>{t.networkSwitch.prereqsTitle}</strong>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={submitting}
                  onClick={() => void onRefresh()}
                  data-testid="network-switch-recheck-btn"
                >
                  {t.networkSwitch.recheckBtn}
                </button>
              </div>
              <ul className="check-list">
                <li>
                  <span>{t.status.tailscale}</span>
                  <span
                    className={`pill ${
                      snapshot.tailscale.installed && snapshot.tailscale.logged_in
                        ? "pill-ok"
                        : "pill-warn"
                    }`}
                  >
                    {snapshot.tailscale.logged_in
                      ? t.status.loggedIn
                      : snapshot.tailscale.installed
                        ? t.status.loggedOut
                        : t.status.missing}
                  </span>
                </li>
                <li>
                  <span>
                    {t.status.magicDns} / {t.status.httpsCert}
                  </span>
                  <span
                    className={`pill ${
                      snapshot.tailscale.magic_dns_enabled && snapshot.tailscale.https_enabled
                        ? "pill-ok"
                        : "pill-warn"
                    }`}
                  >
                    {snapshot.tailscale.magic_dns_enabled && snapshot.tailscale.https_enabled
                      ? t.status.enabled
                      : t.status.disabled}
                  </span>
                </li>
              </ul>

              {!readiness.ready && readiness.blockingReason && (
                <div
                  className={`alert ${readiness.funnelBlocked ? "alert-danger" : "alert-warn"}`}
                  style={{ marginTop: 8, marginBottom: 0 }}
                  data-testid={
                    readiness.funnelBlocked
                      ? "network-switch-funnel-block"
                      : "network-switch-prereq-block"
                  }
                >
                  <div>
                    <div>{readiness.blockingReason}</div>
                    {!readiness.funnelBlocked && (
                      <div className="row-actions" style={{ marginTop: 6 }}>
                        {!snapshot.tailscale.installed && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => void handleOpenGuide(tsDownloadUrl)}
                          >
                            {t.wizard.openLink}: tailscale.com/download
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleOpenGuide(t.wizard.tailscaleDnsUrl)}
                        >
                          {t.wizard.openLink}: login.tailscale.com/admin/dns
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {serveAuthUrl && (
              <div className="alert alert-warn" data-testid="network-switch-serve-auth-banner">
                <div>
                  <div>{t.wizard.serveAuthRequired}</div>
                  <div className="cmd-row" style={{ marginTop: 6 }}>
                    <code>{serveAuthUrl}</code>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleOpenGuide(serveAuthUrl)}
                      data-testid="network-switch-open-serve-auth-btn"
                    >
                      {t.wizard.openLink}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {readiness.ready && (
              <>
                <label>
                  {t.networkSwitch.targetUrlLabel}
                  <input
                    type="url"
                    readOnly
                    value={readiness.targetOrigin}
                    data-testid="network-switch-target-url"
                  />
                </label>
                <div className="form-row">
                  <label>
                    {t.networkSwitch.httpsPortLabel}
                    <input
                      type="text"
                      value={httpsPortRaw}
                      onChange={(e) => setHttpsPortRaw(e.target.value)}
                      data-testid="network-switch-https-port-input"
                    />
                  </label>
                  <label>
                    {t.networkSwitch.allowedUsersLabel}
                    <input
                      type="text"
                      placeholder="alice@example.com"
                      value={allowedUsers}
                      onChange={(e) => setAllowedUsers(e.target.value)}
                      data-testid="network-switch-allowed-users-input"
                    />
                  </label>
                </div>
              </>
            )}

            <div
              className="alert alert-info"
              style={{ marginBottom: 4 }}
              data-testid="network-switch-origin-notice"
            >
              {t.networkSwitch.originNoticeToTailscale}
            </div>

            <div className="row-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={submitting || !readiness.ready}
                data-testid="network-switch-submit-btn"
              >
                {submitting
                  ? t.networkSwitch.switchingBtn
                  : t.networkSwitch.confirmToTailscaleBtn}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                {t.close}
              </button>
            </div>
          </form>
        ) : (
          <form className="form-grid" onSubmit={handleSubmit}>
            <div className="alert alert-warn" style={{ marginBottom: 4 }}>
              <ul className="risk-list" data-testid="switch-local-risk-list">
                <li>{t.networkSwitch.toLocalRiskDisconnect}</li>
                <li>{t.networkSwitch.toLocalRiskZeroLoss}</li>
                <li>{t.networkSwitch.toLocalRiskOrigin}</li>
              </ul>
            </div>

            <label>
              {t.wizard.localPortLabel}
              <input
                type="text"
                value={localPortRaw}
                onChange={(e) => setLocalPortRaw(e.target.value)}
                data-testid="switch-local-port-input"
              />
            </label>

            {!snapshot.config.config_exists && (
              <div className="cmd-box" data-testid="switch-local-pure-hub-workspace">
                <strong>{t.networkSwitch.pureHubWorkspaceTitle}</strong>
                <p className="muted" style={{ marginTop: 4 }}>
                  {t.networkSwitch.pureHubWorkspaceDesc}
                </p>
                <ul className="root-list" style={{ marginBottom: 6 }}>
                  {localRoots.length === 0 ? (
                    <li className="muted">{t.config.noRoots}</li>
                  ) : (
                    localRoots.map((r) => (
                      <li key={r} className="root-item">
                        <code>{r}</code>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => setLocalRoots(localRoots.filter((x) => x !== r))}
                        >
                          {t.config.remove}
                        </button>
                      </li>
                    ))
                  )}
                </ul>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleAddLocalFolder()}
                  data-testid="switch-local-add-folder-btn"
                >
                  {t.config.addFolder}
                </button>
              </div>
            )}

            <label className="confirm-box" data-testid="switch-local-confirm-label">
              <input
                type="checkbox"
                checked={confirmDisconnect}
                onChange={(e) => setConfirmDisconnect(e.target.checked)}
                data-testid="switch-local-confirm-checkbox"
              />
              <span>{t.networkSwitch.toLocalConfirmCheckbox}</span>
            </label>

            <div className="row-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={submitting || !confirmDisconnect}
                data-testid="network-switch-submit-btn"
              >
                {submitting ? t.networkSwitch.switchingBtn : t.networkSwitch.confirmToLocalBtn}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={submitting}
                onClick={onClose}
              >
                {t.close}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
