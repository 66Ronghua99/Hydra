import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
  XCircle,
} from "lucide-react";
import type { TaskHubDraftJob } from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { pathBaseName } from "../../utils/pathUtils.js";
import {
  computeDraftElapsedSec,
  formatDraftMode,
  formatDraftPhase,
} from "./tasksUtils.js";

export interface PartitionedDraftJobs {
  primaryJobs: TaskHubDraftJob[];
  otherScopeJobs: TaskHubDraftJob[];
  otherScopeActiveCount: number;
}

export function partitionDraftJobsForScope(
  jobs: ReadonlyArray<TaskHubDraftJob>,
  selectedScope: string
): PartitionedDraftJobs {
  if (!selectedScope) {
    return {
      primaryJobs: [...jobs],
      otherScopeJobs: [],
      otherScopeActiveCount: 0,
    };
  }
  const primaryJobs: TaskHubDraftJob[] = [];
  const otherScopeJobs: TaskHubDraftJob[] = [];
  let otherScopeActiveCount = 0;
  for (const job of jobs) {
    if (job.scope_root === selectedScope) {
      primaryJobs.push(job);
    } else {
      otherScopeJobs.push(job);
      if (
        job.status === "queued" ||
        job.status === "running" ||
        (job.status === "completed" && !job.applied_at)
      ) {
        otherScopeActiveCount++;
      }
    }
  }
  return { primaryJobs, otherScopeJobs, otherScopeActiveCount };
}

export interface TaskHubDraftJobsStripProps {
  jobs: ReadonlyArray<TaskHubDraftJob>;
  selectedScope: string;
  isReadOnly?: boolean;
  busyJobId?: string | null;
  onOpenProgress: (job: TaskHubDraftJob) => void;
  onOpenPreview: (job: TaskHubDraftJob) => void;
  onEditAndRetry: (job: TaskHubDraftJob) => void;
  onCancelJob: (jobId: string) => void | Promise<void>;
  onDismissJob: (jobId: string) => void | Promise<void>;
}

