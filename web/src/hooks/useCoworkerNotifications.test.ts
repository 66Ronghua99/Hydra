import { describe, expect, it, vi } from "vitest";
import {
  hydrateOnlineMachinesNeedsBoss,
  selectMachinesToHydrateCoworkerAttention,
  type CoworkerHydrationTracker,
} from "./useCoworkerNotifications.js";

function createTracker(): CoworkerHydrationTracker {
  return {
    syncGeneration: -1,
    hydratedMachineIds: new Set(),
  };
}

describe("useCoworkerNotifications multi-machine hydration", () => {
  it("hydrates all online machines on initial load without duplicate fetches on unrelated renders", async () => {
    const tracker = createTracker();
    const refresh = vi.fn(async (_machineId: string) => {});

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
    const tracker = createTracker();
    const refresh = vi.fn(async (_machineId: string) => {});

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
    const tracker = createTracker();
    const refresh = vi.fn(async (_machineId: string) => {});

    await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 0, refresh);
    expect(refresh).toHaveBeenCalledTimes(2);

    // Reconnect increments syncGeneration -> all online machines are re-hydrated.
    const reconnected = await hydrateOnlineMachinesNeedsBoss(tracker, ["m-1", "m-2"], 1, refresh);
    expect(reconnected).toEqual(["m-1", "m-2"]);
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("deduplicates and ignores empty machine IDs", () => {
    const tracker = createTracker();
    const toFetch = selectMachinesToHydrateCoworkerAttention(
      tracker,
      ["", "m-1", "m-2", "m-1", ""],
      0
    );
    expect(toFetch).toEqual(["m-1", "m-2"]);
  });
});
