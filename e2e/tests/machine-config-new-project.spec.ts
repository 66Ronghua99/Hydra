import fs from "node:fs";
import path from "node:path";
import { test as baseTest } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode } from "../src/fixtures.js";
import { startQAEnv, stopQAEnv, type QAEnvHandle } from "../src/qa-env.js";

baseTest.describe("Machine Hot Config & DirectoryPicker + New Project E2E", () => {
  baseTest(
    "hot-reloads machine name, allowed_roots, and CLI policies; creates new git project in DirectoryPicker; handles ERR_CONFLICT and zh-CN + 390x844 layout",
    async ({ page }) => {
      baseTest.setTimeout(150_000);
      let qaEnv: QAEnvHandle | undefined;
      try {
        qaEnv = await startQAEnv({
          mode: "fake",
          skipBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
        });

        // Prepare an extra real directory outside demo-repo to test adding a new allowed_root
        const extraRoot = path.join(qaEnv.qaDir, "extra-workspace");
        fs.mkdirSync(extraRoot, { recursive: true });
        fs.writeFileSync(path.join(extraRoot, "README.md"), "# Extra Workspace\n", "utf8");

        await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. Open Settings -> Machine & Skills -> verify default General & Paths keeps NetworkAccelCard & Machine Config visible
    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "Machine & Skills" }).click();

    await expect(settingsDialog.getByTestId("machine-config-general-card")).toBeVisible({
      timeout: 15_000,
    });
    await expect(settingsDialog.getByText("Network & Proxy Acceleration").first()).toBeVisible();

    const nameInput = settingsDialog.getByTestId("machine-config-name-input");
    await expect(nameInput).toBeVisible({ timeout: 15_000 });
    const renamedMachine = "QA Hot-Reload Mac";
    await nameInput.fill(renamedMachine);

    await settingsDialog.getByTestId("machine-config-add-root-input").fill(extraRoot);
    await settingsDialog.getByTestId("machine-config-add-root-btn").click();
    await expect(settingsDialog.getByTestId("machine-config-roots-list")).toContainText(
      extraRoot
    );

    // 2. Switch to CLI Engines sub-tab -> verify Binary Path is a pure <select> and test allow_full_access false->true alertdialog
    await settingsDialog.getByTestId("machine-subtab-clis").click();
    await expect(settingsDialog.getByTestId("machine-cli-engines-panel")).toBeVisible();
    const codexBinarySelect = settingsDialog.getByTestId("cli-engine-binary-codex");
    await expect(codexBinarySelect).toBeVisible();
    const tagName = await codexBinarySelect.evaluate((el) => el.tagName.toLowerCase());
    expect(tagName).toBe("select");

    const codexFullAccess = settingsDialog.getByTestId("cli-engine-full-access-codex");
    const wasFullAccess = await codexFullAccess.isChecked();
    if (wasFullAccess) {
      // true -> false must NOT show alertdialog
      await codexFullAccess.uncheck();
      await expect(page.getByTestId("cli-full-access-confirm-dialog")).toHaveCount(0);
    }
    // false -> true MUST show role="alertdialog" confirmation
    await codexFullAccess.click();
    const fullAccessDialog = page.getByTestId("cli-full-access-confirm-dialog");
    await expect(fullAccessDialog).toBeVisible();
    await fullAccessDialog.getByTestId("cli-full-access-confirm-btn").click();
    await expect(fullAccessDialog).toBeHidden();
    await expect(codexFullAccess).toBeChecked();

    // 3. Save Changes -> verify success notice, live machine name update, and persistence after reload
    await settingsDialog.getByTestId("machine-config-save-btn").click();
    await expect(settingsDialog.getByTestId("machine-config-saved-notice")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator("body")).toContainText(renamedMachine);

    await settingsDialog.getByRole("button", { name: "Close settings" }).click();
    await expect(settingsDialog).toBeHidden();

    await page.reload();
    await expect(page.locator("body")).toContainText(renamedMachine, { timeout: 15_000 });

    // 4. Open New Session -> DirectoryPicker -> verify extraRoot quick jump + "+ New Project" with git init + ERR_CONFLICT
    await page.getByRole("button", { name: /New Session/i }).first().click();
    const newSessionDialog = page.getByRole("dialog", { name: /New Session/i });
    await expect(newSessionDialog).toBeVisible();
    const browseBtn = newSessionDialog.getByRole("button", { name: /^Browse\.\.\.$/i }).first();
    if (await browseBtn.isVisible().catch(() => false)) {
      await browseBtn.click();
    }

    const extraJump = newSessionDialog
      .getByRole("button", { name: path.basename(extraRoot) })
      .first();
    await expect(extraJump).toBeVisible({ timeout: 15_000 });
    await extraJump.click();
    await expect(
      newSessionDialog.locator(`p[title$="${path.basename(extraRoot)}"]`).first()
    ).toBeVisible({ timeout: 15_000 });

    const newProjBtn = newSessionDialog.getByTestId("dir-picker-new-project-btn");
    await expect(newProjBtn).toBeEnabled();
    await newProjBtn.click();

    const newProjForm = newSessionDialog.getByTestId("dir-picker-new-project-form");
    await expect(newProjForm).toBeVisible();
    await newProjForm.getByTestId("dir-picker-new-project-name").fill("e2e-fresh-proj");
    await newProjForm.getByTestId("dir-picker-new-project-git").check();
    await newProjForm.getByTestId("dir-picker-new-project-submit").click();

    const expectedCreatedPath = path.join(extraRoot, "e2e-fresh-proj");
    await expect(newSessionDialog.locator("#hydra-project-path-input")).toHaveValue(
      expectedCreatedPath,
      { timeout: 15_000 }
    );
    expect(fs.existsSync(path.join(expectedCreatedPath, ".git"))).toBe(true);

    // Reopen DirectoryPicker inside extraRoot and test duplicate name ERR_CONFLICT
    await newSessionDialog.getByRole("button", { name: /^Browse\.\.\.$/i }).first().click();
    const extraJump2 = newSessionDialog
      .getByRole("button", { name: path.basename(extraRoot) })
      .first();
    await expect(extraJump2).toBeVisible({ timeout: 15_000 });
    await extraJump2.click();
    await expect(
      newSessionDialog.locator(`p[title$="${path.basename(extraRoot)}"]`).first()
    ).toBeVisible({ timeout: 15_000 });

    await newSessionDialog.getByTestId("dir-picker-new-project-btn").click();
    await newSessionDialog.getByTestId("dir-picker-new-project-name").fill("e2e-fresh-proj");
    await newSessionDialog.getByTestId("dir-picker-new-project-submit").click();
    await expect(newSessionDialog.getByTestId("dir-picker-new-project-error")).toBeVisible({
      timeout: 15_000,
    });
    await newSessionDialog.getByRole("button", { name: "Cancel" }).last().click();

    // 5. Switch to zh-CN & 390x844 mobile viewport -> verify zero raw keys & zero horizontal overflow
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });

    await page.getByRole("button", { name: "设置" }).first().click();
    const zhSettings = page.getByRole("dialog", { name: "设置" });
    await expect(zhSettings).toBeVisible({ timeout: 15_000 });
    await zhSettings.getByRole("tab", { name: "主机与 Skills" }).click();

    await expect(zhSettings.getByTestId("machine-subtab-general")).toContainText("基础与目录");
    await expect(zhSettings.getByTestId("machine-subtab-clis")).toContainText("CLI 引擎");
    await expect(zhSettings.getByTestId("machine-subtab-skills")).toContainText("平台技能");
    await expect(page.locator("body")).not.toContainText("machineConfig.tabGeneral");

    const hasOverflowGeneral = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflowGeneral).toBe(false);

    await zhSettings.getByTestId("machine-subtab-clis").click();
    await expect(zhSettings.getByTestId("machine-cli-engines-panel")).toBeVisible();
    const hasOverflowCLIs = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflowCLIs).toBe(false);
      } finally {
        if (qaEnv) {
          await stopQAEnv(qaEnv);
        }
      }
    }
  );
});
