import {
  isExternalFilePath,
  isHomeRelativeFilePath,
  type ParsedFileLink,
  type SessionSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { pathBaseName } from "../utils/pathUtils.js";
import {
  EXTERNAL_FILE_PROJECT_MARKER,
  splitExternalFileTarget,
} from "../utils/resolveProjectFileLink.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  ResolvedRightFileTreeContext,
  RightFileTreeContextSource,
  RightFileTreeEmptyReason,
  WorkbenchPaneState,
  WorkbenchState,
  WorkbenchTab,
} from "./types.js";

export const MIN_SPLIT_RATIO = 0.25;
export const MAX_SPLIT_RATIO = 0.75;
export const DEFAULT_SPLIT_RATIO = 0.5;
export const MAX_KEEP_ALIVE_TABS_PER_PANE = 6;

/**
 * Stateful timeline and document tabs (`coworkers`, `session`, `file`, `diff`) remain
 * mounted when inactive (bounded by `MAX_KEEP_ALIVE_TABS_PER_PANE`) so switching back
 * to PDFs, diffs, chats, or workrooms is instant with 0 network refetches.
 * Lightweight list tabs (`inbox`, `project`, `tasks`) unmount immediately to avoid
 * duplicate DOM text and wasted memory.
 */
export function isKeepAliveEligibleTab(tab: Pick<WorkbenchTab, "kind">): boolean {
  return (
    tab.kind === "coworkers" ||
    tab.kind === "session" ||
    tab.kind === "file" ||
    tab.kind === "diff"
  );
}

/**
 * Maintains a bounded LRU list of mounted tab IDs per pane (oldest -> newest).
 * - Immediately drops tabs that were closed (no longer in `openTabs`).
 * - Keeps inactive tabs only when `isKeepAliveEligibleTab(tab)` is true.
 * - Always mounts and promotes the active tab (regardless of `kind`) to most-recently-used.
 * - Evicts the least-recently-used non-active tabs whenever length exceeds `maxCached`.
 */
export function reconcileKeepAliveTabIds(
  prevIds: ReadonlyArray<string>,
  openTabs: ReadonlyArray<Pick<WorkbenchTab, "id" | "kind">>,
  activeTabId: string | null,
  maxCached: number = MAX_KEEP_ALIVE_TABS_PER_PANE
): string[] {
  const openById = new Map(openTabs.map((t) => [t.id, t]));
  const resolvedActive =
    activeTabId && openById.has(activeTabId) ? activeTabId : (openTabs[0]?.id ?? null);
  const kept: string[] = [];
  for (const id of prevIds) {
    if (id === resolvedActive) continue;
    const tab = openById.get(id);
    if (tab && isKeepAliveEligibleTab(tab)) {
      kept.push(id);
    }
  }
  if (resolvedActive) {
    kept.push(resolvedActive);
  }
  const cap = Math.max(1, maxCached);
  while (kept.length > cap) {
    kept.shift();
  }
  if (kept.length === prevIds.length && kept.every((id, i) => id === prevIds[i])) {
    return prevIds as string[];
  }
  return kept;
}

export type PerMachineSectionTabKind = "inbox" | "tasks" | "coworkers";

export interface SectionTabMachineOptions {
  machineId?: string | null;
  machineName?: string | null;
}

export function isPerMachineSectionTab(
  tab: Pick<WorkbenchTab, "kind">
): tab is Extract<WorkbenchTab, { kind: PerMachineSectionTabKind }> {
  return tab.kind === "inbox" || tab.kind === "tasks" || tab.kind === "coworkers";
}

function normalizeMachineScope(opts?: SectionTabMachineOptions): {
  machineId?: string;
  machineName?: string;
} {
  const machineId = opts?.machineId?.trim() || undefined;
  const machineName = machineId ? opts?.machineName?.trim() || undefined : undefined;
  return { machineId, machineName };
}

export function buildSectionTabId(
  kind: PerMachineSectionTabKind,
  machineId?: string | null
): string {
  const trimmed = machineId?.trim();
  return trimmed ? `${kind}:${trimmed}` : kind;
}

export function inboxTab(opts?: SectionTabMachineOptions): WorkbenchTab {
  const { machineId, machineName } = normalizeMachineScope(opts);
  return {
    id: buildSectionTabId("inbox", machineId),
    kind: "inbox",
    ...(machineId ? { machineId } : {}),
    ...(machineName ? { machineName } : {}),
    title: "Inbox",
  };
}

export function tasksTab(opts?: SectionTabMachineOptions): WorkbenchTab {
  const { machineId, machineName } = normalizeMachineScope(opts);
  return {
    id: buildSectionTabId("tasks", machineId),
    kind: "tasks",
    ...(machineId ? { machineId } : {}),
    ...(machineName ? { machineName } : {}),
    title: "Workflow",
  };
}

