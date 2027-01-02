import { useCallback, useEffect, useRef, useState } from "react";
import type { MachineInfo, SessionSummary, WorkroomSummary } from "@hydra/protocol";
import type { ExternalFileAttachmentRequest } from "../views/SessionChatView.js";
import { sessionCompositeKey } from "../views/sorting.js";
import type {
  ActiveProjectContext,
  PaneId,
  ResolvedRightFileTreeContext,
  WorkbenchState,
} from "./types.js";
import {
  bindUnscopedSectionTabsToMachine,
  closeWorkbenchFileTabsForPath,
  closeWorkbenchTab,
  closeWorkbenchTabsForRemovedMachines,
  coworkersTab,
  createInitialWorkbenchState,
  diffTab,
  fileTab,
  inboxTab,
  MAX_KEEP_ALIVE_TABS_PER_PANE,
  moveTabToOtherPane,
  openWorkbenchTab,
  projectTab,
  rebindWorkbenchSessionTab,
  reconcileKeepAliveTabIds,
  renameWorkbenchFileTabs,
  renameWorkbenchSessionTab,
  reorderOrMoveWorkbenchTab,
  selectWorkbenchTab,
  sessionTabFromSummary,
  splitActivePaneTab,
  tasksTab,
  type SectionTabMachineOptions,
} from "./workbenchState.js";

export interface UseDesktopWorkbenchTabsOptions {
  machines: MachineInfo[];
  activeMachine: MachineInfo | null;
  sessions: SessionSummary[];
  reboundEvent: { oldKey: string; next: SessionSummary; seq: number } | null;
  externalOpenSession: SessionSummary | null | undefined;
  onConsumeExternalOpenSession?: () => void;
  externalOpenTasksSeq: number;
  externalOpenTasksMachineId?: string | null;
  externalOpenCoworkersSeq: number;
  externalOpenCoworkersMachineId?: string | null;
  workroomsByMachine?: Record<string, WorkroomSummary[]>;
  rightFileTreeResolvedRef: React.MutableRefObject<ResolvedRightFileTreeContext>;
}

function scopeFromMachine(machine: MachineInfo | null | undefined): SectionTabMachineOptions | undefined {
  if (!machine) return undefined;
  return { machineId: machine.machine_id, machineName: machine.name };
}

