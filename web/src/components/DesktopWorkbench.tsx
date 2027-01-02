import React, { useCallback, useEffect, useMemo, useRef } from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { DesktopSidebar } from "./DesktopSidebar.js";
import { DesktopWorkbenchHeader } from "./DesktopWorkbenchHeader.js";
import { DesktopWorkbenchPanes } from "./DesktopWorkbenchPanes.js";
import { RightFileTreeSidebar } from "./RightFileTreeSidebar.js";
import type { SettingsSection } from "./SettingsModal.js";
import { useTranslation } from "../i18n/index.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useNotificationsStore } from "../stores/notificationsStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import { countUnreadByMachine, filterPinnedSessions } from "../views/sorting.js";
import type { ResolvedRightFileTreeContext } from "../workbench/types.js";
import { useDesktopWorkbenchFileTree } from "../workbench/useDesktopWorkbenchFileTree.js";
import { useDesktopWorkbenchTabs } from "../workbench/useDesktopWorkbenchTabs.js";
import {
  useDesktopWorkbenchTour,
  type DesktopWorkbenchTourHandle,
} from "../workbench/useDesktopWorkbenchTour.js";
import { getActiveTab, type SectionTabMachineOptions } from "../workbench/workbenchState.js";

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

export function DesktopWorkbench(props: Props) {
  const {
    client,
    vault,
    sessions,
    actionableCount,
    selectedMachineId,
    expandedProjectIds,
    onSelectMachine,
    onToggleExpandProject,
    onTogglePin,
    onDismissError,
    onToggleMode,
    onOpenAddMachine,
    onRemovePeer,
    onOpenSettings,
    skillsNeedsUpdate = false,
    onOpenNewSession,
    onOpenGuide,
    onToggleUnlock,
    onRequestUnlock,
    onLogout,
    onSessionChanged,
    onSessionRebound,
    tasksNeedsYouCount,
    onTasksNeedsYouCountChange,
    onTasksVisibleChange,
    coworkersNeedsBossCount = 0,
    onCoworkersNeedsBossCountChange,
    fetchWorkroomsShared,
    tourHandleRef,
  } = props;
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

  const machines = props.machines ?? storeMachines;
  const unlocked = props.unlocked ?? storeUnlocked;
  const isDesktopLocal = props.isDesktopLocal ?? storeIsDesktopLocal;
  const bannerErr = props.bannerErr ?? storeBannerErr;
  const onDismissBannerErr = props.onDismissBannerErr ?? defaultDismissBannerErr;
  const releaseUpdateAvailable = props.releaseUpdateAvailable ?? storeReleaseUpdateAvailable;
  const reboundEvent =
    props.reboundEvent !== undefined ? props.reboundEvent : storeReboundEvent;
  const syncGeneration = props.syncGeneration ?? storeSyncGeneration;
  const externalOpenSession =
    props.externalOpenSession !== undefined ? props.externalOpenSession : storeCreatedSession;
  const onConsumeExternalOpenSession =
    props.onConsumeExternalOpenSession ?? defaultConsumeExternalOpenSession;
  const tasksNeedsYouByMachine = props.tasksNeedsYouByMachine ?? storeTasksNeedsYouByMachine;
  const externalOpenTasksSeq = props.externalOpenTasksSeq ?? storeExternalOpenTasksSeq;
  const externalOpenCoworkersSeq =
    props.externalOpenCoworkersSeq ?? storeExternalOpenCoworkersSeq;
  const coworkersNeedsBossByMachine =
    props.coworkersNeedsBossByMachine ?? storeCoworkersNeedsBossByMachine;
  const workroomsByMachine = props.workroomsByMachine ?? storeWorkroomsByMachine;
  const workroomsSyncGenByMachine =
    props.workroomsSyncGenByMachine ?? storeWorkroomsSyncGenByMachine;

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
      props.externalOpenTasksSeq !== undefined ? null : storeExternalOpenTasksMachineId,
    externalOpenCoworkersSeq,
    externalOpenCoworkersMachineId:
      props.externalOpenCoworkersSeq !== undefined ? null : storeExternalOpenCoworkersMachineId,
    workroomsByMachine,
    rightFileTreeResolvedRef,
  });
  const { wb, setWb, wbRef } = tabs;

  useDesktopWorkbenchTour(tourHandleRef, wbRef, setWb, tourMachineRef);

  const machineSessions = useMemo(
    () => (activeMachineId ? sessions.filter((s) => s.machine_id === activeMachineId) : []),
    [sessions, activeMachineId]
  );
  const pinnedSessions = useMemo(() => filterPinnedSessions(machineSessions), [machineSessions]);
  const unreadByMachine = useMemo(() => countUnreadByMachine(sessions), [sessions]);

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

  const fileTree = useDesktopWorkbenchFileTree({
    wb,
    setWb,
    machines,
    sessions,
    focusedTabMachineId,
    workroomsByMachine,
    rightFileTreeResolvedRef,
    openFileInWorkbench: tabs.openFileInWorkbench,
    attachFileToVisibleSession: tabs.attachFileToVisibleSession,
    openDiffInWorkbench: tabs.openDiffInWorkbench,
    findVisibleNativeSessionKey: tabs.findVisibleNativeSessionKey,
  });

  const activeSessionKey =
    activeTab?.kind === "session"
      ? `${activeTab.machineId}:${activeTab.agentType}:${activeTab.sessionId}`
      : null;
  const focusedProject =
    activeTab?.kind === "project"
      ? { machineId: activeTab.machineId, projectId: activeTab.projectId }
      : null;
  const activeFilePath = activeTab?.kind === "file" ? activeTab.filePath : null;

  const handleOpenSettingsDefault = useCallback(() => onOpenSettings?.(), [onOpenSettings]);
  const handleSelectSidebarSession = useCallback(
    (s: SessionSummary) => tabs.openSession(s, "active"),
    [tabs.openSession]
  );

  const onlineCount = useMemo(() => machines.filter((m) => m.online).length, [machines]);
  const sidebarSection =
    activeTab &&
    (!("machineId" in activeTab) || !activeTab.machineId || activeTab.machineId === activeMachineId)
      ? activeTab.kind === "inbox" ||
        activeTab.kind === "tasks" ||
        activeTab.kind === "coworkers"
        ? activeTab.kind
        : "workspace"
      : "workspace";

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
          section={sidebarSection}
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

          <DesktopWorkbenchPanes
            tabs={tabs}
            client={client}
            vault={vault}
            machines={machines}
            sessions={sessions}
            machineSessions={machineSessions}
            pinnedSessions={pinnedSessions}
            activeMachineId={activeMachineId}
            activeSessionKey={activeSessionKey}
            activeCoworkersMountId={fileTree.activeCoworkersMountId}
            activeCoworkersMachineId={fileTree.activeCoworkersMachineId}
            skillsNeedsUpdate={skillsNeedsUpdate}
            syncGeneration={syncGeneration}
            workroomsByMachine={workroomsByMachine}
            workroomsSyncGenByMachine={workroomsSyncGenByMachine}
            fetchWorkroomsShared={fetchWorkroomsShared}
            onTogglePin={onTogglePin}
            onDismissError={onDismissError}
            onRequestUnlock={onRequestUnlock}
            onSessionChanged={onSessionChanged}
            onSessionRebound={onSessionRebound}
            onOpenNewSession={onOpenNewSession}
            onOpenSettings={onOpenSettings}
            onTasksNeedsYouCountChange={onTasksNeedsYouCountChange}
            onCoworkersNeedsBossCountChange={onCoworkersNeedsBossCountChange}
            onBrowseWorkspace={fileTree.handleBrowseWorkspace}
            onActiveWorkspaceChange={fileTree.handleTabActiveWorkspaceChange}
            onToggleFilesPanel={fileTree.handleToggleFilesPanel}
          />
        </div>

        {wb.rightSidebarOpen && (
          <RightFileTreeSidebar
            client={client}
            vault={vault}
            machines={machines}
            resolvedContext={fileTree.rightFileTreeResolved}
            availableProjects={fileTree.availableProjects}
            selectedFilePath={activeFilePath}
            onSelectWorkroomMount={fileTree.handleSelectWorkroomMount}
            onSelectProject={fileTree.handleSelectRightTreeProject}
            onReturnToAuto={fileTree.handleReturnToAuto}
            onOpenFile={fileTree.handleOpenRightTreeFile}
            onAttachFile={
              fileTree.canAttachRightTreeFile ? fileTree.handleAttachRightTreeFile : undefined
            }
            onOpenDiff={fileTree.handleOpenRightTreeDiff}
            onClose={tabs.handleCloseRightSidebar}
            onRequestUnlock={onRequestUnlock}
            onPathRenamed={tabs.handleRightTreePathRenamed}
            onPathDeleted={tabs.handleRightTreePathDeleted}
          />
        )}
      </div>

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
