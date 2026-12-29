import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test as baseTest, expect } from "@playwright/test";
import { loginAndUnlock, setMachineMode } from "../src/fixtures.js";
import { startQAEnv, stopQAEnv, type QAEnvHandle } from "../src/qa-env.js";

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

interface MockRegistryServer {
  url: string;
  close: () => Promise<void>;
}

async function startMockRegistryServer(): Promise<MockRegistryServer> {
  const npmVersions: Record<string, string> = {
    "@openai/codex": "0.42.2",
    "@anthropic-ai/claude-code": "2.0.0",
    "@oh-my-pi/pi-coding-agent": "0.8.0",
    "@opencode/cli": "0.15.2",
    "@qwen-code/qwen-code": "0.4.1",
  };

  const server = http.createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (rawPath.startsWith("/pypi/")) {
      const pkg = decodeURIComponent(rawPath.slice("/pypi/".length).split("/")[0] ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ info: { version: pkg === "kimi-cli" ? "0.9.0" : "0.1.0" } }));
      return;
    }

    // Handle both /npm/<encoded-pkg>/latest and /<encoded-pkg>/latest
    let npmPath = rawPath.startsWith("/npm/") ? rawPath.slice("/npm/".length) : rawPath.replace(/^\/+/, "");
    npmPath = npmPath.replace(/\/latest$/, "");
    const decodedPkg = decodeURIComponent(npmPath);
    const version = npmVersions[decodedPkg];
    if (version) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found", path: rawPath }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind mock registry server");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createFakeAutoUpdateBinDir(): { rootDir: string; binDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-cli-updates-e2e-"));
  const binDir = path.join(rootDir, "bin");
  const stateDir = path.join(rootDir, "state");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const codexVerFile = path.join(stateDir, "codex.ver");
  const claudeVerFile = path.join(stateDir, "claude.ver");
  fs.writeFileSync(codexVerFile, "0.42.0\n", "utf8");
  fs.writeFileSync(claudeVerFile, "1.9.0\n", "utf8");

  writeExecutable(
    path.join(binDir, "node"),
    `#!/bin/sh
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
ARGS="$*"
echo "fake npm running: $ARGS"
case "$ARGS" in
  *"@openai/codex"*)
    echo "0.42.2" > ${JSON.stringify(codexVerFile)}
    echo "updated @openai/codex to 0.42.2"
    ;;
  *"@anthropic-ai/claude-code"*)
    echo "2.0.0" > ${JSON.stringify(claudeVerFile)}
    echo "updated @anthropic-ai/claude-code to 2.0.0"
    ;;
esac
exit 0
`
  );

  writeExecutable(
    path.join(binDir, "codex"),
    `#!/bin/sh
VER=$(cat ${JSON.stringify(codexVerFile)})
echo "codex-cli $VER"
`
  );

  writeExecutable(
    path.join(binDir, "claude"),
    `#!/bin/sh
VER=$(cat ${JSON.stringify(claudeVerFile)})
echo "$VER (Claude Code)"
`
  );

  writeExecutable(
    path.join(binDir, "agy"),
    `#!/bin/sh
echo "agy 1.2.0"
`
  );

  return { rootDir, binDir };
}

