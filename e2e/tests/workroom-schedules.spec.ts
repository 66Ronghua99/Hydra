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

async function createQuickWorkroom(page: Page, title: string, memberName: string): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const modal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(modal).toBeVisible();
  await modal.getByPlaceholder(/Q2 Release Readiness/i).fill(title);
  await modal.getByText(memberName, { exact: true }).click();
  await modal.getByRole("button", { name: "Create Workroom" }).click();
  await expect(modal).toBeHidden();
}

test.describe("Workroom Scheduled Triggers E2E", () => {
  test("creates, previews, triggers Run Now (verifying feed badge), pauses, edits, deletes with confirmation, switches to zh-CN, and adapts cleanly to 390x844 mobile", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitQuickCoworker(page, "sched-dev", "SchedDev");
    await createQuickWorkroom(page, "Schedules E2E Room", "SchedDev");

    // 1. Open Schedules via header clock button and launch New Schedule modal.
    const headerBtn = page.getByTestId("workroom-schedules-header-btn");
    await expect(headerBtn).toBeVisible();
    await headerBtn.click();

    const schedulesCard = page.getByTestId("workroom-schedules-card");
    await expect(schedulesCard).toBeVisible();
    await expect(schedulesCard.getByTestId("schedules-empty-state")).toBeVisible();

    await schedulesCard.getByTestId("schedules-new-btn").click();
    const modal = page.getByTestId("workroom-schedule-modal");
    await expect(modal).toBeVisible();

    // 2. Verify <5m cron validation blocks submit, then select preset & verify next 3 runs.
    await modal.getByTestId("schedule-name-input").fill("Daily Standup Check");
    await modal.getByTestId("schedule-cron-input").fill("*/2 * * * *");
    await expect(modal.getByTestId("schedule-cron-error")).toBeVisible();
    await expect(modal.getByTestId("schedule-submit-btn")).toBeDisabled();

    await modal.getByTestId("schedule-preset-every15m").click();
    await expect(modal.getByTestId("schedule-cron-input")).toHaveValue("*/15 * * * *");
    await expect(modal.getByTestId("schedule-next-runs").locator("li")).toHaveCount(3);

    await modal.getByTestId("schedule-recipient-all").click();
    await modal
      .getByTestId("schedule-prompt-input")
      .fill("Post a brief standup check and list any open blockers.");
    await expect(modal.getByTestId("schedule-submit-btn")).toBeEnabled();
    await modal.getByTestId("schedule-submit-btn").click();
    await expect(modal).toBeHidden();

    // 3. Verify schedule item appears in card + header badge shows "1".
    await expect(page.getByTestId("workroom-schedules-header-badge")).toHaveText("1");
    await expect(schedulesCard.getByTestId("schedules-active-pill")).toContainText("1 active");
    const firstItem = schedulesCard.locator('[data-testid^="schedule-item-"]').first();
    await expect(firstItem).toBeVisible();
    await expect(firstItem).toContainText("Daily Standup Check");
    await expect(firstItem).toContainText("*/15 * * * *");

    // 4. Click Run Now and verify feed renders Scheduled · Daily Standup Check + Run Now badge.
    await firstItem.locator('[data-testid^="schedule-run-now-"]').click();
    const scheduledFeedBadge = page.locator('[data-testid^="schedule-msg-badge-"]').first();
    await expect(scheduledFeedBadge).toBeVisible({ timeout: 20_000 });
    await expect(scheduledFeedBadge).toContainText("Scheduled · Daily Standup Check");
    const manualSubBadge = page.locator('[data-testid^="schedule-msg-manual-badge-"]').first();
    await expect(manualSubBadge).toBeVisible();
    await expect(manualSubBadge).toContainText("Run Now");

    // 5. Pause schedule via toggle switch -> verify Paused label & header badge hides.
    const toggleBtn = firstItem.locator('[data-testid^="schedule-toggle-"]');
    await toggleBtn.click();
    await expect(firstItem).toContainText("Paused");
    await expect(page.getByTestId("workroom-schedules-header-badge")).toBeHidden();

    // 6. Edit schedule -> re-enable & rename -> verify updated name persists after reload.
    await firstItem.locator('[data-testid^="schedule-edit-"]').click();
    const editModal = page.getByTestId("workroom-schedule-modal");
    await expect(editModal).toBeVisible();
    await editModal.getByTestId("schedule-name-input").fill("Standup Check v2");
    await editModal.getByTestId("schedule-enabled-checkbox").check();
    await editModal.getByTestId("schedule-submit-btn").click();
    await expect(editModal).toBeHidden();

    await expect(firstItem).toContainText("Standup Check v2");
    await expect(page.getByTestId("workroom-schedules-header-badge")).toHaveText("1");

    // 7. Switch to zh-CN and verify localized UI with zero raw i18n keys.
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Schedules E2E Room").first().click();
    await page.getByTestId("workroom-schedules-header-btn").click();
    await expect(page.getByTestId("workroom-schedules-card")).toContainText("定时任务");
    await expect(page.getByTestId("workroom-schedules-card")).toContainText("Standup Check v2");
    await expect(page.locator("body")).not.toContainText("schedules.");

    // 8. Verify 390x844 mobile viewport: header clock opens right drawer + modal has zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileCoworkersTab = page.getByRole("button", { name: /AI 同事|Co-Workers|Coworkers/i }).first();
    await expect(mobileCoworkersTab).toBeVisible({ timeout: 10_000 });
    await mobileCoworkersTab.click();
    const headerClockBtn = page.getByTestId("workroom-schedules-header-btn");
    if (!(await headerClockBtn.isVisible().catch(() => false))) {
      const mobileRoomEntry = page.getByText("Schedules E2E Room").first();
      if (await mobileRoomEntry.isVisible().catch(() => false)) {
        await mobileRoomEntry.click();
      }
    }
    await expect(headerClockBtn).toBeVisible({ timeout: 10_000 });
    await headerClockBtn.click();
    const mobileCard = page.getByTestId("workroom-schedules-card");
    await expect(mobileCard).toBeVisible();
    await mobileCard.getByTestId("schedules-new-btn").click();
    const mobileModal = page.getByTestId("workroom-schedule-modal");
    await expect(mobileModal).toBeVisible();
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await mobileModal.getByRole("button", { name: /关闭|Close/i }).click();
    await expect(mobileModal).toBeHidden();

    // 9. Delete schedule via two-step confirmation modal.
    await mobileCard.locator('[data-testid^="schedule-delete-"]').first().click();
    const confirmDialog = page.getByTestId("confirm-action-dialog");
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByTestId("confirm-action-confirm-btn").click();
    await expect(confirmDialog).toBeHidden();
    await expect(mobileCard.getByTestId("schedules-empty-state")).toBeVisible();
  });
});
