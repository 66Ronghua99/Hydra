import { create } from "zustand";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import type { ReboundEventState } from "../hooks/fleetSyncReducers.js";

export interface FleetState {
  machines: MachineInfo[];
  sessionsByMachine: Record<string, SessionSummary[]>;
  syncGeneration: number;
  reboundEvent: ReboundEventState | null;
  skillsNeedsUpdateByMachine: Record<string, boolean>;
  releaseUpdateAvailable: boolean;

  setMachines: (
    next: MachineInfo[] | ((prev: MachineInfo[]) => MachineInfo[])
  ) => void;
  setSessionsByMachine: (
    next:
      | Record<string, SessionSummary[]>
      | ((prev: Record<string, SessionSummary[]>) => Record<string, SessionSummary[]>)
  ) => void;
  incrementSyncGeneration: () => void;
  setReboundEvent: (ev: ReboundEventState | null) => void;
  setSkillNeedsUpdate: (machineId: string, needsUpdate: boolean) => void;
  deleteSkillNeedsUpdate: (machineId: string) => void;
  setReleaseUpdateAvailable: (available: boolean) => void;
  removeMachine: (machineId: string) => void;
  resetFleet: () => void;
}

export const useFleetStore = create<FleetState>((set) => ({
  machines: [],
  sessionsByMachine: {},
  syncGeneration: 0,
  reboundEvent: null,
  skillsNeedsUpdateByMachine: {},
  releaseUpdateAvailable: false,

  setMachines: (next) =>
    set((state) => {
      const resolved = typeof next === "function" ? next(state.machines) : next;
      return Object.is(resolved, state.machines) ? state : { machines: resolved };
    }),

  setSessionsByMachine: (next) =>
    set((state) => {
      const resolved = typeof next === "function" ? next(state.sessionsByMachine) : next;
      return Object.is(resolved, state.sessionsByMachine)
        ? state
        : { sessionsByMachine: resolved };
    }),

  incrementSyncGeneration: () =>
    set((state) => ({ syncGeneration: state.syncGeneration + 1 })),

  setReboundEvent: (reboundEvent) => set({ reboundEvent }),

  setSkillNeedsUpdate: (machineId, needsUpdate) =>
    set((state) =>
      state.skillsNeedsUpdateByMachine[machineId] === needsUpdate
        ? state
        : {
            skillsNeedsUpdateByMachine: {
              ...state.skillsNeedsUpdateByMachine,
              [machineId]: needsUpdate,
            },
          }
    ),

  deleteSkillNeedsUpdate: (machineId) =>
    set((state) => {
      if (!(machineId in state.skillsNeedsUpdateByMachine)) return state;
      const next = { ...state.skillsNeedsUpdateByMachine };
      delete next[machineId];
      return { skillsNeedsUpdateByMachine: next };
    }),

  setReleaseUpdateAvailable: (releaseUpdateAvailable) => set({ releaseUpdateAvailable }),

  removeMachine: (machineId) =>
    set((state) => {
      const machines = state.machines.filter((m) => m.machine_id !== machineId);
      const nextSessions = { ...state.sessionsByMachine };
      delete nextSessions[machineId];
      const nextSkills = { ...state.skillsNeedsUpdateByMachine };
      delete nextSkills[machineId];
      return {
        machines,
        sessionsByMachine: nextSessions,
        skillsNeedsUpdateByMachine: nextSkills,
      };
    }),

  resetFleet: () =>
    set({
      machines: [],
      sessionsByMachine: {},
      reboundEvent: null,
      skillsNeedsUpdateByMachine: {},
      releaseUpdateAvailable: false,
    }),
}));
