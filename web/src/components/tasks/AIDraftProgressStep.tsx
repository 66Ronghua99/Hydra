import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  Minimize2,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";
import type { TaskHubDraftJob } from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import {
  computeDraftElapsedSec,
  formatDraftMode,
  formatDraftPhase,
} from "./tasksUtils.js";

const PROGRESS_STEPS = [
  "queued",
  "initializing",
  "generating",
  "validating",
  "ready",
] as const;

function resolveStepIndex(phase: string, status: string): number {
  if (status === "completed") return 4;
  switch (phase) {
    case "queued":
      return 0;
    case "initializing":
      return 1;
    case "generating":
      return 2;
    case "validating":
      return 3;
    case "ready":
    case "applying":
    case "applied":
      return 4;
    default:
      return status === "queued" ? 0 : 2;
  }
}

export interface AIDraftProgressStepProps {
  job: TaskHubDraftJob;
  loadingPreview: boolean;
  cancelling: boolean;
  isReadOnly: boolean;
  error: string;
  onRunInBackground: () => void;
  onCancelGeneration: () => void;
  onEditAndRetry: () => void;
  onClose: () => void;
}

export function AIDraftProgressStep({
  job,
  loadingPreview,
  cancelling,
  isReadOnly,
  error,
  onRunInBackground,
  onCancelGeneration,
  onEditAndRetry,
  onClose,
}: AIDraftProgressStepProps) {
  const { t, locale } = useTranslation();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isActive = job.status === "queued" || job.status === "running";

  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isActive]);

  const elapsedSec = computeDraftElapsedSec(job, nowMs);
  const timeoutSec = Math.max(1, job.timeout_sec || 180);
  const pct = isActive
    ? Math.min(98, Math.round((elapsedSec / timeoutSec) * 100))
    : job.status === "completed"
    ? 100
    : 0;
  const activeStepIdx = resolveStepIndex(job.phase, job.status);
  const modeLabel = formatDraftMode(job.mode, locale);

  return (
    <div data-testid="draft-progress-view" className="flex flex-col min-h-0 flex-1">
      <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
        {error && (
          <div className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        {/* Header summary */}
        <div className="flex items-start gap-3">
          {job.status === "failed" ? (
            <div className="h-9 w-9 rounded-xl bg-danger-subtle border border-danger-line flex items-center justify-center shrink-0">
              <AlertCircle className="h-5 w-5 text-danger" />
            </div>
          ) : job.status === "cancelled" ? (
            <div className="h-9 w-9 rounded-xl bg-elevated border border-line flex items-center justify-center shrink-0">
              <XCircle className="h-5 w-5 text-fg-muted" />
            </div>
          ) : job.status === "queued" ? (
            <div className="h-9 w-9 rounded-xl bg-elevated border border-line flex items-center justify-center shrink-0">
              <Clock className="h-5 w-5 text-accent-text" />
            </div>
          ) : (
            <div className="h-9 w-9 rounded-xl bg-info-subtle border border-info-line flex items-center justify-center shrink-0">
              <Loader2 className="h-5 w-5 text-info animate-spin" />
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-sm font-semibold text-fg">
              {job.status === "failed"
                ? t("tasks.aiDraft.progress.failedHeading")
                : job.status === "cancelled"
                ? t("tasks.aiDraft.progress.cancelledHeading")
                : t("tasks.aiDraft.progress.heading", { mode: modeLabel })}
            </div>
            <p className="text-xs text-fg-muted break-words">
              {loadingPreview
                ? t("tasks.aiDraft.progress.loadingPreview")
                : job.status === "failed"
                ? job.error || t("tasks.aiDraft.status.failed")
                : job.status === "queued"
                ? t("tasks.aiDraft.progress.queuedHint")
                : job.progress_message || formatDraftPhase(job.phase, locale)}
            </p>
          </div>
        </div>

        {/* Phase stepper */}
        <ol
          data-testid="draft-progress-stepper"
          className="grid grid-cols-5 gap-1.5 rounded-xl border border-line-subtle bg-surface-subtle p-2.5"
        >
          {PROGRESS_STEPS.map((step, idx) => {
            const reached = idx < activeStepIdx || job.status === "completed";
            const current = idx === activeStepIdx && isActive;
            return (
              <li
                key={step}
                data-step={step}
                data-state={reached ? "done" : current ? "active" : "pending"}
                className="flex flex-col items-center gap-1 text-center min-w-0"
              >
                <div
                  className={`h-6 w-6 rounded-full border flex items-center justify-center text-[10px] font-semibold ${
                    reached
                      ? "bg-success-subtle border-success-line text-success"
                      : current
                      ? "bg-info-subtle border-info-line text-info"
                      : "bg-surface border-line text-fg-faint"
                  }`}
                >
                  {reached ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : current ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    idx + 1
                  )}
                </div>
                <span
                  className={`text-[10px] leading-tight truncate max-w-full ${
                    current
                      ? "text-info font-semibold"
                      : reached
                      ? "text-fg-secondary"
                      : "text-fg-muted"
                  }`}
                >
                  {formatDraftPhase(step, locale)}
                </span>
              </li>
            );
          })}
        </ol>

        {/* Elapsed / timeout bar */}
        {isActive && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-fg-muted">
              <span className="font-mono">
                {job.cli}
                {job.model ? ` · ${job.model}` : ""}
                {job.effort ? ` (${job.effort})` : ""}
              </span>
              <span data-testid="draft-progress-elapsed" className="font-mono tabular-nums">
                {t("tasks.aiDraft.progress.elapsedLabel", {
                  elapsed: elapsedSec,
                  timeout: timeoutSec,
                })}
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-elevated overflow-hidden">
              <div
                className="h-full rounded-full bg-info-solid transition-all duration-500"
                style={{ width: `${Math.max(6, pct)}%` }}
              />
            </div>
          </div>
        )}

        {/* Prompt echo */}
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-1">
          <div className="text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
            {t("tasks.aiDraft.modal.promptLabel")}
          </div>
          <p className="text-xs text-fg-secondary whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
            {job.prompt}
          </p>
        </div>
      </div>

      {/* Footer */}
      <div className="px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2 shrink-0 safe-pb">
        {isActive ? (
          <>
            <button
              type="button"
              data-testid="draft-cancel-generation-btn"
              disabled={cancelling || isReadOnly}
              onClick={onCancelGeneration}
              className="h-9 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 px-3 text-xs font-medium text-danger disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              <span>
                {cancelling
                  ? t("tasks.aiDraft.progress.cancellingBtn")
                  : t("tasks.aiDraft.progress.cancelBtn")}
              </span>
            </button>
            <button
              type="button"
              data-testid="draft-run-background-btn"
              onClick={onRunInBackground}
              className="h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg"
            >
              <Minimize2 className="h-3.5 w-3.5" />
              <span>{t("tasks.aiDraft.progress.runInBackground")}</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={onClose}
              className="h-9 rounded-lg border border-line bg-surface hover:bg-hover px-3.5 text-xs font-medium text-fg-secondary"
            >
              {t("common.close")}
            </button>
            <button
              type="button"
              data-testid="draft-progress-retry-btn"
              disabled={isReadOnly}
              onClick={onEditAndRetry}
              className="h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{t("tasks.aiDraft.progress.editAndRetry")}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
