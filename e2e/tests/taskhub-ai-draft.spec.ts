import type { Page, Route } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

interface MockDraftJob {
  job_id: string;
  machine_id: string;
  mode: "task" | "bot" | "workflow";
  scope_root: string;
  project_name?: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  phase: string;
  progress_message?: string;
  prompt: string;
  cli: string;
  model?: string;
  effort?: string;
  timeout_sec: number;
  attempt: number;
  created_at: number;
  started_at?: number;
  updated_at: number;
  completed_at?: number;
  applied_at?: number;
  error?: string;
  summary?: string;
  validation_valid?: boolean;
  error_count?: number;
  warning_count?: number;
  bot_count?: number;
  task_type_count?: number;
  task_count?: number;
  preview?: Record<string, unknown>;
  validation?: Record<string, unknown>;
  apply_result?: Record<string, unknown>;
}

interface DraftMockController {
  jobs: Map<string, MockDraftJob>;
  signedWriteActions: Array<{ action: string; payload: Record<string, unknown>; hasSig: boolean }>;
  nextShouldFailValidation: boolean;
  completeJob: (jobId: string, opts?: { valid?: boolean }) => void;
}

function buildWorkflowPreview(valid: boolean): {
  preview: Record<string, unknown>;
  validation: Record<string, unknown>;
} {
  return {
    preview: {
      summary: "2-bot Dev → Review pipeline with isolated worktree and kickoff task",
      task_types: [
        {
          name: "ai.dev",
          description: "Implement a scoped feature",
          reused_existing: false,
          fields: {
            branch: { type: "string", required: true, default: "dev" },
          },
        },
        {
          name: "ai.review",
          description: "Audit changes for correctness",
          reused_existing: false,
        },
      ],
      bots: [
        {
          id: "ai-dev-bot",
          name: "AI Dev Bot",
          description: "Writes code in an isolated worktree",
          accepts: ["ai.dev"],
          emits: ["ai.review"],
          runtime: { cli: "agy", model: "gemini-4-neon", effort: "high" },
          workspace: { mode: "worktree" },
          permissions: {
            cli_permission: "workspace-write",
            emit_tasks: true,
            notify_owner: true,
            approval_on_start: false,
            approval_on_complete: false,
          },
          gates: [{ name: "tests", cmd: "go test -race ./...", timeout_sec: 120 }],
          budget: { max_concurrency: 1, max_retries: 1, max_hops: 5 },
          soul_md: "# AI Dev Bot\nWrite clean minimal diffs and run verification commands.",
          memory_md: "# Memory\nFollow repository guidelines.",
        },
        {
          id: "ai-review-bot",
          name: "AI Review Bot",
          description: "Read-only code reviewer",
          accepts: ["ai.review"],
          emits: ["finish"],
          runtime: { cli: "agy", model: "gemini-4-neon", effort: "high" },
          workspace: { mode: "readonly" },
          permissions: {
            cli_permission: "read-only",
            emit_tasks: true,
            notify_owner: true,
            approval_on_start: false,
            approval_on_complete: false,
          },
          budget: { max_concurrency: 1, max_hops: 5 },
          soul_md: "# AI Review Bot\nReview diffs and escalate blockers.",
        },
      ],
      task: {
        type: "ai.dev",
        title: "Kickoff AI pipeline smoke task",
        target_bot_id: "ai-dev-bot",
        fields: { branch: "feat/smoke" },
        body_md: "Verify the AI-generated pipeline end to end.",
      },
    },
    validation: valid
      ? {
          valid: true,
          warnings: ["Kickoff task will wait until ai-dev-bot is trusted."],
          preview_groups: [
            {
              id: "grp-ai",
              scope_root: "",
              name: "AI Dev → Review",
              entry_types: ["ai.dev"],
              bot_ids: ["ai-dev-bot", "ai-review-bot"],
              has_cycle: false,
              edges: [
                { task_type: "ai.dev", to_bot_id: "ai-dev-bot" },
                { from_bot_id: "ai-dev-bot", task_type: "ai.review", to_bot_id: "ai-review-bot" },
                { from_bot_id: "ai-review-bot", task_type: "finish", to_bot_id: "human" },
              ],
            },
          ],
        }
      : {
          valid: false,
          errors: ["Generated bot conflicts with existing registry"],
          bot_conflicts: ["ai-dev-bot"],
          task_type_conflicts: [],
          bot_errors: { "ai-dev-bot": "duplicate bot id" },
        },
  };
}

