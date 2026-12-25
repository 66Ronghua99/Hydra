import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionApplyTaskHubDraft,
  ActionCancelTaskHubDraft,
  ActionDismissTaskHubDraft,
  ActionGetTaskHubDraft,
  ActionRetryTaskHubDraft,
  ActionStartTaskHubDraft,
  EventTaskHubDraftJobUpdated,
  type CLICatalog,
  type DraftBotSpec,
  type HydraClient,
  type MachineInfo,
  type ProjectScopeSummary,
  type TaskHubDraftJob,
  type VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { TasksView } from "../../views/TasksView.js";
import { NewTaskModal } from "../NewTaskModal.js";
import { ColdStartCard, GlobalBotsSection } from "./BotRegistryPanels.js";
import { WorkflowGraphPanel } from "./workflow/WorkflowGraphPanel.js";
import {
  applyTaskHubDraftJobEvent,
  classifyGlobalTaskEvent,
  computeDraftElapsedSec,
  defaultDraftTimeoutSec,
  getDraftBotSecurityHighlights,
  getDraftTaskSecurityHighlights,
  mergeTaskHubDraftJob,
  shouldRefreshTasksOnEvent,
  upsertTaskHubDraftJob,
} from "./tasksUtils.js";
import {
  partitionDraftJobsForScope,
  TaskHubDraftJobsStrip,
} from "./TaskHubDraftJobsStrip.js";
import { AIDraftComposeStep } from "./AIDraftComposeStep.js";
import { AIDraftProgressStep } from "./AIDraftProgressStep.js";
import { AIDraftPreviewStep } from "./AIDraftPreviewStep.js";
import { AIDraftTaskHubModal } from "./AIDraftTaskHubModal.js";

const hookState = vi.hoisted(() => ({
  enabled: false,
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
    if (!hookState.enabled) return actual.useState(init as never);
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
    if (!hookState.enabled) return actual.useRef(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookState.enabled) return actual.useCallback(fn as never, deps as never);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookState.enabled) return actual.useMemo(fn as never, deps as never);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { val: fn(), deps };
    }
    return (hookState.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookState.enabled) return actual.useEffect(fn as never, deps as never);
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useContext = ((ctx: unknown) => {
    if (!hookState.enabled) return actual.useContext(ctx as never);
    return (ctx as { _currentValue?: unknown })._currentValue;
  }) as unknown as typeof actual.useContext;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
      useContext,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
    useContext,
  };
});

function resetHarness() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
  hookState.enabled = false;
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

