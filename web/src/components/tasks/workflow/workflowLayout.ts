import type { TaskGroupSummary, TaskSummary } from "@hydra/protocol";
import type {
  WorkflowCluster,
  WorkflowEdge,
  WorkflowEdgeKind,
  WorkflowGraphBounds,
  WorkflowGraphLayout,
  WorkflowGroupFrame,
  WorkflowLayoutOptions,
  WorkflowNode,
} from "./workflowTypes.js";
import {
  NODE_HEIGHT_BASE,
  NODE_HEIGHT_WITH_ALERT,
  NODE_WIDTH,
  STANDALONE_FRAME_ID,
  STANDALONE_FRAME_TITLE,
  buildWorkflowGraph,
  compareTaskOrder,
  hasNodeAlertStrip,
} from "./workflowGraphBuilder.js";
import {
  CANVAS_PAD,
  MAX_WORKFLOW_SCALE,
  MIN_WORKFLOW_SCALE,
  computeFitViewport,
  computeInitialViewport,
  roundCoord,
} from "./workflowViewport.js";

export {
  CANVAS_PAD,
  MAX_WORKFLOW_SCALE,
  MIN_WORKFLOW_SCALE,
  NODE_HEIGHT_BASE,
  NODE_HEIGHT_WITH_ALERT,
  NODE_WIDTH,
  STANDALONE_FRAME_ID,
  STANDALONE_FRAME_TITLE,
  buildWorkflowGraph,
  computeFitViewport,
  computeInitialViewport,
  hasNodeAlertStrip,
};

export const COL_GAP = 96;
export const ROW_GAP = 28;
export const GROUP_HEADER_H = 52;
export const GROUP_PAD_X = 24;
export const GROUP_PAD_Y = 20;
export const GROUP_GAP = 40;