async function installDraftRpcInterceptor(page: Page): Promise<DraftMockController> {
  let seq = 0;
  const controller: DraftMockController = {
    jobs: new Map<string, MockDraftJob>(),
    signedWriteActions: [],
    nextShouldFailValidation: false,
    completeJob(jobId: string, opts?: { valid?: boolean }) {
      const existing = controller.jobs.get(jobId);
      if (!existing) return;
      const valid = opts?.valid ?? !controller.nextShouldFailValidation;
      const { preview, validation } = buildWorkflowPreview(valid);
      const now = Math.floor(Date.now() / 1000);
      controller.jobs.set(jobId, {
        ...existing,
        status: "completed",
        phase: "ready",
        updated_at: now,
        completed_at: now,
        summary: String(preview.summary),
        validation_valid: valid,
        error_count: valid ? 0 : 1,
        warning_count: valid ? 1 : 0,
        bot_count: 2,
        task_type_count: 2,
        task_count: 1,
        preview,
        validation,
      });
    },
  };

  const DRAFT_ACTIONS = new Set([
    "list_taskhub_drafts",
    "get_taskhub_draft",
    "start_taskhub_draft",
    "cancel_taskhub_draft",
    "retry_taskhub_draft",
    "apply_taskhub_draft",
    "dismiss_taskhub_draft",
  ]);

  await page.route("**/api/machines/*/rpc", async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST") {
      await route.fallback();
      return;
    }
    let body: { action?: string; payload?: Record<string, unknown> } = {};
    try {
      body = req.postDataJSON() as { action?: string; payload?: Record<string, unknown> };
    } catch {
      await route.fallback();
      return;
    }
    const action = body.action ?? "";
    if (!DRAFT_ACTIONS.has(action)) {
      await route.fallback();
      return;
    }

    const urlParts = new URL(req.url()).pathname.split("/");
    const machineId = decodeURIComponent(urlParts[urlParts.indexOf("machines") + 1] ?? "m-qa");
    const now = Math.floor(Date.now() / 1000);

    const fulfillRpc = async (payload: unknown) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ type: "rpc_response", action, machine_id: machineId, payload }),
      });
    };

    if (action === "list_taskhub_drafts") {
      const lightweight = Array.from(controller.jobs.values())
        .sort((a, b) => b.created_at - a.created_at || b.job_id.localeCompare(a.job_id))
        .map(({ preview: _p, validation: _v, ...header }) => header);
      await fulfillRpc({ machine_id: machineId, jobs: lightweight });
      return;
    }

    if (action === "get_taskhub_draft") {
      const jobId = String(body.payload?.job_id ?? "");
      const job = controller.jobs.get(jobId);
      if (!job) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "rpc_response",
            error: { code: "ERR_NOT_FOUND", message: "draft not found" },
          }),
        });
        return;
      }
      await fulfillRpc({ machine_id: machineId, job });
      return;
    }

    // All 5 remaining actions are Ed25519-signed writes
    const env = body.payload ?? {};
    const hasSig =
      typeof env.owner_sig === "string" &&
      env.owner_sig.length > 0 &&
      typeof env.nonce === "string" &&
      env.nonce.length > 0;
    const inner = (env.payload as Record<string, unknown> | undefined) ?? {};
    controller.signedWriteActions.push({ action, payload: inner, hasSig });

    if (action === "start_taskhub_draft") {
      seq += 1;
      const jobId = `thdraft-e2e-${seq}`;
      const job: MockDraftJob = {
        job_id: jobId,
        machine_id: machineId,
        mode: (inner.mode as MockDraftJob["mode"]) ?? "workflow",
        scope_root: String(inner.scope_root ?? ""),
        status: "running",
        phase: "generating",
        progress_message: "Generating workflow specification...",
        prompt: String(inner.prompt ?? ""),
        cli: String(inner.cli ?? "agy"),
        model: inner.model ? String(inner.model) : undefined,
        effort: inner.effort ? String(inner.effort) : undefined,
        timeout_sec: Number(inner.timeout_sec ?? 300),
        attempt: 1,
        created_at: now,
        started_at: now,
        updated_at: now,
      };
      controller.jobs.set(jobId, job);
      await fulfillRpc({ ok: true, job });
      return;
    }

    if (action === "cancel_taskhub_draft") {
      const jobId = String(inner.job_id ?? "");
      const existing = controller.jobs.get(jobId);
      if (existing) {
        const cancelled: MockDraftJob = {
          ...existing,
          status: "cancelled",
          phase: "cancelled",
          updated_at: now,
          completed_at: now,
        };
        controller.jobs.set(jobId, cancelled);
        await fulfillRpc({ ok: true, job: cancelled });
        return;
      }
    }

    if (action === "retry_taskhub_draft") {
      const jobId = String(inner.job_id ?? "");
      const existing = controller.jobs.get(jobId);
      if (existing) {
        const retried: MockDraftJob = {
          ...existing,
          status: "running",
          phase: "generating",
          prompt: inner.prompt ? String(inner.prompt) : existing.prompt,
          attempt: existing.attempt + 1,
          updated_at: now,
          started_at: now,
          completed_at: undefined,
          preview: undefined,
          validation: undefined,
          validation_valid: undefined,
          error: undefined,
        };
        controller.jobs.set(jobId, retried);
        await fulfillRpc({ ok: true, job: retried });
        return;
      }
    }

    if (action === "apply_taskhub_draft") {
      const jobId = String(inner.job_id ?? "");
      const existing = controller.jobs.get(jobId);
      if (existing) {
        const trustBots = Boolean(inner.trust_bots);
        const result = {
          scope_root: existing.scope_root,
          written_task_types: ["ai.dev", "ai.review"],
          created_bot_ids: ["ai-dev-bot", "ai-review-bot"],
          trusted_bot_ids: trustBots ? ["ai-dev-bot", "ai-review-bot"] : [],
          created_task_ids: inner.dispatch_kickoff === false ? [] : ["tsk-kickoff-1"],
        };
        const applied: MockDraftJob = {
          ...existing,
          phase: "applied",
          applied_at: now,
          updated_at: now,
          apply_result: result,
        };
        controller.jobs.set(jobId, applied);
        await fulfillRpc({ ok: true, job: applied, result });
        return;
      }
    }

    if (action === "dismiss_taskhub_draft") {
      const jobId = String(inner.job_id ?? "");
      controller.jobs.delete(jobId);
      await fulfillRpc({ ok: true });
      return;
    }

    await route.fallback();
  });

  return controller;
}

