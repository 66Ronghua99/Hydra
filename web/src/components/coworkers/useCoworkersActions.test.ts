import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionAIDraftCoworker,
  ActionCancelCoworkerDraft,
  ActionCreateWorkroomSchedule,
  ActionDeleteWorkroomSchedule,
  ActionDismissCoworkerDraft,
  ActionTriggerWorkroomSchedule,
  ActionUpdateWorkroomSchedule,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type VaultKeyManager,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { translate } from "../../i18n/index.js";
import type { TranslateFn } from "../../i18n/index.js";
import {
  useCoworkersActions,
  type UseCoworkersActionsOptions,
} from "./useCoworkersActions.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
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

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useCallback,
    },
    useState,
    useCallback,
  };
});

function renderHook<T>(fn: () => T): T {
  hookState.cursor = 0;
  hookState.dirty = false;
  return fn();
}

function resetHarness() {
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
}

const tEn: TranslateFn = (key, params) => translate("en", key, params);

const activeMachine: MachineInfo = {
  machine_id: "m1",
  name: "Mac Studio",
  os: "darwin",
  online: true,
  mode: "control",
  last_seen_at: 1700000500,
};

const targetMachine: MachineInfo = {
  machine_id: "m2",
  name: "Linux Box",
  os: "linux",
  online: true,
  mode: "control",
  last_seen_at: 1700000500,
};

const sampleCoworker: CoworkerSummary = {
  id: "staff-eng",
  scope_root: "",
  name: "Staff Engineer",
  title: "Builder",
  avatar: "🛠️",
  color: "info",
  description: "Builds systems",
  runtime: { cli: "agy", model: "gemini-4-neon", effort: "high" },
  permissions: { cli_permission: "workspace-write" },
  skills: ["go"],
  trust_status: "trusted",
  config_hash: "sha256:aaa",
  updated_at: 1700000000,
};

const sampleCoworkerDetail: CoworkerDetail = {
  summary: sampleCoworker,
  soul_md: "# Staff Engineer\nShip clean code.",
  memory_md: "Remembers architecture.",
};

const primaryMount: WorkroomWorkspaceMount = {
  id: "ws-1",
  path: "/repo/hydra",
  label: "Hydra",
  access: "rw",
  is_primary: true,
  git_worktree: {
    enabled: true,
    branch: "feat/test",
    worktree_path: "/repo/hydra-wt",
  },
};

const sampleWorkroom: WorkroomSummary = {
  id: "wr-1",
  title: "Refactor Room",
  status: "active",
  workspaces: [primaryMount],
  max_autonomous_turns: 20,
  soft_escalate_turns: 10,
  autonomous_turns_since_owner: 0,
  needs_owner_attention: false,
  members: [],
  message_count: 1,
  created_at: 1700000000,
  updated_at: 1700000100,
};

function createBaseOptions(
  overrides: Partial<UseCoworkersActionsOptions> = {}
): UseCoworkersActionsOptions {
  const client = {
    rpc: vi.fn().mockResolvedValue({ payload: { ok: true } }),
    getCoworker: vi.fn().mockResolvedValue({ payload: { coworker: sampleCoworkerDetail } }),
  } as unknown as HydraClient;

  const vault = {
    isUnlocked: vi.fn().mockReturnValue(true),
    signWriteEnvelope: vi
      .fn()
      .mockImplementation(async (machineId: string, action: string, payload: unknown) => ({
        machine_id: machineId,
        action,
        payload,
      })),
  } as unknown as VaultKeyManager;

  return {
    client,
    vault,
    activeMachine,
    activeMachineId: "m1",
    selectedWorkroom: sampleWorkroom,
    onRequestUnlock: vi.fn(),
    setError: vi.fn(),
    setRoomActionErr: vi.fn(),
    setDraftJobs: vi.fn(),
    handleWorkroomUpdated: vi.fn(),
    onOpenTransferModal: vi.fn(),
    t: tEn,
    ...overrides,
  };
}

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
});