export function coworkersTab(opts?: SectionTabMachineOptions): WorkbenchTab {
  const { machineId, machineName } = normalizeMachineScope(opts);
  return {
    id: buildSectionTabId("coworkers", machineId),
    kind: "coworkers",
    ...(machineId ? { machineId } : {}),
    ...(machineName ? { machineName } : {}),
    title: "Coworkers",
  };
}

export function sessionTabFromSummary(s: SessionSummary): WorkbenchTab {
  return {
    id: `session:${s.machine_id}:${s.agent_type}:${s.session_id}`,
    kind: "session",
    machineId: s.machine_id,
    agentType: s.agent_type,
    sessionId: s.session_id,
    projectId: s.project_id,
    projectName: s.project_name || s.project_id,
    projectPath: s.project_path,
    title: s.title || s.session_id,
  };
}

export function projectTab(opts: {
  machineId: string;
  projectId: string;
  projectName: string;
  projectPath: string;
}): WorkbenchTab {
  return {
    id: `project:${opts.machineId}:${opts.projectId}`,
    kind: "project",
    machineId: opts.machineId,
    projectId: opts.projectId,
    projectName: opts.projectName,
    projectPath: opts.projectPath,
    title: opts.projectName || opts.projectId,
  };
}

export function fileTab(opts: {
  machineId: string;
  projectPath: string;
  projectName: string;
  filePath: string;
  highlightStart?: number;
  highlightEnd?: number;
  initialEditMode?: boolean;
  workroomId?: string;
  mountAccess?: "rw" | "ro";
}): WorkbenchTab {
  const base = pathBaseName(opts.filePath, opts.filePath) || opts.filePath;
  return {
    id: `file:${opts.machineId}:${opts.projectPath}:${opts.filePath}`,
    kind: "file",
    machineId: opts.machineId,
    projectPath: opts.projectPath,
    projectName: opts.projectName,
    filePath: opts.filePath,
    highlightStart: opts.highlightStart,
    highlightEnd: opts.highlightEnd,
    initialEditMode: opts.initialEditMode,
    workroomId: opts.workroomId,
    mountAccess: opts.mountAccess,
    title: base,
  };
}

export function diffTab(opts: {
  machineId: string;
  projectPath: string;
  projectName: string;
}): WorkbenchTab {
  return {
    id: `diff:${opts.machineId}:${opts.projectPath}`,
    kind: "diff",
    machineId: opts.machineId,
    projectPath: opts.projectPath,
    projectName: opts.projectName,
    title: `Diff · ${opts.projectName}`,
  };
}

export function createInitialWorkbenchState(
  initialMachine?: SectionTabMachineOptions
): WorkbenchState {
  const initial = inboxTab(initialMachine);
  return {
    leftSidebarOpen: true,
    rightSidebarOpen: false,
    panes: [
      {
        id: "primary",
        tabs: [initial],
        activeTabId: initial.id,
      },
    ],
    activePaneId: "primary",
    splitRatio: DEFAULT_SPLIT_RATIO,
  };
}

/**
 * Smoothly migrates legacy/cold-start unscoped `inbox` / `tasks` / `coworkers` tabs
 * (without `machineId`) to the resolved active machine once machines load, without
 * creating duplicate tabs if a scoped tab for that machine already exists.
 */
export function bindUnscopedSectionTabsToMachine(
  state: WorkbenchState,
  machineId: string,
  machineName?: string | null
): WorkbenchState {
  const trimmedId = machineId.trim();
  if (!trimmedId) return state;
  const trimmedName = machineName?.trim() || undefined;
  let changed = false;

  const nextPanes = state.panes.map((pane) => {
    let paneChanged = false;
    let nextActiveTabId = pane.activeTabId;
    const seenIds = new Set<string>();
    for (const tab of pane.tabs) {
      if (!isPerMachineSectionTab(tab) || tab.machineId) {
        seenIds.add(tab.id);
      }
    }

    const nextTabs: WorkbenchTab[] = [];
    for (const tab of pane.tabs) {
      if (isPerMachineSectionTab(tab) && !tab.machineId) {
        paneChanged = true;
        const nextId = buildSectionTabId(tab.kind, trimmedId);
        if (seenIds.has(nextId)) {
          if (nextActiveTabId === tab.id) {
            nextActiveTabId = nextId;
          }
          continue;
        }
        seenIds.add(nextId);
        if (nextActiveTabId === tab.id) {
          nextActiveTabId = nextId;
        }
        nextTabs.push({
          ...tab,
          id: nextId,
          machineId: trimmedId,
          ...(trimmedName ? { machineName: trimmedName } : {}),
        });
      } else {
        nextTabs.push(tab);
      }
    }

    if (!paneChanged) return pane;
    changed = true;
    return { ...pane, tabs: nextTabs, activeTabId: nextActiveTabId };
  });

  return changed ? { ...state, panes: nextPanes } : state;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
}

function getPane(state: WorkbenchState, paneId: PaneId): WorkbenchPaneState | undefined {
  return state.panes.find((p) => p.id === paneId);
}

