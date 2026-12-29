import { useCallback, useEffect, useMemo, useRef } from "react";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../components/mobile/MobileBackStackContext.js";
import { useNavigationStore } from "../stores/navigationStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import { sessionCompositeKey } from "../views/sorting.js";
import {
  serializeNavToHash,
  type MainSection,
  type ReturnTarget,
  type WorkspaceNavState,
} from "../views/workspaceState.js";

export {
  MAX_MOBILE_KEEP_ALIVE_SESSIONS,
  pruneMobileKeepAliveSessions,
  pruneMobileKeepAliveSnapshotsForRevokedMachine,
  pruneMobileKeepAliveSnapshotsForValidMachines,
  rebindMobileKeepAliveSnapshots,
  reconcileMobileKeepAliveSessions,
  reconcileMobileKeepAliveSnapshots,
  renameMobileKeepAliveSnapshot,
} from "../stores/navigationStore.js";

export function computeMobileStructuralKey(nav: WorkspaceNavState): string {
  return [
    nav.section,
    nav.focusedProject ? `${nav.focusedProject.machineId}:${nav.focusedProject.projectId}` : "",
    nav.activeSessionKey ?? "",
  ].join("|");
}

export function computeMobileMainViewKey(
  nav: WorkspaceNavState,
  activeMachineId: string | null,
  hasActiveSession: boolean
): string {
  if (hasActiveSession) {
    return `chat:${nav.activeSessionKey}`;
  }
  if (nav.section === "inbox") {
    return `inbox:${activeMachineId ?? "default"}`;
  }
  if (nav.section === "tasks") {
    return `tasks:${activeMachineId ?? "default"}`;
  }
  if (nav.section === "coworkers") {
    return `coworkers:${activeMachineId ?? "default"}`;
  }
  if (nav.focusedProject) {
    return `project:${nav.focusedProject.machineId}:${nav.focusedProject.projectId}`;
  }
  return `workspace:${activeMachineId ?? "default"}`;
}

export interface UseAppNavigationParams {
  isDesktop: boolean;
  machines: MachineInfo[];
  allSessions: SessionSummary[];
}

export interface UseAppNavigationResult {
  nav: WorkspaceNavState;
  activeMachine: MachineInfo | null;
  activeMachineId: string | null;
  focusedMachine: MachineInfo | null;
  syncedActiveSession: SessionSummary | null;
  fallbackActiveSession: SessionSummary | null;
  mountedMobileSections: MainSection[];
  mobileKeepAliveSessionKeys: string[];
  mobileKeepAliveSnapshots: Record<string, SessionSummary>;
  coworkersMobileImmersive: boolean;
  setCoworkersMobileImmersive: (immersive: boolean) => void;
  mainScrollRef: React.RefObject<HTMLDivElement | null>;
  selectMachine: (machineId: string) => void;
  toggleExpandProject: (machineId: string, projectId: string) => void;
  openProject: (machineId: string, projectId: string) => void;
  closeProject: () => void;
  setSection: (section: MainSection) => void;
  setAgentFilter: (agent: string) => void;
  toggleShowAutomated: () => void;
  selectSession: (session: SessionSummary, source: ReturnTarget) => void;
  backFromSession: () => void;
  openTasksForMachine: (machineId: string) => void;
  pruneForRevokedMachine: (
    revokedId: string,
    remainingMachines: ReadonlyArray<Pick<MachineInfo, "machine_id" | "online">>
  ) => void;
  applySessionRebound: (
    oldSessionKey: string,
    newSessionKey: string,
    nextSummary: SessionSummary
  ) => void;
  applySessionRenamed: (
    sessionKey: string,
    nextTitle?: string,
    summary?: SessionSummary
  ) => void;
  resetNavigationState: () => void;
}

