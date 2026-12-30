import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "./i18n/index.js";
import { LoginView } from "./components/LoginView.js";
import { VaultUnlockModal } from "./components/VaultUnlockModal.js";
import { NewSessionModal } from "./components/NewSessionModal.js";
import { DesktopWorkbench } from "./components/DesktopWorkbench.js";
import { MobileAppShell } from "./components/MobileAppShell.js";
import {
  MOBILE_BACK_PRIORITY,
  MobileBackStackProvider,
  useMobileBackLayer,
} from "./components/mobile/MobileBackStackContext.js";
import { TaskApprovalToast } from "./components/TaskApprovalToast.js";
import { DesktopDeviceModalsHost } from "./components/desktop/DesktopDeviceModalsHost.js";
import { DashboardSpotlightTour } from "./components/tour/DashboardSpotlightTour.js";
import { useAppOrchestration } from "./hooks/useAppOrchestration.js";
import { useAuthVaultStore } from "./stores/authVaultStore.js";
import { useFleetStore } from "./stores/fleetStore.js";
import { useNotificationsStore } from "./stores/notificationsStore.js";
import { useUiModalStore } from "./stores/uiModalStore.js";
import {
  countUnreadByMachine,
  filterActionableInbox,
  filterPinnedSessions,
} from "./views/sorting.js";

export { executeSessionTeardown } from "./stores/authVaultStore.js";

const LazySettingsModal = React.lazy(() =>
  import("./components/SettingsModal.js").then((m) => ({ default: m.SettingsModal }))
);

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : false
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const update = () => setIsDesktop(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  return isDesktop;
}

export function App() {
  const isDesktop = useIsDesktop();
  return (
    <MobileBackStackProvider enabled={!isDesktop}>
      <AppContent isDesktop={isDesktop} />
    </MobileBackStackProvider>
  );
}

