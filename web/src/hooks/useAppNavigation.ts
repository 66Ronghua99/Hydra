import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import { sessionCompositeKey } from "../views/sorting.js";
import {
  closeProjectNav,
  closeSessionNav,
  computeNextNavAfterMachineRevoked,
  initialNavState,
  openProjectNav,
  openSessionNav,
  parseNavFromHash,
  serializeNavToHash,
  toggleProjectExpandedNav,
  type MainSection,
  type ReturnTarget,
  type WorkspaceNavState,
} from "../views/workspaceState.js";

export const MAX_MOBILE_KEEP_ALIVE_SESSIONS = 2;

export function reconcileMobileKeepAliveSessions(
  prevKeys: ReadonlyArray<string>,
  activeSessionKey: string | null,
  maxCached = MAX_MOBILE_KEEP_ALIVE_SESSIONS
): string[] {
  const cap = Math.max(1, maxCached);
  const next = prevKeys.filter((k) => k && k !== activeSessionKey);
  if (activeSessionKey) {
    next.push(activeSessionKey);
  }
  while (next.length > cap) {
    next.shift();
  }
  if (next.length === prevKeys.length && next.every((k, i) => k === prevKeys[i])) {
    return prevKeys as string[];
  }
  return next;
}

export function pruneMobileKeepAliveSessions(
  prevKeys: ReadonlyArray<string>,
  validMachineIds: ReadonlySet<string>
): string[] {
  const next = prevKeys.filter((key) => {
    const idx = key.indexOf(":");
    const machineId = idx > 0 ? key.slice(0, idx) : "";
    return Boolean(machineId) && validMachineIds.has(machineId);
  });
  return next.length === prevKeys.length ? (prevKeys as string[]) : next;
}