describe("useCoworkersActions", () => {
  it("reports partial export failures with failed coworker IDs and opens push modal on success", async () => {
    const coworkerB: CoworkerSummary = {
      ...sampleCoworker,
      id: "sec-auditor",
      name: "Security Auditor",
    };

    const getCoworker = vi
      .fn()
      .mockResolvedValueOnce({ payload: { coworker: sampleCoworkerDetail } })
      .mockResolvedValueOnce({ error: { code: "not_found", message: "missing" } });

    const opts = createBaseOptions({
      client: {
        rpc: vi.fn(),
        getCoworker,
      } as unknown as HydraClient,
    });

    const actions = renderHook(() => useCoworkersActions(opts));

    await expect(
      actions.handleExportCoworkers([sampleCoworker, coworkerB], { kind: "copy" }, { includeMemory: false })
    ).rejects.toThrow("@sec-auditor");

    // Successful push_machine opens transfer modal with built bundle
    getCoworker.mockReset();
    getCoworker.mockResolvedValue({ payload: { coworker: sampleCoworkerDetail } });

    await actions.handleExportCoworkers(
      [sampleCoworker],
      { kind: "push", targetMachine },
      { includeMemory: true }
    );

    expect(opts.onOpenTransferModal).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "push_machine",
        targetMachine,
        sourceMachineName: "Mac Studio",
        initialBundle: expect.objectContaining({
          coworkers: [
            expect.objectContaining({
              id: "staff-eng",
              memory_md: "Remembers architecture.",
            }),
          ],
        }),
      })
    );
  });

  it("retries failed draft jobs forwarding effort and dismisses the old job", async () => {
    const failedJob: CoworkerDraftJob = {
      job_id: "draft-old",
      machine_id: "m1",
      status: "failed",
      prompt: "Create strict auditor",
      cli: "codex",
      model: "gpt-5.4",
      effort: "max",
      started_at: 1700000000,
      updated_at: 1700000010,
      error: "timeout",
    };
    const nextJob: CoworkerDraftJob = {
      ...failedJob,
      job_id: "draft-new",
      status: "running",
      error: undefined,
    };

    let jobsState: CoworkerDraftJob[] = [failedJob];
    const setDraftJobs = vi.fn((updater) => {
      jobsState = typeof updater === "function" ? updater(jobsState) : updater;
    });

    const opts = createBaseOptions({
      client: {
        rpc: vi.fn().mockResolvedValue({ payload: { ok: true, job: nextJob } }),
        getCoworker: vi.fn(),
      } as unknown as HydraClient,
      setDraftJobs,
    });

    const actions = renderHook(() => useCoworkersActions(opts));
    await actions.handleRetryDraftJob(failedJob);

    expect(opts.vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionAIDraftCoworker,
      {
        prompt: "Create strict auditor",
        cli: "codex",
        model: "gpt-5.4",
        effort: "max",
        scope_root: undefined,
      }
    );
    expect(opts.vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionDismissCoworkerDraft,
      { job_id: "draft-old" }
    );
    expect(jobsState.map((j) => j.job_id)).toEqual(["draft-new"]);
  });

  it("cancels and dismisses draft jobs via signed RPC and removes them on success", async () => {
    let jobsState: CoworkerDraftJob[] = [
      {
        job_id: "draft-1",
        machine_id: "m1",
        status: "running",
        prompt: "A",
        cli: "codex",
        started_at: 1,
        updated_at: 1,
      },
      {
        job_id: "draft-2",
        machine_id: "m1",
        status: "failed",
        prompt: "B",
        cli: "codex",
        started_at: 2,
        updated_at: 2,
      },
    ];
    const setDraftJobs = vi.fn((updater) => {
      jobsState = typeof updater === "function" ? updater(jobsState) : updater;
    });

    const opts = createBaseOptions({ setDraftJobs });
    const actions = renderHook(() => useCoworkersActions(opts));

    await actions.handleCancelDraftJob("draft-1");
    expect(opts.vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionCancelCoworkerDraft,
      { job_id: "draft-1" }
    );
    expect(jobsState.map((j) => j.job_id)).toEqual(["draft-2"]);

    await actions.handleDismissDraftJob("draft-2");
    expect(opts.vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionDismissCoworkerDraft,
      { job_id: "draft-2" }
    );
    expect(jobsState).toEqual([]);
  });

  it("dispatches signed room lifecycle actions, updates workroom, and surfaces errors or lock state", async () => {
    const updatedRoom: WorkroomSummary = { ...sampleWorkroom, status: "paused" };
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ payload: { workroom: updatedRoom } })
      .mockResolvedValueOnce({ error: { code: "denied", message: "Forbidden" } });

    const opts = createBaseOptions({
      client: { rpc, getCoworker: vi.fn() } as unknown as HydraClient,
    });

    const actions = renderHook(() => useCoworkersActions(opts));

    const ok = await actions.runRoomLifecycleAction("pause", "workroom.pause", {
      room_id: "wr-1",
    });
    expect(ok).toBe(true);
    expect(opts.handleWorkroomUpdated).toHaveBeenCalledWith(updatedRoom);

    const failed = await actions.runRoomLifecycleAction("archive", "workroom.archive", {
      room_id: "wr-1",
    });
    expect(failed).toBe(false);
    expect(opts.setRoomActionErr).toHaveBeenCalledWith("Forbidden");

    // Locked vault requests unlock and returns false without RPC
    const lockedOpts = createBaseOptions({
      vault: {
        isUnlocked: vi.fn().mockReturnValue(false),
        signWriteEnvelope: vi.fn(),
      } as unknown as VaultKeyManager,
    });
    resetHarness();
    const lockedActions = renderHook(() => useCoworkersActions(lockedOpts));
    const lockedResult = await lockedActions.runRoomLifecycleAction("pause", "workroom.pause", {
      room_id: "wr-1",
    });
    expect(lockedResult).toBe(false);
    expect(lockedOpts.onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(lockedOpts.client.rpc).not.toHaveBeenCalled();
  });

  it("falls back to inline file/diff modals when parent workbench callbacks are omitted and delegates when provided", () => {
    const fileLink: ParsedFileLink = {
      path: "src/app.ts",
      startLine: 10,
      endLine: 20,
    };

    // 1. Inline fallback mode (no parent callbacks)
    const inlineOpts = createBaseOptions();
    let actions = renderHook(() => useCoworkersActions(inlineOpts));

    actions.handleBrowseWorkspaceMount(primaryMount);
    actions = renderHook(() => useCoworkersActions(inlineOpts));
    expect(actions.inlineFileModal).toEqual({ projectPath: "/repo/hydra-wt" });

    actions.handleOpenWorkspaceMountDiff(primaryMount);
    actions = renderHook(() => useCoworkersActions(inlineOpts));
    expect(actions.inlineDiffModal).toEqual({ projectPath: "/repo/hydra-wt" });

    actions.handleOpenFeedFileLink(fileLink);
    actions = renderHook(() => useCoworkersActions(inlineOpts));
    expect(actions.inlineFileModal).toEqual({
      projectPath: "/repo/hydra-wt",
      filePath: "src/app.ts",
      highlightStart: 10,
      highlightEnd: 20,
    });

    // 2. Delegated workbench mode (callbacks provided)
    resetHarness();
    const onBrowseWorkspace = vi.fn();
    const onOpenWorkspaceDiff = vi.fn();
    const onOpenFileLink = vi.fn();
    const delegatedOpts = createBaseOptions({
      onBrowseWorkspace,
      onOpenWorkspaceDiff,
      onOpenFileLink,
    });
    actions = renderHook(() => useCoworkersActions(delegatedOpts));

    actions.handleBrowseWorkspaceMount(primaryMount);
    actions.handleOpenWorkspaceMountDiff(primaryMount);
    actions.handleOpenFeedFileLink(fileLink);

    expect(onBrowseWorkspace).toHaveBeenCalledWith({
      machineId: "m1",
      roomId: "wr-1",
      mount: primaryMount,
      effectivePath: "/repo/hydra-wt",
    });
    expect(onOpenWorkspaceDiff).toHaveBeenCalledWith({
      machineId: "m1",
      mount: primaryMount,
      effectivePath: "/repo/hydra-wt",
    });
    expect(onOpenFileLink).toHaveBeenCalledWith({
      machineId: "m1",
      projectPath: "/repo/hydra-wt",
      projectName: "Hydra",
      link: fileLink,
    });
    expect(actions.inlineFileModal).toBeNull();
    expect(actions.inlineDiffModal).toBeNull();
  });

  it("signs and dispatches create, update, delete, and trigger schedule RPCs with local state sync", async () => {
    const sampleSchedule: WorkroomSchedule = {
      id: "sch-new",
      room_id: "wr-1",
      name: "Daily Standup",
      cron_expr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      recipients: ["all"],
      prompt_md: "Post standup update",
      enabled: true,
      skip_if_busy: true,
      created_by_type: "owner",
      created_by_id: "owner",
      run_count: 1,
      created_at: 1700000000,
      updated_at: 1700000000,
    };
    const manualMsg: WorkroomMessage = {
      id: 99,
      room_id: "wr-1",
      sender_type: "schedule",
      sender_id: "sch-new",
      recipients: ["all"],
      kind: "message",
      body_md: "Post standup update",
      meta: { schedule_id: "sch-new", schedule_name: "Daily Standup", manual_trigger: true },
      created_at: 1700000100,
    };

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionCreateWorkroomSchedule || action === ActionUpdateWorkroomSchedule) {
        return { payload: { ok: true, schedule: sampleSchedule } };
      }
      if (action === ActionTriggerWorkroomSchedule) {
        return { payload: { ok: true, schedule: sampleSchedule, message: manualMsg } };
      }
      return { payload: { ok: true } };
    });
    const signWriteEnvelope = vi.fn(async (_mid: string, _action: string, payload: unknown) => ({
      payload,
      signature: "sig",
      nonce: "n1",
      ts: 1700000000,
    }));
    const applyScheduleUpsert = vi.fn();
    const applyScheduleRemoved = vi.fn();
    const handleMessagePosted = vi.fn();

    const opts = createBaseOptions({
      client: { rpc } as unknown as HydraClient,
      vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
      applyScheduleUpsert,
      applyScheduleRemoved,
      handleMessagePosted,
    });
    const actions = renderHook(() => useCoworkersActions(opts));

    const cRes = await actions.createWorkroomSchedule({
      room_id: "wr-1",
      name: "Daily Standup",
      cron_expr: "0 9 * * 1-5",
      timezone: "Asia/Shanghai",
      recipients: ["all"],
      prompt_md: "Post standup update",
    });
    expect(cRes.ok).toBe(true);
    expect(signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionCreateWorkroomSchedule,
      expect.objectContaining({ room_id: "wr-1", name: "Daily Standup" })
    );
    expect(applyScheduleUpsert).toHaveBeenCalledWith(sampleSchedule);

    const uRes = await actions.updateWorkroomSchedule({
      room_id: "wr-1",
      schedule_id: "sch-new",
      enabled: false,
    });
    expect(uRes.ok).toBe(true);
    expect(signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionUpdateWorkroomSchedule,
      expect.objectContaining({ schedule_id: "sch-new", enabled: false })
    );

    const tRes = await actions.triggerWorkroomSchedule("wr-1", "sch-new");
    expect(tRes.ok).toBe(true);
    expect(signWriteEnvelope).toHaveBeenCalledWith("m1", ActionTriggerWorkroomSchedule, {
      room_id: "wr-1",
      schedule_id: "sch-new",
    });
    expect(handleMessagePosted).toHaveBeenCalledWith({ ok: true, message: manualMsg });

    const dRes = await actions.deleteWorkroomSchedule("wr-1", "sch-new");
    expect(dRes.ok).toBe(true);
    expect(signWriteEnvelope).toHaveBeenCalledWith("m1", ActionDeleteWorkroomSchedule, {
      room_id: "wr-1",
      schedule_id: "sch-new",
    });
    expect(applyScheduleRemoved).toHaveBeenCalledWith("wr-1", "sch-new");
  });

  it("resolves multi-workspace, absolute, and 0-workspace feed file links with explicit error reporting", () => {
    const onOpenFileLink = vi.fn();
    const setRoomActionErr = vi.fn();
    const multiRoom: WorkroomSummary = {
      id: "wr-1",
      title: "Multi",
      status: "active",
      workspaces: [
        {
          id: "app",
          path: "/repo/app",
          label: "App",
          access: "rw",
          is_primary: true,
        },
        {
          id: "docs",
          path: "/repo/docs",
          label: "Docs",
          access: "ro",
          is_primary: false,
        },
      ],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 0,
      created_at: 1700000000,
      updated_at: 1700000000,
    };

    const opts = createBaseOptions({
      selectedWorkroom: multiRoom,
      onOpenFileLink,
      setRoomActionErr,
    });
    const actions = renderHook(() => useCoworkersActions(opts));

    // 1. Preferred workspace ID routes relative path to secondary mount
    actions.handleOpenFeedFileLink({ path: "spec.pdf" }, "docs");
    expect(onOpenFileLink).toHaveBeenLastCalledWith({
      machineId: "m1",
      projectPath: "/repo/docs",
      projectName: "Docs",
      link: { path: "spec.pdf" },
    });

    // 2. External absolute path splits into dirname + basename
    actions.handleOpenFeedFileLink({ path: "/Users/dev/shared/diagram.png" });
    expect(onOpenFileLink).toHaveBeenLastCalledWith({
      machineId: "m1",
      projectPath: "/Users/dev/shared",
      projectName: "shared",
      link: { path: "diagram.png" },
    });

    // 3. 0-workspace room with relative path reports explicit error via setRoomActionErr
    resetHarness();
    const noWsErr = vi.fn();
    const noWsOpen = vi.fn();
    const noWsActions = renderHook(() =>
      useCoworkersActions(
        createBaseOptions({
          selectedWorkroom: { ...multiRoom, workspaces: [] },
          onOpenFileLink: noWsOpen,
          setRoomActionErr: noWsErr,
        })
      )
    );
    noWsActions.handleOpenFeedFileLink({ path: "README.md" });
    expect(noWsOpen).not.toHaveBeenCalled();
    expect(noWsErr).toHaveBeenCalledWith(expect.stringContaining("README.md"));
  });
});
