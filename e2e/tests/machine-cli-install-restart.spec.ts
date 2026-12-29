import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as baseTest } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import { startQAEnv, stopQAEnv, type QAEnvHandle } from "../src/qa-env.js";

function createFakePackageManagerDir(): { rootDir: string; binDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-cli-install-e2e-"));
  const binDir = path.join(rootDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  const fakeNpmPath = path.join(binDir, "npm");
  const fakeNpmScript = `#!/bin/sh
set -e
if [ "$1" = "--version" ]; then
  echo "10.9.0"
  exit 0
fi
if [ "$1" = "install" ] && [ "$2" = "-g" ] && [ "$3" = "@openai/codex@latest" ]; then
  echo "Using proxy: \${HTTPS_PROXY:-direct}"
  echo "Fetching @openai/codex@latest..."
  sleep 1
  cat > "${binDir}/codex" <<'EOF_CODEX'
#!/bin/sh
echo "codex-cli 0.99.1"
EOF_CODEX
  chmod +x "${binDir}/codex"
  echo "added 12 packages in 1s"
  exit 0
fi
if [ "$1" = "install" ] && [ "$2" = "-g" ] && [ "$3" = "@oh-my-pi/pi-coding-agent@latest" ]; then
  echo "Installing @oh-my-pi/pi-coding-agent@latest (slow test)..."
  i=0
  while [ $i -lt 30 ]; do
    sleep 1
    i=$((i + 1))
  done
  exit 0
fi
echo "unexpected npm args: $*" >&2
exit 1
`;
  fs.writeFileSync(fakeNpmPath, fakeNpmScript, { mode: 0o755 });
  return { rootDir, binDir };
}

baseTest.describe("Phase 2: Coding CLI Proxy-Aware Install & Sandbox Fail-Closed Restart E2E", () => {
  baseTest(
    "installs codex via redacted proxy, enables CLI & jumps to Accounts, cancels slow omp install, verifies sandbox restart fail-closed, zh-CN & 390x844 layout",
    async ({ page }) => {
      baseTest.setTimeout(150_000);
      const { rootDir, binDir } = createFakePackageManagerDir();
      let env: QAEnvHandle | undefined;
      const proxySecret = "supersecretpass99";
      try {
        env = await startQAEnv({
          mode: "fake",
          skipBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
          extraAgentEnv: {
            HYDRA_CLI_INSTALL_TEST_BIN_DIR: binDir,
          },
        });
        await loginAndUnlock(page, env);
        await setMachineMode(page, "control");

        // 1. Open Settings -> Machine & Skills -> configure proxy with credentials on General & Paths
        await page.getByRole("button", { name: "Settings" }).first().click();
        const settingsDialog = page.getByRole("dialog", { name: "Settings" });
        await expect(settingsDialog).toBeVisible();
        await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();
        await expect(settingsDialog.getByTestId("machine-config-general-card")).toBeVisible({
          timeout: 15_000,
        });

        // Verify HYDRA_NO_SERVICE_CTL=1 fail-closed Restart Agent button is disabled with clear reason
        const restartBtn = settingsDialog.getByTestId("restart-agent-btn");
        await expect(restartBtn).toBeVisible({ timeout: 15_000 });
        await expect(restartBtn).toBeDisabled();
        await expect(
          settingsDialog.getByTestId("restart-agent-unavailable-reason")
        ).toBeVisible();

        // Configure machine proxy with credentials so redaction is verified end-to-end
        const netCard = settingsDialog.getByTestId("machine-network-accel-card");
        await netCard.getByRole("radio", { name: /Local \/ Custom Proxy/i }).click();
        await netCard
          .getByLabel(/Proxy URL/i)
          .fill(`http://qauser:${proxySecret}@127.0.0.1:18999`);
        await netCard.getByRole("button", { name: "Save Network Config" }).click();
        await expect(netCard.getByText(/Saved network acceleration/i)).toBeVisible({
          timeout: 15_000,
        });

        // 2. Switch to CLI Engines -> verify prereqs, redacted proxy badge, agy guided_copy, codex auto_package
        await settingsDialog.getByTestId("machine-subtab-clis").click();
        await expect(settingsDialog.getByTestId("cli-env-summary-bar")).toBeVisible({
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("cli-prereq-badge-npm")).toContainText("npm");
        await expect(settingsDialog.getByTestId("cli-env-proxy-badge")).toContainText(
          "127.0.0.1:18999"
        );
        await expect(page.locator("body")).not.toContainText(proxySecret);
        await expect(settingsDialog.getByTestId("cli-guided-section-agy")).toBeVisible();
        await expect(settingsDialog.getByTestId("cli-copy-cmd-btn-agy")).toBeVisible();
        await expect(settingsDialog.getByTestId("cli-install-btn-codex")).toBeEnabled();

        // 3. Click Install codex -> observe streaming logs (redacted!) -> succeeded -> version detected -> Enable CLI -> Sign in (Accounts)
        await settingsDialog.getByTestId("cli-install-btn-codex").click();
        await expect(settingsDialog.getByTestId("cli-install-log-panel-codex")).toBeVisible({
          timeout: 15_000,
        });
        await expect(settingsDialog.getByTestId("cli-install-status-codex")).toContainText(
          "Succeeded",
          { timeout: 30_000 }
        );
        const codexLogs = await settingsDialog
          .getByTestId("cli-install-log-output-codex")
          .textContent();
        expect(codexLogs ?? "").not.toContain(proxySecret);
        expect(await page.locator("body").textContent()).not.toContain(proxySecret);

        await expect(settingsDialog.getByTestId("cli-engine-version-codex")).toContainText(
          "v0.99.1",
          { timeout: 15_000 }
        );

        // One-click Enable CLI
        const enableBtn = settingsDialog.getByTestId("cli-post-install-enable-codex");
        await expect(enableBtn).toBeVisible();
        await enableBtn.click();
        await expect(settingsDialog.getByTestId("cli-engine-enable-codex")).toBeChecked({
          timeout: 15_000,
        });

        // 4. Jump to CLI Accounts from Sign in CTA on codex
        await settingsDialog.getByTestId("cli-post-install-signin-codex").click();
        await expect(
          settingsDialog.getByRole("button", { name: "Accounts" })
        ).toHaveAttribute("aria-current", "page");

        // 5. Return to Machine & Skills -> CLI Engines -> start slow omp install -> Cancel -> verify Cancelled state
        await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();
        await settingsDialog.getByTestId("machine-subtab-clis").click();
        await expect(settingsDialog.getByTestId("cli-install-btn-omp")).toBeEnabled({
          timeout: 15_000,
        });
        await settingsDialog.getByTestId("cli-install-btn-omp").click();
        await expect(settingsDialog.getByTestId("cli-install-cancel-btn-omp")).toBeVisible({
          timeout: 15_000,
        });
        await settingsDialog.getByTestId("cli-install-cancel-btn-omp").click();
        await expect(settingsDialog.getByTestId("cli-install-status-omp")).toContainText(
          "Cancelled",
          { timeout: 15_000 }
        );

        // 6. Verify zh-CN & 390x844 mobile viewport zero raw keys & zero horizontal overflow
        await page.evaluate(() => {
          window.localStorage.setItem("hydra.locale", "zh-CN");
        });
        await page.reload();
        await page.setViewportSize({ width: 390, height: 844 });

        await page.getByRole("button", { name: "设置" }).first().click();
        const zhSettings = page.getByRole("dialog", { name: "设置" });
        await expect(zhSettings).toBeVisible({ timeout: 15_000 });
        await zhSettings.getByRole("tab", { name: "主机与 Skills" }).click();
        await expect(zhSettings.getByTestId("restart-agent-btn")).toContainText("重启 Agent");
        await zhSettings.getByTestId("machine-subtab-clis").click();
        await expect(zhSettings.getByTestId("cli-env-summary-bar")).toBeVisible({
          timeout: 15_000,
        });
        await expect(page.locator("body")).not.toContainText("machineConfig.cliInstallBtn");

        const hasOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth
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

test.describe("Phase 2: Restart Agent Confirmation & Reconnect Flow (Protocol Intercepted)", () => {
  test("opens alertdialog with active session count, sends signed restart_machine_agent RPC, and displays scheduled status banner", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(90_000);
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    let restartRpcCaptured = false;
    await page.route("**/api/machines/*/rpc", async (route) => {
      const req = route.request();
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(req.postData() ?? "null") as Record<string, unknown> | null;
      } catch {
        body = null;
      }
      if (body?.action === "get_machine_config") {
        const resp = await route.fetch();
        const json = (await resp.json()) as { payload?: Record<string, unknown> };
        if (json.payload) {
          json.payload.restart_capability = {
            capable: true,
            strategy: "launchd",
            active_session_count: 2,
          };
        }
        await route.fulfill({ response: resp, json });
        return;
      }
      if (body?.action === "restart_machine_agent") {
        const envPayload = body.payload as Record<string, unknown> | undefined;
        expect(typeof envPayload?.owner_sig).toBe("string");
        expect(String(envPayload?.owner_sig ?? "").length).toBeGreaterThan(0);
        restartRpcCaptured = true;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "rpc_response",
            payload: { status: "restarting", strategy: "launchd", delay_sec: 3 },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();

    const restartBtn = settingsDialog.getByTestId("restart-agent-btn");
    await expect(restartBtn).toBeEnabled({ timeout: 15_000 });
    await restartBtn.click();

    const confirmDialog = page.getByTestId("restart-agent-confirm");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.getByTestId("restart-agent-active-sessions-note")).toContainText(
      "2"
    );

    await confirmDialog.getByTestId("restart-agent-confirm-btn").click();
    await expect(confirmDialog).toBeHidden();
    expect(restartRpcCaptured).toBe(true);

    const statusBanner = settingsDialog.getByTestId("restart-agent-status");
    await expect(statusBanner).toBeVisible();
    await expect(statusBanner).toHaveAttribute("data-phase", "scheduled");
  });
});
