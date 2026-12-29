import { describe, expect, it } from "vitest";
import type {
  BotGroupSummary,
  BotSummary,
  ListBotsResponse,
  MachineInfo,
  TaskAskItem,
  TaskGroupSummary,
  TaskSummary,
} from "@hydra/protocol";
import {
  buildPendingGroupsByScope,
  buildTaskCountByScope,
  groupGlobalTasksByProject,
  indexBotsByScopeAndId,
  indexTasksById,
  resolveActiveMachine,
  resolveTaskScopes,
  selectPendingApprovalGroups,
  selectScopedBots,
  selectScopedGroups,
  selectScopedOpenAsks,
  selectScopedTaskGroups,
  selectScopedTasks,
} from "./tasksSelectors.js";

const makeMachine = (overrides: Partial<MachineInfo>): MachineInfo => ({
  machine_id: "m-1",
  name: "Machine 1",
  os: "darwin",
  online: true,
  mode: "control",
  last_seen_at: 1700000000,
  ...overrides,
});

const makeTask = (overrides: Partial<TaskSummary>): TaskSummary => ({
  id: "tsk-1",
  root_id: "tsk-1",
  hop_count: 0,
  type: "dev.code",
  title: "Task 1",
  status: "ready",
  project_root: "/repo/a",
  project_name: "repo-a",
  created_by: "owner",
  created_at: 1700000000,
  updated_at: 1700000000,
  open_ask_count: 0,
  ...overrides,
});

const makeBot = (overrides: Partial<BotSummary>): BotSummary => ({
  id: "dev-bot",
  name: "Dev Bot",
  scope_root: "/repo/a",
  enabled: true,
  trust_status: "trusted",
  config_hash: "sha256:test",
  accepts: ["dev.code"],
  emits: ["code.review"],
  group_id: "grp-1",
  runtime: { cli: "agy" },
  workspace: { mode: "worktree" },
  permissions: {
    cli_permission: "default",
    emit_tasks: true,
    notify_owner: true,
    approval_on_start: false,
    approval_on_complete: false,
  },
  max_concurrency: 1,
  max_retries: 2,
  max_hops: 5,
  active_runs: 0,
  ...overrides,
});

const makeBotGroup = (overrides: Partial<BotGroupSummary>): BotGroupSummary => ({
  id: "grp-1",
  name: "Dev Pipeline",
  scope_root: "/repo/a",
  bot_ids: ["dev-bot"],
  edges: [],
  entry_types: ["dev.code"],
  has_cycle: false,
  ...overrides,
});

const makeTaskGroup = (overrides: Partial<TaskGroupSummary>): TaskGroupSummary => ({
  id: "tg-1",
  project_root: "/repo/a",
  project_name: "repo-a",
  title: "Group 1",
  status: "active",
  created_by: "owner",
  created_at: 1700000000,
  updated_at: 1700000000,
  counts: { total: 1 },
  ...overrides,
});