function upsertTabInPane(pane: WorkbenchPaneState, tab: WorkbenchTab): WorkbenchPaneState {
  const idx = pane.tabs.findIndex((t) => t.id === tab.id);
  if (idx >= 0) {
    const nextTabs = [...pane.tabs];
    nextTabs[idx] = tab;
    return { ...pane, tabs: nextTabs, activeTabId: tab.id };
  }
  return {
    ...pane,
    tabs: [...pane.tabs, tab],
    activeTabId: tab.id,
  };
}

export function openWorkbenchTab(
  state: WorkbenchState,
  tab: WorkbenchTab,
  target: "active" | "side" | PaneId = "active"
): WorkbenchState {
  // If targeting active pane and tab already exists in any pane, focus & update it in place.
  if (target === "active") {
    for (const pane of state.panes) {
      if (pane.tabs.some((t) => t.id === tab.id)) {
        return {
          ...state,
          activePaneId: pane.id,
          panes: state.panes.map((p) => (p.id === pane.id ? upsertTabInPane(p, tab) : p)),
        };
      }
    }
    // Smoothly upgrade an unscoped legacy tab of the same section kind in place instead of
    // leaving both legacy `"inbox"` and scoped `"inbox:m1"` open simultaneously.
    if (isPerMachineSectionTab(tab) && tab.machineId) {
      for (const pane of state.panes) {
        const legacyIdx = pane.tabs.findIndex(
          (t) => t.kind === tab.kind && isPerMachineSectionTab(t) && !t.machineId
        );
        if (legacyIdx >= 0) {
          const nextTabs = [...pane.tabs];
          nextTabs[legacyIdx] = tab;
          return {
            ...state,
            activePaneId: pane.id,
            panes: state.panes.map((p) =>
              p.id === pane.id ? { ...p, tabs: nextTabs, activeTabId: tab.id } : p
            ),
          };
        }
      }
    }
    const targetId = getPane(state, state.activePaneId)?.id ?? state.panes[0].id;
    return {
      ...state,
      activePaneId: targetId,
      panes: state.panes.map((p) => (p.id === targetId ? upsertTabInPane(p, tab) : p)),
    };
  }

  // Opening to the side: ensure a second pane exists and place/focus tab in the OTHER pane.
  if (target === "side") {
    if (state.panes.length === 1) {
      const secondary: WorkbenchPaneState = {
        id: "secondary",
        tabs: [tab],
        activeTabId: tab.id,
      };
      return {
        ...state,
        panes: [state.panes[0], secondary],
        activePaneId: "secondary",
      };
    }
    const otherPaneId: PaneId = state.activePaneId === "primary" ? "secondary" : "primary";
    return {
      ...state,
      activePaneId: otherPaneId,
      panes: state.panes.map((p) => (p.id === otherPaneId ? upsertTabInPane(p, tab) : p)),
    };
  }

  // Explicit pane target ("primary" | "secondary")
  if (target === "secondary" && state.panes.length === 1) {
    return {
      ...state,
      panes: [state.panes[0], { id: "secondary", tabs: [tab], activeTabId: tab.id }],
      activePaneId: "secondary",
    };
  }
  const resolvedId: PaneId = getPane(state, target)?.id ?? state.panes[0].id;
  return {
    ...state,
    activePaneId: resolvedId,
    panes: state.panes.map((p) => (p.id === resolvedId ? upsertTabInPane(p, tab) : p)),
  };
}

export function selectWorkbenchTab(
  state: WorkbenchState,
  paneId: PaneId,
  tabId: string
): WorkbenchState {
  const pane = getPane(state, paneId);
  if (!pane || !pane.tabs.some((t) => t.id === tabId)) return state;
  return {
    ...state,
    activePaneId: paneId,
    panes: state.panes.map((p) => (p.id === paneId ? { ...p, activeTabId: tabId } : p)),
  };
}

export function focusWorkbenchPane(state: WorkbenchState, paneId: PaneId): WorkbenchState {
  if (!getPane(state, paneId) || state.activePaneId === paneId) return state;
  return { ...state, activePaneId: paneId };
}

export function closeWorkbenchTab(
  state: WorkbenchState,
  paneId: PaneId,
  tabId: string,
  fallbackMachine?: SectionTabMachineOptions
): WorkbenchState {
  const pane = getPane(state, paneId);
  if (!pane) return state;
  const idx = pane.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return state;

  const remaining = pane.tabs.filter((t) => t.id !== tabId);

  // If closing the last tab in a pane:
  if (remaining.length === 0) {
    if (state.panes.length === 2) {
      const surviving = state.panes.find((p) => p.id !== paneId)!;
      const promoted: WorkbenchPaneState = { ...surviving, id: "primary" };
      return {
        ...state,
        panes: [promoted],
        activePaneId: "primary",
      };
    }
    // Only 1 pane left and now empty -> fall back cleanly to Inbox tab
    const fallback = inboxTab(fallbackMachine);
    return {
      ...state,
      panes: [{ id: "primary", tabs: [fallback], activeTabId: fallback.id }],
      activePaneId: "primary",
    };
  }

  let nextActiveTabId = pane.activeTabId;
  if (pane.activeTabId === tabId) {
    const nextIdx = Math.min(idx, remaining.length - 1);
    nextActiveTabId = remaining[nextIdx].id;
  }

  return {
    ...state,
    panes: state.panes.map((p) =>
      p.id === paneId ? { ...p, tabs: remaining, activeTabId: nextActiveTabId } : p
    ),
  };
}

