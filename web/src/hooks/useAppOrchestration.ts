import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  ActionGetMachineSkillsStatus,
  ActionSetMachineMode,
  type KnownPeerRecord,
  type MachineSkillsStatusResponse,
  type SessionSummary,
} from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";
import type { DesktopWorkbenchTourHandle } from "../components/DesktopWorkbench.js";
import {
  attachTourHashChangeListener,
  clearPendingTourHandoff,
  loadDashboardGuideSeenVersion,
  saveDashboardGuideSeenVersion,
  shouldAutoOpenDashboardGuide,
} from "../utils/onboardingGuideStorage.js";
import { hasFleetUpdateAvailable } from "../utils/systemUpdates.js";
import {
  clearAllRuntimeMemoryCaches,
  clearMachineRuntimeMemoryCaches,
  pruneRuntimeMemoryCaches,
} from "../cache/cacheLifecycle.js";
import {
  bootstrapDesktopTokenIfPresent,
  executeSessionTeardown,
  isDesktopLocalAuth,
  useAuthVaultStore,
  type AuthMeta,
} from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useNavigationStore } from "../stores/navigationStore.js";
import { useNotificationsStore } from "../stores/notificationsStore.js";
import { useUiModalStore, type SettingsSection } from "../stores/uiModalStore.js";
import { useAppNavigation } from "./useAppNavigation.js";
import { useBrowserNotifications } from "./useBrowserNotifications.js";
import { useFleetSync } from "./useFleetSync.js";
import { useTaskNotifications, type TaskApprovalToastItem } from "./useTaskNotifications.js";
import { useCoworkerNotifications } from "./useCoworkerNotifications.js";

