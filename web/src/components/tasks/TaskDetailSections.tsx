import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  FileCode2,
  Layers,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import type { TaskAskItem, TaskDetailResponse, TaskEventItem } from "@hydra/protocol";
import {
  formatPermissionVerdict,
  formatTaskAskKind,
  formatTaskEventKind,
  formatTaskStatus,
  waitingReasonBadgeClass,
} from "./tasksUtils.js";
import { InteractionCard } from "../InteractionCard.js";
import { Tooltip } from "../Tooltip.js";
import { HumanFormAskCard } from "./HumanFormAskCard.js";
import {
  buildRuntimeInteractionResolvePayload,
  classifyGateEvent,
  extractPermissionDecision,
  formatTaskEventTime,
  formatWaitingReason,
  permissionVerdictBadgeClass,
  permissionVerdictTone,
  readDetailString,
} from "./taskDetailHelpers.js";
import { useTranslation, type Locale, type TranslateFn } from "../../i18n/index.js";

export function TaskDetailWaitingCallout({
  task,
}: {
  task: TaskDetailResponse["task"];
}) {
  const { t, locale } = useTranslation();
  if (task.status !== "ready") return null;
  const waiting = formatWaitingReason(task.waiting_reason, locale);
  if (!waiting) return null;
  return (
    <div
      data-testid="task-waiting-callout"
      className={`rounded-xl border px-3 py-2.5 flex items-start gap-2.5 text-xs ${waitingReasonBadgeClass(
        waiting.kind
      )}`}
    >
      {waiting.kind === "lock" ? (
        <Lock className="h-4 w-4 shrink-0 mt-0.5" />
      ) : (
        <Clock className="h-4 w-4 shrink-0 mt-0.5" />
      )}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-semibold">{waiting.label}</div>
        <div className="text-[11px] opacity-85">
          {t("tasks.waiting.calloutPrefix")}
          <span className="font-mono">{formatTaskStatus("ready", locale)}</span>
          {t("tasks.waiting.calloutSuffix")}
          {waiting.kind === "deps" && task.depends_on && task.depends_on.length > 0 && (
            <span className="ml-1 font-mono">
              {t("tasks.waiting.depsInline", {
                deps: task.depends_on.join(", "),
                chain: task.depends_mode === "chain" ? t("tasks.waiting.depsChainSuffix") : "",
              })}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export function TaskGroupBadge({ taskGroupId }: { taskGroupId?: string }) {
  if (!taskGroupId) return null;
  return (
    <span
      data-testid="task-group-badge"
      className="inline-flex items-center gap-1 rounded border border-accent-line bg-accent-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-accent-text"
    >
      <Layers className="h-3 w-3 shrink-0" />
      {taskGroupId}
    </span>
  );
}

function eventIcon(ev: TaskEventItem) {
  switch (ev.kind) {
    case "command":
      return <Terminal className="h-3.5 w-3.5 text-info shrink-0" />;
    case "file":
      return <FileCode2 className="h-3.5 w-3.5 text-accent-text shrink-0" />;
    case "gate": {
      const status = classifyGateEvent(ev);
      if (status === "skipped") return <Clock className="h-3.5 w-3.5 text-info shrink-0" />;
      if (status === "passed") return <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />;
      return <XCircle className="h-3.5 w-3.5 text-danger shrink-0" />;
    }
    case "permission.decision": {
      const tone = permissionVerdictTone(readDetailString(ev.detail, "verdict"));
      if (tone === "allow") return <ShieldCheck className="h-3.5 w-3.5 text-success shrink-0" />;
      if (tone === "deny") return <ShieldAlert className="h-3.5 w-3.5 text-danger shrink-0" />;
      return <ShieldCheck className="h-3.5 w-3.5 text-warning shrink-0" />;
    }
    case "ask":
      return <AlertTriangle className="h-3.5 w-3.5 text-warning shrink-0" />;
    case "error":
      return <XCircle className="h-3.5 w-3.5 text-danger shrink-0" />;
    case "emit":
      return <ArrowRight className="h-3.5 w-3.5 text-accent-text shrink-0" />;
    default:
      return <Clock className="h-3.5 w-3.5 text-fg-muted shrink-0" />;
  }
}

export function renderTaskDetailOpenAsks(opts: {
  t: TranslateFn;
  locale: Locale;
  openAsks: ReadonlyArray<TaskAskItem>;
  busy: boolean;
  noteByAsk: Record<string, string>;
  onNoteChange: (askId: string, val: string) => void;
  onSendSigned: (action: string, payload: unknown) => void;
}) {
  const { t, locale, openAsks, busy, noteByAsk, onNoteChange, onSendSigned } = opts;
  if (openAsks.length === 0) return null;

  return (
    <div className="space-y-2">
      {openAsks.map((ask) => {
        if (ask.kind === "runtime_interaction" && ask.interaction) {
          const interaction = ask.interaction;
          return (
            <div
              key={ask.id}
              data-testid={`runtime-interaction-ask-${ask.id}`}
              className="rounded-xl border border-warning-line bg-warning-subtle p-3 space-y-2.5"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-warning">
                <ShieldAlert className="h-4 w-4 text-warning shrink-0" />
                <span>
                  {t("tasks.detail.needsYouKind", {
                    kind: formatTaskAskKind(ask.kind, locale),
                  })}
                </span>
              </div>
              <InteractionCard
                interactions={[interaction]}
                submittingId={busy ? interaction.interaction_id : null}
                onRespond={(payload) =>
                  onSendSigned(
                    "resolve_task_ask",
                    buildRuntimeInteractionResolvePayload(ask.id, interaction.kind, payload)
                  )
                }
              />
            </div>
          );
        }

        if (ask.kind === "human_form") {
          return (
            <div
              key={ask.id}
              data-testid={`human-form-drawer-ask-${ask.id}`}
              className="rounded-xl border border-warning-line bg-warning-subtle p-3 space-y-2.5"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-warning">
                <ShieldAlert className="h-4 w-4 text-warning shrink-0" />
                <span>
                  {t("tasks.detail.needsYouKind", {
                    kind: formatTaskAskKind(ask.kind, locale),
                  })}
                </span>
              </div>
              <HumanFormAskCard
                ask={ask}
                busy={busy}
                onSubmitAction={onSendSigned}
              />
            </div>
          );
        }

        const isRemoteFetchAsk =
          ask.kind === "bot_question" && ask.context?.reason === "remote_fetch_failed";
        return (
          <div
            key={ask.id}
            className="rounded-xl border border-warning-line bg-warning-subtle p-3 space-y-2.5"
          >
            <div className="flex items-center gap-2 text-xs font-semibold text-warning">
              <ShieldAlert className="h-4 w-4 text-warning shrink-0" />
              <span>
                {t("tasks.detail.needsYouKind", {
                  kind: formatTaskAskKind(ask.kind, locale),
                })}
              </span>
            </div>
            <p className="text-xs text-fg whitespace-pre-wrap">{ask.prompt}</p>
            <input
              type="text"
              placeholder={t("tasks.detail.feedbackPlaceholder")}
              value={noteByAsk[ask.id] ?? ""}
              onChange={(e) => onNoteChange(ask.id, e.target.value)}
              className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-warning-line"
            />
            <div className="flex flex-wrap gap-2">
              {isRemoteFetchAsk ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onSendSigned("resolve_task_ask", {
                        ask_id: ask.id,
                        decision: "retry",
                        note: noteByAsk[ask.id] ?? "",
                      })
                    }
                    className="h-7 rounded-md bg-success-solid hover:opacity-90 px-3 text-xs font-medium text-accent-fg disabled:opacity-50"
                  >
                    {t("tasks.detail.retryRemote")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onSendSigned("resolve_task_ask", {
                        ask_id: ask.id,
                        decision: "approve",
                        note: noteByAsk[ask.id] ?? "",
                      })
                    }
                    className="h-7 rounded-md border border-accent-line bg-accent-subtle hover:opacity-90 px-3 text-xs font-medium text-accent-text disabled:opacity-50"
                  >
                    {t("tasks.detail.useLocalBranch")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onSendSigned("resolve_task_ask", {
                        ask_id: ask.id,
                        decision: "cancel",
                        note: noteByAsk[ask.id] ?? "",
                      })
                    }
                    className="h-7 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 px-3 text-xs font-medium text-danger disabled:opacity-50"
                  >
                    {t("common.cancel")}
                  </button>
                </>
              ) : (
                <>
                  {ask.kind === "gate_exhausted" ? (
                    <Tooltip content={t("tasks.detail.retryTitle")} side="top">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onSendSigned("resolve_task_ask", {
                            ask_id: ask.id,
                            decision: "retry",
                            note: noteByAsk[ask.id] ?? "",
                          })
                        }
                        className="h-7 rounded-md bg-success-solid hover:opacity-90 px-3 text-xs font-medium text-accent-fg disabled:opacity-50"
                      >
                        {t("tasks.detail.retryTask")}
                      </button>
                    </Tooltip>
                  ) : (
                    <Tooltip
                      content={
                        ask.kind === "human_finish"
                          ? t("tasks.detail.acknowledgeTooltip")
                          : t("tasks.detail.approveTooltip")
                      }
                      side="top"
                    >
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onSendSigned("resolve_task_ask", {
                            ask_id: ask.id,
                            decision:
                              ask.kind === "human_finish" ? "acknowledge" : "approve",
                            note: noteByAsk[ask.id] ?? "",
                          })
                        }
                        className="h-7 rounded-md bg-success-solid hover:opacity-90 px-3 text-xs font-medium text-accent-fg disabled:opacity-50"
                      >
                        {ask.kind === "human_finish"
                          ? t("tasks.detail.acknowledge")
                          : t("tasks.detail.approve")}
                      </button>
                    </Tooltip>
                  )}
                  {(ask.kind === "approval_complete" || ask.kind === "bot_question") && (
                    <Tooltip content={t("tasks.detail.rejectTooltip")} side="top">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          onSendSigned("resolve_task_ask", {
                            ask_id: ask.id,
                            decision: "reject",
                            note: noteByAsk[ask.id] ?? "",
                          })
                        }
                        className="h-7 rounded-md border border-warning-line bg-surface hover:bg-hover px-3 text-xs font-medium text-warning disabled:opacity-50"
                      >
                        {ask.kind === "approval_complete"
                          ? t("tasks.detail.rejectRetry")
                          : t("tasks.detail.reject")}
                      </button>
                    </Tooltip>
                  )}
                  <Tooltip content={t("tasks.detail.cancelTooltip")} side="top">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onSendSigned("resolve_task_ask", {
                          ask_id: ask.id,
                          decision: "cancel",
                          note: noteByAsk[ask.id] ?? "",
                        })
                      }
                      className="h-7 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 px-3 text-xs font-medium text-danger disabled:opacity-50"
                    >
                      {t("tasks.detail.cancelTask")}
                    </button>
                  </Tooltip>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const MAX_SCRIPT_OUTPUT_PANEL_CHARS = 16384;

export function TaskDetailScriptOutputPanel({
  detail,
}: {
  detail: TaskDetailResponse;
}) {
  const { t } = useTranslation();
  const isScriptTask =
    detail.task.assigned_cli === "script" ||
    detail.runs.some((r) => r.agent_type === "script");
  if (!isScriptTask) return null;

  const latestScriptEvent = [...detail.events]
    .reverse()
    .find(
      (ev) =>
        ev.kind === "lifecycle" &&
        ev.detail &&
        (typeof ev.detail.output_tail === "string" ||
          typeof ev.detail.exit_code === "number")
    );

  const eventOutputTail =
    typeof latestScriptEvent?.detail?.output_tail === "string"
      ? latestScriptEvent.detail.output_tail
      : "";
  const deliverableOutputTail =
    typeof detail.task.deliverables?.output_tail === "string"
      ? detail.task.deliverables.output_tail
      : "";
  const rawOutputTail = (eventOutputTail || deliverableOutputTail).trim();
  const outputTail =
    rawOutputTail.length > MAX_SCRIPT_OUTPUT_PANEL_CHARS
      ? rawOutputTail.slice(-MAX_SCRIPT_OUTPUT_PANEL_CHARS)
      : rawOutputTail;

  if (!outputTail && !latestScriptEvent) return null;

  const exitCode =
    typeof latestScriptEvent?.detail?.exit_code === "number"
      ? latestScriptEvent.detail.exit_code
      : null;
  const durationMs =
    typeof latestScriptEvent?.detail?.duration_ms === "number"
      ? latestScriptEvent.detail.duration_ms
      : null;
  const timedOut = latestScriptEvent?.detail?.timed_out === true;

  return (
    <div
      data-testid="script-output-panel"
      className="space-y-1.5 pt-1 border-t border-line-subtle"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 font-medium text-fg-muted uppercase tracking-wider text-[10px]">
          <Terminal className="h-3 w-3 text-info shrink-0" />
          <span>{t("tasks.detail.scriptOutput")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
          {exitCode !== null && (
            <span
              className={`rounded border px-1.5 py-0.5 ${
                exitCode === 0 && !timedOut
                  ? "border-success-line bg-success-subtle text-success"
                  : "border-danger-line bg-danger-subtle text-danger"
              }`}
            >
              {t("tasks.detail.scriptExitCode", { code: exitCode })}
            </span>
          )}
          {durationMs !== null && (
            <span className="rounded border border-line-subtle bg-surface px-1.5 py-0.5 text-fg-muted tabular-nums">
              {t("tasks.detail.scriptDuration", { ms: durationMs })}
            </span>
          )}
          {timedOut && (
            <span className="rounded border border-danger-line bg-danger-subtle px-1.5 py-0.5 text-danger">
              {t("tasks.detail.scriptTimedOut")}
            </span>
          )}
        </div>
      </div>
      {outputTail && (
        <pre
          data-testid="script-output-pre"
          className="font-mono text-[11px] leading-relaxed text-code-fg bg-code border border-line-subtle rounded-lg p-2.5 overflow-x-auto max-h-56 whitespace-pre-wrap break-words"
        >
          {outputTail}
        </pre>
      )}
    </div>
  );
}

export function renderTaskDetailAuditTimeline(opts: {
  t: TranslateFn;
  locale: Locale;
  events: ReadonlyArray<TaskEventItem>;
  expandedEventIds: Record<number, boolean>;
  onToggleExpand: (eventId: number) => void;
}) {
  const { t, locale, events, expandedEventIds, onToggleExpand } = opts;

  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium uppercase tracking-wider text-fg-muted">
        {t("tasks.detail.auditTimeline", { count: events.length })}
      </div>
      {events.length === 0 ? (
        <div className="text-xs text-fg-muted py-3">{t("tasks.detail.noEvents")}</div>
      ) : (
        <div className="space-y-1.5">
          {events.map((ev: TaskEventItem) => {
            const hasDetail = ev.detail && Object.keys(ev.detail).length > 0;
            const isExpanded = Boolean(expandedEventIds[ev.id]);
            const permDecision = extractPermissionDecision(ev);
            return (
              <div
                key={ev.id}
                className="rounded-lg border border-line-subtle bg-elevated px-3 py-2 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="mt-0.5">{eventIcon(ev)}</span>
                    <div className="min-w-0">
                      <span className="font-mono text-[10px] uppercase text-fg-muted mr-1.5">
                        {formatTaskEventKind(ev.kind, locale)}
                      </span>
                      <span className="text-fg break-words">{ev.summary}</span>
                    </div>
                  </div>
                  <span className="text-[10.5px] text-fg-muted tabular-nums shrink-0">
                    {formatTaskEventTime(ev.created_at, locale)}
                  </span>
                </div>
                {permDecision && (
                  <div
                    data-testid={`permission-decision-${ev.id}`}
                    className="mt-1.5 pl-5 flex flex-wrap items-center gap-1.5 text-[11px]"
                  >
                    {permDecision.verdict && (
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${permissionVerdictBadgeClass(
                          permDecision.verdict
                        )}`}
                      >
                        {formatPermissionVerdict(permDecision.verdict, locale)}
                      </span>
                    )}
                    {permDecision.toolKind && (
                      <span className="rounded border border-line-subtle bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                        {permDecision.toolKind}
                      </span>
                    )}
                    {permDecision.toolTitle && (
                      <span className="font-medium text-fg break-all">
                        {permDecision.toolTitle}
                      </span>
                    )}
                    {permDecision.optionId && (
                      <span className="rounded border border-line-subtle bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                        {t("tasks.detail.optionLabel", { id: permDecision.optionId })}
                      </span>
                    )}
                    {permDecision.reason && (
                      <span className="text-fg-muted break-words">— {permDecision.reason}</span>
                    )}
                  </div>
                )}
                {hasDetail && (
                  <div className="mt-1 pl-5">
                    <button
                      type="button"
                      onClick={() => onToggleExpand(ev.id)}
                      className="text-[10.5px] text-fg-muted hover:text-fg underline"
                    >
                      {isExpanded ? t("tasks.detail.hideDetail") : t("tasks.detail.showDetail")}
                    </button>
                    {isExpanded && (
                      <pre className="mt-1 font-mono text-[10.5px] text-code-fg bg-code border border-line-subtle rounded p-2 overflow-x-auto max-h-48">
                        {JSON.stringify(ev.detail, null, 2)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