export function splitActivePaneTab(state: WorkbenchState, paneId: PaneId): WorkbenchState {
  const pane = getPane(state, paneId);
  if (!pane || !pane.activeTabId) return state;
  const activeTab = pane.tabs.find((t) => t.id === pane.activeTabId);
  if (!activeTab) return state;

  if (state.panes.length === 1) {
    return {
      ...state,
      panes: [
        pane,
        { id: "secondary", tabs: [activeTab], activeTabId: activeTab.id },
      ],
      activePaneId: "secondary",
    };
  }
  const otherId: PaneId = paneId === "primary" ? "secondary" : "primary";
  return {
    ...state,
    activePaneId: otherId,
    panes: state.panes.map((p) => (p.id === otherId ? upsertTabInPane(p, activeTab) : p)),
  };
}

export function moveTabToOtherPane(
  state: WorkbenchState,
  fromPaneId: PaneId,
  tabId: string
): WorkbenchState {
  const sourcePane = getPane(state, fromPaneId);
  if (!sourcePane) return state;
  const tab = sourcePane.tabs.find((t) => t.id === tabId);
  if (!tab) return state;

  if (state.panes.length === 1) {
    if (sourcePane.tabs.length <= 1) {
      return splitActivePaneTab(state, fromPaneId);
    }
    const afterClose = closeWorkbenchTab(state, fromPaneId, tabId);
    return openWorkbenchTab(afterClose, tab, "secondary");
  }

  const destId: PaneId = fromPaneId === "primary" ? "secondary" : "primary";
  const withAdded = openWorkbenchTab(state, tab, destId);
  // Only remove from source pane if source pane had more than 1 tab (otherwise closing would collapse split)
  const freshSource = getPane(withAdded, fromPaneId);
  if (freshSource && freshSource.tabs.length > 1) {
    return closeWorkbenchTab(withAdded, fromPaneId, tabId);
  }
  return withAdded;
}

export function reorderOrMoveWorkbenchTab(
  state: WorkbenchState,
  opts: {
    fromPaneId: PaneId;
    tabId: string;
    toPaneId: PaneId;
    toIndex?: number; // insertion index in destination pane (before removal if same pane)
  }
): WorkbenchState {
  const { fromPaneId, tabId, toPaneId } = opts;
  const sourcePane = getPane(state, fromPaneId);
  if (!sourcePane) return state;
  const fromIdx = sourcePane.tabs.findIndex((t) => t.id === tabId);
  if (fromIdx < 0) return state;
  const movedTab = sourcePane.tabs[fromIdx];

  // Case 1: Reorder within the same pane
  if (fromPaneId === toPaneId) {
    const rawTarget = opts.toIndex ?? sourcePane.tabs.length;
    const clampedTarget = Math.max(0, Math.min(sourcePane.tabs.length, rawTarget));
    const insertIdx = clampedTarget > fromIdx ? clampedTarget - 1 : clampedTarget;
    if (
      insertIdx === fromIdx &&
      sourcePane.activeTabId === movedTab.id &&
      state.activePaneId === fromPaneId
    ) {
      return state;
    }
    const nextTabs = [...sourcePane.tabs];
    nextTabs.splice(fromIdx, 1);
    nextTabs.splice(insertIdx, 0, movedTab);
    return {
      ...state,
      activePaneId: fromPaneId,
      panes: state.panes.map((p) =>
        p.id === fromPaneId ? { ...p, tabs: nextTabs, activeTabId: movedTab.id } : p
      ),
    };
  }

  // Case 2: Dragging a tab into a newly created secondary split pane (when only 1 pane exists)
  if (toPaneId === "secondary" && state.panes.length === 1) {
    if (sourcePane.tabs.length <= 1) {
      return state;
    }
    const remaining = sourcePane.tabs.filter((t) => t.id !== tabId);
    const nextPrimaryActive =
      sourcePane.activeTabId === tabId
        ? remaining[Math.min(fromIdx, remaining.length - 1)].id
        : sourcePane.activeTabId;
    return {
      ...state,
      panes: [
        { id: "primary", tabs: remaining, activeTabId: nextPrimaryActive },
        { id: "secondary", tabs: [movedTab], activeTabId: movedTab.id },
      ],
      activePaneId: "secondary",
    };
  }

  // Case 3: Move across two existing panes
  const destPane = getPane(state, toPaneId);
  if (!destPane) return state;

  const destExistingIdx = destPane.tabs.findIndex((t) => t.id === tabId);
  const rawTarget = opts.toIndex ?? destPane.tabs.length;
  const clampedTarget = Math.max(0, Math.min(destPane.tabs.length, rawTarget));
  const nextDestTabs = [...destPane.tabs];
  if (destExistingIdx >= 0) {
    nextDestTabs.splice(destExistingIdx, 1);
    const adjIdx = clampedTarget > destExistingIdx ? clampedTarget - 1 : clampedTarget;
    nextDestTabs.splice(adjIdx, 0, movedTab);
  } else {
    nextDestTabs.splice(clampedTarget, 0, movedTab);
  }

  const remainingSource = sourcePane.tabs.filter((t) => t.id !== tabId);
  // If source pane became empty, collapse back to a single primary pane holding the destination tabs
  if (remainingSource.length === 0) {
    return {
      ...state,
      panes: [{ id: "primary", tabs: nextDestTabs, activeTabId: movedTab.id }],
      activePaneId: "primary",
    };
  }

  const nextSourceActive =
    sourcePane.activeTabId === tabId
      ? remainingSource[Math.min(fromIdx, remainingSource.length - 1)].id
      : sourcePane.activeTabId;

  return {
    ...state,
    activePaneId: toPaneId,
    panes: state.panes.map((p) => {
      if (p.id === fromPaneId) {
        return { ...p, tabs: remainingSource, activeTabId: nextSourceActive };
      }
      if (p.id === toPaneId) {
        return { ...p, tabs: nextDestTabs, activeTabId: movedTab.id };
      }
      return p;
    }),
  };
}

