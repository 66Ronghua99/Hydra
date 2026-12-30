import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSummary, TaskAskItem, TaskDetailResponse, TaskFieldSchema } from "@hydra/protocol";
import { translate } from "../../i18n/index.js";
import { buildTypedFieldsPayload, TypedFieldsForm } from "./TypedFieldsForm.js";
import {
  HumanFormAskCard,
  createSubmitFlightGuard,
  parseHumanFormContext,
} from "./HumanFormAskCard.js";
import { ExecutorKindBadge, resolveExecutorKind } from "./ExecutorKindBadge.js";
import { BotCardView } from "./BotRegistryPanels.js";
import { CompactNeedsYouBannerView } from "./NeedsYouBanner.js";
import { TaskDetailScriptOutputPanel, renderTaskDetailOpenAsks } from "./TaskDetailSections.js";
import { WorkflowNodeCard } from "./workflow/WorkflowNodeCard.js";
import type { WorkflowNode } from "./workflow/workflowTypes.js";

const tEn = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
  translate("en", key, params);

describe("TypedFieldsForm & buildTypedFieldsPayload", () => {
  const schema: Record<string, TaskFieldSchema> = {
    release_tag: { type: "string", required: true, description: "Release tag" },
    retries: { type: "number", required: true },
    target_env: { type: "enum", required: true, values: ["staging", "prod"] },
    dry_run: { type: "boolean", default: false },
    tags: { type: "string[]" },
  };

  it("validates required fields and coerces number, boolean, enum, and string[] values", () => {
    const missing = buildTypedFieldsPayload(schema, { retries: "3", target_env: "prod" }, tEn, {
      enforceRequired: true,
    });
    expect(missing).toEqual({
      ok: false,
      error: 'Field "release_tag" is required.',
    });

    const badNum = buildTypedFieldsPayload(
      schema,
      { release_tag: "v1.0.0", retries: "abc", target_env: "prod" },
      tEn,
      { enforceRequired: true }
    );
    expect(badNum.ok).toBe(false);

    const valid = buildTypedFieldsPayload(
      schema,
      {
        release_tag: "v1.2.3",
        retries: "2",
        target_env: "prod",
        dry_run: "true",
        tags: "alpha, beta , ",
      },
      tEn,
      { enforceRequired: true }
    );
    expect(valid).toEqual({
      ok: true,
      fields: {
        release_tag: "v1.2.3",
        retries: 2,
        target_env: "prod",
        dry_run: true,
        tags: ["alpha", "beta"],
      },
    });
  });

  it("renders typed controls for enum, boolean, and text inputs", () => {
    const html = renderToStaticMarkup(
      <TypedFieldsForm
        fields={schema}
        values={{ release_tag: "v2.0" }}
        heading="Form Fields"
        onChange={vi.fn()}
      />
    );
    expect(html).toContain("Form Fields");
    expect(html).toContain('data-testid="typed-field-release_tag"');
    expect(html).toContain('data-testid="typed-field-target_env"');
    expect(html).toContain("staging");
    expect(html).toContain("prod");
    expect(html).toContain('data-testid="typed-field-dry_run"');
  });
});

