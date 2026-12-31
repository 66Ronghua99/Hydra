import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { DesktopSidebar } from "./DesktopSidebar.js";
import { DesktopWorkbenchHeader } from "./DesktopWorkbenchHeader.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import { WorkbenchPaneTabBar } from "./WorkbenchPaneTabBar.js";
import { DesktopWorkbenchPaneBody } from "./DesktopWorkbenchPaneBody.js";
import { renderWorkbenchTabIcon } from "./WorkbenchTabContent.js";
import type { SettingsSection } from "./SettingsModal.js";
import { useTranslation } from "../i18n/index.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useNotificationsStore } from "../stores/notificationsStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import { pathBaseName } from "../utils/pathUtils.js";
import {
  countUnreadByMachine,
  filterPinnedSessions,
  groupProjectsForMachine,
  splitProjectsByActivity,
} from "../views/sorting.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  ResolvedRightFileTreeContext,
  WorkbenchTab,
} from "../workbench/types.js";
import { useDesktopWorkbenchInteractions } from "../workbench/useDesktopWorkbenchInteractions.js";
import { useDesktopWorkbenchTabs } from "../workbench/useDesktopWorkbenchTabs.js";
import {
  useDesktopWorkbenchTour,
  type DesktopWorkbenchTourHandle,
} from "../workbench/useDesktopWorkbenchTour.js";
import {
  computeWorkbenchFocusContextKey,
  focusWorkbenchPane,
  getActiveTab,
  resolveCoworkersContextForWorkbench,
  resolveRightFileTreeState,
  type SectionTabMachineOptions,
} from "../workbench/workbenchState.js";

export type { DesktopWorkbenchTourHandle };