export function getActiveTab(state: WorkbenchState): WorkbenchTab | null {
  const pane = getPane(state, state.activePaneId) ?? state.panes[0];
  if (!pane || !pane.activeTabId) return null;
  return pane.tabs.find((t) => t.id === pane.activeTabId) ?? null;
}

export function rebindWorkbenchSessionTab(
  state: WorkbenchState,
  oldKey: string,
  nextSummary: SessionSummary
): WorkbenchState {
  const nextTab = sessionTabFromSummary(nextSummary);
  let changed = false;
  const panes = state.panes.map((pane) => {
    let paneChanged = false;
    let nextActiveTabId = pane.activeTabId;
    const tabs = pane.tabs.map((tab) => {
      if (
        tab.kind === "session" &&
        `${tab.machineId}:${tab.agentType}:${tab.sessionId}` === oldKey
      ) {
        paneChanged = true;
        if (pane.activeTabId === tab.id) {
          nextActiveTabId = nextTab.id;
        }
        return nextTab;
      }
      return tab;
    });
    if (!paneChanged) return pane;
    changed = true;
    return { ...pane, tabs, activeTabId: nextActiveTabId };
  });
  return changed ? { ...state, panes } : state;
}

export function renameWorkbenchSessionTab(
  state: WorkbenchState,
  sessionKey: string,
  nextTitle: string
): WorkbenchState {
  if (!nextTitle) return state;
  let changed = false;
  const panes = state.panes.map((pane) => {
    let paneChanged = false;
    const tabs = pane.tabs.map((tab) => {
      if (
        tab.kind === "session" &&
        `${tab.machineId}:${tab.agentType}:${tab.sessionId}` === sessionKey &&
        tab.title !== nextTitle
      ) {
        paneChanged = true;
        return { ...tab, title: nextTitle };
      }
      return tab;
    });
    if (!paneChanged) return pane;
    changed = true;
    return { ...pane, tabs };
  });
  return changed ? { ...state, panes } : state;
}

/**
 * Closes all machine-scoped tabs (`inbox`, `tasks`, `coworkers`, `session`, `project`,
 * `file`, `diff`) belonging to machines in `removedMachineIds` so revoked/removed
 * machines never retain kept-alive views or DOM state. Re-scans `next.panes` dynamically
 * so split-pane collapse/promotion (`secondary` -> `primary`) can never orphan remaining tabs.
 */
export function closeWorkbenchTabsForRemovedMachines(
  state: WorkbenchState,
  removedMachineIds: ReadonlySet<string>,
  fallbackMachine?: SectionTabMachineOptions
): WorkbenchState {
  if (removedMachineIds.size === 0) return state;
  const safeFallback =
    fallbackMachine?.machineId && !removedMachineIds.has(fallbackMachine.machineId)
      ? fallbackMachine
      : undefined;
  let next = state;
  while (true) {
    let target: { paneId: PaneId; tabId: string } | null = null;
    for (const pane of next.panes) {
      const match = pane.tabs.find(
        (tab) => "machineId" in tab && Boolean(tab.machineId) && removedMachineIds.has(tab.machineId!)
      );
      if (match) {
        target = { paneId: pane.id, tabId: match.id };
        break;
      }
    }
    if (!target) break;
    const closed = closeWorkbenchTab(next, target.paneId, target.tabId, safeFallback);
    if (closed === next) break;
    next = closed;
  }
  return next;
}

