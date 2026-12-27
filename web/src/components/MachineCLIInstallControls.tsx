import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Globe,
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
  GetMachineCLIStatusResponse,
  MachineAPIKeyItem,
  MachineCLIItemStatus,
  MachineProxySummary,
} from "@hydra/protocol";
import type { AccountsSubTab } from "./accounts/AccountsSettingsSection.js";
import { getCLIVisualMeta } from "../cli/registry.js";
import {
  formatCLIVersionBadge,
  sanitizeSafeHttpsUrl,
} from "./machineCliHelpers.js";
import { useTranslation } from "../i18n/index.js";

export interface MachineCLIEnvSummaryBarProps {
  cliStatus: GetMachineCLIStatusResponse;
  onOpenGeneralTab?: () => void;
}

export function MachineCLIEnvSummaryBar({
  cliStatus,
  onOpenGeneralTab,
}: MachineCLIEnvSummaryBarProps) {
  const { t } = useTranslation();
  const node = cliStatus.prereqs?.node;
  const npm = cliStatus.prereqs?.npm;
  const uv = cliStatus.prereqs?.uv;
  const proxy = cliStatus.proxy;
  const isProxy = proxy?.mode === "proxy" && Boolean(proxy.proxy_url_redacted);

  const prereqItems: Array<{ key: "node" | "npm" | "uv"; status: typeof npm }> = [];
  if (node !== undefined) {
    prereqItems.push({ key: "node", status: node });
  }
  prereqItems.push({ key: "npm", status: npm }, { key: "uv", status: uv });

  return (
    <div
      data-testid="cli-env-summary-bar"
      className="rounded-xl border border-line-subtle bg-surface-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <span className="text-fg-muted font-medium shrink-0">
          {t("machineConfig.cliEnvPrereqsLabel")}
        </span>
        {prereqItems.map(({ key, status }) => {
          const available = Boolean(status?.available);
          const ver = formatCLIVersionBadge(status?.version);
          const title = available
            ? [status?.path, status?.version].filter(Boolean).join(" · ")
            : t("machineConfig.cliEnvPrereqMissingTitle", { tool: key });
          return (
            <span
              key={key}
              data-testid={`cli-prereq-badge-${key}`}
              title={title}
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] ${
                available
                  ? "border-success-line bg-success-subtle text-success"
                  : "border-line bg-hover text-fg-muted"
              }`}
            >
              {available ? (
                <Check className="h-2.5 w-2.5 shrink-0" />
              ) : (
                <XCircle className="h-2.5 w-2.5 shrink-0" />
              )}
              <span>{key}</span>
              {available && ver && (
                <span className="opacity-80">{ver}</span>
              )}
            </span>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <span
          data-testid="cli-env-proxy-badge"
          title={
            isProxy
              ? proxy.proxy_url_redacted
              : t("machineConfig.cliEnvDirectLabel")
          }
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 max-w-[220px] min-w-0 ${
            isProxy
              ? "border-info-line bg-info-subtle text-info"
              : "border-line-subtle bg-canvas text-fg-secondary"
          }`}
        >
          <Globe className="h-3 w-3 shrink-0" />
          <span className="truncate font-mono text-[10.5px]">
            {isProxy
              ? t("machineConfig.cliEnvProxyLabel", {
                  url: proxy.proxy_url_redacted ?? "",
                })
              : t("machineConfig.cliEnvDirectLabel")}
          </span>
        </span>

        {onOpenGeneralTab && (
          <button
            type="button"
            data-testid="cli-env-configure-proxy-btn"
            onClick={onOpenGeneralTab}
            className="text-[10.5px] font-medium text-accent-text hover:underline shrink-0"
          >
            {t("machineConfig.cliEnvConfigureProxy")}
          </button>
        )}
      </div>
    </div>
  );
}

export interface MachineCLIAuthHintRowProps {
  cli: string;
  descriptor?: CLIDescriptorView | null;
  apiKeys?: ReadonlyArray<MachineAPIKeyItem> | null;
  activeClaudeProviderName?: string | null;
  onOpenAccountsTab?: (subtab?: AccountsSubTab) => void;
}

export function MachineCLIAuthHintRow({
  cli,
  descriptor,
  apiKeys,
  activeClaudeProviderName,
  onOpenAccountsTab,
}: MachineCLIAuthHintRowProps) {
  const { t } = useTranslation();
  const meta = getCLIVisualMeta(cli, descriptor);
  const supportsApiKey =
    meta.apiKeyEnvs.length > 0 || meta.authModes.includes("api_key");
  const supportsOAuth = meta.supportsOAuthAccount;
  const isClaude = cli === "claude";
  if (!supportsApiKey && !supportsOAuth && !isClaude) return null;

  const hasReadyApiKey =
    supportsApiKey &&
    Array.isArray(apiKeys) &&
    apiKeys.some(
      (k) =>
        (k.source === "hydra_secret" || k.source === "host_env") &&
        (meta.apiKeyEnvs.includes(k.env_key) || k.consumers.includes(cli))
    );

  const claudeProviderDisplay =
    activeClaudeProviderName?.trim() || t("machineConfig.cliAuthClaudeOfficial");

  return (
    <div
      data-testid={`cli-auth-hint-${cli}`}
      className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-line-subtle bg-canvas px-2.5 py-1.5 text-[10.5px]"
    >
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <KeyRound className="h-3 w-3 text-fg-muted shrink-0" />
        {isClaude ? (
          <span
            data-testid="cli-auth-claude-provider"
            className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.25 text-[10px] font-medium text-amber-700 dark:text-amber-300"
          >
            <span>
              {t("machineConfig.cliAuthClaudeProvider", {
                provider: claudeProviderDisplay,
              })}
            </span>
          </span>
        ) : hasReadyApiKey ? (
          <span
            data-testid={`cli-auth-api-key-ready-${cli}`}
            className="inline-flex items-center gap-1 rounded border border-success-line bg-success-subtle px-1.5 py-0.25 text-[10px] font-medium text-success"
          >
            <Check className="h-2.5 w-2.5 shrink-0" />
            <span>{t("machineConfig.cliAuthApiKeyReady")}</span>
          </span>
        ) : supportsOAuth ? (
          <span className="text-fg-secondary">{t("machineConfig.cliAuthOAuthLabel")}</span>
        ) : cli === "opencode" ? (
          <span className="text-fg-muted">{t("machineConfig.cliAuthOpencodeHint")}</span>
        ) : cli === "qwen-code" ? (
          <span className="text-fg-muted">{t("machineConfig.cliAuthQwenHint")}</span>
        ) : (
          <span className="text-fg-muted">{t("machineConfig.cliAuthApiKeySupported")}</span>
        )}
      </div>

      {onOpenAccountsTab && (
        <div className="flex items-center gap-2 shrink-0">
          {isClaude ? (
            <button
              type="button"
              data-testid="cli-auth-open-claude-providers"
              onClick={() => onOpenAccountsTab("claude_providers")}
              className="text-[10.5px] font-medium text-accent-text hover:underline"
            >
              {t("machineConfig.cliAuthOpenClaudeProvidersBtn")}
            </button>
          ) : (
            <>
              {supportsOAuth && (
                <button
                  type="button"
                  data-testid={`cli-auth-open-oauth-${cli}`}
                  onClick={() => onOpenAccountsTab("oauth")}
                  className="text-[10.5px] font-medium text-accent-text hover:underline"
                >
                  {t("machineConfig.cliAuthOpenOAuthBtn")}
                </button>
              )}
              {supportsApiKey && (
                <button
                  type="button"
                  data-testid={`cli-auth-open-api-keys-${cli}`}
                  onClick={() => onOpenAccountsTab("api_keys")}
                  className="text-[10.5px] font-medium text-accent-text hover:underline"
                >
                  {t("machineConfig.cliAuthOpenApiKeysBtn")}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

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

  const isRunningThis = job?.status === "running";
  const canAutoPackage = cliItem?.install_strategy === "auto_package";
  const isGuided = cliItem?.install_strategy === "guided_copy";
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
      {/* Strategy-specific action controls */}
      {canAutoPackage && cliItem && (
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
                onClick={() =>
                  onStartInstall(
                    cli,
                    cliItem.installed ? "update" : "install",
                    proxyConfigured ? useMachineProxy : undefined
                  )
                }
                className="h-7 inline-flex items-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 disabled:opacity-40 px-2.5 text-[11px] font-medium text-accent-text transition"
              >
                {isRunningThis ? (
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                ) : (
                  <Download className="h-3 w-3 shrink-0" />
                )}
                <span>
                  {cliItem.installed
                    ? t("machineConfig.cliUpdateBtn")
                    : t("machineConfig.cliInstallBtn")}
                </span>
              </button>

              {cliItem.package_manager && (
                <span className="text-[10px] font-mono text-fg-muted">
                  {t("machineConfig.cliViaPkgMgr", { pm: cliItem.package_manager })}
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
        </div>
      )}

      {isGuided && cliItem && (
        <div
          data-testid={`cli-guided-section-${cli}`}
          className="space-y-2 min-w-0"
        >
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
                  {copiedCmd
                    ? t("machineConfig.cliCopiedBtn")
                    : t("machineConfig.cliCopyCmdBtn")}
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
                  {cancellingJob
                    ? t("machineConfig.cliCancellingBtn")
                    : t("common.cancel")}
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
