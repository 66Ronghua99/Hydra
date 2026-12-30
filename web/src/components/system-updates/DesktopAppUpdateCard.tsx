import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Laptop,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { shortCommit, type UpdateTab } from "../../utils/systemUpdates.js";
import { useTranslation } from "../../i18n/index.js";

export interface DesktopAppUpdateStatus {
  available: boolean;
  platform?: string;
  arch?: string;
  channel?: string;
  current_version?: string;
  current_commit?: string;
  latest_version?: string;
  release_tag?: string;
  update_available?: boolean;
  strategy?: string;
  can_auto_restart?: boolean;
  session_survival_mode?: "broker_detached" | "local_restart" | string;
  asset_name?: string;
  expected_sha256?: string;
  release_url?: string;
  app_bundle_path?: string;
  app_bundle_writable?: boolean;
}

export interface DesktopAppUpdateApplyResult {
  strategy: string;
  release_tag: string;
  asset_name: string;
  sha256: string;
  target_path: string;
  restarted: boolean;
  install_command?: string;
  message: string;
}

export interface DesktopAppUpdateCardProps {
  activeTab: UpdateTab;
  refreshNonce?: number;
  initialStatus?: DesktopAppUpdateStatus | null;
  initialApplyResult?: DesktopAppUpdateApplyResult | null;
}

export function isSafeDesktopReleaseUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "github.com" || parsed.hostname.endsWith(".github.com"))
    );
  } catch {
    return false;
  }
}