interface Props {
  client: HydraClient;
  vault: WriteSigner;
  machines?: MachineInfo[];
  sessions: SessionSummary[];
  actionableCount: number;
  selectedMachineId: string | null;
  expandedProjectIds: Record<string, boolean>;
  unlocked?: boolean;
  isDesktopLocal?: boolean;
  bannerErr?: string;
  onDismissBannerErr?: () => void;
  onSelectMachine: (machineId: string) => void;
  onToggleExpandProject: (machineId: string, projectId: string) => void;
  onTogglePin: (s: SessionSummary) => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onOpenAddMachine: () => void;
  onRemovePeer?: (machineId: string) => Promise<void> | void;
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
  tasksNeedsYouByMachine?: Record<string, number>;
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

const defaultDismissBannerErr = () => useUiModalStore.getState().setBannerErr("");
const defaultConsumeExternalOpenSession = () =>
  useUiModalStore.getState().setCreatedSessionForDesktop(null);

export function DesktopWorkbench({
  client,
  vault,
  machines: machinesProp,
  sessions,
  actionableCount,
  selectedMachineId,
  expandedProjectIds,
  unlocked: unlockedProp,
  isDesktopLocal: isDesktopLocalProp,
  bannerErr: bannerErrProp,
  onDismissBannerErr: onDismissBannerErrProp,
  onSelectMachine,
  onToggleExpandProject,
  onTogglePin,
  onDismissError,
  onToggleMode,
  onOpenAddMachine,
  onRemovePeer,
  onOpenSettings,
  skillsNeedsUpdate = false,
  releaseUpdateAvailable: releaseUpdateAvailableProp,
  onOpenNewSession,
  onOpenGuide,
  onToggleUnlock,
  onRequestUnlock,
  onLogout,
  onSessionChanged,
  onSessionRebound,
  reboundEvent: reboundEventProp,
  syncGeneration: syncGenerationProp,
  externalOpenSession: externalOpenSessionProp,
  onConsumeExternalOpenSession: onConsumeExternalOpenSessionProp,
  tasksNeedsYouCount,
  tasksNeedsYouByMachine: tasksNeedsYouByMachineProp,
  onTasksNeedsYouCountChange,
  onTasksVisibleChange,
  externalOpenTasksSeq: externalOpenTasksSeqProp,
  externalOpenCoworkersSeq: externalOpenCoworkersSeqProp,
  coworkersNeedsBossCount = 0,
  coworkersNeedsBossByMachine: coworkersNeedsBossByMachineProp,
  onCoworkersNeedsBossCountChange,
  workroomsByMachine: workroomsByMachineProp,
  workroomsSyncGenByMachine: workroomsSyncGenByMachineProp,
  fetchWorkroomsShared,
  tourHandleRef,
}: Props) {
  const { t } = useTranslation();

  const storeMachines = useFleetStore((s) => s.machines);
  const storeReboundEvent = useFleetStore((s) => s.reboundEvent);
  const storeSyncGeneration = useFleetStore((s) => s.syncGeneration);
  const storeReleaseUpdateAvailable = useFleetStore((s) => s.releaseUpdateAvailable);
  const storeUnlocked = useAuthVaultStore((s) => s.unlocked);
  const storeIsDesktopLocal = useAuthVaultStore((s) => s.authMeta?.auth_mode === "desktop_local");
  const storeTasksNeedsYouByMachine = useNotificationsStore((s) => s.tasksNeedsYouByMachine);
  const storeCoworkersNeedsBossByMachine = useNotificationsStore(
    (s) => s.coworkersNeedsBossByMachine
  );
  const storeWorkroomsByMachine = useNotificationsStore((s) => s.workroomsByMachine);
  const storeWorkroomsSyncGenByMachine = useNotificationsStore((s) => s.workroomsSyncGenByMachine);
  const storeBannerErr = useUiModalStore((s) => s.bannerErr);
  const storeCreatedSession = useUiModalStore((s) => s.createdSessionForDesktop);
  const storeExternalOpenTasksSeq = useUiModalStore((s) => s.externalOpenTasksSeq);
  const storeExternalOpenTasksMachineId = useUiModalStore((s) => s.externalOpenTasksMachineId);
  const storeExternalOpenCoworkersSeq = useUiModalStore((s) => s.externalOpenCoworkersSeq);
  const storeExternalOpenCoworkersMachineId = useUiModalStore(
    (s) => s.externalOpenCoworkersMachineId
  );

  const machines = machinesProp ?? storeMachines;
  const unlocked = unlockedProp ?? storeUnlocked;
  const isDesktopLocal = isDesktopLocalProp ?? storeIsDesktopLocal;
  const bannerErr = bannerErrProp ?? storeBannerErr;
  const onDismissBannerErr = onDismissBannerErrProp ?? defaultDismissBannerErr;
  const releaseUpdateAvailable = releaseUpdateAvailableProp ?? storeReleaseUpdateAvailable;
  const reboundEvent = reboundEventProp !== undefined ? reboundEventProp : storeReboundEvent;
  const syncGeneration = syncGenerationProp ?? storeSyncGeneration;
  const externalOpenSession =
    externalOpenSessionProp !== undefined ? externalOpenSessionProp : storeCreatedSession;
  const onConsumeExternalOpenSession =
    onConsumeExternalOpenSessionProp ?? defaultConsumeExternalOpenSession;
  const tasksNeedsYouByMachine = tasksNeedsYouByMachineProp ?? storeTasksNeedsYouByMachine;
  const externalOpenTasksSeq = externalOpenTasksSeqProp ?? storeExternalOpenTasksSeq;
  const externalOpenCoworkersSeq = externalOpenCoworkersSeqProp ?? storeExternalOpenCoworkersSeq;
  const coworkersNeedsBossByMachine =
    coworkersNeedsBossByMachineProp ?? storeCoworkersNeedsBossByMachine;
  const workroomsByMachine = workroomsByMachineProp ?? storeWorkroomsByMachine;
  const workroomsSyncGenByMachine =
    workroomsSyncGenByMachineProp ?? storeWorkroomsSyncGenByMachine;

  const [manualProjectCtx, setManualProjectCtx] = useState<ActiveProjectContext | null>(null);
  const [coworkersCtxByTabId, setCoworkersCtxByTabId] = useState<
    Record<string, CoworkersContextSnapshot>
  >({});
  const [selectedMountByRoomId, setSelectedMountByRoomId] = useState<Record<string, string>>({});
  const [projectFilters, setProjectFilters] = useState<
    Record<string, { agentFilter: string; showAutomated: boolean }>
  >({});

  const activeMachine = useMemo(() => {
    if (machines.length === 0) return null;
    if (selectedMachineId) {
      const found = machines.find((m) => m.machine_id === selectedMachineId);
      if (found) return found;
    }
    return machines.find((m) => m.online) ?? machines[0];
  }, [machines, selectedMachineId]);
  const activeMachineId = activeMachine?.machine_id ?? null;
  const tourMachineRef = useRef<SectionTabMachineOptions | null>(null);
  tourMachineRef.current = activeMachine
    ? { machineId: activeMachine.machine_id, machineName: activeMachine.name }
    : null;

  const rightFileTreeResolvedRef = useRef<ResolvedRightFileTreeContext>({
    project: null,
    autoProject: null,
    source: null,
    autoSource: null,
    activeWorkroom: null,
    emptyReason: null,
  });

  const tabs = useDesktopWorkbenchTabs({
    machines,
    activeMachine,
    sessions,
    reboundEvent,
    externalOpenSession,
    onConsumeExternalOpenSession,
    externalOpenTasksSeq,
    externalOpenTasksMachineId:
      externalOpenTasksSeqProp !== undefined ? null : storeExternalOpenTasksMachineId,
    externalOpenCoworkersSeq,
    externalOpenCoworkersMachineId:
      externalOpenCoworkersSeqProp !== undefined ? null : storeExternalOpenCoworkersMachineId,
    workroomsByMachine,
    rightFileTreeResolvedRef,
  });
  const { wb, setWb, wbRef } = tabs;

  useDesktopWorkbenchTour(tourHandleRef, wbRef, setWb, tourMachineRef);

  const {
    centerAreaRef,
    draggingSplit,
    dragTab,
    dragGhost,
    dropIndicator,
    startTabDrag,
    endTabDrag,
    updateDropIndicator,
    isTabDragEvent,
    handleTabPointerDown,
    shouldSuppressTabClick,
    handleSashPointerDown,
    handleSashPointerMove,
    endSashDrag,
    handleSashLostPointerCapture,
    handleSashDoubleClick,
  } = useDesktopWorkbenchInteractions(setWb);

  const machineSessions = useMemo(
    () => (activeMachineId ? sessions.filter((s) => s.machine_id === activeMachineId) : []),
    [sessions, activeMachineId]
  );
  const pinnedSessions = useMemo(() => filterPinnedSessions(machineSessions), [machineSessions]);
  const unreadByMachine = useMemo(() => countUnreadByMachine(sessions), [sessions]);

  // Prune stale coworkers workspace snapshots for closed tabs or removed machines.
  useEffect(() => {
    const validTabIds = new Set<string>();
    for (const pane of wb.panes) {
      for (const tab of pane.tabs) {
        if (tab.kind === "coworkers") validTabIds.add(tab.id);
      }
    }
    const validMachineIds = new Set(machines.map((m) => m.machine_id));
    setCoworkersCtxByTabId((prev) => {
      let changed = false;
      const next: Record<string, CoworkersContextSnapshot> = {};
      for (const [tabId, snap] of Object.entries(prev)) {
        if (validTabIds.has(tabId) && validMachineIds.has(snap.machineId)) {
          next[tabId] = snap;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [wb.panes, machines]);

  const handleTabActiveWorkspaceChange = useCallback(
    (tabId: string, ctx: CoworkersContextSnapshot | null) => {
      setCoworkersCtxByTabId((prev) => {
        if (!ctx) {
          if (!(tabId in prev)) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        const existing = prev[tabId];
        if (
          existing &&
          existing.machineId === ctx.machineId &&
          existing.subView === ctx.subView &&
          existing.roomId === ctx.roomId &&
          existing.roomTitle === ctx.roomTitle &&
          existing.primaryMountId === ctx.primaryMountId &&
          existing.mounts === ctx.mounts
        ) {
          return prev;
        }
        return { ...prev, [tabId]: ctx };
      });
    },
    []
  );

  const coworkersCtx = useMemo(
    () => resolveCoworkersContextForWorkbench(wb, coworkersCtxByTabId),
    [wb, coworkersCtxByTabId]
  );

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

  useEffect(() => () => onTasksVisibleChange?.(false), [onTasksVisibleChange]);

  const activeTab = useMemo(() => getActiveTab(wb), [wb]);
  const focusedTabMachineId =
    (activeTab && "machineId" in activeTab && activeTab.machineId) || activeMachineId;

  const availableProjects = useMemo<ActiveProjectContext[]>(() => {
    if (!focusedTabMachineId) return [];
    const scopedSessions = sessions.filter((s) => s.machine_id === focusedTabMachineId);
    const groups = groupProjectsForMachine(scopedSessions, focusedTabMachineId, 1);
    const { active } = splitProjectsByActivity(groups);
    const source = active.length > 0 ? active : groups;
    return source.map((g) => ({
      machineId: g.machineId,
      projectId: g.projectId,
      projectName: g.projectName,
      projectPath: g.projectPath,
    }));
  }, [sessions, focusedTabMachineId]);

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
  rightFileTreeResolvedRef.current = rightFileTreeResolved;

  const rightFileTreeProject = rightFileTreeResolved.project;

  const focusContextKey = useMemo(
    () => computeWorkbenchFocusContextKey(wb, focusedTabMachineId, coworkersCtx),
    [wb, focusedTabMachineId, coworkersCtx]
  );
  const prevFocusContextKeyRef = useRef(focusContextKey);
  useEffect(() => {
    if (prevFocusContextKeyRef.current !== focusContextKey) {
      prevFocusContextKeyRef.current = focusContextKey;
      setManualProjectCtx(null);
    }
  }, [focusContextKey]);

  const activeSessionKey =
    activeTab?.kind === "session"
      ? `${activeTab.machineId}:${activeTab.agentType}:${activeTab.sessionId}`
      : null;
  const focusedProject =
    activeTab?.kind === "project"
      ? { machineId: activeTab.machineId, projectId: activeTab.projectId }
      : null;
  const activeFilePath = activeTab?.kind === "file" ? activeTab.filePath : null;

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
          projectName: mount.label || pathBaseName(effectivePath, "Workspace") || "Workspace",
        });
      }
      setWb((prev) => ({ ...focusWorkbenchPane(prev, paneId), rightSidebarOpen: true }));
    },
    [setWb]
  );

  const handleToggleFilesPanel = useCallback(
    (paneId: PaneId) => {
      setManualProjectCtx(null);
      setWb((prev) => ({
        ...focusWorkbenchPane(prev, paneId),
        rightSidebarOpen: !prev.rightSidebarOpen,
      }));
    },
    [setWb]
  );

  const handleChangeProjectFilter = useCallback(
    (filterKey: string, next: { agentFilter: string; showAutomated: boolean }) => {
      setProjectFilters((prev) => ({ ...prev, [filterKey]: next }));
    },
    []
  );

  const handleOpenSettingsDefault = useCallback(() => onOpenSettings?.(), [onOpenSettings]);
  const handleSelectSidebarSession = useCallback(
    (s: SessionSummary) => tabs.openSession(s, "active"),
    [tabs.openSession]
  );
  const handleSelectWorkroomMount = useCallback((roomId: string, mountId: string) => {
    setSelectedMountByRoomId((prev) =>
      prev[roomId] === mountId ? prev : { ...prev, [roomId]: mountId }
    );
    setManualProjectCtx(null);
  }, []);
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
  const handleReturnToAuto = useCallback(() => setManualProjectCtx(null), []);
  const handleOpenRightTreeFile = useCallback(
    (filePath: string, target: "active" | "side", opts?: { initialEditMode?: boolean }) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (proj) tabs.openFileInWorkbench(proj, filePath, target, undefined, opts);
    },
    [tabs.openFileInWorkbench]
  );
  const handleAttachRightTreeFile = useCallback(
    (filePath: string) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (proj) tabs.attachFileToVisibleSession(proj.machineId, proj.projectPath, filePath);
    },
    [tabs.attachFileToVisibleSession]
  );
  const handleOpenRightTreeDiff = useCallback(() => {
    const proj = rightFileTreeResolvedRef.current.project;
    if (proj) tabs.openDiffInWorkbench(proj, "side");
  }, [tabs.openDiffInWorkbench]);

