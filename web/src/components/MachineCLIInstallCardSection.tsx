import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  CLIDescriptorView,
  CLIInstallJobSnapshot,
  MachineCLIItemStatus,
  MachineProxySummary,
} from "@hydra/protocol";
import type { AccountsSubTab } from "./accounts/AccountsSettingsSection.js";
import { getCLIVisualMeta } from "../cli/registry.js";
import {
  formatCLIVersionBadge,
  getCLIInstallOrigin,
  getCLIInstallOriginI18nKey,
  getCLIShadowedWarning,
  isAutoManagedCLIStrategy,
  sanitizeSafeHttpsUrl,
  type ExtendedMachineCLIItemStatus,
} from "./machineCliHelpers.js";
import { useTranslation } from "../i18n/index.js";

export interface MachineCLIInstallCardSectionProps {
  cli: string;
  descriptor?: CLIDescriptorView | null;
  cliItem?: MachineCLIItemStatus;
  proxy?: MachineProxySummary;
  job: CLIInstallJobSnapshot | null;
  otherJobRunning: boolean;
  isReadOnly: boolean;
  savingConfig: boolean;
  startingInstall: boolean;
  cancellingJob: boolean;
  quickEnabling: boolean;
  showEnableCta: boolean;
  onStartInstall: (cli: string, action: "install" | "update", useProxy?: boolean) => void;
  onRequestMajorUpdate?: (cliItem: MachineCLIItemStatus, useProxy?: boolean) => void;
  onCancelInstall: (jobId?: string) => void;
  onRedetect: () => void;
  onQuickEnable: (cli: string, job: CLIInstallJobSnapshot) => void;
  onOpenAccountsTab?: (subtab?: AccountsSubTab) => void;
}

