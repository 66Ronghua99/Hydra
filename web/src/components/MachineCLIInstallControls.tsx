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
  Globe,
  KeyRound,
  Loader2,
  RefreshCw,
  Square,
  Terminal,
  X,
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
  computeRelativeUpdateCheckPart,
  countSafeUpdateAllCLIs,
  countSkippedMajorUpdates,
  countUpdateAvailableCLIs,
  formatCLIVersionBadge,
  sanitizeSafeHttpsUrl,
  type BatchCLIUpdateState,
} from "./machineCliHelpers.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

export function formatRelativeUpdateCheckLabel(
  unixSec: number | undefined,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  nowMs?: number
): string {
  const part = computeRelativeUpdateCheckPart(unixSec, nowMs);
  switch (part.kind) {
    case "none":
      return "";
    case "just_now":
      return t("updates.codingClis.relJustNow");
    case "minutes":
      return t("updates.codingClis.relMinutesAgo", { count: part.count });
    case "hours":
      return t("updates.codingClis.relHoursAgo", { count: part.count });
    case "days":
      return t("updates.codingClis.relDaysAgo", { count: part.count });
  }
}

export interface BatchCLIUpdateBannerProps {
  batchUpdate: BatchCLIUpdateState;
  cancelling?: boolean;
  onCancel: () => void;
  onDismiss: () => void;
  testIdPrefix?: string;
}

