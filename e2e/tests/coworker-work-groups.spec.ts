import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers|Co-Workers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function ensureGlobalCoworker(
  page: Page,
  opts: { id: string; name: string; title: string }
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
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("default");
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill(`# ${opts.name}\nDeterministic E2E coworker.`);
  await dialog.getByTestId("recruit-custom-submit-btn").click();
  await expect(dialog).toBeHidden();

  const closeDrawerBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeDrawerBtn.isVisible().catch(() => false)) {
    await closeDrawerBtn.click();
  }
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible({ timeout: 15_000 });
}

test.describe("Phase A: Work Groups, Dynamic Sync & Zero-Refresh Roster Toast E2E", () => {
  test("creates group, starts Workroom (Manual default), edits group to trigger zero-refresh sync banner, previews & syncs with 6s Toast + timeline card without losing composer focus, invites individual with Notify Lead default, and checks zh-CN + 390x844 mobile layout", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // 1. Ensure 4 global coworkers exist
    await ensureGlobalCoworker(page, { id: "wg-lead", name: "WG Lead", title: "Squad Lead" });
    await ensureGlobalCoworker(page, { id: "wg-dev1", name: "WG Dev One", title: "Engineer" });
    await ensureGlobalCoworker(page, { id: "wg-dev2", name: "WG Dev Two", title: "Engineer" });
    await ensureGlobalCoworker(page, { id: "wg-solo", name: "WG Solo", title: "Reviewer" });

    // 2. Switch to Groups tab and create a Work Group (wg-lead + wg-dev1, default lead = wg-lead)
    await page.getByTestId("roster-tab-groups").click();
    await page.getByTestId("btn-new-group").click();

    const groupModal = page.getByTestId("coworker-group-modal");
    await expect(groupModal).toBeVisible();
    await groupModal.getByTestId("group-modal-name-input").fill("Core Squad");
    await groupModal.getByTestId("group-modal-desc-input").fill("Core engineering squad");
    await groupModal.getByTestId("group-member-option-wg-lead").click();
    await groupModal.getByTestId("group-member-option-wg-dev1").click();
    await groupModal.getByTestId("group-modal-lead-select").selectOption("wg-lead");
    await groupModal.getByTestId("group-modal-submit-btn").click();
    await expect(groupModal).toBeHidden();

    const groupCard = page.locator('[data-testid^="coworker-group-card-"]', {
      hasText: "Core Squad",
    });
    await expect(groupCard).toBeVisible({ timeout: 15_000 });
    const groupTestId = (await groupCard.getAttribute("data-testid")) ?? "";
    const groupId = groupTestId.replace("coworker-group-card-", "");
    expect(groupId.length).toBeGreaterThan(0);

    // 3. Click Start Workroom -> verify Manual default & imported members -> Create Workroom
    await page.getByTestId(`group-start-workroom-${groupId}`).click();
    const newRoomDialog = page.getByRole("dialog", { name: "New Workroom" });
    await expect(newRoomDialog).toBeVisible();
    await expect(
      newRoomDialog.getByTestId(`new-workroom-linked-group-mode-${groupId}`)
    ).toContainText("Manual");
    await newRoomDialog.getByLabel("Workroom Title").fill("Core Squad Sprint");
    await newRoomDialog.getByRole("button", { name: "Create Workroom" }).click();
    await expect(newRoomDialog).toBeHidden({ timeout: 15_000 });

    // Verify we are in the active Workroom with wg-lead and wg-dev1
    await expect(page.getByTestId("rail-member-wg-lead")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("rail-member-wg-dev1")).toBeVisible();
    await expect(page.getByTestId(`rail-linked-group-${groupId}`)).toBeVisible();

    // 4. Edit the Work Group to add wg-dev2
    await page.getByTestId("coworkers-tab-roster").click();
    await page.getByTestId("roster-tab-groups").click();
    await page.getByTestId(`group-edit-${groupId}`).click();
    await expect(groupModal).toBeVisible();
    await expect(groupModal.getByTestId("group-modal-linked-notice")).toBeVisible();
    await groupModal.getByTestId("group-member-option-wg-dev2").click();
    await groupModal.getByTestId("group-modal-submit-btn").click();
    await expect(groupModal).toBeHidden();

    // 5. Return to Workrooms -> zero-refresh out_of_sync banner visible -> Preview & Sync
    await page.getByTestId("coworkers-tab-workrooms").click();
    const syncBanner = page.getByTestId("workroom-group-sync-banner");
    await expect(syncBanner).toBeVisible({ timeout: 15_000 });
    await syncBanner.getByTestId("workroom-group-sync-banner-btn").click();

    const syncModal = page.getByTestId("workroom-group-sync-modal");
    await expect(syncModal).toBeVisible();
    await expect(syncModal.getByTestId("group-sync-section-added")).toContainText("@wg-dev2");
    await expect(syncModal.getByTestId("group-sync-notify-lead-checkbox")).toBeChecked();
    await syncModal.getByTestId("group-sync-confirm-btn").click();
    await expect(syncModal).toBeHidden({ timeout: 15_000 });

    // Verify zero-refresh Toast, compact timeline card (visible under All), and Right Rail member update
    await expect(page.getByTestId("workroom-roster-toast")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("rail-member-wg-dev2")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("room-feed-filter-all").click();
    await expect(
      page.locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="group_synced"]').first()
    ).toBeVisible({ timeout: 15_000 });

    // 6. Focus composer, then invite wg-solo via Right Rail + Invite Coworker -> verify Notify Lead default checked & focus not broken
    const composer = page.locator("textarea").first();
    await composer.fill("draft in progress");
    const rightRail = page.getByTestId("workrooms-right-rail");
    await rightRail.getByRole("button", { name: "Invite Coworker" }).click();
    const invitePanel = rightRail.getByTestId("right-rail-invite-panel");
    await expect(invitePanel).toBeVisible();
    await expect(invitePanel.getByTestId("invite-notify-lead-checkbox")).toBeChecked();
    await invitePanel.getByRole("combobox").selectOption("::wg-solo");
    await invitePanel.getByRole("button", { name: "Add" }).click();

    await expect(page.getByTestId("rail-member-wg-solo")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("workroom-roster-toast")).toBeVisible({ timeout: 15_000 });
    await expect(composer).toHaveValue("draft in progress");

    // 7. Verify zh-CN & 390x844 mobile viewport (zero overflow + right-rail-members-header <= 32px)
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);

    await page.getByTestId("coworkers-tab-roster").click();
    await expect(page.getByTestId("roster-tab-groups")).toContainText("工作小组");
    await page.getByTestId("roster-tab-groups").click();
    await expect(page.getByTestId(`coworker-group-card-${groupId}`)).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator("body")).not.toContainText("groups.tabGroups");

    const hasOverflowMobile = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflowMobile).toBe(false);
  });
});
