import type {
  TaskGroupCounts,
  TaskGroupSummary,
  TaskStatus,
  TaskSummary,
} from "@hydra/protocol";
import type {
  WorkflowCluster,
  WorkflowEdge,
  WorkflowEdgeKind,
  WorkflowGraphBuildResult,
  WorkflowLayoutOptions,
  WorkflowNode,
} from "./workflowTypes.js";

export const NODE_WIDTH = 268;
export const NODE_HEIGHT_BASE = 112;
export const NODE_HEIGHT_WITH_ALERT = 136;
export const STANDALONE_FRAME_ID = "__standalone__";
export const STANDALONE_FRAME_TITLE = "Standalone Workflows";

function isActiveStatus(status: TaskStatus): boolean {
  return status === "running" || status === "gate_checking";
}

export function compareTaskOrder(a: TaskSummary, b: TaskSummary): number {
  return (
    a.created_at - b.created_at ||
    a.hop_count - b.hop_count ||
    a.id.localeCompare(b.id)
  );
}

export function hasNodeAlertStrip(
  task: TaskSummary,
  hiddenDeps: readonly string[] = []
): boolean {
  if (task.status === "ready" && (task.waiting_reason ?? "").trim().length > 0) {
    return true;
  }
  if ((task.open_ask_count ?? 0) > 0) return true;
  if (task.status === "needs_you") return true;
  if (hiddenDeps.length > 0) return true;
  return false;
}

function detectRework(
  task: TaskSummary,
  taskById: ReadonlyMap<string, TaskSummary>
): boolean {
  const visited = new Set<string>([task.id]);
  let cursorId = task.parent_id;
  while (cursorId && !visited.has(cursorId)) {
    visited.add(cursorId);
    const parent = taskById.get(cursorId);
    if (!parent) break;
    if (parent.type === task.type) return true;
    cursorId = parent.parent_id;
  }
  return false;
}

function resolveChainFrontier(
  depId: string,
  childrenByParent: ReadonlyMap<string, readonly TaskSummary[]>
): string[] {
  const visited = new Set<string>();
  const leaves: string[] = [];

  const dfs = (curId: string): void => {
    if (visited.has(curId)) return;
    visited.add(curId);

    const rawChildren = (childrenByParent.get(curId) ?? []).filter(
      (child) => !visited.has(child.id)
    );
    if (rawChildren.length === 0) {
      leaves.push(curId);
      return;
    }

    const nonCancelled = rawChildren.filter((child) => child.status !== "cancelled");
    const nextChildren = nonCancelled.length > 0 ? nonCancelled : rawChildren;
    for (const child of nextChildren) {
      dfs(child.id);
    }
  };

  dfs(depId);
  return leaves.length > 0 ? leaves : [depId];
}

function isChainDependencySatisfied(
  depId: string,
  taskById: ReadonlyMap<string, TaskSummary>,
  childrenByParent: ReadonlyMap<string, readonly TaskSummary[]>
): boolean {
  const root = taskById.get(depId);
  if (!root || root.status !== "completed") return false;

  const visited = new Set<string>([depId]);
  const queue: string[] = [depId];

  for (let head = 0; head < queue.length; head++) {
    const parentId = queue[head];
    const children = (childrenByParent.get(parentId) ?? []).filter(
      (child) => !visited.has(child.id)
    );
    if (children.length === 0) continue;

    const hasNonCancelledSibling = children.some((child) => child.status !== "cancelled");

    for (const child of children) {
      visited.add(child.id);
      if (child.status === "cancelled") {
        if (!hasNonCancelledSibling) return false;
        queue.push(child.id);
        continue;
      }
      if (child.status !== "completed") return false;
      queue.push(child.id);
    }
  }

  return true;
}