export function useAppNavigation({
  isDesktop,
  machines,
  allSessions,
}: UseAppNavigationParams): UseAppNavigationResult {
  const nav = useNavigationStore((s) => s.nav);
  const fallbackActiveSession = useNavigationStore((s) => s.fallbackActiveSession);
  const mountedMobileSections = useNavigationStore((s) => s.mountedMobileSections);
  const mobileKeepAliveSessionKeys = useNavigationStore((s) => s.mobileKeepAliveSessionKeys);
  const mobileKeepAliveSnapshots = useNavigationStore((s) => s.mobileKeepAliveSnapshots);
  const coworkersMobileImmersive = useNavigationStore((s) => s.coworkersMobileImmersive);

  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<Record<string, number>>({});
  const prevMainViewKeyRef = useRef<string>("");

  // Sync mobile navigation state to URL hash using replaceState ONLY (never pushState),
  // preserving window.history.state (including __hydraMobileDepth).
  useEffect(() => {
    if (typeof window === "undefined" || isDesktop) return;
    const nextHash = serializeNavToHash(nav);
    if (window.location.hash !== nextHash) {
      window.history.replaceState(window.history.state, "", nextHash);
    }
  }, [nav, isDesktop]);

  const activeMachine = useMemo(() => {
    if (machines.length === 0) return null;
    if (nav.selectedMachineId) {
      const found = machines.find((m) => m.machine_id === nav.selectedMachineId);
      if (found) return found;
    }
    return machines.find((m) => m.online) ?? machines[0];
  }, [machines, nav.selectedMachineId]);

  const activeMachineId = activeMachine?.machine_id ?? null;

  const focusedMachine = useMemo(
    () =>
      nav.focusedProject
        ? (machines.find((m) => m.machine_id === nav.focusedProject?.machineId) ?? null)
        : null,
    [machines, nav.focusedProject]
  );

  const syncedActiveSession = useMemo(() => {
    if (!nav.activeSessionKey) return null;
    const match = allSessions.find((s) => sessionCompositeKey(s) === nav.activeSessionKey);
    if (match) return match;
    if (
      fallbackActiveSession &&
      sessionCompositeKey(fallbackActiveSession) === nav.activeSessionKey
    ) {
      return fallbackActiveSession;
    }
    return mobileKeepAliveSnapshots[nav.activeSessionKey] ?? null;
  }, [allSessions, nav.activeSessionKey, fallbackActiveSession, mobileKeepAliveSnapshots]);

  useEffect(() => {
    if (isDesktop) return;
    useNavigationStore.getState().syncMountedSection(nav.section);
  }, [isDesktop, nav.section]);

  useEffect(() => {
    if (isDesktop) return;
    const activeKey = syncedActiveSession ? sessionCompositeKey(syncedActiveSession) : null;
    useNavigationStore.getState().syncKeepAliveSession(activeKey, syncedActiveSession);
  }, [isDesktop, syncedActiveSession]);

  const currentMainViewKey = computeMobileMainViewKey(
    nav,
    activeMachineId,
    Boolean(syncedActiveSession)
  );

  const saveCurrentScroll = useCallback(() => {
    const el = mainScrollRef.current;
    if (el && prevMainViewKeyRef.current && !prevMainViewKeyRef.current.startsWith("chat:")) {
      savedScrollTopRef.current[prevMainViewKeyRef.current] = el.scrollTop;
    }
  }, []);

  useEffect(() => {
    if (isDesktop) return;
    prevMainViewKeyRef.current = currentMainViewKey;
    const el = mainScrollRef.current;
    if (!el || currentMainViewKey.startsWith("chat:")) return;
    const saved = savedScrollTopRef.current[currentMainViewKey] ?? 0;
    requestAnimationFrame(() => {
      if (mainScrollRef.current) {
        mainScrollRef.current.scrollTop = saved;
      }
    });
  }, [currentMainViewKey, isDesktop]);

  const setCoworkersMobileImmersive = useCallback((v: boolean) => {
    useNavigationStore.getState().setCoworkersMobileImmersive(v);
  }, []);

  const selectMachine = useCallback((id: string) => {
    useUiModalStore.getState().clearPendingWorkroomTargetIfOtherMachine(id);
    useNavigationStore.getState().selectMachine(id);
  }, []);

  const toggleExpandProject = useCallback((machineId: string, projectId: string) => {
    useNavigationStore.getState().toggleExpandProject(machineId, projectId);
  }, []);

  const openProject = useCallback(
    (machineId: string, projectId: string) => {
      saveCurrentScroll();
      useNavigationStore.getState().openProject(machineId, projectId);
    },
    [saveCurrentScroll]
  );

  const closeProject = useCallback(() => {
    saveCurrentScroll();
    useNavigationStore.getState().closeProject();
  }, [saveCurrentScroll]);

  const setSection = useCallback(
    (section: MainSection) => {
      saveCurrentScroll();
      useNavigationStore.getState().setSection(section);
    },
    [saveCurrentScroll]
  );

  const setAgentFilter = useCallback((agent: string) => {
    useNavigationStore.getState().setAgentFilter(agent);
  }, []);

  const toggleShowAutomated = useCallback(() => {
    useNavigationStore.getState().toggleShowAutomated();
  }, []);

  const selectSession = useCallback(
    (s: SessionSummary, source: ReturnTarget) => {
      saveCurrentScroll();
      useNavigationStore.getState().selectSession(s, source);
    },
    [saveCurrentScroll]
  );

  const backFromSession = useCallback(() => {
    useNavigationStore.getState().backFromSession();
  }, []);

  const hasFocusedProjectLayer =
    !isDesktop &&
    Boolean(nav.focusedProject) &&
    (nav.section === "workspace" ||
      (Boolean(syncedActiveSession) && nav.returnTo === "project"));

  useMobileBackLayer({
    id: "nav:focused-project",
    active: hasFocusedProjectLayer,
    priority: MOBILE_BACK_PRIORITY.project,
    onBack: closeProject,
  });

  useMobileBackLayer({
    id: "nav:active-session",
    active: !isDesktop && Boolean(syncedActiveSession),
    priority: MOBILE_BACK_PRIORITY.view,
    onBack: backFromSession,
  });

  const openTasksForMachine = useCallback(
    (machineId: string) => {
      saveCurrentScroll();
      useNavigationStore.getState().openTasksForMachine(machineId);
    },
    [saveCurrentScroll]
  );

  const pruneForRevokedMachine = useCallback(
    (
      revokedId: string,
      remainingMachines: ReadonlyArray<Pick<MachineInfo, "machine_id" | "online">>
    ) => {
      useNavigationStore.getState().pruneForRevokedMachine(revokedId, remainingMachines);
    },
    []
  );

  const applySessionRebound = useCallback(
    (oldSessionKey: string, newSessionKey: string, nextSummary: SessionSummary) => {
      useNavigationStore.getState().applySessionRebound(oldSessionKey, newSessionKey, nextSummary);
    },
    []
  );

  const applySessionRenamed = useCallback(
    (sessionKey: string, nextTitle?: string, summary?: SessionSummary) => {
      useNavigationStore.getState().applySessionRenamed(sessionKey, nextTitle, summary);
    },
    []
  );

  const resetNavigationState = useCallback(() => {
    useNavigationStore.getState().resetNavigationState();
    savedScrollTopRef.current = {};
  }, []);

  return {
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
    applySessionRebound,
    applySessionRenamed,
    resetNavigationState,
  };
}
