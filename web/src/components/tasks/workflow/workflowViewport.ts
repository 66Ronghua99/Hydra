import type {
  ViewportTransform,
  WorkflowGraphBounds,
  WorkflowGroupFrame,
  WorkflowNode,
} from "./workflowTypes.js";

export const CANVAS_PAD = 40;
export const MIN_WORKFLOW_SCALE = 0.01;
export const MAX_WORKFLOW_SCALE = 1.8;

const INITIAL_OVERVIEW_MIN_SCALE = 0.5;
const INITIAL_MOBILE_BREAKPOINT_PX = 640;
const INITIAL_MOBILE_SCALE = 0.72;
const INITIAL_DESKTOP_SCALE = 0.85;
const INITIAL_TOP_HUD_CLEARANCE_PX = 64;
const INITIAL_LEFT_MARGIN_PX = 20;

export function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

export function clampWorkflowScale(scale: number): number {
  return Math.max(
    MIN_WORKFLOW_SCALE,
    Math.min(MAX_WORKFLOW_SCALE, Math.round(scale * 10000) / 10000)
  );
}

export function zoomViewportAtPoint(
  viewport: ViewportTransform,
  offsetX: number,
  offsetY: number,
  targetScale: number
): ViewportTransform {
  const nextScale = clampWorkflowScale(targetScale);
  if (nextScale === viewport.scale) return viewport;
  const worldX = (offsetX - viewport.x) / viewport.scale;
  const worldY = (offsetY - viewport.y) / viewport.scale;
  return {
    x: roundCoord(offsetX - worldX * nextScale),
    y: roundCoord(offsetY - worldY * nextScale),
    scale: nextScale,
  };
}

export interface PinchPoint {
  x: number;
  y: number;
}

export function pinchViewportTransform(
  startViewport: ViewportTransform,
  startP1: PinchPoint,
  startP2: PinchPoint,
  currP1: PinchPoint,
  currP2: PinchPoint
): ViewportTransform {
  const startMidX = (startP1.x + startP2.x) / 2;
  const startMidY = (startP1.y + startP2.y) / 2;
  const currMidX = (currP1.x + currP2.x) / 2;
  const currMidY = (currP1.y + currP2.y) / 2;

  const startDist = Math.hypot(startP2.x - startP1.x, startP2.y - startP1.y);
  const currDist = Math.hypot(currP2.x - currP1.x, currP2.y - currP1.y);

  const nextScale =
    startDist > 0.5 && currDist > 0
      ? clampWorkflowScale(startViewport.scale * (currDist / startDist))
      : startViewport.scale;

  const startWorldX = (startMidX - startViewport.x) / startViewport.scale;
  const startWorldY = (startMidY - startViewport.y) / startViewport.scale;

  return {
    x: roundCoord(currMidX - startWorldX * nextScale),
    y: roundCoord(currMidY - startWorldY * nextScale),
    scale: nextScale,
  };
}

export function panViewportToWorldPoint(
  viewport: ViewportTransform,
  worldX: number,
  worldY: number,
  containerWidth: number,
  containerHeight: number
): ViewportTransform {
  return {
    x: roundCoord(containerWidth / 2 - worldX * viewport.scale),
    y: roundCoord(containerHeight / 2 - worldY * viewport.scale),
    scale: viewport.scale,
  };
}

export function computeBoundsForFrame(frame: WorkflowGroupFrame): WorkflowGraphBounds {
  return {
    minX: frame.x,
    minY: frame.y,
    maxX: frame.x + frame.width,
    maxY: frame.y + frame.height,
    width: frame.width,
    height: frame.height,
  };
}

export function computeBoundsForNodes(
  nodes: readonly WorkflowNode[]
): WorkflowGraphBounds | null {
  if (nodes.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x + node.width > maxX) maxX = node.x + node.width;
    if (node.y + node.height > maxY) maxY = node.y + node.height;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export function computeFitViewport(
  bounds: WorkflowGraphBounds,
  containerWidth: number,
  containerHeight: number,
  padding = CANVAS_PAD
): ViewportTransform {
  if (
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return { x: 0, y: 0, scale: 1 };
  }

  const availW = Math.max(1, containerWidth - padding * 2);
  const availH = Math.max(1, containerHeight - padding * 2);
  const rawScale = Math.min(availW / bounds.width, availH / bounds.height);
  const scale = Math.max(MIN_WORKFLOW_SCALE, Math.min(MAX_WORKFLOW_SCALE, rawScale));
  const roundedScale = Math.round(scale * 10000) / 10000;

  if (rawScale < MIN_WORKFLOW_SCALE) {
    const leftMargin = Math.min(padding, INITIAL_LEFT_MARGIN_PX);
    const topMargin = Math.max(padding, INITIAL_TOP_HUD_CLEARANCE_PX);
    return {
      x: roundCoord(leftMargin - bounds.minX * roundedScale),
      y: roundCoord(topMargin - bounds.minY * roundedScale),
      scale: roundedScale,
    };
  }

  const centerX = bounds.minX + bounds.width / 2;
  const centerY = bounds.minY + bounds.height / 2;

  return {
    x: roundCoord(containerWidth / 2 - centerX * roundedScale),
    y: roundCoord(containerHeight / 2 - centerY * roundedScale),
    scale: roundedScale,
  };
}

export function computeInitialViewport(
  bounds: WorkflowGraphBounds,
  containerWidth: number,
  containerHeight: number,
  padding = CANVAS_PAD
): ViewportTransform {
  if (
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return { x: 0, y: 0, scale: 1 };
  }

  const availW = Math.max(1, containerWidth - padding * 2);
  const availH = Math.max(1, containerHeight - padding * 2);
  const rawFitScale = Math.min(availW / bounds.width, availH / bounds.height);

  if (rawFitScale >= INITIAL_OVERVIEW_MIN_SCALE) {
    return computeFitViewport(bounds, containerWidth, containerHeight, padding);
  }

  const targetScale =
    containerWidth < INITIAL_MOBILE_BREAKPOINT_PX
      ? INITIAL_MOBILE_SCALE
      : INITIAL_DESKTOP_SCALE;
  const scale = Math.max(MIN_WORKFLOW_SCALE, Math.min(MAX_WORKFLOW_SCALE, targetScale));
  const roundedScale = Math.round(scale * 10000) / 10000;
  const leftMargin = Math.min(padding, INITIAL_LEFT_MARGIN_PX);
  const topMargin = Math.max(padding, INITIAL_TOP_HUD_CLEARANCE_PX);

  return {
    x: roundCoord(leftMargin - bounds.minX * roundedScale),
    y: roundCoord(topMargin - bounds.minY * roundedScale),
    scale: roundedScale,
  };
}
