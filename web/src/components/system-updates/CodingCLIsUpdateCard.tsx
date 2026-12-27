import React, { useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Shield,
  Terminal,
} from "lucide-react";
import type {
  GetMachineCLIStatusResponse,
  HydraClient,
  MachineCLIItemStatus,
  MachineInfo,
  VaultKeyManager,
} from "@hydra/protocol";
import { getCLIVisualMeta } from "../../cli/registry.js";
import { AgentIcon } from "../AgentBadge.js";
import {
  BatchCLIUpdateBanner,
  MajorCLIUpdateConfirmDialog,
  formatRelativeUpdateCheckLabel,
} from "../MachineCLIInstallControls.js";
import {
  countSafeUpdateAllCLIs,
  countSkippedMajorUpdates,
  countUpdateAvailableCLIs,
  formatCLIVersionBadge,
} from "../machineCliHelpers.js";
import { useMachineCLIInstall } from "../useMachineCLIInstall.js";
import { useTranslation } from "../../i18n/index.js";

export interface CodingCLIsUpdateCardProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo | null;
  onRequestUnlock: () => void;
  onOpenCLIEngines?: () => void;
  initialCliStatus?: GetMachineCLIStatusResponse | null;
  batchPollIntervalMs?: number;
}

export function CodingCLIsUpdateCard({
  client,
  vault,
  machine,
  onRequestUnlock,
  onOpenCLIEngines,
  initialCliStatus = null,
  batchPollIntervalMs,
}: CodingCLIsUpdateCardProps) {
  const { t } = useTranslation();
  const [confirmMajorItem, setConfirmMajorItem] = useState<MachineCLIItemStatus | null>(null);

  const cli = useMachineCLIInstall({
    client,
    vault,
    machine,
    onRequestUnlock,
    initialCliStatus,
    skipInitialFetch: initialCliStatus !== null,
    batchPollIntervalMs,
  });

  if (!machine) return null;

  if (!machine.online) {
    return (
      <section
        data-testid="system-updates-coding-clis-card"
        className="rounded-xl border border-line-subtle bg-surface-subtle px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="h-3.5 w-3.5 text-fg-muted shrink-0" />
          <span className="font-semibold text-fg truncate">
            {t("updates.codingClis.heading", { name: machine.name })}
          </span>
        </div>
        <span className="text-[11px] text-fg-muted">
          {t("updates.codingClis.offlineHint", { name: machine.name })}
        </span>
      </section>
    );
  }

  // Gracefully hide on legacy agents that don't implement get_machine_cli_status
  if (cli.cliStatusLegacyUnsupported) {
    return null;
  }

  const isRO = machine.mode === "readonly";
  const status = cli.cliStatus;
  const updatableItems = (status?.clis ?? []).filter(
    (item) => item.installed && Boolean(item.update_available)
  );
  const updateAvailableCount = countUpdateAvailableCLIs(status);
  const safeUpdateCount = countSafeUpdateAllCLIs(status);
  const skippedMajorCount = countSkippedMajorUpdates(status?.clis);
  const relChecked = formatRelativeUpdateCheckLabel(status?.updates_checked_at, t);
  const activeJob = status?.active_job?.status === "running" ? status.active_job : null;
  const batchRunning = Boolean(cli.batchUpdate?.running);
  const isUpToDate =
    Boolean(status) &&
    !cli.loadingCliStatus &&
    updateAvailableCount === 0 &&
    !activeJob &&
    !cli.batchUpdate;

  const descriptorById = new Map(
    (status?.cli_descriptors ?? []).map((d) => [d.id, d])
  );

  const handleUpdateItemClick = (item: MachineCLIItemStatus) => {
    if (isRO || batchRunning || Boolean(activeJob) || cli.startingCliInstall) return;
    if (item.update_bump_kind === "major") {
      setConfirmMajorItem(item);
      return;
    }
    void cli.handleStartCLIInstall(item.cli, "update");
  };

  return (
    <section
      data-testid="system-updates-coding-clis-card"
      className="rounded-xl border border-line-subtle bg-surface-subtle p-3.5 space-y-2.5 min-w-0"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Terminal className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span className="text-xs font-semibold text-fg truncate">
            {t("updates.codingClis.heading", { name: machine.name })}
          </span>
          {updateAvailableCount > 0 && (
            <span
              data-testid="sys-updates-cli-count-badge"
              className="rounded-md border border-info-line bg-info-subtle px-1.5 py-0.25 text-[10px] font-medium text-info shrink-0"
            >
              {updateAvailableCount === 1
                ? t("machineConfig.cliUpdatesCountOne")
                : t("machineConfig.cliUpdatesCountMany", { count: updateAvailableCount })}
            </span>
          )}
          {relChecked && (
            <span
              data-testid="sys-updates-cli-last-checked"
              className="text-[10.5px] text-fg-muted"
            >
              {t("machineConfig.cliUpdatesLastChecked", { when: relChecked })}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="sys-updates-cli-check-btn"
            disabled={cli.checkingCliUpdates || cli.loadingCliStatus}
            onClick={() => void cli.handleCheckCLIUpdates()}
            className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
          >
            <RefreshCw
              className={`h-3 w-3 shrink-0 ${
                cli.checkingCliUpdates || cli.loadingCliStatus ? "animate-spin" : ""
              }`}
            />
            <span>
              {cli.checkingCliUpdates
                ? t("machineConfig.cliCheckingUpdatesBtn")
                : t("machineConfig.cliCheckUpdatesBtn")}
            </span>
          </button>

          {updateAvailableCount > 0 && (
            <button
              type="button"
              data-testid="sys-updates-cli-update-all-btn"
              disabled={
                safeUpdateCount === 0 ||
                isRO ||
                batchRunning ||
                Boolean(activeJob) ||
                cli.startingCliInstall
              }
              title={
                isRO
                  ? t("updates.codingClis.roHint")
                  : safeUpdateCount === 0
                    ? t("machineConfig.cliUpdateAllDisabledMajorOnly")
                    : undefined
              }
              onClick={() => void cli.handleStartBatchUpdateAll()}
              className="h-7 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-[11px] font-semibold text-accent-fg transition"
            >
              <ArrowUpCircle className="h-3 w-3 shrink-0" />
              <span>
                {t("machineConfig.cliUpdateAllBtn", { count: safeUpdateCount })}
              </span>
            </button>
          )}

          {onOpenCLIEngines && (
            <button
              type="button"
              data-testid="sys-updates-open-cli-engines-btn"
              onClick={onOpenCLIEngines}
              className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-accent-text transition"
            >
              <span>{t("updates.codingClis.manageLink")}</span>
              <ArrowRight className="h-3 w-3 shrink-0" />
            </button>
          )}
        </div>
      </div>

      {/* Loading initial state */}
      {!status && cli.loadingCliStatus && (
        <div className="flex items-center gap-1.5 text-[11px] text-fg-muted py-0.5">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{t("updates.codingClis.loading")}</span>
        </div>
      )}

      {/* Compact green single-line up-to-date state */}
      {isUpToDate && (
        <div
          data-testid="sys-updates-cli-up-to-date"
          className="flex items-center gap-1.5 text-[11.5px] text-success"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{t("updates.codingClis.allUpToDate")}</span>
        </div>
      )}

      {/* Read-only notice when updates exist */}
      {isRO && updateAvailableCount > 0 && (
        <div
          data-testid="sys-updates-cli-ro-hint"
          className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-[11px] text-warning flex items-center gap-1.5"
        >
          <Shield className="h-3.5 w-3.5 shrink-0" />
          <span>{t("updates.codingClis.roHint")}</span>
        </div>
      )}

      {/* Skipped Major Hint */}
      {skippedMajorCount > 0 && (
        <div
          data-testid="sys-updates-cli-skipped-major"
          title={t("machineConfig.cliSkippedMajorTitle")}
          className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[10.5px] font-medium text-warning"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span>
            {skippedMajorCount === 1
              ? t("machineConfig.cliSkippedMajorOne")
              : t("machineConfig.cliSkippedMajorMany", { count: skippedMajorCount })}
          </span>
        </div>
      )}

      {/* Action error */}
      {cli.cliInstallActionErr && (
        <div
          role="alert"
          data-testid="sys-updates-cli-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] font-mono text-danger break-words"
        >
          {cli.cliInstallActionErr}
        </div>
      )}

      {/* Batch progress / summary banner */}
      {cli.batchUpdate && (
        <BatchCLIUpdateBanner
          batchUpdate={cli.batchUpdate}
          cancelling={cli.cancellingCliInstall}
          onCancel={() => void cli.handleCancelBatchUpdate()}
          onDismiss={cli.dismissBatchUpdate}
          testIdPrefix="sys-updates-cli-batch"
        />
      )}

      {/* Updatable CLI Rows */}
      {updatableItems.length > 0 && (
        <div className="space-y-1.5">
          {updatableItems.map((item) => {
            const desc = descriptorById.get(item.cli);
            const meta = getCLIVisualMeta(item.cli, desc);
            const curVer = formatCLIVersionBadge(item.version) || item.version || "?";
            const latestVer = formatCLIVersionBadge(item.latest_version) || item.latest_version || "?";
            const isMajor = item.update_bump_kind === "major";
            const isRunningThis = activeJob?.cli === item.cli;
            const canAuto =
              item.install_strategy === "auto_package" && !item.install_prereq_missing;

            return (
              <div
                key={item.cli}
                data-testid={`sys-updates-cli-row-${item.cli}`}
                className="rounded-lg border border-line-subtle bg-canvas px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs min-w-0"
              >
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <AgentIcon agent={item.cli} descriptor={desc} size="sm" decorative />
                  <span className="font-medium text-fg truncate">{meta.displayName}</span>
                  <span
                    data-testid={`sys-updates-cli-ver-${item.cli}`}
                    className={`rounded border px-1.5 py-0.25 font-mono text-[10px] shrink-0 ${
                      isMajor
                        ? "border-warning-line bg-warning-subtle text-warning"
                        : "border-info-line bg-info-subtle text-info"
                    }`}
                  >
                    {curVer} → {latestVer}
                  </span>
                  {isMajor && (
                    <span
                      data-testid={`sys-updates-cli-major-${item.cli}`}
                      className="rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning shrink-0"
                    >
                      {t("machineConfig.cliMajorBadge")}
                    </span>
                  )}
                </div>

                {canAuto && (
                  <button
                    type="button"
                    data-testid={`sys-updates-cli-update-btn-${item.cli}`}
                    disabled={
                      isRO ||
                      batchRunning ||
                      Boolean(activeJob) ||
                      cli.startingCliInstall
                    }
                    onClick={() => handleUpdateItemClick(item)}
                    className={`h-6.5 inline-flex items-center gap-1 rounded-md border px-2 text-[10.5px] font-medium hover:opacity-90 disabled:opacity-40 transition shrink-0 ${
                      isMajor
                        ? "border-warning-line bg-warning-subtle text-warning font-semibold"
                        : "border-accent-line bg-accent-subtle text-accent-text"
                    }`}
                  >
                    {isRunningThis ? (
                      <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                    ) : (
                      <ArrowUpCircle className="h-3 w-3 shrink-0" />
                    )}
                    <span>{t("machineConfig.cliUpdateBtn")}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Major Version Confirmation Dialog */}
      <MajorCLIUpdateConfirmDialog
        open={confirmMajorItem !== null}
        cliItem={confirmMajorItem}
        cliDisplayName={
          confirmMajorItem
            ? getCLIVisualMeta(
                confirmMajorItem.cli,
                descriptorById.get(confirmMajorItem.cli)
              ).displayName
            : undefined
        }
        submitting={cli.startingCliInstall}
        onCancel={() => setConfirmMajorItem(null)}
        onConfirm={() => {
          if (!confirmMajorItem) return;
          const target = confirmMajorItem;
          setConfirmMajorItem(null);
          void cli.handleStartCLIInstall(target.cli, "update");
        }}
      />
    </section>
  );
}