export function TaskHubDraftJobsStrip({
  jobs,
  selectedScope,
  isReadOnly = false,
  busyJobId = null,
  onOpenProgress,
  onOpenPreview,
  onEditAndRetry,
  onCancelJob,
  onDismissJob,
}: TaskHubDraftJobsStripProps) {
  const { t, locale } = useTranslation();
  const [showOtherScopes, setShowOtherScopes] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveTick = useMemo(
    () => jobs.some((j) => j.status === "queued" || j.status === "running"),
    [jobs]
  );

  useEffect(() => {
    if (!hasActiveTick) return;
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [hasActiveTick]);

  const { primaryJobs, otherScopeJobs, otherScopeActiveCount } = useMemo(
    () => partitionDraftJobsForScope(jobs, selectedScope),
    [jobs, selectedScope]
  );

  if (jobs.length === 0) return null;

  const displayedJobs =
    !selectedScope || showOtherScopes ? [...primaryJobs, ...otherScopeJobs] : primaryJobs;
  const showScopeTag = !selectedScope || showOtherScopes;

  return (
    <section
      role="region"
      aria-label={t("tasks.aiDraft.strip.regionAria")}
      data-testid="taskhub-draft-jobs-strip"
      className="rounded-xl border border-accent-line bg-surface p-2.5 sm:p-3 space-y-2 shrink-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span>{t("tasks.aiDraft.strip.heading", { count: jobs.length })}</span>
          {selectedScope && otherScopeJobs.length > 0 && !showOtherScopes && (
            <span
              data-testid="draft-jobs-other-scopes-hint"
              className="rounded-md border border-line-subtle bg-elevated px-1.5 py-0.5 text-[10.5px] font-normal text-fg-muted"
            >
              {otherScopeActiveCount > 0
                ? t("tasks.aiDraft.strip.otherScopesHint", { count: otherScopeActiveCount })
                : t("tasks.aiDraft.strip.otherScopesHistoryHint", { count: otherScopeJobs.length })}
            </span>
          )}
        </div>

        {selectedScope && otherScopeJobs.length > 0 && (
          <button
            type="button"
            data-testid="draft-jobs-toggle-all-scopes"
            onClick={() => setShowOtherScopes((v) => !v)}
            className="text-[11px] font-medium text-accent-text hover:underline"
          >
            {showOtherScopes
              ? t("tasks.aiDraft.strip.showCurrentScope")
              : t("tasks.aiDraft.strip.showAllScopes")}
          </button>
        )}
      </div>

      {displayedJobs.length > 0 && (
        <div className="space-y-1.5">
          {displayedJobs.map((job) => {
            const isBusy = busyJobId === job.job_id;
            const isApplied = job.status === "completed" && Boolean(job.applied_at && job.applied_at > 0);
            const hasValidationErrors =
              job.status === "completed" && !isApplied && job.validation_valid === false;
            const elapsedSec = computeDraftElapsedSec(job, nowMs);
            const modeLabel = formatDraftMode(job.mode, locale);
            const scopeLabel = job.scope_root
              ? job.project_name || pathBaseName(job.scope_root, job.scope_root) || job.scope_root
              : t("common.global");

            const cardClass = isApplied
              ? "border-success-line bg-success-subtle"
              : hasValidationErrors || job.status === "failed"
              ? "border-danger-line bg-danger-subtle"
              : job.status === "completed"
              ? "border-success-line bg-surface-subtle"
              : job.status === "running"
              ? "border-info-line bg-info-subtle"
              : "border-line-subtle bg-surface-subtle";

            const summaryParts: string[] = [];
            if (job.status === "completed" && !isApplied) {
              if (job.bot_count && job.bot_count > 0) {
                summaryParts.push(t("tasks.aiDraft.strip.summaryBots", { count: job.bot_count }));
              }
              if (job.task_type_count && job.task_type_count > 0) {
                summaryParts.push(
                  t("tasks.aiDraft.strip.summaryTypes", { count: job.task_type_count })
                );
              }
              if (job.task_count && job.task_count > 0) {
                summaryParts.push(t("tasks.aiDraft.strip.summaryTasks", { count: job.task_count }));
              }
            }

            const appliedParts: string[] = [];
            if (isApplied && job.apply_result) {
              const r = job.apply_result;
              if (r.created_bot_ids && r.created_bot_ids.length > 0) {
                appliedParts.push(
                  t("tasks.aiDraft.strip.appliedBots", { count: r.created_bot_ids.length })
                );
              }
              if (r.trusted_bot_ids && r.trusted_bot_ids.length > 0) {
                appliedParts.push(
                  t("tasks.aiDraft.strip.appliedTrusted", { count: r.trusted_bot_ids.length })
                );
              }
              if (r.written_task_types && r.written_task_types.length > 0) {
                appliedParts.push(
                  t("tasks.aiDraft.strip.appliedTypes", { count: r.written_task_types.length })
                );
              }
              if (r.created_task_ids && r.created_task_ids.length > 0) {
                appliedParts.push(
                  t("tasks.aiDraft.strip.appliedTasks", { count: r.created_task_ids.length })
                );
              }
            }

            return (
              <div
                key={job.job_id}
                data-testid={`draft-job-card-${job.job_id}`}
                data-draft-status={isApplied ? "applied" : job.status}
                className={`rounded-lg border px-2.5 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 ${cardClass}`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {job.status === "queued" && (
                      <Clock aria-hidden="true" className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                    )}
                    {job.status === "running" && (
                      <Loader2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 text-info animate-spin shrink-0"
                      />
                    )}
                    {job.status === "completed" && !hasValidationErrors && (
                      <CheckCircle2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 text-success shrink-0"
                      />
                    )}
                    {(hasValidationErrors || job.status === "failed") && (
                      <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 text-danger shrink-0" />
                    )}
                    {job.status === "cancelled" && (
                      <XCircle aria-hidden="true" className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                    )}

                    <span className="rounded bg-accent-subtle border border-accent-line px-1.5 py-0.5 text-[10px] font-semibold text-accent-text shrink-0">
                      {modeLabel}
                    </span>

                    {showScopeTag && (
                      <span className="rounded border border-line-subtle bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary shrink-0">
                        {scopeLabel}
                      </span>
                    )}

                    {job.status === "queued" && (
                      <span className="text-[11px] font-medium text-fg-secondary">
                        {t("tasks.aiDraft.status.queued")}
                      </span>
                    )}

                    {job.status === "running" && (
                      <>
                        <span className="text-[11px] font-medium text-info">
                          {formatDraftPhase(job.phase, locale)}
                        </span>
                        <span
                          data-testid={`draft-job-timer-${job.job_id}`}
                          className="font-mono text-[10.5px] text-fg-muted tabular-nums"
                        >
                          {t("tasks.aiDraft.strip.elapsedOfTimeout", {
                            elapsed: elapsedSec,
                            timeout: job.timeout_sec,
                          })}
                        </span>
                      </>
                    )}

                    {job.status === "completed" && !isApplied && !hasValidationErrors && (
                      <span className="rounded bg-success-subtle border border-success-line px-1.5 py-0.5 text-[10px] font-semibold text-success">
                        {t("tasks.aiDraft.status.completed")}
                      </span>
                    )}

                    {hasValidationErrors && (
                      <span className="rounded bg-danger-subtle border border-danger-line px-1.5 py-0.5 text-[10px] font-semibold text-danger">
                        {(job.error_count ?? 1) === 1
                          ? t("tasks.aiDraft.strip.validationErrorOne")
                          : t("tasks.aiDraft.strip.validationErrorsCount", {
                              count: job.error_count ?? 1,
                            })}
                      </span>
                    )}

                    {isApplied && (
                      <span className="rounded bg-success-subtle border border-success-line px-1.5 py-0.5 text-[10px] font-semibold text-success">
                        {t("tasks.aiDraft.status.applied")}
                      </span>
                    )}

                    {job.status === "failed" && (
                      <span className="text-[11px] font-semibold text-danger">
                        {t("tasks.aiDraft.status.failed")}
                      </span>
                    )}

                    {job.status === "cancelled" && (
                      <span className="text-[11px] font-medium text-fg-muted">
                        {t("tasks.aiDraft.status.cancelled")}
                      </span>
                    )}

                    {job.attempt > 1 && (
                      <span className="text-[10px] text-fg-muted">
                        {t("tasks.aiDraft.strip.attemptBadge", { attempt: job.attempt })}
                      </span>
                    )}
                  </div>

                  {/* Detail line */}
                  <div className="text-[11px] text-fg-secondary truncate">
                    {job.status === "failed" && job.error
                      ? job.error
                      : isApplied
                      ? appliedParts.length > 0
                        ? appliedParts.join(" · ")
                        : job.summary || t("tasks.aiDraft.strip.appliedSummaryFallback")
                      : job.status === "running" && job.progress_message
                      ? job.progress_message
                      : job.status === "completed" && summaryParts.length > 0
                      ? `${summaryParts.join(" · ")}${job.summary ? ` — ${job.summary}` : ""}`
                      : job.summary || job.prompt}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {job.status === "queued" && (
                    <button
                      type="button"
                      disabled={isBusy || isReadOnly}
                      data-testid={`draft-job-cancel-${job.job_id}`}
                      onClick={() => void onCancelJob(job.job_id)}
                      className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-fg-secondary disabled:opacity-50"
                    >
                      <X className="h-3 w-3" />
                      <span>{t("tasks.aiDraft.strip.cancel")}</span>
                    </button>
                  )}

                  {job.status === "running" && (
                    <>
                      <button
                        type="button"
                        data-testid={`draft-job-view-progress-${job.job_id}`}
                        onClick={() => onOpenProgress(job)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-info-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-info"
                      >
                        <Eye className="h-3 w-3" />
                        <span>{t("tasks.aiDraft.strip.viewProgress")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || isReadOnly}
                        data-testid={`draft-job-cancel-${job.job_id}`}
                        onClick={() => void onCancelJob(job.job_id)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-fg-secondary disabled:opacity-50"
                      >
                        <X className="h-3 w-3" />
                        <span>{t("tasks.aiDraft.strip.cancel")}</span>
                      </button>
                    </>
                  )}

                  {job.status === "completed" && !isApplied && (
                    <>
                      <button
                        type="button"
                        data-testid={`draft-job-review-${job.job_id}`}
                        onClick={() => onOpenPreview(job)}
                        className={`h-7 inline-flex items-center gap-1 rounded-md px-2.5 text-[11px] font-semibold transition ${
                          hasValidationErrors
                            ? "border border-danger-line bg-danger-subtle text-danger hover:opacity-90"
                            : "bg-accent hover:bg-accent-hover text-accent-fg"
                        }`}
                      >
                        <Eye className="h-3 w-3" />
                        <span>
                          {hasValidationErrors
                            ? t("tasks.aiDraft.strip.reviewIssues")
                            : t("tasks.aiDraft.strip.reviewAndApply")}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || isReadOnly}
                        data-testid={`draft-job-retry-${job.job_id}`}
                        onClick={() => onEditAndRetry(job)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] font-medium text-fg-secondary disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{t("tasks.aiDraft.strip.retry")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || isReadOnly}
                        data-testid={`draft-job-dismiss-${job.job_id}`}
                        onClick={() => void onDismissJob(job.job_id)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-muted disabled:opacity-50"
                      >
                        <span>{t("tasks.aiDraft.strip.dismiss")}</span>
                      </button>
                    </>
                  )}

                  {isApplied && (
                    <button
                      type="button"
                      disabled={isBusy || isReadOnly}
                      data-testid={`draft-job-dismiss-${job.job_id}`}
                      onClick={() => void onDismissJob(job.job_id)}
                      className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary disabled:opacity-50"
                    >
                      <span>{t("tasks.aiDraft.strip.dismiss")}</span>
                    </button>
                  )}

                  {(job.status === "failed" || job.status === "cancelled") && (
                    <>
                      <button
                        type="button"
                        disabled={isBusy || isReadOnly}
                        data-testid={`draft-job-retry-${job.job_id}`}
                        onClick={() => onEditAndRetry(job)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle hover:opacity-90 px-2.5 text-[11px] font-medium text-accent-text disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{t("tasks.aiDraft.strip.editAndRetry")}</span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || isReadOnly}
                        data-testid={`draft-job-dismiss-${job.job_id}`}
                        onClick={() => void onDismissJob(job.job_id)}
                        className="h-7 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-muted disabled:opacity-50"
                      >
                        <span>{t("tasks.aiDraft.strip.dismiss")}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