baseTest.describe("PR 2: Coding CLI Auto-Update Check, Safe Update All & Major Guard E2E", () => {
  baseTest(
    "checks updates via local mock registry, runs Update All skipping major claude, requires Major confirm dialog for claude, syncs System Updates Coding CLIs card, and adapts to zh-CN + 390x844 mobile",
    async ({ page }) => {
      baseTest.setTimeout(150_000);
      const mockRegistry = await startMockRegistryServer();
      const { rootDir, binDir } = createFakeAutoUpdateBinDir();
      let env: QAEnvHandle | undefined;

      try {
        env = await startQAEnv({
          mode: "fake",
          skipBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
          extraAgentEnv: {
            HYDRA_CLI_INSTALL_TEST_BIN_DIR: binDir,
            HYDRA_CLI_UPDATE_TEST_REGISTRY_URL: mockRegistry.url,
          },
        });
        await loginAndUnlock(page, env);
        await setMachineMode(page, "control");

        // 1. Open Settings -> Machine & Skills -> CLI Engines -> click Check Updates
        await page.getByRole("button", { name: "Settings" }).first().click();
        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await expect(settingsDialog).toBeVisible();
        await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();
        await settingsDialog.getByTestId("machine-subtab-clis").click();

        const checkBtn = settingsDialog.getByTestId("cli-check-updates-btn");
        await expect(checkBtn).toBeVisible({ timeout: 15_000 });
        await expect(settingsDialog.getByTestId("cli-engine-version-codex")).toContainText(
          "v0.42.0",
          { timeout: 15_000 }
        );
        await expect(settingsDialog.getByTestId("cli-engine-version-claude")).toContainText(
          "v1.9.0",
          { timeout: 15_000 }
        );
        await checkBtn.click();

        // 2. Verify codex (patch), claude (major + Major badge), agy (managed externally, zero error)
        await expect(settingsDialog.getByTestId("cli-update-badge-codex")).toContainText("v0.42.0", {
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("cli-update-badge-codex")).toContainText("v0.42.2");

        await expect(settingsDialog.getByTestId("cli-update-badge-claude")).toContainText("v1.9.0");
        await expect(settingsDialog.getByTestId("cli-update-badge-claude")).toContainText("v2.0.0");
        await expect(settingsDialog.getByTestId("cli-major-badge-claude")).toBeVisible();
        await expect(settingsDialog.getByTestId("cli-update-check-error-agy")).toHaveCount(0);
        await expect(settingsDialog.getByTestId("cli-skipped-major-hint")).toContainText("1 major");

        // 3. Click Update All -> upgrades codex automatically, skips major claude
        const updateAllBtn = settingsDialog.getByTestId("cli-update-all-btn");
        await expect(updateAllBtn).toBeEnabled();
        await expect(updateAllBtn).toContainText("(1)");
        await updateAllBtn.click();

        // Wait for codex to reach v0.42.2 and lose its update badge, while claude remains on v1.9.0 with Major badge
        await expect(settingsDialog.getByTestId("cli-engine-version-codex")).toContainText(
          "v0.42.2",
          { timeout: 30_000 }
        );
        await expect(settingsDialog.getByTestId("cli-update-badge-codex")).toHaveCount(0, {
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("cli-major-badge-claude")).toBeVisible();
        await expect(settingsDialog.getByTestId("cli-update-badge-claude")).toContainText("v1.9.0");

        // 4. Click claude Update -> opens Major confirmation alertdialog -> confirm -> upgrades claude to v2.0.0
        await settingsDialog.getByTestId("cli-install-btn-claude").click();
        const majorDialog = page.getByTestId("cli-major-update-confirm");
        await expect(majorDialog).toBeVisible();
        await expect(majorDialog).toHaveAttribute("role", "alertdialog");
        await majorDialog.getByTestId("cli-major-update-confirm-btn").click();

        await expect(settingsDialog.getByTestId("cli-engine-version-claude")).toContainText(
          "v2.0.0",
          { timeout: 30_000 }
        );
        await expect(settingsDialog.getByTestId("cli-major-badge-claude")).toHaveCount(0, {
          timeout: 15_000,
        });

        // 5. Switch to System Updates -> verify Coding CLIs card is synced & Manage in CLI Engines jumps back
        await settingsDialog.getByRole("button", { name: "System Updates" }).click();
        const codingClisCard = settingsDialog.getByTestId("system-updates-coding-clis-card");
        await expect(codingClisCard).toBeVisible({ timeout: 15_000 });
        await expect(codingClisCard.getByTestId("sys-updates-cli-up-to-date")).toBeVisible({
          timeout: 15_000,
        });
        await codingClisCard.getByTestId("sys-updates-open-cli-engines-btn").click();
        await expect(settingsDialog.getByTestId("machine-cli-engines-panel")).toBeVisible({
          timeout: 15_000,
        });

        await settingsDialog.getByRole("button", { name: "Close settings" }).click();
        await expect(settingsDialog).toBeHidden();

        // 6. Switch to zh-CN & 390x844 mobile viewport -> verify zero raw keys & zero horizontal overflow
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(() => {
          window.localStorage.setItem("hydra.locale", "zh-CN");
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.getByRole("button", { name: "选择当前主机" })).toBeVisible({
          timeout: 15_000,
        });

        await page.getByRole("button", { name: /设置|Settings/i }).first().click();
        const zhSettings = page.getByRole("dialog", { name: /设置|Settings/i });
        await expect(zhSettings).toBeVisible();
        await zhSettings.getByRole("tab", { name: "主机与 Skills" }).click();
        await zhSettings.getByTestId("machine-subtab-clis").click();
        await expect(zhSettings.getByTestId("cli-check-updates-btn")).toBeVisible({
          timeout: 15_000,
        });
        await expect(zhSettings).not.toContainText("machineConfig.");
        await expect(zhSettings).not.toContainText("updates.codingClis.");

        const hasOverflowCli = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        expect(hasOverflowCli).toBe(false);

        const backToSettingsIndex = zhSettings.getByTestId("mobile-settings-back-btn");
        if (await backToSettingsIndex.isVisible().catch(() => false)) {
          await backToSettingsIndex.click();
        }
        await zhSettings.getByRole("tab", { name: "系统更新" }).click();
        await expect(zhSettings.getByTestId("system-updates-coding-clis-card")).toBeVisible({
          timeout: 15_000,
        });
        await expect(zhSettings).not.toContainText("updates.codingClis.");
        const hasOverflowUpdates = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        expect(hasOverflowUpdates).toBe(false);
      } finally {
        if (env) {
          await stopQAEnv(env);
        }
        await mockRegistry.close();
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    }
  );
});