function renderWithHarness<T>(fn: () => T): T {
  hookState.enabled = true;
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
  hookState.enabled = false;
  return result;
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

type AnyEl = React.ReactElement<Record<string, unknown>>;

function findByTestId(node: React.ReactNode, testId: string): AnyEl | undefined {
  let found: AnyEl | undefined;
  const walk = (n: React.ReactNode) => {
    if (found || n === null || n === undefined || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      for (const c of n) walk(c);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (n.props["data-testid"] === testId) {
        found = n;
        return;
      }
      if (typeof n.type === "function") {
        // Only walk children of rendered elements; for nested function components invoke safely if needed
      }
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return found;
}

const SAMPLE_SCOPES: ProjectScopeSummary[] = [
  {
    scope_root: "",
    name: "Global",
    is_git_repo: false,
    bot_count: 0,
    running_tasks: 0,
    needs_you_count: 0,
  },
  {
    scope_root: "/repo/hydra",
    name: "Hydra",
    is_git_repo: true,
    bot_count: 1,
    running_tasks: 0,
    needs_you_count: 0,
  },
  {
    scope_root: "/tmp/notes",
    name: "Notes",
    is_git_repo: false,
    bot_count: 0,
    running_tasks: 0,
    needs_you_count: 0,
  },
];

const SAMPLE_CATALOG: CLICatalog = {
  agent_type: "agy",
  native_supported: true,
  allow_full_access: false,
  default_permission: "default",
  default_model: "gemini-4-neon",
  default_effort: "high",
  models: [
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      supported_efforts: ["low", "medium", "high"],
      default_effort: "high",
    },
    {
      id: "gemini-4-flash",
      name: "Gemini 4 Flash",
      supported_efforts: ["low", "medium"],
      default_effort: "medium",
    },
  ],
  efforts: ["low", "medium", "high"],
};

function makeBotSpec(overrides: Partial<DraftBotSpec> = {}): DraftBotSpec {
  return {
    id: "dev-bot",
    name: "Dev Bot",
    description: "Implements features in isolated worktrees",
    accepts: ["dev.code"],
    emits: ["code.review"],
    runtime: { cli: "agy", model: "gemini-4-neon", effort: "high" },
    workspace: { mode: "worktree" },
    permissions: {
      cli_permission: "workspace-write",
      emit_tasks: true,
      notify_owner: true,
      approval_on_start: false,
      approval_on_complete: false,
    },
    gates: [{ name: "unit-tests", cmd: "go test -race ./...", timeout_sec: 120 }],
    triggers: [
      {
        id: "nightly",
        schedule: "0 3 * * *",
        task_type: "dev.code",
        title: "Nightly check",
      },
    ],
    budget: {
      max_concurrency: 2,
      max_retries: 1,
      max_hops: 5,
      rate_limit_per_hour: 10,
      locks: [{ key: "repo-build", limit: 1 }],
    },
    soul_md: "# Dev Bot\nWrite clean minimal diffs.",
    memory_md: "# Memory\nAlways run tests.",
    ...overrides,
  };
}

function makeDraftJob(overrides: Partial<TaskHubDraftJob> = {}): TaskHubDraftJob {
  return {
    job_id: "thdraft-abc123",
    machine_id: "m-1",
    mode: "workflow",
    scope_root: "/repo/hydra",
    project_name: "Hydra",
    status: "completed",
    phase: "ready",
    prompt: "Create a Dev -> Review -> Merge PR pipeline",
    cli: "agy",
    model: "gemini-4-neon",
    effort: "high",
    timeout_sec: 300,
    attempt: 1,
    created_at: 1700000000,
    started_at: 1700000002,
    updated_at: 1700000030,
    completed_at: 1700000030,
    summary: "2-bot PR pipeline with kickoff task",
    validation_valid: true,
    error_count: 0,
    warning_count: 1,
    bot_count: 2,
    task_type_count: 2,
    task_count: 1,
    preview: {
      summary: "2-bot PR pipeline with kickoff task",
      task_types: [
        {
          name: "dev.code",
          description: "Implement a feature",
          reused_existing: true,
          fields: {
            branch: { type: "string", required: true, default: "dev" },
          },
        },
        {
          name: "code.review",
          description: "Review PR diff",
          reused_existing: false,
          fields: {
            severity: { type: "enum", values: ["low", "high"], required: false },
          },
        },
      ],
      bots: [
        makeBotSpec(),
        makeBotSpec({
          id: "review-bot",
          name: "Review Bot",
          accepts: ["code.review"],
          emits: ["finish"],
          workspace: { mode: "readonly" },
          permissions: {
            cli_permission: "read-only",
            emit_tasks: true,
            notify_owner: true,
            approval_on_start: false,
            approval_on_complete: false,
          },
          gates: [],
          triggers: [],
          budget: { max_concurrency: 1, max_hops: 4 },
          soul_md: "# Review Bot\nReview changes strictly.",
          memory_md: "",
        }),
      ],
      task_group: {
        title: "Kickoff PR Flow",
        description: "Verify initial pipeline",
        context: { base_branch: "dev" },
        bot_limits: { "dev-bot": 1 },
        tasks: [
          {
            ref_id: "step-1",
            type: "dev.code",
            title: "Build login feature",
            target_bot_id: "dev-bot",
            fields: { branch: "feat/login" },
            body_md: "Implement OAuth login flow.",
          },
        ],
      },
    },
    validation: {
      valid: true,
      warnings: ["No existing bot accepts code.review yet until applied."],
      preview_groups: [
        {
          id: "grp-preview",
          scope_root: "/repo/hydra",
          name: "Dev → Review",
          entry_types: ["dev.code"],
          bot_ids: ["dev-bot", "review-bot"],
          has_cycle: true,
          edges: [
            { task_type: "dev.code", to_bot_id: "dev-bot" },
            { from_bot_id: "dev-bot", task_type: "code.review", to_bot_id: "review-bot" },
            { from_bot_id: "review-bot", task_type: "finish", to_bot_id: "human" },
          ],
        },
      ],
    },
    ...overrides,
  };
}

describe("Issue #176 pure helpers & event classification", () => {
  it("classifies taskhub.draft_job_updated as ignored for global fleet/task refreshes", () => {
    expect(classifyGlobalTaskEvent(EventTaskHubDraftJobUpdated)).toBe("ignore");
    expect(shouldRefreshTasksOnEvent(EventTaskHubDraftJobUpdated)).toBe(false);
    expect(defaultDraftTimeoutSec("task")).toBe(180);
    expect(defaultDraftTimeoutSec("bot")).toBe(180);
    expect(defaultDraftTimeoutSec("workflow")).toBe(300);
  });

  it("upserts, preserves fetched preview across lightweight events, clears preview on retry, and removes jobs", () => {
    const completedWithPreview = makeDraftJob({ job_id: "j-1", attempt: 1, created_at: 100 });
    const lightEvent = {
      machine_id: "m-1",
      job: {
        ...completedWithPreview,
        preview: undefined,
        validation: undefined,
        updated_at: 200,
      },
    };
    const merged = applyTaskHubDraftJobEvent([completedWithPreview], lightEvent);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.preview?.summary).toBe(completedWithPreview.preview?.summary);
    expect(merged[0]?.validation?.valid).toBe(true);

    // Retry increments attempt and moves back to queued -> must NOT carry over stale preview
    const retried = upsertTaskHubDraftJob(merged, {
      ...completedWithPreview,
      status: "queued",
      phase: "queued",
      attempt: 2,
      preview: undefined,
      validation: undefined,
    });
    expect(retried[0]?.preview).toBeUndefined();
    expect(retried[0]?.attempt).toBe(2);

    const removed = applyTaskHubDraftJobEvent(retried, {
      machine_id: "m-1",
      job: retried[0]!,
      removed: true,
    });
    expect(removed).toEqual([]);
  });

  it("[P1 race] mergeTaskHubDraftJob enforces monotonic attempt, lifecycle, applied, and running phase ordering", () => {
    const base = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "completed",
      phase: "ready",
      updated_at: 1700000050,
    });
    const staleQueued = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "queued",
      phase: "queued",
      updated_at: 1700000040,
      preview: undefined,
      validation: undefined,
    });
    const staleRunning = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "running",
      phase: "generating",
      updated_at: 1700000045,
      preview: undefined,
      validation: undefined,
    });

    // Terminal completed MUST NEVER regress to queued or running
    expect(mergeTaskHubDraftJob(base, staleQueued).status).toBe("completed");
    expect(mergeTaskHubDraftJob(base, staleQueued).phase).toBe("ready");
    expect(mergeTaskHubDraftJob(base, staleRunning).status).toBe("completed");

    // Terminal failed / cancelled MUST NEVER regress to queued or running
    const failedJob = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "failed",
      phase: "failed",
      error: "CLI exited 1",
      updated_at: 1700000050,
      preview: undefined,
      validation: undefined,
    });
    expect(mergeTaskHubDraftJob(failedJob, staleQueued).status).toBe("failed");
    expect(mergeTaskHubDraftJob(failedJob, staleQueued).error).toBe("CLI exited 1");

    const cancelledJob = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "cancelled",
      phase: "cancelled",
      updated_at: 1700000050,
      preview: undefined,
      validation: undefined,
    });
    expect(mergeTaskHubDraftJob(cancelledJob, staleRunning).status).toBe("cancelled");

    // Applied MUST NEVER regress back to unapplied completed
    const appliedJob = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "completed",
      phase: "applied",
      applied_at: 1700000099,
      updated_at: 1700000099,
    });
    const mergedApplied = mergeTaskHubDraftJob(appliedJob, base);
    expect(mergedApplied.applied_at).toBe(1700000099);
    expect(mergedApplied.phase).toBe("applied");

    // Running phases must never regress (validating -> initializing/generating/queued)
    const validatingJob = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 1,
      status: "running",
      phase: "validating",
      updated_at: 1700000048,
      preview: undefined,
      validation: undefined,
    });
    expect(mergeTaskHubDraftJob(validatingJob, staleQueued).status).toBe("running");
    expect(mergeTaskHubDraftJob(validatingJob, staleRunning).phase).toBe("validating");

    // Higher attempt (Retry) cleanly resets back to queued; older attempt is ignored
    const attempt2Queued = makeDraftJob({
      job_id: "thdraft-race",
      attempt: 2,
      status: "queued",
      phase: "queued",
      updated_at: 1700000100,
      preview: undefined,
      validation: undefined,
    });
    expect(mergeTaskHubDraftJob(failedJob, attempt2Queued).attempt).toBe(2);
    expect(mergeTaskHubDraftJob(failedJob, attempt2Queued).status).toBe("queued");
    expect(mergeTaskHubDraftJob(attempt2Queued, failedJob).attempt).toBe(2);
  });

  it("computes elapsed seconds from Unix second timestamps cleanly", () => {
    const running = makeDraftJob({
      status: "running",
      started_at: 1700000100,
      completed_at: undefined,
    });
    expect(computeDraftElapsedSec(running, 1700000142 * 1000)).toBe(42);
  });

  it("flags security highlights for gates, direct workspace, workspace-write, and full-access", () => {
    const safeBot = makeBotSpec({
      workspace: { mode: "readonly" },
      permissions: {
        cli_permission: "read-only",
        emit_tasks: false,
        notify_owner: true,
        approval_on_start: false,
        approval_on_complete: false,
      },
      gates: [],
    });
    expect(getDraftBotSecurityHighlights(safeBot)).toEqual([]);

    const riskyBot = makeBotSpec({
      runtime: { cli: "agy", model: "gemini-4-neon", effort: "high", agent_mode: "yolo" },
      workspace: { mode: "direct" },
      permissions: {
        cli_permission: "full-access",
        emit_tasks: true,
        notify_owner: true,
        approval_on_start: false,
        approval_on_complete: false,
      },
      gates: [{ name: "deploy", cmd: "./deploy.sh" }],
    });
    const highlights = getDraftBotSecurityHighlights(riskyBot);
    expect(highlights.map((h) => h.kind)).toEqual([
      "permission_full_access",
      "workspace_direct",
      "agent_mode",
      "gates",
    ]);
    expect(highlights[0]?.severity).toBe("danger");
    expect(highlights[1]?.severity).toBe("danger");
    expect(highlights[2]?.agentMode).toBe("yolo");
    expect(highlights[3]?.gateCount).toBe(1);

    expect(
      getDraftTaskSecurityHighlights({
        type: "dev.code",
        title: "Safe task",
        permission_grant: { workspace_mode: "readonly", cli_permission: "read-only" },
      })
    ).toEqual([]);

    expect(
      getDraftTaskSecurityHighlights({
        type: "dev.code",
        title: "Risky task",
        permission_grant: { workspace_mode: "direct", cli_permission: "full-access" },
      })
    ).toEqual([
      { kind: "permission_full_access", severity: "danger" },
      { kind: "workspace_direct", severity: "danger" },
    ]);
  });
});

