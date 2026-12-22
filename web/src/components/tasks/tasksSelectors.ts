import type {
  BotGroupSummary,
  BotSummary,
  ListBotsResponse,
  MachineInfo,
  ProjectScopeSummary,
  TaskAskItem,
  TaskGroupSummary,
  TaskSummary,
} from "@hydra/protocol";

export interface GlobalProjectTasksSection {
  name: string;
  root: string;
  tasks: TaskSummary[];
  groups: TaskGroupSummary[];
}

export function resolveActiveMachine(
  machines: ReadonlyArray<MachineInfo>,
  selectedMachineId: string | null
): MachineInfo | null {
  if (machines.length === 0) return null;
  if (selectedMachineId) {
    const found = machines.find((m) => m.machine_id === selectedMachineId);
    if (found) return found;
  }
  return machines.find((m) => m.online) ?? machines[0]!;
}

export function resolveTaskScopes(
  botsData: ListBotsResponse | null
): ProjectScopeSummary[] {
  const raw = botsData?.scopes ?? [];
  if (raw.length === 0) {
    return [
      {
        scope_root: "",
        name: "Global",
        is_git_repo: false,
        bot_count: 0,
        running_tasks: 0,
        needs_you_count: 0,
      },
    ];
  }
  return raw;
}

export function buildTaskCountByScope(
  allTasks: ReadonlyArray<TaskSummary>
): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of allTasks) {
    if (!t.project_root) continue;
    map.set(t.project_root, (map.get(t.project_root) ?? 0) + 1);
  }
  return map;
}

export function selectScopedBots(
  allBots: ReadonlyArray<BotSummary>,
  selectedScope: string
): BotSummary[] {
  return selectedScope === ""
    ? [...allBots]
    : allBots.filter((b) => b.scope_root === selectedScope);
}

export function selectScopedGroups(
  allGroups: ReadonlyArray<BotGroupSummary>,
  selectedScope: string
): BotGroupSummary[] {
  return allGroups.filter((g) => g.scope_root === selectedScope);
}

export function selectScopedTaskGroups(
  taskGroups: ReadonlyArray<TaskGroupSummary>,
  selectedScope: string
): TaskGroupSummary[] {
  return selectedScope === ""
    ? [...taskGroups]
    : taskGroups.filter((g) => g.project_root === selectedScope);
}

export function selectPendingApprovalGroups(
  groups: ReadonlyArray<TaskGroupSummary>
): TaskGroupSummary[] {
  return groups.filter((g) => g.status === "pending_approval");
}

export function buildPendingGroupsByScope(
  pendingGroups: ReadonlyArray<TaskGroupSummary>
): Map<string, number> {
  const map = new Map<string, number>();
  for (const g of pendingGroups) {
    map.set(g.project_root, (map.get(g.project_root) ?? 0) + 1);
  }
  return map;
}

export function selectScopedTasks(
  allTasks: ReadonlyArray<TaskSummary>,
  selectedScope: string,
  statusFilter: string,
  groupFilter: string
): TaskSummary[] {
  const isGlobalView = selectedScope === "";
  let list = isGlobalView
    ? [...allTasks]
    : allTasks.filter((t) => t.project_root === selectedScope);
  if (statusFilter !== "all") {
    list = list.filter((t) => t.status === statusFilter);
  }
  if (!isGlobalView && groupFilter !== "all") {
    list = list.filter((t) => t.group_id === groupFilter);
  }
  return list;
}

export function selectScopedOpenAsks(
  allOpenAsks: ReadonlyArray<TaskAskItem>,
  allTasks: ReadonlyArray<TaskSummary>,
  selectedScope: string
): TaskAskItem[] {
  if (selectedScope === "") return [...allOpenAsks];
  const taskIds = new Set(
    allTasks.filter((t) => t.project_root === selectedScope).map((t) => t.id)
  );
  return allOpenAsks.filter((a) => taskIds.has(a.task_id));
}

export function indexTasksById(
  allTasks: ReadonlyArray<TaskSummary>
): Map<string, TaskSummary> {
  const map = new Map<string, TaskSummary>();
  for (const t of allTasks) map.set(t.id, t);
  return map;
}

export function indexBotsByScopeAndId(
  scopedBots: ReadonlyArray<BotSummary>
): Map<string, BotSummary> {
  const map = new Map<string, BotSummary>();
  for (const b of scopedBots) map.set(`${b.scope_root}|${b.id}`, b);
  return map;
}

export function groupGlobalTasksByProject(
  scopedTasks: ReadonlyArray<TaskSummary>,
  taskGroups: ReadonlyArray<TaskGroupSummary>,
  statusFilter: string,
  globalLabel: string
): GlobalProjectTasksSection[] {
  const map = new Map<string, GlobalProjectTasksSection>();
  for (const tItem of scopedTasks) {
    const key = tItem.project_root || "";
    const cur = map.get(key) ?? {
      name: tItem.project_root ? tItem.project_name || tItem.project_root : globalLabel,
      root: key,
      tasks: [],
      groups: [],
    };
    cur.tasks.push(tItem);
    map.set(key, cur);
  }
  for (const g of taskGroups) {
    const key = g.project_root || "";
    const existing = map.get(key);
    if (existing) {
      existing.groups.push(g);
    } else if (statusFilter === "all") {
      map.set(key, {
        name: g.project_root ? g.project_name || g.project_root : globalLabel,
        root: key,
        tasks: [],
        groups: [g],
      });
    }
  }
  return Array.from(map.values());
}
