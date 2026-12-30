import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

test.describe("Suite 5B: Hybrid Script + Human Workflow Executors E2E", () => {
  test("executes script -> human_form -> script pipeline end-to-end with executor badges and script output panel", async ({
    page,
    qaEnv,
  }) => {
    // Seed a 3-stage project-scoped hybrid pipeline (script -> human -> script) in qaEnv.repoDir/.hydra.
    const hydraDir = path.join(qaEnv.repoDir, ".hydra");
    const botsDir = path.join(hydraDir, "bots");
    for (const id of ["intake-script", "approval-human", "deploy-script"]) {
      fs.mkdirSync(path.join(botsDir, id), { recursive: true });
    }

    fs.writeFileSync(
      path.join(hydraDir, "task-types.yaml"),
      [
        "version: 1",
        "types:",
        "  hybrid.intake:",
        '    description: "Kick off hybrid pipeline"',
        "    fields:",
        "      source_id:",
        "        type: string",
        "        required: true",
        "  hybrid.approval:",
        '    description: "Human release approval step"',
        "    fields:",
        "      source_id:",
        "        type: string",
        "        required: true",
        "      intake_note:",
        "        type: string",
        "        required: true",
        "  hybrid.deploy:",
        '    description: "Final script deployment step"',
        "    fields:",
        "      source_id:",
        "        type: string",
        "        required: true",
        "      intake_note:",
        "        type: string",
        "        required: true",
        "      release_tag:",
        "        type: string",
        "        required: true",
        "      target_env:",
        "        type: enum",
        "        values: [staging, prod]",
        "        required: true",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    fs.writeFileSync(
      path.join(botsDir, "intake-script", "intake.sh"),
      [
        "#!/bin/sh",
        "set -eu",
        `SRC=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"source_id":"\\([^"]*\\)".*/\\1/p')`,
        `"$HYDRA_BIN" task emit --type hybrid.approval --title "Review Release $SRC" --field "source_id=$SRC" --field "intake_note=checked-by-script"`,
        `echo "INTAKE_OK source=$SRC"`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(botsDir, "intake-script", "bot.yaml"),
      [
        "id: intake-script",
        "kind: script",
        'name: "Intake Script"',
        'accepts: ["hybrid.intake"]',
        'emits: ["hybrid.approval"]',
        "workspace:",
        '  mode: "readonly"',
        "script:",
        '  file: "intake.sh"',
        "  timeout_sec: 30",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    fs.writeFileSync(
      path.join(botsDir, "approval-human", "bot.yaml"),
      [
        "id: approval-human",
        "kind: human",
        'name: "Release Gate"',
        'accepts: ["hybrid.approval"]',
        'emits: ["hybrid.deploy", "finish"]',
        "form:",
        '  prompt: "Confirm release tag and target environment before deploy."',
        "  fields:",
        "    release_tag:",
        "      type: string",
        "      required: true",
        '      description: "SemVer release tag"',
        "    target_env:",
        "      type: enum",
        "      required: true",
        "      values: [staging, prod]",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    fs.writeFileSync(
      path.join(botsDir, "deploy-script", "bot.yaml"),
      [
        "id: deploy-script",
        "kind: script",
        'name: "Deploy Script"',
        'accepts: ["hybrid.deploy"]',
        'emits: ["finish"]',
        "workspace:",
        '  mode: "readonly"',
        "script:",
        "  cmd: |",
        `    SRC=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"source_id":"\\([^"]*\\)".*/\\1/p')`,
        `    TAG=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"release_tag":"\\([^"]*\\)".*/\\1/p')`,
        `    ENV=$(printf '%s' "$HYDRA_FIELDS_JSON" | sed -n 's/.*"target_env":"\\([^"]*\\)".*/\\1/p')`,
        `    echo "DEPLOY_OK source=$SRC tag=$TAG env=$ENV"`,
        "  timeout_sec: 30",
        "  silent_if_no_emit: true",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    // Trust Stage 1 bot via CLI so `demo-repo` is immediately registered as a known project scope
    // in TaskHub, while leaving Stage 2 (human) & Stage 3 (script) untrusted for UI Ed25519 trust.
    expect(qaEnv.agentServerBin, "qaEnv.agentServerBin must be set").toBeTruthy();
    const trustRes = spawnSync(
      qaEnv.agentServerBin!,
      [
        "bot-trust",
        "--dir",
        qaEnv.agentConfigDir,
        "--project",
        qaEnv.repoDir,
        "--bot",
        "intake-script",
      ],
      { encoding: "utf8" },
    );
    expect(
      trustRes.status,
      `agent-server bot-trust failed: ${trustRes.stdout}\n${trustRes.stderr}`,
    ).toBe(0);

    await loginAndUnlock(page, qaEnv);

    // Attach error monitors post-login (before login, initial /api/auth/me probe returns expected 401).
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
    });

    await setMachineMode(page, "control");

    // Open Workflow view and switch to demo-repo project scope.
    await page.getByRole("button", { name: "Workflow" }).first().click();
    await expect(page.getByTestId("tasks-main-pane")).toBeVisible();

    const scopeRail = page.getByLabel("Task scopes");
    await expect(scopeRail).toBeVisible();
    const repoScopeBtn = scopeRail.getByRole("button", { name: /demo-repo/i }).first();
    await expect(repoScopeBtn).toBeVisible();
    await repoScopeBtn.click();

    // Open Bot Pipelines sub-tab to verify distinct Script / Human executor badges and trust bots.
    await page.getByRole("button", { name: /Bot Pipelines/i }).first().click();

    await expect(page.getByTestId("bot-kind-badge-intake-script")).toHaveAttribute(
      "data-executor-kind",
      "script",
    );
    await expect(page.getByTestId("bot-kind-badge-approval-human")).toHaveAttribute(
      "data-executor-kind",
      "human",
    );
    await expect(page.getByTestId("bot-kind-badge-deploy-script")).toHaveAttribute(
      "data-executor-kind",
      "script",
    );

    // Trust all untrusted bots in this scope using signed Ed25519 trust flow.
    const trustAllBtn = page.getByRole("button", { name: /Trust All/i }).first();
    await expect(trustAllBtn).toBeVisible();
    await trustAllBtn.click();
    const confirmAllBtn = page.getByRole("button", { name: /Confirm Trust All/i }).first();
    await expect(confirmAllBtn).toBeVisible();
    await confirmAllBtn.click();
    await expect(page.getByRole("button", { name: "Enabled", exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });

    // Switch back to Tasks sub-tab and enable Workflow graph mode.
    await page.getByRole("button", { name: /^Tasks\s*\(/i }).first().click();
    await page.getByTestId("tasks-view-mode-workflow").click();

    // Kick off Stage 1 via the New Task modal (also exercises refactored TypedFieldsForm).
    await page.getByRole("button", { name: "New Task" }).click();
    const modal = page.getByRole("dialog", { name: "New Task" });
    await expect(modal).toBeVisible();
    await modal.locator("select").nth(1).selectOption("hybrid.intake");
    await modal.getByPlaceholder("Short, clear task title...").fill("Hybrid Release PR-99");
    await modal.getByTestId("typed-field-source_id").fill("pr-99");
    await modal.getByRole("button", { name: "Create Task" }).click();
    await expect(modal).toBeHidden();

    // Stage 1 script executes automatically and emits Stage 2 human_form ask in Needs You.
    const toggleNeedsYou = page.getByTestId("needs-you-toggle-btn");
    await expect(toggleNeedsYou).toBeVisible({ timeout: 20_000 });
    if ((await toggleNeedsYou.getAttribute("aria-expanded")) === "false") {
      await toggleNeedsYou.click();
    }

    const humanFormCard = page.locator('[data-testid^="human-form-ask-"]').first();
    await expect(humanFormCard).toBeVisible({ timeout: 20_000 });
    await expect(humanFormCard).toContainText("Confirm release tag and target environment before deploy.");
    await expect(humanFormCard).toContainText("source_id: pr-99");
    await expect(humanFormCard).toContainText("intake_note: checked-by-script");

    // Fill typed form fields and click the `hybrid.deploy` branch submit button.
    await humanFormCard.locator('[data-testid$="-release_tag"]').fill("v3.1.0");
    await humanFormCard.locator('[data-testid$="-target_env"]').selectOption("prod");
    await humanFormCard.getByTestId("human-form-submit-hybrid.deploy").click();

    // Human form ask disappears once submitted.
    await expect(humanFormCard).toBeHidden({ timeout: 15_000 });

    // Verify Stage 3 script node completes on the Workflow graph with executor kind badges.
    const deployNode = page
      .locator('[data-testid^="workflow-node-"]')
      .filter({ hasText: "hybrid.deploy" })
      .first();
    await expect(deployNode).toBeVisible({ timeout: 20_000 });
    await expect(deployNode).toHaveAttribute("data-node-status", "completed", { timeout: 20_000 });
    await expect(deployNode.locator('[data-executor-kind="script"]').first()).toBeVisible();

    const humanNode = page
      .locator('[data-testid^="workflow-node-"]')
      .filter({ hasText: "hybrid.approval" })
      .first();
    await expect(humanNode).toBeVisible();
    await expect(humanNode.locator('[data-executor-kind="human"]').first()).toBeVisible();

    // Open Stage 3 TaskDetailDrawer and verify the monospace Script Output panel renders propagated values.
    await deployNode.click();
    const drawer = page.getByRole("dialog", { name: "Task detail" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId("script-output-panel")).toBeVisible();
    await expect(drawer.getByTestId("script-output-pre")).toContainText(
      "DEPLOY_OK source=pr-99 tag=v3.1.0 env=prod",
    );
    await expect(drawer.getByTestId("script-output-panel")).toContainText("exit 0");

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(serverErrors).toEqual([]);
  });
});