function resolveLayerCenters(
  items: ReadonlyArray<{ desiredCenterY: number; height: number }>,
  rowGap: number
): number[] {
  const n = items.length;
  if (n === 0) return [];
  if (n === 1) return [items[0].desiredCenterY];

  const offsets = new Array<number>(n);
  offsets[0] = 0;
  for (let i = 1; i < n; i++) {
    offsets[i] =
      offsets[i - 1] + (items[i - 1].height + items[i].height) / 2 + rowGap;
  }

  const blocks: Array<{
    start: number;
    end: number;
    sumZ: number;
    count: number;
  }> = [];

  for (let i = 0; i < n; i++) {
    const z = items[i].desiredCenterY - offsets[i];
    blocks.push({ start: i, end: i, sumZ: z, count: 1 });
    while (blocks.length >= 2) {
      const curr = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sumZ / prev.count > curr.sumZ / curr.count) {
        prev.end = curr.end;
        prev.sumZ += curr.sumZ;
        prev.count += curr.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  const result = new Array<number>(n);
  for (const block of blocks) {
    const avgZ = block.sumZ / block.count;
    for (let i = block.start; i <= block.end; i++) {
      result[i] = avgZ + offsets[i];
    }
  }
  return result;
}

function edgeKindPriority(kind: WorkflowEdgeKind): number {
  switch (kind) {
    case "causal":
      return 0;
    case "rework":
      return 1;
    case "dep_chain":
      return 2;
    case "dep_task":
      return 3;
  }
}

export function computeEdgePath(
  from: WorkflowNode,
  to: WorkflowNode,
  isBackEdge = false
): { path: string; labelX: number; labelY: number } {
  const x1 = roundCoord(from.x + from.width);
  const y1 = roundCoord(from.y + from.height / 2);
  const x2 = roundCoord(to.x);
  const y2 = roundCoord(to.y + to.height / 2);

  let cx1: number;
  let cy1: number;
  let cx2: number;
  let cy2: number;

  if (isBackEdge || x2 < x1 - 16) {
    if (Math.abs(y2 - y1) < 80) {
      const archY = roundCoord(Math.min(from.y, to.y) - 44);
      cx1 = roundCoord(x1 + 56);
      cy1 = archY;
      cx2 = roundCoord(x2 - 56);
      cy2 = archY;
    } else {
      const stub = Math.max(48, Math.min(96, Math.abs(y2 - y1) * 0.25));
      const midY = roundCoord((y1 + y2) / 2);
      cx1 = roundCoord(x1 + stub);
      cy1 = midY;
      cx2 = roundCoord(x2 - stub);
      cy2 = midY;
    }
  } else if (to.layer - from.layer >= 2 && Math.abs(y1 - y2) < 24) {
    const layerSpan = to.layer - from.layer;
    const bow = Math.min(148, 112 + (layerSpan - 2) * 14);
    const dx = Math.max(60, x2 - x1);
    cx1 = roundCoord(x1 + dx * 0.28);
    cy1 = roundCoord(y1 - bow);
    cx2 = roundCoord(x2 - dx * 0.28);
    cy2 = roundCoord(y2 - bow);
  } else {
    const handle = Math.max(40, Math.min(160, (x2 - x1) * 0.45));
    cx1 = roundCoord(x1 + handle);
    cy1 = y1;
    cx2 = roundCoord(x2 - handle);
    cy2 = y2;
  }

  const labelX = roundCoord(0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2);
  const labelY = roundCoord(0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2);

  return {
    path: `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`,
    labelX,
    labelY,
  };
}

function layoutCluster(
  cluster: WorkflowCluster,
  nodeById: ReadonlyMap<string, WorkflowNode>,
  allEdges: WorkflowEdge[],
  frameX: number,
  frameY: number
): WorkflowGroupFrame {
  const clusterNodes = cluster.taskIds
    .map((id) => nodeById.get(id))
    .filter((n): n is WorkflowNode => n !== undefined);

  if (clusterNodes.length === 0) {
    return {
      id: cluster.id,
      group: cluster.group,
      isStandalone: cluster.isStandalone,
      title: cluster.title,
      projectName: cluster.projectName,
      x: frameX,
      y: frameY,
      width: GROUP_PAD_X * 2 + NODE_WIDTH,
      height: GROUP_HEADER_H + GROUP_PAD_Y * 2,
      nodeIds: [],
    };
  }

  const clusterNodeSet = new Set(clusterNodes.map((n) => n.id));
  const intraEdges = allEdges.filter(
    (e) => e.from !== e.to && clusterNodeSet.has(e.from) && clusterNodeSet.has(e.to)
  );

  const outEdgesByNode = new Map<string, WorkflowEdge[]>();
  const rawInDegree = new Map<string, number>();
  for (const n of clusterNodes) {
    outEdgesByNode.set(n.id, []);
    rawInDegree.set(n.id, 0);
  }
  for (const edge of intraEdges) {
    outEdgesByNode.get(edge.from)!.push(edge);
    rawInDegree.set(edge.to, (rawInDegree.get(edge.to) ?? 0) + 1);
  }
  for (const list of outEdgesByNode.values()) {
    list.sort((a, b) => {
      const kp = edgeKindPriority(a.kind) - edgeKindPriority(b.kind);
      if (kp !== 0) return kp;
      const tb = nodeById.get(b.to)!.task;
      const ta = nodeById.get(a.to)!.task;
      return compareTaskOrder(ta, tb);
    });
  }

  const dfsOrder = [...clusterNodes].sort((a, b) => {
    const aRoot = (rawInDegree.get(a.id) ?? 0) === 0 ? 0 : 1;
    const bRoot = (rawInDegree.get(b.id) ?? 0) === 0 ? 0 : 1;
    if (aRoot !== bRoot) return aRoot - bRoot;
    return compareTaskOrder(a.task, b.task);
  });

  const color = new Map<string, 0 | 1 | 2>();
  for (const n of clusterNodes) color.set(n.id, 0);

  const dfsCycleBreak = (u: string): void => {
    color.set(u, 1);
    for (const edge of outEdgesByNode.get(u) ?? []) {
      const targetColor = color.get(edge.to) ?? 0;
      if (targetColor === 1) {
        edge.isBackEdge = true;
      } else if (targetColor === 0) {
        dfsCycleBreak(edge.to);
      }
    }
    color.set(u, 2);
  };

  for (const node of dfsOrder) {
    if (color.get(node.id) === 0) dfsCycleBreak(node.id);
  }

  const dagInDegree = new Map<string, number>();
  const dagSuccs = new Map<string, string[]>();
  const dagPreds = new Map<string, string[]>();
  for (const n of clusterNodes) {
    dagInDegree.set(n.id, 0);
    dagSuccs.set(n.id, []);
    dagPreds.set(n.id, []);
    n.layer = 0;
  }

  const seenDagPair = new Set<string>();
  for (const edge of intraEdges) {
    if (edge.isBackEdge) continue;
    const pairKey = `${edge.from}->${edge.to}`;
    if (seenDagPair.has(pairKey)) continue;
    seenDagPair.add(pairKey);
    dagSuccs.get(edge.from)!.push(edge.to);
    dagPreds.get(edge.to)!.push(edge.from);
    dagInDegree.set(edge.to, (dagInDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = clusterNodes
    .filter((n) => (dagInDegree.get(n.id) ?? 0) === 0)
    .sort((a, b) => compareTaskOrder(a.task, b.task))
    .map((n) => n.id);

  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    const uLayer = nodeById.get(u)!.layer;
    for (const v of dagSuccs.get(u) ?? []) {
      const vNode = nodeById.get(v)!;
      if (uLayer + 1 > vNode.layer) vNode.layer = uLayer + 1;
      const nextDeg = (dagInDegree.get(v) ?? 0) - 1;
      dagInDegree.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  let maxLayer = 0;
  const layers = new Map<number, WorkflowNode[]>();
  for (const n of clusterNodes) {
    if (n.layer > maxLayer) maxLayer = n.layer;
    const col = layers.get(n.layer) ?? [];
    col.push(n);
    layers.set(n.layer, col);
  }

  const layer0Nodes = [...(layers.get(0) ?? [])].sort((a, b) =>
    compareTaskOrder(a.task, b.task)
  );
  const layer0Set = new Set(layer0Nodes.map((n) => n.id));

  const findLaneOwner = (node: WorkflowNode): string | null => {
    const visited = new Set<string>();
    let cur: WorkflowNode | undefined = node;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (layer0Set.has(cur.id)) return cur.id;
      const pid = cur.task.parent_id?.trim();
      if (!pid || !clusterNodeSet.has(pid)) break;
      cur = nodeById.get(pid);
    }
    return null;
  };

  const laneLayerHeights = new Map<string, Map<number, number[]>>();
  for (const rootNode of layer0Nodes) {
    laneLayerHeights.set(rootNode.id, new Map());
  }
  for (const node of clusterNodes) {
    const owner = findLaneOwner(node);
    if (!owner) continue;
    const byLayer = laneLayerHeights.get(owner)!;
    const heights = byLayer.get(node.layer) ?? [];
    heights.push(node.height);
    byLayer.set(node.layer, heights);
  }

  const centerYById = new Map<string, number>();

  let laneCursorY = 0;
  for (const rootNode of layer0Nodes) {
    const byLayer = laneLayerHeights.get(rootNode.id)!;
    let laneHeight = rootNode.height;
    for (const heights of byLayer.values()) {
      const span =
        heights.reduce((sum, h) => sum + h, 0) +
        ROW_GAP * Math.max(0, heights.length - 1);
      if (span > laneHeight) laneHeight = span;
    }
    centerYById.set(rootNode.id, laneCursorY + laneHeight / 2);
    laneCursorY += laneHeight + ROW_GAP;
  }

  for (let layer = 1; layer <= maxLayer; layer++) {
    const colNodes = layers.get(layer) ?? [];
    if (colNodes.length === 0) continue;

    const desiredById = new Map<string, number>();
    for (const node of colNodes) {
      const preds = dagPreds.get(node.id) ?? [];
      const predCenters = preds
        .map((pid) => centerYById.get(pid))
        .filter((cy): cy is number => cy !== undefined);

      if (predCenters.length > 0) {
        desiredById.set(
          node.id,
          predCenters.reduce((sum, v) => sum + v, 0) / predCenters.length
        );
      } else {
        desiredById.set(node.id, laneCursorY + node.height / 2);
      }
    }

    colNodes.sort((a, b) => {
      const da = desiredById.get(a.id) ?? 0;
      const db = desiredById.get(b.id) ?? 0;
      if (Math.abs(da - db) > 0.001) return da - db;
      const aCancelled = a.task.status === "cancelled" ? 1 : 0;
      const bCancelled = b.task.status === "cancelled" ? 1 : 0;
      if (aCancelled !== bCancelled) return aCancelled - bCancelled;
      return compareTaskOrder(a.task, b.task);
    });

    const resolved = resolveLayerCenters(
      colNodes.map((n) => ({
        desiredCenterY: desiredById.get(n.id) ?? 0,
        height: n.height,
      })),
      ROW_GAP
    );

    for (let i = 0; i < colNodes.length; i++) {
      centerYById.set(colNodes[i].id, resolved[i]);
    }
  }

  let minTop = Number.POSITIVE_INFINITY;
  let maxBottom = Number.NEGATIVE_INFINITY;
  for (const node of clusterNodes) {
    const cy = centerYById.get(node.id) ?? node.height / 2;
    const top = cy - node.height / 2;
    const bottom = cy + node.height / 2;
    if (top < minTop) minTop = top;
    if (bottom > maxBottom) maxBottom = bottom;
  }

  const contentTopY = frameY + GROUP_HEADER_H + GROUP_PAD_Y;
  for (const node of clusterNodes) {
    const cy = centerYById.get(node.id) ?? node.height / 2;
    node.x = roundCoord(frameX + GROUP_PAD_X + node.layer * (NODE_WIDTH + COL_GAP));
    node.y = roundCoord(cy - node.height / 2 - minTop + contentTopY);
  }

  const frameWidth = roundCoord(
    GROUP_PAD_X * 2 + (maxLayer + 1) * NODE_WIDTH + maxLayer * COL_GAP
  );
  const frameHeight = roundCoord(
    GROUP_HEADER_H + GROUP_PAD_Y * 2 + Math.max(0, maxBottom - minTop)
  );

  return {
    id: cluster.id,
    group: cluster.group,
    isStandalone: cluster.isStandalone,
    title: cluster.title,
    projectName: cluster.projectName,
    x: roundCoord(frameX),
    y: roundCoord(frameY),
    width: frameWidth,
    height: frameHeight,
    nodeIds: clusterNodes.map((n) => n.id),
  };
}

export function layoutWorkflowGraph(
  tasks: readonly TaskSummary[],
  groups: readonly TaskGroupSummary[] = [],
  options: WorkflowLayoutOptions = {}
): WorkflowGraphLayout {
  const { nodes, nodeById, edges, clusters } = buildWorkflowGraph(tasks, groups, options);

  const frames: WorkflowGroupFrame[] = [];
  let cursorY = CANVAS_PAD;

  for (const cluster of clusters) {
    const frame = layoutCluster(cluster, nodeById, edges, CANVAS_PAD, cursorY);
    frames.push(frame);
    cursorY = roundCoord(cursorY + frame.height + GROUP_GAP);
  }

  for (const edge of edges) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode) continue;
    const geom = computeEdgePath(fromNode, toNode, Boolean(edge.isBackEdge));
    edge.path = geom.path;
    edge.labelX = geom.labelX;
    edge.labelY = geom.labelY;
  }

  const bounds: WorkflowGraphBounds =
    frames.length === 0
      ? { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
      : (() => {
          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          for (const frame of frames) {
            if (frame.x < minX) minX = frame.x;
            if (frame.y < minY) minY = frame.y;
            if (frame.x + frame.width > maxX) maxX = frame.x + frame.width;
            if (frame.y + frame.height > maxY) maxY = frame.y + frame.height;
          }
          return {
            minX: roundCoord(minX),
            minY: roundCoord(minY),
            maxX: roundCoord(maxX),
            maxY: roundCoord(maxY),
            width: roundCoord(maxX - minX),
            height: roundCoord(maxY - minY),
          };
        })();

  return { nodes, nodeById, edges, frames, bounds };
}

export function computeLineageSet(
  nodeId: string,
  edges: readonly WorkflowEdge[]
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  if (!nodeId) return { nodeIds, edgeIds };

  const incoming = new Map<string, WorkflowEdge[]>();
  const outgoing = new Map<string, WorkflowEdge[]>();
  for (const edge of edges) {
    const inList = incoming.get(edge.to) ?? [];
    inList.push(edge);
    incoming.set(edge.to, inList);

    const outList = outgoing.get(edge.from) ?? [];
    outList.push(edge);
    outgoing.set(edge.from, outList);
  }

  nodeIds.add(nodeId);

  const visitedUp = new Set<string>([nodeId]);
  const upQueue: string[] = [nodeId];
  for (let head = 0; head < upQueue.length; head++) {
    const cur = upQueue[head];
    for (const edge of incoming.get(cur) ?? []) {
      edgeIds.add(edge.id);
      nodeIds.add(edge.from);
      if (!visitedUp.has(edge.from)) {
        visitedUp.add(edge.from);
        upQueue.push(edge.from);
      }
    }
  }

  const visitedDown = new Set<string>([nodeId]);
  const downQueue: string[] = [nodeId];
  for (let head = 0; head < downQueue.length; head++) {
    const cur = downQueue[head];
    for (const edge of outgoing.get(cur) ?? []) {
      edgeIds.add(edge.id);
      nodeIds.add(edge.to);
      if (!visitedDown.has(edge.to)) {
        visitedDown.add(edge.to);
        downQueue.push(edge.to);
      }
    }
  }

  return { nodeIds, edgeIds };
}