describe("tasksSelectors", () => {
  describe("resolveActiveMachine", () => {
    it("returns null when machine list is empty", () => {
      expect(resolveActiveMachine([], "m-1")).toBeNull();
    });

    it("prefers explicitly selected machine even when offline", () => {
      const m1 = makeMachine({ machine_id: "m-1", online: true });
      const m2 = makeMachine({ machine_id: "m-2", online: false });
      expect(resolveActiveMachine([m1, m2], "m-2")).toBe(m2);
    });

    it("falls back to first online machine, then first machine when all offline", () => {
      const off1 = makeMachine({ machine_id: "m-1", online: false });
      const on2 = makeMachine({ machine_id: "m-2", online: true });
      expect(resolveActiveMachine([off1, on2], "missing")).toBe(on2);
      expect(resolveActiveMachine([off1], null)).toBe(off1);
    });
  });

  describe("resolveTaskScopes", () => {
    it("returns Global fallback scope when botsData is null or has empty scopes", () => {
      const fallback = resolveTaskScopes(null);
      expect(fallback).toEqual([
        {
          scope_root: "",
          name: "Global",
          is_git_repo: false,
          bot_count: 0,
          running_tasks: 0,
          needs_you_count: 0,
        },
      ]);

      const emptyResp: ListBotsResponse = {
        machine_id: "m-1",
        scopes: [],
        bots: [],
        groups: [],
        task_types: [],
      };
      expect(resolveTaskScopes(emptyResp)).toEqual(fallback);
    });

    it("returns scopes verbatim when present", () => {
      const scopes = [
        {
          scope_root: "",
          name: "Global",
          is_git_repo: false,
          bot_count: 1,
          running_tasks: 0,
          needs_you_count: 0,
        },
        {
          scope_root: "/repo/a",
          name: "repo-a",
          is_git_repo: true,
          bot_count: 2,
          running_tasks: 1,
          needs_you_count: 0,
        },
      ];
      expect(
        resolveTaskScopes({
          machine_id: "m-1",
          scopes,
          bots: [],
          groups: [],
          task_types: [],
        })
      ).toBe(scopes);
    });
  });

  describe("scope filtering & lookup selectors", () => {
    const tGlobal = makeTask({ id: "tsk-g", project_root: "", project_name: "", status: "running" });
    const tA1 = makeTask({ id: "tsk-a1", project_root: "/repo/a", status: "running", group_id: "grp-1" });
    const tA2 = makeTask({ id: "tsk-a2", project_root: "/repo/a", status: "failed", group_id: "grp-2" });
    const tB1 = makeTask({ id: "tsk-b1", project_root: "/repo/b", project_name: "repo-b", status: "ready" });
    const allTasks = [tGlobal, tA1, tA2, tB1];

    it("counts tasks per non-empty project_root", () => {
      const counts = buildTaskCountByScope(allTasks);
      expect(counts.get("/repo/a")).toBe(2);
      expect(counts.get("/repo/b")).toBe(1);
      expect(counts.has("")).toBe(false);
    });

    it("filters tasks by scope, statusFilter, and project-only groupFilter", () => {
      // Global view ignores groupFilter but honors statusFilter
      expect(selectScopedTasks(allTasks, "", "all", "grp-1").map((t) => t.id)).toEqual([
        "tsk-g",
        "tsk-a1",
        "tsk-a2",
        "tsk-b1",
      ]);
      expect(selectScopedTasks(allTasks, "", "running", "grp-1").map((t) => t.id)).toEqual([
        "tsk-g",
        "tsk-a1",
      ]);

      // Project view honors both statusFilter and groupFilter
      expect(selectScopedTasks(allTasks, "/repo/a", "all", "all").map((t) => t.id)).toEqual([
        "tsk-a1",
        "tsk-a2",
      ]);
      expect(selectScopedTasks(allTasks, "/repo/a", "all", "grp-2").map((t) => t.id)).toEqual([
        "tsk-a2",
      ]);
      expect(selectScopedTasks(allTasks, "/repo/a", "running", "grp-1").map((t) => t.id)).toEqual([
        "tsk-a1",
      ]);
    });

    it("filters bots, bot groups, task groups, and open asks by scope", () => {
      const botG = makeBot({ id: "ops", scope_root: "" });
      const botA = makeBot({ id: "dev", scope_root: "/repo/a" });
      const botB = makeBot({ id: "qa", scope_root: "/repo/b" });
      expect(selectScopedBots([botG, botA, botB], "")).toHaveLength(3);
      expect(selectScopedBots([botG, botA, botB], "/repo/a")).toEqual([botA]);

      const grpG = makeBotGroup({ id: "g-global", scope_root: "" });
      const grpA = makeBotGroup({ id: "g-a", scope_root: "/repo/a" });
      expect(selectScopedGroups([grpG, grpA], "")).toEqual([grpG]);
      expect(selectScopedGroups([grpG, grpA], "/repo/a")).toEqual([grpA]);

      const tgA = makeTaskGroup({ id: "tg-a", project_root: "/repo/a", status: "pending_approval" });
      const tgB = makeTaskGroup({ id: "tg-b", project_root: "/repo/b", status: "active" });
      const tgA2 = makeTaskGroup({ id: "tg-a2", project_root: "/repo/a", status: "pending_approval" });
      expect(selectScopedTaskGroups([tgA, tgB, tgA2], "")).toHaveLength(3);
      expect(selectScopedTaskGroups([tgA, tgB, tgA2], "/repo/b")).toEqual([tgB]);

      const pending = selectPendingApprovalGroups([tgA, tgB, tgA2]);
      expect(pending.map((g) => g.id)).toEqual(["tg-a", "tg-a2"]);
      const pendingByScope = buildPendingGroupsByScope(pending);
      expect(pendingByScope.get("/repo/a")).toBe(2);
      expect(pendingByScope.get("/repo/b")).toBeUndefined();

      const asks: TaskAskItem[] = [
        { id: "ask-1", task_id: "tsk-a1", kind: "bot_question", prompt: "A?", status: "open", created_at: 1 },
        { id: "ask-2", task_id: "tsk-b1", kind: "bot_question", prompt: "B?", status: "open", created_at: 2 },
      ];
      expect(selectScopedOpenAsks(asks, allTasks, "")).toHaveLength(2);
      expect(selectScopedOpenAsks(asks, allTasks, "/repo/a").map((a) => a.id)).toEqual(["ask-1"]);

      expect(indexTasksById(allTasks).get("tsk-b1")).toBe(tB1);
      expect(indexBotsByScopeAndId([botA, botB]).get("/repo/a|dev")).toBe(botA);
    });
  });

  describe("groupGlobalTasksByProject", () => {
    it("groups tasks and task groups by project_root and respects statusFilter for group-only projects", () => {
      const tGlobal = makeTask({ id: "tsk-g", project_root: "", project_name: "" });
      const tA = makeTask({ id: "tsk-a", project_root: "/repo/a", project_name: "Repo A" });
      const tgA = makeTaskGroup({ id: "tg-a", project_root: "/repo/a", project_name: "Repo A" });
      const tgEmptyProject = makeTaskGroup({
        id: "tg-c",
        project_root: "/repo/c",
        project_name: "",
      });

      const allStatus = groupGlobalTasksByProject(
        [tGlobal, tA],
        [tgA, tgEmptyProject],
        "all",
        "Global"
      );
      expect(allStatus).toHaveLength(3);
      expect(allStatus[0]).toEqual({ name: "Global", root: "", tasks: [tGlobal], groups: [] });
      expect(allStatus[1]).toEqual({ name: "Repo A", root: "/repo/a", tasks: [tA], groups: [tgA] });
      expect(allStatus[2]).toEqual({
        name: "/repo/c",
        root: "/repo/c",
        tasks: [],
        groups: [tgEmptyProject],
      });

      const filtered = groupGlobalTasksByProject(
        [tA],
        [tgA, tgEmptyProject],
        "running",
        "Global"
      );
      expect(filtered).toHaveLength(1);
      expect(filtered[0]).toEqual({ name: "Repo A", root: "/repo/a", tasks: [tA], groups: [tgA] });
    });
  });
});