export function isExternalFileTab(tab: WorkbenchTab | null | undefined): boolean {
  if (!tab || tab.kind !== "file") return false;
  return (
    tab.projectName === EXTERNAL_FILE_PROJECT_MARKER ||
    isExternalFilePath(tab.filePath) ||
    isHomeRelativeFilePath(tab.projectPath) ||
    tab.projectPath.trim() === "~"
  );
}

/**
 * Resolves a clicked file link inside a session or file tab into the target project
 * context and relative file path, splitting external absolute or `~/...` paths into
 * their true parent directory with `EXTERNAL_FILE_PROJECT_MARKER`.
 */
export function resolveWorkbenchFileLinkTarget(
  baseProj: ActiveProjectContext,
  link: ParsedFileLink
): { proj: ActiveProjectContext; relPath: string } {
  if (isExternalFilePath(link.path) || link.isExternal) {
    const split = splitExternalFileTarget(link.path);
    if (split) {
      return {
        proj: {
          machineId: baseProj.machineId,
          projectName: EXTERNAL_FILE_PROJECT_MARKER,
          projectPath: split.projectPath,
        },
        relPath: split.filePath,
      };
    }
    return {
      proj: {
        machineId: baseProj.machineId,
        projectName: EXTERNAL_FILE_PROJECT_MARKER,
        projectPath: baseProj.projectPath,
      },
      relPath: link.path,
    };
  }
  return { proj: baseProj, relPath: link.path };
}

function isNonProjectContextTab(tab: WorkbenchTab | null | undefined): boolean {
  return Boolean(
    tab &&
      (tab.kind === "inbox" || tab.kind === "tasks" || isExternalFileTab(tab))
  );
}

/**
 * Resolves the active `CoworkersContextSnapshot` for the currently focused workbench tab
 * (or sibling split pane's `coworkers` tab when an `inbox`/`tasks`/external-file tab is focused),
 * isolating multiple mounted per-machine `CoworkersView` tabs cleanly.
 */
export function resolveCoworkersContextForWorkbench(
  state: WorkbenchState,
  coworkersCtxByTabId: Readonly<Record<string, CoworkersContextSnapshot>>
): CoworkersContextSnapshot | null {
  const focusedTab = getActiveTab(state);
  const lookup = (tab: WorkbenchTab | null | undefined): CoworkersContextSnapshot | null => {
    if (!tab || tab.kind !== "coworkers") return null;
    const direct = coworkersCtxByTabId[tab.id];
    if (direct && (!tab.machineId || direct.machineId === tab.machineId)) {
      return direct;
    }
    if (tab.machineId) {
      for (const snap of Object.values(coworkersCtxByTabId)) {
        if (snap.machineId === tab.machineId) return snap;
      }
    }
    return null;
  };

  if (focusedTab?.kind === "coworkers") {
    return lookup(focusedTab);
  }
  if (isNonProjectContextTab(focusedTab) && state.panes.length > 1) {
    for (const pane of state.panes) {
      if (pane.id === state.activePaneId) continue;
      const siblingTab = pane.tabs.find((t) => t.id === pane.activeTabId);
      const ctx = lookup(siblingTab);
      if (ctx) return ctx;
    }
  }
  return null;
}

function projectContextFromTab(
  tab: WorkbenchTab | null | undefined
): ActiveProjectContext | null {
  if (
    !tab ||
    tab.kind === "inbox" ||
    tab.kind === "tasks" ||
    tab.kind === "coworkers" ||
    isExternalFileTab(tab)
  ) {
    return null;
  }
  if (!tab.projectPath) return null;
  return {
    machineId: tab.machineId,
    projectPath: tab.projectPath,
    projectName: tab.projectName,
    projectId: "projectId" in tab ? tab.projectId : undefined,
  };
}

export function resolveFocusedTabProjectContext(
  state: WorkbenchState
): ActiveProjectContext | null {
  return projectContextFromTab(getActiveTab(state));
}

export function resolveActiveProjectContext(
  state: WorkbenchState
): ActiveProjectContext | null {
  // 1. Check active tab in focused pane
  const active = projectContextFromTab(getActiveTab(state));
  if (active) return active;

  // 2. Check active tab in the other pane (if split)
  for (const pane of state.panes) {
    if (pane.id === state.activePaneId) continue;
    const t = pane.tabs.find((x) => x.id === pane.activeTabId);
    const ctx = projectContextFromTab(t);
    if (ctx) return ctx;
  }

  // 3. Fallback to any open project-scoped tab
  for (const pane of state.panes) {
    for (const t of pane.tabs) {
      const ctx = projectContextFromTab(t);
      if (ctx) return ctx;
    }
  }
  return null;
}