function buildSyntheticGroup(
  groupId: string,
  items: readonly TaskSummary[]
): TaskGroupSummary {
  const counts: TaskGroupCounts = {
    total: items.length,
    staged: 0,
    pending_approval: 0,
    ready: 0,
    running: 0,
    gate_checking: 0,
    needs_you: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };

  let minCreated = Number.POSITIVE_INFINITY;
  let maxUpdated = 0;
  for (const item of items) {
    if (item.created_at < minCreated) minCreated = item.created_at;
    const stamp = item.updated_at || item.created_at;
    if (stamp > maxUpdated) maxUpdated = stamp;
    switch (item.status) {
      case "staged":
        counts.staged = (counts.staged ?? 0) + 1;
        break;
      case "pending_approval":
        counts.pending_approval = (counts.pending_approval ?? 0) + 1;
        break;
      case "ready":
        counts.ready = (counts.ready ?? 0) + 1;
        break;
      case "running":
        counts.running = (counts.running ?? 0) + 1;
        break;
      case "gate_checking":
        counts.gate_checking = (counts.gate_checking ?? 0) + 1;
        break;
      case "needs_you":
        counts.needs_you = (counts.needs_you ?? 0) + 1;
        break;
      case "completed":
        counts.completed = (counts.completed ?? 0) + 1;
        break;
      case "failed":
        counts.failed = (counts.failed ?? 0) + 1;
        break;
      case "cancelled":
        counts.cancelled = (counts.cancelled ?? 0) + 1;
        break;
    }
  }

  return {
    id: groupId,
    project_root: items[0]?.project_root ?? "",
    project_name: items[0]?.project_name,
    title: `Task Group ${groupId}`,
    status: "archived",
    counts,
    created_by: "",
    created_at: Number.isFinite(minCreated) ? minCreated : 0,
    updated_at: maxUpdated,
  };
}

function getClusterSortMetrics(
  cluster: WorkflowCluster,
  taskById: ReadonlyMap<string, TaskSummary>
): {
  isStandalone: boolean;
  needsAttention: boolean;
  hasActive: boolean;
  updatedAt: number;
} {
  if (cluster.isStandalone) {
    return { isStandalone: true, needsAttention: false, hasActive: false, updatedAt: 0 };
  }

  const group = cluster.group;
  let taskNeedsYou = 0;
  let taskPendingApproval = 0;
  let taskActive = 0;
  let maxTaskUpdated = 0;

  for (const tid of cluster.taskIds) {
    const task = taskById.get(tid);
    if (!task) continue;
    if (task.status === "needs_you" || (task.open_ask_count ?? 0) > 0) taskNeedsYou++;
    if (task.status === "pending_approval") taskPendingApproval++;
    if (isActiveStatus(task.status)) taskActive++;
    const stamp = task.updated_at || task.created_at;
    if (stamp > maxTaskUpdated) maxTaskUpdated = stamp;
  }

  const needsAttention =
    group?.status === "pending_approval" ||
    (group?.counts.pending_approval ?? 0) > 0 ||
    (group?.counts.needs_you ?? 0) > 0 ||
    taskPendingApproval > 0 ||
    taskNeedsYou > 0;

  const activeCount = (group?.counts.running ?? 0) + (group?.counts.gate_checking ?? 0);
  const hasActive = activeCount > 0 || taskActive > 0;
  const groupUpdated = group ? group.updated_at || group.created_at || 0 : 0;

  return {
    isStandalone: false,
    needsAttention,
    hasActive,
    updatedAt: Math.max(groupUpdated, maxTaskUpdated),
  };
}