describe("TaskHubDraftJobsStrip rendering & scope partitioning", () => {
  it("renders nothing when there are no draft jobs", () => {
    const html = renderToStaticMarkup(
      <TaskHubDraftJobsStrip
        jobs={[]}
        selectedScope=""
        onOpenProgress={() => {}}
        onOpenPreview={() => {}}
        onEditAndRetry={() => {}}
        onCancelJob={() => {}}
        onDismissJob={() => {}}
      />
    );
    expect(html).toBe("");
  });

  it("renders all 6 card states (queued, running, ready, validation-error, applied, failed, cancelled)", () => {
    const jobs: TaskHubDraftJob[] = [
      makeDraftJob({ job_id: "j-queued", status: "queued", phase: "queued" }),
      makeDraftJob({
        job_id: "j-running",
        status: "running",
        phase: "generating",
        progress_message: "Generating 3 bots...",
        started_at: Math.floor(Date.now() / 1000) - 15,
      }),
      makeDraftJob({ job_id: "j-ready", status: "completed", validation_valid: true }),
      makeDraftJob({
        job_id: "j-invalid",
        status: "completed",
        validation_valid: false,
        error_count: 2,
      }),
      makeDraftJob({
        job_id: "j-applied",
        status: "completed",
        phase: "applied",
        applied_at: 1700000100,
        apply_result: {
          scope_root: "/repo/hydra",
          created_bot_ids: ["dev-bot"],
          trusted_bot_ids: [],
          created_task_ids: ["tsk-1"],
        },
      }),
      makeDraftJob({
        job_id: "j-failed",
        status: "failed",
        phase: "failed",
        error: "Generation timed out after 180s",
      }),
      makeDraftJob({ job_id: "j-cancelled", status: "cancelled", phase: "cancelled" }),
    ];

    const html = renderToStaticMarkup(
      <TaskHubDraftJobsStrip
        jobs={jobs}
        selectedScope=""
        onOpenProgress={() => {}}
        onOpenPreview={() => {}}
        onEditAndRetry={() => {}}
        onCancelJob={() => {}}
        onDismissJob={() => {}}
      />
    );

    expect(html).toContain('data-testid="taskhub-draft-jobs-strip"');
    expect(html).toContain('data-testid="draft-job-card-j-queued"');
    expect(html).toContain('data-testid="draft-job-card-j-running"');
    expect(html).toContain("View Progress");
    expect(html).toContain("Review &amp; Apply");
    expect(html).toContain("2 validation errors");
    expect(html).toContain("Review Issues");
    expect(html).toContain("1 bot(s) created");
    expect(html).toContain("Generation timed out after 180s");
    expect(html).toContain("Edit &amp; Retry");
    expect(html).toContain("Cancelled");
  });

  it("prioritizes current project scope jobs and hints active jobs in other scopes", () => {
    const jobs = [
      makeDraftJob({ job_id: "j-here", scope_root: "/repo/hydra", status: "running" }),
      makeDraftJob({ job_id: "j-else", scope_root: "/repo/other", status: "running" }),
    ];
    const part = partitionDraftJobsForScope(jobs, "/repo/hydra");
    expect(part.primaryJobs.map((j) => j.job_id)).toEqual(["j-here"]);
    expect(part.otherScopeJobs.map((j) => j.job_id)).toEqual(["j-else"]);
    expect(part.otherScopeActiveCount).toBe(1);

    const html = renderToStaticMarkup(
      <TaskHubDraftJobsStrip
        jobs={jobs}
        selectedScope="/repo/hydra"
        onOpenProgress={() => {}}
        onOpenPreview={() => {}}
        onEditAndRetry={() => {}}
        onCancelJob={() => {}}
        onDismissJob={() => {}}
      />
    );
    expect(html).toContain('data-testid="draft-job-card-j-here"');
    expect(html).not.toContain('data-testid="draft-job-card-j-else"');
    expect(html).toContain('data-testid="draft-jobs-other-scopes-hint"');
    expect(html).toContain("+1 active in other scopes");

    // Nit 3: when other-scope jobs are purely historical (applied/failed/cancelled), do NOT say "active"
    const historyOnlyHtml = renderToStaticMarkup(
      <TaskHubDraftJobsStrip
        jobs={[
          makeDraftJob({ job_id: "j-here", scope_root: "/repo/hydra", status: "running" }),
          makeDraftJob({
            job_id: "j-hist",
            scope_root: "/repo/other",
            status: "completed",
            applied_at: 1700000100,
          }),
        ]}
        selectedScope="/repo/hydra"
        onOpenProgress={() => {}}
        onOpenPreview={() => {}}
        onEditAndRetry={() => {}}
        onCancelJob={() => {}}
        onDismissJob={() => {}}
      />
    );
    expect(historyOnlyHtml).toContain("+1 in other scopes");
    expect(historyOnlyHtml).not.toContain("+1 active in other scopes");
  });

  it("renders zh-CN translations cleanly without hardcoded English statuses", () => {
    const jobs = [
      makeDraftJob({ job_id: "j-zh", status: "completed", validation_valid: true }),
    ];
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <TaskHubDraftJobsStrip
          jobs={jobs}
          selectedScope=""
          onOpenProgress={() => {}}
          onOpenPreview={() => {}}
          onEditAndRetry={() => {}}
          onCancelJob={() => {}}
          onDismissJob={() => {}}
        />
      </I18nProvider>
    );
    expect(html).toContain("AI 生成草稿（1）");
    expect(html).toContain("预览并应用");
    expect(html).toContain("工作流");
  });
});

