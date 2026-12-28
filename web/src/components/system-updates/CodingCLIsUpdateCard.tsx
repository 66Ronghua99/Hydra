import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Shield,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import type {
  CLIInstallJobSnapshot,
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
  getCLIInstallOrigin,
  getCLIInstallOriginI18nKey,
  getCLIShadowedWarning,
  isAutoManagedCLIStrategy,
  shouldShowCLIOriginBadge,
  type ExtendedMachineCLIItemStatus,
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
  singlePollIntervalMs?: number;
}

export function CodingCLIsUpdateCard({
  client,
  vault,
  machine,
  onRequestUnlock,
  onOpenCLIEngines,
  initialCliStatus = null,
  batchPollIntervalMs,
  singlePollIntervalMs,
}: CodingCLIsUpdateCardProps) {
  const { t } = useTranslation();
  const [confirmMajorItem, setConfirmMajorItem] = useState<MachineCLIItemStatus | null>(null);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);

  const cli = useMachineCLIInstall({
    client,
    vault,
    machine,
    onRequestUnlock,
    initialCliStatus,
    skipInitialFetch: initialCliStatus !== null,
    batchPollIntervalMs,
    singlePollIntervalMs,
  });

  const activeJob = cli.cliStatus?.active_job?.status === "running" ? cli.cliStatus.active_job : null;
  const lastJob = cli.cliStatus?.last_job ?? null;
  const displayedJob: CLIInstallJobSnapshot | null =
    activeJob ?? (lastJob && lastJob.job_id !== dismissedJobId ? lastJob : null);

  const [jobLogExpanded, setJobLogExpanded] = useState<boolean>(() =>
    Boolean(displayedJob && (displayedJob.status === "running" || displayedJob.status === "failed"))
  );
  const lastJobIdRef = useRef<string | null>(displayedJob?.job_id ?? null);
  const lastJobStatusRef = useRef<string | null>(displayedJob?.status ?? null);
  const jobLogRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setConfirmMajorItem(null);
    setDismissedJobId(null);
  }, [machine?.machine_id]);

  useEffect(() => {
    const nextId = displayedJob?.job_id ?? null;
    const nextStatus = displayedJob?.status ?? null;
    if (
      nextId &&
      (nextId !== lastJobIdRef.current ||
        (nextStatus !== lastJobStatusRef.current &&
          (nextStatus === "running" || nextStatus === "failed")))
    ) {
      if (nextStatus === "running" || nextStatus === "failed") {
        setJobLogExpanded(true);
      }
    }
    lastJobIdRef.current = nextId;
    lastJobStatusRef.current = nextStatus;
  }, [displayedJob?.job_id, displayedJob?.status]);

  useEffect(() => {
    if (!jobLogExpanded || !jobLogRef.current) return;
    jobLogRef.current.scrollTop = jobLogRef.current.scrollHeight;
  }, [displayedJob?.log_tail, jobLogExpanded]);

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
  const batchRunning = Boolean(cli.batchUpdate?.running);
  const batchHasFailures = Boolean(cli.batchUpdate && cli.batchUpdate.failed.length > 0);
  const isUpToDate =
    Boolean(status) &&
    !cli.loadingCliStatus &&
    updateAvailableCount === 0 &&
    !activeJob &&
    displayedJob?.status !== "failed" &&
    !batchRunning &&
    !batchHasFailures;

  const descriptorById = new Map(
    (status?.cli_descriptors ?? []).map((d) => [d.id, d])
  );

  const displayedJobMeta = (() => {
    if (!displayedJob) return null;
    switch (displayedJob.status) {
      case "running":
        return {
          label:
            displayedJob.action === "update"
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

  const handleUpdateItemClick = (item: MachineCLIItemStatus) => {
    if (isRO || batchRunning || Boolean(activeJob) || cli.startingCliInstall) return;
    if (item.update_bump_kind === "major") {
      setConfirmMajorItem(item);
      return;
    }
    setDismissedJobId(null);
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

        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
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

      {/* Active / Last Single-CLI Job Status, Error & Collapsible Tail Log */}
      {displayedJob && displayedJobMeta && (
        <div
          data-testid="sys-updates-cli-job-panel"
          className="rounded-lg border border-line bg-canvas overflow-hidden min-w-0"
        >
          <div className="px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-1.5 border-b border-line-subtle bg-surface-subtle">
            <button
              type="button"
              data-testid="sys-updates-cli-job-log-toggle"
              aria-label={t("updates.codingClis.logToggleAria")}
              aria-expanded={jobLogExpanded}
              onClick={() => setJobLogExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 min-w-0 text-left"
            >
              {jobLogExpanded ? (
                <ChevronDown className="h-3 w-3 text-fg-muted shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 text-fg-muted shrink-0" />
              )}
              <span className="text-[11px] font-medium text-fg truncate">
                {displayedJob.action === "update"
                  ? t("updates.codingClis.jobUpdateHeading", {
                      cli: getCLIVisualMeta(
                        displayedJob.cli,
                        descriptorById.get(displayedJob.cli)
                      ).displayName,
                    })
                  : t("updates.codingClis.jobInstallHeading", {
                      cli: getCLIVisualMeta(
                        displayedJob.cli,
                        descriptorById.get(displayedJob.cli)
                      ).displayName,
                    })}
              </span>
              <span
                data-testid="sys-updates-cli-job-status"
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.25 text-[10px] font-medium shrink-0 ${displayedJobMeta.className}`}
              >
                {displayedJobMeta.icon}
                <span>{displayedJobMeta.label}</span>
              </span>
              {displayedJob.used_proxy && (
                <span className="rounded border border-info-line bg-info-subtle px-1 py-0.25 text-[9.5px] text-info shrink-0">
                  {t("machineConfig.cliInstallViaProxy")}
                </span>
              )}
            </button>

            <div className="flex items-center gap-1 shrink-0">
              {displayedJob.status === "running" ? (
                <button
                  type="button"
                  data-testid="sys-updates-cli-job-cancel-btn"
                  disabled={isRO || cli.cancellingCliInstall}
                  onClick={() => void cli.handleCancelCLIInstall(displayedJob.job_id)}
                  className="h-6 inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2 text-[10.5px] font-medium text-danger transition"
                >
                  <Square className="h-2.5 w-2.5 shrink-0" />
                  <span>
                    {cli.cancellingCliInstall
                      ? t("machineConfig.cliCancellingBtn")
                      : t("common.cancel")}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="sys-updates-cli-job-dismiss-btn"
                  aria-label={t("updates.codingClis.dismissJobAria")}
                  onClick={() => setDismissedJobId(displayedJob.job_id)}
                  className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-hover text-fg-muted hover:text-fg transition"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          {displayedJob.error && (
            <div
              role="alert"
              data-testid="sys-updates-cli-job-error"
              className="mx-2.5 mt-2 rounded-md border border-danger-line bg-danger-subtle px-2 py-1 text-[10.5px] font-mono text-danger break-words"
            >
              {displayedJob.error}
            </div>
          )}

          {jobLogExpanded && (
            <div className="p-2.5 space-y-1.5 min-w-0">
              {displayedJob.log_truncated && (
                <div className="text-[10px] text-warning flex items-center gap-1">
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span>{t("machineConfig.cliLogTruncated")}</span>
                </div>
              )}

              <pre
                ref={jobLogRef}
                data-testid="sys-updates-cli-job-log"
                className="max-h-44 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-fg-secondary"
              >
                {displayedJob.log_tail?.trim()
                  ? displayedJob.log_tail
                  : displayedJob.status === "running"
                    ? t("machineConfig.cliLogWaiting")
                    : t("machineConfig.cliLogEmpty")}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Updatable CLI Rows */}
      {updatableItems.length > 0 && (
        <div className="space-y-1.5">
          {updatableItems.map((item) => {
            const extItem = item as ExtendedMachineCLIItemStatus;
            const desc = descriptorById.get(item.cli);
            const meta = getCLIVisualMeta(item.cli, desc);
            const curVer = formatCLIVersionBadge(item.version) || item.version || "?";
            const latestVer = formatCLIVersionBadge(item.latest_version) || item.latest_version || "?";
            const isMajor = item.update_bump_kind === "major";
            const isRunningThis = activeJob?.cli === item.cli;
            const strategy = extItem.install_strategy;
            const canAuto =
              isAutoManagedCLIStrategy(strategy) && !item.install_prereq_missing;
            const sourceLabel =
              strategy === "auto_native"
                ? t("machineConfig.cliViaNativeUpdater")
                : item.package_manager
                  ? t("machineConfig.cliViaPkgMgr", { pm: item.package_manager })
                  : null;
            const origin = getCLIInstallOrigin(extItem);
            const originKey = getCLIInstallOriginI18nKey(origin);
            const showOriginPill = shouldShowCLIOriginBadge(
              strategy,
              item.package_manager,
              origin
            );
            const shadowedWarning = getCLIShadowedWarning(extItem);

            return (
              <div
                key={item.cli}
                data-testid={`sys-updates-cli-row-${item.cli}`}
                className="rounded-lg border border-line-subtle bg-canvas px-2.5 py-1.5 space-y-1.5 text-xs min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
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
                    {canAuto && sourceLabel && (
                      <span
                        data-testid={`sys-updates-cli-source-${item.cli}`}
                        className="text-[10px] font-mono text-fg-muted shrink-0"
                      >
                        {sourceLabel}
                      </span>
                    )}
                    {showOriginPill && originKey && (
                      <span
                        data-testid={`sys-updates-cli-origin-${item.cli}`}
                        className="rounded border border-line-subtle bg-surface-subtle px-1.5 py-0.25 text-[10px] text-fg-secondary shrink-0"
                      >
                        {t(originKey)}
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

                {shadowedWarning && (
                  <div
                    data-testid={`sys-updates-cli-shadowed-${item.cli}`}
                    className="rounded-md border border-warning-line bg-warning-subtle px-2 py-1 text-[10.5px] text-warning flex items-start gap-1.5"
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
                    <span className="break-words">
                      <strong className="font-semibold">
                        {t("machineConfig.cliShadowedWarningLabel")}
                      </strong>{" "}
                      {shadowedWarning}
                    </span>
                  </div>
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
          setDismissedJobId(null);
          void cli.handleStartCLIInstall(target.cli, "update");
        }}
      />
    </section>
  );
}
