import React from "react";
import { CheckCircle2, Crosshair, FolderKanban } from "lucide-react";
import { ActionApproveTaskGroup } from "@hydra/protocol";
import { formatContextChips, formatTaskGroupStatus } from "../tasksUtils.js";
import type { WorkflowStatusTokens } from "./WorkflowNodeCard.js";
import { DEFAULT_LOCALE, useTranslation, type Locale } from "../../../i18n/index.js";
import { GROUP_HEADER_H } from "./workflowLayout.js";
import type { WorkflowGroupFrame, WorkflowNode } from "./workflowTypes.js";

export function getGroupStatusTokens(
  status?: string,
  locale: Locale = DEFAULT_LOCALE
): WorkflowStatusTokens {
  const label = formatTaskGroupStatus(status, locale);
  switch (status) {
    case "active":
      return {
        accent: "var(--wf-done-accent)",
        surface: "var(--wf-done-surface)",
        border: "var(--wf-done-border)",
        glow: "var(--wf-done-glow)",
        label,
      };
    case "pending_approval":
    case "paused":
      return {
        accent: "var(--wf-attention-accent)",
        surface: "var(--wf-attention-surface)",
        border: "var(--wf-attention-border)",
        glow: "var(--wf-attention-glow)",
        label,
      };
    case "draft":
      return {
        accent: "var(--wf-ready-accent)",
        surface: "var(--wf-ready-surface)",
        border: "var(--wf-ready-border)",
        glow: "var(--wf-ready-glow)",
        label,
      };
    case "archived":
    default:
      return {
        accent: "var(--wf-muted-accent)",
        surface: "var(--wf-muted-surface)",
        border: "var(--wf-muted-border)",
        glow: "var(--wf-muted-glow)",
        label,
      };
  }
}

export interface WorkflowGroupFrameCardProps {
  frame: WorkflowGroupFrame;
  nodeById: ReadonlyMap<string, WorkflowNode>;
  includeProjectBadge?: boolean;
  busyAction?: boolean;
  onFocusFrame: (frame: WorkflowGroupFrame) => void;
  onSignedAction: (action: string, payload: unknown) => void | Promise<void>;
}