describe("AIDraftTaskHubModal Compose, Progress, and Preview & Apply views", () => {
  afterEach(() => {
    resetHarness();
    vi.restoreAllMocks();
  });

  it("Compose view renders 3 modes, orthogonal CLI/Model/Effort selects (no free-text model/effort inputs), and timeout presets", () => {
    const html = renderToStaticMarkup(
      <AIDraftComposeStep
        mode="workflow"
        scopeRoot="/repo/hydra"
        scopes={SAMPLE_SCOPES}
        prompt=""
        cli="agy"
        model="gemini-4-neon"
        effort="high"
        timeoutSec={300}
        retryJobId={null}
        isReadOnly={false}
        submitting={false}
        error=""
        catalog={SAMPLE_CATALOG}
        catalogLoading={false}
        catalogError=""
        catalogReadyForCli={true}
        onModeChange={() => {}}
        onScopeChange={() => {}}
        onPromptChange={() => {}}
        onCliChange={() => {}}
        onModelChange={() => {}}
        onEffortChange={() => {}}
        onTimeoutChange={() => {}}
        onSubmit={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain('data-testid="draft-mode-task"');
    expect(html).toContain('data-testid="draft-mode-bot"');
    expect(html).toContain('data-testid="draft-mode-workflow"');
    expect(html).toContain('data-testid="draft-scope-select"');
    expect(html).toContain("Hydra [Git]");
    expect(html).toContain('data-testid="runtime-cli-select"');
    expect(html).toContain('data-testid="runtime-model-select"');
    expect(html).toContain('data-testid="runtime-effort-select"');
    expect(html).toContain("Gemini 4 Neon");
    expect(html).toContain('data-testid="draft-timeout-select"');
    expect(html).toContain("300s (default)");
    // Strictly zero text <input> elements inside Compose (only textarea + selects)
    expect(html).not.toContain("<input ");
  });

  it("Progress view renders 5-step stepper, Run in Background, and Cancel Generation", () => {
    const runningJob = makeDraftJob({
      status: "running",
      phase: "generating",
      progress_message: "Drafting bots...",
      started_at: Math.floor(Date.now() / 1000) - 20,
    });
    const html = renderToStaticMarkup(
      <AIDraftProgressStep
        job={runningJob}
        loadingPreview={false}
        cancelling={false}
        isReadOnly={false}
        error=""
        onRunInBackground={() => {}}
        onCancelGeneration={() => {}}
        onEditAndRetry={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain('data-testid="draft-progress-stepper"');
    expect(html).toContain('data-step="generating" data-state="active"');
    expect(html).toContain('data-testid="draft-run-background-btn"');
    expect(html).toContain('data-testid="draft-cancel-generation-btn"');
    expect(html).toContain("Drafting bots...");
  });

  it("Preview view renders pipeline edges, security highlights for gates/workspace-write, and defaults Trust checkbox to UNCHECKED", () => {
    const job = makeDraftJob();
    const html = renderToStaticMarkup(
      <AIDraftPreviewStep
        job={job}
        loadingDetail={false}
        loadError=""
        applyError=""
        applying={false}
        isReadOnly={false}
        trustBots={false}
        dispatchKickoff={true}
        onTrustBotsChange={() => {}}
        onDispatchKickoffChange={() => {}}
        onApply={() => {}}
        onRefineAndRetry={() => {}}
        onDismiss={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain('data-testid="draft-validation-banner" data-valid="true"');
    expect(html).toContain('data-testid="draft-preview-pipeline"');
    expect(html).toContain("Cyclic · max_hops=5");
    expect(html).toContain("dev-bot");
    expect(html).toContain("review-bot");
    expect(html).toContain("Reused existing");
    // Security highlights appear on dev-bot (workspace-write + gates) and NOT on readonly review-bot
    expect(html).toContain('data-testid="draft-bot-security-warning-dev-bot"');
    expect(html).toContain("Executes 1 gate command(s)");
    expect(html).toContain("CLI permission: workspace-write");
    expect(html).not.toContain('data-testid="draft-bot-security-warning-review-bot"');
    // Trust checkbox defaults to unchecked with explicit untrusted explanation
    expect(html).toContain('data-testid="draft-apply-trust-checkbox"');
    expect(html).not.toContain('data-testid="draft-apply-trust-checkbox" checked');
    expect(html).toContain('data-testid="draft-trust-unchecked-hint"');
    expect(html).toContain('data-testid="draft-apply-kickoff-checkbox"');
    // Apply button is enabled
    expect(html).toContain('data-testid="draft-apply-btn"');
    expect(html).not.toContain('data-testid="draft-apply-btn" disabled');
  });

  it("Preview view blocks Apply button when validation fails and lists conflicts & errors", () => {
    const invalidJob = makeDraftJob({
      validation_valid: false,
      validation: {
        valid: false,
        errors: ["TaskGroup has a dependency cycle"],
        bot_conflicts: ["dev-bot"],
        task_type_conflicts: ["dev.code"],
        bot_errors: { "dev-bot": "worktree requires a git repository" },
      },
    });
    const html = renderToStaticMarkup(
      <AIDraftPreviewStep
        job={invalidJob}
        loadingDetail={false}
        loadError=""
        applyError=""
        applying={false}
        isReadOnly={false}
        trustBots={false}
        dispatchKickoff={true}
        onTrustBotsChange={() => {}}
        onDispatchKickoffChange={() => {}}
        onApply={() => {}}
        onRefineAndRetry={() => {}}
        onDismiss={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain('data-testid="draft-validation-banner" data-valid="false"');
    expect(html).toContain("Validation Failed — Apply Blocked");
    expect(html).toContain("TaskGroup has a dependency cycle");
    expect(html).toContain("worktree requires a git repository");
    expect(html).toContain('data-testid="draft-apply-btn" disabled=""');
  });

  it("[MF-1] renders task permission_grant, runtime_override, high-risk task security banner, and bot agent_mode security warning", () => {
    const jobWithOverrides = makeDraftJob({
      preview: {
        summary: "Overrides security test",
        bots: [
          makeBotSpec({
            id: "auto-bot",
            name: "Auto Bot",
            runtime: { cli: "agy", model: "gemini-4-neon", effort: "high", agent_mode: "autopilot" },
            workspace: { mode: "readonly" },
            permissions: {
              cli_permission: "read-only",
              emit_tasks: false,
              notify_owner: true,
              approval_on_start: false,
              approval_on_complete: false,
            },
            gates: [],
          }),
        ],
        task_group: {
          title: "Override Group",
          tasks: [
            {
              ref_id: "t-risky",
              type: "dev.code",
              title: "Deploy directly",
              permission_grant: {
                workspace_mode: "direct",
                cli_permission: "full-access",
                approval_on_complete: true,
              },
              runtime_override: {
                model: "gemini-4-neon",
                effort: "xhigh",
              },
            },
          ],
        },
      },
    });

    const html = renderToStaticMarkup(
      <AIDraftPreviewStep
        job={jobWithOverrides}
        loadingDetail={false}
        loadError=""
        applyError=""
        applying={false}
        isReadOnly={false}
        trustBots={false}
        dispatchKickoff={true}
        onTrustBotsChange={() => {}}
        onDispatchKickoffChange={() => {}}
        onApply={() => {}}
        onRefineAndRetry={() => {}}
        onDismiss={() => {}}
        onClose={() => {}}
      />
    );

    // Bot agent_mode chip & security warning
    expect(html).toContain('data-testid="draft-bot-agent-mode-auto-bot"');
    expect(html).toContain("agent_mode: autopilot");
    expect(html).toContain('data-testid="draft-bot-security-warning-auto-bot"');
    expect(html).toContain('data-security-kind="agent_mode"');
    expect(html).toContain("Agent mode: autopilot (may alter CLI approval behavior)");

    // Task permission_grant & runtime_override & security warning banner
    expect(html).toContain('data-testid="draft-task-security-warning-t-risky"');
    expect(html).toContain("Task Permission Override — Review Carefully");
    expect(html).toContain("HIGH PRIVILEGE: full-access");
    expect(html).toContain("Direct workspace write (no worktree isolation)");
    expect(html).toContain('data-testid="draft-task-grant-ws-t-risky"');
    expect(html).toContain("grant ws: direct");
    expect(html).toContain('data-testid="draft-task-grant-cli-t-risky"');
    expect(html).toContain("grant cli: full-access");
    expect(html).toContain('data-testid="draft-task-grant-approval-t-risky"');
    expect(html).toContain("approval on complete");
    expect(html).toContain('data-testid="draft-task-runtime-override-t-risky"');
    expect(html).toContain("override: gemini-4-neon · xhigh");
  });

  it("[Nit 2] re-fetches full draft via get_taskhub_draft when apply_taskhub_draft fails due to disk drift", async () => {
    const staleValidJob = makeDraftJob({ job_id: "thdraft-drift", validation_valid: true });
    const driftedInvalidJob = makeDraftJob({
      job_id: "thdraft-drift",
      validation_valid: false,
      validation: {
        valid: false,
        bot_conflicts: ["dev-bot"],
        errors: ["Bot dev-bot already exists on disk"],
      },
    });

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionApplyTaskHubDraft) {
        return {
          error: { code: "ERR_BAD_REQUEST", message: "draft validation failed: bot conflict" },
        };
      }
      if (action === ActionGetTaskHubDraft) {
        return { payload: { machine_id: "m-1", job: driftedInvalidJob } };
      }
      return { payload: {} };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = {
      isUnlocked: vi.fn(() => true),
      signWriteEnvelope: vi.fn(async (_m: string, _a: string, payload: unknown) => ({ payload })),
    } as unknown as VaultKeyManager;

    const onJobUpdated = vi.fn();
    const renderDriftModal = () =>
      renderWithHarness(() =>
        AIDraftTaskHubModal({
          client,
          vault,
          machineId: "m-1",
          isReadOnly: false,
          scopes: SAMPLE_SCOPES,
          draftJobs: [staleValidJob],
          initialIntent: { kind: "preview", job: staleValidJob },
          onClose: vi.fn(),
          onJobUpdated,
          onJobRemoved: vi.fn(),
          onApplied: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    let tree = renderDriftModal();
    const previewEl = tree.props.children.props.children[3] as React.ReactElement<{
      onApply: () => void;
    }>;
    previewEl.props.onApply();
    await flushMicrotasks();
    tree = renderDriftModal();

    expect(rpc).toHaveBeenCalledWith("m-1", ActionGetTaskHubDraft, { job_id: "thdraft-drift" });
    expect(onJobUpdated).toHaveBeenCalledWith(driftedInvalidJob);
    const updatedPreviewEl = tree.props.children.props.children[3] as React.ReactElement<{
      applyError: string;
      job: TaskHubDraftJob;
    }>;
    expect(updatedPreviewEl.props.applyError).toContain("bot conflict");
  });

  it("[P1 race] AIDraftTaskHubModal handles WS completed/failed arriving BEFORE late HTTP start_taskhub_draft / retry_taskhub_draft queued response", async () => {
    let resolveStartRpc!: (val: unknown) => void;
    const startRpcDeferred = new Promise((res) => {
      resolveStartRpc = res;
    });

    const staleQueuedFromHttp = makeDraftJob({
      job_id: "thdraft-fast-ok",
      status: "queued",
      phase: "queued",
      attempt: 1,
      updated_at: 1700000001,
      preview: undefined,
      validation: undefined,
    });
    const wsCompletedLight = makeDraftJob({
      job_id: "thdraft-fast-ok",
      status: "completed",
      phase: "ready",
      attempt: 1,
      updated_at: 1700000002,
      preview: undefined,
      validation: undefined,
    });
    const fullCompleted = makeDraftJob({
      job_id: "thdraft-fast-ok",
      status: "completed",
      phase: "ready",
      attempt: 1,
      updated_at: 1700000002,
    });

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === "get_cli_catalog") return { payload: SAMPLE_CATALOG };
      if (action === ActionStartTaskHubDraft) return startRpcDeferred;
      if (action === ActionGetTaskHubDraft) {
        return { payload: { machine_id: "m-1", job: fullCompleted } };
      }
      return { payload: {} };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = {
      isUnlocked: vi.fn(() => true),
      signWriteEnvelope: vi.fn(async (_m: string, _a: string, payload: unknown) => ({ payload })),
    } as unknown as VaultKeyManager;

    let liveJobs: TaskHubDraftJob[] = [];
    const onJobUpdated = vi.fn((job: TaskHubDraftJob) => {
      liveJobs = upsertTaskHubDraftJob(liveJobs, job);
    });

    const renderModal = () =>
      renderWithHarness(() =>
        AIDraftTaskHubModal({
          client,
          vault,
          machineId: "m-1",
          isReadOnly: false,
          scopes: SAMPLE_SCOPES,
          draftJobs: liveJobs,
          initialIntent: { kind: "compose", mode: "task", scopeRoot: "/repo/hydra" },
          onClose: vi.fn(),
          onJobUpdated,
          onJobRemoved: vi.fn(),
          onApplied: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    // 1. User fills prompt and clicks submit -> HTTP start_taskhub_draft is in flight
    let tree = renderModal();
    await flushMicrotasks();
    tree = renderModal();
    const composeEl = tree.props.children.props.children[1] as React.ReactElement<{
      onPromptChange: (v: string) => void;
    }>;
    composeEl.props.onPromptChange("Fast task");
    tree = renderModal();
    const composeEl2 = tree.props.children.props.children[1] as React.ReactElement<{
      onSubmit: () => void;
    }>;
    composeEl2.props.onSubmit();
    await flushMicrotasks();

    // 2. WS events complete the job BEFORE HTTP start_taskhub_draft resolves!
    liveJobs = upsertTaskHubDraftJob(liveJobs, wsCompletedLight);
    tree = renderModal();

    // 3. Now late HTTP start_taskhub_draft resolves with stale status="queued"
    resolveStartRpc({ payload: { ok: true, job: staleQueuedFromHttp } });
    await flushMicrotasks();
    tree = renderModal();

    // Modal & strip MUST NOT regress to queued; modal auto-fetches preview and enters Preview view!
    expect(liveJobs[0]?.status).toBe("completed");
    expect(rpc).toHaveBeenCalledWith("m-1", ActionGetTaskHubDraft, { job_id: "thdraft-fast-ok" });
    const previewEl = tree.props.children.props.children[3] as React.ReactElement<{
      job: TaskHubDraftJob;
    }>;
    expect(previewEl).toBeTruthy();
    expect(previewEl.props.job.status).toBe("completed");
    expect(previewEl.props.job.preview?.summary).toBe(fullCompleted.preview?.summary);

    // --- Now verify fast-fail race on retry_taskhub_draft (attempt=2 failed before HTTP attempt=2 queued) ---
    resetHarness();
    let resolveRetryRpc!: (val: unknown) => void;
    const retryRpcDeferred = new Promise((res) => {
      resolveRetryRpc = res;
    });

    const attempt1Failed = makeDraftJob({
      job_id: "thdraft-retry-race",
      attempt: 1,
      status: "failed",
      phase: "failed",
      error: "old attempt 1 error",
      updated_at: 1700000010,
      preview: undefined,
      validation: undefined,
    });
    const wsAttempt2Failed = makeDraftJob({
      job_id: "thdraft-retry-race",
      attempt: 2,
      status: "failed",
      phase: "failed",
      error: "attempt 2 fast fail",
      updated_at: 1700000020,
      preview: undefined,
      validation: undefined,
    });
    const httpAttempt2Queued = makeDraftJob({
      job_id: "thdraft-retry-race",
      attempt: 2,
      status: "queued",
      phase: "queued",
      updated_at: 1700000015,
      preview: undefined,
      validation: undefined,
    });

    const retryRpc = vi.fn(async (_mid: string, action: string) => {
      if (action === "get_cli_catalog") return { payload: SAMPLE_CATALOG };
      if (action === ActionRetryTaskHubDraft) return retryRpcDeferred;
      return { payload: {} };
    });

    let retryJobs: TaskHubDraftJob[] = [attempt1Failed];
    const onRetryJobUpdated = vi.fn((job: TaskHubDraftJob) => {
      retryJobs = upsertTaskHubDraftJob(retryJobs, job);
    });

    const renderRetryModal = () =>
      renderWithHarness(() =>
        AIDraftTaskHubModal({
          client: { rpc: retryRpc } as unknown as HydraClient,
          vault,
          machineId: "m-1",
          isReadOnly: false,
          scopes: SAMPLE_SCOPES,
          draftJobs: retryJobs,
          initialIntent: { kind: "retry", job: attempt1Failed },
          onClose: vi.fn(),
          onJobUpdated: onRetryJobUpdated,
          onJobRemoved: vi.fn(),
          onApplied: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    let retryTree = renderRetryModal();
    await flushMicrotasks();
    retryTree = renderRetryModal();
    const retryCompose = retryTree.props.children.props.children[1] as React.ReactElement<{
      onSubmit: () => void;
    }>;
    retryCompose.props.onSubmit();
    await flushMicrotasks();

    // WS pushes attempt=2 failed BEFORE HTTP retry response returns attempt=2 queued
    retryJobs = upsertTaskHubDraftJob(retryJobs, wsAttempt2Failed);
    retryTree = renderRetryModal();

    resolveRetryRpc({ payload: { ok: true, job: httpAttempt2Queued } });
    await flushMicrotasks();
    retryTree = renderRetryModal();

    expect(retryJobs[0]?.attempt).toBe(2);
    expect(retryJobs[0]?.status).toBe("failed");
    expect(retryJobs[0]?.error).toBe("attempt 2 fast fail");
    const progressEl = retryTree.props.children.props.children[2] as React.ReactElement<{
      job: TaskHubDraftJob;
    }>;
    expect(progressEl.props.job.status).toBe("failed");
    expect(progressEl.props.job.error).toBe("attempt 2 fast fail");
  });

  it("AIDraftTaskHubModal interactive flow: starts signed draft -> transitions to progress -> auto-fetches preview on completion -> applies with trust_bots=false by default and true when toggled", async () => {
    const startedJob = makeDraftJob({
      job_id: "thdraft-live",
      status: "queued",
      phase: "queued",
      preview: undefined,
      validation: undefined,
    });
    const fullCompletedJob = makeDraftJob({
      job_id: "thdraft-live",
      status: "completed",
      phase: "ready",
    });

    const rpc = vi.fn(async (_mid: string, action: string, payload: unknown) => {
      if (action === "get_cli_catalog") return { payload: SAMPLE_CATALOG };
      if (action === ActionStartTaskHubDraft) {
        return { payload: { ok: true, job: startedJob } };
      }
      if (action === ActionGetTaskHubDraft) {
        return { payload: { machine_id: "m-1", job: fullCompletedJob } };
      }
      if (action === ActionApplyTaskHubDraft) {
        const inner = (payload as { payload: { trust_bots?: boolean } }).payload;
        return {
          payload: {
            ok: true,
            job: { ...fullCompletedJob, phase: "applied", applied_at: 1700000200 },
            result: {
              scope_root: "/repo/hydra",
              created_bot_ids: ["dev-bot", "review-bot"],
              trusted_bot_ids: inner.trust_bots ? ["dev-bot", "review-bot"] : [],
            },
          },
        };
      }
      if (action === ActionCancelTaskHubDraft) {
        return { payload: { ok: true, job: { ...startedJob, status: "cancelled" } } };
      }
      if (action === ActionRetryTaskHubDraft) {
        return { payload: { ok: true, job: { ...startedJob, attempt: 2 } } };
      }
      if (action === ActionDismissTaskHubDraft) {
        return { payload: { ok: true } };
      }
      return { payload: {} };
    });

    const signWriteEnvelope = vi.fn(async (machineId: string, action: string, payload: unknown) => ({
      req_id: "req-1",
      machine_id: machineId,
      action,
      issued_at: 1700000000,
      nonce: "nonce-1",
      payload,
      owner_sig: "sig",
    }));

    const client = { rpc } as unknown as HydraClient;
    const vault = {
      isUnlocked: vi.fn(() => true),
      signWriteEnvelope,
    } as unknown as VaultKeyManager;

    const onJobUpdated = vi.fn();
    const onApplied = vi.fn();
    const onClose = vi.fn();
    let liveJobs: TaskHubDraftJob[] = [];

    const renderModal = () =>
      renderWithHarness(() =>
        AIDraftTaskHubModal({
          client,
          vault,
          machineId: "m-1",
          isReadOnly: false,
          scopes: SAMPLE_SCOPES,
          draftJobs: liveJobs,
          initialIntent: { kind: "compose", mode: "workflow", scopeRoot: "/repo/hydra" },
          onClose,
          onJobUpdated,
          onJobRemoved: vi.fn(),
          onApplied,
          onRequestUnlock: vi.fn(),
        })
      );

    // 1. Mount in Compose view -> loads CLI catalog & auto-initializes model/effort
    let tree = renderModal();
    await flushMicrotasks();
    tree = renderModal();
    const composeEl = tree.props.children.props.children[1] as React.ReactElement<{
      onPromptChange: (v: string) => void;
      onSubmit: () => void;
      model: string;
      effort: string;
    }>;
    expect(composeEl.props.model).toBe("gemini-4-neon");
    expect(composeEl.props.effort).toBe("high");

    // 2. Fill prompt and submit -> calls signed start_taskhub_draft and switches to Progress view
    composeEl.props.onPromptChange("Build a 2-bot PR pipeline");
    tree = renderModal();
    const composeEl2 = tree.props.children.props.children[1] as React.ReactElement<{
      onSubmit: () => void;
    }>;
    composeEl2.props.onSubmit();
    await flushMicrotasks();
    tree = renderModal();

    expect(signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionStartTaskHubDraft,
      expect.objectContaining({
        mode: "workflow",
        scope_root: "/repo/hydra",
        prompt: "Build a 2-bot PR pipeline",
        cli: "agy",
        model: "gemini-4-neon",
        effort: "high",
        timeout_sec: 300,
      })
    );
    expect(onJobUpdated).toHaveBeenCalledWith(startedJob);

    // 3. Simulate live WS transition to completed (lightweight, without preview) -> modal auto-fetches get_taskhub_draft and opens Preview view
    liveJobs = [
      {
        ...fullCompletedJob,
        preview: undefined,
        validation: undefined,
      },
    ];
    tree = renderModal();
    await flushMicrotasks();
    tree = renderModal();

    expect(rpc).toHaveBeenCalledWith("m-1", ActionGetTaskHubDraft, { job_id: "thdraft-live" });
    const previewEl = tree.props.children.props.children[3] as React.ReactElement<{
      trustBots: boolean;
      onTrustBotsChange: (v: boolean) => void;
      onApply: () => void;
    }>;
    // Hard invariant: trustBots MUST default to false
    expect(previewEl.props.trustBots).toBe(false);

    // 4. Apply with default trust_bots=false
    previewEl.props.onApply();
    await flushMicrotasks();

    expect(signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionApplyTaskHubDraft,
      expect.objectContaining({
        job_id: "thdraft-live",
        trust_bots: false,
        dispatch_kickoff: true,
      })
    );
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 5. Re-test explicit Trust toggle = true
    resetHarness();
    signWriteEnvelope.mockClear();
    onApplied.mockClear();
    onClose.mockClear();

    const renderPreviewModal = () =>
      renderWithHarness(() =>
        AIDraftTaskHubModal({
          client,
          vault,
          machineId: "m-1",
          isReadOnly: false,
          scopes: SAMPLE_SCOPES,
          draftJobs: [fullCompletedJob],
          initialIntent: { kind: "preview", job: fullCompletedJob },
          onClose,
          onJobUpdated,
          onJobRemoved: vi.fn(),
          onApplied,
          onRequestUnlock: vi.fn(),
        })
      );

    let previewTree = renderPreviewModal();
    const previewStep1 = previewTree.props.children.props.children[3] as React.ReactElement<{
      trustBots: boolean;
      onTrustBotsChange: (v: boolean) => void;
      onApply: () => void;
    }>;
    expect(previewStep1.props.trustBots).toBe(false);
    previewStep1.props.onTrustBotsChange(true);
    previewTree = renderPreviewModal();
    const previewStep2 = previewTree.props.children.props.children[3] as React.ReactElement<{
      trustBots: boolean;
      onApply: () => void;
    }>;
    expect(previewStep2.props.trustBots).toBe(true);
    previewStep2.props.onApply();
    await flushMicrotasks();

    expect(signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionApplyTaskHubDraft,
      expect.objectContaining({
        job_id: "thdraft-live",
        trust_bots: true,
      })
    );
  });
});

describe("Issue #176 UI Entry-Point Integration (zero regression)", () => {
  const onlineMachine: MachineInfo = {
    machine_id: "m-1",
    name: "mac-mini",
    os: "darwin",
    mode: "control",
    online: true,
    last_seen_at: 1700000000,
  };

  it("TasksView toolbar renders AI Create primary CTA alongside preserved New Task button", () => {
    const html = renderToStaticMarkup(
      <TasksView
        client={
          {
            rpc: vi.fn(async () => ({ payload: {} })),
            subscribeEvent: vi.fn(() => () => {}),
          } as unknown as HydraClient
        }
        vault={
          {
            isUnlocked: () => true,
            signWriteEnvelope: vi.fn(async () => ({})),
          } as unknown as VaultKeyManager
        }
        machines={[onlineMachine]}
        selectedMachineId="m-1"
        onOpenBotSession={() => {}}
        onRequestUnlock={() => {}}
      />
    );
    expect(html).toContain('data-testid="tasks-ai-create-btn"');
    expect(html).toContain("AI Create");
    expect(html).toContain("New Task");
    expect(html).toContain('data-testid="coldstart-ai-workflow-btn"');
    expect(html).toContain('data-testid="coldstart-ai-bot-btn"');
  });

  it("NewTaskModal renders Describe with AI switcher while preserving manual form & dialog aria-label", () => {
    const onSwitchToAI = vi.fn();
    const html = renderToStaticMarkup(
      <NewTaskModal
        client={{} as HydraClient}
        vault={{} as VaultKeyManager}
        machineId="m-1"
        scopes={SAMPLE_SCOPES}
        taskTypes={[{ name: "general.task", scope_root: "" }]}
        defaultScopeRoot="/repo/hydra"
        onClose={() => {}}
        onCreated={() => {}}
        onRequestUnlock={() => {}}
        onSwitchToAI={onSwitchToAI}
      />
    );
    expect(html).toContain('role="dialog" aria-label="New Task"');
    expect(html).toContain('data-testid="new-task-switch-ai-btn"');
    expect(html).toContain("Describe with AI");
    expect(html).toContain("Create Task");
  });

  it("ColdStartCard and GlobalBotsSection expose AI creation buttons and respect read-only mode", () => {
    const coldHtml = renderToStaticMarkup(
      <ColdStartCard
        targetScope="/repo/hydra"
        copiedPrompt={false}
        busyAction={false}
        onCopyInitPrompt={() => {}}
        onSignedAction={() => {}}
        onOpenAICreate={() => {}}
      />
    );
    expect(coldHtml).toContain('data-testid="coldstart-ai-workflow-btn"');
    expect(coldHtml).toContain('data-testid="coldstart-ai-bot-btn"');
    expect(coldHtml).toContain("dev-pr-flow");

    const botsReadOnlyHtml = renderToStaticMarkup(
      <GlobalBotsSection
        bots={[
          {
            id: "b-1",
            scope_root: "",
            name: "Bot 1",
            enabled: true,
            trust_status: "trusted",
            config_hash: "h1",
            accepts: ["general.task"],
            emits: [],
            group_id: "g-1",
            runtime: { cli: "agy" },
            workspace: { mode: "none" },
            permissions: {
              cli_permission: "read-only",
              emit_tasks: false,
              notify_owner: true,
              approval_on_start: false,
              approval_on_complete: false,
            },
            max_concurrency: 1,
            max_retries: 0,
            max_hops: 3,
            active_runs: 0,
          },
        ]}
        hasAnyTasksOrGroups={true}
        expandedOverride={true}
        onToggleExpanded={() => {}}
        copiedPrompt={false}
        busyAction={false}
        isReadOnly={true}
        onCopyInitPrompt={() => {}}
        onOpenMemory={() => {}}
        onSignedAction={() => {}}
        onOpenAICreate={() => {}}
      />
    );
    expect(botsReadOnlyHtml).toContain('data-testid="bots-ai-create-btn" disabled=""');

    // Nit 3: offline state also disables coldstart-ai-* and bots-ai-create-btn with offline tooltip
    const coldOfflineHtml = renderToStaticMarkup(
      <ColdStartCard
        targetScope="/repo/hydra"
        copiedPrompt={false}
        busyAction={false}
        isOffline={true}
        onCopyInitPrompt={() => {}}
        onSignedAction={() => {}}
        onOpenAICreate={() => {}}
      />
    );
    expect(coldOfflineHtml).toContain('data-testid="coldstart-ai-workflow-btn" disabled=""');
    expect(coldOfflineHtml).toContain('data-testid="coldstart-ai-bot-btn" disabled=""');
    expect(coldOfflineHtml).toContain("Machine is offline");

    const botsOfflineHtml = renderToStaticMarkup(
      <GlobalBotsSection
        bots={[
          {
            id: "b-1",
            scope_root: "",
            name: "Bot 1",
            enabled: true,
            trust_status: "trusted",
            config_hash: "h1",
            accepts: ["general.task"],
            emits: [],
            group_id: "g-1",
            runtime: { cli: "agy" },
            workspace: { mode: "none" },
            permissions: {
              cli_permission: "read-only",
              emit_tasks: false,
              notify_owner: true,
              approval_on_start: false,
              approval_on_complete: false,
            },
            max_concurrency: 1,
            max_retries: 0,
            max_hops: 3,
            active_runs: 0,
          },
        ]}
        hasAnyTasksOrGroups={true}
        expandedOverride={true}
        onToggleExpanded={() => {}}
        copiedPrompt={false}
        busyAction={false}
        isOffline={true}
        onCopyInitPrompt={() => {}}
        onOpenMemory={() => {}}
        onSignedAction={() => {}}
        onOpenAICreate={() => {}}
      />
    );
    expect(botsOfflineHtml).toContain('data-testid="bots-ai-create-btn" disabled=""');
    expect(botsOfflineHtml).toContain("Machine is offline");
  });

  it("WorkflowGraphPanel empty state renders Create with AI alongside workflow-empty-new-task", () => {
    const html = renderToStaticMarkup(
      <WorkflowGraphPanel
        machineId="m-1"
        tasks={[]}
        groups={[]}
        hasActiveFilter={false}
        onSelectTask={() => {}}
        onOpenBotSession={() => {}}
        onSignedAction={() => {}}
        onCreateTask={() => {}}
        onAICreate={() => {}}
      />
    );
    expect(html).toContain('data-testid="workflow-empty-ai-create"');
    expect(html).toContain("Create with AI");
    expect(html).toContain('data-testid="workflow-empty-new-task"');
  });

  it("verifies findByTestId helper works cleanly on rendered elements", () => {
    const el = <div data-testid="outer"><span data-testid="inner">ok</span></div>;
    expect(findByTestId(el, "inner")?.props["data-testid"]).toBe("inner");
  });
});
