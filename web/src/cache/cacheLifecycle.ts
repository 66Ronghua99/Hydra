export type URLRevokeApi = Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;

export interface CacheClearEpochSnapshot {
  global: number;
  machine: number;
}

export interface CacheClearer {
  clearMachine: (machineId: string, api?: URLRevokeApi | null) => void;
  pruneMachines: (validMachineIds: ReadonlySet<string>, api?: URLRevokeApi | null) => void;
  clearAll: (api?: URLRevokeApi | null) => void;
}

export function defaultUrlApi(): URLRevokeApi | null {
  if (
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    return URL;
  }
  return null;
}

const clearers = new Set<CacheClearer>();

// Monotonic clear epochs prevent unmount cleanups or in-flight RPC responses from
// resurrecting stale entries after logout / 401 / machine revocation ([C2-1]).
let globalClearEpoch = 0;
const machineClearEpochs = new Map<string, number>();

export function registerCacheClearer(clearer: CacheClearer): () => void {
  clearers.add(clearer);
  return () => {
    clearers.delete(clearer);
  };
}

export function captureCacheEpoch(machineId?: string): CacheClearEpochSnapshot {
  if (machineId && !machineClearEpochs.has(machineId)) {
    // Register machine so pruneRuntimeMemoryCaches() invalidates in-flight RPCs even before first write.
    machineClearEpochs.set(machineId, 0);
  }
  return {
    global: globalClearEpoch,
    machine: machineId ? (machineClearEpochs.get(machineId) ?? 0) : 0,
  };
}

export function isCacheEpochCurrent(
  machineId: string | undefined,
  snapshot: CacheClearEpochSnapshot
): boolean {
  if (globalClearEpoch !== snapshot.global) {
    return false;
  }
  if (machineId && (machineClearEpochs.get(machineId) ?? 0) !== snapshot.machine) {
    return false;
  }
  return true;
}

export function clearMachineRuntimeMemoryCaches(
  machineId: string,
  api?: URLRevokeApi | null
): void {
  if (!machineId) return;
  machineClearEpochs.set(machineId, (machineClearEpochs.get(machineId) ?? 0) + 1);
  for (const clearer of clearers) {
    clearer.clearMachine(machineId, api);
  }
}

export function pruneRuntimeMemoryCaches(
  validMachineIds: ReadonlySet<string>,
  api?: URLRevokeApi | null
): void {
  for (const mid of Array.from(machineClearEpochs.keys())) {
    if (!validMachineIds.has(mid)) {
      machineClearEpochs.set(mid, (machineClearEpochs.get(mid) ?? 0) + 1);
    }
  }
  for (const clearer of clearers) {
    clearer.pruneMachines(validMachineIds, api);
  }
}

export function clearAllRuntimeMemoryCaches(api?: URLRevokeApi | null): void {
  globalClearEpoch += 1;
  for (const clearer of clearers) {
    clearer.clearAll(api);
  }
}