  const canAttachRightTreeFile = Boolean(
    rightFileTreeProject &&
      tabs.findVisibleNativeSessionKey(
        rightFileTreeProject.machineId,
        rightFileTreeProject.projectPath
      )
  );
  const activeCoworkersMountId =
    wb.rightSidebarOpen && rightFileTreeResolved.source === "workroom"
      ? (rightFileTreeResolved.activeWorkroom?.selectedMountId ?? null)
      : null;
  const activeCoworkersMachineId =
    wb.rightSidebarOpen && rightFileTreeResolved.source === "workroom"
      ? (rightFileTreeResolved.activeWorkroom?.machineId ?? null)
      : null;

  const renderTabIcon = useCallback(
    (tab: WorkbenchTab) => renderWorkbenchTabIcon(tab, sessions),
    [sessions]
  );

  const isSplit = wb.panes.length === 2;
  const onlineCount = useMemo(() => machines.filter((m) => m.online).length, [machines]);

  return (
    <div className="h-dvh w-screen flex flex-col bg-canvas text-fg overflow-hidden">
      <DesktopWorkbenchHeader
        leftSidebarOpen={wb.leftSidebarOpen}
        onToggleLeftSidebar={tabs.handleToggleLeftSidebar}
        onlineCount={onlineCount}
        machines={machines}
        activeMachine={activeMachine}
        unreadByMachine={unreadByMachine}
        tasksNeedsYouByMachine={tasksNeedsYouByMachine}
        coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
        onSelectMachine={onSelectMachine}
        onToggleMode={onToggleMode}
        onOpenAddMachine={onOpenAddMachine}
        onRemovePeer={onRemovePeer}
        onOpenSettings={onOpenSettings ? handleOpenSettingsDefault : undefined}
        skillsNeedsUpdate={skillsNeedsUpdate}
        releaseUpdateAvailable={releaseUpdateAvailable}
        onOpenNewSession={onOpenNewSession}
        onOpenGuide={onOpenGuide}
        unlocked={unlocked}
        isDesktopLocal={isDesktopLocal}
        onToggleUnlock={onToggleUnlock}
        onLogout={onLogout}
      />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <DesktopSidebar
          machines={machines}
          sessions={machineSessions}
          actionableCount={actionableCount}
          section={
            activeTab &&
            (!("machineId" in activeTab) ||
              !activeTab.machineId ||
              activeTab.machineId === activeMachineId)
              ? activeTab.kind === "inbox"
                ? "inbox"
                : activeTab.kind === "tasks"
                  ? "tasks"
                  : activeTab.kind === "coworkers"
                    ? "coworkers"
                    : "workspace"
              : "workspace"
          }
          selectedMachineId={activeMachineId}
          expandedProjectIds={expandedProjectIds}
          focusedProject={focusedProject}
          activeSessionKey={activeSessionKey}
          collapsed={!wb.leftSidebarOpen}
          onOpenInbox={tabs.handleOpenInbox}
          onOpenTasks={tabs.handleOpenTasks}
          tasksNeedsYouCount={tasksNeedsYouCount}
          onOpenCoworkers={tabs.handleOpenCoworkers}
          coworkersNeedsBossCount={coworkersNeedsBossCount}
          onToggleExpandProject={onToggleExpandProject}
          onOpenProjectHistory={tabs.openProject}
          onSelectSession={handleSelectSidebarSession}
        />

        <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
          {bannerErr && (
            <div
              role="alert"
              className="shrink-0 px-3 py-2 border-b border-danger-line bg-danger-subtle"
            >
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

              const keptIds = tabs.keepAliveByPaneRef.current[pane.id] ?? [];
              const renderedTabs = keptIds
                .map((id) => pane.tabs.find((t) => t.id === id))
                .filter((t): t is WorkbenchTab => Boolean(t));
              if (currentTab && !renderedTabs.some((t) => t.id === currentTab.id)) {
                renderedTabs.push(currentTab);
              }

              const style: React.CSSProperties = isSplit
                ? { width: `${(idx === 0 ? wb.splitRatio : 1 - wb.splitRatio) * 100}%` }
                : { flex: 1 };

              return (
                <React.Fragment key={pane.id}>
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
                      onDropTab={tabs.handleDropTab}
                      onEndTabDrag={endTabDrag}
                      onTabPointerDown={handleTabPointerDown}
                      shouldSuppressTabClick={shouldSuppressTabClick}
                      onSelectTab={tabs.handleSelectTab}
                      onCloseTab={tabs.handleCloseTab}
                      onSplitRight={tabs.handleSplitRight}
                      onMoveTabToOtherPane={tabs.handleMoveTabToOtherPane}
                      onToggleRightSidebar={tabs.handleToggleRightSidebar}
                      dirtyTabIds={tabs.dirtyTabIds}
                    />

                    <DesktopWorkbenchPaneBody
                      pane={pane}
                      isSplit={isSplit}
                      renderedTabs={renderedTabs}
                      currentTab={currentTab}
                      dragTab={dragTab}
                      dropIndicator={dropIndicator}
                      isTabDragEvent={isTabDragEvent}
                      updateDropIndicator={updateDropIndicator}
                      endTabDrag={endTabDrag}
                      setWb={setWb}
                      client={client}
                      vault={vault}
                      machines={machines}
                      sessions={sessions}
                      machineSessions={machineSessions}
                      pinnedSessions={pinnedSessions}
                      fallbackSessions={tabs.fallbackSessions}
                      activeMachineId={activeMachineId}
                      activeSessionKey={activeSessionKey}
                      activeCoworkersMountId={activeCoworkersMountId}
                      activeCoworkersMachineId={activeCoworkersMachineId}
                      projectFilters={projectFilters}
                      pendingChatFile={tabs.pendingChatFile}
                      skillsNeedsUpdate={skillsNeedsUpdate}
                      syncGeneration={syncGeneration}
                      workroomsByMachine={workroomsByMachine}
                      workroomsSyncGenByMachine={workroomsSyncGenByMachine}
                      fetchWorkroomsShared={fetchWorkroomsShared}
                      onOpenSession={tabs.openSession}
                      onCloseTab={tabs.handleCloseTab}
                      onTogglePin={onTogglePin}
                      onDismissError={onDismissError}
                      onRequestUnlock={onRequestUnlock}
                      onSessionChanged={onSessionChanged}
                      onSessionRebound={onSessionRebound}
                      onSessionRenamed={tabs.handleSessionRenamed}
                      onOpenNewSession={onOpenNewSession}
                      onOpenSettings={onOpenSettings}
                      onTasksNeedsYouCountChange={onTasksNeedsYouCountChange}
                      onCoworkersNeedsBossCountChange={onCoworkersNeedsBossCountChange}
                      onBrowseWorkspace={handleBrowseWorkspace}
                      onActiveWorkspaceChange={handleTabActiveWorkspaceChange}
                      onOpenFileInWorkbench={tabs.openFileInWorkbench}
                      onOpenDiffInWorkbench={tabs.openDiffInWorkbench}
                      onFileTabDirtyChange={tabs.handleFileTabDirtyChange}
                      onToggleFilesPanel={handleToggleFilesPanel}
                      onChangeProjectFilter={handleChangeProjectFilter}
                      findVisibleNativeSessionKey={tabs.findVisibleNativeSessionKey}
                      onAttachFileToVisibleSession={tabs.attachFileToVisibleSession}
                      onConsumeExternalFile={tabs.handleConsumeExternalFile}
                      paneDropSplitLabel={t("workbench.paneDropSplit")}
                    />
                  </section>
                </React.Fragment>
              );
            })}
          </div>
        </div>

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
            onClose={tabs.handleCloseRightSidebar}
            onRequestUnlock={onRequestUnlock}
            onPathRenamed={tabs.handleRightTreePathRenamed}
            onPathDeleted={tabs.handleRightTreePathDeleted}
          />
        )}
      </div>

      {dragGhost && (
        <div
          data-testid="workbench-tab-drag-ghost"
          aria-hidden="true"
          style={{
            transform: `translate3d(${dragGhost.x + 12}px, ${dragGhost.y + 12}px, 0)`,
          }}
          className="pointer-events-none fixed left-0 top-0 z-50 max-w-[220px] truncate rounded-lg border border-accent-line bg-elevated/95 px-2.5 py-1 text-[11.5px] font-medium text-fg shadow-lg backdrop-blur-sm"
        >
          {dragGhost.label}
        </div>
      )}

      <ConfirmActionModal
        open={Boolean(tabs.pendingCloseDirtyTab)}
        title={t("files.editor.unsavedTitle")}
        description={t("files.editor.unsavedDesc", { path: tabs.pendingCloseDirtyTab?.filePath ?? "" })}
        confirmLabel={t("files.editor.unsavedDiscard")}
        cancelLabel={t("files.editor.unsavedKeepEditing")}
        tone="warning"
        onConfirm={tabs.confirmDiscardDirtyTab}
        onCancel={() => tabs.setPendingCloseDirtyTab(null)}
      />
    </div>
  );
}
