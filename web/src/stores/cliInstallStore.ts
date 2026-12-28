import { create } from "zustand";
import type { GetMachineCLIStatusResponse } from "@hydra/protocol";
import { registerCacheClearer } from "../cache/cacheLifecycle.js";

export interface BatchCLIUpdateFailure {
  cli: string;
  error: string;
}

export interface BatchCLIUpdateState {
  running: boolean;
  queue: string[];
  total: number;
  currentIndex: number;
  currentCli: string | null;
  succeeded: string[];
  failed: BatchCLIUpdateFailure[];
  cancelled: boolean;
  skippedMajorCount: number;
  finished: boolean;
}

export interface CliInstallMachineEntry {
  cliStatus: GetMachineCLIStatusResponse | null;
  legacyUnsupported: boolean;
  batchUpdate: BatchCLIUpdateState | null;
}

export const EMPTY_CLI_INSTALL_ENTRY: Readonly<CliInstallMachineEntry> = Object.freeze({
  cliStatus: null,
  legacyUnsupported: false,
  batchUpdate: null,
});

type StateUpdater<T> = T | ((prev: T) => T);

function resolveUpdater<T>(prev: T, next: StateUpdater<T>): T {
  return typeof next === "function" ? (next as (p: T) => T)(prev) : next;
}

export interface CliInstallStoreState {
  byMachine: Record<string, CliInstallMachineEntry>;
  setCliStatus: (
    machineId: string,
    next: StateUpdater<GetMachineCLIStatusResponse | null>
  ) => void;
  setLegacyUnsupported: (machineId: string, unsupported: boolean) => void;
  setBatchUpdate: (
    machineId: string,
    next: StateUpdater<BatchCLIUpdateState | null>
  ) => void;
  clearMachine: (machineId: string) => void;
  pruneMachines: (validMachineIds: ReadonlySet<string>) => void;
  resetAll: () => void;
}

/**
 * Pure in-memory Zustand store sharing per-machine Coding CLI status, active/last
 * install jobs, and batch update progress across Settings views
 * (`Machine & Skills -> CLI Engines` and `System Updates -> Coding CLIs`).
 *
 * Security / Client Hygiene: strictly RAM-only (zero `persist` / zero `localStorage`)
 * and registered with `registerCacheClearer` so `executeSessionTeardown` and machine
 * revocation cleanly wipe all entries.
 */
export const useCliInstallStore = create<CliInstallStoreState>((set) => ({
  byMachine: {},

  setCliStatus: (machineId, next) => {
    if (!machineId) return;
    set((state) => {
      const prevEntry = state.byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
      const resolved = resolveUpdater(prevEntry.cliStatus, next);
      if (Object.is(prevEntry.cliStatus, resolved)) return state;
      return {
        byMachine: {
          ...state.byMachine,
          [machineId]: {
            ...prevEntry,
            cliStatus: resolved,
          },
        },
      };
    });
  },

  setLegacyUnsupported: (machineId, unsupported) => {
    if (!machineId) return;
    set((state) => {
      const prevEntry = state.byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
      if (prevEntry.legacyUnsupported === unsupported) return state;
      return {
        byMachine: {
          ...state.byMachine,
          [machineId]: {
            ...prevEntry,
            legacyUnsupported: unsupported,
          },
        },
      };
    });
  },

  setBatchUpdate: (machineId, next) => {
    if (!machineId) return;
    set((state) => {
      const prevEntry = state.byMachine[machineId] ?? EMPTY_CLI_INSTALL_ENTRY;
      const resolved = resolveUpdater(prevEntry.batchUpdate, next);
      if (Object.is(prevEntry.batchUpdate, resolved)) return state;
      return {
        byMachine: {
          ...state.byMachine,
          [machineId]: {
            ...prevEntry,
            batchUpdate: resolved,
          },
        },
      };
    });
  },

  clearMachine: (machineId) => {
    if (!machineId) return;
    set((state) => {
      if (!(machineId in state.byMachine)) return state;
      const next = { ...state.byMachine };
      delete next[machineId];
      return { byMachine: next };
    });
  },

  pruneMachines: (validMachineIds) => {
    set((state) => {
      let changed = false;
      const next: Record<string, CliInstallMachineEntry> = {};
      for (const [mid, entry] of Object.entries(state.byMachine)) {
        if (validMachineIds.has(mid)) {
          next[mid] = entry;
        } else {
          changed = true;
        }
      }
      return changed ? { byMachine: next } : state;
    });
  },

  resetAll: () => {
    set((state) =>
      Object.keys(state.byMachine).length === 0 ? state : { byMachine: {} }
    );
  },
}));

registerCacheClearer({
  clearMachine: (machineId) => useCliInstallStore.getState().clearMachine(machineId),
  pruneMachines: (validMachineIds) =>
    useCliInstallStore.getState().pruneMachines(validMachineIds),
  clearAll: () => useCliInstallStore.getState().resetAll(),
});
