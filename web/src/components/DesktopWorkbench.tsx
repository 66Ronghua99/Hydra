import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  VaultKeyManager,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { DesktopSidebar } from "./DesktopSidebar.js";
import { DesktopWorkbenchHeader } from "./DesktopWorkbenchHeader.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { WorkbenchTabContent, renderWorkbenchTabIcon } from "./WorkbenchTabContent.js";
import type { SettingsSection } from "./SettingsModal.js";
import { useTranslation } from "../i18n/index.js";
import { pathBaseName } from "../utils/pathUtils.js";
import type { ExternalFileAttachmentRequest } from "../views/SessionChatView.js";
import {
  countUnreadByMachine,
  filterPinnedSessions,
  groupProjectsForMachine,
  sessionCompositeKey,
  splitProjectsByActivity,
} from "../views/sorting.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  WorkbenchState,
  WorkbenchTab,
} from "../workbench/types.js";
import { useDesktopWorkbenchInteractions } from "../workbench/useDesktopWorkbenchInteractions.js";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import {
  closeWorkbenchFileTabsForPath,
  closeWorkbenchTab,
  closeWorkbenchTabsForRemovedMachines,
  computeWorkbenchFocusContextKey,
  coworkersTab,
  createInitialWorkbenchState,
  diffTab,
  fileTab,
  focusWorkbenchPane,
  getActiveTab,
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
  resolveRightFileTreeState,
  selectWorkbenchTab,
  sessionTabFromSummary,
  splitActivePaneTab,
  tasksTab,
} from "../workbench/workbenchState.js";

export interface DesktopWorkbenchTourHandle {
  beginTour: () => void;
  ensureSidebarExpanded: () => void;
  showTab: (kind: "inbox" | "coworkers" | "tasks") => void;
  restoreAfterTour: (opts?: { keepCurrentTab?: boolean; keepSnapshot?: boolean }) => void;
}

interface DesktopWorkbenchTourSnapshot {
  leftSidebarOpen: boolean;
  activePaneId: PaneId;
  activeTabId: string | null;
  openedTabIds: Set<string>;
}

interface Props {
  client: HydraClient;
  vault: VaultKeyManager;
  machines: MachineInfo[];
  sessions: SessionSummary[];
  actionableCount: number;
  selectedMachineId: string | null;
  expandedProjectIds: Record<string, boolean>;
  unlocked: boolean;
  bannerErr: string;
  onDismissBannerErr: () => void;
  onSelectMachine: (machineId: string) => void;
  onToggleExpandProject: (machineId: string, projectId: string) => void;
  onTogglePin: (s: SessionSummary) => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onOpenAddMachine: () => void;
  onOpenSettings?: (section?: SettingsSection) => void;
  skillsNeedsUpdate?: boolean;
  releaseUpdateAvailable?: boolean;
  onOpenNewSession: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onOpenGuide?: () => void;
  onToggleUnlock: () => void;
  onRequestUnlock: () => void;
  onLogout: () => void;
  onSessionChanged: () => void;
  onSessionRebound?: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  reboundEvent?: { oldKey: string; next: SessionSummary; seq: number } | null;
  syncGeneration?: number;
  externalOpenSession?: SessionSummary | null;
  onConsumeExternalOpenSession?: () => void;
  tasksNeedsYouCount: number;
  tasksNeedsYouByMachine: Record<string, number>;
  onTasksNeedsYouCountChange: (machineId: string, count: number) => void;
  onTasksVisibleChange?: (visible: boolean) => void;
  externalOpenTasksSeq?: number;
  externalOpenCoworkersSeq?: number;
  coworkersNeedsBossCount?: number;
  coworkersNeedsBossByMachine?: Record<string, number>;
  onCoworkersNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  workroomsByMachine?: Record<string, WorkroomSummary[]>;
  workroomsSyncGenByMachine?: Record<string, number>;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  tourHandleRef?: React.MutableRefObject<DesktopWorkbenchTourHandle | null>;
}

