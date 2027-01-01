import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  Smartphone,
} from "lucide-react";
import { shortCommit, type UpdateTab } from "../../utils/systemUpdates.js";
import {
  isNativeMobileApp,
  requestNativeApkUpdateInstall,
  type NativeApkInstallResult,
} from "../../utils/mobileBridge.js";
import { useTranslation } from "../../i18n/index.js";
import { isSafeDesktopReleaseUrl } from "./DesktopAppUpdateCard.js";

export interface MobileAppUpdateStatus {
  available: boolean;
  channel: string;
  current_version: string;
  current_commit?: string;
  current_channel: string;
  target_version?: string;
  target_commit?: string;
  built_at?: string;
  update_available: boolean;
  download_url?: string;
  sha256?: string;
  size_bytes?: number;
  release_url?: string;
  signing_mode?: string;
}

export interface MobileAppUpdateCardProps {
  activeTab: UpdateTab;
  refreshNonce?: number;
  initialStatus?: MobileAppUpdateStatus | null;
  initialInstallResult?: NativeApkInstallResult | null;
}

function formatApkSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
}

export function MobileAppUpdateCard({
  activeTab,
  refreshNonce = 0,
  initialStatus = null,
  initialInstallResult = null,
}: MobileAppUpdateCardProps) {
  const { t } = useTranslation();
  const nativeMobile = isNativeMobileApp();

  const [status, setStatus] = useState<MobileAppUpdateStatus | null>(initialStatus);
  const [loading, setLoading] = useState<boolean>(initialStatus === null);
  const [loadErr, setLoadErr] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installErr, setInstallErr] = useState("");
  const [installResult, setInstallResult] = useState<NativeApkInstallResult | null>(
    initialInstallResult
  );

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const installingRef = useRef(false);
  const skippedInitialRef = useRef(initialStatus !== null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      installingRef.current = false;
    };
  }, []);

  const fetchStatus = useCallback(
    async (channel: UpdateTab, refresh: boolean) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setLoadErr("");
      try {
        const qs = new URLSearchParams({ channel });
        if (refresh) qs.set("refresh", "1");
        const resp = await fetch(`/api/mobile/app-update?${qs.toString()}`, {
          method: "GET",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        const body = (await resp.json().catch(() => ({}))) as MobileAppUpdateStatus & {
          error?: string;
        };
        if (!resp.ok) {
          setLoadErr(body.error || `HTTP ${resp.status}`);
          return;
        }
        setStatus(body);
        setInstallErr("");
        setInstallResult(null);
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setLoadErr(
          err instanceof Error ? err.message : t("updates.mobileApp.errCheckFailed")
        );
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [t]
  );

  useEffect(() => {
    if (!nativeMobile) return;
    if (skippedInitialRef.current && refreshNonce === 0) {
      skippedInitialRef.current = false;
      return;
    }
    void fetchStatus(activeTab, refreshNonce > 0);
  }, [nativeMobile, activeTab, refreshNonce, fetchStatus]);

  if (!nativeMobile) {
    return null;
  }

  const handleInstallUpdate = async () => {
    if (installingRef.current || !status?.available || !status.download_url || !status.sha256) {
      return;
    }
    installingRef.current = true;
    setInstalling(true);
    setInstallErr("");
    setInstallResult(null);
    try {
      const res = await requestNativeApkUpdateInstall(
        status.download_url,
        status.sha256,
        status.target_version || activeTab
      );
      if (!mountedRef.current) return;
      setInstallResult(res);
    } catch (err) {
      if (!mountedRef.current) return;
      setInstallErr(
        err instanceof Error ? err.message : t("updates.mobileApp.errInstallFailed")
      );
    } finally {
      installingRef.current = false;
      if (mountedRef.current) {
        setInstalling(false);
      }
    }
  };

  const updateAvailable = Boolean(status?.available && status?.update_available);
  const safeReleaseUrl = isSafeDesktopReleaseUrl(status?.release_url)
    ? status?.release_url
    : undefined;
  const apkSizeLabel = formatApkSize(status?.size_bytes);

  return (
    <section
      data-testid="mobile-app-update-card"
      className="rounded-xl border border-line bg-surface-subtle p-3.5 space-y-2.5"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Smartphone className="h-4 w-4 text-accent-text shrink-0" />
          <span className="text-xs font-semibold text-fg">
            {t("updates.mobileApp.title")}
          </span>
          <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary">
            android/apk
          </span>
          {status?.available && (
            <span
              data-testid="mobile-app-status-badge"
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
              data-testid="mobile-app-release-link"
              className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <span>{t("updates.details.releasePage")}</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
          <button
            type="button"
            data-testid="mobile-app-refresh-btn"
            disabled={loading || installing}
            onClick={() => void fetchStatus(activeTab, true)}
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
          <span>{t("updates.mobileApp.checking")}</span>
        </div>
      )}

      {/* Errors */}
      {loadErr && (
        <div
          role="alert"
          data-testid="mobile-app-update-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {loadErr}
        </div>
      )}
      {installErr && (
        <div
          role="alert"
          data-testid="mobile-app-install-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 space-y-1.5 text-xs text-danger"
        >
          <p className="font-mono break-words">{installErr}</p>
          {safeReleaseUrl && (
            <a
              href={safeReleaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="mobile-app-error-release-fallback"
              className="inline-flex items-center gap-1 underline font-medium text-danger hover:text-fg"
            >
              <span>{t("updates.mobileApp.openReleaseFallback")}</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      )}

      {/* Version Summary & Action */}
      {status && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11.5px] text-fg-secondary min-w-0">
              <span>{t("updates.mobileApp.currentLabel")}</span>
              <code className="text-fg font-semibold">
                {status.current_version || "dev-local"}
              </code>
              {status.current_commit && (
                <code className="text-fg-muted">
                  · {shortCommit(status.current_commit)}
                </code>
              )}
              {status.available && status.target_version && (
                <>
                  <span className="text-fg-faint">→</span>
                  <code
                    className={
                      updateAvailable ? "text-warning font-semibold" : "text-fg-secondary"
                    }
                  >
                    {status.target_version}
                  </code>
                  {status.target_commit && (
                    <code className="text-fg-muted">
                      · {shortCommit(status.target_commit)}
                    </code>
                  )}
                  {apkSizeLabel && (
                    <span className="text-fg-faint">({apkSizeLabel})</span>
                  )}
                </>
              )}
            </div>

            {status.available && status.download_url && status.sha256 && (
              <button
                type="button"
                data-testid="mobile-app-install-btn"
                disabled={installing || loading}
                onClick={() => void handleInstallUpdate()}
                className="h-7 px-3 shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11.5px] font-semibold text-accent-fg transition"
              >
                {installing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>
                  {installing
                    ? t("updates.mobileApp.downloadingAndVerifying")
                    : updateAvailable
                    ? t("updates.mobileApp.downloadAndInstall")
                    : t("updates.mobileApp.reinstallApk")}
                </span>
              </button>
            )}
          </div>

          {!status.available && !loading && !loadErr && (
            <div
              data-testid="mobile-app-unavailable-notice"
              className="rounded-lg border border-line-subtle bg-canvas px-3 py-2 flex items-start gap-2 text-[11.5px] text-fg-muted"
            >
              <Info className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5" />
              <span>{t("updates.mobileApp.noApkOnChannel")}</span>
            </div>
          )}

          {installResult?.status === "installer_launched" && (
            <div
              data-testid="mobile-app-installer-launched-banner"
              className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 flex items-start gap-2 text-xs text-fg"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />
              <span className="text-[11.5px] leading-snug">
                {t("updates.mobileApp.installerLaunched")}
              </span>
            </div>
          )}

          {installResult?.status === "permission_required" && (
            <div
              data-testid="mobile-app-permission-required-banner"
              className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 flex items-start gap-2 text-xs text-warning"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="text-[11.5px] leading-snug">
                {t("updates.mobileApp.permissionRequired")}
              </span>
            </div>
          )}

          {status.available && (
            <div className="rounded-lg border border-line-subtle bg-canvas px-3 py-2 flex items-start gap-2 text-[11.5px] leading-snug text-fg-secondary">
              <Info className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5" />
              <span>{t("updates.mobileApp.sha256VerifyHint")}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
