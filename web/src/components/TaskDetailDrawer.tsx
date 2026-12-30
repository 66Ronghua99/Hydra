import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitBranch,
  Play,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";
import {
  ActionGetTaskDetail,
  type HydraClient,
  type SessionSummary,
  type TaskDetailResponse,
  type WriteSigner,
} from "@hydra/protocol";
import {
  formatTaskStatus,
  statusBadgeClass,
  waitingReasonBadgeClass,
} from "./tasks/tasksUtils.js";
import { Tooltip } from "./Tooltip.js";
import {
  canResumeTask,
  classifyGateEvent,
  deriveBotSessionStatus,
  formatWaitingReason,
} from "./tasks/taskDetailHelpers.js";
import {
  TaskDetailScriptOutputPanel,
  TaskDetailWaitingCallout,
  TaskGroupBadge,
  renderTaskDetailAuditTimeline,
  renderTaskDetailOpenAsks,
} from "./tasks/TaskDetailSections.js";
import { ExecutorKindBadge } from "./tasks/ExecutorKindBadge.js";
import { useTranslation } from "../i18n/index.js";

export { statusBadgeClass };
export {
  buildRuntimeInteractionResolvePayload,
  canResumeTask,
  classifyGateEvent,
  deriveBotSessionStatus,
  extractPermissionDecision,
  formatWaitingReason,
  permissionVerdictTone,
  type WaitingReasonMeta,
} from "./tasks/taskDetailHelpers.js";
export { TaskDetailWaitingCallout, TaskGroupBadge } from "./tasks/TaskDetailSections.js";

interface Props {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  taskId: string;
  onClose: () => void;
  onSelectTask: (taskId: string) => void;
  onOpenBotSession: (opts: {
    machineId: string;
    agentType: string;
    sessionId: string;
    projectPath: string;
    title: string;
    status?: SessionSummary["status"];
  }) => void;
  onRequestUnlock: () => void;
  onMutated: () => void;
}

