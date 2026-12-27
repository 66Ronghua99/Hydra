import React from "react";
import { Crosshair, FilterX, Layers, Maximize2, Minus, Plus, Wand2 } from "lucide-react";
import { formatTaskGroupStatus } from "../tasksUtils.js";
import type { WorkflowGroupFrame } from "./workflowTypes.js";
import type { Locale, TranslateFn } from "../../../i18n/index.js";

export function renderWorkflowEmptyState(opts: {
  t: TranslateFn;
  hasActiveFilter: boolean;
  onClearFilters?: () => void;
  onAICreate?: () => void;
  onCreateTask?: () => void;
}) {
  const { t, hasActiveFilter, onClearFilters, onAICreate, onCreateTask } = opts;

  return (
    <div
      data-testid="workflow-empty-state"
      className="max-w-sm w-full rounded-2xl p-6 text-center space-y-3"
      style={{
        backgroundColor: "var(--wf-hud-bg)",
        border: "1px solid var(--wf-hud-border)",
        backdropFilter: "blur(12px)",
        boxShadow: "var(--wf-node-shadow)",
      }}
    >
      <div
        className="mx-auto h-10 w-10 rounded-xl flex items-center justify-center"
        style={{
          backgroundColor: "var(--wf-type-pill-bg)",
          color: "var(--wf-type-pill-text)",
        }}
      >
        <Layers aria-hidden="true" className="h-5 w-5" />
      </div>

      <div className="space-y-1">
        <h3 className="text-sm font-semibold" style={{ color: "var(--wf-text-primary)" }}>
          {hasActiveFilter ? t("workflow.empty.filteredTitle") : t("workflow.empty.title")}
        </h3>
        <p className="text-xs leading-relaxed" style={{ color: "var(--wf-text-secondary)" }}>
          {hasActiveFilter ? t("workflow.empty.filteredDesc") : t("workflow.empty.desc")}
        </p>
      </div>

      <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
        {hasActiveFilter && onClearFilters && (
          <button
            type="button"
            data-testid="workflow-empty-clear-filters"
            onClick={onClearFilters}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition hover:brightness-110"
            style={{
              backgroundColor: "var(--wf-chip-bg)",
              border: "1px solid var(--wf-chip-border)",
              color: "var(--wf-text-primary)",
            }}
          >
            <FilterX aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{t("workflow.empty.clearFilters")}</span>
          </button>
        )}
        {!hasActiveFilter && onAICreate && (
          <button
            type="button"
            data-testid="workflow-empty-ai-create"
            onClick={onAICreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-semibold text-accent-fg cursor-pointer transition"
          >
            <Wand2 aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{t("workflow.empty.aiCreate")}</span>
          </button>
        )}
        {!hasActiveFilter && onCreateTask && (
          <button
            type="button"
            data-testid="workflow-empty-new-task"
            onClick={onCreateTask}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer transition hover:brightness-110"
            style={{
              backgroundColor: "var(--wf-running-surface)",
              border: "1px solid var(--wf-running-border)",
              color: "var(--wf-running-accent)",
            }}
          >
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{t("workflow.empty.newTask")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function renderWorkflowTopBar(opts: {
  t: TranslateFn;
  locale: Locale;
  frames: ReadonlyArray<WorkflowGroupFrame>;
  effectiveSelectedGroup: string;
  onFocusGroupSelect: (groupId: string) => void;
}) {
  const { t, locale, frames, effectiveSelectedGroup, onFocusGroupSelect } = opts;

  return (
    <div
      data-testid="workflow-top-bar"
      data-wf-interactive="true"
      data-wf-no-wheel="true"
      className="absolute top-3 left-3 z-30 flex flex-wrap items-center gap-2 rounded-xl px-2.5 py-1.5 max-w-[calc(100%-24px)]"
      style={{
        backgroundColor: "var(--wf-hud-bg)",
        border: "1px solid var(--wf-hud-border)",
        backdropFilter: "blur(12px)",
      }}
    >
      <label
        className="inline-flex items-center gap-1.5 text-[11px]"
        style={{ color: "var(--wf-text-secondary)" }}
      >
        <Layers aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <select
          aria-label={t("workflow.topBar.focusGroupAria")}
          data-testid="workflow-focus-group-select"
          value={effectiveSelectedGroup}
          onChange={(e) => onFocusGroupSelect(e.target.value)}
          className="rounded-md px-1.5 py-0.5 text-[11px] font-medium focus:outline-none max-w-[200px] truncate cursor-pointer"
          style={{
            backgroundColor: "var(--wf-chip-bg)",
            border: "1px solid var(--wf-chip-border)",
            color: "var(--wf-text-primary)",
          }}
        >
          <option value="all">{t("workflow.topBar.allGroups")}</option>
          {frames.map((frame) => {
            const optTitle =
              frame.isStandalone && frame.title === "Standalone Tasks"
                ? formatTaskGroupStatus("standalone", locale)
                : frame.title;
            return (
              <option key={frame.id} value={frame.id}>
                {optTitle} ({frame.nodeIds.length})
              </option>
            );
          })}
        </select>
      </label>

      <span
        aria-hidden="true"
        className="h-3.5 w-px hidden sm:inline-block"
        style={{ backgroundColor: "var(--wf-hud-border)" }}
      />

      <div
        data-testid="workflow-edge-legend"
        className="hidden sm:flex items-center gap-2.5 text-[10.5px] font-medium"
        style={{ color: "var(--wf-text-secondary)" }}
      >
        <span className="inline-flex items-center gap-1">
          <span style={{ color: "var(--wf-edge-causal-active)" }}>━</span>
          <span>{t("workflow.legend.flow")}</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span style={{ color: "var(--wf-edge-rework)" }}>↻</span>
          <span>{t("workflow.legend.rework")}</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <span style={{ color: "var(--wf-edge-dep)" }}>╌</span>
          <span>{t("workflow.legend.depChain")}</span>
        </span>
      </div>
    </div>
  );
}

export function renderWorkflowControlDock(opts: {
  t: TranslateFn;
  zoomPct: number;
  hasActiveNodes: boolean;
  onZoomBy: (factor: number) => void;
  onResetZoom: () => void;
  onFitView: () => void;
  onFocusActive: () => void;
}) {
  const {
    t,
    zoomPct,
    hasActiveNodes,
    onZoomBy,
    onResetZoom,
    onFitView,
    onFocusActive,
  } = opts;

  return (
    <div
      data-testid="workflow-control-dock"
      data-wf-interactive="true"
      data-wf-no-wheel="true"
      className="absolute bottom-3 left-3 z-30 flex items-center gap-1 rounded-xl px-1.5 py-1"
      style={{
        backgroundColor: "var(--wf-hud-bg)",
        border: "1px solid var(--wf-hud-border)",
        backdropFilter: "blur(12px)",
      }}
    >
      <button
        type="button"
        aria-label={t("workflow.dock.zoomOut")}
        onClick={() => onZoomBy(1 / 1.2)}
        className="h-7 w-7 inline-flex items-center justify-center rounded-lg cursor-pointer transition hover:brightness-125"
        style={{ color: "var(--wf-text-secondary)" }}
        title={t("workflow.dock.zoomOut")}
      >
        <Minus aria-hidden="true" className="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        aria-label={t("workflow.dock.resetZoom")}
        onClick={onResetZoom}
        className="h-7 px-1.5 inline-flex items-center justify-center rounded-lg font-mono text-[11px] tabular-nums cursor-pointer transition hover:brightness-125"
        style={{ color: "var(--wf-text-primary)" }}
        title={t("workflow.dock.resetZoom")}
      >
        {zoomPct}%
      </button>

      <button
        type="button"
        aria-label={t("workflow.dock.zoomIn")}
        onClick={() => onZoomBy(1.2)}
        className="h-7 w-7 inline-flex items-center justify-center rounded-lg cursor-pointer transition hover:brightness-125"
        style={{ color: "var(--wf-text-secondary)" }}
        title={t("workflow.dock.zoomIn")}
      >
        <Plus aria-hidden="true" className="h-3.5 w-3.5" />
      </button>

      <span
        aria-hidden="true"
        className="h-4 w-px mx-0.5"
        style={{ backgroundColor: "var(--wf-hud-border)" }}
      />

      <button
        type="button"
        data-testid="workflow-fit-view-btn"
        onClick={onFitView}
        className="h-7 px-2 inline-flex items-center gap-1 rounded-lg text-[11px] font-medium cursor-pointer transition hover:brightness-110"
        style={{
          backgroundColor: "var(--wf-chip-bg)",
          border: "1px solid var(--wf-chip-border)",
          color: "var(--wf-text-primary)",
        }}
      >
        <Maximize2 aria-hidden="true" className="h-3 w-3 shrink-0" />
        <span>{t("workflow.dock.fitView")}</span>
      </button>

      <button
        type="button"
        data-testid="workflow-focus-active-btn"
        disabled={!hasActiveNodes}
        onClick={onFocusActive}
        className="h-7 px-2 inline-flex items-center gap-1 rounded-lg text-[11px] font-medium cursor-pointer transition hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
        style={{
          backgroundColor: hasActiveNodes
            ? "var(--wf-running-surface)"
            : "var(--wf-chip-bg)",
          border: `1px solid ${
            hasActiveNodes ? "var(--wf-running-border)" : "var(--wf-chip-border)"
          }`,
          color: hasActiveNodes
            ? "var(--wf-running-accent)"
            : "var(--wf-text-muted)",
        }}
      >
        <Crosshair aria-hidden="true" className="h-3 w-3 shrink-0" />
        <span>{t("workflow.dock.focusActive")}</span>
      </button>
    </div>
  );
}
