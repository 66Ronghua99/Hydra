import React from "react";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Globe,
  KeyRound,
  RefreshCw,
  XCircle,
} from "lucide-react";
import type {
  CLIDescriptorView,
  GetMachineCLIStatusResponse,
  MachineAPIKeyItem,
} from "@hydra/protocol";
import type { AccountsSubTab } from "./accounts/AccountsSettingsSection.js";
import { getCLIVisualMeta } from "../cli/registry.js";
import {
  BatchCLIUpdateBanner,
  formatRelativeUpdateCheckLabel,
} from "./MachineCLIUpdateDialogs.js";
import {
  countSafeUpdateAllCLIs,
  countSkippedMajorUpdates,
  countUpdateAvailableCLIs,
  formatCLIVersionBadge,
  type BatchCLIUpdateState,
} from "./machineCliHelpers.js";
import { useTranslation } from "../i18n/index.js";

export {
  BatchCLIUpdateBanner,
  MajorCLIUpdateConfirmDialog,
  formatRelativeUpdateCheckLabel,
  type BatchCLIUpdateBannerProps,
  type MajorCLIUpdateConfirmDialogProps,
} from "./MachineCLIUpdateDialogs.js";
export { MachineCLIInstallCardSection } from "./MachineCLIInstallCardSection.js";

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
                {available && ver && <span className="opacity-80">{ver}</span>}
              </span>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            data-testid="cli-env-proxy-badge"
            title={
              isProxy ? proxy.proxy_url_redacted : t("machineConfig.cliEnvDirectLabel")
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
              <span data-testid="cli-updates-last-checked" className="text-[10px] text-fg-muted">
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
              <span>{t("machineConfig.cliUpdateAllBtn", { count: safeUpdateCount })}</span>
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
  const supportsApiKey = meta.apiKeyEnvs.length > 0 || meta.authModes.includes("api_key");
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
