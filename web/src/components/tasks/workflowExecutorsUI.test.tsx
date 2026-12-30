import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSummary, TaskAskItem, TaskDetailResponse, TaskFieldSchema } from "@hydra/protocol";
import { translate } from "../../i18n/index.js";
import { buildTypedFieldsPayload, TypedFieldsForm } from "./TypedFieldsForm.js";
import { HumanFormAskCard, parseHumanFormContext } from "./HumanFormAskCard.js";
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
});