export function projectContextFromWorkroomMount(
  machineId: string,
  roomId: string,
  roomTitle: string,
  mount: WorkroomWorkspaceMount
): ActiveProjectContext | null {
  const worktreeEnabled = Boolean(mount.git_worktree?.enabled);
  const worktreePath = mount.git_worktree?.worktree_path?.trim() ?? "";
  const sourcePath = mount.path.trim();
  const effectivePath = worktreeEnabled && worktreePath ? worktreePath : sourcePath;
  if (!machineId || !effectivePath) {
    return null;
  }
  const isIsolatedWorktree = Boolean(
    worktreeEnabled && worktreePath && worktreePath !== sourcePath
  );
  const projectName =
    mount.label?.trim() || pathBaseName(effectivePath, "Workspace") || "Workspace";
  return {
    machineId,
    projectPath: effectivePath,
    projectName,
    roomId,
    roomTitle,
    mountId: mount.id,
    mountAccess: mount.access,
    isPrimaryMount: mount.is_primary,
    isIsolatedWorktree,
    branch: worktreeEnabled
      ? mount.git_worktree?.branch?.trim() || "worktree"
      : undefined,
    sourcePath: isIsolatedWorktree ? sourcePath : undefined,
  };
}

interface TabAutoResolution {
  project: ActiveProjectContext | null;
  source: Exclude<RightFileTreeContextSource, "manual"> | null;
  activeWorkroom: ResolvedRightFileTreeContext["activeWorkroom"];
  emptyReason: RightFileTreeEmptyReason | null;
}

function resolveCoworkersTabAutoContext(
  coworkersCtx: CoworkersContextSnapshot | null,
  selectedMountByRoomId: Record<string, string>
): TabAutoResolution {
  if (!coworkersCtx) {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
  }
  if (coworkersCtx.subView === "roster") {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "roster_view",
    };
  }
  if (!coworkersCtx.roomId) {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
  }
  if (coworkersCtx.mounts.length === 0) {
    return {
      project: null,
      source: null,
      activeWorkroom: {
        machineId: coworkersCtx.machineId,
        roomId: coworkersCtx.roomId,
        roomTitle: coworkersCtx.roomTitle,
        mounts: [],
        selectedMountId: null,
      },
      emptyReason: "workroom_no_workspace",
    };
  }

  const rememberedMountId = selectedMountByRoomId[coworkersCtx.roomId];
  const chosenMount =
    (rememberedMountId
      ? coworkersCtx.mounts.find((m) => m.id === rememberedMountId)
      : undefined) ??
    (coworkersCtx.primaryMountId
      ? coworkersCtx.mounts.find((m) => m.id === coworkersCtx.primaryMountId)
      : undefined) ??
    coworkersCtx.mounts.find((m) => m.is_primary) ??
    coworkersCtx.mounts[0]!;

  const project = projectContextFromWorkroomMount(
    coworkersCtx.machineId,
    coworkersCtx.roomId,
    coworkersCtx.roomTitle,
    chosenMount
  );
  if (!project) {
    return {
      project: null,
      source: null,
      activeWorkroom: {
        machineId: coworkersCtx.machineId,
        roomId: coworkersCtx.roomId,
        roomTitle: coworkersCtx.roomTitle,
        mounts: coworkersCtx.mounts,
        selectedMountId: null,
      },
      emptyReason: "workroom_no_workspace",
    };
  }
  return {
    project,
    source: "workroom",
    activeWorkroom: {
      machineId: coworkersCtx.machineId,
      roomId: coworkersCtx.roomId,
      roomTitle: coworkersCtx.roomTitle,
      mounts: coworkersCtx.mounts,
      selectedMountId: chosenMount.id,
    },
    emptyReason: null,
  };
}