describe("HumanFormAskCard & NeedsYou / TaskDetail integration", () => {
  const humanAsk: TaskAskItem = {
    id: "ask-hf-1",
    task_id: "tsk-hf-1",
    kind: "human_form",
    prompt: "Approve deployment target and release tag.",
    options: ["Submit", "Cancel"],
    status: "open",
    created_at: 1700000000,
    context: {
      bot_id: "release-gate",
      bot_name: "Release Gate",
      allowed_emits: ["deploy.prod", "finish"],
      input_fields: { commit_sha: "abc1234" },
      form_fields: {
        release_tag: { type: "string", required: true, description: "SemVer tag" },
        target_env: { type: "enum", required: true, values: ["staging", "prod"] },
      },
    },
  };

  it("parses human_form context and renders multi-branch submit buttons in banner and drawer", () => {
    const parsed = parseHumanFormContext(humanAsk.context);
    expect(parsed.allowedEmits).toEqual(["deploy.prod", "finish"]);
    expect(parsed.botName).toBe("Release Gate");
    expect(Object.keys(parsed.formFields)).toEqual(["release_tag", "target_env"]);
    expect(parsed.inputFields).toEqual({ commit_sha: "abc1234" });

    const cardHtml = renderToStaticMarkup(
      <HumanFormAskCard ask={humanAsk} busy={false} onSubmitAction={vi.fn()} />
    );
    expect(cardHtml).toContain('data-testid="human-form-ask-ask-hf-1"');
    expect(cardHtml).toContain("commit_sha: abc1234");
    expect(cardHtml).toContain('data-testid="human-form-submit-deploy.prod"');
    expect(cardHtml).toContain("Submit → deploy.prod");
    expect(cardHtml).toContain('data-testid="human-form-submit-finish"');
    expect(cardHtml).toContain("Submit &amp; Finish");

    const bannerHtml = renderToStaticMarkup(
      <CompactNeedsYouBannerView
        asks={[humanAsk]}
        pendingGroups={[]}
        allTasks={[]}
        taskById={new Map()}
        busyAction={false}
        onSelectTask={vi.fn()}
        onSignedAction={vi.fn()}
        expanded
        onToggleExpanded={vi.fn()}
      />
    );
    expect(bannerHtml).toContain('data-testid="human-form-banner-ask-ask-hf-1"');
    expect(bannerHtml).toContain("human_form");

    const drawerHtml = renderToStaticMarkup(
      <>
        {renderTaskDetailOpenAsks({
          t: tEn,
          locale: "en",
          openAsks: [humanAsk],
          busy: false,
          noteByAsk: {},
          onNoteChange: vi.fn(),
          onSendSigned: vi.fn(),
        })}
      </>
    );
    expect(drawerHtml).toContain('data-testid="human-form-drawer-ask-ask-hf-1"');
    expect(drawerHtml).toContain('data-testid="human-form-submit-deploy.prod"');
  });
});

