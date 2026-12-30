import React, { useCallback, useMemo, useState } from "react";
import type { BotSummary, SessionSummary, TaskGroupSummary, TaskSummary } from "@hydra/protocol";
import { WorkflowEdgeLayer } from "./WorkflowEdgeLayer.js";
import { WorkflowGroupFrameCard } from "./WorkflowGroupFrameCard.js";
import { WorkflowMiniMap } from "./WorkflowMiniMap.js";
import { WorkflowNodeCard } from "./WorkflowNodeCard.js";
import {
  renderWorkflowControlDock,
  renderWorkflowEmptyState,
  renderWorkflowTopBar,
} from "./WorkflowOverlays.js";
import { useWorkflowViewportController } from "./useWorkflowViewportController.js";
import { useTranslation } from "../../../i18n/index.js";
import { computeLineageSet, layoutWorkflowGraph } from "./workflowLayout.js";
import { CANVAS_PAD } from "./workflowViewport.js";

export {
  computeBoundsForNodes,
  panViewportToWorldPoint,
  pinchViewportTransform,
  zoomViewportAtPoint,
} from "./workflowViewport.js";
export { WorkflowGroupFrameCard } from "./WorkflowGroupFrameCard.js";

const DOT_GRID_BASE_PX = 24;

export interface WorkflowGraphPanelProps {
  machineId: string;
  tasks: TaskSummary[];
  groups: TaskGroupSummary[];
  bots?: BotSummary[];
  hasActiveFilter: boolean;
  includeProjectBadge?: boolean;
  busyAction?: boolean;
  onSelectTask: (taskId: string) => void;
  onOpenBotSession: (opts: {
    machineId: string;
    agentType: string;
    sessionId: string;
    projectPath: string;
    title: string;
    status?: SessionSummary["status"];
  }) => void;
  onSignedAction: (action: string, payload: unknown) => void | Promise<void>;
  onCreateTask?: () => void;
  onAICreate?: () => void;
  onClearFilters?: () => void;
}