function resolveTabAutoContext(
  tab: WorkbenchTab | null | undefined,
  coworkersCtx: CoworkersContextSnapshot | null,
  selectedMountByRoomId: Record<string, string>
): TabAutoResolution {
  if (!tab) {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
  }
  if (tab.kind === "coworkers") {
    return resolveCoworkersTabAutoContext(coworkersCtx, selectedMountByRoomId);
  }
  if (tab.kind === "inbox" || tab.kind === "tasks") {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
  }
  const ctx = projectContextFromTab(tab);
  if (!ctx) {
    return {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
  }
  return {
    project: ctx,
    source: tab.kind === "session" ? "session" : "tab",
    activeWorkroom: null,
    emptyReason: null,
  };
}

export function computeWorkbenchFocusContextKey(
  state: WorkbenchState,
  activeMachineId: string | null,
  coworkersCtx: CoworkersContextSnapshot | null
): string {
  const focusedTab = getActiveTab(state);
  const machinePart = activeMachineId ?? "";
  const panePart = state.activePaneId;
  const tabPart = focusedTab ? `${focusedTab.kind}:${focusedTab.id}` : "none";
  let coworkersPart = "";
  if (focusedTab?.kind === "coworkers") {
    coworkersPart = coworkersCtx
      ? `${coworkersCtx.subView}:${coworkersCtx.roomId ?? ""}`
      : "none";
  } else if (isNonProjectContextTab(focusedTab) && state.panes.length > 1) {
    const siblingPane = state.panes.find((p) => p.id !== state.activePaneId);
    const siblingTab = siblingPane?.tabs.find((t) => t.id === siblingPane.activeTabId);
    if (siblingTab?.kind === "coworkers") {
      coworkersPart = `sibling:${coworkersCtx?.subView ?? ""}:${coworkersCtx?.roomId ?? ""}`;
    } else if (siblingTab) {
      coworkersPart = `sibling:${siblingTab.kind}:${siblingTab.id}`;
    }
  }
  return `${machinePart}|${panePart}|${tabPart}|${coworkersPart}`;
}

export function resolveRightFileTreeState(opts: {
  state: WorkbenchState;
  coworkersCtx: CoworkersContextSnapshot | null;
  selectedMountByRoomId: Record<string, string>;
  manualProjectCtx: ActiveProjectContext | null;
}): ResolvedRightFileTreeContext {
  const { state, coworkersCtx, selectedMountByRoomId, manualProjectCtx } = opts;
  const focusedTab = getActiveTab(state);

  let auto: TabAutoResolution;
  if (isNonProjectContextTab(focusedTab)) {
    auto = {
      project: null,
      source: null,
      activeWorkroom: null,
      emptyReason: "no_focused_project",
    };
    if (state.panes.length > 1) {
      for (const pane of state.panes) {
        if (pane.id === state.activePaneId) continue;
        const siblingTab = pane.tabs.find((t) => t.id === pane.activeTabId);
        const siblingAuto = resolveTabAutoContext(
          siblingTab,
          coworkersCtx,
          selectedMountByRoomId
        );
        if (siblingAuto.project) {
          auto = siblingAuto;
          break;
        }
      }
    }
  } else {
    auto = resolveTabAutoContext(focusedTab, coworkersCtx, selectedMountByRoomId);
  }

  if (manualProjectCtx) {
    return {
      project: manualProjectCtx,
      source: "manual",
      autoProject: auto.project,
      autoSource: auto.source,
      activeWorkroom: auto.activeWorkroom,
      emptyReason: null,
    };
  }

  return {
    project: auto.project,
    source: auto.source,
    autoProject: auto.project,
    autoSource: auto.source,
    activeWorkroom: auto.activeWorkroom,
    emptyReason: auto.project ? null : auto.emptyReason,
  };
}

function remapPathPrefix(filePath: string, fromPath: string, toPath: string): string | null {
  if (filePath === fromPath) return toPath;
  const prefix = fromPath.endsWith("/") ? fromPath : `${fromPath}/`;
  if (filePath.startsWith(prefix)) {
    return `${toPath}/${filePath.slice(prefix.length)}`;
  }
  return null;
}

export function renameWorkbenchFileTabs(
  state: WorkbenchState,
  machineId: string,
  projectPath: string,
  fromPath: string,
  toPath: string
): WorkbenchState {
  let changed = false;
  const nextPanes = state.panes.map((pane) => {
    let nextActiveId = pane.activeTabId;
    const nextTabs = pane.tabs.map((tab) => {
      if (
        tab.kind !== "file" ||
        tab.machineId !== machineId ||
        tab.projectPath !== projectPath
      ) {
        return tab;
      }
      const nextFilePath = remapPathPrefix(tab.filePath, fromPath, toPath);
      if (!nextFilePath) return tab;
      changed = true;
      const nextTab = fileTab({
        machineId: tab.machineId,
        projectPath: tab.projectPath,
        projectName: tab.projectName,
        filePath: nextFilePath,
        highlightStart: tab.highlightStart,
        highlightEnd: tab.highlightEnd,
        workroomId: tab.workroomId,
        mountAccess: tab.mountAccess,
      });
      if (nextActiveId === tab.id) {
        nextActiveId = nextTab.id;
      }
      return nextTab;
    });
    return { ...pane, tabs: nextTabs, activeTabId: nextActiveId };
  });
  return changed ? { ...state, panes: nextPanes } : state;
}

export function closeWorkbenchFileTabsForPath(
  state: WorkbenchState,
  machineId: string,
  projectPath: string,
  deletedPath: string
): WorkbenchState {
  const prefix = deletedPath.endsWith("/") ? deletedPath : `${deletedPath}/`;
  let next = state;
  const toClose: Array<{ paneId: PaneId; tabId: string }> = [];
  for (const pane of state.panes) {
    for (const tab of pane.tabs) {
      if (
        tab.kind === "file" &&
        tab.machineId === machineId &&
        tab.projectPath === projectPath &&
        (tab.filePath === deletedPath || tab.filePath.startsWith(prefix))
      ) {
        toClose.push({ paneId: pane.id, tabId: tab.id });
      }
    }
  }
  for (const item of toClose) {
    next = closeWorkbenchTab(next, item.paneId, item.tabId);
  }
  return next;
}
