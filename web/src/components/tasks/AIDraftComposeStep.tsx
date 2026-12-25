import React, { useMemo } from "react";
import {
  AlertTriangle,
  Bot,
  FolderGit2,
  ListChecks,
  Loader2,
  Sparkles,
  Workflow,
} from "lucide-react";
import type {
  CLICatalog,
  ProjectScopeSummary,
  TaskHubDraftMode,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { CoworkerRuntimeFields } from "../coworkers/CoworkerRuntimeFields.js";
import {
  defaultDraftTimeoutSec,
  TASKHUB_DRAFT_PROMPT_MAX_BYTES,
  TASKHUB_DRAFT_TIMEOUT_PRESETS,
  utf8ByteLength,
} from "./tasksUtils.js";

const DRAFT_MODES: ReadonlyArray<TaskHubDraftMode> = ["task", "bot", "workflow"];

export interface AIDraftComposeStepProps {
  mode: TaskHubDraftMode;
  scopeRoot: string;
  scopes: ReadonlyArray<ProjectScopeSummary>;
  prompt: string;
  cli: string;
  model: string;
  effort: string;
  timeoutSec: number;
  retryJobId: string | null;
  isReadOnly: boolean;
  submitting: boolean;
  error: string;
  catalog: CLICatalog | null;
  catalogLoading: boolean;
  catalogError: string;
  catalogReadyForCli: boolean;
  onModeChange: (nextMode: TaskHubDraftMode) => void;
  onScopeChange: (nextScope: string) => void;
  onPromptChange: (nextPrompt: string) => void;
  onCliChange: (nextCli: string) => void;
  onModelChange: (nextModel: string) => void;
  onEffortChange: (nextEffort: string) => void;
  onTimeoutChange: (nextTimeout: number) => void;
  onSubmit: () => void;
  onClose: () => void;
}

export function AIDraftComposeStep({
  mode,
  scopeRoot,
  scopes,
  prompt,
  cli,
  model,
  effort,
  timeoutSec,
  retryJobId,
  isReadOnly,
  submitting,
  error,
  catalog,
  catalogLoading,
  catalogError,
  catalogReadyForCli,
  onModeChange,
  onScopeChange,
  onPromptChange,
  onCliChange,
  onModelChange,
  onEffortChange,
  onTimeoutChange,
  onSubmit,
  onClose,
}: AIDraftComposeStepProps) {
  const { t } = useTranslation();

  const promptBytes = useMemo(() => utf8ByteLength(prompt), [prompt]);
  const promptTooLarge = promptBytes > TASKHUB_DRAFT_PROMPT_MAX_BYTES;
  const selectedScopeMeta = useMemo(
    () => scopes.find((s) => s.scope_root === scopeRoot),
    [scopes, scopeRoot]
  );

  const examplePrompts = useMemo(() => {
    if (mode === "bot") {
      return [t("tasks.aiDraft.example.bot.1"), t("tasks.aiDraft.example.bot.2")];
    }
    if (mode === "workflow") {
      return [t("tasks.aiDraft.example.workflow.1"), t("tasks.aiDraft.example.workflow.2")];
    }
    return [t("tasks.aiDraft.example.task.1"), t("tasks.aiDraft.example.task.2")];
  }, [mode, t]);

  const modeDescription =
    mode === "bot"
      ? t("tasks.aiDraft.modeDesc.bot")
      : mode === "workflow"
      ? t("tasks.aiDraft.modeDesc.workflow")
      : t("tasks.aiDraft.modeDesc.task");

  const promptPlaceholder =
    mode === "bot"
      ? t("tasks.aiDraft.modal.promptPlaceholder.bot")
      : mode === "workflow"
      ? t("tasks.aiDraft.modal.promptPlaceholder.workflow")
      : t("tasks.aiDraft.modal.promptPlaceholder.task");

  const defaultTimeout = defaultDraftTimeoutSec(mode);
  const canSubmit = !submitting && !isReadOnly && !promptTooLarge && prompt.trim().length > 0;

  return (
    <div className="flex flex-col min-h-0 flex-1">
      <div className="p-4 space-y-4 overflow-y-auto flex-1 min-h-0">
        {isReadOnly && (
          <div
            data-testid="draft-readonly-warning"
            className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning flex items-start gap-2"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{t("tasks.aiDraft.modal.readOnlyBlocked")}</span>
          </div>
        )}

        {retryJobId && (
          <div
            data-testid="draft-retry-banner"
            className="rounded-lg border border-accent-line bg-accent-subtle px-3 py-2 text-xs text-accent-text"
          >
            {t("tasks.aiDraft.modal.retryBanner", { jobId: retryJobId })}
          </div>
        )}

        {error && (
          <div
            data-testid="draft-compose-error"
            className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
          >
            {error}
          </div>
        )}

        {/* Mode Segmented Control */}
        <div className="space-y-2">
          <div
            role="radiogroup"
            aria-label={t("tasks.aiDraft.modal.modeAria")}
            className="grid grid-cols-3 gap-1.5 rounded-xl border border-line bg-surface-subtle p-1"
          >
            {DRAFT_MODES.map((m) => {
              const active = mode === m;
              const Icon = m === "task" ? ListChecks : m === "bot" ? Bot : Workflow;
              const label =
                m === "task"
                  ? t("tasks.aiDraft.mode.task")
                  : m === "bot"
                  ? t("tasks.aiDraft.mode.bot")
                  : t("tasks.aiDraft.mode.workflow");
              return (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={Boolean(retryJobId) || submitting}
                  data-testid={`draft-mode-${m}`}
                  onClick={() => onModeChange(m)}
                  className={`h-9 inline-flex items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium transition disabled:opacity-60 ${
                    active
                      ? "bg-accent text-accent-fg shadow-sm"
                      : "text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
          <p className="text-[11.5px] text-fg-muted leading-snug">{modeDescription}</p>
        </div>

        {/* Target Scope */}
        <div className="space-y-1">
          <label className="block space-y-1 text-xs">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("tasks.aiDraft.modal.scopeLabel")}
            </span>
            <select
              data-testid="draft-scope-select"
              value={scopeRoot}
              disabled={Boolean(retryJobId) || submitting}
              onChange={(e) => onScopeChange(e.target.value)}
              className="w-full min-w-0 rounded-lg border border-line bg-input px-2.5 py-2 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-60"
            >
              {scopes.map((sc) => (
                <option key={sc.scope_root || "__global"} value={sc.scope_root}>
                  {sc.scope_root
                    ? `${sc.name}${sc.is_git_repo ? ` [${t("tasks.aiDraft.modal.scopeGitBadge")}]` : ""}`
                    : t("common.global")}
                </option>
              ))}
            </select>
          </label>
          {selectedScopeMeta && !selectedScopeMeta.is_git_repo && mode !== "task" && (
            <p className="inline-flex items-center gap-1.5 text-[11px] text-fg-muted">
              <FolderGit2 className="h-3 w-3 shrink-0" />
              <span>{t("tasks.aiDraft.modal.scopeNonGitHint")}</span>
            </p>
          )}
        </div>

        {/* Prompt Input + Example Chips */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="draft-prompt-textarea"
              className="text-[11px] font-medium text-fg-secondary"
            >
              {t("tasks.aiDraft.modal.promptLabel")}
            </label>
            <span
              data-testid="draft-prompt-bytes"
              className={`font-mono text-[10.5px] tabular-nums ${
                promptTooLarge ? "text-danger font-semibold" : "text-fg-muted"
              }`}
            >
              {t("tasks.aiDraft.modal.promptBytesCount", {
                used: promptBytes,
                max: TASKHUB_DRAFT_PROMPT_MAX_BYTES,
              })}
            </span>
          </div>

          <textarea
            id="draft-prompt-textarea"
            data-testid="draft-prompt-input"
            rows={4}
            disabled={submitting}
            placeholder={promptPlaceholder}
            value={prompt}
            onChange={(e) => onPromptChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
                e.preventDefault();
                onSubmit();
              }
            }}
            className={`w-full min-w-0 rounded-xl border bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none ${
              promptTooLarge
                ? "border-danger-line focus:border-danger-line"
                : "border-line focus:border-accent-line"
            }`}
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span className="text-[10.5px] text-fg-muted shrink-0">
                {t("tasks.aiDraft.examplesLabel")}:
              </span>
              {examplePrompts.map((sample, idx) => (
                <button
                  key={`${mode}-${idx}`}
                  type="button"
                  disabled={submitting}
                  data-testid={`draft-example-chip-${idx}`}
                  onClick={() => onPromptChange(sample)}
                  className="max-w-full text-left rounded-md border border-line-subtle bg-surface-subtle hover:bg-hover px-2 py-1 text-[11px] text-fg-secondary transition truncate"
                  title={sample}
                >
                  {sample}
                </button>
              ))}
            </div>
            <span className="text-[10.5px] text-fg-faint shrink-0">
              {t("tasks.aiDraft.modal.promptShortcutHint")}
            </span>
          </div>
        </div>

        {/* Runtime Fields (Orthogonal CLI / Model / Effort) */}
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2.5">
          <div className="text-[11px] font-semibold text-fg-secondary">
            {t("tasks.aiDraft.modal.runtimeSection")}
          </div>
          <CoworkerRuntimeFields
            cli={cli}
            model={model}
            effort={effort}
            showPermission={false}
            mode="create"
            layout="three-col"
            catalog={catalog}
            catalogLoading={catalogLoading}
            catalogError={catalogError}
            catalogReadyForCli={catalogReadyForCli}
            disabled={submitting}
            onCliChange={onCliChange}
            onModelChange={onModelChange}
            onEffortChange={onEffortChange}
          />
        </div>

        {/* Timeout Preset */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
          <label className="space-y-1 text-xs min-w-0">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("tasks.aiDraft.modal.timeoutLabel")}
            </span>
            <select
              data-testid="draft-timeout-select"
              value={timeoutSec}
              disabled={submitting}
              onChange={(e) => onTimeoutChange(Number(e.target.value))}
              className="w-full min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
            >
              {TASKHUB_DRAFT_TIMEOUT_PRESETS.map((sec) => (
                <option key={sec} value={sec}>
                  {sec === defaultTimeout
                    ? t("tasks.aiDraft.modal.timeoutDefaultTag", { sec })
                    : t("tasks.aiDraft.modal.timeoutOption", { sec })}
                </option>
              ))}
            </select>
          </label>
          <p className="text-[11px] text-fg-muted leading-snug">
            {t("tasks.aiDraft.modal.asyncHint")}
          </p>
        </div>
      </div>

      {/* Footer */}
      <div className="px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-end gap-2 shrink-0 safe-pb">
        <button
          type="button"
          onClick={onClose}
          className="h-9 rounded-lg border border-line bg-surface hover:bg-hover px-3.5 text-xs font-medium text-fg-secondary"
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          data-testid="draft-submit-btn"
          disabled={!canSubmit}
          onClick={onSubmit}
          className="h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg disabled:opacity-50"
        >
          {submitting ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t("tasks.aiDraft.modal.startingBtn")}</span>
            </>
          ) : (
            <>
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {retryJobId
                  ? t("tasks.aiDraft.modal.retryStartBtn")
                  : t("tasks.aiDraft.modal.startBtn")}
              </span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
