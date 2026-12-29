import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as baseTest } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode } from "../src/fixtures.js";
import { startQAEnv, stopQAEnv, type QAEnvHandle } from "../src/qa-env.js";

function createFakeStage1BinDir(): { rootDir: string; binDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-stage1-cli-e2e-"));
  const binDir = path.join(rootDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const writeExecutable = (name: string, content: string) => {
    const filePath = path.join(binDir, name);
    fs.writeFileSync(filePath, content, { mode: 0o755 });
  };

  writeExecutable(
    "node",
    `#!/bin/sh
echo "v22.0.0"
`
  );

  writeExecutable(
    "npm",
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "10.9.0"
  exit 0
fi
echo "fake npm ok: $*"
exit 0
`
  );

  writeExecutable(
    "opencode",
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
  echo "0.15.2"
  exit 0
fi
echo "opencode 0.15.2"
`
  );

  writeExecutable(
    "qwen",
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-v" ]; then
  echo "0.4.1"
  exit 0
fi
echo "qwen-code 0.4.1"
`
  );

  return { rootDir, binDir };
}

function sqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function seedOpenCodeSqliteDB(dbPath: string, repoDir: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const nowMs = Date.now();
  const userMsgData = JSON.stringify({ role: "user" });
  const asstMsgData = JSON.stringify({ role: "assistant" });
  const userPartData = JSON.stringify({
    type: "text",
    text: "Explain OpenCode adapter architecture",
  });
  const reasoningPartData = JSON.stringify({
    type: "reasoning",
    text: "OPENCODE_SECRET_REASONING_LEAK",
  });
  const textPartData = JSON.stringify({
    type: "text",
    text: "OPENCODE_VISIBLE_MARKDOWN_REPLY",
  });

  const sql = `
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  title TEXT,
  directory TEXT,
  parent_id TEXT,
  time_created INTEGER,
  time_updated INTEGER
);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  time_created INTEGER,
  data TEXT
);
CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  session_id TEXT,
  time_created INTEGER,
  data TEXT
);
INSERT INTO session (id, title, directory, parent_id, time_created, time_updated)
VALUES ('oc-sess-1', 'OpenCode E2E Session', ${sqlString(repoDir)}, '', ${nowMs - 10_000}, ${nowMs});
INSERT INTO message (id, session_id, time_created, data)
VALUES ('oc-msg-1', 'oc-sess-1', ${nowMs - 9_000}, ${sqlString(userMsgData)});
INSERT INTO message (id, session_id, time_created, data)
VALUES ('oc-msg-2', 'oc-sess-1', ${nowMs - 5_000}, ${sqlString(asstMsgData)});
INSERT INTO part (id, message_id, session_id, time_created, data)
VALUES ('oc-part-1', 'oc-msg-1', 'oc-sess-1', ${nowMs - 9_000}, ${sqlString(userPartData)});
INSERT INTO part (id, message_id, session_id, time_created, data)
VALUES ('oc-part-2', 'oc-msg-2', 'oc-sess-1', ${nowMs - 6_000}, ${sqlString(reasoningPartData)});
INSERT INTO part (id, message_id, session_id, time_created, data)
VALUES ('oc-part-3', 'oc-msg-2', 'oc-sess-1', ${nowMs - 5_000}, ${sqlString(textPartData)});
`;

  const res = spawnSync("sqlite3", [dbPath, sql], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`failed to seed opencode.db via sqlite3: ${res.stderr || res.error?.message}`);
  }
}

function seedQwenJsonlSession(qwenDir: string, repoDir: string): void {
  const chatsDir = path.join(qwenDir, "proj1", "chats");
  fs.mkdirSync(chatsDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const lines = [
    JSON.stringify({
      sessionId: "qwen-sess-1",
      cwd: repoDir,
      timestamp: nowIso,
      type: "user",
      message: {
        role: "user",
        parts: [{ text: "Qwen E2E Session: verify JSONL stripping" }],
      },
    }),
    JSON.stringify({
      sessionId: "qwen-sess-1",
      cwd: repoDir,
      timestamp: nowIso,
      type: "assistant",
      message: {
        role: "model",
        parts: [
          { thought: true, text: "QWEN_SECRET_THOUGHT_LEAK" },
          { text: "QWEN_VISIBLE_MARKDOWN_REPLY" },
        ],
      },
    }),
  ];
  fs.writeFileSync(path.join(chatsDir, "qwen-sess-1.jsonl"), `${lines.join("\n")}\n`, "utf8");
}

baseTest.describe("Stage 1: OpenCode & Qwen Code Full-Stack Native Integration E2E", () => {
  baseTest(
    "detects OpenCode & Qwen Code in CLI Engines, verifies DASHSCOPE_API_KEY consumers, renders stripped SQLite/JSONL sessions, allows NewSession selection, and adapts to zh-CN + 390x844 mobile",
    async ({ page }) => {
      baseTest.setTimeout(150_000);
      const { rootDir, binDir } = createFakeStage1BinDir();
      const opencodeDbPath = path.join(rootDir, "opencode-data", "opencode.db");
      const qwenDir = path.join(rootDir, "qwen-projects");
      let env: QAEnvHandle | undefined;
      const dashscopeSecret = "sk-dash-stage1-e2e-secret-7b4c";
      try {
        env = await startQAEnv({
          mode: "fake",
          skipBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
          extraAgentEnv: {
            HYDRA_CLI_INSTALL_TEST_BIN_DIR: binDir,
            HYDRA_OPENCODE_DB_PATH: opencodeDbPath,
            HYDRA_QWEN_DIR: qwenDir,
          },
        });
        seedOpenCodeSqliteDB(opencodeDbPath, env.repoDir);
        seedQwenJsonlSession(qwenDir, env.repoDir);

        await loginAndUnlock(page, env);
        await setMachineMode(page, "control");

        // 1. Open Settings -> Machine & Skills -> CLI Engines -> verify node prereq, OpenCode & Qwen Code cards + versions, enable both
        await page.getByRole("button", { name: "Settings" }).first().click();
        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await expect(settingsDialog).toBeVisible();
        await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();
        await settingsDialog.getByTestId("machine-subtab-clis").click();

        await expect(settingsDialog.getByTestId("cli-env-summary-bar")).toBeVisible({
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("cli-prereq-badge-node")).toContainText("node");
        await expect(settingsDialog.getByTestId("cli-prereq-badge-node")).toContainText("v22.0.0");

        const opencodeCard = settingsDialog.getByTestId("cli-engine-card-opencode");
        const qwenCard = settingsDialog.getByTestId("cli-engine-card-qwen-code");
        await expect(opencodeCard).toBeVisible({ timeout: 15_000 });
        await expect(qwenCard).toBeVisible({ timeout: 15_000 });
        await expect(settingsDialog.getByTestId("cli-engine-version-opencode")).toContainText(
          "v0.15.2",
          { timeout: 15_000 }
        );
        await expect(settingsDialog.getByTestId("cli-engine-version-qwen-code")).toContainText(
          "v0.4.1",
          { timeout: 15_000 }
        );

        const ocCheckbox = settingsDialog.getByTestId("cli-engine-enable-opencode");
        if (!(await ocCheckbox.isChecked())) {
          await ocCheckbox.check();
        }
        const qwenCheckbox = settingsDialog.getByTestId("cli-engine-enable-qwen-code");
        if (!(await qwenCheckbox.isChecked())) {
          await qwenCheckbox.check();
        }
        if (await settingsDialog.getByTestId("machine-config-save-btn").isEnabled()) {
          await settingsDialog.getByTestId("machine-config-save-btn").click();
          await expect(settingsDialog.getByTestId("machine-config-saved-notice")).toBeVisible({
            timeout: 15_000,
          });
        }

        // 2. Jump directly to Official API Keys -> verify DASHSCOPE_API_KEY consumers include both OpenCode & Qwen Code
        await settingsDialog.getByTestId("cli-auth-open-api-keys-qwen-code").click();
        await expect(settingsDialog.getByTestId("official-api-keys-panel")).toBeVisible({
          timeout: 15_000,
        });
        const dashRow = settingsDialog.getByTestId("api-key-row-DASHSCOPE_API_KEY");
        await expect(dashRow).toBeVisible({ timeout: 15_000 });
        await expect(dashRow.locator('[data-agent-icon="opencode"]')).toBeVisible();
        await expect(dashRow.locator('[data-agent-icon="qwen-code"]')).toBeVisible();

        // Set DASHSCOPE_API_KEY and verify masked hint + zero plaintext leak
        await dashRow.getByTestId("api-key-edit-btn-DASHSCOPE_API_KEY").click();
        await dashRow.getByTestId("api-key-input-DASHSCOPE_API_KEY").fill(dashscopeSecret);
        await dashRow.getByTestId("api-key-save-btn-DASHSCOPE_API_KEY").click();
        await expect(dashRow.getByTestId("api-key-mask-DASHSCOPE_API_KEY")).toHaveText("••••7b4c", {
          timeout: 15_000,
        });
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(dashscopeSecret);

        await settingsDialog.getByRole("button", { name: "Close settings" }).click();
        await expect(settingsDialog).toBeHidden();

        // 3. Reload so newly enabled adapters sync pre-seeded OpenCode SQLite & Qwen JSONL sessions
        await page.reload();
        const expandDemoBtn = page.getByRole("button", { name: "Expand demo-repo" });
        await expect(expandDemoBtn).toBeVisible({ timeout: 25_000 });
        await expandDemoBtn.click();

        const opencodeSessionItem = page.getByText("OpenCode E2E Session").first();
        await expect(opencodeSessionItem).toBeVisible({ timeout: 25_000 });
        await opencodeSessionItem.click();
        await expect(page.getByText("OPENCODE_VISIBLE_MARKDOWN_REPLY")).toBeVisible({
          timeout: 15_000,
        });
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(
          "OPENCODE_SECRET_REASONING_LEAK"
        );

        const qwenSessionItem = page.getByText(/Qwen E2E Session/i).first();
        await expect(qwenSessionItem).toBeVisible({ timeout: 25_000 });
        await qwenSessionItem.click();
        await expect(page.getByText("QWEN_VISIBLE_MARKDOWN_REPLY")).toBeVisible({
          timeout: 15_000,
        });
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(
          "QWEN_SECRET_THOUGHT_LEAK"
        );

        // 4. Verify NewSessionModal exposes both OpenCode & Qwen Code
        await page.getByRole("button", { name: /New Session/i }).first().click();
        const newSessionDialog = page.getByRole("dialog", { name: /New Session/i });
        await expect(newSessionDialog).toBeVisible();
        const cliSelect = newSessionDialog.locator("select").first();
        await cliSelect.selectOption("opencode");
        await expect(cliSelect).toHaveValue("opencode");
        await cliSelect.selectOption("qwen-code");
        await expect(cliSelect).toHaveValue("qwen-code");
        await newSessionDialog.getByRole("button", { name: "Close" }).click();
        await expect(newSessionDialog).toBeHidden();

        // 5. Switch to zh-CN & 390x844 mobile viewport -> verify zero raw i18n keys & zero horizontal overflow
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => {
          window.localStorage.setItem("hydra.locale", "zh-CN");
        });
        await page.reload();

        await page.getByRole("button", { name: /设置|Settings/i }).first().click();
        const zhSettings = page.getByRole("dialog", { name: /设置|Settings/i });
        await expect(zhSettings).toBeVisible();
        await zhSettings.getByRole("tab", { name: "主机与 Skills" }).click();
        await zhSettings.getByTestId("machine-subtab-clis").click();
        await expect(zhSettings.getByTestId("cli-engine-card-opencode")).toBeVisible({
          timeout: 15_000,
        });
        await expect(zhSettings.getByTestId("cli-engine-card-qwen-code")).toBeVisible();
        await expect(zhSettings).not.toContainText("machineConfig.");
        await expect(zhSettings).not.toContainText("accounts.apiKeys.");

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
