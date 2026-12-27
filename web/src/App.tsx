import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionGetMachineSkillsStatus,
  ActionSetMachineMode,
  HydraClient,
  VaultKeyManager,
  type MachineSkillsStatusResponse,
  type SessionSummary,
} from "@hydra/protocol";
import { useTranslation } from "./i18n/index.js";
import { LoginView } from "./components/LoginView.js";
import { VaultUnlockModal } from "./components/VaultUnlockModal.js";
import { NewSessionModal } from "./components/NewSessionModal.js";
import type { SettingsSection } from "./components/SettingsModal.js";
import {
  DesktopWorkbench,
  type DesktopWorkbenchTourHandle,
} from "./components/DesktopWorkbench.js";
import { MobileAppShell } from "./components/MobileAppShell.js";
import {
  MOBILE_BACK_PRIORITY,
  MobileBackStackProvider,
  useMobileBackLayer,
} from "./components/mobile/MobileBackStackContext.js";
import { TaskApprovalToast, type TaskApprovalToastItem } from "./components/TaskApprovalToast.js";
import { EnrollMachineModal, type EnrollModalState } from "./components/EnrollMachineModal.js";
import { DashboardSpotlightTour } from "./components/tour/DashboardSpotlightTour.js";
import {
  attachTourHashChangeListener,
  capturePendingTourHandoffFromLocation,
  clearPendingTourHandoff,
  loadDashboardGuideSeenVersion,
  saveDashboardGuideSeenVersion,
  shouldAutoOpenDashboardGuide,
} from "./utils/onboardingGuideStorage.js";
import { useAppNavigation, type UseAppNavigationResult } from "./hooks/useAppNavigation.js";
import { useFleetSync } from "./hooks/useFleetSync.js";
import {
  useTaskNotifications,
  type UseTaskNotificationsResult,
} from "./hooks/useTaskNotifications.js";
import {
  useCoworkerNotifications,
  type UseCoworkerNotificationsResult,
} from "./hooks/useCoworkerNotifications.js";
import { hasFleetUpdateAvailable } from "./utils/systemUpdates.js";
import {
  clearAllRuntimeMemoryCaches,
  clearMachineRuntimeMemoryCaches,
  pruneRuntimeMemoryCaches,
} from "./cache/memoryCache.js";
import {
  countUnreadByMachine,
  filterActionableInbox,
  filterPinnedSessions,
} from "./views/sorting.js";

const LazySettingsModal = React.lazy(() =>
  import("./components/SettingsModal.js").then((m) => ({ default: m.SettingsModal }))
);

interface NewSessionDefaults {
  machineId?: string;
  projectPath?: string;
  agent?: string;
}

export interface SessionTeardownDeps {
  resetFleetSync: () => void;
  resetTaskNotifications: () => void;
  clearLocalSessionState: () => void;
  clearRuntimeCaches?: () => void;
  logout: () => Promise<void>;
  clearCachedSnapshot: () => Promise<void>;
  lockVault: (clearPersisted: boolean) => Promise<void>;
}

