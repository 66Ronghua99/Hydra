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

test.describe("Workroom Scheduled Triggers Visual Picker E2E", () => {
  test("creates via zero-Cron visual scroll-wheel picker, triggers Run Now, pauses, echoes visual time on edit, validates <5m in collapsed Advanced Cron, switches to zh-CN & 390x844 mobile with zero overflow, and deletes with confirmation", async ({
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

    // 2. Pure visual mode (zero Cron input visible!): pick Daily 03:45 via scroll-wheel time picker.
    await expect(modal.getByTestId("schedule-mode-daily")).toBeVisible();
    await expect(modal.getByTestId("schedule-mode-weekly")).toBeVisible();
    await expect(modal.getByTestId("schedule-mode-monthly")).toBeVisible();
    await expect(modal.getByTestId("schedule-mode-interval")).toBeVisible();
    await expect(modal.getByTestId("schedule-cron-input")).toBeHidden();

    await modal.getByTestId("schedule-name-input").fill("Nightly Build Watch");
    await modal.getByTestId("wheel-hour-03").click();
    await modal.getByTestId("wheel-minute-45").click();
    await expect(modal.getByTestId("schedule-time-readout")).toHaveText("03:45");
    await expect(modal.getByTestId("schedule-cron-description")).toContainText(
      "Every day at 03:45"
    );
    await expect(modal.getByTestId("schedule-next-runs").locator("li")).toHaveCount(3);

    await modal.getByTestId("schedule-recipient-all").click();
    await modal
      .getByTestId("schedule-prompt-input")
      .fill("Run nightly release health check and summarize blockers.");
    await expect(modal.getByTestId("schedule-submit-btn")).toBeEnabled();
    await modal.getByTestId("schedule-submit-btn").click();
    await expect(modal).toBeHidden();

    // 3. Verify schedule item appears in card with human-first summary + header badge shows "1".
    await expect(page.getByTestId("workroom-schedules-header-badge")).toHaveText("1");
    await expect(schedulesCard.getByTestId("schedules-active-pill")).toContainText("1 active");
    const firstItem = schedulesCard.locator('[data-testid^="schedule-item-"]').first();
    await expect(firstItem).toBeVisible();
    await expect(firstItem).toContainText("Nightly Build Watch");
    await expect(firstItem).toContainText("Every day at 03:45");

    // 4. Click Run Now and verify feed (under All) renders Scheduled · Nightly Build Watch + Run Now badge.
    await page.getByTestId("room-feed-filter-all").click();
    await firstItem.locator('[data-testid^="schedule-run-now-"]').click();
    const scheduledFeedBadge = page.locator('[data-testid^="schedule-msg-badge-"]').first();
    await expect(scheduledFeedBadge).toBeVisible({ timeout: 20_000 });
    await expect(scheduledFeedBadge).toContainText("Scheduled · Nightly Build Watch");
    const manualSubBadge = page.locator('[data-testid^="schedule-msg-manual-badge-"]').first();
    await expect(manualSubBadge).toBeVisible();
    await expect(manualSubBadge).toContainText("Run Now");

    // 5. Pause schedule via toggle switch -> verify Paused label & header badge hides.
    const toggleBtn = firstItem.locator('[data-testid^="schedule-toggle-"]');
    await toggleBtn.click();
    await expect(firstItem).toContainText("Paused");
    await expect(page.getByTestId("workroom-schedules-header-badge")).toBeHidden();

    // 6. Edit schedule -> verify 03:45 echoes automatically in visual mode (Advanced still collapsed!),
    //    AND assert physical wheel scrollTop alignment on initial open AND across Weekly/Monthly switches,
    //    then test Advanced Custom Cron <5m block, switch to Weekly Weekdays 09:00, re-enable & save.
    await firstItem.locator('[data-testid^="schedule-edit-"]').click();
    const editModal = page.getByTestId("workroom-schedule-modal");
    await expect(editModal).toBeVisible();
    await expect(editModal.getByTestId("schedule-time-readout")).toHaveText("03:45");
    await expect(editModal.getByTestId("schedule-cron-input")).toBeHidden();

    const assertWheelAligned = async (expectedHour: number, expectedMinute: number) => {
      const hh = expectedHour < 10 ? `0${expectedHour}` : String(expectedHour);
      const mm = expectedMinute < 10 ? `0${expectedMinute}` : String(expectedMinute);
      await expect(editModal.getByTestId(`wheel-hour-${hh}`)).toHaveAttribute(
        "aria-selected",
        "true"
      );
      await expect(editModal.getByTestId(`wheel-minute-${mm}`)).toHaveAttribute(
        "aria-selected",
        "true"
      );
      const hourScrollTop = await editModal
        .getByTestId("wheel-hour-list")
        .evaluate((el) => el.scrollTop);
      const minuteScrollTop = await editModal
        .getByTestId("wheel-minute-list")
        .evaluate((el) => el.scrollTop);
      expect(Math.abs(hourScrollTop - expectedHour * 32)).toBeLessThanOrEqual(2);
      expect(Math.abs(minuteScrollTop - expectedMinute * 32)).toBeLessThanOrEqual(2);
    };

    // Initial mount on edit (03:45) must align immediately without smooth-scroll drift
    await assertWheelAligned(3, 45);
    // Switching Daily -> Weekly -> Monthly -> Daily must preserve exact 03:45 wheel scroll alignment
    await editModal.getByTestId("schedule-mode-weekly").click();
    await assertWheelAligned(3, 45);
    await editModal.getByTestId("schedule-mode-monthly").click();
    await assertWheelAligned(3, 45);
    await editModal.getByTestId("schedule-mode-daily").click();
    await assertWheelAligned(3, 45);

    // Expand Advanced Custom Cron and verify <5m guard blocks submission
    await editModal.getByTestId("schedule-advanced-cron-toggle").click();
    const cronInput = editModal.getByTestId("schedule-cron-input");
    await expect(cronInput).toBeVisible();
    await expect(cronInput).toHaveValue("45 3 * * *");
    await cronInput.fill("*/2 * * * *");
    await expect(editModal.getByTestId("schedule-cron-error")).toBeVisible();
    await expect(editModal.getByTestId("schedule-submit-btn")).toBeDisabled();

    // Switch back to visual Weekly mode (Weekdays at 09:00)
    await editModal.getByTestId("schedule-mode-weekly").click();
    await editModal.getByTestId("schedule-weekly-quick-weekdays").click();
    await editModal.getByTestId("wheel-hour-09").click();
    await editModal.getByTestId("wheel-minute-00").click();
    await expect(editModal.getByTestId("schedule-cron-description")).toContainText(
      "Weekdays at 09:00"
    );

    await editModal.getByTestId("schedule-name-input").fill("Standup Check v2");
    await editModal.getByTestId("schedule-enabled-checkbox").check();
    await editModal.getByTestId("schedule-submit-btn").click();
    await expect(editModal).toBeHidden();

    await expect(firstItem).toContainText("Standup Check v2");
    await expect(firstItem).toContainText("Weekdays at 09:00");
    await expect(page.getByTestId("workroom-schedules-header-badge")).toHaveText("1");

    // 7. Switch to zh-CN & 390x844 mobile viewport -> verify localized visual picker, single-row 4-mode bar, zero overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-workrooms").click();

    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText("Schedules E2E Room").first().click();

    const headerClockBtn = page.getByTestId("workroom-schedules-header-btn");
    await expect(headerClockBtn).toBeVisible({ timeout: 15_000 });
    await headerClockBtn.click();

    const mobileCard = page.locator('[data-testid="workroom-schedules-card"]:visible');
    await expect(mobileCard).toBeVisible();
    await expect(mobileCard).toContainText("定时任务");
    await expect(mobileCard).toContainText("Standup Check v2");
    await expect(mobileCard).toContainText("每周一至周五 09:00");
    await expect(page.locator("body")).not.toContainText("schedules.");

    await mobileCard.getByTestId("schedules-new-btn").click();
    const mobileModal = page.getByTestId("workroom-schedule-modal");
    await expect(mobileModal).toBeVisible();
    await expect(mobileModal.getByTestId("schedule-mode-daily")).toContainText("每天");
    await expect(mobileModal.getByTestId("schedule-mode-weekly")).toContainText("每周");
    await expect(mobileModal.getByTestId("schedule-mode-monthly")).toContainText("每月");
    await expect(mobileModal.getByTestId("schedule-mode-interval")).toContainText("每隔");

    // 4-mode segmented bar stays crisp single-row on 390px mobile
    const modeBarBox = await mobileModal
      .getByRole("tablist", { name: "定时触发频率" })
      .boundingBox();
    expect(modeBarBox).not.toBeNull();
    expect(modeBarBox!.height).toBeLessThanOrEqual(52);

    // Test Weekly circular weekday row fits cleanly with zero horizontal overflow on 390px mobile
    await mobileModal.getByTestId("schedule-mode-weekly").click();
    await expect(mobileModal.getByTestId("schedule-weekday-1")).toBeVisible();
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasOverflow).toBe(false);

    await mobileModal.getByRole("button", { name: /关闭|Close/i }).click();
    await expect(mobileModal).toBeHidden();

    // 8. Delete schedule via two-step confirmation modal.
    await mobileCard.locator('[data-testid^="schedule-delete-"]').first().click();
    const confirmDialog = page.getByTestId("confirm-action-dialog");
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByTestId("confirm-action-confirm-btn").click();
    await expect(confirmDialog).toBeHidden();
    await expect(mobileCard.getByTestId("schedules-empty-state")).toBeVisible();
  });
});
