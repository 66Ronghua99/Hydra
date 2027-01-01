import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

function querySQLite(dbPath: string, sql: string): string {
  if (!fs.existsSync(dbPath)) return "";
  return execFileSync("sqlite3", [dbPath, sql], { encoding: "utf8" }).trim();
}

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitCoworker(
  page: Page,
  opts: { id: string; name: string; title: string; soul: string },
): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  if (await page.getByTestId(`coworker-card-${opts.id}`).isVisible().catch(() => false)) {
    return;
  }
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(opts.name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(opts.id);
  await dialog.getByLabel("Title", { exact: true }).fill(opts.title);
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill(opts.soul);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

async function sendFeedMessage(page: Page, text: string): Promise<void> {
  const input = page.getByLabel("Workroom message input");
  await expect(input).toBeVisible();
  await input.fill(text);
  const sendBtn = page.getByRole("button", { name: "Send", exact: true });
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect(input).toHaveValue("");
}

test.describe("Workroom Context Telemetry & Auto-Rotate Setting", () => {
  test("tracks Layer 1 context health across turns, persists auto_rotate_on_idle in settings, and resets health after graceful rotation", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // 1. Recruit coworker and open New Workroom modal.
    await recruitCoworker(page, {
      id: "tel-dev",
      name: "Telemetry Dev",
      title: "Context Telemetry Engineer",
      soul: "# Telemetry Dev\nReport cleanly and support graceful context rotations.",
    });

    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();

    // Auto-rotate on idle must be opt-in (unchecked by default).
    const newRoomAutoRotate = roomModal.getByTestId("new-workroom-auto-rotate");
    await expect(newRoomAutoRotate).toBeVisible();
    await expect(newRoomAutoRotate).not.toBeChecked();

    await roomModal.getByLabel("Workroom Title").fill("Context Telemetry E2E");
    await roomModal.getByLabel(/Goal/i).fill("Verify context health telemetry and auto-rotate settings.");
    await roomModal.getByTestId("workroom-member-option-tel-dev").getByRole("button").first().click();
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden();

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toBeVisible();

    // 2. Unstarted member must NOT display a context health badge.
    const railHealthBadge = rightRail.getByTestId("member-context-health-tel-dev");
    await expect(railHealthBadge).toHaveCount(0);

    // 3. Wake @tel-dev for Turn 1 -> Fresh badge appears with 1 turn in tooltip.
    await sendFeedMessage(page, "@tel-dev Turn 1 check [cw-send:@owner:TEL_TURN_1_OK] [cw-idle]");
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "Telemetry Dev" })
        .filter({ hasText: "TEL_TURN_1_OK" })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toContainText("idle", {
      timeout: 20_000,
    });

    await expect(railHealthBadge).toBeVisible({ timeout: 10_000 });
    await expect(railHealthBadge).toHaveText("Fresh");
    await expect(railHealthBadge).not.toHaveAttribute("title");
    await railHealthBadge.hover();
    const activeTooltip = page.locator('[role="tooltip"]');
    await expect(activeTooltip).toBeVisible({ timeout: 5_000 });
    await expect(activeTooltip).toContainText(/1 turns/);
    await page.mouse.move(0, 0);
    await expect(activeTooltip).toHaveCount(0);

    // Verify Member Live View desktop control bar also shows the badge cleanly with instant <Tooltip>.
    await rightRail.getByTestId("rail-member-tel-dev").locator("button").first().click();
    await expect(page.getByTestId("coworkers-member-view")).toBeVisible();
    const memberViewBadge = page.getByTestId("member-view-context-health-tel-dev");
    await expect(memberViewBadge).toBeVisible();
    await expect(memberViewBadge).toHaveText("Fresh");
    await expect(memberViewBadge).not.toHaveAttribute("title");
    await memberViewBadge.hover();
    await expect(activeTooltip).toBeVisible({ timeout: 5_000 });
    await expect(activeTooltip).toContainText(/1 turns/);
    await page.mouse.move(0, 0);
    await expect(activeTooltip).toHaveCount(0);

    await page.getByTestId("member-view-back-btn").click();
    await expect(page.getByLabel("Workroom message input")).toBeVisible();

    // 4. Send Turn 2 -> turn counter increments to 2 turns without horizontal overflow.
    await sendFeedMessage(page, "@tel-dev Turn 2 check [cw-send:@owner:TEL_TURN_2_OK] [cw-idle]");
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "Telemetry Dev" })
        .filter({ hasText: "TEL_TURN_2_OK" })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toContainText("idle", {
      timeout: 20_000,
    });
    await expect(railHealthBadge).toHaveAttribute("aria-label", /2 turns/, { timeout: 10_000 });
    await railHealthBadge.hover();
    await expect(activeTooltip).toBeVisible({ timeout: 5_000 });
    await expect(activeTooltip).toContainText(/2 turns/);
    await page.mouse.move(0, 0);
    await expect(activeTooltip).toHaveCount(0);

    const memberCardOverflow = await rightRail
      .getByTestId("rail-member-tel-dev")
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(memberCardOverflow).toBe(false);

    // Verify SQLite persisted Layer 1 telemetry accurately.
    const coworkersDB = path.join(qaEnv.agentConfigDir, "coworkers.db");
    await expect
      .poll(
        () =>
          querySQLite(
            coworkersDB,
            "SELECT turn_count, prompt_bytes FROM workroom_member_sessions WHERE coworker_id='tel-dev' AND ended_at=0 ORDER BY started_at DESC LIMIT 1;",
          ),
        { timeout: 10_000 },
      )
      .toMatch(/^2\|[1-9]\d*$/);

    // 5. Toggle auto_rotate_on_idle in Workroom Settings and verify persistence across reload.
    await page.getByTestId("workroom-settings-btn").click();
    const settingsAutoRotate = page.getByTestId("workroom-settings-auto-rotate");
    await expect(settingsAutoRotate).toBeVisible();
    await expect(settingsAutoRotate).not.toBeChecked();
    await settingsAutoRotate.check();
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(settingsAutoRotate).toBeHidden({ timeout: 10_000 });

    await expect
      .poll(
        () =>
          querySQLite(
            coworkersDB,
            "SELECT auto_rotate_on_idle FROM workrooms WHERE title='Context Telemetry E2E' LIMIT 1;",
          ),
        { timeout: 10_000 },
      )
      .toBe("1");

    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Context Telemetry E2E").first().click();
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toBeVisible();
    await page.getByTestId("workroom-settings-btn").click();
    await expect(page.getByTestId("workroom-settings-auto-rotate")).toBeChecked();
    await page.getByRole("button", { name: "Close settings" }).click();

    // 6. Trigger Graceful Refresh All -> session rotates, badge clears while unstarted,
    //    and resets cleanly to 1 turn when re-woken in the fresh session.
    await page.getByTestId("room-feed-filter-all").click();
    await page.getByTestId("workroom-refresh-all-btn").click();
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(page.locator('[data-testid^="context-refresh-marker-"]').first()).toBeVisible({
      timeout: 25_000,
    });
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toContainText("idle", {
      timeout: 20_000,
    });
    await expect(railHealthBadge).toHaveCount(0);

    await sendFeedMessage(
      page,
      "@tel-dev Fresh session check [cw-send:@owner:TEL_POST_ROTATE_OK] [cw-idle]",
    );
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "Telemetry Dev" })
        .filter({ hasText: "TEL_POST_ROTATE_OK" })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    await expect(rightRail.getByTestId("rail-member-tel-dev")).toContainText("idle", {
      timeout: 20_000,
    });
    await expect(railHealthBadge).toBeVisible({ timeout: 10_000 });
    await expect(railHealthBadge).toHaveText("Fresh");
    await expect(railHealthBadge).not.toHaveAttribute("title");
    await railHealthBadge.hover();
    await expect(activeTooltip).toBeVisible({ timeout: 5_000 });
    await expect(activeTooltip).toContainText(/1 turns/);
    await page.mouse.move(0, 0);

    // 7. Mobile viewport (390x844) smoke check: switching to <lg renders mobile shell
    //    defaulting to Inbox, so navigate via mobile Coworkers tab and inspect right drawer.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileCoworkersTab = page.getByTestId("mobile-nav-coworkers");
    await expect(mobileCoworkersTab).toBeVisible({ timeout: 5_000 });
    await mobileCoworkersTab.click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 5_000 });
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 10_000 });
    await mobileList.getByText("Context Telemetry E2E").first().click();
    const mobileRightRailBtn = page.getByTestId("toggle-right-rail-btn");
    await expect(mobileRightRailBtn).toBeVisible({ timeout: 10_000 });
    await mobileRightRailBtn.click();
    const mobileDrawer = page.getByRole("complementary", { name: "Workroom info drawer" });
    await expect(mobileDrawer).toBeVisible({ timeout: 5_000 });
    const mobileHealthBadge = mobileDrawer.getByTestId("member-context-health-tel-dev");
    await expect(mobileHealthBadge).toBeVisible();
    await expect(mobileHealthBadge).toHaveText("Fresh");
    await expect(mobileHealthBadge).not.toHaveAttribute("title");
    const mobileOverflow = await mobileDrawer
      .getByTestId("rail-member-tel-dev")
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(mobileOverflow).toBe(false);
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    expect(docOverflow).toBe(false);
  });
});