async function assertNoHorizontalOverflow(page: Page, testId?: string): Promise<void> {
  const res = await page.evaluate((id) => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    let elOverflow = 0;
    if (id) {
      const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (el) elOverflow = el.scrollWidth - el.clientWidth;
    }
    return { docOverflow, elOverflow };
  }, testId ?? null);
  expect(res.docOverflow, "page must not overflow horizontally").toBeLessThanOrEqual(1);
  expect(res.elOverflow, "modal must not overflow horizontally").toBeLessThanOrEqual(1);
}

test.describe("Issue #176: AI-Native Async Task Hub Creation Flow", () => {
  test("async start -> progress -> run in background -> reload recovery -> validation & security preview -> trust off/on apply -> cancel & retry -> zh-CN", async ({
    page,
    qaEnv,
  }) => {
    const mock = await installDraftRpcInterceptor(page);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Open Workflow tab
    await page.getByRole("button", { name: "Workflow" }).first().click();
    await expect(page.getByTestId("tasks-main-pane")).toBeVisible();

    // Verify AI Create CTA & preserved New Task manual switcher
    await expect(page.getByTestId("tasks-ai-create-btn")).toBeVisible();
    await page.getByRole("button", { name: "New Task" }).click();
    await expect(page.getByRole("dialog", { name: "New Task" })).toBeVisible();
    await page.getByTestId("new-task-switch-ai-btn").click();

    // AI Create modal opens in Compose view
    const modal = page.getByTestId("ai-draft-taskhub-modal");
    await expect(modal).toBeVisible();
    await page.getByTestId("draft-mode-workflow").click();
    await page.getByTestId("draft-example-chip-0").click();
    await expect(page.getByTestId("draft-prompt-input")).not.toHaveValue("");

    // Submit asynchronously -> transitions immediately to Progress view with signed envelope
    await page.getByTestId("draft-submit-btn").click();
    await expect(page.getByTestId("draft-progress-view")).toBeVisible();
    expect(mock.signedWriteActions[0]?.action).toBe("start_taskhub_draft");
    expect(mock.signedWriteActions[0]?.hasSig).toBe(true);

    // Run in Background -> progress strip displays running card
    await page.getByTestId("draft-run-background-btn").click();
    await expect(modal).toBeHidden();
    await expect(page.getByTestId("taskhub-draft-jobs-strip")).toBeVisible();
    await expect(page.getByTestId("draft-job-card-thdraft-e2e-1")).toBeVisible();

    // Complete job in backend and reload page to verify 100% reload recovery via list_taskhub_drafts
    mock.completeJob("thdraft-e2e-1", { valid: true });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Workflow" }).first().click();
    await expect(page.getByTestId("draft-job-card-thdraft-e2e-1")).toBeVisible();
    await expect(page.getByTestId("draft-job-review-thdraft-e2e-1")).toBeVisible();

    // Open Preview & Apply -> verify pipeline, security warning badges, SOUL toggle, and trust checkbox default UNCHECKED
    await page.getByTestId("draft-job-review-thdraft-e2e-1").click();
    await expect(page.getByTestId("draft-preview-view")).toBeVisible();
    await expect(page.getByTestId("draft-validation-banner")).toHaveAttribute("data-valid", "true");
    await expect(page.getByTestId("draft-preview-pipeline")).toBeVisible();
    await expect(page.getByTestId("draft-bot-security-warning-ai-dev-bot")).toBeVisible();
    await page.getByTestId("draft-bot-soul-toggle-ai-dev-bot").click();
    await expect(modal).toContainText("Write clean minimal diffs");

    const trustCheckbox = page.getByTestId("draft-apply-trust-checkbox");
    await expect(trustCheckbox).not.toBeChecked();
    await expect(page.getByTestId("draft-trust-unchecked-hint")).toBeVisible();

    // Apply with Trust UNCHECKED (trust_bots: false)
    await page.getByTestId("draft-apply-btn").click();
    await expect(modal).toBeHidden();
    const applyUntrusted = mock.signedWriteActions.find((a) => a.action === "apply_taskhub_draft");
    expect(applyUntrusted?.hasSig).toBe(true);
    expect(applyUntrusted?.payload.trust_bots).toBe(false);

    // Start a second draft -> test Cancel Generation -> Edit & Retry -> Validation failure blocking -> Retry -> Trust ON apply
    await page.getByTestId("tasks-ai-create-btn").click();
    await page.getByTestId("draft-mode-workflow").click();
    await page.getByTestId("draft-prompt-input").fill("Create second workflow");
    await page.getByTestId("draft-submit-btn").click();
    await expect(page.getByTestId("draft-progress-view")).toBeVisible();

    await page.getByTestId("draft-cancel-generation-btn").click();
    await expect(page.getByTestId("draft-progress-retry-btn")).toBeVisible();
    await page.getByTestId("draft-progress-retry-btn").click();
    await expect(page.getByTestId("draft-retry-banner")).toBeVisible();

    await page.getByTestId("draft-submit-btn").click();
    await expect(page.getByTestId("draft-progress-view")).toBeVisible();
    await page.getByTestId("draft-run-background-btn").click();

    // Complete with validation errors -> Apply must be disabled
    mock.completeJob("thdraft-e2e-2", { valid: false });
    await page.getByRole("button", { name: "Refresh Workflow" }).click();
    await page.getByTestId("draft-job-review-thdraft-e2e-2").click();
    await expect(page.getByTestId("draft-validation-banner")).toHaveAttribute("data-valid", "false");
    await expect(page.getByTestId("draft-apply-btn")).toBeDisabled();

    // Refine & retry -> complete valid -> explicitly check Trust -> Apply sends trust_bots: true
    await page.getByTestId("draft-preview-retry-btn").click();
    await page.getByTestId("draft-submit-btn").click();
    await page.getByTestId("draft-run-background-btn").click();
    mock.completeJob("thdraft-e2e-2", { valid: true });
    await page.getByRole("button", { name: "Refresh Workflow" }).click();
    await page.getByTestId("draft-job-review-thdraft-e2e-2").click();
    await expect(page.getByTestId("draft-apply-trust-checkbox")).not.toBeChecked();
    await page.getByTestId("draft-apply-trust-checkbox").check();
    await page.getByTestId("draft-apply-btn").click();
    await expect(modal).toBeHidden();

    const applyCalls = mock.signedWriteActions.filter((a) => a.action === "apply_taskhub_draft");
    expect(applyCalls[applyCalls.length - 1]?.payload.trust_bots).toBe(true);

    // Switch locale to zh-CN and verify localized AI Create modal labels
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "任务流" }).first().click();
    await expect(page.getByTestId("tasks-ai-create-btn")).toContainText("AI 创建");
  });

  test("mobile 390x844 viewport: AI Create modal and preview have zero horizontal overflow", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const mock = await installDraftRpcInterceptor(page);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    await page.getByRole("button", { name: /Workflow|任务流/i }).first().click();
    await expect(page.getByTestId("tasks-ai-create-btn")).toBeVisible();
    await page.getByTestId("tasks-ai-create-btn").click();

    const modal = page.getByTestId("ai-draft-taskhub-modal");
    await expect(modal).toBeVisible();
    await assertNoHorizontalOverflow(page, "ai-draft-taskhub-modal");

    await page.getByTestId("draft-mode-workflow").click();
    await page.getByTestId("draft-example-chip-0").click();
    await page.getByTestId("draft-submit-btn").click();
    await expect(page.getByTestId("draft-progress-view")).toBeVisible();
    await assertNoHorizontalOverflow(page, "ai-draft-taskhub-modal");

    await page.getByTestId("draft-run-background-btn").click();
    mock.completeJob("thdraft-e2e-1", { valid: true });
    await page.getByRole("button", { name: /Refresh Workflow|刷新任务流/i }).click();
    await page.getByTestId("draft-job-review-thdraft-e2e-1").click();
    await expect(page.getByTestId("draft-preview-view")).toBeVisible();
    await assertNoHorizontalOverflow(page, "ai-draft-taskhub-modal");
  });
});