export function WorkflowGraphPanel({
  machineId,
  tasks,
  groups,
  bots,
  hasActiveFilter,
  includeProjectBadge = false,
  busyAction = false,
  onSelectTask,
  onOpenBotSession,
  onSignedAction,
  onCreateTask,
  onAICreate,
  onClearFilters,
}: WorkflowGraphPanelProps) {
  const { t, locale } = useTranslation();
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  const botKindById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of bots ?? []) {
      if (b.kind) {
        map.set(b.id, b.kind);
      }
    }
    return map;
  }, [bots]);

  const layout = useMemo(
    () => layoutWorkflowGraph(tasks, groups, { hasActiveFilter }),
    [tasks, groups, hasActiveFilter]
  );

  const isEmpty = tasks.length === 0 && layout.frames.length === 0;
  const compactFx = layout.nodes.length > 60;

  const activeNodes = useMemo(
    () =>
      layout.nodes.filter(
        (n) =>
          n.task.status === "running" ||
          n.task.status === "gate_checking" ||
          n.task.status === "needs_you"
      ),
    [layout.nodes]
  );

  const effectiveHoveredNodeId =
    hoveredNodeId && layout.nodeById.has(hoveredNodeId) ? hoveredNodeId : null;

  const lineage = useMemo(() => {
    if (!effectiveHoveredNodeId) return null;
    return computeLineageSet(effectiveHoveredNodeId, layout.edges);
  }, [effectiveHoveredNodeId, layout.edges]);

  const handleMachineReset = useCallback(() => {
    setHoveredNodeId(null);
  }, []);

  const {
    containerRef,
    containerSize,
    viewport,
    selectedGroupId,
    isDragging,
    handleFitView,
    handleFocusFrame,
    handleFocusGroupSelect,
    handleFocusActive,
    handleZoomBy,
    handleResetZoom,
    handlePanToWorldPoint,
    handlePointerDown,
    handlePointerMove,
    finishDrag,
    shouldSuppressClick,
  } = useWorkflowViewportController({
    machineId,
    isEmpty,
    bounds: layout.bounds,
    frames: layout.frames,
    nodesCount: layout.nodes.length,
    activeNodes,
    onMachineReset: handleMachineReset,
  });

  const gridStep = Math.max(8, DOT_GRID_BASE_PX * viewport.scale);
  const canvasStyle: React.CSSProperties = {
    backgroundColor: "var(--wf-canvas-bg)",
    backgroundImage:
      "radial-gradient(circle, var(--wf-canvas-dot) 1.25px, transparent 1.25px), var(--wf-canvas-ambient)",
    backgroundSize: `${gridStep}px ${gridStep}px, 100% 100%`,
    backgroundPosition: `${viewport.x}px ${viewport.y}px, 0 0`,
    cursor: isDragging ? "grabbing" : "grab",
  };

  const svgWidth = Math.max(1, layout.bounds.maxX + CANVAS_PAD);
  const svgHeight = Math.max(1, layout.bounds.maxY + CANVAS_PAD);
  const zoomPct = Math.round(viewport.scale * 100);
  const effectiveSelectedGroup =
    selectedGroupId === "all" || layout.frames.some((f) => f.id === selectedGroupId)
      ? selectedGroupId
      : "all";

  return (
    <div
      ref={containerRef}
      data-testid="workflow-graph-panel"
      onPointerDown={isEmpty ? undefined : handlePointerDown}
      onPointerMove={isEmpty ? undefined : handlePointerMove}
      onPointerUp={isEmpty ? undefined : finishDrag}
      onPointerCancel={isEmpty ? undefined : finishDrag}
      onLostPointerCapture={isEmpty ? undefined : finishDrag}
      className={`relative w-full h-full min-h-[420px] rounded-2xl overflow-hidden ${
        isEmpty ? "flex items-center justify-center p-6" : "select-none touch-none"
      }`}
      style={{
        ...canvasStyle,
        cursor: isEmpty ? "default" : canvasStyle.cursor,
        border: "1px solid var(--wf-hud-border)",
      }}
    >
      {isEmpty ? (
        renderWorkflowEmptyState({
          t,
          hasActiveFilter,
          onClearFilters,
          onAICreate,
          onCreateTask,
        })
      ) : (
        <>
          {renderWorkflowTopBar({
            t,
            locale,
            frames: layout.frames,
            effectiveSelectedGroup,
            onFocusGroupSelect: handleFocusGroupSelect,
          })}

          <div
            data-testid="workflow-canvas-world"
            className="absolute top-0 left-0 origin-top-left"
            style={{
              transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.scale})`,
              willChange: isDragging ? "transform" : undefined,
            }}
          >
            {layout.frames.map((frame) => (
              <WorkflowGroupFrameCard
                key={frame.id}
                frame={frame}
                nodeById={layout.nodeById}
                includeProjectBadge={includeProjectBadge}
                busyAction={busyAction}
                onFocusFrame={handleFocusFrame}
                onSignedAction={onSignedAction}
              />
            ))}

            <WorkflowEdgeLayer
              edges={layout.edges}
              nodeById={layout.nodeById}
              width={svgWidth}
              height={svgHeight}
              hasSpotlight={Boolean(lineage)}
              highlightedEdgeIds={lineage?.edgeIds ?? null}
              compactFx={compactFx}
            />

            <div className="relative z-20">
              {layout.nodes.map((node) => {
                const isHighlighted = Boolean(lineage?.nodeIds.has(node.id));
                const isDimmed = Boolean(lineage && !isHighlighted);
                const botId = node.task.assigned_bot_id || node.task.target_bot_id || "";
                return (
                  <WorkflowNodeCard
                    key={node.id}
                    node={node}
                    machineId={machineId}
                    botKind={botId ? botKindById.get(botId) : undefined}
                    dimmed={isDimmed}
                    highlighted={isHighlighted}
                    compactFx={compactFx}
                    onSelectTask={onSelectTask}
                    onOpenBotSession={onOpenBotSession}
                    onHoverChange={setHoveredNodeId}
                    shouldSuppressClick={shouldSuppressClick}
                  />
                );
              })}
            </div>
          </div>

          {renderWorkflowControlDock({
            t,
            zoomPct,
            hasActiveNodes: activeNodes.length > 0,
            onZoomBy: handleZoomBy,
            onResetZoom: handleResetZoom,
            onFitView: handleFitView,
            onFocusActive: handleFocusActive,
          })}

          <WorkflowMiniMap
            frames={layout.frames}
            nodes={layout.nodes}
            bounds={layout.bounds}
            viewport={viewport}
            containerWidth={containerSize.width}
            containerHeight={containerSize.height}
            onPanToWorldPoint={handlePanToWorldPoint}
          />
        </>
      )}
    </div>
  );
}