describe("ExecutorKindBadge, BotCardView, WorkflowNodeCard, and Script Output Panel", () => {
  it("resolves and renders distinct badges for Agent, Script, and Human executors", () => {
    expect(resolveExecutorKind("script")).toBe("script");
    expect(resolveExecutorKind("human")).toBe("human");
    expect(resolveExecutorKind(undefined, "script")).toBe("script");
    expect(resolveExecutorKind(undefined, "human")).toBe("human");
    expect(resolveExecutorKind(undefined, "codex")).toBe("agent");

    const scriptBadge = renderToStaticMarkup(<ExecutorKindBadge kind="script" />);
    const humanBadge = renderToStaticMarkup(<ExecutorKindBadge kind="human" />);
    const agentBadge = renderToStaticMarkup(<ExecutorKindBadge kind="agent" />);
    expect(scriptBadge).toContain('data-executor-kind="script"');
    expect(scriptBadge).toContain("Script");
    expect(humanBadge).toContain('data-executor-kind="human"');
    expect(humanBadge).toContain("Human");
    expect(agentBadge).toContain('data-executor-kind="agent"');
    expect(agentBadge).toContain("Agent");
  });

  it("renders Script/Human executor badges on BotCardView and WorkflowNodeCard", () => {
    const scriptBot: BotSummary = {
      id: "pr-watcher",
      kind: "script",
      scope_root: "/repo",
      project_name: "repo",
      name: "PR Watcher",
      enabled: true,
      trust_status: "trusted",
      config_hash: "abc",
      accepts: ["poll.pr"],
      emits: ["review.human"],
      group_id: "grp-1",
      runtime: { cli: "" },
      workspace: { mode: "readonly" },
      permissions: {
        cli_permission: "default",
        emit_tasks: true,
        notify_owner: false,
        approval_on_start: false,
        approval_on_complete: false,
      },
      max_concurrency: 1,
      max_retries: 0,
      max_hops: 4,
      active_runs: 0,
    };

    const botHtml = renderToStaticMarkup(
      <BotCardView
        bot={scriptBot}
        showScopeBadge={false}
        busyAction={false}
        expanded
        onToggleExpand={vi.fn()}
        onOpenMemory={vi.fn()}
        onSignedAction={vi.fn()}
      />
    );
    expect(botHtml).toContain('data-testid="bot-kind-badge-pr-watcher"');
    expect(botHtml).toContain('data-executor-kind="script"');

    const node: WorkflowNode = {
      id: "tsk-script-1",
      task: {
        id: "tsk-script-1",
        root_id: "tsk-script-1",
        hop_count: 0,
        type: "poll.pr",
        title: "Poll open PRs",
        project_root: "/repo",
        assigned_bot_id: "pr-watcher",
        assigned_cli: "script",
        status: "completed",
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000001,
      },
      groupId: null,
      x: 0,
      y: 0,
      width: 240,
      height: 110,
      layer: 0,
      hiddenDeps: [],
      hasInEdges: false,
      hasOutEdges: true,
      hasActiveIn: false,
      hasActiveOut: false,
    };

    const nodeHtml = renderToStaticMarkup(
      <WorkflowNodeCard
        node={node}
        machineId="m1"
        botKind="script"
        onSelectTask={vi.fn()}
        onOpenBotSession={vi.fn()}
      />
    );
    expect(nodeHtml).toContain('data-testid="workflow-kind-badge-tsk-script-1"');
    expect(nodeHtml).toContain('data-executor-kind="script"');
    expect(nodeHtml).toContain("Script");
  });

  it("renders monospace Script Output panel in TaskDetailDrawer for script runs", () => {
    const detail: TaskDetailResponse = {
      machine_id: "m1",
      task: {
        id: "tsk-s-1",
        root_id: "tsk-s-1",
        hop_count: 0,
        type: "deploy.finalize",
        title: "Deploy v1.2.3",
        project_root: "/repo",
        assigned_bot_id: "deployer-script",
        assigned_cli: "script",
        status: "completed",
        deliverables: { output_tail: "deployed tag=v1.2.3" },
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000005,
      },
      body_md: "",
      runs: [
        {
          id: "run-1",
          task_id: "tsk-s-1",
          bot_id: "deployer-script",
          attempt: 1,
          agent_type: "script",
          status: "completed",
          started_at: 1700000000,
          finished_at: 1700000001,
        },
      ],
      events: [
        {
          id: 1,
          task_id: "tsk-s-1",
          run_id: "run-1",
          seq: 1,
          kind: "lifecycle",
          summary: "Script exited with code 0 (42ms)",
          detail: {
            exit_code: 0,
            duration_ms: 42,
            timed_out: false,
            output_tail: "deployed tag=v1.2.3 env=prod",
          },
          created_at: 1700000001,
        },
      ],
      asks: [],
    };

    const html = renderToStaticMarkup(<TaskDetailScriptOutputPanel detail={detail} />);
    expect(html).toContain('data-testid="script-output-panel"');
    expect(html).toContain('data-testid="script-output-pre"');
    expect(html).toContain("deployed tag=v1.2.3 env=prod");
    expect(html).toContain("exit 0");
    expect(html).toContain("42ms");
  });

  it("ignores gate events on agent and script tasks and caps oversized output tail", () => {
    // 1. Agent task with a gate event containing output_tail/exit_code MUST NOT render Script Output panel.
    const agentWithGate: TaskDetailResponse = {
      machine_id: "m1",
      task: {
        id: "tsk-agent-1",
        root_id: "tsk-agent-1",
        hop_count: 0,
        type: "dev.implement",
        title: "Agent task",
        project_root: "/repo",
        assigned_bot_id: "dev-bot",
        assigned_cli: "codex",
        status: "completed",
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000005,
      },
      body_md: "",
      runs: [
        {
          id: "run-a1",
          task_id: "tsk-agent-1",
          bot_id: "dev-bot",
          attempt: 1,
          agent_type: "codex",
          status: "completed",
          started_at: 1700000000,
          finished_at: 1700000005,
        },
      ],
      events: [
        {
          id: 1,
          task_id: "tsk-agent-1",
          run_id: "run-a1",
          seq: 1,
          kind: "gate",
          summary: "Gate failed",
          detail: { exit_code: 1, output_tail: "gate lint output" },
          created_at: 1700000005,
        },
      ],
      asks: [],
    };
    const agentHtml = renderToStaticMarkup(<TaskDetailScriptOutputPanel detail={agentWithGate} />);
    expect(agentHtml).toBe("");

    // 2. Script task with a later gate event must keep displaying its lifecycle script output (and cap >16 KiB).
    const hugePrefix = "X".repeat(20000);
    const scriptWithGate: TaskDetailResponse = {
      machine_id: "m1",
      task: {
        id: "tsk-script-gate",
        root_id: "tsk-script-gate",
        hop_count: 0,
        type: "deploy.finalize",
        title: "Script with gate",
        project_root: "/repo",
        assigned_bot_id: "deployer-script",
        assigned_cli: "script",
        status: "completed",
        created_by: "owner",
        created_at: 1700000000,
        updated_at: 1700000005,
      },
      body_md: "",
      runs: [
        {
          id: "run-s1",
          task_id: "tsk-script-gate",
          bot_id: "deployer-script",
          attempt: 1,
          agent_type: "script",
          status: "completed",
          started_at: 1700000000,
          finished_at: 1700000005,
        },
      ],
      events: [
        {
          id: 1,
          task_id: "tsk-script-gate",
          run_id: "run-s1",
          seq: 1,
          kind: "lifecycle",
          summary: "Script exited with code 0 (18ms)",
          detail: { exit_code: 0, duration_ms: 18, output_tail: hugePrefix + "TAIL_MARKER" },
          created_at: 1700000002,
        },
        {
          id: 2,
          task_id: "tsk-script-gate",
          run_id: "run-s1",
          seq: 2,
          kind: "gate",
          summary: "Gate passed",
          detail: { exit_code: 0, output_tail: "GATE_SHOULD_NOT_OVERRIDE" },
          created_at: 1700000003,
        },
      ],
      asks: [],
    };
    const scriptHtml = renderToStaticMarkup(<TaskDetailScriptOutputPanel detail={scriptWithGate} />);
    expect(scriptHtml).toContain("TAIL_MARKER");
    expect(scriptHtml).not.toContain("GATE_SHOULD_NOT_OVERRIDE");
    expect(scriptHtml.length).toBeLessThan(20000);
  });

  it("prevents double-submit across branches, deduplicates allowed_emits, and rejects blank string[]", async () => {
    // 1. string[] with only commas/spaces fails required validation.
    const emptyTagsRes = buildTypedFieldsPayload(
      { tags: { type: "string[]", required: true } },
      { tags: " , , " },
      tEn,
      { enforceRequired: true }
    );
    expect(emptyTagsRes.ok).toBe(false);

    // 2. parseHumanFormContext deduplicates allowed_emits and renders each branch once.
    const parsed = parseHumanFormContext({
      allowed_emits: ["deploy.prod", "deploy.prod", "finish", " finish "],
    });
    expect(parsed.allowedEmits).toEqual(["deploy.prod", "finish"]);

    const ask: TaskAskItem = {
      id: "ask-dedup",
      task_id: "tsk-1",
      kind: "human_form",
      prompt: "Pick target",
      status: "open",
      created_at: 1700000000,
      context: {
        allowed_emits: ["deploy.prod", "revise.plan", "deploy.prod"],
        form_fields: {
          tag: { type: "string", required: true },
        },
      },
    };
    const html = renderToStaticMarkup(
      <HumanFormAskCard ask={ask} busy={false} onSubmitAction={vi.fn()} />
    );
    expect(html.match(/human-form-submit-deploy\.prod/g)?.length).toBe(1);

    // 3. Single-flight submit guard blocks rapid double-clicks / second branch click while first is in-flight.
    const guard = createSubmitFlightGuard();
    let resolveFirst!: () => void;
    const onSubmitAction = vi.fn(
      (_emitType: string) =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const p1 = guard.run(() => onSubmitAction("deploy.prod"));
    expect(guard.isBusy()).toBe(true);
    const secondRan = await guard.run(() => onSubmitAction("revise.plan"));
    expect(secondRan).toBe(false);
    expect(onSubmitAction).toHaveBeenCalledTimes(1);
    expect(onSubmitAction).toHaveBeenCalledWith("deploy.prod");
    resolveFirst();
    expect(await p1).toBe(true);
    expect(guard.isBusy()).toBe(false);
  });
});