export function WorkflowGroupFrameCard({
  frame,
  nodeById,
  includeProjectBadge = false,
  busyAction = false,
  onFocusFrame,
  onSignedAction,
}: WorkflowGroupFrameCardProps) {
  const { t, locale } = useTranslation();
  const group = frame.group;
  const isPendingApproval = group?.status === "pending_approval";
  const statusTokens = getGroupStatusTokens(group?.status, locale);
  const displayTitle =
    frame.isStandalone && frame.title === "Standalone Tasks"
      ? formatTaskGroupStatus("standalone", locale)
      : frame.title;
  const contextChips = formatContextChips(group?.context);

  let total = group?.counts.total ?? 0;
  let completed = group?.counts.completed ?? 0;
  let running = (group?.counts.running ?? 0) + (group?.counts.gate_checking ?? 0);
  let needsYou = group?.counts.needs_you ?? 0;
  let failed = group?.counts.failed ?? 0;

  if (frame.isStandalone || (total === 0 && frame.nodeIds.length > 0)) {
    total = frame.nodeIds.length;
    completed = 0;
    running = 0;
    needsYou = 0;
    failed = 0;
    for (const id of frame.nodeIds) {
      const status = nodeById.get(id)?.task.status;
      if (status === "completed") completed++;
      else if (status === "running" || status === "gate_checking") running++;
      else if (status === "needs_you") needsYou++;
      else if (status === "failed") failed++;
    }
  }

  const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  const progressAccent =
    failed > 0
      ? "var(--wf-failed-accent)"
      : running > 0
        ? "var(--wf-running-accent)"
        : "var(--wf-done-accent)";

  const frameBorder = frame.isStandalone
    ? "1px dashed var(--wf-group-standalone-border)"
    : isPendingApproval
      ? "1px dashed var(--wf-attention-border)"
      : "1px solid var(--wf-group-border)";

  return (
    <div
      data-testid={`workflow-group-frame-${frame.id}`}
      data-group-status={group?.status ?? "standalone"}
      className="absolute rounded-2xl overflow-hidden z-0"
      style={{
        left: frame.x,
        top: frame.y,
        width: frame.width,
        height: frame.height,
        backgroundColor: "var(--wf-group-bg)",
        border: frameBorder,
        backdropFilter: "blur(12px)",
        boxShadow: isPendingApproval ? "0 0 24px -6px var(--wf-attention-glow)" : undefined,
      }}
    >
      <div
        aria-hidden="true"
        className="h-[2px] w-full overflow-hidden"
        style={{ backgroundColor: "var(--wf-chip-bg)" }}
      >
        <div
          className="h-full transition-all duration-300"
          style={{ width: `${pct}%`, backgroundColor: progressAccent }}
        />
      </div>

      <div
        className="flex items-center justify-between gap-2 px-3.5"
        style={{
          height: GROUP_HEADER_H - 2,
          backgroundColor: "var(--wf-group-header-bg)",
          borderBottom: "1px solid var(--wf-group-border)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full shrink-0 ${
              running > 0 || isPendingApproval ? "animate-pulse" : ""
            }`}
            style={{ backgroundColor: statusTokens.accent }}
          />
          <span
            className="text-[12px] font-semibold truncate"
            style={{ color: "var(--wf-text-primary)" }}
            title={displayTitle}
          >
            {displayTitle}
          </span>

          {!frame.isStandalone && group && (
            <>
              <span
                className="font-mono text-[10px] shrink-0"
                style={{ color: "var(--wf-text-muted)" }}
              >
                {group.id}
              </span>
              <span
                className="inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium shrink-0"
                style={{
                  backgroundColor: statusTokens.surface,
                  border: `1px solid ${statusTokens.border}`,
                  color: statusTokens.accent,
                }}
              >
                {statusTokens.label}
              </span>
            </>
          )}

          {includeProjectBadge && frame.projectName && (
            <span
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium shrink-0"
              style={{
                backgroundColor: "var(--wf-chip-bg)",
                border: "1px solid var(--wf-chip-border)",
                color: "var(--wf-text-secondary)",
              }}
            >
              <FolderKanban aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
              <span>{frame.projectName}</span>
            </span>
          )}

          {contextChips.map((chip) => (
            <span
              key={chip.key}
              className="hidden sm:inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[10px] shrink-0 max-w-[180px] truncate"
              style={{
                backgroundColor: "var(--wf-chip-bg)",
                border: "1px solid var(--wf-chip-border)",
                color: "var(--wf-branch-text)",
              }}
              title={`${chip.key}: ${chip.value}`}
            >
              {chip.key}: {chip.value}
            </span>
          ))}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span
            data-testid={`workflow-group-progress-${frame.id}`}
            className="font-mono text-[10.5px] tabular-nums"
            style={{ color: "var(--wf-text-secondary)" }}
          >
            {completed}/{total}
          </span>

          {running > 0 && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
              style={{
                backgroundColor: "var(--wf-running-surface)",
                border: "1px solid var(--wf-running-border)",
                color: "var(--wf-running-accent)",
              }}
            >
              {t("workflow.group.runningCount", { count: running })}
            </span>
          )}

          {needsYou > 0 && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
              style={{
                backgroundColor: "var(--wf-attention-surface)",
                border: "1px solid var(--wf-attention-border)",
                color: "var(--wf-attention-accent)",
              }}
            >
              {t("workflow.group.needsYouCount", { count: needsYou })}
            </span>
          )}

          {failed > 0 && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
              style={{
                backgroundColor: "var(--wf-failed-surface)",
                border: "1px solid var(--wf-failed-border)",
                color: "var(--wf-failed-accent)",
              }}
            >
              {t("workflow.group.failedCount", { count: failed })}
            </span>
          )}

          {isPendingApproval && group && (
            <button
              type="button"
              data-testid={`workflow-approve-group-${group.id}`}
              data-wf-interactive="true"
              disabled={busyAction}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                void onSignedAction(ActionApproveTaskGroup, {
                  task_group_id: group.id,
                  decision: "approve",
                });
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-semibold cursor-pointer transition hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
              style={{
                backgroundColor: "var(--wf-attention-surface)",
                border: "1px solid var(--wf-attention-border)",
                color: "var(--wf-attention-accent)",
              }}
            >
              <CheckCircle2 aria-hidden="true" className="h-3 w-3 shrink-0" />
              <span>{t("tasks.needsYou.approveGroup")}</span>
            </button>
          )}

          <button
            type="button"
            data-testid={`workflow-focus-group-${frame.id}`}
            data-wf-interactive="true"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onFocusFrame(frame);
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium cursor-pointer transition hover:brightness-110"
            style={{
              backgroundColor: "var(--wf-chip-bg)",
              border: "1px solid var(--wf-chip-border)",
              color: "var(--wf-text-secondary)",
            }}
            title={t("workflow.group.focusTitle", { title: displayTitle })}
          >
            <Crosshair aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
            <span>{t("workflow.group.focus")}</span>
          </button>
        </div>
      </div>

      {frame.nodeIds.length === 0 && (
        <div
          className="flex items-center justify-center h-[calc(100%-52px)] text-[11px]"
          style={{ color: "var(--wf-text-muted)" }}
        >
          {t("workflow.group.empty")}
        </div>
      )}
    </div>
  );
}