export function MachineCLIInstallCardSection({
  cli,
  descriptor,
  cliItem,
  proxy,
  job,
  otherJobRunning,
  isReadOnly,
  savingConfig,
  startingInstall,
  cancellingJob,
  quickEnabling,
  showEnableCta,
  onStartInstall,
  onRequestMajorUpdate,
  onCancelInstall,
  onRedetect,
  onQuickEnable,
  onOpenAccountsTab,
}: MachineCLIInstallCardSectionProps) {
  const { t } = useTranslation();
  const proxyConfigured = proxy?.mode === "proxy" && Boolean(proxy.proxy_url_redacted);

  const [useMachineProxy, setUseMachineProxy] = useState(true);
  const [guidedProxyMode, setGuidedProxyMode] = useState<"proxy" | "direct">("proxy");
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [logExpanded, setLogExpanded] = useState<boolean>(() =>
    Boolean(job && (job.status === "running" || job.status === "failed"))
  );

  const lastJobIdRef = useRef<string | null>(job?.job_id ?? null);
  const lastJobStatusRef = useRef<string | null>(job?.status ?? null);
  const logOutputRef = useRef<HTMLPreElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const nextId = job?.job_id ?? null;
    const nextStatus = job?.status ?? null;
    if (
      nextId &&
      (nextId !== lastJobIdRef.current ||
        (nextStatus !== lastJobStatusRef.current &&
          (nextStatus === "running" || nextStatus === "failed")))
    ) {
      if (nextStatus === "running" || nextStatus === "failed") {
        setLogExpanded(true);
      }
    }
    lastJobIdRef.current = nextId;
    lastJobStatusRef.current = nextStatus;
  }, [job?.job_id, job?.status]);

  useEffect(() => {
    if (!logExpanded || !logOutputRef.current) return;
    logOutputRef.current.scrollTop = logOutputRef.current.scrollHeight;
  }, [job?.log_tail, logExpanded]);

  if (!cliItem && !job) {
    return null;
  }

  const extCliItem = cliItem as ExtendedMachineCLIItemStatus | undefined;
  const strategy = extCliItem?.install_strategy;
  const isRunningThis = job?.status === "running";
  const canAutoManage = isAutoManagedCLIStrategy(strategy);
  const isGuided = strategy === "guided_copy";
  const origin = getCLIInstallOrigin(extCliItem);
  const originKey = getCLIInstallOriginI18nKey(origin);
  const showOriginBadge =
    Boolean(originKey) &&
    !(strategy === "auto_native" && origin === "native_installer") &&
    !(strategy === "auto_package" && cliItem?.package_manager === origin);
  const shadowedWarning = getCLIShadowedWarning(extCliItem);
  const hasGuidedProxy = Boolean(cliItem?.guided_command_with_proxy);
  const safePrereqDocsUrl = sanitizeSafeHttpsUrl(cliItem?.install_prereq_docs_url);
  const safeDocsUrl = sanitizeSafeHttpsUrl(cliItem?.docs_url);
  const activeGuidedCmd =
    hasGuidedProxy && guidedProxyMode === "proxy"
      ? cliItem?.guided_command_with_proxy ?? ""
      : cliItem?.guided_command ?? "";

  const handleCopyCommand = async () => {
    if (!activeGuidedCmd) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(activeGuidedCmd);
      }
      setCopiedCmd(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const installDisabled =
    isReadOnly || savingConfig || startingInstall || isRunningThis || otherJobRunning;

  const jobStatusMeta = (() => {
    if (!job) return null;
    switch (job.status) {
      case "running":
        return {
          label:
            job.action === "update"
              ? t("machineConfig.cliJobStatusUpdating")
              : t("machineConfig.cliJobStatusInstalling"),
          className: "border-info-line bg-info-subtle text-info",
          icon: <Loader2 className="h-3 w-3 animate-spin shrink-0" />,
        };
      case "succeeded":
        return {
          label: t("machineConfig.cliJobStatusSucceeded"),
          className: "border-success-line bg-success-subtle text-success",
          icon: <CheckCircle2 className="h-3 w-3 shrink-0" />,
        };
      case "cancelled":
        return {
          label: t("machineConfig.cliJobStatusCancelled"),
          className: "border-line bg-hover text-fg-muted",
          icon: <XCircle className="h-3 w-3 shrink-0" />,
        };
      default:
        return {
          label: t("machineConfig.cliJobStatusFailed"),
          className: "border-danger-line bg-danger-subtle text-danger",
          icon: <AlertTriangle className="h-3 w-3 shrink-0" />,
        };
    }
  })();

  const jobVersionBadge = formatCLIVersionBadge(job?.version || cliItem?.version);

  return (
    <div
      data-testid={`cli-install-section-${cli}`}
      className="border-t border-line-subtle pt-2.5 space-y-2 min-w-0"
    >
      {/* Shadowed binary / PATH conflict warning */}
      {shadowedWarning && (
        <div
          data-testid={`cli-shadowed-warning-${cli}`}
          className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-[10.5px] text-warning flex items-start gap-1.5"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="break-words leading-snug">
            <strong className="font-semibold">
              {t("machineConfig.cliShadowedWarningLabel")}
            </strong>{" "}
            {shadowedWarning}
          </span>
        </div>
      )}

      {/* Strategy-specific action controls */}
      {canAutoManage && cliItem && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <button
                type="button"
                data-testid={`cli-install-btn-${cli}`}
                disabled={installDisabled}
                title={
                  otherJobRunning
                    ? t("machineConfig.cliAnotherInstallRunning")
                    : isReadOnly
                      ? t("machineConfig.readOnlyHint")
                      : undefined
                }
                onClick={() => {
                  const proxyArg = proxyConfigured ? useMachineProxy : undefined;
                  if (
                    cliItem.installed &&
                    cliItem.update_available &&
                    cliItem.update_bump_kind === "major" &&
                    onRequestMajorUpdate
                  ) {
                    onRequestMajorUpdate(cliItem, proxyArg);
                    return;
                  }
                  onStartInstall(cli, cliItem.installed ? "update" : "install", proxyArg);
                }}
                className={`h-7 inline-flex items-center gap-1.5 rounded-lg border hover:opacity-90 disabled:opacity-40 px-2.5 text-[11px] font-medium transition ${
                  cliItem.installed && cliItem.update_available
                    ? cliItem.update_bump_kind === "major"
                      ? "border-warning-line bg-warning-subtle text-warning font-semibold"
                      : "border-transparent bg-accent text-accent-fg font-semibold"
                    : "border-accent-line bg-accent-subtle text-accent-text"
                }`}
              >
                {isRunningThis ? (
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                ) : cliItem.installed && cliItem.update_available ? (
                  <ArrowUpCircle className="h-3 w-3 shrink-0" />
                ) : (
                  <Download className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {cliItem.installed
                    ? t("machineConfig.cliUpdateBtn")
                    : t("machineConfig.cliInstallBtn")}
                </span>
              </button>

              {strategy === "auto_native" ? (
                <span
                  data-testid={`cli-install-source-${cli}`}
                  className="text-[10px] font-mono text-fg-muted"
                >
                  {t("machineConfig.cliViaNativeUpdater")}
                </span>
              ) : cliItem.package_manager ? (
                <span
                  data-testid={`cli-install-source-${cli}`}
                  className="text-[10px] font-mono text-fg-muted"
                >
                  {t("machineConfig.cliViaPkgMgr", { pm: cliItem.package_manager })}
                </span>
              ) : null}

              {showOriginBadge && originKey && (
                <span
                  data-testid={`cli-install-origin-${cli}`}
                  className="rounded border border-line-subtle bg-canvas px-1.5 py-0.5 text-[10px] text-fg-secondary shrink-0"
                >
                  {t(originKey)}
                </span>
              )}
            </div>

            {proxyConfigured && (
              <label className="inline-flex items-center gap-1.5 text-[10.5px] text-fg-secondary cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  data-testid={`cli-install-use-proxy-${cli}`}
                  checked={useMachineProxy}
                  disabled={installDisabled}
                  onChange={(e) => setUseMachineProxy(e.target.checked)}
                  className="h-3 w-3 rounded border-line-strong bg-input accent-accent"
                />
                <span>{t("machineConfig.cliInstallViaProxy")}</span>
              </label>
            )}
          </div>

          {otherJobRunning && (
            <p className="text-[10px] text-fg-muted">
              {t("machineConfig.cliAnotherInstallRunning")}
            </p>
          )}

          {cliItem.update_check_status === "error" && cliItem.update_check_error && (
            <p
              data-testid={`cli-update-check-error-${cli}`}
              className="text-[10px] text-fg-muted break-words"
            >
              {t("machineConfig.cliUpdateCheckError", {
                error: cliItem.update_check_error,
              })}
            </p>
          )}
        </div>
      )}

      {isGuided && cliItem && (
        <div data-testid={`cli-guided-section-${cli}`} className="space-y-2 min-w-0">
          {showOriginBadge && originKey && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                data-testid={`cli-install-origin-${cli}`}
                className="rounded border border-line-subtle bg-canvas px-1.5 py-0.5 text-[10px] text-fg-secondary shrink-0"
              >
                {t(originKey)}
              </span>
            </div>
          )}
          {cliItem.install_prereq_missing ? (
            <div
              data-testid={`cli-prereq-missing-${cli}`}
              className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-[10.5px] text-warning flex flex-wrap items-center justify-between gap-1.5"
            >
              <span className="break-words">
                {cliItem.install_prereq_missing === "node20"
                  ? t("machineConfig.cliPrereqMissingNode20")
                  : cliItem.install_prereq_hint ||
                    t("machineConfig.cliPrereqMissingFallback", {
                      tool: cliItem.install_prereq_missing,
                    })}
              </span>
              {safePrereqDocsUrl && (
                <a
                  href={safePrereqDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid={`cli-prereq-docs-link-${cli}`}
                  className="inline-flex items-center gap-0.5 font-medium underline shrink-0"
                >
                  <span>{t("machineConfig.cliPrereqDocsLink")}</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              )}
            </div>
          ) : (
            <p className="text-[10.5px] text-fg-muted leading-snug">
              {t("machineConfig.cliGuidedDesc")}
            </p>
          )}

          {activeGuidedCmd && (
            <div className="space-y-1.5 min-w-0">
              {hasGuidedProxy && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-testid={`cli-guided-mode-proxy-${cli}`}
                    onClick={() => setGuidedProxyMode("proxy")}
                    className={`h-5 rounded px-1.5 text-[10px] font-medium border transition ${
                      guidedProxyMode === "proxy"
                        ? "border-info-line bg-info-subtle text-info"
                        : "border-line-subtle bg-canvas text-fg-muted hover:text-fg"
                    }`}
                  >
                    {t("machineConfig.cliGuidedWithProxy")}
                  </button>
                  <button
                    type="button"
                    data-testid={`cli-guided-mode-direct-${cli}`}
                    onClick={() => setGuidedProxyMode("direct")}
                    className={`h-5 rounded px-1.5 text-[10px] font-medium border transition ${
                      guidedProxyMode === "direct"
                        ? "border-line bg-elevated text-fg"
                        : "border-line-subtle bg-canvas text-fg-muted hover:text-fg"
                    }`}
                  >
                    {t("machineConfig.cliGuidedDirect")}
                  </button>
                </div>
              )}

              <pre
                data-testid={`cli-guided-cmd-${cli}`}
                className="rounded-lg border border-line bg-canvas px-2.5 py-1.5 font-mono text-[10.5px] text-fg whitespace-pre-wrap break-all leading-relaxed overflow-x-hidden"
              >
                {activeGuidedCmd}
              </pre>

              {hasGuidedProxy &&
                guidedProxyMode === "proxy" &&
                proxy?.has_proxy_credentials && (
                  <p className="text-[10px] text-fg-muted leading-snug">
                    {t("machineConfig.cliGuidedProxyCredHint")}
                  </p>
                )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {activeGuidedCmd && (
              <button
                type="button"
                data-testid={`cli-copy-cmd-btn-${cli}`}
                onClick={() => void handleCopyCommand()}
                className="h-6.5 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition"
              >
                {copiedCmd ? (
                  <Check className="h-3 w-3 text-success shrink-0" />
                ) : (
                  <Copy className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {copiedCmd ? t("machineConfig.cliCopiedBtn") : t("machineConfig.cliCopyCmdBtn")}
                </span>
              </button>
            )}

            {safeDocsUrl && (
              <a
                href={safeDocsUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`cli-docs-link-${cli}`}
                className="h-6.5 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition"
              >
                <ExternalLink className="h-3 w-3 shrink-0" />
                <span>{t("machineConfig.cliDocsBtn")}</span>
              </a>
            )}

            <button
              type="button"
              data-testid={`cli-redetect-btn-${cli}`}
              onClick={onRedetect}
              className="h-6.5 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition"
            >
              <RefreshCw className="h-3 w-3 shrink-0" />
              <span>{t("machineConfig.cliRedetectBtn")}</span>
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Streaming Install Log Panel */}
      {job && jobStatusMeta && (
        <div
          data-testid={`cli-install-log-panel-${cli}`}
          className="rounded-lg border border-line bg-canvas overflow-hidden min-w-0"
        >
          <div className="px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-1.5 border-b border-line-subtle bg-surface-subtle">
            <button
              type="button"
              data-testid={`cli-install-log-toggle-${cli}`}
              aria-expanded={logExpanded}
              onClick={() => setLogExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 min-w-0 text-left"
            >
              {logExpanded ? (
                <ChevronDown className="h-3 w-3 text-fg-muted shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 text-fg-muted shrink-0" />
              )}
              <span
                data-testid={`cli-install-status-${cli}`}
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.25 text-[10px] font-medium ${jobStatusMeta.className}`}
              >
                {jobStatusMeta.icon}
                <span>{jobStatusMeta.label}</span>
              </span>
              {job.used_proxy && (
                <span className="rounded border border-info-line bg-info-subtle px-1 py-0.25 text-[9.5px] text-info">
                  {t("machineConfig.cliInstallViaProxy")}
                </span>
              )}
            </button>

            {isRunningThis && (
              <button
                type="button"
                data-testid={`cli-install-cancel-btn-${cli}`}
                disabled={isReadOnly || cancellingJob}
                onClick={() => onCancelInstall(job.job_id)}
                className="h-6 inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2 text-[10.5px] font-medium text-danger transition shrink-0"
              >
                <Square className="h-2.5 w-2.5 shrink-0" />
                <span>
                  {cancellingJob ? t("machineConfig.cliCancellingBtn") : t("common.cancel")}
                </span>
              </button>
            )}
          </div>

          {logExpanded && (
            <div className="p-2.5 space-y-1.5 min-w-0">
              {job.log_truncated && (
                <div
                  data-testid={`cli-install-log-truncated-${cli}`}
                  className="text-[10px] text-warning flex items-center gap-1"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>{t("machineConfig.cliLogTruncated")}</span>
                </div>
              )}

              <pre
                ref={logOutputRef}
                data-testid={`cli-install-log-output-${cli}`}
                className="max-h-48 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-fg-secondary"
              >
                {job.log_tail?.trim()
                  ? job.log_tail
                  : isRunningThis
                    ? t("machineConfig.cliLogWaiting")
                    : t("machineConfig.cliLogEmpty")}
              </pre>

              {job.error && (
                <div
                  role="alert"
                  data-testid={`cli-install-job-error-${cli}`}
                  className="rounded-md border border-danger-line bg-danger-subtle px-2 py-1 text-[10.5px] font-mono text-danger break-words"
                >
                  {job.error}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Post-Install Seamless Guide Banner */}
      {job?.status === "succeeded" && (
        <div
          data-testid={`cli-install-next-steps-${cli}`}
          className="rounded-lg border border-success-line bg-success-subtle px-2.5 py-2 space-y-2"
        >
          <div className="flex items-start gap-1.5 text-[11px] text-success">
            <Terminal className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span className="leading-snug break-words">
              {jobVersionBadge
                ? t("machineConfig.cliPostInstallReadyVersion", {
                    version: jobVersionBadge,
                  })
                : t("machineConfig.cliPostInstallReady")}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {showEnableCta && (
              <button
                type="button"
                data-testid={`cli-post-install-enable-${cli}`}
                disabled={isReadOnly || quickEnabling || savingConfig}
                onClick={() => onQuickEnable(cli, job)}
                className="h-7 inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-[11px] font-semibold text-accent-fg transition"
              >
                {quickEnabling ? (
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {quickEnabling
                    ? t("machineConfig.cliEnablingBtn")
                    : t("machineConfig.cliPostInstallEnableBtn")}
                </span>
              </button>
            )}

            {onOpenAccountsTab && (
              <button
                type="button"
                data-testid={`cli-post-install-signin-${cli}`}
                onClick={() => {
                  if (cli === "claude") {
                    onOpenAccountsTab("claude_providers");
                    return;
                  }
                  const meta = getCLIVisualMeta(cli, descriptor);
                  onOpenAccountsTab(
                    meta.supportsOAuthAccount
                      ? "oauth"
                      : meta.apiKeyEnvs.length > 0 || meta.authModes.includes("api_key")
                        ? "api_keys"
                        : "oauth"
                  );
                }}
                className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2.5 text-[11px] font-medium text-fg transition"
              >
                <KeyRound className="h-3 w-3 shrink-0" />
                <span>{t("machineConfig.cliPostInstallSignInBtn")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