export function useDesktopWorkbenchTabs({
  machines,
  activeMachine,
  sessions,
  reboundEvent,
  externalOpenSession,
  onConsumeExternalOpenSession,
  externalOpenTasksSeq,
  externalOpenTasksMachineId,
  externalOpenCoworkersSeq,
  externalOpenCoworkersMachineId,
  workroomsByMachine,
  rightFileTreeResolvedRef,
}: UseDesktopWorkbenchTabsOptions) {
  const [wb, setWb] = useState<WorkbenchState>(() => {
    const initialScope = scopeFromMachine(activeMachine);
    const base = createInitialWorkbenchState(initialScope);
    if (typeof window !== "undefined") {
      if (window.location.hash === "#tasks" || window.location.hash.includes("s=tasks")) {
        return openWorkbenchTab(base, tasksTab(initialScope), "active");
      }
      if (
        window.location.hash === "#coworkers" ||
        window.location.hash.includes("s=coworkers")
      ) {
        return openWorkbenchTab(base, coworkersTab(initialScope), "active");
      }
    }
    return base;
  });

  const [fallbackSessions, setFallbackSessions] = useState<Record<string, SessionSummary>>({});
  const [pendingChatFile, setPendingChatFile] = useState<
    (ExternalFileAttachmentRequest & { sessionKey: string }) | null
  >(null);
  const [dirtyTabIds, setDirtyTabIds] = useState<Set<string>>(() => new Set());
  const [pendingCloseDirtyTab, setPendingCloseDirtyTab] = useState<{
    paneId: PaneId;
    tabId: string;
    filePath: string;
  } | null>(null);

  const wbRef = useRef(wb);
  wbRef.current = wb;
  const machinesRef = useRef(machines);
  machinesRef.current = machines;
  const activeMachineRef = useRef(activeMachine);
  activeMachineRef.current = activeMachine;
  const dirtyTabIdsRef = useRef(dirtyTabIds);
  dirtyTabIdsRef.current = dirtyTabIds;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const fallbackSessionsRef = useRef(fallbackSessions);
  fallbackSessionsRef.current = fallbackSessions;
  const workroomsByMachineRef = useRef(workroomsByMachine);
  workroomsByMachineRef.current = workroomsByMachine;
  const extFileSeqRef = useRef(0);
  const prevExternalOpenTasksSeqRef = useRef(externalOpenTasksSeq);
  const prevExternalOpenCoworkersSeqRef = useRef(externalOpenCoworkersSeq);

  // Smoothly bind any cold-start/legacy unscoped section tabs once an active machine resolves.
  const activeMachineId = activeMachine?.machine_id ?? null;
  const activeMachineName = activeMachine?.name ?? null;
  useEffect(() => {
    if (!activeMachineId) return;
    setWb((prev) => bindUnscopedSectionTabsToMachine(prev, activeMachineId, activeMachineName));
  }, [activeMachineId, activeMachineName]);

  const keepAliveByPaneRef = useRef<Record<PaneId, string[]>>({
    primary: [],
    secondary: [],
  });
  for (const pane of wb.panes) {
    keepAliveByPaneRef.current[pane.id] = reconcileKeepAliveTabIds(
      keepAliveByPaneRef.current[pane.id] ?? [],
      pane.tabs,
      pane.activeTabId,
      MAX_KEEP_ALIVE_TABS_PER_PANE
    );
  }
  if (wb.panes.length < 2 && keepAliveByPaneRef.current.secondary.length > 0) {
    keepAliveByPaneRef.current.secondary = [];
  }

  // Close & unmount all machine-scoped keep-alive tabs when a machine is revoked/removed.
  const seenMachineIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentIds = new Set(machines.map((m) => m.machine_id));
    const removed = new Set<string>();
    for (const prevId of seenMachineIdsRef.current) {
      if (!currentIds.has(prevId)) removed.add(prevId);
    }
    seenMachineIdsRef.current = currentIds;
    if (removed.size > 0) {
      const surviving = machines.find((m) => m.online) ?? machines[0] ?? null;
      setWb((prev) =>
        closeWorkbenchTabsForRemovedMachines(prev, removed, scopeFromMachine(surviving))
      );
      setFallbackSessions((prev) => {
        let changed = false;
        const next: Record<string, SessionSummary> = {};
        for (const [k, s] of Object.entries(prev)) {
          if (removed.has(s.machine_id)) changed = true;
          else next[k] = s;
        }
        return changed ? next : prev;
      });
    }
  }, [machines]);

  useEffect(() => {
    if (!externalOpenSession) return;
    const key = sessionCompositeKey(externalOpenSession);
    setFallbackSessions((prev) => ({ ...prev, [key]: externalOpenSession }));
    setWb((prev) => openWorkbenchTab(prev, sessionTabFromSummary(externalOpenSession), "active"));
    onConsumeExternalOpenSession?.();
  }, [externalOpenSession, onConsumeExternalOpenSession]);

  const resolveScopeForMachineId = useCallback(
    (machineId?: string | null): SectionTabMachineOptions | undefined => {
      const trimmed = machineId?.trim();
      if (trimmed) {
        const matched = machinesRef.current.find((m) => m.machine_id === trimmed);
        return { machineId: trimmed, machineName: matched?.name };
      }
      return scopeFromMachine(activeMachineRef.current);
    },
    []
  );

  useEffect(() => {
    if (externalOpenTasksSeq > 0 && externalOpenTasksSeq !== prevExternalOpenTasksSeqRef.current) {
      prevExternalOpenTasksSeqRef.current = externalOpenTasksSeq;
      const scope = resolveScopeForMachineId(externalOpenTasksMachineId);
      setWb((prev) => openWorkbenchTab(prev, tasksTab(scope), "active"));
    }
  }, [externalOpenTasksSeq, externalOpenTasksMachineId, resolveScopeForMachineId]);

  useEffect(() => {
    if (
      externalOpenCoworkersSeq > 0 &&
      externalOpenCoworkersSeq !== prevExternalOpenCoworkersSeqRef.current
    ) {
      prevExternalOpenCoworkersSeqRef.current = externalOpenCoworkersSeq;
      const scope = resolveScopeForMachineId(externalOpenCoworkersMachineId);
      setWb((prev) => openWorkbenchTab(prev, coworkersTab(scope), "active"));
    }
  }, [externalOpenCoworkersSeq, externalOpenCoworkersMachineId, resolveScopeForMachineId]);

  useEffect(() => {
    if (!reboundEvent) return;
    const { oldKey, next } = reboundEvent;
    const newKey = sessionCompositeKey(next);
    setFallbackSessions((prev) => {
      const updated = { ...prev, [newKey]: next };
      delete updated[oldKey];
      return updated;
    });
    setWb((prev) => rebindWorkbenchSessionTab(prev, oldKey, next));
  }, [reboundEvent]);

  const isWorkroomArchived = useCallback((machineId: string, roomId?: string): boolean => {
    if (!roomId) return false;
    const list = workroomsByMachineRef.current?.[machineId];
    return Boolean(list?.some((r) => r.id === roomId && r.status === "archived"));
  }, []);

  const findVisibleNativeSessionKey = useCallback(
    (machineId: string, projectPath: string): string | null => {
      const currWb = wbRef.current;
      const currSessions = sessionsRef.current;
      const currFallback = fallbackSessionsRef.current;
      const orderedPanes = [
        ...currWb.panes.filter((p) => p.id === currWb.activePaneId),
        ...currWb.panes.filter((p) => p.id !== currWb.activePaneId),
      ];
      for (const pane of orderedPanes) {
        const active =
          pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0] ?? null;
        if (!active || active.kind !== "session") continue;
        const sKey = `${active.machineId}:${active.agentType}:${active.sessionId}`;
        const live =
          currSessions.find((s) => sessionCompositeKey(s) === sKey) ?? currFallback[sKey];
        if (
          live &&
          live.machine_id === machineId &&
          live.project_path === projectPath &&
          live.control_mode === "native"
        ) {
          return sKey;
        }
      }
      return null;
    },
    []
  );

  const attachFileToVisibleSession = useCallback(
    (
      machineId: string,
      projectPath: string,
      filePath: string,
      startLine?: number,
      endLine?: number
    ) => {
      const targetKey = findVisibleNativeSessionKey(machineId, projectPath);
      if (!targetKey) return;
      setPendingChatFile({
        id: ++extFileSeqRef.current,
        sessionKey: targetKey,
        path: filePath,
        startLine,
        endLine,
      });
    },
    [findVisibleNativeSessionKey]
  );

  const openSession = useCallback(
    (s: SessionSummary, target: "active" | "side" | PaneId = "active") => {
      const key = sessionCompositeKey(s);
      setFallbackSessions((prev) => ({ ...prev, [key]: s }));
      setWb((prev) => openWorkbenchTab(prev, sessionTabFromSummary(s), target));
    },
    []
  );

  const openProject = useCallback(
    (machineId: string, projectId: string) => {
      const sample =
        sessions.find(
          (s) => s.machine_id === machineId && s.project_id === projectId && !s.is_bot
        ) ??
        sessions.find((s) => s.machine_id === machineId && s.project_id === projectId);
      const tab = projectTab({
        machineId,
        projectId,
        projectName: sample?.project_name || projectId,
        projectPath: sample?.project_path || "",
      });
      setWb((prev) => openWorkbenchTab(prev, tab, "active"));
    },
    [sessions]
  );

  const openFileInWorkbench = useCallback(
    (
      proj: ActiveProjectContext,
      relPath: string,
      target: "active" | "side" | PaneId = "active",
      range?: { start?: number; end?: number },
      opts?: { initialEditMode?: boolean }
    ) => {
      let roomId = proj.roomId;
      let mountAccess = proj.mountAccess;
      if (!roomId && rightFileTreeResolvedRef.current.activeWorkroom) {
        const aw = rightFileTreeResolvedRef.current.activeWorkroom;
        const matchedMount = aw.mounts.find(
          (m) =>
            m.path === proj.projectPath ||
            m.git_worktree?.worktree_path === proj.projectPath
        );
        if (matchedMount) {
          roomId = aw.roomId;
          mountAccess = matchedMount.access === "ro" ? "ro" : "rw";
        }
      }
      if (roomId && isWorkroomArchived(proj.machineId, roomId)) {
        mountAccess = "ro";
      }
      const tab = fileTab({
        machineId: proj.machineId,
        projectPath: proj.projectPath,
        projectName: proj.projectName,
        filePath: relPath,
        highlightStart: range?.start,
        highlightEnd: range?.end,
        initialEditMode: opts?.initialEditMode,
        workroomId: roomId,
        mountAccess,
      });
      setWb((prev) => openWorkbenchTab(prev, tab, target));
    },
    [isWorkroomArchived, rightFileTreeResolvedRef]
  );

  const openDiffInWorkbench = useCallback(
    (proj: ActiveProjectContext, target: "active" | "side" | PaneId = "side") => {
      const tab = diffTab({
        machineId: proj.machineId,
        projectPath: proj.projectPath,
        projectName: proj.projectName,
      });
      setWb((prev) => openWorkbenchTab(prev, tab, target));
    },
    []
  );

  const handleFileTabDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    setDirtyTabIds((prev) => {
      const has = prev.has(tabId);
      if (dirty === has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
  }, []);

  const handleCloseTab = useCallback((paneId: PaneId, tabId: string) => {
    if (dirtyTabIdsRef.current.has(tabId)) {
      const pane = wbRef.current.panes.find((p) => p.id === paneId);
      const tab = pane?.tabs.find((t) => t.id === tabId);
      setPendingCloseDirtyTab({
        paneId,
        tabId,
        filePath: tab?.kind === "file" ? tab.filePath : (tab?.title ?? tabId),
      });
      return;
    }
    setWb((prev) =>
      closeWorkbenchTab(prev, paneId, tabId, scopeFromMachine(activeMachineRef.current))
    );
  }, []);

  const confirmDiscardDirtyTab = useCallback(() => {
    const target = pendingCloseDirtyTab;
    setPendingCloseDirtyTab(null);
    if (!target) return;
    setDirtyTabIds((prev) => {
      if (!prev.has(target.tabId)) return prev;
      const next = new Set(prev);
      next.delete(target.tabId);
      return next;
    });
    setWb((prev) =>
      closeWorkbenchTab(
        prev,
        target.paneId,
        target.tabId,
        scopeFromMachine(activeMachineRef.current)
      )
    );
  }, [pendingCloseDirtyTab]);

  const handleSessionRenamed = useCallback(
    (renamedKey: string, nextTitle: string, summary?: SessionSummary) => {
      setFallbackSessions((prev) => {
        const existing = prev[renamedKey];
        if (summary) return { ...prev, [renamedKey]: summary };
        if (!existing) return prev;
        return { ...prev, [renamedKey]: { ...existing, title: nextTitle } };
      });
      setWb((prev) => renameWorkbenchSessionTab(prev, renamedKey, nextTitle));
    },
    []
  );

  const handleConsumeExternalFile = useCallback((consumedId?: number) => {
    setPendingChatFile((prev) => {
      if (!prev) return null;
      if (consumedId !== undefined && prev.id !== consumedId) return prev;
      return null;
    });
  }, []);

  const handleToggleLeftSidebar = useCallback(() => {
    setWb((prev) => ({ ...prev, leftSidebarOpen: !prev.leftSidebarOpen }));
  }, []);

  const handleOpenInbox = useCallback(() => {
    setWb((prev) =>
      openWorkbenchTab(prev, inboxTab(scopeFromMachine(activeMachineRef.current)), "active")
    );
  }, []);

  const handleOpenTasks = useCallback(() => {
    setWb((prev) =>
      openWorkbenchTab(prev, tasksTab(scopeFromMachine(activeMachineRef.current)), "active")
    );
  }, []);

  const handleOpenCoworkers = useCallback(() => {
    setWb((prev) =>
      openWorkbenchTab(prev, coworkersTab(scopeFromMachine(activeMachineRef.current)), "active")
    );
  }, []);

  const handleDropTab = useCallback(
    (params: { fromPaneId: PaneId; tabId: string; toPaneId: PaneId; toIndex?: number }) => {
      setWb((prev) => reorderOrMoveWorkbenchTab(prev, params));
    },
    []
  );

  const handleSelectTab = useCallback((paneId: PaneId, tabId: string) => {
    setWb((prev) => selectWorkbenchTab(prev, paneId, tabId));
  }, []);

  const handleSplitRight = useCallback((paneId: PaneId) => {
    setWb((prev) => splitActivePaneTab(prev, paneId));
  }, []);

  const handleMoveTabToOtherPane = useCallback((paneId: PaneId, tabId: string) => {
    setWb((prev) => moveTabToOtherPane(prev, paneId, tabId));
  }, []);

  const handleToggleRightSidebar = useCallback(() => {
    setWb((prev) => ({ ...prev, rightSidebarOpen: !prev.rightSidebarOpen }));
  }, []);

  const handleCloseRightSidebar = useCallback(() => {
    setWb((prev) => ({ ...prev, rightSidebarOpen: false }));
  }, []);

  const handleRightTreePathRenamed = useCallback(
    (machineId: string, projectPath: string, fromPath: string, toPath: string) => {
      setWb((prev) => renameWorkbenchFileTabs(prev, machineId, projectPath, fromPath, toPath));
    },
    []
  );

  const handleRightTreePathDeleted = useCallback(
    (machineId: string, projectPath: string, deletedPath: string) => {
      setWb((prev) => closeWorkbenchFileTabsForPath(prev, machineId, projectPath, deletedPath));
    },
    []
  );

  return {
    wb,
    setWb,
    wbRef,
    keepAliveByPaneRef,
    fallbackSessions,
    pendingChatFile,
    dirtyTabIds,
    pendingCloseDirtyTab,
    setPendingCloseDirtyTab,
    confirmDiscardDirtyTab,
    findVisibleNativeSessionKey,
    attachFileToVisibleSession,
    openSession,
    openProject,
    openFileInWorkbench,
    openDiffInWorkbench,
    handleFileTabDirtyChange,
    handleCloseTab,
    handleSessionRenamed,
    handleConsumeExternalFile,
    handleToggleLeftSidebar,
    handleOpenInbox,
    handleOpenTasks,
    handleOpenCoworkers,
    handleDropTab,
    handleSelectTab,
    handleSplitRight,
    handleMoveTabToOtherPane,
    handleToggleRightSidebar,
    handleCloseRightSidebar,
    handleRightTreePathRenamed,
    handleRightTreePathDeleted,
  };
}

export type DesktopWorkbenchTabsResult = ReturnType<typeof useDesktopWorkbenchTabs>;