export function pruneMobileKeepAliveSnapshotsByPredicate(
  prev: Record<string, SessionSummary>,
  keep: (key: string, summary: SessionSummary) => boolean
): Record<string, SessionSummary> {
  let changed = false;
  const next: Record<string, SessionSummary> = {};
  for (const [key, summary] of Object.entries(prev)) {
    if (keep(key, summary)) {
      next[key] = summary;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function pruneMobileKeepAliveSnapshotsForValidMachines(
  prev: Record<string, SessionSummary>,
  validMachineIds: ReadonlySet<string>
): Record<string, SessionSummary> {
  return pruneMobileKeepAliveSnapshotsByPredicate(prev, (_key, summary) =>
    validMachineIds.has(summary.machine_id)
  );
}

export function pruneMobileKeepAliveSnapshotsForRevokedMachine(
  prev: Record<string, SessionSummary>,
  revokedMachineId: string
): Record<string, SessionSummary> {
  return pruneMobileKeepAliveSnapshotsByPredicate(
    prev,
    (_key, summary) => summary.machine_id !== revokedMachineId
  );
}

export function reconcileMobileKeepAliveSnapshots(
  prev: Record<string, SessionSummary>,
  keepKeys: ReadonlyArray<string>,
  activeKey: string | null,
  activeSession: SessionSummary | null
): Record<string, SessionSummary> {
  const keepSet = new Set(keepKeys);
  if (activeKey && activeSession) {
    keepSet.add(activeKey);
  }
  const pruned = pruneMobileKeepAliveSnapshotsByPredicate(prev, (key) => keepSet.has(key));
  if (activeKey && activeSession && pruned[activeKey] !== activeSession) {
    return { ...pruned, [activeKey]: activeSession };
  }
  return pruned;
}

export function rebindMobileKeepAliveSnapshots(
  prev: Record<string, SessionSummary>,
  oldSessionKey: string,
  newSessionKey: string,
  nextSummary: SessionSummary
): Record<string, SessionSummary> {
  if (!(oldSessionKey in prev)) return prev;
  const next = { ...prev, [newSessionKey]: nextSummary };
  delete next[oldSessionKey];
  return next;
}

export function renameMobileKeepAliveSnapshot(
  prev: Record<string, SessionSummary>,
  sessionKey: string,
  nextTitle?: string,
  summary?: SessionSummary
): Record<string, SessionSummary> {
  const existing = prev[sessionKey];
  if (!existing) return prev;
  const updated = summary ?? (nextTitle ? { ...existing, title: nextTitle } : existing);
  return updated === existing ? prev : { ...prev, [sessionKey]: updated };
}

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
  saveCurrentScroll: () => void;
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
  pruneForValidMachines: (validIds: ReadonlySet<string>) => void;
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
  patchFallbackSession: (updater: (prev: SessionSummary) => SessionSummary) => void;
  resetNavigationState: () => void;
}

export function useAppNavigation({
  isDesktop,
  machines,
  allSessions,
}: UseAppNavigationParams): UseAppNavigationResult {
  const [nav, setNav] = useState<WorkspaceNavState>(() =>
    typeof window !== "undefined" ? parseNavFromHash(window.location.hash) : initialNavState()
  );
  const [fallbackActiveSession, setFallbackActiveSession] = useState<SessionSummary | null>(null);
  const [mountedMobileSections, setMountedMobileSections] = useState<MainSection[]>(() => [
    nav.section,
  ]);
  const [mobileKeepAliveSessionKeys, setMobileKeepAliveSessionKeys] = useState<string[]>(() =>
    nav.activeSessionKey ? [nav.activeSessionKey] : []
  );
  const [mobileKeepAliveSnapshots, setMobileKeepAliveSnapshots] = useState<
    Record<string, SessionSummary>
  >({});
  const [coworkersMobileImmersive, setCoworkersMobileImmersive] = useState(false);

  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<Record<string, number>>({});
  const prevMainViewKeyRef = useRef<string>("");
  const fromHistoryEventRef = useRef<boolean>(false);
  const prevStructuralKeyRef = useRef<string>("");

  // Sync mobile navigation state to URL hash using pushState for structural view transitions
  // (so Android hardware Back steps cleanly out of chat -> project -> workspace).
  useEffect(() => {
    if (typeof window === "undefined" || isDesktop) return;
    const nextHash = serializeNavToHash(nav);
    const structuralKey = computeMobileStructuralKey(nav);

    if (fromHistoryEventRef.current) {
      fromHistoryEventRef.current = false;
      prevStructuralKeyRef.current = structuralKey;
      return;
    }

    const isInitial = prevStructuralKeyRef.current === "";
    const isStructuralChange = !isInitial && prevStructuralKeyRef.current !== structuralKey;
    prevStructuralKeyRef.current = structuralKey;

    if (window.location.hash !== nextHash) {
      if (isStructuralChange) {
        window.history.pushState(null, "", nextHash);
      } else {
        window.history.replaceState(null, "", nextHash);
      }
    }
  }, [nav, isDesktop]);

  useEffect(() => {
    if (typeof window === "undefined" || isDesktop) return;
    const onHistoryNav = () => {
      fromHistoryEventRef.current = true;
      setNav(parseNavFromHash(window.location.hash));
    };
    window.addEventListener("popstate", onHistoryNav);
    window.addEventListener("hashchange", onHistoryNav);
    return () => {
      window.removeEventListener("popstate", onHistoryNav);
      window.removeEventListener("hashchange", onHistoryNav);
    };
  }, [isDesktop]);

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

  // Track visited mobile top-level sections for lazy-mount + hidden Keep-Alive.
  useEffect(() => {
    if (isDesktop) return;
    setMountedMobileSections((prev) =>
      prev.includes(nav.section) ? prev : [...prev, nav.section]
    );
  }, [isDesktop, nav.section]);

  // Track recent mobile sessions (LRU cap = MAX_MOBILE_KEEP_ALIVE_SESSIONS) so returning
  // to a recently opened chat renders in 0ms without remounting or refetching.
  useEffect(() => {
    if (isDesktop) return;
    const activeKey = syncedActiveSession ? sessionCompositeKey(syncedActiveSession) : null;
    setMobileKeepAliveSessionKeys((prev) => reconcileMobileKeepAliveSessions(prev, activeKey));
  }, [isDesktop, syncedActiveSession]);

  useEffect(() => {
    if (isDesktop) return;
    const activeKey = syncedActiveSession ? sessionCompositeKey(syncedActiveSession) : null;
    setMobileKeepAliveSnapshots((prev) =>
      reconcileMobileKeepAliveSnapshots(
        prev,
        mobileKeepAliveSessionKeys,
        activeKey,
        syncedActiveSession
      )
    );
  }, [isDesktop, mobileKeepAliveSessionKeys, syncedActiveSession]);

  // Preserve & restore scroll positions on mobile when navigating between lists and SessionChatView.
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

  const selectMachine = useCallback((id: string) => {
    setNav((prev) => ({
      ...prev,
      selectedMachineId: id,
      focusedProject:
        prev.focusedProject && prev.focusedProject.machineId !== id
          ? null
          : prev.focusedProject,
    }));
  }, []);

  const toggleExpandProject = useCallback((machineId: string, projectId: string) => {
    setNav((prev) => toggleProjectExpandedNav(prev, machineId, projectId));
  }, []);

  const openProject = useCallback(
    (machineId: string, projectId: string) => {
      saveCurrentScroll();
      setNav((prev) => openProjectNav(prev, machineId, projectId));
    },
    [saveCurrentScroll]
  );

  const closeProject = useCallback(() => {
    saveCurrentScroll();
    setNav((prev) => closeProjectNav(prev));
  }, [saveCurrentScroll]);

  const setSection = useCallback(
    (section: MainSection) => {
      saveCurrentScroll();
      setNav((prev) => ({ ...prev, section }));
    },
    [saveCurrentScroll]
  );

  const setAgentFilter = useCallback((agent: string) => {
    setNav((prev) => ({ ...prev, agentFilter: agent }));
  }, []);

  const toggleShowAutomated = useCallback(() => {
    setNav((prev) => ({ ...prev, showAutomated: !prev.showAutomated }));
  }, []);

  const selectSession = useCallback(
    (s: SessionSummary, source: ReturnTarget) => {
      saveCurrentScroll();
      setFallbackActiveSession(s);
      setNav((prev) => openSessionNav(prev, s, source));
    },
    [saveCurrentScroll]
  );

  const backFromSession = useCallback(() => {
    setNav((prev) => closeSessionNav(prev));
  }, []);

  const openTasksForMachine = useCallback(
    (machineId: string) => {
      saveCurrentScroll();
      setFallbackActiveSession(null);
      setNav((prev) => ({
        ...prev,
        selectedMachineId: machineId,
        focusedProject:
          prev.focusedProject && prev.focusedProject.machineId !== machineId
            ? null
            : prev.focusedProject,
        activeSessionKey: null,
        section: "tasks",
      }));
    },
    [saveCurrentScroll]
  );

  const pruneForValidMachines = useCallback((validIds: ReadonlySet<string>) => {
    setMobileKeepAliveSessionKeys((prev) => pruneMobileKeepAliveSessions(prev, validIds));
    setMobileKeepAliveSnapshots((prev) =>
      pruneMobileKeepAliveSnapshotsForValidMachines(prev, validIds)
    );
  }, []);

  const pruneForRevokedMachine = useCallback(
    (
      revokedId: string,
      remainingMachines: ReadonlyArray<Pick<MachineInfo, "machine_id" | "online">>
    ) => {
      setMobileKeepAliveSessionKeys((prev) =>
        prev.filter((key) => !key.startsWith(`${revokedId}:`))
      );
      setMobileKeepAliveSnapshots((prev) =>
        pruneMobileKeepAliveSnapshotsForRevokedMachine(prev, revokedId)
      );
      setFallbackActiveSession((prev) =>
        prev && prev.machine_id === revokedId ? null : prev
      );
      setNav((prev) => computeNextNavAfterMachineRevoked(prev, remainingMachines, revokedId));
    },
    []
  );

  const applySessionRebound = useCallback(
    (oldSessionKey: string, newSessionKey: string, nextSummary: SessionSummary) => {
      setFallbackActiveSession((prev) =>
        prev && sessionCompositeKey(prev) === oldSessionKey ? nextSummary : prev
      );
      setMobileKeepAliveSessionKeys((prev) =>
        prev.map((k) => (k === oldSessionKey ? newSessionKey : k))
      );
      setMobileKeepAliveSnapshots((prev) =>
        rebindMobileKeepAliveSnapshots(prev, oldSessionKey, newSessionKey, nextSummary)
      );
      setNav((prev) =>
        prev.activeSessionKey === oldSessionKey ? { ...prev, activeSessionKey: newSessionKey } : prev
      );
    },
    []
  );

  const applySessionRenamed = useCallback(
    (sessionKey: string, nextTitle?: string, summary?: SessionSummary) => {
      setFallbackActiveSession((prev) => {
        if (summary) return summary;
        if (!prev) return prev;
        return nextTitle ? { ...prev, title: nextTitle } : prev;
      });
      setMobileKeepAliveSnapshots((prev) =>
        renameMobileKeepAliveSnapshot(prev, sessionKey, nextTitle, summary)
      );
    },
    []
  );

  const patchFallbackSession = useCallback(
    (updater: (prev: SessionSummary) => SessionSummary) => {
      setFallbackActiveSession((prev) => (prev ? updater(prev) : prev));
    },
    []
  );

  const resetNavigationState = useCallback(() => {
    setFallbackActiveSession(null);
    setMountedMobileSections(["inbox"]);
    setMobileKeepAliveSessionKeys([]);
    setMobileKeepAliveSnapshots({});
    setCoworkersMobileImmersive(false);
    setNav(initialNavState());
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
    saveCurrentScroll,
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
    pruneForValidMachines,
    pruneForRevokedMachine,
    applySessionRebound,
    applySessionRenamed,
    patchFallbackSession,
    resetNavigationState,
  };
}