export function DesktopAppUpdateCard({
  activeTab,
  refreshNonce = 0,
  initialStatus = null,
  initialApplyResult = null,
}: DesktopAppUpdateCardProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<DesktopAppUpdateStatus | null>(initialStatus);
  const [loading, setLoading] = useState<boolean>(initialStatus === null);
  const [loadErr, setLoadErr] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyErr, setApplyErr] = useState("");
  const [applyResult, setApplyResult] = useState<DesktopAppUpdateApplyResult | null>(
    initialApplyResult
  );
  const [reconnecting, setReconnecting] = useState(
    Boolean(initialApplyResult?.restarted)
  );
  const reqSeqRef = useRef(0);
  const skippedInitialRef = useRef(initialStatus !== null);

  const fetchStatus = useCallback(async (channel: UpdateTab) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadErr("");
    try {
      const resp = await fetch(
        `/api/desktop/app-update?channel=${encodeURIComponent(channel)}`,
        {
          method: "GET",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        }
      );
      if (seq !== reqSeqRef.current) return;
      const body = (await resp.json().catch(() => ({}))) as DesktopAppUpdateStatus & {
        error?: string;
      };
      if (!resp.ok) {
        setLoadErr(body.error || `HTTP ${resp.status}`);
        return;
      }
      setStatus(body);
      setConfirmOpen(false);
      setApplyErr("");
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setLoadErr(
        err instanceof Error ? err.message : t("updates.desktopApp.errCheckFailed")
      );
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (skippedInitialRef.current && refreshNonce === 0) {
      skippedInitialRef.current = false;
      return;
    }
    void fetchStatus(activeTab);
  }, [activeTab, refreshNonce, fetchStatus]);

  // After a macOS/Windows self-restart update, gently poll /healthz until the
  // restarted desktop app brings the local gateway back online, then reload.
  useEffect(() => {
    if (!reconnecting) return;
    let cancelled = false;
    let sawDown = false;
    let attempts = 0;
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      attempts += 1;
      if (attempts > 60) {
        window.clearInterval(timer);
        return;
      }
      try {
        const res = await fetch("/healthz", { cache: "no-store" });
        if (res.ok && sawDown) {
          window.clearInterval(timer);
          window.location.reload();
        }
      } catch {
        sawDown = true;
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [reconnecting]);

  const handleApply = async () => {
    if (applying) return;
    setApplying(true);
    setApplyErr("");
    try {
      const resp = await fetch("/api/desktop/app-update/apply", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ channel: activeTab }),
      });
      const body = (await resp.json().catch(() => ({}))) as DesktopAppUpdateApplyResult & {
        error?: string;
      };
      if (!resp.ok) {
        setApplyErr(body.error || `HTTP ${resp.status}`);
        return;
      }
      setApplyResult(body);
      setConfirmOpen(false);
      if (body.restarted) {
        setReconnecting(true);
      }
    } catch (err) {
      setApplyErr(
        err instanceof Error ? err.message : t("updates.desktopApp.errApplyFailed")
      );
    } finally {
      setApplying(false);
    }
  };

  // Hide cleanly when running standalone --desktop-local without the Tauri control bridge.
  if (!loading && !loadErr && status && !status.available) {
    return null;
  }

  const updateAvailable = Boolean(status?.update_available);
  const canAutoRestart = Boolean(status?.can_auto_restart);
  const isLocalRestart = status?.session_survival_mode === "local_restart";
  const safeReleaseUrl = isSafeDesktopReleaseUrl(status?.release_url)
    ? status?.release_url
    : undefined;

  return (
    <section
      data-testid="desktop-app-update-card"
      className="rounded-xl border border-line bg-surface-subtle p-3.5 space-y-2.5"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Laptop className="h-4 w-4 text-accent-text shrink-0" />
          <span className="text-xs font-semibold text-fg">
            {t("updates.desktopApp.title")}
          </span>
          {status?.platform && status?.arch && (
            <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary">
              {status.platform}/{status.arch}
            </span>
          )}
          {status?.available && (
            <span
              data-testid="desktop-app-status-badge"
              className={`rounded-md border px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap ${
                updateAvailable
                  ? "border-warning-line bg-warning-subtle text-warning"
                  : "border-success-line bg-success-subtle text-success"
              }`}
            >
              {updateAvailable
                ? t("updates.targets.updateAvailable")
                : t("updates.targets.upToDate")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {safeReleaseUrl && (
            <a
              href={safeReleaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <span>{t("updates.details.releasePage")}</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
          <button
            type="button"
            data-testid="desktop-app-refresh-btn"
            disabled={loading || applying}
            onClick={() => void fetchStatus(activeTab)}
            className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            <span>{t("common.refresh")}</span>
          </button>
        </div>
      </div>

      {/* Loading */}
      {loading && !status && (
        <div className="flex items-center gap-2 text-xs text-fg-muted py-1">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          <span>{t("updates.desktopApp.checking")}</span>
        </div>
      )}

      {/* Load / Apply Errors */}
      {loadErr && (
        <div
          role="alert"
          data-testid="desktop-app-update-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {loadErr}
        </div>
      )}
      {applyErr && (
        <div
          role="alert"
          data-testid="desktop-app-update-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {applyErr}
        </div>
      )}

      {/* Version Summary & Action */}
      {status?.available && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11.5px] text-fg-secondary min-w-0">
              <span>{t("updates.desktopApp.currentLabel")}</span>
              <code className="text-fg font-semibold">
                {status.current_version || "dev-local"}
              </code>
              {status.current_commit && (
                <code className="text-fg-muted">
                  · {shortCommit(status.current_commit)}
                </code>
              )}
              {updateAvailable && status.latest_version && (
                <>
                  <span className="text-fg-faint">→</span>
                  <code className="text-warning font-semibold">
                    {status.latest_version}
                  </code>
                </>
              )}
            </div>

            {updateAvailable && !applyResult?.restarted && !confirmOpen && (
              <button
                type="button"
                data-testid="desktop-app-update-btn"
                disabled={applying || loading}
                onClick={() =>
                  canAutoRestart ? setConfirmOpen(true) : void handleApply()
                }
                className="h-7 px-3 shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11.5px] font-semibold text-accent-fg transition"
              >
                {applying ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : canAutoRestart ? (
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>
                  {applying
                    ? t("updates.desktopApp.applying")
                    : canAutoRestart
                    ? t("updates.desktopApp.updateAndRestart")
                    : t("updates.desktopApp.downloadUpdate")}
                </span>
              </button>
            )}
          </div>

          {/* Inline confirmation for auto-restart updates */}
          {confirmOpen && !applyResult?.restarted && (
            <div
              data-testid="desktop-app-update-confirm"
              className="rounded-lg border border-accent-line bg-accent-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <span className="text-fg-secondary leading-snug">
                {t("updates.desktopApp.confirmRestartDesc", {
                  version: status.latest_version || status.release_tag || "",
                })}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={applying}
                  onClick={() => setConfirmOpen(false)}
                  className="h-7 px-2.5 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] font-medium text-fg-secondary transition"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  data-testid="desktop-app-update-confirm-btn"
                  disabled={applying}
                  onClick={() => void handleApply()}
                  className="h-7 px-3 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
                >
                  {applying && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>
                    {applying
                      ? t("updates.desktopApp.applying")
                      : t("updates.desktopApp.confirmRestartBtn")}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Post-apply Restarting or Download-Complete State */}
          {applyResult?.restarted ? (
            <div
              data-testid="desktop-app-restarting-banner"
              className="rounded-lg border border-info-line bg-info-subtle/40 px-3 py-2 flex items-start gap-2 text-xs text-fg"
            >
              <Loader2 className="h-3.5 w-3.5 text-info animate-spin shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-semibold">
                  {t("updates.desktopApp.restartingTitle")}
                </div>
                <p className="text-[11px] text-fg-secondary break-words">
                  {applyResult.message || t("updates.desktopApp.restartingDesc")}
                </p>
              </div>
            </div>
          ) : applyResult ? (
            <div
              data-testid="desktop-app-downloaded-banner"
              className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 flex items-start gap-2 text-xs text-fg"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-1">
                <p className="text-[11.5px] text-fg break-words">
                  {applyResult.message}
                </p>
                {applyResult.install_command && (
                  <code className="block rounded bg-canvas border border-line px-2 py-1 text-[11px] font-mono text-fg-secondary break-all">
                    {applyResult.install_command}
                  </code>
                )}
              </div>
            </div>
          ) : null}

          {/* Session Continuity Callout */}
          <div
            data-testid="desktop-app-session-continuity"
            className={`rounded-lg border px-3 py-2 flex items-start gap-2 text-[11.5px] leading-snug ${
              isLocalRestart
                ? "border-warning-line bg-warning-subtle text-warning"
                : "border-line-subtle bg-canvas text-fg-secondary"
            }`}
          >
            {isLocalRestart ? (
              <AlertTriangle className="h-3.5 w-3.5 text-warning shrink-0 mt-0.5" />
            ) : (
              <Info className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5" />
            )}
            <span className="break-words">
              {isLocalRestart
                ? t("updates.desktopApp.sessionLocalRestart")
                : t("updates.desktopApp.sessionBrokerDetached")}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
