import { describe, expect, it, vi } from "vitest";
import type { WorkroomSummary } from "@hydra/protocol";
import {
  createCoworkerHydrationTracker,
  createWorkroomsSingleflight,
  hydrateOnlineMachinesNeedsBoss,
  selectMachinesToHydrateCoworkerAttention,
} from "./useCoworkerNotifications.js";

describe("useCoworkerNotifications multi-machine hydration", () => {
  it("hydrates all online machines on initial load without duplicate fetches on unrelated renders", async () => {
    const tracker = createCoworkerHydrationTracker();
    const refresh = vi.fn(async (_machineId: string) => true);

    // Initial load: both active (m-1) and non-active (m-2) online machines are hydrated.
    const first = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(first).toEqual(["m-1", "m-2"]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenNthCalledWith(1, "m-1");
    expect(refresh).toHaveBeenNthCalledWith(2, "m-2");

    // Unrelated render with same online machines & syncGeneration: no duplicate fetches.
    const second = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(second).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("hydrates newly-online machines and machines that reconnect after going offline", async () => {
    const tracker = createCoworkerHydrationTracker();
    const refresh = vi.fn(async (_machineId: string) => true);

    // Initial load with only m-1 online.
    await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1"], 0, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenLastCalledWith("m-1");

    // Non-active machine m-2 comes online -> only m-2 is hydrated.
    const added = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(added).toEqual(["m-2"]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenLastCalledWith("m-2");

    // m-2 goes offline -> no fetch, but m-2 is cleared from hydrated set.
    const wentOffline = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1"], 0, refresh);
    expect(wentOffline).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(2);

    // m-2 comes back online -> m-2 is re-hydrated without re-fetching m-1.
    const cameBack = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(cameBack).toEqual(["m-2"]);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenLastCalledWith("m-2");
  });

  it("re-hydrates all online machines on reconnect (syncGeneration increment)", async () => {
    const tracker = createCoworkerHydrationTracker();
    const refresh = vi.fn(async (_machineId: string) => true);

    await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(refresh).toHaveBeenCalledTimes(2);

    // Reconnect increments syncGeneration -> all online machines are re-hydrated.
    const reconnected = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 1, refresh);
    expect(reconnected).toEqual(["m-1", "m-2"]);
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("retries machines whose initial hydration failed transiently without re-fetching succeeded ones", async () => {
    const tracker = createCoworkerHydrationTracker();
    let failM2 = true;
    const refresh = vi.fn(async (machineId: string) => {
      if (machineId === "m-2" && failM2) {
        return false;
      }
      return true;
    });

    // Pass 1: m-1 succeeds, m-2 fails transiently -> m-2 must be unmarked for retry.
    const first = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(first).toEqual(["m-1", "m-2"]);
    expect(tracker.hydratedMachineIds.has("m-1")).toBe(true);
    expect(tracker.hydratedMachineIds.has("m-2")).toBe(false);

    // Pass 2 (same syncGeneration): only m-2 is retried and succeeds.
    failM2 = false;
    const retry = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(retry).toEqual(["m-2"]);
    expect(tracker.hydratedMachineIds.has("m-2")).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(3);

    // Pass 3: both are hydrated -> no more fetches.
    const settled = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(settled).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("does not clear a newer syncGeneration's hydrated set when an older generation's failure resolves late", async () => {
    const tracker = createCoworkerHydrationTracker();
    let resolveStaleFailure!: (ok: boolean) => void;
    const staleRefresh = vi.fn(
      (_machineId: string) =>
        new Promise<boolean>((resolve) => {
          resolveStaleFailure = resolve;
        })
    );

    const gen0Promise = hydrateOnlineMachinesNeedsBoss(tracker, ["m-1"], 0, staleRefresh);

    // Reconnect bumps syncGeneration to 1 and succeeds before gen 0 settles.
    const gen1Refresh = vi.fn(async () => true);
    const gen1Fetched = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1"], 1, gen1Refresh);
    expect(gen1Fetched).toEqual(["m-1"]);
    expect(tracker.hydratedMachineIds.has("m-1")).toBe(true);

    // Now gen 0 resolves with false; it must NOT evict m-1 from gen 1.
    resolveStaleFailure(false);
    await gen0Promise;
    expect(tracker.syncGeneration).toBe(1);
    expect(tracker.hydratedMachineIds.has("m-1")).toBe(true);
  });

  it("re-hydrates all online machines after tracker reset (StrictMode unmount/remount)", async () => {
    let tracker = createCoworkerHydrationTracker();
    const refresh = vi.fn(async (_machineId: string) => true);

    // Simulated StrictMode mount pass 1.
    const pass1 = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(pass1).toEqual(["m-1", "m-2"]);
    expect(refresh).toHaveBeenCalledTimes(2);

    // Simulated unmount cleanup resets tracker alongside epoch bump.
    tracker = createCoworkerHydrationTracker();

    // Simulated StrictMode remount pass 2 with identical onlineMachineIds & syncGeneration.
    const pass2 = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(pass2).toEqual(["m-1", "m-2"]);
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("deduplicates and ignores empty machine IDs", () => {
    const tracker = createCoworkerHydrationTracker();
    const toFetch = selectMachinesToHydrateCoworkerAttention(
      tracker,
      ["", "m-1", "m-2", "m-1", ""],
      0
    );
    expect(toFetch).toEqual(["m-1", "m-2"]);
  });

  it("singleflights concurrent fetchWorkroomsShared calls per machine while allowing parallel machines", async () => {
    const sf = createWorkroomsSingleflight();
    let resolveM1!: (rooms: WorkroomSummary[] | null) => void;
    const loaderM1 = vi.fn(
      () =>
        new Promise<WorkroomSummary[] | null>((resolve) => {
          resolveM1 = resolve;
        })
    );
    const loaderM2 = vi.fn(async () => [] as WorkroomSummary[]);

    const p1a = sf.run("m-1", loaderM1);
    const p1b = sf.run("m-1", loaderM1);
    const p2 = sf.run("m-2", loaderM2);

    // Concurrent calls for m-1 share a single RPC; m-2 runs independently.
    expect(p1a).toBe(p1b);
    expect(loaderM1).toHaveBeenCalledTimes(1);
    expect(loaderM2).toHaveBeenCalledTimes(1);

    const rooms = [{ id: "wr-1" } as WorkroomSummary];
    resolveM1(rooms);
    await expect(p1a).resolves.toEqual(rooms);
    await expect(p1b).resolves.toEqual(rooms);
    await expect(p2).resolves.toEqual([]);

    // After settlement, a subsequent refresh invokes loaderM1 again.
    await sf.run("m-1", async () => rooms);
    expect(loaderM1).toHaveBeenCalledTimes(1);
  });
});