export function useAppOrchestration(isDesktop: boolean) {
  const { t } = useTranslation();
  const client = useAuthVaultStore((s) => s.client);
  const remoteVault = useAuthVaultStore((s) => s.remoteVault);
  const vault = useAuthVaultStore((s) => s.vault);
  const authMeta = useAuthVaultStore((s) => s.authMeta);
  const checkedAuth = useAuthVaultStore((s) => s.checkedAuth);
  const showUnlock = useAuthVaultStore((s) => s.showUnlock);

  const settingsModalSection = useUiModalStore((s) => s.settingsModalSection);
  const newSessionDefaults = useUiModalStore((s) => s.newSessionDefaults);
  const enrollModal = useUiModalStore((s) => s.enrollModal);
  const addDeviceModalOpen = useUiModalStore((s) => s.addDeviceModalOpen);
  const pairThisDeviceModalOpen = useUiModalStore((s) => s.pairThisDeviceModalOpen);
  const guideOpen = useUiModalStore((s) => s.guideOpen);
  const guideDismissedInSession = useUiModalStore((s) => s.guideDismissedInSession);
  const pendingTourHandoff = useUiModalStore((s) => s.pendingTourHandoff);

  const isDesktopRef = useRef(isDesktop);
  isDesktopRef.current = isDesktop;
  const desktopTourHandleRef = useRef<DesktopWorkbenchTourHandle | null>(null);
  const mobileTourSnapshotRef = useRef<{
    section: "inbox" | "workspace" | "tasks" | "coworkers";
  } | null>(null);

  const fleetSync = useFleetSync({
    client,
    authenticated: Boolean(authMeta),
    onMachinesPruned: (validIds) => {
      useNotificationsStore.getState().pruneAllMachines(validIds);
      pruneRuntimeMemoryCaches(validIds);
      useNavigationStore.getState().pruneForValidMachines(validIds);
      useUiModalStore.getState().prunePendingWorkroomTarget(validIds);
    },
    onStreamMachineCaps: (machineId, caps) => {
      useNotificationsStore.getState().handlers.syncStreamNeedsYou?.(
        machineId,
        caps?.tasks_needs_you
      );
    },
    onTaskNeedsYouEvent: (machineId, frame) => {
      const h = useNotificationsStore.getState().handlers;
      if (machineId) h.scheduleMachineNeedsYouRefresh?.(machineId);
      h.handleLiveTaskNotification?.(frame);
    },
    onQueueCountUpdated: ({ machineId, agentType, sessionId, queuedPromptCount }) => {
      useNavigationStore.getState().patchFallbackSession((prev) =>
        prev.machine_id === machineId &&
        prev.agent_type === agentType &&
        prev.session_id === sessionId &&
        (prev.queued_prompt_count ?? 0) !== queuedPromptCount
          ? { ...prev, queued_prompt_count: queuedPromptCount }
          : prev
      );
    },
    onSessionReboundApplied: (oldKey, newKey, nextSummary) => {
      useNavigationStore.getState().applySessionRebound(oldKey, newKey, nextSummary);
    },
    onRefreshError: (message) => useUiModalStore.getState().setBannerErr(message),
    onPinError: (message) => useUiModalStore.getState().setBannerErr(message),
    onPinOptimistic: (session, pinned) => {
      useNavigationStore.getState().patchFallbackSession((prev) =>
        prev.machine_id === session.machine_id &&
        prev.agent_type === session.agent_type &&
        prev.session_id === session.session_id
          ? { ...prev, pinned }
          : prev
      );
    },
    onCleanupBeforeResync: () => {
      useNotificationsStore.getState().handlers.clearNeedsYouTimers?.();
    },
  });

  const {
    machines,
    sessionsByMachine,
    syncGeneration,
    refreshAll,
    togglePin,
    handleSessionChanged,
    handleSessionRebound,
    removeMachine,
    reset: resetFleetSync,
  } = fleetSync;

  const allSessions = useMemo(
    () => Object.values(sessionsByMachine).flat(),
    [sessionsByMachine]
  );

  const navigation = useAppNavigation({ isDesktop, machines, allSessions });
  const {
    activeMachine,
    activeMachineId,
    backFromSession,
    closeProject,
    openTasksForMachine,
    resetNavigationState,
    selectMachine,
    selectSession,
    setCoworkersMobileImmersive,
    setSection,
  } = navigation;

  const activeMachineIdRef = useRef(activeMachineId);
  activeMachineIdRef.current = activeMachineId;
  const hasMobileSessionRef = useRef(Boolean(navigation.syncedActiveSession));
  hasMobileSessionRef.current = Boolean(navigation.syncedActiveSession);

  const taskNotifications = useTaskNotifications({
    client,
    authenticated: Boolean(authMeta),
    activeMachineId,
    activeMachineOnline: Boolean(activeMachine?.online),
    syncGeneration,
    getMachineName: (mid) =>
      useFleetStore.getState().machines.find((m) => m.machine_id === mid)?.name,
    getToastContext: () => ({
      activeMachineId: activeMachineIdRef.current,
      isDesktop: isDesktopRef.current,
      mobileNavSection: useNavigationStore.getState().nav.section,
      hasMobileActiveSession: hasMobileSessionRef.current,
    }),
  });

  const onlineMachineIdsKey = machines
    .filter((m) => m.online)
    .map((m) => m.machine_id)
    .sort()
    .join("\0");
  const onlineMachineIds = useMemo(
    () => (onlineMachineIdsKey ? onlineMachineIdsKey.split("\0") : []),
    [onlineMachineIdsKey]
  );

  const coworkerNotifications = useCoworkerNotifications({
    client,
    authenticated: Boolean(authMeta),
    activeMachineId,
    activeMachineOnline: Boolean(activeMachine?.online),
    onlineMachineIds,
    syncGeneration,
  });

  useBrowserNotifications({
    client,
    authenticated: Boolean(authMeta),
    isDesktopRef,
    allSessions,
    tasksNeedsYouByMachine: taskNotifications.tasksNeedsYouByMachine,
    coworkersNeedsBossByMachine: coworkerNotifications.coworkersNeedsBossByMachine,
    selectMachine,
    selectSession,
    backFromSession,
    closeProject,
    setSection,
    openTasksForMachine,
  });

  useEffect(() => {
    useNotificationsStore
      .getState()
      .setTaskState(taskNotifications.tasksNeedsYouByMachine, taskNotifications.approvalToasts);
  }, [taskNotifications.tasksNeedsYouByMachine, taskNotifications.approvalToasts]);

  useEffect(() => {
    useNotificationsStore
      .getState()
      .setCoworkerState(
        coworkerNotifications.coworkersNeedsBossByMachine,
        coworkerNotifications.workroomsByMachine,
        coworkerNotifications.workroomsSyncGenByMachine
      );
  }, [
    coworkerNotifications.coworkersNeedsBossByMachine,
    coworkerNotifications.workroomsByMachine,
    coworkerNotifications.workroomsSyncGenByMachine,
  ]);

  const {
    pruneRemovedMachines: pruneTaskMachines,
    syncStreamNeedsYou,
    scheduleMachineNeedsYouRefresh,
    handleLiveTaskNotification,
    clearNeedsYouTimers,
    reset: resetTasks,
    handleTasksNeedsYouCountChange,
    dismissApprovalToast,
    setDesktopTasksVisible,
  } = taskNotifications;
  const {
    pruneRemovedMachines: pruneCoworkerMachines,
    reset: resetCoworkers,
    handleCoworkersNeedsBossCountChange,
    fetchWorkroomsShared,
  } = coworkerNotifications;

  // Register notification handlers in useLayoutEffect so they are active before useFleetSync's
  // useEffect begins streaming/WS subscriptions, and depend strictly on the 13 stable callbacks
  // (avoiding per-render churn) with identity-checked unmount cleanup for StrictMode safety.
  useLayoutEffect(() => {
    const registered = {
      pruneTaskMachines,
      pruneCoworkerMachines,
      syncStreamNeedsYou,
      scheduleMachineNeedsYouRefresh,
      handleLiveTaskNotification,
      clearNeedsYouTimers,
      resetTasks,
      resetCoworkers,
      handleTasksNeedsYouCountChange,
      dismissApprovalToast,
      setDesktopTasksVisible,
      handleCoworkersNeedsBossCountChange,
      fetchWorkroomsShared,
    };
    useNotificationsStore.getState().registerHandlers(registered);
    return () => {
      useNotificationsStore.getState().clearHandlers(registered);
    };
  }, [
    pruneTaskMachines,
    pruneCoworkerMachines,
    syncStreamNeedsYou,
    scheduleMachineNeedsYouRefresh,
    handleLiveTaskNotification,
    clearNeedsYouTimers,
    resetTasks,
    resetCoworkers,
    handleTasksNeedsYouCountChange,
    dismissApprovalToast,
    setDesktopTasksVisible,
    handleCoworkersNeedsBossCountChange,
    fetchWorkroomsShared,
  ]);

  const clearLocalSessionState = useCallback(() => {
    useUiModalStore.getState().resetModals();
    resetNavigationState();
    useFleetStore.getState().setReleaseUpdateAvailable(false);
    useAuthVaultStore.getState().resetAuthSession();
  }, [resetNavigationState]);

  const teardownSession = useCallback(
    async (opts: { callServerLogout: boolean; clearPersistedVault: boolean }) => {
      await executeSessionTeardown(
        {
          resetFleetSync,
          resetTaskNotifications: () => useNotificationsStore.getState().resetAllNotifications(),
          clearLocalSessionState,
          clearRuntimeCaches: clearAllRuntimeMemoryCaches,
          logout: () => client.logout(),
          clearCachedSnapshot: () => client.clearCachedSnapshot(),
          lockVault: (clearPersisted) => vault.lock(clearPersisted),
        },
        opts
      );
    },
    [client, vault, resetFleetSync, clearLocalSessionState]
  );

  useEffect(() => {
    const onUnauthorized = () => {
      void teardownSession({ callServerLogout: false, clearPersistedVault: false });
    };
    client.setOnUnauthorized(onUnauthorized);
    return () => client.setOnUnauthorized(undefined);
  }, [client, teardownSession]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await bootstrapDesktopTokenIfPresent(client);
        if (cancelled) return;
        const me = await client.me();
        if (cancelled) return;
        if (isDesktopLocalAuth(me)) {
          useAuthVaultStore.getState().activateDesktopLocal(me);
          return;
        }
        useAuthVaultStore.getState().setAuthMeta(me);
        if (me) {
          const loaded = await remoteVault.tryLoadPersisted(me.owner_pubkey).catch(() => false);
          if (!cancelled) useAuthVaultStore.getState().setUnlocked(loaded);
        }
      } catch {
        if (!cancelled) useAuthVaultStore.getState().setAuthMeta(null);
      } finally {
        if (!cancelled) useAuthVaultStore.getState().setCheckedAuth(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, remoteVault]);

  useEffect(() => {
    if (!authMeta || !activeMachineId || !activeMachine?.online) return;
    let cancelled = false;
    void client
      .rpc<MachineSkillsStatusResponse>(activeMachineId, ActionGetMachineSkillsStatus, {})
      .then((resp) => {
        if (cancelled || resp.error || !resp.payload) return;
        useFleetStore
          .getState()
          .setSkillNeedsUpdate(activeMachineId, Boolean(resp.payload.needs_update));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authMeta, client, activeMachineId, activeMachine?.online, syncGeneration]);

  useEffect(() => {
    if (!authMeta) {
      useFleetStore.getState().setReleaseUpdateAvailable(false);
      return;
    }
    let cancelled = false;
    let activeAbort: AbortController | null = null;
    const checkRelease = () => {
      activeAbort?.abort();
      const ctrl = new AbortController();
      activeAbort = ctrl;
      void client
        .getSystemUpdates("release", false, ctrl.signal)
        .then((resp) => {
          if (cancelled || ctrl.signal.aborted) return;
          useFleetStore.getState().setReleaseUpdateAvailable(hasFleetUpdateAvailable(resp));
        })
        .catch(() => {});
    };
    checkRelease();
    const timer = setInterval(checkRelease, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      activeAbort?.abort();
    };
  }, [authMeta, client]);

  const openSettings = useCallback(
    (section?: SettingsSection) => {
      if (section) {
        useUiModalStore.getState().setSettingsModal(section, true);
        return;
      }
      const { releaseUpdateAvailable, skillsNeedsUpdateByMachine } = useFleetStore.getState();
      const skillsNeedsUpdate = activeMachineId
        ? Boolean(skillsNeedsUpdateByMachine[activeMachineId])
        : false;
      if (releaseUpdateAvailable && (!activeMachine || !skillsNeedsUpdate)) {
        useUiModalStore.getState().setSettingsModal("system_updates", false);
        return;
      }
      useUiModalStore.getState().setSettingsModal("machine_skills", false);
    },
    [activeMachine, activeMachineId]
  );

  const handleMachineRevoked = useCallback(
    (revokedId: string) => {
      const remaining = useFleetStore
        .getState()
        .machines.filter((m) => m.machine_id !== revokedId);
      removeMachine(revokedId);
      clearMachineRuntimeMemoryCaches(revokedId);
      useNavigationStore.getState().pruneForRevokedMachine(revokedId, remaining);
      useUiModalStore.getState().clearPendingWorkroomTargetForMachine(revokedId);
      void refreshAll();
    },
    [removeMachine, refreshAll]
  );

  const beginTourSession = useCallback(() => {
    if (isDesktopRef.current) {
      desktopTourHandleRef.current?.beginTour();
    } else {
      if (!mobileTourSnapshotRef.current) {
        mobileTourSnapshotRef.current = {
          section: useNavigationStore.getState().nav.section,
        };
      }
      backFromSession();
      setCoworkersMobileImmersive(false);
      closeProject();
    }
    useUiModalStore.getState().setGuideOpen(true);
  }, [backFromSession, setCoworkersMobileImmersive, closeProject]);

  useEffect(() => {
    return attachTourHashChangeListener(() => {
      useUiModalStore.getState().setGuideDismissedInSession(false);
      useUiModalStore.getState().setPendingTourHandoff(true);
    });
  }, []);

  useEffect(() => {
    if (guideOpen) return;
    const shouldOpen = shouldAutoOpenDashboardGuide({
      checkedAuth,
      authenticated: Boolean(authMeta),
      showUnlock,
      settingsOpen: Boolean(settingsModalSection),
      newSessionOpen: Boolean(newSessionDefaults),
      enrollOpen: Boolean(enrollModal) || addDeviceModalOpen || pairThisDeviceModalOpen,
      dismissedInSession: guideDismissedInSession,
      seenVersion: loadDashboardGuideSeenVersion(),
      pendingTourHandoff,
      machineCount: machines.length,
    });
    if (shouldOpen) {
      if (pendingTourHandoff) {
        clearPendingTourHandoff();
        useUiModalStore.getState().setPendingTourHandoff(false);
      }
      beginTourSession();
    }
  }, [
    guideOpen,
    checkedAuth,
    authMeta,
    showUnlock,
    settingsModalSection,
    newSessionDefaults,
    enrollModal,
    addDeviceModalOpen,
    pairThisDeviceModalOpen,
    guideDismissedInSession,
    pendingTourHandoff,
    machines.length,
    beginTourSession,
  ]);

  const restoreTourView = useCallback(
    (opts?: { keepCurrentTab?: boolean; keepSnapshot?: boolean }) => {
      if (isDesktopRef.current) {
        desktopTourHandleRef.current?.restoreAfterTour(opts);
        return;
      }
      const snap = mobileTourSnapshotRef.current;
      if (!opts?.keepSnapshot) mobileTourSnapshotRef.current = null;
      if (!opts?.keepCurrentTab && snap) setSection(snap.section);
    },
    [setSection]
  );

  const finishOrSkipGuide = useCallback(
    (opts?: { keepCurrentTab?: boolean }) => {
      saveDashboardGuideSeenVersion();
      useUiModalStore.getState().setGuideDismissedInSession(true);
      useUiModalStore.getState().setGuideOpen(false);
      restoreTourView(opts);
    },
    [restoreTourView]
  );

  const handleTourShowView = useCallback(
    (view: "workspace" | "inbox" | "coworkers" | "tasks") => {
      if (isDesktopRef.current) {
        if (view === "inbox" || view === "coworkers" || view === "tasks") {
          desktopTourHandleRef.current?.showTab(view);
        } else {
          desktopTourHandleRef.current?.ensureSidebarExpanded();
        }
      } else {
        backFromSession();
        setCoworkersMobileImmersive(false);
        if (view === "workspace") closeProject();
        setSection(view);
      }
    },
    [backFromSession, setCoworkersMobileImmersive, closeProject, setSection]
  );

  const handleGuideStayInCoworkers = useCallback(() => {
    finishOrSkipGuide({ keepCurrentTab: true });
    if (isDesktopRef.current) {
      useUiModalStore.getState().bumpExternalOpenCoworkersSeq();
    } else {
      backFromSession();
      setSection("coworkers");
    }
  }, [finishOrSkipGuide, backFromSession, setSection]);

  const handleGuideStayInWorkflow = useCallback(() => {
    finishOrSkipGuide({ keepCurrentTab: true });
    if (isDesktopRef.current) {
      useUiModalStore.getState().bumpExternalOpenTasksSeq();
    } else {
      backFromSession();
      setSection("tasks");
    }
  }, [finishOrSkipGuide, backFromSession, setSection]);

  const handleViewToastTasks = useCallback(
    (toast: TaskApprovalToastItem) => {
      taskNotifications.dismissApprovalToast(toast.id);
      if (isDesktopRef.current) {
        selectMachine(toast.machineId);
        useUiModalStore.getState().bumpExternalOpenTasksSeq(toast.machineId);
      } else {
        openTasksForMachine(toast.machineId);
      }
    },
    [taskNotifications, selectMachine, openTasksForMachine]
  );

  const handleLoggedIn = useCallback(
    async (meta: AuthMeta) => {
      useUiModalStore.getState().setBannerErr("");
      useAuthVaultStore.getState().setAuthMeta(meta);
      if (isDesktopLocalAuth(meta)) {
        return;
      }
      const loaded = await remoteVault.tryLoadPersisted(meta.owner_pubkey).catch(() => false);
      useAuthVaultStore.getState().setUnlocked(loaded);
    },
    [remoteVault]
  );

  const handleLogout = useCallback(async () => {
    await teardownSession({ callServerLogout: true, clearPersistedVault: true });
  }, [teardownSession]);

  const toggleMachineMode = useCallback(
    async (machineId: string, nextMode: "control" | "readonly") => {
      if (!vault.isUnlocked()) {
        useAuthVaultStore.getState().setShowUnlock(true);
        return;
      }
      useUiModalStore.getState().setBannerErr("");
      try {
        const signed = await vault.signWriteEnvelope(machineId, "set_machine_mode", {
          mode: nextMode,
        });
        const resp = await client.rpc(machineId, ActionSetMachineMode, signed);
        if (resp.error) {
          useUiModalStore.getState().setBannerErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        await refreshAll();
      } catch (e) {
        useUiModalStore
          .getState()
          .setBannerErr(e instanceof Error ? e.message : t("app.failedSwitchMode"));
      }
    },
    [vault, client, refreshAll, t]
  );

  const handleTogglePin = useCallback(
    async (session: SessionSummary) => {
      useUiModalStore.getState().setBannerErr("");
      await togglePin(session);
    },
    [togglePin]
  );

  const handleDismissError = useCallback(
    async (session: SessionSummary): Promise<string | null> => {
      useUiModalStore.getState().setBannerErr("");
      const prevStatus = session.status;
      const prevLastError = session.last_error;
      const prevLastErrorAt = session.last_error_at;

      const matchesSession = (item: SessionSummary): boolean =>
        item.machine_id === session.machine_id &&
        item.agent_type === session.agent_type &&
        item.session_id === session.session_id;

      const patchTargetSession = (transform: (item: SessionSummary) => SessionSummary) => {
        useFleetStore.getState().setSessionsByMachine((prev) => {
          const list = prev[session.machine_id];
          if (!list) return prev;
          return {
            ...prev,
            [session.machine_id]: list.map((item) =>
              matchesSession(item) ? transform(item) : item
            ),
          };
        });
        useNavigationStore
          .getState()
          .patchFallbackSession((prev) => (matchesSession(prev) ? transform(prev) : prev));
      };

      patchTargetSession((item) =>
        item.status === "error"
          ? { ...item, status: "idle", last_error: undefined, last_error_at: undefined }
          : item
      );

      const revertOnError = (msg: string): string => {
        patchTargetSession((item) =>
          item.status === "idle"
            ? {
                ...item,
                status: prevStatus,
                last_error: prevLastError,
                last_error_at: prevLastErrorAt,
              }
            : item
        );
        useUiModalStore.getState().setBannerErr(msg);
        return msg;
      };

      try {
        const resp = await client.dismissError(
          session.machine_id,
          session.agent_type,
          session.session_id
        );
        if (resp.error) return revertOnError(`${resp.error.code}: ${resp.error.message}`);
        return null;
      } catch (e) {
        return revertOnError(e instanceof Error ? e.message : t("app.failedDismissError"));
      }
    },
    [client, t]
  );

  const openAddMachine = useCallback(async () => {
    useUiModalStore.getState().setBannerErr("");
    if (isDesktopLocalAuth(useAuthVaultStore.getState().authMeta)) {
      useUiModalStore.getState().setAddDeviceModalOpen(true);
      return;
    }
    try {
      const res = await client.createPairingToken();
      useUiModalStore.getState().setEnrollModal({
        command: res.enroll_command,
        fingerprint: res.owner_fingerprint,
        expiresAt: res.expires_at,
        token: res.token,
      });
    } catch (e) {
      useUiModalStore
        .getState()
        .setBannerErr(e instanceof Error ? e.message : t("app.failedPairingToken"));
    }
  }, [client, t]);

  const handlePeerPaired = useCallback(
    async (peer: KnownPeerRecord) => {
      await refreshAll();
      if (peer.machine_id) {
        selectMachine(peer.machine_id);
      }
    },
    [refreshAll, selectMachine]
  );

  const handleRemovePeer = useCallback(
    async (machineId: string) => {
      await client.removePeer(machineId);
      handleMachineRevoked(machineId);
    },
    [client, handleMachineRevoked]
  );

  return {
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
  };
}
