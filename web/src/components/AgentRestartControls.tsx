import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  RotateCw,
  X,
} from "lucide-react";
import type { AgentRestartCapability } from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";

export type AgentRestartPhase =
  | "scheduled"
  | "reconnecting"
  | "reconnected"
  | "timeout"
  | "error";

export interface AgentRestartUIState {
  phase: AgentRestartPhase;
  targetMachineId: string;
  delaySec?: number;
  strategy?: string;
  sawOffline?: boolean;
  errorMessage?: string;
}

export interface RestartAgentButtonProps {
  capability?: AgentRestartCapability | null;
  machineOnline: boolean;
  isReadOnly: boolean;
  restartingRequest: boolean;
  restartState: AgentRestartUIState | null;
  onRequestRestart: () => void;
}

export function RestartAgentButton({
  capability,
  machineOnline,
  isReadOnly,
  restartingRequest,
  restartState,
  onRequestRestart,
}: RestartAgentButtonProps) {
  const { t } = useTranslation();

  // Legacy agent without restart_capability: hide completely
  if (!capability) {
    return null;
  }

  const inProgress =
    restartingRequest ||
    restartState?.phase === "scheduled" ||
    restartState?.phase === "reconnecting";
  const cooldownSec = capability.cooldown_remaining_sec ?? 0;

  const disabledReason = !machineOnline
    ? t("machineConfig.offlineHint")
    : isReadOnly
      ? t("machineConfig.restartReadOnlyReason")
      : !capability.capable
        ? capability.unavailable_reason || t("machineConfig.restartUnsupportedDefault")
        : cooldownSec > 0
          ? t("machineConfig.restartCooldownReason", { sec: cooldownSec })
          : "";

  const isDisabled = inProgress || Boolean(disabledReason);

  return (
    <div className="space-y-1">
      <button
        type="button"
        data-testid="restart-agent-btn"
        disabled={isDisabled}
        title={disabledReason || t("machineConfig.restartBtnTitle")}
        onClick={onRequestRestart}
        className="h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-elevated hover:text-fg disabled:opacity-45 px-2.5 text-[11px] font-medium text-fg-secondary transition"
      >
        <RotateCw
          className={`h-3 w-3 shrink-0 ${inProgress ? "animate-spin" : ""}`}
        />
        <span>{t("machineConfig.restartBtn")}</span>
      </button>

      {disabledReason && !inProgress && (
        <p
          data-testid="restart-agent-unavailable-reason"
          className="text-[10.5px] text-fg-muted leading-snug break-words"
        >
          {disabledReason}
        </p>
      )}
    </div>
  );
}

export interface RestartAgentStatusBannerProps {
  restartState: AgentRestartUIState | null;
  onDismiss: () => void;
  onManualRefresh: () => void;
}

export function RestartAgentStatusBanner({
  restartState,
  onDismiss,
  onManualRefresh,
}: RestartAgentStatusBannerProps) {
  const { t } = useTranslation();

  if (!restartState) return null;

  if (restartState.phase === "scheduled") {
    return (
      <div
        role="status"
        data-testid="restart-agent-status"
        data-phase="scheduled"
        className="rounded-xl border border-info-line bg-info-subtle px-3.5 py-2.5 text-xs text-info flex items-center gap-2"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
        <span className="break-words">
          {t("machineConfig.restartStatusScheduled", {
            sec: restartState.delaySec ?? 3,
          })}
        </span>
      </div>
    );
  }

  if (restartState.phase === "reconnecting") {
    return (
      <div
        role="status"
        data-testid="restart-agent-status"
        data-phase="reconnecting"
        className="rounded-xl border border-info-line bg-info-subtle px-3.5 py-2.5 text-xs text-info flex items-center gap-2"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
        <span className="break-words">
          {t("machineConfig.restartStatusReconnecting")}
        </span>
      </div>
    );
  }

  if (restartState.phase === "reconnected") {
    return (
      <div
        role="status"
        data-testid="restart-agent-status"
        data-phase="reconnected"
        className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span className="break-words">
            {t("machineConfig.restartStatusReconnected")}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("common.close")}
          className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-hover shrink-0"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }

  if (restartState.phase === "timeout") {
    return (
      <div
        role="alert"
        data-testid="restart-agent-status"
        data-phase="timeout"
        className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 text-xs text-warning flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="break-words">
            {t("machineConfig.restartStatusTimeout")}
          </span>
        </div>
        <button
          type="button"
          data-testid="restart-agent-timeout-refresh-btn"
          onClick={onManualRefresh}
          className="h-6.5 inline-flex items-center gap-1 rounded-md border border-warning-line bg-surface px-2 text-[11px] font-medium text-warning hover:opacity-90 transition shrink-0"
        >
          <RefreshCw className="h-3 w-3" />
          <span>{t("common.refresh")}</span>
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid="restart-agent-status"
      data-phase="error"
      className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger flex items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2 min-w-0">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        <span className="font-mono break-words">
          {restartState.errorMessage || t("machineConfig.restartErrGeneric")}
        </span>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.close")}
        className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-hover shrink-0"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

export interface RestartAgentConfirmDialogProps {
  open: boolean;
  machineName: string;
  capability?: AgentRestartCapability | null;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function RestartAgentConfirmDialog({
  open,
  machineName,
  capability,
  submitting,
  onCancel,
  onConfirm,
}: RestartAgentConfirmDialogProps) {
  const { t } = useTranslation();

  if (!open) return null;

  const activeSessions = capability?.active_session_count ?? 0;

  return (
    <div
      data-testid="restart-agent-confirm-backdrop"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
      onClick={() => {
        if (!submitting) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        data-testid="restart-agent-confirm"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-warning-line bg-surface shadow-2xl p-5 space-y-4"
      >
        <div className="flex items-start gap-3">
          <div className="h-8 w-8 rounded-lg border border-warning-line bg-warning-subtle text-warning shrink-0 flex items-center justify-center">
            <RotateCw className="h-4 w-4" />
          </div>
          <div className="min-w-0 space-y-1.5">
            <h3 className="text-sm font-semibold text-fg">
              {t("machineConfig.restartConfirmTitle", { name: machineName })}
            </h3>
            <p className="text-xs text-fg-secondary leading-relaxed">
              {t("machineConfig.restartConfirmDesc")}
            </p>
            {activeSessions > 0 ? (
              <div
                data-testid="restart-agent-active-sessions-note"
                className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-[11px] text-warning leading-relaxed"
              >
                {activeSessions === 1
                  ? t("machineConfig.restartActiveSessionsOne")
                  : t("machineConfig.restartActiveSessionsMany", {
                      count: activeSessions,
                    })}
              </div>
            ) : (
              <p className="text-[11px] text-fg-muted">
                {t("machineConfig.restartNoActiveSessions")}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="restart-agent-cancel-btn"
            disabled={submitting}
            onClick={onCancel}
            className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary disabled:opacity-40 transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="restart-agent-confirm-btn"
            disabled={submitting}
            onClick={onConfirm}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-warning-line bg-warning-subtle hover:opacity-90 disabled:opacity-40 px-3.5 text-xs font-semibold text-warning transition"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCw className="h-3.5 w-3.5" />
            )}
            <span>
              {submitting
                ? t("machineConfig.restartSubmittingBtn")
                : t("machineConfig.restartConfirmBtn")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
