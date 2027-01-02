import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /^Coworkers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitQuickCoworker(page: Page, id: string, name: string): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(id);
  await dialog.getByLabel("Title", { exact: true }).fill("Engineer");
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("workspace-write");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill("# Engineer\nShip clean code.");
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
}

test.describe("Workroom configurable silent stall warning & hard reset limit", () => {
  test("creates workroom with custom stall minutes, echoes and persists updates in Settings, validates boundaries, and renders cleanly in en & zh-CN", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(90_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);
    await recruitQuickCoworker(page, "builder", "Builder");

    // 1. Open New Workroom modal and verify defaults 10 / 60 + validation errors.
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const modal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(modal).toBeVisible();

    const warnInput = modal.getByTestId("new-workroom-stall-warn-min");
    const hardInput = modal.getByTestId("new-workroom-stall-hard-min");
    await expect(warnInput).toHaveValue("10");
    await expect(hardInput).toHaveValue("60");

    // Verify no raw i18n keys in EN modal.
    await expect(modal).not.toContainText("workroom.settings.");

    await modal.getByPlaceholder(/Q2 Release Readiness/i).fill("Stall Config E2E Room");
    await modal.getByText("Builder", { exact: true }).click();

    // Invalid hard > 60 blocks submission with inline error.
    await hardInput.fill("61");
    await modal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(modal.getByRole("alert")).toContainText("1 and 60 minutes");

    // Invalid warn >= hard blocks submission.
    await hardInput.fill("30");
    await warnInput.fill("30");
    await modal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(modal.getByRole("alert")).toContainText("Silent warning");

    // Valid custom config: warn = 5 min, hard = 30 min.
    await warnInput.fill("5");
    await hardInput.fill("30");
    await modal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(modal).toBeHidden();

    // 2. Open Workroom Settings -> verify 5 / 30 echoed from backend SQLite.
    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    const settingsWarn = page.getByTestId("workroom-settings-stall-warn-min");
    const settingsHard = page.getByTestId("workroom-settings-stall-hard-min");
    await expect(settingsWarn).toHaveValue("5");
    await expect(settingsHard).toHaveValue("30");

    // Invalid edit (hard = 61) shows error without closing settings.
    await settingsHard.fill("61");
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(page.getByTestId("workroom-settings-error")).toContainText("1 and 60 minutes");
    await expect(settingsHard).toBeVisible();

    // Valid edit: warn = 0 (off), hard = 45 min -> Save -> reload -> verify persisted!
    await settingsWarn.fill("0");
    await settingsHard.fill("45");
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(settingsHard).toBeHidden();

    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Stall Config E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(page.getByTestId("workroom-settings-stall-warn-min")).toHaveValue("0");
    await expect(page.getByTestId("workroom-settings-stall-hard-min")).toHaveValue("45");

    // 3. Switch to zh-CN and verify localized labels with zero raw keys.
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Stall Config E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(page.getByText("静默软告警（分钟，0 为关闭）")).toBeVisible();
    await expect(page.getByText("静默硬重置上限（分钟，最高 60）")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("workroom.settings.");
  });
});