function AppContent({ isDesktop }: { isDesktop: boolean }) {
  const { t } = useTranslation();
  const client = useAuthVaultStore((s) => s.client);
  const remoteVault = useAuthVaultStore((s) => s.remoteVault);
  const vault = useAuthVaultStore((s) => s.vault);
  const authMeta = useAuthVaultStore((s) => s.authMeta);
  const isDesktopLocal = authMeta?.auth_mode === "desktop_local";
  const checkedAuth = useAuthVaultStore((s) => s.checkedAuth);
  const showUnlock = useAuthVaultStore((s) => s.showUnlock);
  const toggleUnlock = useAuthVaultStore((s) => s.toggleUnlock);

  const machines = useFleetStore((s) => s.machines);
  const sessionsByMachine = useFleetStore((s) => s.sessionsByMachine);
  const skillsNeedsUpdateByMachine = useFleetStore((s) => s.skillsNeedsUpdateByMachine);

  const approvalToasts = useNotificationsStore((s) => s.approvalToasts);
  const tasksNeedsYouByMachine = useNotificationsStore((s) => s.tasksNeedsYouByMachine);
  const coworkersNeedsBossByMachine = useNotificationsStore((s) => s.coworkersNeedsBossByMachine);
  const workroomsByMachine = useNotificationsStore((s) => s.workroomsByMachine);
  const workroomsSyncGenByMachine = useNotificationsStore((s) => s.workroomsSyncGenByMachine);

  const settingsModalSection = useUiModalStore((s) => s.settingsModalSection);
  const settingsModalExplicit = useUiModalStore((s) => s.settingsModalExplicit);
  const newSessionDefaults = useUiModalStore((s) => s.newSessionDefaults);
  const enrollModal = useUiModalStore((s) => s.enrollModal);
  const addDeviceModalOpen = useUiModalStore((s) => s.addDeviceModalOpen);
  const pairThisDeviceModalOpen = useUiModalStore((s) => s.pairThisDeviceModalOpen);
  const guideOpen = useUiModalStore((s) => s.guideOpen);

  const {
    allSessions,
    navigation,
    desktopTourHandleRef,
    refreshAll,
    handleSessionChanged,
    handleSessionRebound,
    openSettings,
    handleMachineRevoked,
    beginTourSession,
    restoreTourView,
    finishOrSkipGuide,
    handleTourShowView,
    handleGuideStayInCoworkers,
    handleGuideStayInWorkflow,
    handleViewToastTasks,
    handleLoggedIn,
    handleLogout,
    toggleMachineMode,
    handleTogglePin,
    handleDismissError,
    openAddMachine,
    handlePeerPaired,
    handleRemovePeer,
    taskNotifications,
    coworkerNotifications,
  } = useAppOrchestration(isDesktop);

  const { activeMachine, activeMachineId, nav, selectSession } = navigation;

  const machineSessions = useMemo(
    () => (activeMachineId ? (sessionsByMachine[activeMachineId] ?? []) : []),
    [sessionsByMachine, activeMachineId]
  );
  const unreadByMachine = useMemo(() => countUnreadByMachine(allSessions), [allSessions]);
  const actionableCount = useMemo(
    () => filterActionableInbox(machineSessions).length,
    [machineSessions]
  );
  const pinnedSessions = useMemo(
    () => filterPinnedSessions(machineSessions),
    [machineSessions]
  );

  const activeMachineSkillsNeedsUpdate = activeMachineId
    ? Boolean(skillsNeedsUpdateByMachine[activeMachineId])
    : false;
  const activeTasksNeedsYouCount = activeMachineId
    ? (tasksNeedsYouByMachine[activeMachineId] ?? 0)
    : 0;
  const activeCoworkersNeedsBossCount = activeMachineId
    ? (coworkersNeedsBossByMachine[activeMachineId] ?? 0)
    : 0;

  const handleActiveTasksNeedsYouCountChange = useCallback(
    (count: number) => {
      if (activeMachineId) {
        taskNotifications.handleTasksNeedsYouCountChange(activeMachineId, count);
      }
    },
    [activeMachineId, taskNotifications]
  );

  const closeNewSessionModal = useCallback(
    () => useUiModalStore.getState().setNewSessionDefaults(null),
    []
  );
  const closeUnlockModal = useCallback(
    () => useAuthVaultStore.getState().setShowUnlock(false),
    []
  );
  const closeEnrollModal = useCallback(
    () => useUiModalStore.getState().setEnrollModal(null),
    []
  );
  const closeAddDeviceModal = useCallback(
    () => useUiModalStore.getState().setAddDeviceModalOpen(false),
    []
  );
  const closePairThisDeviceModal = useCallback(
    () => useUiModalStore.getState().setPairThisDeviceModalOpen(false),
    []
  );

  useMobileBackLayer({
    id: "app:new-session-modal",
    active: !isDesktop && Boolean(newSessionDefaults),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeNewSessionModal,
  });

  useMobileBackLayer({
    id: "app:vault-unlock-modal",
    active: !isDesktop && showUnlock && !isDesktopLocal,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: closeUnlockModal,
  });

  useMobileBackLayer({
    id: "app:enroll-machine-modal",
    active: !isDesktop && Boolean(enrollModal),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeEnrollModal,
  });

  if (!checkedAuth) {
    return (
      <div className="h-dvh flex items-center justify-center bg-canvas text-xs text-fg-muted">
        {t("common.loading")}
      </div>
    );
  }
  if (!authMeta) {
    return <LoginView client={client} onLoggedIn={(m) => void handleLoggedIn(m)} />;
  }

  return (
    <>
      {isDesktop ? (
        <DesktopWorkbench
          client={client}
          vault={vault}
          sessions={allSessions}
          actionableCount={actionableCount}
          selectedMachineId={activeMachineId}
          expandedProjectIds={nav.expandedProjectIds}
          onSelectMachine={navigation.selectMachine}
          onToggleExpandProject={navigation.toggleExpandProject}
          onTogglePin={(s) => void handleTogglePin(s)}
          onDismissError={handleDismissError}
          onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
          onOpenAddMachine={() => void openAddMachine()}
          onRemovePeer={handleRemovePeer}
          onOpenSettings={openSettings}
          skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
          onOpenNewSession={(opts) => useUiModalStore.getState().setNewSessionDefaults(opts ?? {})}
          onOpenGuide={beginTourSession}
          onToggleUnlock={toggleUnlock}
          onRequestUnlock={() => useAuthVaultStore.getState().setShowUnlock(true)}
          onLogout={() => void handleLogout()}
          onSessionChanged={handleSessionChanged}
          onSessionRebound={handleSessionRebound}
          tasksNeedsYouCount={activeTasksNeedsYouCount}
          onTasksNeedsYouCountChange={taskNotifications.handleTasksNeedsYouCountChange}
          onTasksVisibleChange={taskNotifications.setDesktopTasksVisible}
          coworkersNeedsBossCount={activeCoworkersNeedsBossCount}
          onCoworkersNeedsBossCountChange={
            coworkerNotifications.handleCoworkersNeedsBossCountChange
          }
          fetchWorkroomsShared={coworkerNotifications.fetchWorkroomsShared}
          tourHandleRef={desktopTourHandleRef}
        />
      ) : (
        <MobileAppShell
          client={client}
          vault={vault}
          activeMachine={activeMachine}
          activeMachineId={activeMachineId}
          focusedMachine={navigation.focusedMachine}
          allSessions={allSessions}
          machineSessions={machineSessions}
          pinnedSessions={pinnedSessions}
          unreadByMachine={unreadByMachine}
          actionableCount={actionableCount}
          activeTasksNeedsYouCount={activeTasksNeedsYouCount}
          activeCoworkersNeedsBossCount={activeCoworkersNeedsBossCount}
          activeMachineSharedWorkrooms={
            activeMachineId ? workroomsByMachine[activeMachineId] : undefined
          }
          activeMachineSharedWorkroomsSyncGen={
            activeMachineId ? workroomsSyncGenByMachine[activeMachineId] : undefined
          }
          fetchWorkroomsShared={coworkerNotifications.fetchWorkroomsShared}
          syncedActiveSession={navigation.syncedActiveSession}
          mainScrollRef={navigation.mainScrollRef}
          skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
          onSelectMachine={navigation.selectMachine}
          onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
          onOpenAddMachine={() => void openAddMachine()}
          onRemovePeer={handleRemovePeer}
          onOpenSettings={openSettings}
          onOpenGuide={beginTourSession}
          onToggleUnlock={toggleUnlock}
          onRequestUnlock={() => useAuthVaultStore.getState().setShowUnlock(true)}
          onLogout={() => void handleLogout()}
          onSelectSection={navigation.setSection}
          onToggleExpandProject={navigation.toggleExpandProject}
          onOpenProjectHistory={navigation.openProject}
          onCloseProject={navigation.closeProject}
          onChangeAgentFilter={navigation.setAgentFilter}
          onToggleShowAutomated={navigation.toggleShowAutomated}
          onSelectSession={selectSession}
          onBackFromSession={navigation.backFromSession}
          onTogglePin={(s) => void handleTogglePin(s)}
          onDismissError={handleDismissError}
          onOpenNewSession={(opts) => useUiModalStore.getState().setNewSessionDefaults(opts ?? {})}
          onSessionChanged={handleSessionChanged}
          onSessionRebound={handleSessionRebound}
          onSessionRenamed={navigation.applySessionRenamed}
          onActiveTasksNeedsYouCountChange={handleActiveTasksNeedsYouCountChange}
          onCoworkersNeedsBossCountChange={
            coworkerNotifications.handleCoworkersNeedsBossCountChange
          }
        />
      )}

      <TaskApprovalToast
        toasts={approvalToasts}
        onViewTasks={handleViewToastTasks}
        onDismiss={taskNotifications.dismissApprovalToast}
      />

      {newSessionDefaults && (
        <NewSessionModal
          client={client}
          vault={vault}
          machines={machines}
          sessions={allSessions}
          defaultMachineId={newSessionDefaults.machineId ?? activeMachineId ?? undefined}
          defaultProjectPath={newSessionDefaults.projectPath}
          defaultAgent={newSessionDefaults.agent}
          onClose={closeNewSessionModal}
          onRequestUnlock={() => useAuthVaultStore.getState().setShowUnlock(true)}
          onCreated={(created) => {
            useUiModalStore.getState().setNewSessionDefaults(null);
            handleSessionChanged();
            if (created && created.session_id) {
              if (isDesktop) {
                useUiModalStore.getState().setCreatedSessionForDesktop(created);
              } else {
                selectSession(created, nav.focusedProject ? "project" : "workspace");
              }
            }
          }}
        />
      )}

      {settingsModalSection && (
        <React.Suspense fallback={null}>
          <LazySettingsModal
            activeMachine={activeMachine}
            sessions={allSessions}
            initialSection={settingsModalSection}
            initialMobileView={settingsModalExplicit ? "detail" : "index"}
            skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
            onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
            onRequestUnlock={() => useAuthVaultStore.getState().setShowUnlock(true)}
            onSkillsStatusUpdated={(machineId, st) =>
              useFleetStore.getState().setSkillNeedsUpdate(machineId, Boolean(st.needs_update))
            }
            onMachineRevoked={handleMachineRevoked}
            onReleaseStatusChange={(avail) =>
              useFleetStore.getState().setReleaseUpdateAvailable(avail)
            }
            onFleetUpdated={() => void refreshAll()}
            onClose={() => useUiModalStore.getState().setSettingsModal(null)}
          />
        </React.Suspense>
      )}

      {showUnlock && !isDesktopLocal && (
        <VaultUnlockModal
          vault={remoteVault}
          vaultSalt={authMeta.vault_salt}
          ownerPubKey={authMeta.owner_pubkey}
          onUnlocked={() => {
            useAuthVaultStore.getState().setUnlocked(true);
            useAuthVaultStore.getState().setShowUnlock(false);
          }}
          onClose={closeUnlockModal}
        />
      )}

      <DesktopDeviceModalsHost
        client={client}
        isDesktop={isDesktop}
        isDesktopLocal={isDesktopLocal}
        enrollModal={enrollModal}
        addDeviceOpen={addDeviceModalOpen}
        pairThisDeviceOpen={pairThisDeviceModalOpen}
        onCloseEnroll={closeEnrollModal}
        onCloseAddDevice={closeAddDeviceModal}
        onClosePairThisDevice={closePairThisDeviceModal}
        onPeerPaired={handlePeerPaired}
      />

      {guideOpen && (
        <DashboardSpotlightTour
          isDesktop={isDesktop}
          canCreateSession={Boolean(activeMachine?.online)}
          onEnsureSidebarExpanded={() => desktopTourHandleRef.current?.ensureSidebarExpanded()}
          onShowView={handleTourShowView}
          onRestoreView={() => restoreTourView({ keepSnapshot: true })}
          onComplete={() => finishOrSkipGuide()}
          onSkip={() => finishOrSkipGuide()}
          onStayInCoworkers={handleGuideStayInCoworkers}
          onStayInWorkflow={handleGuideStayInWorkflow}
          onOpenSettingsSkills={() => {
            finishOrSkipGuide();
            useUiModalStore.getState().setSettingsModal("machine_skills", true);
          }}
          onOpenNewSession={() => {
            finishOrSkipGuide();
            if (activeMachine?.online) {
              useUiModalStore
                .getState()
                .setNewSessionDefaults({ machineId: activeMachine.machine_id });
            }
          }}
        />
      )}
    </>
  );
}