export function BatchCLIUpdateBanner({
  batchUpdate,
  cancelling = false,
  onCancel,
  onDismiss,
  testIdPrefix = "cli-batch",
}: BatchCLIUpdateBannerProps) {
  const { t } = useTranslation();

  if (batchUpdate.running) {
    return (
      <div
        role="status"
        data-testid={`${testIdPrefix}-update-bar`}
        className="rounded-lg border border-info-line bg-info-subtle px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-info"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          <span className="truncate font-medium">
            {t("machineConfig.cliBatchUpdating", {
              current: Math.min(batchUpdate.currentIndex + 1, batchUpdate.total),
              total: batchUpdate.total,
              cli: batchUpdate.currentCli ?? "",
            })}
          </span>
        </div>
        <button
          type="button"
          data-testid={`${testIdPrefix}-cancel-btn`}
          disabled={cancelling}
          onClick={onCancel}
          className="h-6 inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2 text-[10.5px] font-medium text-danger transition shrink-0"
        >
          <Square className="h-2.5 w-2.5 shrink-0" />
          <span>
            {cancelling ? t("machineConfig.cliCancellingBtn") : t("common.cancel")}
          </span>
        </button>
      </div>
    );
  }

  const succeededCount = batchUpdate.succeeded.length;
  const failedCount = batchUpdate.failed.length;
  const summaryText = batchUpdate.cancelled
    ? t("machineConfig.cliBatchSummaryCancelled", { succeeded: succeededCount })
    : failedCount > 0 && succeededCount > 0
      ? t("machineConfig.cliBatchSummaryMixed", {
          succeeded: succeededCount,
          failed: failedCount,
        })
      : failedCount > 0
        ? t("machineConfig.cliBatchSummaryFailed", { failed: failedCount })
        : t("machineConfig.cliBatchSummarySuccess", { count: succeededCount });

  const toneClass =
    failedCount > 0
      ? "border-warning-line bg-warning-subtle text-warning"
      : batchUpdate.cancelled
        ? "border-line bg-hover text-fg-secondary"
        : "border-success-line bg-success-subtle text-success";

  return (
    <div
      role="status"
      data-testid={`${testIdPrefix}-update-bar`}
      className={`rounded-lg border px-2.5 py-1.5 space-y-1 text-[11px] ${toneClass}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 font-medium">
          {failedCount > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="truncate">{summaryText}</span>
        </div>
        <button
          type="button"
          data-testid={`${testIdPrefix}-dismiss-btn`}
          aria-label={t("common.close")}
          onClick={onDismiss}
          className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-black/10 dark:hover:bg-white/10 transition shrink-0"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
      {failedCount > 0 && (
        <ul className="space-y-0.5 text-[10.5px] font-mono opacity-90">
          {batchUpdate.failed.map((f) => (
            <li key={f.cli} className="break-words">
              {t("machineConfig.cliBatchFailedDetail", {
                cli: f.cli,
                error: f.error,
              })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface MajorCLIUpdateConfirmDialogProps {
  open: boolean;
  cliItem: MachineCLIItemStatus | null;
  cliDisplayName?: string;
  submitting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function MajorCLIUpdateConfirmDialog({
  open,
  cliItem,
  cliDisplayName,
  submitting = false,
  onCancel,
  onConfirm,
}: MajorCLIUpdateConfirmDialogProps) {
  const { t } = useTranslation();

  useEffect(() => {
    if (!open || submitting || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, submitting, onCancel]);

  if (!open || !cliItem) return null;

  const label = cliDisplayName || getCLIVisualMeta(cliItem.cli).displayName;
  const currentVer = formatCLIVersionBadge(cliItem.version) || cliItem.version || "?";
  const latestVer = formatCLIVersionBadge(cliItem.latest_version) || cliItem.latest_version || "?";

  return (
    <div
      data-testid="cli-major-update-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/70 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        data-testid="cli-major-update-confirm"
        className="w-full max-w-md rounded-2xl border border-warning-line bg-surface p-5 shadow-2xl space-y-3"
      >
        <div className="flex items-start gap-2.5">
          <div className="h-8 w-8 rounded-lg border border-warning-line bg-warning-subtle text-warning flex items-center justify-center shrink-0">
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h4 className="text-sm font-semibold text-fg">
                {t("machineConfig.cliMajorConfirmTitle", { cli: label })}
              </h4>
              <span className="rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning">
                {t("machineConfig.cliMajorBadge")}
              </span>
            </div>
            <p className="text-xs text-fg-secondary leading-relaxed break-words">
              {t("machineConfig.cliMajorConfirmDesc", {
                cli: label,
                current: currentVer,
                latest: latestVer,
              })}
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="cli-major-update-cancel-btn"
            disabled={submitting}
            onClick={onCancel}
            className="h-8 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-3 text-xs font-medium text-fg-secondary transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="cli-major-update-confirm-btn"
            disabled={submitting}
            onClick={onConfirm}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-warning-line bg-warning-subtle hover:opacity-90 disabled:opacity-40 px-3.5 text-xs font-semibold text-warning transition"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t("machineConfig.cliMajorConfirmBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export interface MachineCLIEnvSummaryBarProps {
  cliStatus: GetMachineCLIStatusResponse;
  isReadOnly?: boolean;
  checkingUpdates?: boolean;
  startingInstall?: boolean;
  cancellingJob?: boolean;
  batchUpdate?: BatchCLIUpdateState | null;
  onCheckUpdates?: () => void;
  onStartBatchUpdateAll?: () => void;
  onCancelBatchUpdate?: () => void;
  onDismissBatchUpdate?: () => void;
  onOpenGeneralTab?: () => void;
}

export function MachineCLIEnvSummaryBar({
  cliStatus,
  isReadOnly = false,
  checkingUpdates = false,
  startingInstall = false,
  cancellingJob = false,
  batchUpdate = null,
  onCheckUpdates,
  onStartBatchUpdateAll,
  onCancelBatchUpdate,
  onDismissBatchUpdate,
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

  const updateAvailableCount = countUpdateAvailableCLIs(cliStatus);
  const safeUpdateCount = countSafeUpdateAllCLIs(cliStatus);
  const skippedMajorCount = countSkippedMajorUpdates(cliStatus.clis);
  const hasActiveJob = cliStatus.active_job?.status === "running";
  const batchRunning = Boolean(batchUpdate?.running);
  const relChecked = formatRelativeUpdateCheckLabel(cliStatus.updates_checked_at, t);

  return (
    <div
      data-testid="cli-env-summary-bar"
      className="rounded-xl border border-line-subtle bg-surface-subtle px-3 py-2 space-y-2 text-[11px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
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

          {onCheckUpdates && (
            <button
              type="button"
              data-testid="cli-check-updates-btn"
              disabled={checkingUpdates}
              title={
                relChecked
                  ? t("machineConfig.cliUpdatesLastChecked", { when: relChecked })
                  : t("machineConfig.cliCheckUpdatesBtn")
              }
              onClick={onCheckUpdates}
              className="h-6.5 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
            >
              <RefreshCw
                className={`h-3 w-3 shrink-0 ${checkingUpdates ? "animate-spin" : ""}`}
              />
              <span>
                {checkingUpdates
                  ? t("machineConfig.cliCheckingUpdatesBtn")
                  : t("machineConfig.cliCheckUpdatesBtn")}
              </span>
            </button>
          )}
        </div>
      </div>

      {(updateAvailableCount > 0 || relChecked) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-1.5">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {updateAvailableCount > 0 && (
              <span
                data-testid="cli-updates-count-badge"
                className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-info"
              >
                <ArrowUpCircle className="h-3 w-3 shrink-0" />
                <span>
                  {updateAvailableCount === 1
                    ? t("machineConfig.cliUpdatesCountOne")
                    : t("machineConfig.cliUpdatesCountMany", {
                        count: updateAvailableCount,
                      })}
                </span>
              </span>
            )}

            {skippedMajorCount > 0 && (
              <span
                data-testid="cli-skipped-major-hint"
                title={t("machineConfig.cliSkippedMajorTitle")}
                className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-warning"
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span>
                  {skippedMajorCount === 1
                    ? t("machineConfig.cliSkippedMajorOne")
                    : t("machineConfig.cliSkippedMajorMany", {
                        count: skippedMajorCount,
                      })}
                </span>
              </span>
            )}

            {relChecked && (
              <span
                data-testid="cli-updates-last-checked"
                className="text-[10px] text-fg-muted"
              >
                {t("machineConfig.cliUpdatesLastChecked", { when: relChecked })}
              </span>
            )}
          </div>

          {updateAvailableCount > 0 && onStartBatchUpdateAll && (
            <button
              type="button"
              data-testid="cli-update-all-btn"
              disabled={
                safeUpdateCount === 0 ||
                isReadOnly ||
                batchRunning ||
                hasActiveJob ||
                startingInstall
              }
              title={
                isReadOnly
                  ? t("machineConfig.readOnlyHint")
                  : safeUpdateCount === 0
                    ? t("machineConfig.cliUpdateAllDisabledMajorOnly")
                    : undefined
              }
              onClick={onStartBatchUpdateAll}
              className="h-6.5 inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-[10.5px] font-semibold text-accent-fg transition shrink-0"
            >
              <ArrowUpCircle className="h-3 w-3 shrink-0" />
              <span>
                {t("machineConfig.cliUpdateAllBtn", { count: safeUpdateCount })}
              </span>
            </button>
          )}
        </div>
      )}

      {batchUpdate && onCancelBatchUpdate && onDismissBatchUpdate && (
        <BatchCLIUpdateBanner
          batchUpdate={batchUpdate}
          cancelling={cancellingJob}
          onCancel={onCancelBatchUpdate}
          onDismiss={onDismissBatchUpdate}
        />
      )}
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
                  onStartInstall(
                    cli,
                    cliItem.installed ? "update" : "install",
                    proxyArg
                  );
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
