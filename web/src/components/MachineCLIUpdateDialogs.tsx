import React, { useEffect } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Square, X } from "lucide-react";
import type { MachineCLIItemStatus } from "@hydra/protocol";
import { getCLIVisualMeta } from "../cli/registry.js";
import {
  computeRelativeUpdateCheckPart,
  formatCLIVersionBadge,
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
          <span>{cancelling ? t("machineConfig.cliCancellingBtn") : t("common.cancel")}</span>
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
