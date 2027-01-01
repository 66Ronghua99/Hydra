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
    .fill(`# ${opts.name}\nDeterministic E2E coworker for Phase B org hierarchy.`);
  await dialog.getByTestId("recruit-custom-submit-btn").click();
  await expect(dialog).toBeHidden();

  const closeDrawerBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeDrawerBtn.isVisible().catch(() => false)) {
    await closeDrawerBtn.click();
  }
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible({ timeout: 15_000 });
}

test.describe("Phase B: Workroom Multi-Level Org Hierarchy, Charter & Composer @ Mention E2E", () => {
  test("creates 3-level group with mandates, starts Workroom, verifies Org Tree & <=32px header, edits via WorkroomOrgModal with Double-Check Toast + org_updated timeline card, tests Composer @ mention & aliases, and validates zh-CN + 390x844 mobile layout", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // 1. Recruit 4 global coworkers: Lead, Sub-Lead, Assistant, Member
    await ensureGlobalCoworker(page, { id: "org-lead", name: "Org Lead", title: "Project Lead" });
    await ensureGlobalCoworker(page, { id: "org-sub", name: "Org Sub", title: "Tech Sub-Lead" });
    await ensureGlobalCoworker(page, { id: "org-asst", name: "Org Asst", title: "Staff Assistant" });
    await ensureGlobalCoworker(page, { id: "org-dev", name: "Org Dev", title: "Core Engineer" });

    // 2. Create a 3-level Work Group with role tags, reports_to, and default mandates
    await page.getByTestId("roster-tab-groups").click();
    await page.getByTestId("btn-new-group").click();

    const groupModal = page.getByTestId("coworker-group-modal");
    await expect(groupModal).toBeVisible();
    await groupModal.getByTestId("group-modal-name-input").fill("Org Hierarchy Squad");
    await groupModal.getByTestId("group-member-option-org-lead").click();
    await groupModal.getByTestId("group-member-option-org-sub").click();
    await groupModal.getByTestId("group-member-option-org-asst").click();
    await groupModal.getByTestId("group-member-option-org-dev").click();

    await groupModal.getByTestId("group-modal-lead-select").selectOption("org-lead");
    await groupModal.getByTestId("group-member-role-org-sub").selectOption("sub_lead");
    await groupModal.getByTestId("group-member-reports-to-org-sub").selectOption("org-lead");
    await groupModal
      .getByTestId("group-member-mandate-org-sub")
      .fill("Coordinate backend & architecture");

    await groupModal.getByTestId("group-member-role-org-asst").selectOption("assistant");
    await groupModal.getByTestId("group-member-reports-to-org-asst").selectOption("org-lead");
    await groupModal
      .getByTestId("group-member-mandate-org-asst")
      .fill("Track action items and handoffs");

    await groupModal.getByTestId("group-member-reports-to-org-dev").selectOption("org-sub");
    await groupModal
      .getByTestId("group-member-mandate-org-dev")
      .fill("Implement UI components");

    await groupModal.getByTestId("group-modal-submit-btn").click();
    await expect(groupModal).toBeHidden();

    const groupCard = page.locator('[data-testid^="coworker-group-card-"]', {
      hasText: "Org Hierarchy Squad",
    });
    await expect(groupCard).toBeVisible({ timeout: 15_000 });
    const groupTestId = (await groupCard.getAttribute("data-testid")) ?? "";
    const groupId = groupTestId.replace("coworker-group-card-", "");
    expect(groupId.length).toBeGreaterThan(0);

    // 3. Start Workroom from the 3-level group
    await page.getByTestId(`group-start-workroom-${groupId}`).click();
    const newRoomDialog = page.getByRole("dialog", { name: "New Workroom" });
    await expect(newRoomDialog).toBeVisible();
    await newRoomDialog.getByLabel("Workroom Title").fill("Org Hierarchy Sprint");
    await newRoomDialog.getByRole("button", { name: "Create Workroom" }).click();
    await expect(newRoomDialog).toBeHidden({ timeout: 15_000 });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-org-lead")).toBeVisible({ timeout: 15_000 });

    // Verify right-rail-members-header single-line <= 32px invariant & Invite button <= 28px
    const headerBox = await rightRail.getByTestId("right-rail-members-header").boundingBox();
    expect(headerBox).not.toBeNull();
    expect(headerBox!.height).toBeLessThanOrEqual(32);

    // 4. Switch to Org Tree view and assert 3-level hierarchy + mandates
    await rightRail.getByTestId("right-rail-view-org-tree").click();
    const orgTree = rightRail.getByTestId("right-rail-org-tree");
    await expect(orgTree).toBeVisible();
    await expect(orgTree.getByTestId("org-tree-node-org-lead")).toHaveAttribute(
      "data-org-depth",
      "0"
    );
    await expect(orgTree.getByTestId("org-tree-node-org-sub")).toHaveAttribute(
      "data-org-depth",
      "1"
    );
    await expect(orgTree.getByTestId("org-tree-node-org-asst")).toHaveAttribute(
      "data-org-depth",
      "1"
    );
    await expect(orgTree.getByTestId("org-tree-node-org-dev")).toHaveAttribute(
      "data-org-depth",
      "2"
    );
    await expect(orgTree.getByTestId("org-tree-mandate-org-dev")).toContainText(
      "Implement UI components"
    );

    // 5. Open WorkroomOrgModal -> edit Charter, adjust reporting line & mandate -> Save with Double-Check
    await rightRail.getByTestId("right-rail-edit-org-btn").click();
    const orgModal = page.getByTestId("workroom-org-modal");
    await expect(orgModal).toBeVisible();
    await expect(orgModal.getByTestId("org-notify-lead-checkbox")).toBeChecked();

    await orgModal
      .getByTestId("org-modal-charter-input")
      .fill("Owner rules > Room Charter > SOUL.md. Ship with tests.");
    await orgModal.getByTestId("org-modal-reports-to-org-dev").selectOption("org-lead");
    await orgModal
      .getByTestId("org-modal-mandate-org-asst")
      .fill("Verify release checklists");
    await orgModal.getByTestId("org-modal-save-btn").click();
    await expect(orgModal).toBeHidden({ timeout: 15_000 });

    // Verify zero-refresh Toast, org_updated timeline card (visible under All), Charter capsule, and live Org Tree reorder (org-dev now depth 1!)
    await expect(page.getByTestId("workroom-roster-toast")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("room-feed-filter-all").click();
    await expect(
      page.locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="org_updated"]').first()
    ).toBeVisible({ timeout: 15_000 });
    await expect(rightRail.getByTestId("right-rail-charter-capsule")).toBeVisible();
    await expect(orgTree.getByTestId("org-tree-node-org-dev")).toHaveAttribute(
      "data-org-depth",
      "1"
    );
    await expect(orgTree.getByTestId("org-tree-mandate-org-asst")).toContainText(
      "Verify release checklists"
    );

    // 6. Test Composer @ mention autocomplete (Org order + @all queue hint + read-only @manager alias)
    const composer = page.locator("textarea").first();
    await composer.click();
    await composer.fill("@");
    const mentionPopover = page.getByTestId("composer-mention-popover");
    await expect(mentionPopover).toBeVisible();
    await expect(mentionPopover.getByTestId("mention-option-org-lead")).toBeVisible();
    await expect(mentionPopover.getByTestId("mention-option-org-sub")).toBeVisible();
    await expect(mentionPopover.getByTestId("mention-all-queue-hint")).toBeVisible();

    await composer.fill("@man");
    await expect(mentionPopover.getByTestId("mention-alias-manager")).toBeVisible();
    await composer.fill("");

    // 7. Verify zh-CN & 390x844 mobile viewport (hard assertions: zero overflow + right-rail-members-header <= 32px + Org Tree)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-workrooms").click();

    // Enter the workroom from the mobile Workrooms list to open immersive MobileTopBar
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText("Org Hierarchy Sprint").first().click();

    // Open mobile room info drawer via the MobileTopBar toggle button (no silent skip)
    const mobileRailBtn = page.getByTestId("toggle-right-rail-btn");
    await expect(mobileRailBtn).toBeVisible({ timeout: 15_000 });
    await mobileRailBtn.click();

    const mobileHeader = page.locator('[data-testid="right-rail-members-header"]:visible');
    await expect(mobileHeader).toBeVisible({ timeout: 10_000 });
    const mobileHeaderBox = await mobileHeader.boundingBox();
    expect(mobileHeaderBox).not.toBeNull();
    expect(mobileHeaderBox!.height).toBeLessThanOrEqual(32);

    const mobileRefreshBtn = mobileHeader.getByTestId("right-rail-refresh-all-btn");
    await expect(mobileRefreshBtn).toBeVisible();
    const mobileRefreshBox = await mobileRefreshBtn.boundingBox();
    expect(mobileRefreshBox).not.toBeNull();
    expect(mobileRefreshBox!.height).toBeLessThanOrEqual(28);

    const mobileInviteBtn = mobileHeader.getByRole("button", { name: /邀请同事|Invite Coworker/i });
    await expect(mobileInviteBtn).toBeVisible();
    const mobileInviteBox = await mobileInviteBtn.boundingBox();
    expect(mobileInviteBox).not.toBeNull();
    expect(mobileInviteBox!.height).toBeLessThanOrEqual(28);

    const mobileOrgTreeTab = page.locator('[data-testid="right-rail-view-org-tree"]:visible');
    await expect(mobileOrgTreeTab).toBeVisible();
    await mobileOrgTreeTab.click();

    const mobileOrgTree = page.locator('[data-testid="right-rail-org-tree"]:visible');
    await expect(mobileOrgTree).toBeVisible();
    await expect(mobileOrgTree.getByTestId("org-tree-node-org-lead")).toHaveAttribute(
      "data-org-depth",
      "0"
    );
    await expect(mobileOrgTree.getByTestId("org-tree-node-org-dev")).toHaveAttribute(
      "data-org-depth",
      "1"
    );
    await expect(page.locator("body")).toContainText("组织树");
    await expect(page.locator("body")).not.toContainText("org.viewOrgTree");

    const hasOverflowMobileDrawer = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasOverflowMobileDrawer).toBe(false);

    const closeDrawerBtn = page.getByRole("button", {
      name: /关闭协作室信息抽屉|Close room info drawer/i,
    });
    await expect(closeDrawerBtn).toBeVisible();
    await closeDrawerBtn.click();
    await expect(closeDrawerBtn).toBeHidden();

    const hasOverflowMobile = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasOverflowMobile).toBe(false);
  });
});
