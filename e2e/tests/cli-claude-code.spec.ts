import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as baseTest, expect } from "@playwright/test";
import { loginAndUnlock, setMachineMode } from "../src/fixtures.js";
import { startQAEnv, stopQAEnv, type QAEnvHandle } from "../src/qa-env.js";

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createFakeStage2BinDir(): { rootDir: string; binDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-stage2-e2e-"));
  const binDir = path.join(rootDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  writeExecutable(
    path.join(binDir, "node"),
    `#!/bin/sh
if [ "$1" = "-v" ] || [ "$1" = "--version" ]; then
  echo "v22.0.0"
  exit 0
fi
echo "v22.0.0"
`
  );

  writeExecutable(
    path.join(binDir, "npm"),
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
  echo "10.8.2"
  exit 0
fi
echo "fake npm ok: $*"
`
  );

  writeExecutable(
    path.join(binDir, "claude"),
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
  echo "2.1.149 (Claude Code)"
  exit 0
fi
echo "2.1.149 (Claude Code)"
`
  );

  return { rootDir, binDir };
}

function seedClaudeJsonlSession(claudeProjectsDir: string, repoDir: string): void {
  const projDir = path.join(claudeProjectsDir, "demo-repo");
  fs.mkdirSync(projDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: repoDir,
      timestamp: nowIso,
      isSidechain: false,
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "Claude E2E Session: verify thinking stripping",
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd: repoDir,
      timestamp: nowIso,
      isSidechain: false,
      message: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "CLAUDE_SECRET_THINKING_LEAK",
          },
          {
            type: "tool_use",
            id: "toolu_e2e_1",
            name: "Bash",
            input: { command: "echo hidden_tool" },
          },
          {
            type: "text",
            text: "CLAUDE_VISIBLE_MARKDOWN_REPLY",
          },
        ],
      },
    }),
  ];
  fs.writeFileSync(path.join(projDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

baseTest.describe("Stage 2: Native Claude Code & Non-Invasive Provider Profiles E2E", () => {
  baseTest(
    "manages non-invasive MiniMax provider profile with 0600 secrets file and zero ~/.claude/settings.json writes, syncs CLI Engines badge & jump, previews stripped Claude JSONL session, and adapts to zh-CN + 390x844 mobile",
    async ({ page }) => {
      baseTest.setTimeout(150_000);
      const { rootDir, binDir } = createFakeStage2BinDir();
      const claudeProjectsDir = path.join(rootDir, "claude-projects");
      let env: QAEnvHandle | undefined;

      const providerSecret = "sk-minimax-stage2-e2e-secret-9e4d";
      const expectedMask = "••••9e4d";

      try {
        env = await startQAEnv({
          mode: "fake",
          skipBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
          extraAgentEnv: {
            HYDRA_CLI_INSTALL_TEST_BIN_DIR: binDir,
            HYDRA_CLAUDE_DIR: claudeProjectsDir,
          },
        });
        const profilesFilePath = path.join(env.agentConfigDir, "secrets", "claude_profiles.json");
        const configYamlPath = path.join(env.agentConfigDir, "config.yaml");
        const hostClaudeSettingsPath = env.qaHomeDir
          ? path.join(env.qaHomeDir, ".claude", "settings.json")
          : "";

        seedClaudeJsonlSession(claudeProjectsDir, env.repoDir);

        await loginAndUnlock(page, env);
        await setMachineMode(page, "control");

        // 1. Open Settings -> Accounts -> verify OAuth default, then switch to Claude Providers
        await page.getByRole("button", { name: "Settings" }).first().click();
        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await expect(settingsDialog).toBeVisible();
        await settingsDialog.getByRole("button", { name: "Accounts" }).click();
        await expect(settingsDialog.getByTestId("accounts-tab-oauth")).toHaveAttribute(
          "aria-selected",
          "true"
        );

        await settingsDialog.getByTestId("accounts-tab-claude-providers").click();
        await expect(settingsDialog.getByTestId("claude-providers-panel")).toBeVisible({
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("claude-providers-security-banner")).toBeVisible();
        await expect(settingsDialog.getByTestId("claude-profile-card-official")).toBeVisible({
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("claude-profile-active-official")).toBeVisible();

        // 2. Click Add Provider Profile -> MiniMax preset -> enter token + activate immediately -> Save
        await settingsDialog.getByTestId("claude-profile-add-btn").click();
        await expect(settingsDialog.getByTestId("claude-profile-form")).toBeVisible();
        await settingsDialog.getByTestId("claude-preset-btn-minimax").click();
        await expect(settingsDialog.getByTestId("claude-profile-baseurl-input")).toHaveValue(
          "https://api.minimaxi.com/anthropic"
        );
        const tokenInput = settingsDialog.getByTestId("claude-profile-token-input");
        await expect(tokenInput).toHaveAttribute("type", "password");
        await tokenInput.fill(providerSecret);
        await settingsDialog.getByTestId("claude-profile-activate-checkbox").check();
        await settingsDialog.getByTestId("claude-profile-save-btn").click();

        const minimaxCard = settingsDialog.getByTestId("claude-profile-card-minimax");
        await expect(minimaxCard).toBeVisible({ timeout: 15_000 });
        await expect(settingsDialog.getByTestId("claude-profile-active-minimax")).toBeVisible();
        await expect(settingsDialog.getByTestId("claude-profile-mask-minimax")).toHaveText(
          expectedMask
        );

        // Security assertions: zero plaintext in DOM / config.yaml / logs, 0600 file, ZERO ~/.claude/settings.json writes
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(providerSecret);
        expect(fs.existsSync(profilesFilePath)).toBe(true);
        if (process.platform !== "win32") {
          expect(fs.statSync(profilesFilePath).mode & 0o777).toBe(0o600);
        }
        if (hostClaudeSettingsPath) {
          expect(fs.existsSync(hostClaudeSettingsPath)).toBe(false);
        }
        if (fs.existsSync(configYamlPath)) {
          expect(fs.readFileSync(configYamlPath, "utf8")).not.toContain(providerSecret);
        }
        if (fs.existsSync(env.hubLogPath)) {
          expect(fs.readFileSync(env.hubLogPath, "utf8")).not.toContain(providerSecret);
        }
        if (fs.existsSync(env.agentLogPath)) {
          expect(fs.readFileSync(env.agentLogPath, "utf8")).not.toContain(providerSecret);
        }

        // 3. Reload -> verify persistence, check CLI Engines Claude card shows Provider: MiniMax + enable claude, jump back to Claude Providers
        await page.reload();
        await page.getByRole("button", { name: "Settings" }).first().click();
        const reloadedSettings = page.getByRole("dialog", { name: "Settings" });
        await expect(reloadedSettings).toBeVisible();
        await reloadedSettings.getByRole("button", { name: "Machine & Skills" }).click();
        await reloadedSettings.getByTestId("machine-subtab-clis").click();

        const claudeCard = reloadedSettings.getByTestId("cli-engine-card-claude");
        await expect(claudeCard).toBeVisible({ timeout: 15_000 });
        await expect(reloadedSettings.getByTestId("cli-engine-version-claude")).toContainText(
          "v2.1.149",
          { timeout: 15_000 }
        );
        await expect(reloadedSettings.getByTestId("cli-auth-claude-provider")).toContainText(
          "MiniMax",
          { timeout: 15_000 }
        );

        const claudeEnable = reloadedSettings.getByTestId("cli-engine-enable-claude");
        if (!(await claudeEnable.isChecked())) {
          await claudeEnable.check();
        }
        if (await reloadedSettings.getByTestId("machine-config-save-btn").isEnabled()) {
          await reloadedSettings.getByTestId("machine-config-save-btn").click();
          await expect(reloadedSettings.getByTestId("machine-config-saved-notice")).toBeVisible({
            timeout: 15_000,
          });
        }

        // Direct jump from CLI Engines -> Accounts -> Claude Providers
        await reloadedSettings.getByTestId("cli-auth-open-claude-providers").click();
        await expect(reloadedSettings.getByTestId("claude-providers-panel")).toBeVisible({
          timeout: 15_000,
        });
        await expect(reloadedSettings.getByTestId("claude-profile-active-minimax")).toBeVisible();

        // 4. Switch back to Official Claude Login & delete custom MiniMax profile
        await reloadedSettings.getByTestId("claude-profile-use-official").click();
        await expect(reloadedSettings.getByTestId("claude-profile-active-official")).toBeVisible({
          timeout: 15_000,
        });
        await reloadedSettings.getByTestId("claude-profile-delete-minimax").click();
        await reloadedSettings.getByTestId("claude-profile-delete-confirm-btn-minimax").click();
        await expect(reloadedSettings.getByTestId("claude-profile-card-minimax")).toHaveCount(0, {
          timeout: 15_000,
        });

        await reloadedSettings.getByRole("button", { name: "Close settings" }).click();
        await expect(reloadedSettings).toBeHidden();

        // 5. Reload, expand demo-repo, open pre-seeded Claude JSONL session & verify thinking/tool_use stripped
        await page.reload();
        const expandDemoBtn = page.getByRole("button", { name: "Expand demo-repo" });
        await expect(expandDemoBtn).toBeVisible({ timeout: 25_000 });
        await expandDemoBtn.click();

        const claudeSessionItem = page.getByText(/Claude E2E Session/i).first();
        await expect(claudeSessionItem).toBeVisible({ timeout: 25_000 });
        await claudeSessionItem.click();
        await expect(page.getByText("CLAUDE_VISIBLE_MARKDOWN_REPLY")).toBeVisible({
          timeout: 15_000,
        });
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(
          "CLAUDE_SECRET_THINKING_LEAK"
        );

        // 6. Switch to zh-CN & 390x844 mobile viewport -> verify zero raw i18n keys & zero horizontal overflow
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => {
          window.localStorage.setItem("hydra.locale", "zh-CN");
        });
        await page.reload();

        await page.getByRole("button", { name: /设置|Settings/i }).first().click();
        const zhSettings = page.getByRole("dialog", { name: /设置|Settings/i });
        await expect(zhSettings).toBeVisible();
        await zhSettings.getByRole("tab", { name: "CLI 账号" }).click();
        await zhSettings.getByTestId("accounts-tab-claude-providers").click();
        await expect(zhSettings.getByTestId("claude-providers-panel")).toBeVisible({
          timeout: 15_000,
        });
        await expect(zhSettings).not.toContainText("accounts.claudeProviders.");
        await expect(zhSettings).not.toContainText("machineConfig.");

        const hasOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        expect(hasOverflow).toBe(false);
      } finally {
        if (env) {
          await stopQAEnv(env);
        }
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    }
  );
});