export function DesktopWorkbench({
  client,
  vault,
  machines,
  sessions,
  actionableCount,
  selectedMachineId,
  expandedProjectIds,
  unlocked,
  bannerErr,
  onDismissBannerErr,
  onSelectMachine,
  onToggleExpandProject,
  onTogglePin,
  onDismissError,
  onToggleMode,
  onOpenAddMachine,
  onOpenSettings,
  skillsNeedsUpdate = false,
  releaseUpdateAvailable = false,
  onOpenNewSession,
  onOpenGuide,
  onToggleUnlock,
  onRequestUnlock,
  onLogout,
  onSessionChanged,
  onSessionRebound,
  reboundEvent = null,
  syncGeneration = 0,
  externalOpenSession,
  onConsumeExternalOpenSession,
  tasksNeedsYouCount,
  tasksNeedsYouByMachine,
  onTasksNeedsYouCountChange,
  onTasksVisibleChange,
  externalOpenTasksSeq = 0,
  externalOpenCoworkersSeq = 0,
  coworkersNeedsBossCount = 0,
  coworkersNeedsBossByMachine,
  onCoworkersNeedsBossCountChange,
  workroomsByMachine,
  workroomsSyncGenByMachine,
  fetchWorkroomsShared,
  tourHandleRef,
}: Props) {
  const { t } = useTranslation();
  const [wb, setWb] = useState<WorkbenchState>(() => {
    const base = createInitialWorkbenchState();
    if (typeof window !== "undefined") {
      if (window.location.hash === "#tasks" || window.location.hash.includes("s=tasks")) {
        return openWorkbenchTab(base, tasksTab(), "active");
      }
      if (
        window.location.hash === "#coworkers" ||
        window.location.hash.includes("s=coworkers")
      ) {
        return openWorkbenchTab(base, coworkersTab(), "active");
      }
    }
    return base;
  });
  const [manualProjectCtx, setManualProjectCtx] =
    useState<ActiveProjectContext | null>(null);
  const [coworkersCtx, setCoworkersCtx] =
    useState<CoworkersContextSnapshot | null>(null);
  const [selectedMountByRoomId, setSelectedMountByRoomId] = useState<
    Record<string, string>
  >({});
  const [projectFilters, setProjectFilters] = useState<
    Record<string, { agentFilter: string; showAutomated: boolean }>
  >({});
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
  const dirtyTabIdsRef = useRef(dirtyTabIds);
  dirtyTabIdsRef.current = dirtyTabIds;
  const extFileSeqRef = useRef(0);
  const prevExternalOpenTasksSeqRef = useRef(externalOpenTasksSeq);
  const prevExternalOpenCoworkersSeqRef = useRef(externalOpenCoworkersSeq);

  // Bounded per-pane LRU keep-alive cache (max 6 tabs/pane) so switching between
  // open tabs (Coworkers, Sessions, Files/PDFs, Diffs) preserves DOM & state without remounts.
  // Closed tabs and evicted LRU tabs unmount immediately.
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

  // Close & unmount all machine-scoped keep-alive tabs whenever a previously known machine is revoked/removed.
  const seenMachineIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentIds = new Set(machines.map((m) => m.machine_id));
    const removed = new Set<string>();
    for (const prevId of seenMachineIdsRef.current) {
      if (!currentIds.has(prevId)) {
        removed.add(prevId);
      }
    }
    seenMachineIdsRef.current = currentIds;
    if (removed.size > 0) {
      setWb((prev) => closeWorkbenchTabsForRemovedMachines(prev, removed));
      setFallbackSessions((prev) => {
        let changed = false;
        const next: Record<string, SessionSummary> = {};
        for (const [k, s] of Object.entries(prev)) {
          if (removed.has(s.machine_id)) {
            changed = true;
          } else {
            next[k] = s;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [machines]);

  const {
    centerAreaRef,
    draggingSplit,
    dragTab,
    dropIndicator,
    startTabDrag,
    endTabDrag,
    updateDropIndicator,
    isTabDragEvent,
    handleSashPointerDown,
    handleSashPointerMove,
    endSashDrag,
    handleSashLostPointerCapture,
    handleSashDoubleClick,
  } = useDesktopWorkbenchInteractions(setWb);

  const wbRef = useRef(wb);
  wbRef.current = wb;
  const tourSnapshotRef = useRef<DesktopWorkbenchTourSnapshot | null>(null);

  useEffect(() => {
    if (!tourHandleRef) return;
    tourHandleRef.current = {
      beginTour: () => {
        if (tourSnapshotRef.current) return;
        const curr = wbRef.current;
        const activePane =
          curr.panes.find((p) => p.id === curr.activePaneId) ?? curr.panes[0];
        tourSnapshotRef.current = {
          leftSidebarOpen: curr.leftSidebarOpen,
          activePaneId: curr.activePaneId,
          activeTabId: activePane?.activeTabId ?? null,
          openedTabIds: new Set<string>(),
        };
      },
      ensureSidebarExpanded: () => {
        setWb((prev) => (prev.leftSidebarOpen ? prev : { ...prev, leftSidebarOpen: true }));
      },
      showTab: (kind) => {
        const targetTab =
          kind === "coworkers" ? coworkersTab() : kind === "tasks" ? tasksTab() : inboxTab();
        setWb((prev) => {
          const alreadyExists = prev.panes.some((p) =>
            p.tabs.some((t) => t.id === targetTab.id)
          );
          if (!alreadyExists && tourSnapshotRef.current) {
            tourSnapshotRef.current.openedTabIds.add(targetTab.id);
          }
          const opened = openWorkbenchTab(prev, targetTab, "active");
          return opened.leftSidebarOpen ? opened : { ...opened, leftSidebarOpen: true };
        });
      },
      restoreAfterTour: (opts) => {
        const snap = tourSnapshotRef.current;
        if (!snap) return;
        const keepCurrentTab = Boolean(opts?.keepCurrentTab);
        const keepSnapshot = Boolean(opts?.keepSnapshot);
        const tempIdsToClose = Array.from(snap.openedTabIds);
        if (keepSnapshot) {
          snap.openedTabIds.clear();
        } else {
          tourSnapshotRef.current = null;
        }
        setWb((prev) => {
          let next = prev;
          const activePaneNow =
            prev.panes.find((p) => p.id === prev.activePaneId) ?? prev.panes[0];
          const currentActiveId = activePaneNow?.activeTabId ?? null;

          // Only close temporary tabs opened by the tour itself (preserve user's pre-existing tabs).
          for (const tempId of tempIdsToClose) {
            if (keepCurrentTab && tempId === currentActiveId) continue;
            for (const pane of next.panes) {
              if (pane.tabs.some((t) => t.id === tempId)) {
                next = closeWorkbenchTab(next, pane.id, tempId);
              }
            }
          }

          if (keepCurrentTab) {
            return next;
          }

          next = {
            ...next,
            leftSidebarOpen: snap.leftSidebarOpen,
          };
          if (snap.activeTabId) {
            const targetPane = next.panes.find((p) => p.id === snap.activePaneId);
            if (targetPane && targetPane.tabs.some((t) => t.id === snap.activeTabId)) {
              next = selectWorkbenchTab(next, snap.activePaneId, snap.activeTabId);
            }
          }
          return next;
        });
      },
    };
    return () => {
      if (tourHandleRef) {
        tourHandleRef.current = null;
      }
    };
  }, [tourHandleRef]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const fallbackSessionsRef = useRef(fallbackSessions);
  fallbackSessionsRef.current = fallbackSessions;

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
    (machineId: string, projectPath: string, filePath: string, startLine?: number, endLine?: number) => {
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

  // Open newly created session in a tab if triggered from modal
  useEffect(() => {
    if (!externalOpenSession) return;
    const key = sessionCompositeKey(externalOpenSession);
    setFallbackSessions((prev) => ({ ...prev, [key]: externalOpenSession }));
    setWb((prev) => openWorkbenchTab(prev, sessionTabFromSummary(externalOpenSession), "active"));
    onConsumeExternalOpenSession?.();
  }, [externalOpenSession, onConsumeExternalOpenSession]);

  // Open or focus Tasks tab when requested externally (e.g. clicking an approval toast).
  useEffect(() => {
    if (externalOpenTasksSeq > 0 && externalOpenTasksSeq !== prevExternalOpenTasksSeqRef.current) {
      prevExternalOpenTasksSeqRef.current = externalOpenTasksSeq;
      setWb((prev) => openWorkbenchTab(prev, tasksTab(), "active"));
    }
  }, [externalOpenTasksSeq]);

  // Open or focus Co-Workers tab when requested externally (e.g. from the onboarding guide CTA).
  useEffect(() => {
    if (
      externalOpenCoworkersSeq > 0 &&
      externalOpenCoworkersSeq !== prevExternalOpenCoworkersSeqRef.current
    ) {
      prevExternalOpenCoworkersSeqRef.current = externalOpenCoworkersSeq;
      setWb((prev) => openWorkbenchTab(prev, coworkersTab(), "active"));
    }
  }, [externalOpenCoworkersSeq]);

  // Seamlessly swap any open session tab in place when an ACP session rebinds after rewind.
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

  const activeMachine = useMemo(() => {
    if (machines.length === 0) return null;
    if (selectedMachineId) {
      const found = machines.find((m) => m.machine_id === selectedMachineId);
      if (found) return found;
    }
    return machines.find((m) => m.online) ?? machines[0];
  }, [machines, selectedMachineId]);

  const activeMachineId = activeMachine?.machine_id ?? null;

  const machineSessions = useMemo(
    () => (activeMachineId ? sessions.filter((s) => s.machine_id === activeMachineId) : []),
    [sessions, activeMachineId]
  );

  const pinnedSessions = useMemo(
    () => filterPinnedSessions(machineSessions),
    [machineSessions]
  );

  const unreadByMachine = useMemo(() => countUnreadByMachine(sessions), [sessions]);

  // Reset coworkers & manual right-sidebar overrides when switching the global machine.
  useEffect(() => {
    setManualProjectCtx(null);
    setCoworkersCtx((prev) =>
      prev && prev.machineId !== activeMachineId ? null : prev
    );
  }, [activeMachineId]);

  const isTasksTabVisible = useMemo(
    () =>
      wb.panes.some((pane) => {
        const currentTab =
          pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0] ?? null;
        return currentTab?.kind === "tasks";
      }),
    [wb.panes]
  );

  useEffect(() => {
    onTasksVisibleChange?.(isTasksTabVisible);
  }, [isTasksTabVisible, onTasksVisibleChange]);

  useEffect(() => {
    return () => {
      onTasksVisibleChange?.(false);
    };
  }, [onTasksVisibleChange]);

  const handleActiveTasksNeedsYouCountChange = useCallback(
    (count: number) => {
      if (activeMachineId) {
        onTasksNeedsYouCountChange(activeMachineId, count);
      }
    },
    [activeMachineId, onTasksNeedsYouCountChange]
  );

  const availableProjects = useMemo<ActiveProjectContext[]>(() => {
    if (!activeMachineId) return [];
    const groups = groupProjectsForMachine(machineSessions, activeMachineId, 1);
    const { active } = splitProjectsByActivity(groups);
    const source = active.length > 0 ? active : groups;
    return source.map((g) => ({
      machineId: g.machineId,
      projectId: g.projectId,
      projectName: g.projectName,
      projectPath: g.projectPath,
    }));
  }, [machineSessions, activeMachineId]);

  const workroomsByMachineRef = useRef(workroomsByMachine);
  workroomsByMachineRef.current = workroomsByMachine;

  const isWorkroomArchived = useCallback((machineId: string, roomId?: string): boolean => {
    if (!roomId) return false;
    const list = workroomsByMachineRef.current?.[machineId];
    return Boolean(list?.some((r) => r.id === roomId && r.status === "archived"));
  }, []);

  const rightFileTreeResolved = useMemo(() => {
    const resolved = resolveRightFileTreeState({
      state: wb,
      coworkersCtx,
      selectedMountByRoomId,
      manualProjectCtx,
    });
    if (
      resolved.project?.roomId &&
      resolved.project.mountAccess !== "ro" &&
      workroomsByMachine?.[resolved.project.machineId]?.some(
        (r) => r.id === resolved.project!.roomId && r.status === "archived"
      )
    ) {
      return {
        ...resolved,
        project: { ...resolved.project, mountAccess: "ro" as const },
      };
    }
    return resolved;
  }, [wb, coworkersCtx, selectedMountByRoomId, manualProjectCtx, workroomsByMachine]);

  const rightFileTreeProject = rightFileTreeResolved.project;

  const focusContextKey = useMemo(
    () => computeWorkbenchFocusContextKey(wb, activeMachineId, coworkersCtx),
    [wb, activeMachineId, coworkersCtx]
  );

  const prevFocusContextKeyRef = useRef(focusContextKey);
  useEffect(() => {
    if (prevFocusContextKeyRef.current !== focusContextKey) {
      prevFocusContextKeyRef.current = focusContextKey;
      setManualProjectCtx(null);
    }
  }, [focusContextKey]);

  const activeTab = useMemo(() => getActiveTab(wb), [wb]);
  const activeSessionKey =
    activeTab?.kind === "session"
      ? `${activeTab.machineId}:${activeTab.agentType}:${activeTab.sessionId}`
      : null;
  const focusedProject =
    activeTab?.kind === "project"
      ? { machineId: activeTab.machineId, projectId: activeTab.projectId }
      : null;
  const activeFilePath = activeTab?.kind === "file" ? activeTab.filePath : null;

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
    []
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
    setWb((prev) => closeWorkbenchTab(prev, paneId, tabId));
  }, []);

  const handleBrowseWorkspace = useCallback(
    (
      paneId: PaneId,
      {
        machineId,
        roomId,
        mount,
        effectivePath,
      }: {
        machineId: string;
        roomId?: string;
        mount: WorkroomWorkspaceMount;
        effectivePath: string;
      }
    ) => {
      if (roomId) {
        setSelectedMountByRoomId((prev) =>
          prev[roomId] === mount.id ? prev : { ...prev, [roomId]: mount.id }
        );
        setManualProjectCtx(null);
      } else {
        setManualProjectCtx({
          machineId,
          projectPath: effectivePath,
          projectName:
            mount.label || pathBaseName(effectivePath, "Workspace") || "Workspace",
        });
      }
      setWb((prev) => ({
        ...focusWorkbenchPane(prev, paneId),
        rightSidebarOpen: true,
      }));
    },
    []
  );

  const handleToggleFilesPanel = useCallback((paneId: PaneId) => {
    setManualProjectCtx(null);
    setWb((prev) => ({
      ...focusWorkbenchPane(prev, paneId),
      rightSidebarOpen: !prev.rightSidebarOpen,
    }));
  }, []);

  const handleSessionRenamed = useCallback(
    (renamedKey: string, nextTitle: string, summary?: SessionSummary) => {
      setFallbackSessions((prev) => {
        const existing = prev[renamedKey];
        if (summary) {
          return { ...prev, [renamedKey]: summary };
        }
        if (!existing) return prev;
        return { ...prev, [renamedKey]: { ...existing, title: nextTitle } };
      });
      setWb((prev) => renameWorkbenchSessionTab(prev, renamedKey, nextTitle));
    },
    []
  );

  const handleChangeProjectFilter = useCallback(
    (filterKey: string, next: { agentFilter: string; showAutomated: boolean }) => {
      setProjectFilters((prev) => ({ ...prev, [filterKey]: next }));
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

  const handleOpenSettingsDefault = useCallback(() => {
    onOpenSettings?.();
  }, [onOpenSettings]);

  const handleOpenInbox = useCallback(() => {
    setWb((prev) => openWorkbenchTab(prev, inboxTab(), "active"));
  }, []);

  const handleOpenTasks = useCallback(() => {
    setWb((prev) => openWorkbenchTab(prev, tasksTab(), "active"));
  }, []);

  const handleOpenCoworkers = useCallback(() => {
    setWb((prev) => openWorkbenchTab(prev, coworkersTab(), "active"));
  }, []);

  const handleSelectSidebarSession = useCallback(
    (s: SessionSummary) => {
      openSession(s, "active");
    },
    [openSession]
  );

  const handleDropTab = useCallback(
    (params: {
      fromPaneId: PaneId;
      tabId: string;
      toPaneId: PaneId;
      toIndex?: number;
    }) => {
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
    setWb((prev) => ({
      ...prev,
      rightSidebarOpen: !prev.rightSidebarOpen,
    }));
  }, []);

  const handleCloseRightSidebar = useCallback(() => {
    setWb((prev) => ({ ...prev, rightSidebarOpen: false }));
  }, []);

  const handleSelectWorkroomMount = useCallback((roomId: string, mountId: string) => {
    setSelectedMountByRoomId((prev) =>
      prev[roomId] === mountId ? prev : { ...prev, [roomId]: mountId }
    );
    setManualProjectCtx(null);
  }, []);

  const rightFileTreeResolvedRef = useRef(rightFileTreeResolved);
  rightFileTreeResolvedRef.current = rightFileTreeResolved;

  const handleSelectRightTreeProject = useCallback((proj: ActiveProjectContext) => {
    const autoProject = rightFileTreeResolvedRef.current.autoProject;
    if (
      autoProject &&
      autoProject.machineId === proj.machineId &&
      autoProject.projectPath === proj.projectPath
    ) {
      setManualProjectCtx(null);
      return;
    }
    setManualProjectCtx(proj);
  }, []);

  const handleReturnToAuto = useCallback(() => {
    setManualProjectCtx(null);
  }, []);

  const handleOpenRightTreeFile = useCallback(
    (filePath: string, target: "active" | "side", opts?: { initialEditMode?: boolean }) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (!proj) return;
      openFileInWorkbench(proj, filePath, target, undefined, opts);
    },
    [openFileInWorkbench]
  );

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

  const handleAttachRightTreeFile = useCallback(
    (filePath: string) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (!proj) return;
      attachFileToVisibleSession(proj.machineId, proj.projectPath, filePath);
    },
    [attachFileToVisibleSession]
  );

  const handleOpenRightTreeDiff = useCallback(() => {
    const proj = rightFileTreeResolvedRef.current.project;
    if (!proj) return;
    openDiffInWorkbench(proj, "side");
  }, [openDiffInWorkbench]);

  const canAttachRightTreeFile = Boolean(
    rightFileTreeProject &&
      findVisibleNativeSessionKey(
        rightFileTreeProject.machineId,
        rightFileTreeProject.projectPath
      )
  );

  const activeCoworkersMountId =
    wb.rightSidebarOpen && rightFileTreeResolved.source === "workroom"
      ? (rightFileTreeResolved.activeWorkroom?.selectedMountId ?? null)
      : null;

  const renderTabIcon = useCallback(
    (tab: WorkbenchTab) => renderWorkbenchTabIcon(tab, sessions),
    [sessions]
  );

  const isSplit = wb.panes.length === 2;
  const onlineCount = useMemo(() => machines.filter((m) => m.online).length, [machines]);

  return (
    <div className="h-dvh w-screen flex flex-col bg-canvas text-fg overflow-hidden">
      {/* Global Top Header Bar: Brand + Global Machine Selector + Session/Vault Controls */}
      <DesktopWorkbenchHeader
        leftSidebarOpen={wb.leftSidebarOpen}
        onToggleLeftSidebar={handleToggleLeftSidebar}
        onlineCount={onlineCount}
        machines={machines}
        activeMachine={activeMachine}
        unreadByMachine={unreadByMachine}
        tasksNeedsYouByMachine={tasksNeedsYouByMachine}
        coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
        onSelectMachine={onSelectMachine}
        onToggleMode={onToggleMode}
        onOpenAddMachine={onOpenAddMachine}
        onOpenSettings={onOpenSettings ? handleOpenSettingsDefault : undefined}
        skillsNeedsUpdate={skillsNeedsUpdate}
        releaseUpdateAvailable={releaseUpdateAvailable}
        onOpenNewSession={onOpenNewSession}
        onOpenGuide={onOpenGuide}
        unlocked={unlocked}
        onToggleUnlock={onToggleUnlock}
        onLogout={onLogout}
      />

      {/* Main 3-Zone Workbench Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Zone 1: Left Collapsible Rail (Project / Session perspective for active machine) */}
        <DesktopSidebar
          machines={machines}
          sessions={machineSessions}
          actionableCount={actionableCount}
          section={
            activeTab?.kind === "inbox"
              ? "inbox"
              : activeTab?.kind === "tasks"
              ? "tasks"
              : activeTab?.kind === "coworkers"
              ? "coworkers"
              : "workspace"
          }
          selectedMachineId={activeMachineId}
          expandedProjectIds={expandedProjectIds}
          focusedProject={focusedProject}
          activeSessionKey={activeSessionKey}
          collapsed={!wb.leftSidebarOpen}
          onOpenInbox={handleOpenInbox}
          onOpenTasks={handleOpenTasks}
          tasksNeedsYouCount={tasksNeedsYouCount}
          onOpenCoworkers={handleOpenCoworkers}
          coworkersNeedsBossCount={coworkersNeedsBossCount}
          onToggleExpandProject={onToggleExpandProject}
          onOpenProjectHistory={openProject}
          onSelectSession={handleSelectSidebarSession}
        />

        {/* Zone 2: Center Multi-Tab + Resizable Split Panes */}
        <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
          {bannerErr && (
            <div role="alert" className="shrink-0 px-3 py-2 border-b border-danger-line bg-danger-subtle">
              <div className="flex items-center justify-between gap-2 text-xs text-danger">
                <span className="font-mono break-all">{bannerErr}</span>
                <button
                  type="button"
                  onClick={onDismissBannerErr}
                  className="text-[11px] text-danger hover:text-fg shrink-0 transition"
                >
                  {t("common.dismiss")}
                </button>
              </div>
            </div>
          )}

          <div
            ref={centerAreaRef}
            className={`flex-1 min-h-0 flex overflow-hidden ${draggingSplit ? "select-none" : ""}`}
          >
            {wb.panes.map((pane, idx) => {
              const isFocused = wb.activePaneId === pane.id;
              const isRightmostPane = idx === wb.panes.length - 1;
              const currentTab =
                pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0] ?? null;

              const keptIds = keepAliveByPaneRef.current[pane.id] ?? [];
              const renderedTabs = keptIds
                .map((id) => pane.tabs.find((t) => t.id === id))
                .filter((t): t is WorkbenchTab => Boolean(t));
              if (currentTab && !renderedTabs.some((t) => t.id === currentTab.id)) {
                renderedTabs.push(currentTab);
              }

              const style: React.CSSProperties = isSplit
                ? {
                    width: `${(idx === 0 ? wb.splitRatio : 1 - wb.splitRatio) * 100}%`,
                  }
                : { flex: 1 };

              return (
                <React.Fragment key={pane.id}>
                  {/* Draggable resize sash between primary & secondary panes */}
                  {idx === 1 && (
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t("workbench.resizeSplitPanesAria")}
                      title={t("workbench.resizeSplitPanesTitle")}
                      onPointerDown={handleSashPointerDown}
                      onPointerMove={handleSashPointerMove}
                      onPointerUp={endSashDrag}
                      onPointerCancel={endSashDrag}
                      onLostPointerCapture={handleSashLostPointerCapture}
                      onDoubleClick={handleSashDoubleClick}
                      className="group relative w-1 shrink-0 cursor-col-resize bg-transparent flex items-stretch justify-center z-10"
                    >
                      <span
                        className={`w-px h-full transition ${
                          draggingSplit
                            ? "bg-accent shadow-[0_0_6px_var(--accent-border)]"
                            : "bg-line-subtle group-hover:bg-accent/70"
                        }`}
                      />
                    </div>
                  )}

                  <section
                    data-pane={pane.id}
                    onMouseDown={() => setWb((prev) => focusWorkbenchPane(prev, pane.id))}
                    style={style}
                    className="min-w-0 flex flex-col h-full overflow-hidden bg-canvas"
                  >
                    {/* 36px VS Code / Orca Tab Bar (supports horizontal scroll, overflow controls, drag reorder & cross-pane drag-drop) */}
                    <WorkbenchPaneTabBar
                      pane={pane}
                      currentTab={currentTab}
                      sessions={sessions}
                      machines={machines}
                      isSplit={isSplit}
                      isFocused={isFocused}
                      isRightmostPane={isRightmostPane}
                      rightSidebarOpen={wb.rightSidebarOpen}
                      dragTab={dragTab}
                      dropIndicator={dropIndicator}
                      isTabDragEvent={isTabDragEvent}
                      renderTabIcon={renderTabIcon}
                      onStartTabDrag={startTabDrag}
                      onUpdateDropIndicator={updateDropIndicator}
                      onDropTab={handleDropTab}
                      onEndTabDrag={endTabDrag}
                      onSelectTab={handleSelectTab}
                      onCloseTab={handleCloseTab}
                      onSplitRight={handleSplitRight}
                      onMoveTabToOtherPane={handleMoveTabToOtherPane}
                      onToggleRightSidebar={handleToggleRightSidebar}
                      dirtyTabIds={dirtyTabIds}
                    />

                    {/* Active Tab Content (plus right-edge drop overlay when dragging a tab in single-pane mode) */}
                    <div
                      className="relative flex-1 min-h-0 overflow-hidden"
                      onDragOver={(ev) => {
                        if (!isTabDragEvent(ev) || isSplit || pane.tabs.length <= 1) return;
                        const rect = ev.currentTarget.getBoundingClientRect();
                        if (ev.clientX >= rect.left + rect.width * 0.65) {
                          ev.preventDefault();
                          ev.dataTransfer.dropEffect = "move";
                          updateDropIndicator({ paneId: "secondary", index: 0, edge: "split-right" });
                        } else if (dropIndicator?.edge === "split-right") {
                          updateDropIndicator(null);
                        }
                      }}
                      onDragLeave={(ev) => {
                        if (!dragTab) return;
                        if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
                          updateDropIndicator(null);
                        }
                      }}
                      onDrop={(ev) => {
                        if (!isTabDragEvent(ev) || !dragTab || isSplit || pane.tabs.length <= 1) return;
                        const rect = ev.currentTarget.getBoundingClientRect();
                        if (ev.clientX >= rect.left + rect.width * 0.65) {
                          ev.preventDefault();
                          setWb((prev) =>
                            reorderOrMoveWorkbenchTab(prev, {
                              fromPaneId: dragTab.paneId,
                              tabId: dragTab.tabId,
                              toPaneId: "secondary",
                            })
                          );
                          endTabDrag();
                        }
                      }}
                    >
                      {renderedTabs.map((paneTab) => {
                        const isActiveTab = paneTab.id === currentTab?.id;
                        const tabSessionKey =
                          paneTab.kind === "session"
                            ? `${paneTab.machineId}:${paneTab.agentType}:${paneTab.sessionId}`
                            : null;
                        return (
                          <div
                            key={paneTab.id}
                            aria-hidden={!isActiveTab || undefined}
                            className={isActiveTab ? "h-full min-h-0" : "hidden"}
                          >
                            <TabVisibilityContext.Provider value={isActiveTab}>
                              <WorkbenchTabContent
                                paneId={pane.id}
                                tab={paneTab}
                                client={client}
                                vault={vault}
                                machines={machines}
                                sessions={sessions}
                                machineSessions={machineSessions}
                                pinnedSessions={pinnedSessions}
                                fallbackSessions={fallbackSessions}
                                activeMachineId={activeMachineId}
                                activeSessionKey={
                                  paneTab.kind === "inbox" || paneTab.kind === "project"
                                    ? activeSessionKey
                                    : null
                                }
                                activeWorkspaceMountId={
                                  paneTab.kind === "coworkers" ? activeCoworkersMountId : null
                                }
                                projectFilters={projectFilters}
                                pendingChatFile={
                                  tabSessionKey && pendingChatFile?.sessionKey === tabSessionKey
                                    ? pendingChatFile
                                    : null
                                }
                                skillsNeedsUpdate={skillsNeedsUpdate}
                                syncGeneration={syncGeneration}
                                onOpenSession={openSession}
                                onCloseTab={handleCloseTab}
                                onTogglePin={onTogglePin}
                                onDismissError={onDismissError}
                                onRequestUnlock={onRequestUnlock}
                                onSessionChanged={onSessionChanged}
                                onSessionRebound={onSessionRebound}
                                onSessionRenamed={handleSessionRenamed}
                                onOpenNewSession={onOpenNewSession}
                                onOpenSettings={onOpenSettings}
                                onTasksNeedsYouCountChange={handleActiveTasksNeedsYouCountChange}
                                onCoworkersNeedsBossCountChange={onCoworkersNeedsBossCountChange}
                                sharedWorkrooms={
                                  activeMachineId ? workroomsByMachine?.[activeMachineId] : undefined
                                }
                                sharedWorkroomsSyncGeneration={
                                  activeMachineId
                                    ? workroomsSyncGenByMachine?.[activeMachineId]
                                    : undefined
                                }
                                fetchWorkroomsShared={fetchWorkroomsShared}
                                onBrowseWorkspace={handleBrowseWorkspace}
                                onActiveWorkspaceChange={setCoworkersCtx}
                                onOpenFileInWorkbench={openFileInWorkbench}
                                onOpenDiffInWorkbench={openDiffInWorkbench}
                                onFileTabDirtyChange={handleFileTabDirtyChange}
                                onToggleFilesPanel={handleToggleFilesPanel}
                                onChangeProjectFilter={handleChangeProjectFilter}
                                findVisibleNativeSessionKey={findVisibleNativeSessionKey}
                                onAttachFileToVisibleSession={attachFileToVisibleSession}
                                onConsumeExternalFile={handleConsumeExternalFile}
                              />
                            </TabVisibilityContext.Provider>
                          </div>
                        );
                      })}
                      {dragTab && !isSplit && pane.tabs.length > 1 && dropIndicator?.edge === "split-right" && (
                        <div
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-y-2 right-2 w-[38%] rounded-xl border border-accent-line bg-accent-subtle flex items-center justify-center text-xs font-medium text-accent-text"
                        >
                          {t("workbench.paneDropSplit")}
                        </div>
                      )}
                    </div>
                  </section>
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {/* Zone 3: Right Independent Collapsible File Tree Rail (0px when closed) */}
        {wb.rightSidebarOpen && (
          <RightFileTreeSidebar
            client={client}
            vault={vault}
            machines={machines}
            resolvedContext={rightFileTreeResolved}
            availableProjects={availableProjects}
            selectedFilePath={activeFilePath}
            onSelectWorkroomMount={handleSelectWorkroomMount}
            onSelectProject={handleSelectRightTreeProject}
            onReturnToAuto={handleReturnToAuto}
            onOpenFile={handleOpenRightTreeFile}
            onAttachFile={canAttachRightTreeFile ? handleAttachRightTreeFile : undefined}
            onOpenDiff={handleOpenRightTreeDiff}
            onClose={handleCloseRightSidebar}
            onRequestUnlock={onRequestUnlock}
            onPathRenamed={handleRightTreePathRenamed}
            onPathDeleted={handleRightTreePathDeleted}
          />
        )}
      </div>

      <ConfirmActionModal
        open={Boolean(pendingCloseDirtyTab)}
        title={t("files.editor.unsavedTitle")}
        description={t("files.editor.unsavedDesc", {
          path: pendingCloseDirtyTab?.filePath ?? "",
        })}
        confirmLabel={t("files.editor.unsavedDiscard")}
        cancelLabel={t("files.editor.unsavedKeepEditing")}
        tone="warning"
        onConfirm={() => {
          const target = pendingCloseDirtyTab;
          setPendingCloseDirtyTab(null);
          if (!target) return;
          setDirtyTabIds((prev) => {
            if (!prev.has(target.tabId)) return prev;
            const next = new Set(prev);
            next.delete(target.tabId);
            return next;
          });
          setWb((prev) => closeWorkbenchTab(prev, target.paneId, target.tabId));
        }}
        onCancel={() => setPendingCloseDirtyTab(null)}
      />
    </div>
  );
}
