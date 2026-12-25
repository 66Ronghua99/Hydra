import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionListTaskGroups,
  ActionListTaskHubDrafts,
  EventTaskGroupUpdated,
  EventTaskHubDraftJobUpdated,
  type HydraClient,
  type ListBotsResponse,
  type ListTaskGroupsResponse,
  type ListTaskHubDraftsResponse,
  type ListTasksResponse,
  type ListWorktreesResponse,
  type TaskHubDraftJob,
  type TaskMetricsResponse,
  type WireFrame,
} from "@hydra/protocol";
import { translate, type TranslateFn } from "../../i18n/index.js";
import { useTasksData, type UseTasksDataOptions, type UseTasksDataResult } from "./useTasksData.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useEffect,
    },
    useState,
    useRef,
    useCallback,
    useEffect,
  };
});

function renderHook<T>(fn: () => T): T {
  let result!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    result = fn();
    for (const eff of hookState.effects) {
      if (eff.fn) {
        eff.cleanup?.();
        const run = eff.fn;
        eff.fn = undefined;
        const cleanup = run();
        eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    }
    if (!hookState.dirty) break;
  }
  return result;
}

function unmountHook() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function resetHarness() {
  unmountHook();
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

const tEn: TranslateFn = (key, params) => translate("en", key, params);

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponses(machineId: string, suffix = "1") {
  const bots: ListBotsResponse = {
    machine_id: machineId,
    scopes: [],
    bots: [],
    groups: [],
    task_types: [],
  };
  const tasks: ListTasksResponse = {
    machine_id: machineId,
    tasks: [
      {
        id: `tsk-${suffix}`,
        root_id: `tsk-${suffix}`,
        hop_count: 0,
        type: "dev.code",
        title: `Task ${suffix}`,
        status: "running",
        project_root: "/repo/a",
        project_name: "repo-a",
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000000,
        open_ask_count: 1,
      },
    ],
    open_asks: [
      {
        id: `ask-${suffix}`,
        task_id: `tsk-${suffix}`,
        kind: "bot_question",
        prompt: "Proceed?",
        status: "open",
        created_at: 1700000000,
      },
    ],
  };
  const groups: ListTaskGroupsResponse = {
    machine_id: machineId,
    groups: [
      {
        id: `tg-${suffix}`,
        project_root: "/repo/a",
        project_name: "repo-a",
        title: `Group ${suffix}`,
        status: "pending_approval",
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000000,
        counts: { total: 1, staged: 1 },
      },
    ],
  };
  const metrics: TaskMetricsResponse = {
    machine_id: machineId,
    total_tasks: 8,
    running_tasks: 1,
    queued_tasks: 2,
    needs_you_tasks: 1,
    completed_tasks: 4,
    failed_tasks: 0,
    cancelled_tasks: 0,
    success_rate_pct: 100,
    avg_duration_sec: 42,
    gate_runs: 4,
    gate_failures: 0,
    gate_block_pct: 0,
    archived_count: 0,
  };
  const worktrees: ListWorktreesResponse = {
    machine_id: machineId,
    worktrees: [
      {
        task_id: `tsk-${suffix}`,
        task_title: `Task ${suffix}`,
        task_status: "running",
        bot_id: "dev-bot",
        project_root: "/repo/a",
        worktree_path: `/tmp/wt/${suffix}`,
        branch_name: `hydra/dev-bot/tsk-${suffix}`,
        exists_on_disk: true,
        created_at: 1700000000,
      },
    ],
  };
  const drafts: ListTaskHubDraftsResponse = {
    machine_id: machineId,
    jobs: [
      {
        job_id: `thdraft-${suffix}`,
        machine_id: machineId,
        mode: "workflow",
        scope_root: "/repo/a",
        project_name: "repo-a",
        status: "running",
        phase: "generating",
        prompt: `Build workflow ${suffix}`,
        cli: "agy",
        timeout_sec: 300,
        attempt: 1,
        created_at: 1700000000,
        started_at: 1700000001,
        updated_at: 1700000005,
      },
    ],
  };
  return { bots, tasks, groups, metrics, worktrees, drafts };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("useTasksData", () => {
  afterEach(() => {
    resetHarness();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads all 6 RPCs in parallel, populates state including draftJobs, and updates needs-you count", async () => {
    const data = makeResponses("m-1", "1");
    const rpc = vi.fn(async (_machineId: string, action: string) => {
      switch (action) {
        case "list_bots":
          return { payload: data.bots };
        case "list_tasks":
          return { payload: data.tasks };
        case ActionListTaskGroups:
          return { payload: data.groups };
        case "get_task_metrics":
          return { payload: data.metrics };
        case "list_worktrees":
          return { payload: data.worktrees };
        case ActionListTaskHubDrafts:
          return { payload: data.drafts };
        default:
          throw new Error(`unexpected action ${action}`);
      }
    });
    const client = {
      rpc,
      subscribeEvent: vi.fn(() => () => {}),
    } as unknown as HydraClient;
    const onNeedsYouCountChange = vi.fn();

    const opts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "/repo/a",
      onNeedsYouCountChange,
      t: tEn,
    };

    renderHook(() => useTasksData(opts));
    await flushMicrotasks();
    const res = renderHook(() => useTasksData(opts));

    expect(rpc).toHaveBeenCalledTimes(6);
    expect(rpc).toHaveBeenCalledWith("m-1", "list_bots", {});
    expect(rpc).toHaveBeenCalledWith("m-1", "list_tasks", { scope: "all", limit: 300 });
    expect(rpc).toHaveBeenCalledWith("m-1", ActionListTaskGroups, { scope: "all" });
    expect(rpc).toHaveBeenCalledWith("m-1", "get_task_metrics", { project_root: "/repo/a" });
    expect(rpc).toHaveBeenCalledWith("m-1", "list_worktrees", { project_root: "/repo/a" });
    expect(rpc).toHaveBeenCalledWith("m-1", ActionListTaskHubDrafts, {});

    expect(res.loading).toBe(false);
    expect(res.err).toBe("");
    expect(res.botsData).toEqual(data.bots);
    expect(res.tasksData).toEqual(data.tasks);
    expect(res.taskGroups).toEqual(data.groups.groups);
    expect(res.draftJobs).toEqual(data.drafts.jobs);
    expect(res.metrics).toEqual(data.metrics);
    expect(res.worktrees).toEqual(data.worktrees.worktrees);
    // 1 open ask + 1 pending_approval task group = 2
    expect(onNeedsYouCountChange).toHaveBeenCalledWith(2);
  });

  it("drops stale out-of-order responses using reqSeqRef guard", async () => {
    const firstTasksDef = deferred<{ payload: ListTasksResponse }>();
    const secondTasksDef = deferred<{ payload: ListTasksResponse }>();
    const r1 = makeResponses("m-1", "stale");
    const r2 = makeResponses("m-1", "fresh");
    let tasksCall = 0;

    const rpc = vi.fn((_machineId: string, action: string) => {
      if (action === "list_tasks") {
        tasksCall++;
        return tasksCall === 1 ? firstTasksDef.promise : secondTasksDef.promise;
      }
      const cur = tasksCall <= 1 ? r1 : r2;
      if (action === "list_bots") return Promise.resolve({ payload: cur.bots });
      if (action === ActionListTaskGroups) return Promise.resolve({ payload: cur.groups });
      if (action === "get_task_metrics") return Promise.resolve({ payload: cur.metrics });
      if (action === "list_worktrees") return Promise.resolve({ payload: cur.worktrees });
      return Promise.resolve({});
    });
    const client = {
      rpc,
      subscribeEvent: vi.fn(() => () => {}),
    } as unknown as HydraClient;
    const opts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "",
      t: tEn,
    };

    // Initial render starts request #1 (slow)
    const initial = renderHook(() => useTasksData(opts));
    // Trigger request #2 (faster)
    const secondPromise = initial.refreshAll();

    // Resolve request #2 first
    secondTasksDef.resolve({ payload: r2.tasks });
    await secondPromise;
    await flushMicrotasks();

    let state = renderHook(() => useTasksData(opts));
    expect(state.tasksData?.tasks[0]?.id).toBe("tsk-fresh");
    expect(state.loading).toBe(false);

    // Now resolve stale request #1; it must be ignored
    firstTasksDef.resolve({ payload: r1.tasks });
    await flushMicrotasks();

    state = renderHook(() => useTasksData(opts));
    expect(state.tasksData?.tasks[0]?.id).toBe("tsk-fresh");
    expect(state.loading).toBe(false);
  });

  it("resets data cleanly on machine switch and blocks late responses from previous machine", async () => {
    const m1TasksDef = deferred<{ payload: ListTasksResponse }>();
    const r1 = makeResponses("m-1", "m1");
    const rpc = vi.fn((machineId: string, action: string) => {
      if (machineId === "m-1" && action === "list_tasks") return m1TasksDef.promise;
      if (action === "list_bots") return Promise.resolve({ payload: r1.bots });
      if (action === ActionListTaskGroups) return Promise.resolve({ payload: r1.groups });
      if (action === "get_task_metrics") return Promise.resolve({ payload: r1.metrics });
      if (action === "list_worktrees") return Promise.resolve({ payload: r1.worktrees });
      return Promise.resolve({});
    });
    const client = {
      rpc,
      subscribeEvent: vi.fn(() => () => {}),
    } as unknown as HydraClient;
    const onMachineSwitch = vi.fn();

    let currentOpts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "/repo/a",
      onMachineSwitch,
      t: tEn,
    };

    renderHook(() => useTasksData(currentOpts));

    // Switch to offline machine m-2 while m-1 request is still in-flight
    currentOpts = {
      ...currentOpts,
      machineId: "m-2",
      machineOnline: false,
    };
    const afterSwitch: UseTasksDataResult = renderHook(() => useTasksData(currentOpts));
    expect(onMachineSwitch).toHaveBeenCalledTimes(1);
    expect(afterSwitch.botsData).toBeNull();
    expect(afterSwitch.tasksData).toBeNull();
    expect(afterSwitch.taskGroups).toEqual([]);
    expect(afterSwitch.draftJobs).toEqual([]);
    expect(afterSwitch.worktrees).toEqual([]);
    expect(afterSwitch.metrics).toBeNull();
    expect(afterSwitch.loading).toBe(false);

    // Late m-1 response arrives after switching to offline m-2 — must be dropped!
    m1TasksDef.resolve({ payload: r1.tasks });
    await flushMicrotasks();

    const finalState = renderHook(() => useTasksData(currentOpts));
    expect(finalState.tasksData).toBeNull();
    expect(finalState.botsData).toBeNull();
  });

  it("debounces machine-scoped WS refresh events and cleans up timer on unmount", async () => {
    vi.useFakeTimers();
    const data = makeResponses("m-1", "1");
    const rpc = vi.fn(async (_machineId: string, action: string) => {
      if (action === "list_bots") return { payload: data.bots };
      if (action === "list_tasks") return { payload: data.tasks };
      if (action === ActionListTaskGroups) return { payload: data.groups };
      if (action === "get_task_metrics") return { payload: data.metrics };
      if (action === ActionListTaskHubDrafts) return { payload: data.drafts };
      return { payload: data.worktrees };
    });

    let listener: ((frame: WireFrame) => void) | null = null;
    const unsub = vi.fn();
    const client = {
      rpc,
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        listener = cb;
        return unsub;
      }),
    } as unknown as HydraClient;

    const opts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "",
      t: tEn,
    };

    renderHook(() => useTasksData(opts));
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledTimes(6); // initial load

    // Event from another machine must be ignored
    listener!({ type: "event", machine_id: "m-other", action: "task.updated" });
    // Non-task event on same machine must be ignored
    listener!({ type: "event", machine_id: "m-1", action: "session.updated" });
    // taskhub.draft_job_updated must mutate draftJobs in place WITHOUT triggering full list_bots/list_tasks reload
    const updatedJob: TaskHubDraftJob = {
      ...data.drafts.jobs[0]!,
      phase: "validating",
      updated_at: 1700000010,
    };
    listener!({
      type: "event",
      machine_id: "m-1",
      action: EventTaskHubDraftJobUpdated,
      payload: { machine_id: "m-1", job: updatedJob },
    });
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledTimes(6);
    const afterDraftTick = renderHook(() => useTasksData(opts));
    expect(afterDraftTick.draftJobs[0]?.phase).toBe("validating");

    // Draft event from another machine must be ignored
    listener!({
      type: "event",
      machine_id: "m-other",
      action: EventTaskHubDraftJobUpdated,
      payload: {
        machine_id: "m-other",
        job: { ...updatedJob, job_id: "thdraft-other", machine_id: "m-other" },
      },
    });
    expect(renderHook(() => useTasksData(opts)).draftJobs.map((j) => j.job_id)).toEqual([
      "thdraft-1",
    ]);

    // Removed draft event removes job in place without RPC refresh
    listener!({
      type: "event",
      machine_id: "m-1",
      action: EventTaskHubDraftJobUpdated,
      payload: { machine_id: "m-1", job: updatedJob, removed: true },
    });
    expect(renderHook(() => useTasksData(opts)).draftJobs).toEqual([]);
    expect(rpc).toHaveBeenCalledTimes(6);

    // Burst of 3 task events within 250ms should coalesce into 1 refresh (6 RPCs)
    listener!({ type: "event", machine_id: "m-1", action: "task.updated" });
    vi.advanceTimersByTime(100);
    listener!({ type: "event", machine_id: "m-1", action: EventTaskGroupUpdated });
    vi.advanceTimersByTime(100);
    listener!({ type: "event", machine_id: "m-1", action: "bot.registry" });
    vi.advanceTimersByTime(249);
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledTimes(6);

    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledTimes(12);

    // Queue another debounced refresh, then unmount before 250ms elapses
    listener!({ type: "event", machine_id: "m-1", action: "task.updated" });
    unmountHook();
    expect(unsub).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledTimes(12);
  });

  it("captures RPC error payloads and thrown exceptions cleanly", async () => {
    const rpc = vi.fn(async () => {
      throw "network down";
    });
    const client = {
      rpc,
      subscribeEvent: vi.fn(() => () => {}),
    } as unknown as HydraClient;

    const opts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "",
      t: tEn,
    };

    renderHook(() => useTasksData(opts));
    await flushMicrotasks();
    const res = renderHook(() => useTasksData(opts));
    expect(res.err).toBe(tEn("tasks.loadFailed"));
    expect(res.loading).toBe(false);
  });

  it("[P1 race] monotonic merge prevents stale HTTP list_taskhub_drafts response from overwriting newer WS completed state", async () => {
    const data = makeResponses("m-1", "1");
    const draftsDef = deferred<{ payload: ListTaskHubDraftsResponse }>();
    let listener: ((frame: WireFrame) => void) | null = null;

    const rpc = vi.fn((_machineId: string, action: string) => {
      if (action === "list_bots") return Promise.resolve({ payload: data.bots });
      if (action === "list_tasks") return Promise.resolve({ payload: data.tasks });
      if (action === ActionListTaskGroups) return Promise.resolve({ payload: data.groups });
      if (action === "get_task_metrics") return Promise.resolve({ payload: data.metrics });
      if (action === "list_worktrees") return Promise.resolve({ payload: data.worktrees });
      if (action === ActionListTaskHubDrafts) return draftsDef.promise;
      return Promise.resolve({});
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        listener = cb;
        return () => {};
      }),
    } as unknown as HydraClient;

    const opts: UseTasksDataOptions = {
      client,
      machineId: "m-1",
      machineOnline: true,
      selectedScope: "",
      t: tEn,
    };

    renderHook(() => useTasksData(opts));

    // WS pushes completed state while initial list_taskhub_drafts HTTP RPC is still in flight
    const wsCompletedJob: TaskHubDraftJob = {
      ...data.drafts.jobs[0]!,
      status: "completed",
      phase: "ready",
      updated_at: 1700000050,
    };
    listener!({
      type: "event",
      machine_id: "m-1",
      action: EventTaskHubDraftJobUpdated,
      payload: { machine_id: "m-1", job: wsCompletedJob },
    });
    expect(renderHook(() => useTasksData(opts)).draftJobs[0]?.status).toBe("completed");

    // Now the in-flight HTTP list_taskhub_drafts returns a stale `queued` snapshot for the same job
    draftsDef.resolve({
      payload: {
        machine_id: "m-1",
        jobs: [
          {
            ...data.drafts.jobs[0]!,
            status: "queued",
            phase: "queued",
            updated_at: 1700000001,
          },
        ],
      },
    });
    await flushMicrotasks();

    const finalState = renderHook(() => useTasksData(opts));
    expect(finalState.draftJobs[0]?.status).toBe("completed");
    expect(finalState.draftJobs[0]?.phase).toBe("ready");
  });
});
