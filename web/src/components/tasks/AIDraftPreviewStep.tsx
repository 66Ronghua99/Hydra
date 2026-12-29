import React, { useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  ListChecks,
  Loader2,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import type {
  DraftBotSpec,
  DraftTaskItemSpec,
  TaskHubDraftJob,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { pathBaseName } from "../../utils/pathUtils.js";
import {
  formatContextChips,
  getDraftBotSecurityHighlights,
  getDraftTaskSecurityHighlights,
} from "./tasksUtils.js";

function DraftBotPreviewCard({ bot }: { bot: DraftBotSpec }) {
  const { t } = useTranslation();
  const [showDocs, setShowDocs] = useState(false);
  const securityHighlights = getDraftBotSecurityHighlights(bot);
  const hasHighRisk = securityHighlights.some((h) => h.severity === "danger");

  const budgetChips: string[] = [];
  if (bot.budget?.max_concurrency) {
    budgetChips.push(
      t("tasks.aiDraft.preview.budgetConcurrency", { n: bot.budget.max_concurrency })
    );
  }
  if (bot.budget?.max_retries) {
    budgetChips.push(t("tasks.aiDraft.preview.budgetRetries", { n: bot.budget.max_retries }));
  }
  if (bot.budget?.max_hops) {
    budgetChips.push(t("tasks.aiDraft.preview.budgetMaxHops", { n: bot.budget.max_hops }));
  }
  if (bot.budget?.rate_limit_per_hour) {
    budgetChips.push(
      t("tasks.aiDraft.preview.budgetRateLimit", { n: bot.budget.rate_limit_per_hour })
    );
  }

  return (
    <div
      data-testid={`draft-preview-bot-${bot.id}`}
      className="rounded-xl border border-line bg-surface p-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Bot className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span className="text-xs font-semibold text-fg">{bot.name}</span>
            <span className="font-mono text-[10.5px] text-fg-muted">({bot.id})</span>
          </div>
          {bot.description && (
            <p className="text-[11px] text-fg-muted leading-snug">{bot.description}</p>
          )}
        </div>

        <span className="rounded bg-elevated border border-line-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-fg-secondary shrink-0">
          {bot.runtime.cli}
          {bot.runtime.model ? ` · ${bot.runtime.model}` : ""}
          {bot.runtime.effort ? ` · ${bot.runtime.effort}` : ""}
        </span>
      </div>

      {/* Security Highlight Banner (gates / direct workspace / workspace-write / full-access) */}
      {securityHighlights.length > 0 && (
        <div
          data-testid={`draft-bot-security-warning-${bot.id}`}
          className={`rounded-lg border px-2.5 py-2 space-y-1.5 ${
            hasHighRisk
              ? "border-danger-line bg-danger-subtle"
              : "border-warning-line bg-warning-subtle"
          }`}
        >
          <div
            className={`flex items-center gap-1.5 text-[11px] font-semibold ${
              hasHighRisk ? "text-danger" : "text-warning"
            }`}
          >
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>{t("tasks.aiDraft.preview.securityReviewBanner")}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {securityHighlights.map((item) => {
              const badgeClass =
                item.severity === "danger"
                  ? "border-danger-line bg-surface text-danger font-semibold"
                  : "border-warning-line bg-surface text-warning font-medium";
              let text = "";
              if (item.kind === "permission_full_access") {
                text = t("tasks.aiDraft.preview.secFullAccessBadge");
              } else if (item.kind === "permission_workspace_write") {
                text = t("tasks.aiDraft.preview.secWorkspaceWriteBadge");
              } else if (item.kind === "workspace_direct") {
                text = t("tasks.aiDraft.preview.secDirectWsBadge");
              } else if (item.kind === "agent_mode") {
                text = t("tasks.aiDraft.preview.secAgentModeBadge", {
                  mode: item.agentMode ?? "",
                });
              } else if (item.kind === "gates") {
                text = t("tasks.aiDraft.preview.secGatesBadge", {
                  count: item.gateCount ?? 0,
                });
              }
              return (
                <span
                  key={item.kind}
                  data-security-kind={item.kind}
                  className={`rounded border px-1.5 py-0.5 text-[10.5px] ${badgeClass}`}
                >
                  {text}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Metadata chips */}
      <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
        <span className="rounded bg-elevated px-1.5 py-0.5 text-fg-secondary">
          {t("tasks.bots.wsShort")}
          <span className="font-mono text-fg">{bot.workspace.mode}</span>
        </span>
        <span className="rounded bg-elevated px-1.5 py-0.5 text-fg-secondary">
          {t("tasks.bots.cliShort")}
          <span className="font-mono text-fg">{bot.permissions.cli_permission || "default"}</span>
        </span>
        {bot.runtime.agent_mode?.trim() && (
          <span
            data-testid={`draft-bot-agent-mode-${bot.id}`}
            className="rounded border border-warning-line bg-warning-subtle px-1.5 py-0.5 font-mono text-warning font-medium"
          >
            {t("tasks.aiDraft.preview.agentModeChip", { mode: bot.runtime.agent_mode.trim() })}
          </span>
        )}
        {bot.accepts.length > 0 && (
          <span className="rounded bg-accent-subtle border border-accent-line px-1.5 py-0.5 font-mono text-accent-text">
            {t("tasks.bots.inChip", { types: bot.accepts.join(", ") })}
          </span>
        )}
        {bot.emits && bot.emits.length > 0 && (
          <span className="rounded bg-info-subtle border border-info-line px-1.5 py-0.5 font-mono text-info">
            {t("tasks.bots.outChip", { types: bot.emits.join(", ") })}
          </span>
        )}
        {budgetChips.map((chip) => (
          <span key={chip} className="rounded bg-elevated px-1.5 py-0.5 font-mono text-fg-muted">
            {chip}
          </span>
        ))}
      </div>

      {/* Gates / Triggers / Locks details */}
      {bot.gates && bot.gates.length > 0 && (
        <div className="rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 space-y-1">
          <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
            <Terminal className="h-3 w-3" />
            <span>{t("tasks.aiDraft.preview.gatesLabel")}</span>
          </div>
          <ul className="space-y-0.5">
            {bot.gates.map((g, idx) => (
              <li
                key={`${g.name}-${idx}`}
                className="font-mono text-[10.5px] text-code-fg bg-code rounded px-1.5 py-0.5 break-all"
              >
                <span className="text-fg-muted">{g.name}: </span>
                {g.cmd}
              </li>
            ))}
          </ul>
        </div>
      )}

      {bot.triggers && bot.triggers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-muted">
          <Clock className="h-3 w-3 text-info shrink-0" />
          <span className="font-medium">{t("tasks.aiDraft.preview.triggersLabel")}:</span>
          {bot.triggers.map((tr) => (
            <span
              key={tr.id}
              className="rounded bg-info-subtle border border-info-line px-1.5 py-0.5 font-mono text-info"
            >
              {tr.schedule} → {tr.task_type}
            </span>
          ))}
        </div>
      )}

      {bot.budget?.locks && bot.budget.locks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-muted">
          <Lock className="h-3 w-3 text-warning shrink-0" />
          <span className="font-medium">{t("tasks.aiDraft.preview.locksLabel")}:</span>
          {bot.budget.locks.map((lk) => (
            <span
              key={lk.key}
              className="rounded bg-warning-subtle border border-warning-line px-1.5 py-0.5 font-mono text-warning"
            >
              {lk.key} (limit {lk.limit})
            </span>
          ))}
        </div>
      )}

      {/* Expandable SOUL.md & MEMORY.md */}
      <div className="pt-0.5">
        <button
          type="button"
          data-testid={`draft-bot-soul-toggle-${bot.id}`}
          aria-expanded={showDocs}
          onClick={() => setShowDocs((v) => !v)}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-accent-text hover:underline"
        >
          {showDocs ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
          <span>
            {showDocs
              ? t("tasks.aiDraft.preview.hideSoulMemory")
              : t("tasks.aiDraft.preview.toggleSoulMemory")}
          </span>
        </button>

        {showDocs && (
          <div className="mt-2 space-y-2">
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
                {t("tasks.aiDraft.preview.soulLabel")}
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-line-subtle bg-code px-2.5 py-2 font-mono text-[11px] leading-relaxed text-code-fg whitespace-pre-wrap break-words">
                {bot.soul_md}
              </pre>
            </div>
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">
                {t("tasks.aiDraft.preview.memoryLabel")}
              </div>
              {bot.memory_md ? (
                <pre className="max-h-32 overflow-auto rounded-lg border border-line-subtle bg-code px-2.5 py-2 font-mono text-[11px] leading-relaxed text-code-fg whitespace-pre-wrap break-words">
                  {bot.memory_md}
                </pre>
              ) : (
                <p className="text-[11px] text-fg-muted italic">
                  {t("tasks.aiDraft.preview.memoryEmpty")}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function DraftTaskItemCard({ task, index }: { task: DraftTaskItemSpec; index?: number }) {
  const { t } = useTranslation();
  const fieldChips = formatContextChips(task.fields);
  const securityHighlights = getDraftTaskSecurityHighlights(task);
  const hasHighRisk = securityHighlights.some((h) => h.severity === "danger");
  const grant = task.permission_grant;
  const runtimeOverrideText = [
    task.runtime_override?.model?.trim(),
    task.runtime_override?.effort?.trim(),
  ]
    .filter(Boolean)
    .join(" · ");
  const itemKey = task.ref_id || (index !== undefined ? String(index) : "single");

  return (
    <div
      data-testid={`draft-preview-task-${itemKey}`}
      className="rounded-lg border border-line-subtle bg-surface p-2.5 space-y-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {index !== undefined && (
          <span className="font-mono text-[10.5px] text-fg-muted">#{index + 1}</span>
        )}
        {task.ref_id && (
          <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
            {task.ref_id}
          </span>
        )}
        <span className="rounded bg-accent-subtle border border-accent-line px-1.5 py-0.5 font-mono text-[10px] text-accent-text">
          {task.type}
        </span>
        <span className="font-semibold text-fg break-words">{task.title}</span>
      </div>

      {/* Task permission_grant security highlight banner */}
      {securityHighlights.length > 0 && (
        <div
          data-testid={`draft-task-security-warning-${itemKey}`}
          className={`rounded-lg border px-2 py-1.5 space-y-1 ${
            hasHighRisk
              ? "border-danger-line bg-danger-subtle"
              : "border-warning-line bg-warning-subtle"
          }`}
        >
          <div
            className={`flex items-center gap-1 text-[10.5px] font-semibold ${
              hasHighRisk ? "text-danger" : "text-warning"
            }`}
          >
            <ShieldAlert className="h-3 w-3 shrink-0" />
            <span>{t("tasks.aiDraft.preview.taskSecurityBanner")}</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {securityHighlights.map((item) => {
              const badgeClass =
                item.severity === "danger"
                  ? "border-danger-line bg-surface text-danger font-semibold"
                  : "border-warning-line bg-surface text-warning font-medium";
              const text =
                item.kind === "permission_full_access"
                  ? t("tasks.aiDraft.preview.secFullAccessBadge")
                  : item.kind === "permission_workspace_write"
                  ? t("tasks.aiDraft.preview.secWorkspaceWriteBadge")
                  : t("tasks.aiDraft.preview.secDirectWsBadge");
              return (
                <span
                  key={item.kind}
                  data-security-kind={item.kind}
                  className={`rounded border px-1.5 py-0.5 text-[10px] ${badgeClass}`}
                >
                  {text}
                </span>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
        {task.target_bot_id && (
          <span className="rounded bg-info-subtle border border-info-line px-1.5 py-0.5 font-mono text-info">
            {t("tasks.aiDraft.preview.targetBotChip", { id: task.target_bot_id })}
          </span>
        )}
        {task.depends_on && task.depends_on.length > 0 && (
          <span className="rounded bg-elevated border border-line-subtle px-1.5 py-0.5 font-mono text-fg-secondary">
            {t("tasks.aiDraft.preview.dependsOnChip", { deps: task.depends_on.join(", ") })}
            {task.depends_mode === "chain" ? " · chain" : ""}
          </span>
        )}
        {grant?.workspace_mode && (
          <span
            data-testid={`draft-task-grant-ws-${itemKey}`}
            className={`rounded border px-1.5 py-0.5 font-mono ${
              grant.workspace_mode === "direct"
                ? "border-danger-line bg-danger-subtle text-danger font-semibold"
                : "border-line-subtle bg-elevated text-fg-secondary"
            }`}
          >
            {t("tasks.aiDraft.preview.taskGrantWorkspace", { mode: grant.workspace_mode })}
          </span>
        )}
        {grant?.cli_permission && (
          <span
            data-testid={`draft-task-grant-cli-${itemKey}`}
            className={`rounded border px-1.5 py-0.5 font-mono ${
              grant.cli_permission === "full-access"
                ? "border-danger-line bg-danger-subtle text-danger font-semibold"
                : grant.cli_permission === "workspace-write"
                ? "border-warning-line bg-warning-subtle text-warning font-medium"
                : "border-line-subtle bg-elevated text-fg-secondary"
            }`}
          >
            {t("tasks.aiDraft.preview.taskGrantCliPerm", { perm: grant.cli_permission })}
          </span>
        )}
        {grant?.approval_on_start && (
          <span className="rounded border border-info-line bg-info-subtle px-1.5 py-0.5 text-info">
            {t("tasks.aiDraft.preview.taskGrantApprovalStart")}
          </span>
        )}
        {grant?.approval_on_complete && (
          <span
            data-testid={`draft-task-grant-approval-${itemKey}`}
            className="rounded border border-info-line bg-info-subtle px-1.5 py-0.5 text-info"
          >
            {t("tasks.aiDraft.preview.taskGrantApprovalComplete")}
          </span>
        )}
        {typeof grant?.emit_tasks === "boolean" && (
          <span className="rounded border border-line-subtle bg-elevated px-1.5 py-0.5 font-mono text-fg-secondary">
            {t("tasks.aiDraft.preview.taskGrantEmitTasks", { val: String(grant.emit_tasks) })}
          </span>
        )}
        {runtimeOverrideText && (
          <span
            data-testid={`draft-task-runtime-override-${itemKey}`}
            className="rounded border border-accent-line bg-accent-subtle px-1.5 py-0.5 font-mono text-accent-text"
          >
            {t("tasks.aiDraft.preview.taskRuntimeOverride", { runtime: runtimeOverrideText })}
          </span>
        )}
        {fieldChips.map((chip) => (
          <span
            key={chip.key}
            className="rounded bg-surface-subtle border border-line-subtle px-1.5 py-0.5 font-mono text-fg-secondary break-all"
          >
            {chip.key}={chip.value}
          </span>
        ))}
      </div>

      {task.body_md && (
        <pre className="max-h-28 overflow-auto rounded-md border border-line-subtle bg-surface-subtle px-2 py-1.5 font-sans text-[11px] leading-relaxed text-fg-secondary whitespace-pre-wrap break-words">
          {task.body_md}
        </pre>
      )}
    </div>
  );
}

export interface AIDraftPreviewStepProps {
  job: TaskHubDraftJob;
  loadingDetail: boolean;
  loadError: string;
  applyError: string;
  applying: boolean;
  isReadOnly: boolean;
  trustBots: boolean;
  dispatchKickoff: boolean;
  onTrustBotsChange: (next: boolean) => void;
  onDispatchKickoffChange: (next: boolean) => void;
  onApply: () => void;
  onRefineAndRetry: () => void;
  onDismiss: () => void;
  onClose: () => void;
}

export function AIDraftPreviewStep({
  job,
  loadingDetail,
  loadError,
  applyError,
  applying,
  isReadOnly,
  trustBots,
  dispatchKickoff,
  onTrustBotsChange,
  onDispatchKickoffChange,
  onApply,
  onRefineAndRetry,
  onDismiss,
  onClose,
}: AIDraftPreviewStepProps) {
  const { t } = useTranslation();
  const [warningsOpen, setWarningsOpen] = useState(false);

  const preview = job.preview;
  const validation = job.validation;
  const isApplied = Boolean(job.applied_at && job.applied_at > 0);
  const isValid = Boolean(validation?.valid);
  const bots = preview?.bots ?? [];
  const taskTypes = preview?.task_types ?? [];
  const hasKickoff = Boolean(preview?.task || preview?.task_group);
  const showKickoffToggle = job.mode === "workflow" && hasKickoff && !isApplied;

  const warnings = validation?.warnings ?? [];
  const generalErrors = validation?.errors ?? [];
  const botConflicts = validation?.bot_conflicts ?? [];
  const taskTypeConflicts = validation?.task_type_conflicts ?? [];
  const botErrorsEntries = Object.entries(validation?.bot_errors ?? {});
  const previewGroups = validation?.preview_groups ?? [];

  const scopeDisplay = job.scope_root
    ? job.project_name || pathBaseName(job.scope_root, job.scope_root) || job.scope_root
    : t("common.global");

  const canApply =
    !loadingDetail && !applying && !isApplied && !isReadOnly && isValid && Boolean(preview);

  return (
    <div data-testid="draft-preview-view" className="flex flex-col min-h-0 flex-1">
      <div className="p-4 space-y-4 overflow-y-auto flex-1 min-h-0">
        {loadingDetail && (
          <div className="py-10 flex items-center justify-center gap-2 text-xs text-fg-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("tasks.aiDraft.progress.loadingPreview")}</span>
          </div>
        )}

        {loadError && (
          <div className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger">
            {loadError}
          </div>
        )}

        {applyError && (
          <div
            data-testid="draft-apply-error"
            className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
          >
            {applyError}
          </div>
        )}

        {isApplied && (
          <div
            data-testid="draft-applied-banner"
            className="rounded-xl border border-success-line bg-success-subtle px-3 py-2.5 flex items-center gap-2 text-xs font-semibold text-success"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{t("tasks.aiDraft.preview.appliedBanner")}</span>
          </div>
        )}

        {/* Validation Banner */}
        {!loadingDetail && validation && (
          <div
            data-testid="draft-validation-banner"
            data-valid={isValid ? "true" : "false"}
            className={`rounded-xl border px-3 py-2.5 space-y-2 ${
              isValid
                ? "border-success-line bg-success-subtle"
                : "border-danger-line bg-danger-subtle"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={`flex items-center gap-1.5 text-xs font-semibold ${
                  isValid ? "text-success" : "text-danger"
                }`}
              >
                {isValid ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                )}
                <span>
                  {isValid
                    ? t("tasks.aiDraft.preview.validationPassed")
                    : t("tasks.aiDraft.preview.validationFailed")}
                </span>
              </div>

              {warnings.length > 0 && (
                <button
                  type="button"
                  data-testid="draft-warnings-toggle"
                  aria-expanded={warningsOpen}
                  onClick={() => setWarningsOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning"
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span>{t("tasks.aiDraft.preview.warningsToggle", { count: warnings.length })}</span>
                  {warningsOpen ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>

            {warningsOpen && warnings.length > 0 && (
              <ul className="rounded-lg border border-warning-line bg-surface px-2.5 py-2 space-y-1 text-[11px] text-warning list-disc list-inside">
                {warnings.map((w, idx) => (
                  <li key={`w-${idx}`} className="break-words">
                    {w}
                  </li>
                ))}
              </ul>
            )}

            {!isValid && (
              <div className="space-y-2 text-[11.5px] text-danger">
                {botConflicts.length > 0 && (
                  <div className="space-y-0.5">
                    <div className="font-semibold">{t("tasks.aiDraft.preview.botConflicts")}</div>
                    <div className="flex flex-wrap gap-1">
                      {botConflicts.map((id) => (
                        <span
                          key={id}
                          className="rounded border border-danger-line bg-surface px-1.5 py-0.5 font-mono text-[10.5px]"
                        >
                          {id}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {taskTypeConflicts.length > 0 && (
                  <div className="space-y-0.5">
                    <div className="font-semibold">
                      {t("tasks.aiDraft.preview.taskTypeConflicts")}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {taskTypeConflicts.map((name) => (
                        <span
                          key={name}
                          className="rounded border border-danger-line bg-surface px-1.5 py-0.5 font-mono text-[10.5px]"
                        >
                          {name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {botErrorsEntries.length > 0 && (
                  <div className="space-y-0.5">
                    <div className="font-semibold">{t("tasks.aiDraft.preview.botErrors")}</div>
                    <ul className="list-disc list-inside space-y-0.5">
                      {botErrorsEntries.map(([bid, msg]) => (
                        <li key={bid} className="break-words">
                          <span className="font-mono font-semibold">{bid}:</span> {msg}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {generalErrors.length > 0 && (
                  <div className="space-y-0.5">
                    <div className="font-semibold">{t("tasks.aiDraft.preview.generalErrors")}</div>
                    <ul className="list-disc list-inside space-y-0.5">
                      {generalErrors.map((e, idx) => (
                        <li key={`err-${idx}`} className="break-words">
                          {e}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Summary Card */}
        {!loadingDetail && preview && (
          <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                {t("tasks.aiDraft.preview.summaryHeading")}
              </span>
              <span className="rounded border border-line-subtle bg-elevated px-1.5 py-0.5 text-[10.5px] text-fg-secondary">
                {scopeDisplay}
              </span>
            </div>
            <p className="text-xs text-fg leading-relaxed break-words">{preview.summary}</p>
          </div>
        )}

        {/* Pipeline Flow Preview */}
        {!loadingDetail && previewGroups.length > 0 && (
          <section data-testid="draft-preview-pipeline" className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <Layers className="h-3.5 w-3.5 text-accent-text" />
              <span>{t("tasks.aiDraft.preview.pipelineHeading")}</span>
            </div>
            <div className="space-y-2">
              {previewGroups.map((g) => {
                const maxHops = bots.reduce(
                  (acc, b) => Math.max(acc, b.budget?.max_hops ?? 0),
                  0
                );
                return (
                  <div
                    key={g.id}
                    className="rounded-xl border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5 overflow-x-auto"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="font-semibold text-fg">{g.name}</span>
                      {g.has_cycle && (
                        <span className="rounded bg-warning-subtle border border-warning-line px-1.5 py-0.5 text-[10px] font-medium text-warning">
                          {maxHops > 0
                            ? t("tasks.aiDraft.preview.cyclicMaxHops", { hops: maxHops })
                            : t("tasks.bots.cyclicBadge")}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                      {g.edges.map((edge, idx) => (
                        <div
                          key={`${edge.from_bot_id}-${edge.task_type}-${edge.to_bot_id}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface px-1.5 py-0.5"
                        >
                          <span className="font-mono text-fg-secondary">
                            {edge.from_bot_id ? `[${edge.from_bot_id}]` : t("tasks.bots.entryNode")}
                          </span>
                          <ArrowRight className="h-2.5 w-2.5 text-fg-faint" />
                          <span className="rounded bg-accent-subtle px-1 py-0.5 font-mono text-[10px] text-accent-text">
                            {edge.task_type}
                          </span>
                          {edge.to_bot_id && (
                            <>
                              <ArrowRight className="h-2.5 w-2.5 text-fg-faint" />
                              {edge.to_bot_id === "human" ? (
                                <span className="rounded bg-warning-subtle border border-warning-line px-1 py-0.5 font-mono text-[10px] text-warning">
                                  {t("tasks.bots.humanNode")}
                                </span>
                              ) : (
                                <span className="font-mono text-success">[{edge.to_bot_id}]</span>
                              )}
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Task Types */}
        {!loadingDetail && taskTypes.length > 0 && (
          <section data-testid="draft-preview-task-types" className="space-y-2">
            <div className="text-xs font-semibold text-fg">
              {t("tasks.aiDraft.preview.taskTypesHeading", { count: taskTypes.length })}
            </div>
            <div className="space-y-2">
              {taskTypes.map((tt) => {
                const fieldEntries = Object.entries(tt.fields ?? {});
                return (
                  <div
                    key={tt.name}
                    className="rounded-xl border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-mono font-semibold text-accent-text">{tt.name}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                          tt.reused_existing
                            ? "border-line bg-elevated text-fg-muted"
                            : "border-success-line bg-success-subtle text-success"
                        }`}
                      >
                        {tt.reused_existing
                          ? t("tasks.aiDraft.preview.reusedExisting")
                          : t("tasks.aiDraft.preview.newTypeBadge")}
                      </span>
                      {tt.description && (
                        <span className="text-[11px] text-fg-muted">{tt.description}</span>
                      )}
                    </div>

                    {fieldEntries.length > 0 && (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-[10.5px] border-collapse">
                          <thead>
                            <tr className="border-b border-line-subtle text-fg-muted">
                              <th className="py-1 pr-2 font-medium">
                                {t("tasks.aiDraft.preview.fieldColName")}
                              </th>
                              <th className="py-1 pr-2 font-medium">
                                {t("tasks.aiDraft.preview.fieldColType")}
                              </th>
                              <th className="py-1 pr-2 font-medium">
                                {t("tasks.aiDraft.preview.fieldColRequired")}
                              </th>
                              <th className="py-1 font-medium">
                                {t("tasks.aiDraft.preview.fieldColDefault")}
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {fieldEntries.map(([fname, fspec]) => (
                              <tr key={fname} className="border-b border-line-subtle/50 last:border-0">
                                <td className="py-1 pr-2 font-mono text-fg">{fname}</td>
                                <td className="py-1 pr-2 font-mono text-fg-secondary">
                                  {fspec.type}
                                  {fspec.values && fspec.values.length > 0
                                    ? ` (${fspec.values.join("|")})`
                                    : ""}
                                </td>
                                <td className="py-1 pr-2 text-fg-secondary">
                                  {fspec.required ? "✓" : "—"}
                                </td>
                                <td className="py-1 font-mono text-fg-muted">
                                  {fspec.default !== undefined ? String(fspec.default) : "—"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Bots Preview */}
        {!loadingDetail && bots.length > 0 && (
          <section data-testid="draft-preview-bots" className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
              <Bot className="h-3.5 w-3.5 text-accent-text" />
              <span>{t("tasks.aiDraft.preview.botsHeading", { count: bots.length })}</span>
            </div>
            <div className="space-y-2">
              {bots.map((bot) => (
                <DraftBotPreviewCard key={bot.id} bot={bot} />
              ))}
            </div>
          </section>
        )}

        {/* Task / TaskGroup / Optional Kickoff */}
        {!loadingDetail && preview && hasKickoff && (
          <section data-testid="draft-preview-tasks" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <ListChecks className="h-3.5 w-3.5 text-accent-text" />
                <span>
                  {job.mode === "workflow"
                    ? t("tasks.aiDraft.preview.kickoffHeading")
                    : preview.task_group
                    ? t("tasks.aiDraft.preview.taskGroupHeading", {
                        count: preview.task_group.tasks.length,
                      })
                    : t("tasks.aiDraft.preview.taskHeading")}
                </span>
              </div>

              {showKickoffToggle && (
                <label className="inline-flex items-center gap-1.5 text-xs text-fg-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="draft-apply-kickoff-checkbox"
                    checked={dispatchKickoff}
                    onChange={(e) => onDispatchKickoffChange(e.target.checked)}
                  />
                  <span>{t("tasks.aiDraft.preview.dispatchKickoffLabel")}</span>
                </label>
              )}
            </div>

            {preview.task && <DraftTaskItemCard task={preview.task} />}

            {preview.task_group && (
              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2.5">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-fg">{preview.task_group.title}</div>
                  {preview.task_group.description && (
                    <p className="text-[11px] text-fg-muted">{preview.task_group.description}</p>
                  )}
                  <div className="flex flex-wrap gap-1.5 text-[10.5px]">
                    {formatContextChips(preview.task_group.context).map((chip) => (
                      <span
                        key={chip.key}
                        className="rounded border border-line-subtle bg-surface px-1.5 py-0.5 font-mono text-fg-secondary"
                      >
                        {chip.key}: {chip.value}
                      </span>
                    ))}
                    {Object.entries(preview.task_group.bot_limits ?? {}).map(([bid, limit]) => (
                      <span
                        key={bid}
                        className="rounded border border-info-line bg-info-subtle px-1.5 py-0.5 font-mono text-info"
                      >
                        {t("tasks.needsYou.limitChip", { botId: bid, limit })}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  {preview.task_group.tasks.map((item, idx) => (
                    <DraftTaskItemCard
                      key={item.ref_id || `${item.type}-${idx}`}
                      task={item}
                      index={idx}
                    />
                  ))}
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      {/* Sticky Footer: Explicit Trust Checkbox + Apply / Retry / Dismiss */}
      <div className="px-4 py-3 border-t border-line-subtle bg-surface-subtle space-y-2.5 shrink-0 safe-pb">
        {!isApplied && bots.length > 0 && (
          <div className="space-y-1">
            <label className="flex items-start gap-2 text-xs text-fg cursor-pointer">
              <input
                type="checkbox"
                data-testid="draft-apply-trust-checkbox"
                checked={trustBots}
                disabled={applying || !isValid}
                onChange={(e) => onTrustBotsChange(e.target.checked)}
                className="mt-0.5 shrink-0"
              />
              <span className="font-medium leading-snug">
                {t("tasks.aiDraft.preview.trustCheckboxLabel", { count: bots.length })}
              </span>
            </label>
            {!trustBots && (
              <p
                data-testid="draft-trust-unchecked-hint"
                className="pl-5 text-[11px] text-fg-muted leading-snug"
              >
                {t("tasks.aiDraft.preview.trustUncheckedHint")}
              </p>
            )}
            {!trustBots && showKickoffToggle && dispatchKickoff && (
              <p className="pl-5 text-[11px] text-warning leading-snug">
                {t("tasks.aiDraft.preview.kickoffUntrustedHint")}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!isApplied && (
              <button
                type="button"
                data-testid="draft-preview-retry-btn"
                disabled={applying || isReadOnly}
                onClick={onRefineAndRetry}
                className="h-9 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t("tasks.aiDraft.preview.refineAndRetry")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="draft-preview-dismiss-btn"
              disabled={applying || isReadOnly}
              onClick={onDismiss}
              className="h-9 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs text-fg-muted disabled:opacity-50"
            >
              {t("tasks.aiDraft.strip.dismiss")}
            </button>
          </div>

          <div className="flex items-center gap-2">
            {isApplied ? (
              <button
                type="button"
                onClick={onClose}
                className="h-9 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg"
              >
                {t("common.close")}
              </button>
            ) : (
              <button
                type="button"
                data-testid="draft-apply-btn"
                disabled={!canApply}
                onClick={onApply}
                className="h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {applying ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{t("tasks.aiDraft.preview.applyingBtn")}</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>
                      {job.mode === "task"
                        ? t("tasks.aiDraft.preview.dispatchTasks")
                        : t("tasks.aiDraft.preview.applyToScope")}
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