export function buildWorkflowGraph(
  tasks: readonly TaskSummary[],
  groups: readonly TaskGroupSummary[] = [],
  options: WorkflowLayoutOptions = {}
): WorkflowGraphBuildResult {
  const uniqueTasks: TaskSummary[] = [];
  const taskById = new Map<string, TaskSummary>();
  for (const task of tasks) {
    if (!task.id || taskById.has(task.id)) continue;
    taskById.set(task.id, task);
    uniqueTasks.push(task);
  }

  const childrenByParent = new Map<string, TaskSummary[]>();
  for (const task of uniqueTasks) {
    const parentId = task.parent_id?.trim();
    if (!parentId || parentId === task.id || !taskById.has(parentId)) continue;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(task);
    childrenByParent.set(parentId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(compareTaskOrder);
  }

  const hiddenDepsByTaskId = new Map<string, string[]>();
  const edgeMap = new Map<string, WorkflowEdge>();

  const registerEdge = (edge: WorkflowEdge): void => {
    const existing = edgeMap.get(edge.id);
    if (!existing) {
      edgeMap.set(edge.id, edge);
      return;
    }
    if (
      existing.kind === "dep_chain" &&
      edge.kind === "dep_chain" &&
      existing.satisfied !== undefined &&
      edge.satisfied !== undefined
    ) {
      existing.satisfied = existing.satisfied && edge.satisfied;
      const target = taskById.get(existing.to);
      existing.active = existing.satisfied && Boolean(target && isActiveStatus(target.status));
    }
  };

  for (const task of uniqueTasks) {
    const parentId = task.parent_id?.trim();
    if (!parentId || parentId === task.id || !taskById.has(parentId)) continue;

    const kind: WorkflowEdgeKind = detectRework(task, taskById) ? "rework" : "causal";
    registerEdge({
      id: `${kind}:${parentId}->${task.id}`,
      from: parentId,
      to: task.id,
      kind,
      active: isActiveStatus(task.status),
      path: "",
      labelX: 0,
      labelY: 0,
    });
  }

  for (const task of uniqueTasks) {
    if (!task.depends_on || task.depends_on.length === 0) continue;

    const seenDeps = new Set<string>();
    const hiddenDeps: string[] = [];
    const chainMode = task.depends_mode === "chain";

    for (const rawDepId of task.depends_on) {
      const depId = rawDepId.trim();
      if (!depId || depId === task.id || seenDeps.has(depId)) continue;
      seenDeps.add(depId);

      const depTask = taskById.get(depId);
      if (!depTask) {
        hiddenDeps.push(depId);
        continue;
      }

      if (chainMode) {
        const leaves = resolveChainFrontier(depId, childrenByParent);
        const satisfied = isChainDependencySatisfied(depId, taskById, childrenByParent);
        const active = satisfied && isActiveStatus(task.status);

        for (const leafId of leaves) {
          if (leafId === task.id) continue;
          registerEdge({
            id: `dep_chain:${leafId}->${task.id}`,
            from: leafId,
            to: task.id,
            kind: "dep_chain",
            rootDepId: depId,
            satisfied,
            active,
            path: "",
            labelX: 0,
            labelY: 0,
          });
        }
      } else {
        const satisfied = depTask.status === "completed";
        registerEdge({
          id: `dep_task:${depId}->${task.id}`,
          from: depId,
          to: task.id,
          kind: "dep_task",
          rootDepId: depId,
          satisfied,
          active: satisfied && isActiveStatus(task.status),
          path: "",
          labelX: 0,
          labelY: 0,
        });
      }
    }

    if (hiddenDeps.length > 0) {
      hiddenDepsByTaskId.set(task.id, hiddenDeps);
    }
  }

  const edges = Array.from(edgeMap.values());
  const inCount = new Map<string, number>();
  const outCount = new Map<string, number>();
  const activeInCount = new Map<string, number>();
  const activeOutCount = new Map<string, number>();

  for (const edge of edges) {
    outCount.set(edge.from, (outCount.get(edge.from) ?? 0) + 1);
    inCount.set(edge.to, (inCount.get(edge.to) ?? 0) + 1);
    if (edge.active) {
      activeOutCount.set(edge.from, (activeOutCount.get(edge.from) ?? 0) + 1);
      activeInCount.set(edge.to, (activeInCount.get(edge.to) ?? 0) + 1);
    }
  }

  const nodes: WorkflowNode[] = [];
  const nodeById = new Map<string, WorkflowNode>();

  for (const task of uniqueTasks) {
    const hiddenDeps = hiddenDepsByTaskId.get(task.id) ?? [];
    const height = hasNodeAlertStrip(task, hiddenDeps)
      ? NODE_HEIGHT_WITH_ALERT
      : NODE_HEIGHT_BASE;
    const node: WorkflowNode = {
      id: task.id,
      task,
      groupId: task.task_group_id?.trim() || null,
      x: 0,
      y: 0,
      width: NODE_WIDTH,
      height,
      layer: 0,
      hiddenDeps,
      hasInEdges: (inCount.get(task.id) ?? 0) > 0,
      hasOutEdges: (outCount.get(task.id) ?? 0) > 0,
      hasActiveIn: (activeInCount.get(task.id) ?? 0) > 0,
      hasActiveOut: (activeOutCount.get(task.id) ?? 0) > 0,
    };
    nodes.push(node);
    nodeById.set(node.id, node);
  }

  const tasksByGroup = new Map<string, TaskSummary[]>();
  const standaloneTasks: TaskSummary[] = [];

  for (const task of uniqueTasks) {
    const gid = task.task_group_id?.trim();
    if (gid) {
      const list = tasksByGroup.get(gid) ?? [];
      list.push(task);
      tasksByGroup.set(gid, list);
    } else {
      standaloneTasks.push(task);
    }
  }

  const includeEmptyGroups =
    options.includeEmptyGroups ?? !(options.hasActiveFilter ?? false);

  const clusters: WorkflowCluster[] = [];
  const knownGroupIds = new Set<string>();

  for (const group of groups) {
    if (!group.id || knownGroupIds.has(group.id)) continue;
    knownGroupIds.add(group.id);
    const items = tasksByGroup.get(group.id) ?? [];
    if (items.length === 0 && !includeEmptyGroups) continue;
    clusters.push({
      id: group.id,
      group,
      isStandalone: false,
      title: group.title || `Task Group ${group.id}`,
      projectName: group.project_name || items[0]?.project_name,
      taskIds: items.map((t) => t.id),
    });
  }

  const unknownGroupIds = Array.from(tasksByGroup.keys())
    .filter((gid) => !knownGroupIds.has(gid))
    .sort((a, b) => a.localeCompare(b));

  for (const gid of unknownGroupIds) {
    const items = tasksByGroup.get(gid) ?? [];
    const synthetic = buildSyntheticGroup(gid, items);
    clusters.push({
      id: gid,
      group: synthetic,
      isStandalone: false,
      title: synthetic.title,
      projectName: synthetic.project_name,
      taskIds: items.map((t) => t.id),
    });
  }

  if (standaloneTasks.length > 0) {
    clusters.push({
      id: STANDALONE_FRAME_ID,
      group: null,
      isStandalone: true,
      title: STANDALONE_FRAME_TITLE,
      projectName: undefined,
      taskIds: standaloneTasks.map((t) => t.id),
    });
  }

  const sortMeta = new Map<string, ReturnType<typeof getClusterSortMetrics>>();
  for (const cluster of clusters) {
    sortMeta.set(cluster.id, getClusterSortMetrics(cluster, taskById));
  }

  clusters.sort((a, b) => {
    const ma = sortMeta.get(a.id)!;
    const mb = sortMeta.get(b.id)!;
    if (ma.isStandalone !== mb.isStandalone) return ma.isStandalone ? 1 : -1;
    if (ma.needsAttention !== mb.needsAttention) return ma.needsAttention ? -1 : 1;
    if (ma.hasActive !== mb.hasActive) return ma.hasActive ? -1 : 1;
    if (ma.updatedAt !== mb.updatedAt) return mb.updatedAt - ma.updatedAt;
    return a.id.localeCompare(b.id);
  });

  return { nodes, nodeById, edges, clusters };
}
