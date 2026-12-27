import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

test.describe("Stage 0: Write-Only Official API Keys & CLI Engines Auth Jump E2E", () => {
  test("manages OPENAI_API_KEY write-only with 0600 local secrets file, zero plaintext leakage in DOM/config/logs, reload persistence, Clear fallback, CLI Engines direct jump, and zh-CN + 390x844 mobile layout", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    const secretKey = "sk-proj-hydra-stage0-e2e-test-9f2a";
    const expectedMask = "••••9f2a";
    const secretsFilePath = path.join(qaEnv.agentConfigDir, "secrets", "cli_env.json");
    const configYamlPath = path.join(qaEnv.agentConfigDir, "config.yaml");

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. Open Settings -> CLI Accounts -> verify default tab is OAuth Accounts, then switch to Official API Keys
    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "CLI Accounts" }).click();

    await expect(settingsDialog.getByTestId("accounts-tab-oauth")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await settingsDialog.getByTestId("accounts-tab-api-keys").click();
    await expect(settingsDialog.getByTestId("official-api-keys-panel")).toBeVisible({
      timeout: 15_000,
    });
    await expect(settingsDialog.getByTestId("api-keys-security-banner")).toBeVisible();

    const openaiRow = settingsDialog.getByTestId("api-key-row-OPENAI_API_KEY");
    await expect(openaiRow).toBeVisible({ timeout: 15_000 });

    // 2. Set OPENAI_API_KEY -> verify masked hint only & zero plaintext anywhere in DOM
    await openaiRow.getByTestId("api-key-edit-btn-OPENAI_API_KEY").click();
    const keyInput = openaiRow.getByTestId("api-key-input-OPENAI_API_KEY");
    await expect(keyInput).toHaveAttribute("type", "password");
    await keyInput.fill(secretKey);
    await openaiRow.getByTestId("api-key-save-btn-OPENAI_API_KEY").click();

    await expect(openaiRow.getByTestId("api-key-status-OPENAI_API_KEY")).toHaveText(
      "Configured (Hydra)",
      { timeout: 15_000 }
    );
    await expect(openaiRow.getByTestId("api-key-mask-OPENAI_API_KEY")).toHaveText(expectedMask);
    await expect(openaiRow.getByTestId("api-key-input-OPENAI_API_KEY")).toHaveCount(0);

    // Zero plaintext in DOM
    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain(secretKey);

    // Verify local secrets file exists with 0600 permissions (Unix) and config.yaml + logs have ZERO plaintext
    expect(fs.existsSync(secretsFilePath)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(secretsFilePath).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    if (fs.existsSync(configYamlPath)) {
      expect(fs.readFileSync(configYamlPath, "utf8")).not.toContain(secretKey);
    }
    if (fs.existsSync(qaEnv.hubLogPath)) {
      expect(fs.readFileSync(qaEnv.hubLogPath, "utf8")).not.toContain(secretKey);
    }
    if (fs.existsSync(qaEnv.agentLogPath)) {
      expect(fs.readFileSync(qaEnv.agentLogPath, "utf8")).not.toContain(secretKey);
    }

    // 3. Reload page -> verify persistence & CLI Engines direct jump to Official API Keys subtab
    await page.reload();
    await page.getByRole("button", { name: "Settings" }).first().click();
    const reloadedSettings = page.getByRole("dialog", { name: "Settings" });
    await expect(reloadedSettings).toBeVisible();
    await reloadedSettings.getByRole("button", { name: "Machine & Skills" }).click();
    await reloadedSettings.getByTestId("machine-subtab-clis").click();
    await expect(reloadedSettings.getByTestId("cli-auth-api-key-ready-codex")).toBeVisible({
      timeout: 15_000,
    });

    // Click API Keys quick jump button on Codex card -> lands directly on Official API Keys subtab
    await reloadedSettings.getByTestId("cli-auth-open-api-keys-codex").click();
    await expect(reloadedSettings.getByTestId("official-api-keys-panel")).toBeVisible({
      timeout: 15_000,
    });
    const persistedRow = reloadedSettings.getByTestId("api-key-row-OPENAI_API_KEY");
    await expect(persistedRow.getByTestId("api-key-status-OPENAI_API_KEY")).toHaveText(
      "Configured (Hydra)"
    );
    await expect(persistedRow.getByTestId("api-key-mask-OPENAI_API_KEY")).toHaveText(expectedMask);

    // 4. Click Clear -> confirm -> falls back to Host Env or Not Set
    await persistedRow.getByTestId("api-key-clear-btn-OPENAI_API_KEY").click();
    await persistedRow.getByTestId("api-key-clear-confirm-OPENAI_API_KEY").click();
    await expect(persistedRow.getByTestId("api-key-status-OPENAI_API_KEY")).toHaveText(
      /Not Set|Host Env/,
      { timeout: 15_000 }
    );
    await expect(persistedRow.getByTestId("api-key-clear-btn-OPENAI_API_KEY")).toHaveCount(0);

    // 5. Switch to zh-CN & 390x844 mobile viewport -> verify localized UI, zero raw keys, zero horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.getByRole("button", { name: /设置|Settings/i }).first().click();
    const zhSettings = page.getByRole("dialog", { name: /设置|Settings/i });
    await expect(zhSettings).toBeVisible();
    await zhSettings.getByRole("tab", { name: "CLI 账号" }).click();
    await zhSettings.getByTestId("accounts-tab-api-keys").click();
    await expect(zhSettings.getByTestId("official-api-keys-panel")).toBeVisible({
      timeout: 15_000,
    });
    await expect(zhSettings).toContainText("官方 API Key");
    await expect(zhSettings).not.toContainText("accounts.apiKeys.");

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasOverflow).toBe(false);
  });
});
