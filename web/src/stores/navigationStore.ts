import { create } from "zustand";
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

function pruneMobileKeepAliveSnapshotsByPredicate(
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

function computeInitialNav(): WorkspaceNavState {
  return typeof window !== "undefined" ? parseNavFromHash(window.location.hash) : initialNavState();
}

export interface NavigationState {
  nav: WorkspaceNavState;
  fallbackActiveSession: SessionSummary | null;
  mountedMobileSections: MainSection[];
  mobileKeepAliveSessionKeys: string[];
  mobileKeepAliveSnapshots: Record<string, SessionSummary>;
  coworkersMobileImmersive: boolean;

  setCoworkersMobileImmersive: (immersive: boolean) => void;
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
  syncMountedSection: (section: MainSection) => void;
  syncKeepAliveSession: (activeKey: string | null, activeSession: SessionSummary | null) => void;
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

const initialNav = computeInitialNav();

export const useNavigationStore = create<NavigationState>((set) => ({
  nav: initialNav,
  fallbackActiveSession: null,
  mountedMobileSections: [initialNav.section],
  mobileKeepAliveSessionKeys: initialNav.activeSessionKey ? [initialNav.activeSessionKey] : [],
  mobileKeepAliveSnapshots: {},
  coworkersMobileImmersive: false,

  setCoworkersMobileImmersive: (coworkersMobileImmersive) =>
    set((state) =>
      state.coworkersMobileImmersive === coworkersMobileImmersive
        ? state
        : { coworkersMobileImmersive }
    ),

  selectMachine: (id) =>
    set((state) => ({
      coworkersMobileImmersive: false,
      nav: {
        ...state.nav,
        selectedMachineId: id,
        focusedProject:
          state.nav.focusedProject && state.nav.focusedProject.machineId !== id
            ? null
            : state.nav.focusedProject,
        activeSessionKey:
          state.nav.activeSessionKey && !state.nav.activeSessionKey.startsWith(`${id}:`)
            ? null
            : state.nav.activeSessionKey,
      },
    })),

  toggleExpandProject: (machineId, projectId) =>
    set((state) => ({ nav: toggleProjectExpandedNav(state.nav, machineId, projectId) })),

  openProject: (machineId, projectId) =>
    set((state) => ({ nav: openProjectNav(state.nav, machineId, projectId) })),

  closeProject: () => set((state) => ({ nav: closeProjectNav(state.nav) })),

  setSection: (section) => set((state) => ({ nav: { ...state.nav, section } })),

  setAgentFilter: (agentFilter) => set((state) => ({ nav: { ...state.nav, agentFilter } })),

  toggleShowAutomated: () =>
    set((state) => ({ nav: { ...state.nav, showAutomated: !state.nav.showAutomated } })),

  selectSession: (s, source) =>
    set((state) => ({
      fallbackActiveSession: s,
      nav: openSessionNav(state.nav, s, source),
    })),

  backFromSession: () => set((state) => ({ nav: closeSessionNav(state.nav) })),

  openTasksForMachine: (machineId) =>
    set((state) => ({
      fallbackActiveSession: null,
      nav: {
        ...state.nav,
        selectedMachineId: machineId,
        focusedProject:
          state.nav.focusedProject && state.nav.focusedProject.machineId !== machineId
            ? null
            : state.nav.focusedProject,
        activeSessionKey: null,
        section: "tasks",
      },
    })),

  syncMountedSection: (section) =>
    set((state) =>
      state.mountedMobileSections.includes(section)
        ? state
        : { mountedMobileSections: [...state.mountedMobileSections, section] }
    ),

  syncKeepAliveSession: (activeKey, activeSession) =>
    set((state) => {
      const nextKeys = reconcileMobileKeepAliveSessions(state.mobileKeepAliveSessionKeys, activeKey);
      const nextSnaps = reconcileMobileKeepAliveSnapshots(
        state.mobileKeepAliveSnapshots,
        nextKeys,
        activeKey,
        activeSession
      );
      if (
        nextKeys === state.mobileKeepAliveSessionKeys &&
        nextSnaps === state.mobileKeepAliveSnapshots
      ) {
        return state;
      }
      return {
        mobileKeepAliveSessionKeys: nextKeys,
        mobileKeepAliveSnapshots: nextSnaps,
      };
    }),

  pruneForValidMachines: (validIds) =>
    set((state) => ({
      mobileKeepAliveSessionKeys: pruneMobileKeepAliveSessions(
        state.mobileKeepAliveSessionKeys,
        validIds
      ),
      mobileKeepAliveSnapshots: pruneMobileKeepAliveSnapshotsForValidMachines(
        state.mobileKeepAliveSnapshots,
        validIds
      ),
    })),

  pruneForRevokedMachine: (revokedId, remainingMachines) =>
    set((state) => ({
      nav: computeNextNavAfterMachineRevoked(state.nav, remainingMachines, revokedId),
      fallbackActiveSession:
        state.fallbackActiveSession && state.fallbackActiveSession.machine_id === revokedId
          ? null
          : state.fallbackActiveSession,
      mobileKeepAliveSessionKeys: state.mobileKeepAliveSessionKeys.filter(
        (key) => !key.startsWith(`${revokedId}:`)
      ),
      mobileKeepAliveSnapshots: pruneMobileKeepAliveSnapshotsForRevokedMachine(
        state.mobileKeepAliveSnapshots,
        revokedId
      ),
    })),

  applySessionRebound: (oldSessionKey, newSessionKey, nextSummary) =>
    set((state) => {
      const nextKeepAliveKeys = state.mobileKeepAliveSessionKeys.includes(oldSessionKey)
        ? Array.from(
            new Set(
              state.mobileKeepAliveSessionKeys.map((key) =>
                key === oldSessionKey ? newSessionKey : key
              )
            )
          )
        : state.mobileKeepAliveSessionKeys;
      return {
        nav:
          state.nav.activeSessionKey === oldSessionKey
            ? { ...state.nav, activeSessionKey: newSessionKey }
            : state.nav,
        fallbackActiveSession:
          state.fallbackActiveSession &&
          sessionCompositeKey(state.fallbackActiveSession) === oldSessionKey
            ? nextSummary
            : state.fallbackActiveSession,
        mobileKeepAliveSessionKeys: nextKeepAliveKeys,
        mobileKeepAliveSnapshots: rebindMobileKeepAliveSnapshots(
          state.mobileKeepAliveSnapshots,
          oldSessionKey,
          newSessionKey,
          nextSummary
        ),
      };
    }),

  applySessionRenamed: (sessionKey, nextTitle, summary) =>
    set((state) => ({
      fallbackActiveSession:
        state.fallbackActiveSession &&
        sessionCompositeKey(state.fallbackActiveSession) === sessionKey
          ? (summary ??
            (nextTitle
              ? { ...state.fallbackActiveSession, title: nextTitle }
              : state.fallbackActiveSession))
          : state.fallbackActiveSession,
      mobileKeepAliveSnapshots: renameMobileKeepAliveSnapshot(
        state.mobileKeepAliveSnapshots,
        sessionKey,
        nextTitle,
        summary
      ),
    })),

  patchFallbackSession: (updater) =>
    set((state) => {
      if (!state.fallbackActiveSession) return state;
      const next = updater(state.fallbackActiveSession);
      return next === state.fallbackActiveSession ? state : { fallbackActiveSession: next };
    }),

  resetNavigationState: () =>
    set({
      nav: initialNavState(),
      fallbackActiveSession: null,
      mountedMobileSections: ["inbox"],
      mobileKeepAliveSessionKeys: [],
      mobileKeepAliveSnapshots: {},
      coworkersMobileImmersive: false,
    }),
}));