export async function executeSessionTeardown(
  deps: SessionTeardownDeps,
  opts: { callServerLogout: boolean; clearPersistedVault: boolean }
): Promise<void> {
  const clearCaches = deps.clearRuntimeCaches ?? clearAllRuntimeMemoryCaches;
  clearCaches();
  deps.resetFleetSync();
  deps.resetTaskNotifications();
  if (opts.callServerLogout) {
    try {
      await deps.logout();
    } catch {
      // proceed with local lock & logout
    }
    await deps.clearCachedSnapshot().catch(() => {});
    await deps.lockVault(opts.clearPersistedVault).catch(() => {});
    clearCaches();
    deps.resetFleetSync();
    deps.resetTaskNotifications();
  } else {
    void deps.clearCachedSnapshot().catch(() => {});
    void deps.lockVault(opts.clearPersistedVault).catch(() => {});
  }
  deps.clearLocalSessionState();
}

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
  const client = useMemo(() => new HydraClient(), []);
  const vault = useMemo(() => new VaultKeyManager(), []);

  const [authMeta, setAuthMeta] = useState<{ vault_salt: string; owner_pubkey: string } | null>(
    null
  );
  const [checkedAuth, setCheckedAuth] = useState(false);
  const [unlocked, setUnlocked] = useState(false);
  const [showUnlock, setShowUnlock] = useState(false);
  const [settingsModalSection, setSettingsModalSection] = useState<SettingsSection | null>(null);
  const [settingsModalExplicit, setSettingsModalExplicit] = useState(false);
  const [releaseUpdateAvailable, setReleaseUpdateAvailable] = useState(false);
  const [skillsNeedsUpdateByMachine, setSkillsNeedsUpdateByMachine] = useState<
    Record<string, boolean>
  >({});
  const [enrollModal, setEnrollModal] = useState<EnrollModalState | null>(null);
  const [newSessionDefaults, setNewSessionDefaults] = useState<NewSessionDefaults | null>(null);
  const [createdSessionForDesktop, setCreatedSessionForDesktop] = useState<SessionSummary | null>(
    null
  );
  const [bannerErr, setBannerErr] = useState("");
  const [externalOpenTasksSeq, setExternalOpenTasksSeq] = useState(0);
  const [externalOpenCoworkersSeq, setExternalOpenCoworkersSeq] = useState(0);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideDismissedInSession, setGuideDismissedInSession] = useState(false);
  const [pendingTourHandoff, setPendingTourHandoff] = useState<boolean>(() =>
    capturePendingTourHandoffFromLocation()
  );

  const isDesktopRef = useRef(isDesktop);
  isDesktopRef.current = isDesktop;
  const desktopTourHandleRef = useRef<DesktopWorkbenchTourHandle | null>(null);
  const mobileTourSnapshotRef = useRef<{
    section: "inbox" | "workspace" | "tasks" | "coworkers";
  } | null>(null);

  const navigationRef = useRef<UseAppNavigationResult | null>(null);
  const taskNotificationsRef = useRef<UseTaskNotificationsResult | null>(null);
  const coworkerNotificationsRef = useRef<UseCoworkerNotificationsResult | null>(null);

  const fleetSync = useFleetSync({
    client,
    authenticated: Boolean(authMeta),
    onMachinesPruned: (validIds) => {
      taskNotificationsRef.current?.pruneRemovedMachines(validIds);
      coworkerNotificationsRef.current?.pruneRemovedMachines(validIds);
      pruneRuntimeMemoryCaches(validIds);
      navigationRef.current?.pruneForValidMachines(validIds);
    },
    onStreamMachineCaps: (machineId, caps) => {
      taskNotificationsRef.current?.syncStreamNeedsYou(machineId, caps?.tasks_needs_you);
    },
    onTaskNeedsYouEvent: (machineId, frame) => {
      if (machineId) {
        taskNotificationsRef.current?.scheduleMachineNeedsYouRefresh(machineId);
      }
      taskNotificationsRef.current?.handleLiveTaskNotification(frame);
    },
    onQueueCountUpdated: ({ machineId, agentType, sessionId, queuedPromptCount }) => {
      navigationRef.current?.patchFallbackSession((prev) =>
        prev.machine_id === machineId &&
        prev.agent_type === agentType &&
        prev.session_id === sessionId &&
        (prev.queued_prompt_count ?? 0) !== queuedPromptCount
          ? { ...prev, queued_prompt_count: queuedPromptCount }
          : prev
      );
    },
    onSessionReboundApplied: (oldSessionKey, newSessionKey, nextSummary) => {
      navigationRef.current?.applySessionRebound(oldSessionKey, newSessionKey, nextSummary);
    },
    onRefreshError: (message) => {
      setBannerErr(message);
    },
    onPinError: (message) => {
      setBannerErr(message);
    },
    onPinOptimistic: (session, pinned) => {
      navigationRef.current?.patchFallbackSession((prev) =>
        prev.machine_id === session.machine_id &&
        prev.agent_type === session.agent_type &&
        prev.session_id === session.session_id
          ? { ...prev, pinned }
          : prev
      );
    },
    onCleanupBeforeResync: () => {
      taskNotificationsRef.current?.clearNeedsYouTimers();
    },
  });

  const {
    machines,
    machinesRef,
    sessionsByMachine,
    setSessionsByMachine,
    syncGeneration,
    reboundEvent,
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

  const navigation = useAppNavigation({
    isDesktop,
    machines,
    allSessions,
  });
  navigationRef.current = navigation;

  const {
    nav,
    activeMachine,
    activeMachineId,
    focusedMachine,
    syncedActiveSession,
    fallbackActiveSession,
    mountedMobileSections,
    mobileKeepAliveSessionKeys,
    mobileKeepAliveSnapshots,
    coworkersMobileImmersive,
    setCoworkersMobileImmersive,
    mainScrollRef,
    selectMachine,
    toggleExpandProject,
    openProject,
    closeProject,
    setSection,
    setAgentFilter,
    toggleShowAutomated,
    selectSession,
    backFromSession,
    openTasksForMachine,
    pruneForRevokedMachine,
    applySessionRenamed,
    patchFallbackSession,
    resetNavigationState,
  } = navigation;

  const clearLocalSessionState = useCallback(() => {
    setUnlocked(false);
    setShowUnlock(false);
    setSettingsModalSection(null);
    setSettingsModalExplicit(false);
    setReleaseUpdateAvailable(false);
    setEnrollModal(null);
    setNewSessionDefaults(null);
    setCreatedSessionForDesktop(null);
    setGuideOpen(false);
    resetNavigationState();
    setBannerErr("");
    setAuthMeta(null);
  }, [resetNavigationState]);

  const teardownSession = useCallback(
    async (opts: { callServerLogout: boolean; clearPersistedVault: boolean }) => {
      await executeSessionTeardown(
        {
          resetFleetSync,
          resetTaskNotifications: () => {
            taskNotificationsRef.current?.reset();
            coworkerNotificationsRef.current?.reset();
          },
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

  const handleUnauthorized = useCallback(() => {
    void teardownSession({ callServerLogout: false, clearPersistedVault: false });
  }, [teardownSession]);

  useEffect(() => {
    client.setOnUnauthorized(handleUnauthorized);
    return () => {
      client.setOnUnauthorized(undefined);
    };
  }, [client, handleUnauthorized]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const me = await client.me();
        if (cancelled) return;
        setAuthMeta(me);
        if (me) {
          const loaded = await vault.tryLoadPersisted(me.owner_pubkey).catch(() => false);
          if (!cancelled) setUnlocked(loaded);
        }
      } catch {
        if (!cancelled) setAuthMeta(null);
      } finally {
        if (!cancelled) setCheckedAuth(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, vault]);

  const taskNotifications = useTaskNotifications({
    client,
    authenticated: Boolean(authMeta),
    activeMachineId,
    activeMachineOnline: Boolean(activeMachine?.online),
    syncGeneration,
    getMachineName: (mid) => machinesRef.current.find((m) => m.machine_id === mid)?.name,
    getToastContext: () => ({
      activeMachineId: navigationRef.current?.activeMachineId ?? null,
      isDesktop: isDesktopRef.current,
      mobileNavSection: navigationRef.current?.nav.section ?? "inbox",
      hasMobileActiveSession: Boolean(navigationRef.current?.syncedActiveSession),
    }),
  });
  taskNotificationsRef.current = taskNotifications;

  const {
    tasksNeedsYouByMachine,
    approvalToasts,
    handleTasksNeedsYouCountChange,
    dismissApprovalToast,
    setDesktopTasksVisible: handleDesktopTasksVisibleChange,
  } = taskNotifications;

  const activeTasksNeedsYouCount = activeMachineId
    ? (tasksNeedsYouByMachine[activeMachineId] ?? 0)
    : 0;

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
  coworkerNotificationsRef.current = coworkerNotifications;

  const {
    coworkersNeedsBossByMachine,
    workroomsByMachine,
    workroomsSyncGenByMachine,
    fetchWorkroomsShared,
    handleCoworkersNeedsBossCountChange,
  } = coworkerNotifications;

  const activeMachineSharedWorkrooms = activeMachineId
    ? workroomsByMachine[activeMachineId]
    : undefined;
  const activeMachineSharedWorkroomsSyncGen = activeMachineId
    ? workroomsSyncGenByMachine[activeMachineId]
    : undefined;

  const activeCoworkersNeedsBossCount = activeMachineId
    ? (coworkersNeedsBossByMachine[activeMachineId] ?? 0)
    : 0;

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

  const handleActiveTasksNeedsYouCountChange = useCallback(
    (count: number) => {
      if (activeMachineId) {
        handleTasksNeedsYouCountChange(activeMachineId, count);
      }
    },
    [activeMachineId, handleTasksNeedsYouCountChange]
  );

  useEffect(() => {
    if (!authMeta || !activeMachineId || !activeMachine?.online) return;
    let cancelled = false;
    void client
      .rpc<MachineSkillsStatusResponse>(activeMachineId, ActionGetMachineSkillsStatus, {})
      .then((resp) => {
        if (cancelled || resp.error || !resp.payload) return;
        setSkillsNeedsUpdateByMachine((prev) => ({
          ...prev,
          [activeMachineId]: Boolean(resp.payload?.needs_update),
        }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authMeta, client, activeMachineId, activeMachine?.online, syncGeneration]);

  const activeMachineSkillsNeedsUpdate = activeMachineId
    ? Boolean(skillsNeedsUpdateByMachine[activeMachineId])
    : false;

  // Background Release update poll: once on authenticated load and every 30 minutes.
  // Fails silently on network/GitHub errors without nagging the user.
  useEffect(() => {
    if (!authMeta) {
      setReleaseUpdateAvailable(false);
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
          setReleaseUpdateAvailable(hasFleetUpdateAvailable(resp));
        })
        .catch(() => {
          // Fail silently on transient network or GitHub API errors
        });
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
        setSettingsModalExplicit(true);
        setSettingsModalSection(section);
        return;
      }
      setSettingsModalExplicit(false);
      if (releaseUpdateAvailable && (!activeMachine || !activeMachineSkillsNeedsUpdate)) {
        setSettingsModalSection("system_updates");
        return;
      }
      setSettingsModalSection("machine_skills");
    },
    [releaseUpdateAvailable, activeMachine, activeMachineSkillsNeedsUpdate]
  );

  const handleMachineRevoked = useCallback(
    (revokedId: string) => {
      const remaining = machinesRef.current.filter((m) => m.machine_id !== revokedId);
      removeMachine(revokedId);
      clearMachineRuntimeMemoryCaches(revokedId);
      pruneForRevokedMachine(revokedId, remaining);
      setSkillsNeedsUpdateByMachine((prev) => {
        if (!(revokedId in prev)) return prev;
        const next = { ...prev };
        delete next[revokedId];
        return next;
      });
      void refreshAll();
    },
    [machinesRef, removeMachine, pruneForRevokedMachine, refreshAll]
  );

  const beginTourSession = useCallback(() => {
    if (isDesktopRef.current) {
      desktopTourHandleRef.current?.beginTour();
    } else {
      const currNav = navigationRef.current?.nav;
      if (!mobileTourSnapshotRef.current) {
        mobileTourSnapshotRef.current = {
          section: currNav?.section ?? "inbox",
        };
      }
      // Exit full-screen chat or immersive workroom so mobile header & bottom nav anchors are visible.
      backFromSession();
      setCoworkersMobileImmersive(false);
      closeProject();
    }
    setGuideOpen(true);
  }, [backFromSession, setCoworkersMobileImmersive, closeProject]);

  // Listen for same-page hashchange navigations to `/#tour=1` (e.g. Companion handoff into an already-open tab).
  useEffect(() => {
    return attachTourHashChangeListener(() => {
      setGuideDismissedInSession(false);
      setPendingTourHandoff(true);
    });
  }, []);

  // First-time Dashboard interactive tour auto-open gate + Companion `/#tour=1` handoff.
  useEffect(() => {
    if (guideOpen) return;
    const shouldOpen = shouldAutoOpenDashboardGuide({
      checkedAuth,
      authenticated: Boolean(authMeta),
      showUnlock,
      settingsOpen: Boolean(settingsModalSection),
      newSessionOpen: Boolean(newSessionDefaults),
      enrollOpen: Boolean(enrollModal),
      dismissedInSession: guideDismissedInSession,
      seenVersion: loadDashboardGuideSeenVersion(),
      pendingTourHandoff,
    });
    if (shouldOpen) {
      if (pendingTourHandoff) {
        clearPendingTourHandoff();
        setPendingTourHandoff(false);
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
    guideDismissedInSession,
    pendingTourHandoff,
    beginTourSession,
  ]);

  const restoreTourView = useCallback(
    (opts?: { keepCurrentTab?: boolean; keepSnapshot?: boolean }) => {
      if (isDesktopRef.current) {
        desktopTourHandleRef.current?.restoreAfterTour(opts);
        return;
      }
      const snap = mobileTourSnapshotRef.current;
      if (!opts?.keepSnapshot) {
        mobileTourSnapshotRef.current = null;
      }
      if (!opts?.keepCurrentTab && snap) {
        setSection(snap.section);
      }
    },
    [setSection]
  );

  const finishOrSkipGuide = useCallback(
    (opts?: { keepCurrentTab?: boolean }) => {
      saveDashboardGuideSeenVersion();
      setGuideDismissedInSession(true);
      setGuideOpen(false);
      restoreTourView(opts);
    },
    [restoreTourView]
  );

  const openGuideManually = useCallback(() => {
    beginTourSession();
  }, [beginTourSession]);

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
        if (view === "workspace") {
          closeProject();
        }
        setSection(view);
      }
    },
    [backFromSession, setCoworkersMobileImmersive, closeProject, setSection]
  );

  const handleTourEnsureSidebar = useCallback(() => {
    desktopTourHandleRef.current?.ensureSidebarExpanded();
  }, []);

  const handleGuideStayInCoworkers = useCallback(() => {
    finishOrSkipGuide({ keepCurrentTab: true });
    if (isDesktopRef.current) {
      setExternalOpenCoworkersSeq((n) => n + 1);
    } else {
      backFromSession();
      setSection("coworkers");
    }
  }, [finishOrSkipGuide, backFromSession, setSection]);

  const handleGuideStayInWorkflow = useCallback(() => {
    finishOrSkipGuide({ keepCurrentTab: true });
    if (isDesktopRef.current) {
      setExternalOpenTasksSeq((n) => n + 1);
    } else {
      backFromSession();
      setSection("tasks");
    }
  }, [finishOrSkipGuide, backFromSession, setSection]);

  const handleGuideOpenSettingsSkills = useCallback(() => {
    finishOrSkipGuide();
    setSettingsModalExplicit(true);
    setSettingsModalSection("machine_skills");
  }, [finishOrSkipGuide]);

  const handleGuideOpenNewSession = useCallback(() => {
    finishOrSkipGuide();
    if (activeMachine?.online) {
      setNewSessionDefaults({ machineId: activeMachine.machine_id });
    }
  }, [finishOrSkipGuide, activeMachine]);

  const handleViewToastTasks = useCallback(
    (toast: TaskApprovalToastItem) => {
      dismissApprovalToast(toast.id);
      if (isDesktopRef.current) {
        selectMachine(toast.machineId);
        setExternalOpenTasksSeq((n) => n + 1);
      } else {
        openTasksForMachine(toast.machineId);
      }
    },
    [dismissApprovalToast, selectMachine, openTasksForMachine]
  );

  const handleLoggedIn = async (meta: { vault_salt: string; owner_pubkey: string }) => {
    setBannerErr("");
    setAuthMeta(meta);
    const loaded = await vault.tryLoadPersisted(meta.owner_pubkey).catch(() => false);
    setUnlocked(loaded);
  };

  const handleLogout = useCallback(async () => {
    await teardownSession({ callServerLogout: true, clearPersistedVault: true });
  }, [teardownSession]);

  const toggleMachineMode = async (machineId: string, nextMode: "control" | "readonly") => {
    if (!vault.isUnlocked()) {
      setShowUnlock(true);
      return;
    }
    setBannerErr("");
    try {
      const signed = await vault.signWriteEnvelope(machineId, "set_machine_mode", {
        mode: nextMode,
      });
      const resp = await client.rpc(machineId, ActionSetMachineMode, signed);
      if (resp.error) {
        setBannerErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      await refreshAll();
    } catch (e) {
      setBannerErr(e instanceof Error ? e.message : t("app.failedSwitchMode"));
    }
  };

  const handleTogglePin = useCallback(
    async (session: SessionSummary) => {
      setBannerErr("");
      await togglePin(session);
    },
    [togglePin]
  );

  const handleDismissError = useCallback(
    async (session: SessionSummary): Promise<string | null> => {
      setBannerErr("");
      const prevStatus = session.status;
      const prevLastError = session.last_error;
      const prevLastErrorAt = session.last_error_at;

      const matchesSession = (item: SessionSummary): boolean =>
        item.machine_id === session.machine_id &&
        item.agent_type === session.agent_type &&
        item.session_id === session.session_id;

      const patchTargetSession = (transform: (item: SessionSummary) => SessionSummary) => {
        setSessionsByMachine((prev) => {
          const list = prev[session.machine_id];
          if (!list) return prev;
          return {
            ...prev,
            [session.machine_id]: list.map((item) =>
              matchesSession(item) ? transform(item) : item
            ),
          };
        });
        patchFallbackSession((prev) => (matchesSession(prev) ? transform(prev) : prev));
      };

      const clearErrorFields = (item: SessionSummary): SessionSummary =>
        item.status === "error"
          ? { ...item, status: "idle", last_error: undefined, last_error_at: undefined }
          : item;

      patchTargetSession(clearErrorFields);

      const revertOnError = (msg: string): string => {
        const restore = (item: SessionSummary): SessionSummary =>
          item.status === "idle"
            ? {
                ...item,
                status: prevStatus,
                last_error: prevLastError,
                last_error_at: prevLastErrorAt,
              }
            : item;
        patchTargetSession(restore);
        setBannerErr(msg);
        return msg;
      };

      try {
        const resp = await client.dismissError(
          session.machine_id,
          session.agent_type,
          session.session_id
        );
        if (resp.error) {
          return revertOnError(`${resp.error.code}: ${resp.error.message}`);
        }
        return null;
      } catch (e) {
        return revertOnError(e instanceof Error ? e.message : t("app.failedDismissError"));
      }
    },
    [client, patchFallbackSession, setSessionsByMachine, t]
  );

  const openAddMachine = async () => {
    setBannerErr("");
    try {
      const res = await client.createPairingToken();
      setEnrollModal({
        command: res.enroll_command,
        fingerprint: res.owner_fingerprint,
        expiresAt: res.expires_at,
        token: res.token,
      });
    } catch (e) {
      setBannerErr(e instanceof Error ? e.message : t("app.failedPairingToken"));
    }
  };

  const toggleUnlock = () => {
    if (unlocked) {
      void vault
        .lock(true)
        .catch(() => {})
        .then(() => setUnlocked(false));
    } else {
      setShowUnlock(true);
    }
  };

  const closeNewSessionModal = useCallback(() => setNewSessionDefaults(null), []);
  const closeUnlockModal = useCallback(() => setShowUnlock(false), []);
  const closeEnrollModal = useCallback(() => setEnrollModal(null), []);

  useMobileBackLayer({
    id: "app:new-session-modal",
    active: !isDesktop && Boolean(newSessionDefaults),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeNewSessionModal,
  });

  useMobileBackLayer({
    id: "app:vault-unlock-modal",
    active: !isDesktop && showUnlock,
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
        /* Desktop (>= 1024px): Global Header + Orca / VS Code 3-zone Workbench */
        <DesktopWorkbench
          client={client}
          vault={vault}
          machines={machines}
          sessions={allSessions}
          actionableCount={actionableCount}
          selectedMachineId={activeMachineId}
          expandedProjectIds={nav.expandedProjectIds}
          unlocked={unlocked}
          bannerErr={bannerErr}
          onDismissBannerErr={() => setBannerErr("")}
          onSelectMachine={selectMachine}
          onToggleExpandProject={toggleExpandProject}
          onTogglePin={(s) => void handleTogglePin(s)}
          onDismissError={handleDismissError}
          onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
          onOpenAddMachine={() => void openAddMachine()}
          onOpenSettings={openSettings}
          skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
          releaseUpdateAvailable={releaseUpdateAvailable}
          onOpenNewSession={(opts) => setNewSessionDefaults(opts ?? {})}
          onOpenGuide={openGuideManually}
          onToggleUnlock={toggleUnlock}
          onRequestUnlock={() => setShowUnlock(true)}
          onLogout={() => void handleLogout()}
          onSessionChanged={handleSessionChanged}
          onSessionRebound={handleSessionRebound}
          reboundEvent={reboundEvent}
          syncGeneration={syncGeneration}
          externalOpenSession={createdSessionForDesktop}
          onConsumeExternalOpenSession={() => setCreatedSessionForDesktop(null)}
          tasksNeedsYouCount={activeTasksNeedsYouCount}
          tasksNeedsYouByMachine={tasksNeedsYouByMachine}
          onTasksNeedsYouCountChange={handleTasksNeedsYouCountChange}
          onTasksVisibleChange={handleDesktopTasksVisibleChange}
          externalOpenTasksSeq={externalOpenTasksSeq}
          externalOpenCoworkersSeq={externalOpenCoworkersSeq}
          coworkersNeedsBossCount={activeCoworkersNeedsBossCount}
          coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
          onCoworkersNeedsBossCountChange={handleCoworkersNeedsBossCountChange}
          workroomsByMachine={workroomsByMachine}
          workroomsSyncGenByMachine={workroomsSyncGenByMachine}
          fetchWorkroomsShared={fetchWorkroomsShared}
          tourHandleRef={desktopTourHandleRef}
        />
      ) : (
        /* Mobile (< 1024px): Global Header + Standalone Full-Screen Pages */
        <MobileAppShell
          client={client}
          vault={vault}
          machines={machines}
          activeMachine={activeMachine}
          activeMachineId={activeMachineId}
          focusedMachine={focusedMachine}
          allSessions={allSessions}
          machineSessions={machineSessions}
          pinnedSessions={pinnedSessions}
          unreadByMachine={unreadByMachine}
          actionableCount={actionableCount}
          tasksNeedsYouByMachine={tasksNeedsYouByMachine}
          activeTasksNeedsYouCount={activeTasksNeedsYouCount}
          coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
          activeCoworkersNeedsBossCount={activeCoworkersNeedsBossCount}
          activeMachineSharedWorkrooms={activeMachineSharedWorkrooms}
          activeMachineSharedWorkroomsSyncGen={activeMachineSharedWorkroomsSyncGen}
          fetchWorkroomsShared={fetchWorkroomsShared}
          nav={nav}
          syncedActiveSession={syncedActiveSession}
          fallbackActiveSession={fallbackActiveSession}
          mountedMobileSections={mountedMobileSections}
          mobileKeepAliveSessionKeys={mobileKeepAliveSessionKeys}
          mobileKeepAliveSnapshots={mobileKeepAliveSnapshots}
          coworkersMobileImmersive={coworkersMobileImmersive}
          onCoworkersMobileImmersiveChange={setCoworkersMobileImmersive}
          mainScrollRef={mainScrollRef}
          unlocked={unlocked}
          bannerErr={bannerErr}
          onDismissBannerErr={() => setBannerErr("")}
          skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
          releaseUpdateAvailable={releaseUpdateAvailable}
          syncGeneration={syncGeneration}
          onSelectMachine={selectMachine}
          onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
          onOpenAddMachine={() => void openAddMachine()}
          onOpenSettings={openSettings}
          onOpenGuide={openGuideManually}
          onToggleUnlock={toggleUnlock}
          onRequestUnlock={() => setShowUnlock(true)}
          onLogout={() => void handleLogout()}
          onSelectSection={setSection}
          onToggleExpandProject={toggleExpandProject}
          onOpenProjectHistory={openProject}
          onCloseProject={closeProject}
          onChangeAgentFilter={setAgentFilter}
          onToggleShowAutomated={toggleShowAutomated}
          onSelectSession={selectSession}
          onBackFromSession={backFromSession}
          onTogglePin={(s) => void handleTogglePin(s)}
          onDismissError={handleDismissError}
          onOpenNewSession={(opts) => setNewSessionDefaults(opts ?? {})}
          onSessionChanged={handleSessionChanged}
          onSessionRebound={handleSessionRebound}
          onSessionRenamed={applySessionRenamed}
          onActiveTasksNeedsYouCountChange={handleActiveTasksNeedsYouCountChange}
          onCoworkersNeedsBossCountChange={handleCoworkersNeedsBossCountChange}
        />
      )}

      {/* Floating Task Approval / Needs You Toasts */}
      <TaskApprovalToast
        toasts={approvalToasts}
        onViewTasks={handleViewToastTasks}
        onDismiss={dismissApprovalToast}
      />

      {/* Shared Modals */}
      {newSessionDefaults && (
        <NewSessionModal
          client={client}
          vault={vault}
          machines={machines}
          sessions={allSessions}
          defaultMachineId={newSessionDefaults.machineId ?? activeMachineId ?? undefined}
          defaultProjectPath={newSessionDefaults.projectPath}
          defaultAgent={newSessionDefaults.agent}
          onClose={() => setNewSessionDefaults(null)}
          onRequestUnlock={() => setShowUnlock(true)}
          onCreated={(created) => {
            setNewSessionDefaults(null);
            handleSessionChanged();
            if (created && created.session_id) {
              if (isDesktop) {
                setCreatedSessionForDesktop(created);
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
            client={client}
            vault={vault}
            machines={machines}
            activeMachine={activeMachine}
            sessions={allSessions}
            initialSection={settingsModalSection}
            initialMobileView={settingsModalExplicit ? "detail" : "index"}
            skillsNeedsUpdate={activeMachineSkillsNeedsUpdate}
            releaseUpdateAvailable={releaseUpdateAvailable}
            onToggleMode={(id, mode) => void toggleMachineMode(id, mode)}
            onRequestUnlock={() => setShowUnlock(true)}
            onSkillsStatusUpdated={(machineId, st) => {
              setSkillsNeedsUpdateByMachine((prev) => ({
                ...prev,
                [machineId]: Boolean(st.needs_update),
              }));
            }}
            onMachineRevoked={handleMachineRevoked}
            onReleaseStatusChange={(avail) => setReleaseUpdateAvailable(avail)}
            onFleetUpdated={() => void refreshAll()}
            onClose={() => setSettingsModalSection(null)}
          />
        </React.Suspense>
      )}

      {showUnlock && (
        <VaultUnlockModal
          vault={vault}
          vaultSalt={authMeta.vault_salt}
          ownerPubKey={authMeta.owner_pubkey}
          onUnlocked={() => {
            setUnlocked(true);
            setShowUnlock(false);
          }}
          onClose={() => setShowUnlock(false)}
        />
      )}

      {enrollModal && (
        <EnrollMachineModal enroll={enrollModal} onClose={() => setEnrollModal(null)} />
      )}

      {guideOpen && (
        <DashboardSpotlightTour
          isDesktop={isDesktop}
          canCreateSession={Boolean(activeMachine?.online)}
          onEnsureSidebarExpanded={handleTourEnsureSidebar}
          onShowView={handleTourShowView}
          onRestoreView={() => restoreTourView({ keepSnapshot: true })}
          onComplete={() => finishOrSkipGuide()}
          onSkip={() => finishOrSkipGuide()}
          onStayInCoworkers={handleGuideStayInCoworkers}
          onStayInWorkflow={handleGuideStayInWorkflow}
          onOpenSettingsSkills={handleGuideOpenSettingsSkills}
          onOpenNewSession={handleGuideOpenNewSession}
        />
      )}
    </>
  );
}