export function TaskDetailDrawer({
  client,
  vault,
  machineId,
  taskId,
  onClose,
  onSelectTask,
  onOpenBotSession,
  onRequestUnlock,
  onMutated,
}: Props) {
  const { t, locale } = useTranslation();
  const [detail, setDetail] = useState<TaskDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [noteByAsk, setNoteByAsk] = useState<Record<string, string>>({});
  const [expandedEventIds, setExpandedEventIds] = useState<Record<number, boolean>>({});
  const reqSeqRef = useRef(0);

  const loadDetail = async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const resp = await client.rpc<TaskDetailResponse>(machineId, ActionGetTaskDetail, {
        task_id: taskId,
      });
      if (seq !== reqSeqRef.current) return;
      if (resp.error) setErr(resp.error.message);
      else if (resp.payload) setDetail(resp.payload);
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setErr(e instanceof Error ? e.message : t("tasks.detail.loadFailed"));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machineId, taskId]);

  const sendSigned = async (action: string, payload: unknown) => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const env = await vault.signWriteEnvelope(machineId, action, payload);
      const resp = await client.rpc(machineId, action, env);
      if (resp.error) {
        setErr(resp.error.message);
        return;
      }
      await loadDetail();
      onMutated();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("tasks.detail.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const latestSessionRun = detail?.runs
    .slice()
    .reverse()
    .find((r) => r.session_id && r.agent_type);

  const openAsks = (detail?.asks ?? []).filter((a) => a.status === "open");
  const gateEvents = (detail?.events ?? []).filter((e) => e.kind === "gate");

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-overlay" onClick={onClose}>
      <div
        role="dialog"
        aria-label={t("tasks.detail.dialogAria")}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl h-full bg-surface border-l border-line flex flex-col overflow-hidden shadow-2xl"
      >
        <div className="px-3 sm:px-4 py-2.5 sm:py-3 border-b border-line-subtle flex items-center justify-between gap-2 shrink-0 bg-surface-subtle">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] text-fg-muted">{taskId}</span>
              {detail && (
                <span
                  className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium ${statusBadgeClass(
                    detail.task.status
                  )}`}
                >
                  {formatTaskStatus(detail.task.status, locale)}
                </span>
              )}
              {detail && (
                <span className="rounded border border-line-subtle bg-elevated px-1.5 py-0.5 font-mono text-[10.5px] text-fg-secondary">
                  {detail.task.type}
                </span>
              )}
              {detail && <TaskGroupBadge taskGroupId={detail.task.task_group_id} />}
            </div>
            <h2 className="text-sm font-semibold text-fg truncate mt-0.5">
              {detail?.task.title ?? t("tasks.detail.loadingTitle")}
            </h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {latestSessionRun && (
              <Tooltip content={t("tasks.detail.openBotSession")} side="bottom">
                <button
                  type="button"
                  onClick={() =>
                    onOpenBotSession({
                      machineId,
                      agentType: latestSessionRun.agent_type,
                      sessionId: latestSessionRun.session_id!,
                      projectPath:
                        latestSessionRun.worktree_path || detail?.task.project_root || "",
                      title: `${detail?.task.assigned_bot_id || t("tasks.detail.botFallbackName")} · ${detail?.task.title || taskId}`,
                      status: deriveBotSessionStatus(latestSessionRun.status, detail?.task.status),
                    })
                  }
                  aria-label={t("tasks.detail.openBotSession")}
                  className="h-7 inline-flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle hover:opacity-90 px-2 sm:px-2.5 text-xs font-medium text-accent-text transition"
                >
                  <ExternalLink className="h-3 w-3 shrink-0" />
                  <span className="sm:hidden">{t("tasks.detail.sessionShort")}</span>
                  <span className="hidden sm:inline">{t("tasks.detail.openBotSession")}</span>
                </button>
              </Tooltip>
            )}
            <Tooltip content={t("tasks.detail.closeAria")} side="bottom">
              <button
                type="button"
                onClick={onClose}
                aria-label={t("tasks.detail.closeAria")}
                className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
              >
                <X className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {err && (
            <div className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger">
              {err}
            </div>
          )}

          {loading && !detail && (
            <div className="text-xs text-fg-muted py-8 text-center">
              {t("tasks.detail.loadingBody")}
            </div>
          )}

          {detail && (
            <>
              {renderTaskDetailOpenAsks({
                t,
                locale,
                openAsks,
                busy,
                noteByAsk,
                onNoteChange: (askId, val) =>
                  setNoteByAsk((prev) => ({ ...prev, [askId]: val })),
                onSendSigned: (action, payload) => void sendSigned(action, payload),
              })}

              <TaskDetailWaitingCallout task={detail.task} />

              <div className="rounded-xl border border-line-subtle bg-elevated p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
                    <span className="inline-flex items-center gap-1">
                      <Bot className="h-3.5 w-3.5 text-fg-muted" />
                      <strong>
                        {detail.task.assigned_bot_id ||
                          detail.task.target_bot_id ||
                          t("tasks.detail.unassigned")}
                      </strong>
                    </span>
                    {detail.task.assigned_cli && (
                      <ExecutorKindBadge
                        assignedCli={detail.task.assigned_cli}
                        compact
                        testId="task-detail-executor-badge"
                      />
                    )}
                    {detail.task.assigned_cli &&
                      detail.task.assigned_cli !== "script" &&
                      detail.task.assigned_cli !== "human" && (
                        <span className="font-mono text-[11px] text-fg-muted">
                          ({detail.task.assigned_cli})
                        </span>
                      )}
                    {detail.task.branch_name && (
                      <span className="inline-flex items-center gap-1 rounded border border-line-subtle bg-surface px-1.5 py-0.5 font-mono text-[11px] text-info">
                        <GitBranch className="h-3 w-3" />
                        {detail.task.branch_name}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {detail.task.status === "ready" && detail.task.type !== "finish" && (
                      <span
                        title={
                          formatWaitingReason(detail.task.waiting_reason, locale)?.label ??
                          t("tasks.detail.queuedTitle")
                        }
                        className="h-6 inline-flex items-center gap-1 rounded border border-accent-line bg-accent-subtle px-2 text-[11px] font-medium text-accent-text"
                      >
                        <Clock className="h-3 w-3" />
                        {t("tasks.detail.queued")}
                      </span>
                    )}
                    {canResumeTask(detail.task.status, detail.task.type, detail.runs) && (
                      <Tooltip content={t("tasks.detail.resumeTitle")} side="bottom">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void sendSigned("resume_task", { task_id: detail.task.id })}
                          className="h-6 inline-flex items-center gap-1 rounded border border-success-line bg-success-subtle hover:opacity-90 px-2 text-[11px] font-medium text-success disabled:opacity-50"
                        >
                          <Play className="h-3 w-3" />
                          {t("tasks.detail.resume")}
                        </button>
                      </Tooltip>
                    )}
                    {detail.task.status !== "running" &&
                      detail.task.status !== "gate_checking" &&
                      detail.task.type !== "finish" && (
                        <Tooltip content={t("tasks.detail.retryTitle")} side="bottom">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void sendSigned("retry_task", { task_id: detail.task.id })
                            }
                            className="h-6 inline-flex items-center gap-1 rounded border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary disabled:opacity-50"
                          >
                            <RotateCcw className="h-3 w-3" />
                            {t("common.retry")}
                          </button>
                        </Tooltip>
                      )}
                    {detail.task.status !== "completed" &&
                      detail.task.status !== "cancelled" && (
                        <Tooltip content={t("tasks.detail.cancelTooltip")} side="bottom">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void sendSigned("cancel_task", {
                                task_id: detail.task.id,
                                reason: "Cancelled by owner",
                              })
                            }
                            className="h-6 inline-flex items-center gap-1 rounded border border-danger-line bg-danger-subtle hover:opacity-90 px-2 text-[11px] text-danger"
                          >
                            <XCircle className="h-3 w-3" />
                            {t("common.cancel")}
                          </button>
                        </Tooltip>
                      )}
                  </div>
                </div>

                {detail.task.result_summary && (
                  <div className="rounded-lg bg-success-subtle border border-success-line px-3 py-2 text-xs text-success whitespace-pre-wrap">
                    {detail.task.result_summary}
                  </div>
                )}

                {detail.task.deliverables &&
                  Object.keys(detail.task.deliverables).some((k) => k !== "output_tail") && (
                    <div className="flex flex-wrap gap-1.5">
                      {Object.entries(detail.task.deliverables)
                        .filter(([k]) => k !== "output_tail")
                        .map(([k, v]) => {
                      let safeHref: string | null = null;
                      try {
                        const parsed = new URL(v.trim());
                        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                          safeHref = parsed.toString();
                        }
                      } catch {
                        safeHref = null;
                      }
                      return (
                        <span
                          key={k}
                          className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] text-fg"
                        >
                          <span className="text-fg-muted">{k}:</span>
                          {safeHref ? (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-accent-text underline"
                            >
                              {v}
                            </a>
                          ) : (
                            <span className="font-mono">{v}</span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                )}

                {gateEvents.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-line-subtle">
                    {gateEvents.map((g) => {
                      const gateStatus = classifyGateEvent(g);
                      const badgeClass =
                        gateStatus === "skipped"
                          ? "border-info-line bg-info-subtle text-info"
                          : gateStatus === "passed"
                            ? "border-success-line bg-success-subtle text-success"
                            : "border-danger-line bg-danger-subtle text-danger";
                      return (
                        <span
                          key={g.id}
                          data-gate-status={gateStatus}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${badgeClass}`}
                        >
                          {gateStatus === "skipped" ? (
                            <Clock className="h-3 w-3" />
                          ) : gateStatus === "passed" ? (
                            <CheckCircle2 className="h-3 w-3" />
                          ) : (
                            <XCircle className="h-3 w-3" />
                          )}
                          {g.summary}
                        </span>
                      );
                    })}
                  </div>
                )}

                <TaskDetailScriptOutputPanel detail={detail} />

                {detail.fields && Object.keys(detail.fields).length > 0 && (
                  <div className="text-[11px] text-fg-muted space-y-1 pt-1 border-t border-line-subtle">
                    <div className="font-medium text-fg-muted uppercase tracking-wider text-[10px]">
                      {t("tasks.detail.structuredFields")}
                    </div>
                    <pre className="font-mono text-[11px] text-code-fg bg-code border border-line-subtle rounded-lg p-2 overflow-x-auto">
                      {JSON.stringify(detail.fields, null, 2)}
                    </pre>
                  </div>
                )}

                {detail.body_md && (
                  <div className="text-xs text-fg-secondary whitespace-pre-wrap pt-1 border-t border-line-subtle">
                    {detail.body_md}
                  </div>
                )}
              </div>

              {detail.children && detail.children.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-fg-muted">
                    {t("tasks.detail.downstreamTasks", { count: detail.children.length })}
                  </div>
                  <div className="space-y-1">
                    {detail.children.map((ch) => (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => onSelectTask(ch.id)}
                        className="w-full flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-elevated hover:bg-hover px-3 py-2 text-left text-xs transition"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Play className="h-3 w-3 text-accent-text shrink-0" />
                          <span className="font-mono text-[11px] text-fg-muted">{ch.type}</span>
                          <span className="text-fg truncate">{ch.title}</span>
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${statusBadgeClass(
                            ch.status
                          )}`}
                        >
                          {formatTaskStatus(ch.status, locale)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {renderTaskDetailAuditTimeline({
                t,
                locale,
                events: detail.events,
                expandedEventIds,
                onToggleExpand: (eventId) =>
                  setExpandedEventIds((prev) => ({ ...prev, [eventId]: !prev[eventId] })),
              })}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
