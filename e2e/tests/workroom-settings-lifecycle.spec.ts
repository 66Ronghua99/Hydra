import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { QAEnvHandle } from "../src/qa-env.js";
import type { Page } from "@playwright/test";

const MOBILE_VIEWPORT = { width: 390, height: 844 };

function querySQLite(qaEnv: QAEnvHandle, sql: string): string {
  const dbPath = path.join(qaEnv.agentConfigDir, "coworkers.db");
  const res = spawnSync("sqlite3", [dbPath, sql], { encoding: "utf8" });
  if (res.error) throw new Error(`sqlite3 failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`sqlite3 exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim();
}

async function openCoworkersView(page: Page, isMobile = false): Promise<void> {
  if (isMobile) {
    const mobileBtn = page.getByTestId("mobile-nav-coworkers");
    await expect(mobileBtn).toBeVisible();
    await mobileBtn.click();
  } else {
    const desktopBtn = page.getByRole("button", { name: /Coworkers|AI 同事/i }).first();
    await expect(desktopBtn).toBeVisible();
    await desktopBtn.click();
  }
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitCoworker(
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
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill(`# ${opts.name}\nVerify workroom settings lifecycle.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();
  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
}

async function createZeroPathWorkroom(
  page: Page,
  opts: { title: string; goal: string; memberId: string }
): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const modal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(modal).toBeVisible();
  await modal.getByLabel("Workroom Title").fill(opts.title);
  await modal.getByLabel(/Goal/i).fill(opts.goal);
  await modal.getByTestId(`workroom-member-option-${opts.memberId}`).getByRole("button").first().click();
  await modal.getByRole("button", { name: "Create Workroom" }).click();
  await expect(modal).toBeHidden();
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow during ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

test.describe("Workroom Settings Modal, Dynamic Workspaces, Member Access, Archived Fold & Permanent Delete", () => {
  test("Desktop: 0-path room -> post-bind workspace -> edit Charter & Guardrails -> toggle member RW/RO -> Paused vs collapsed Archived -> permanent delete", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(90_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitCoworker(page, {
      id: "life-dev",
      name: "Lifecycle Dev",
      title: "Full-Stack Engineer",
    });

    const primaryTitle = "Settings Lifecycle E2E Room";
    const keeperTitle = "Settings Keeper Active Room";

    await createZeroPathWorkroom(page, {
      title: keeperTitle,
      goal: "Remain active so we verify Archived default collapse and smooth selection switch on delete.",
      memberId: "life-dev",
    });
    await createZeroPathWorkroom(page, {
      title: primaryTitle,
      goal: "Start with 0 workspaces and verify full lifecycle.",
      memberId: "life-dev",
    });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail).toBeVisible();

    // 1. 0-path room displays "+ Bind" -> opens unified WorkroomSettingsModal on Workspaces tab.
    const manageWsBtn = rightRail.getByTestId("right-rail-manage-workspaces-btn");
    await expect(manageWsBtn).toBeVisible();
    await expect(manageWsBtn).toContainText("+ Bind");
    await manageWsBtn.click();

    const settingsModal = page.getByTestId("workroom-settings-modal");
    await expect(settingsModal).toBeVisible();
    await expect(settingsModal.getByTestId("workroom-settings-panel-workspaces")).toBeVisible();

    // Bind demo-repo via DirectoryPicker and isolate in Git Worktree.
    await settingsModal.getByRole("button", { name: "Mount Directory" }).click();
    await expect(
      settingsModal.getByRole("button", { name: /^demo-repo(?:\s+git)?$/i })
    ).toBeVisible();
    await settingsModal.getByRole("button", { name: "Select", exact: true }).first().click();
    const wsCard = settingsModal.locator('[data-testid^="workspace-mount-"]').first();
    await expect(wsCard).toBeVisible();
    await wsCard.getByLabel("Isolate in Git Worktree").check();

    // 2. Switch to General tab -> edit Charter & enable Auto-rotate.
    await settingsModal.getByTestId("workroom-settings-tab-general").click();
    await settingsModal.getByTestId("workroom-settings-charter").fill("Always verify before shipping.");
    await settingsModal.getByTestId("workroom-settings-auto-rotate").check();

    // 3. Switch to Staffing & Guardrails -> verify default Max Turns = 40 and soft > max inline guard.
    await settingsModal.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(settingsModal.getByTestId("workroom-settings-max-turns")).toHaveValue("40");
    await settingsModal.getByTestId("workroom-settings-soft-turns").fill("45");
    await expect(settingsModal.getByTestId("workroom-settings-turn-fuse-error")).toBeVisible();
    await expect(settingsModal.getByTestId("workroom-settings-save-btn")).toBeDisabled();

    // Fix soft = 12, max = 40 and save.
    await settingsModal.getByTestId("workroom-settings-soft-turns").fill("12");
    await expect(settingsModal.getByTestId("workroom-settings-turn-fuse-error")).toBeHidden();
    await settingsModal.getByTestId("workroom-settings-save-btn").click();
    await expect(settingsModal).toBeHidden({ timeout: 15_000 });

    // Verify right rail immediately shows mounted demo-repo and Manage button.
    await expect(rightRail.locator('[data-testid^="rail-workspace-"]').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(manageWsBtn).toContainText("Manage");

    // 4. In-place member workspace access toggle: RW -> RO without kicking or re-inviting.
    const accessToggle = rightRail.getByTestId("member-access-toggle-life-dev");
    await expect(accessToggle).toBeVisible();
    await expect(accessToggle).toContainText("RW");
    await accessToggle.click();
    const accessPanel = rightRail.getByTestId("member-access-panel-life-dev");
    await expect(accessPanel).toBeVisible();
    await accessPanel.locator('[data-testid^="member-access-life-dev-"][data-testid$="-ro"]').first().click();
    await expect(accessToggle).toContainText("RO", { timeout: 10_000 });

    // Reload and verify Charter, Workspaces, Guardrails, and Member RO access persisted in SQLite.
    await page.reload();
    await openCoworkersView(page);
    await page.getByText(primaryTitle).first().click();
    await expect(rightRail.getByTestId("member-access-toggle-life-dev")).toContainText("RO");
    await page.getByTestId("workroom-settings-btn").click();
    await expect(settingsModal.getByTestId("workroom-settings-charter")).toHaveValue(
      "Always verify before shipping."
    );
    await settingsModal.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(settingsModal.getByTestId("workroom-settings-soft-turns")).toHaveValue("12");
    await expect(settingsModal.getByTestId("workroom-settings-max-turns")).toHaveValue("40");
    await page.keyboard.press("Escape");
    await expect(settingsModal).toBeHidden();

    // 5. Pause first -> verify separate visible Paused group -> then Archive -> verify Archived group collapsed by default!
    const roomId = querySQLite(
      qaEnv,
      `SELECT id FROM workrooms WHERE title='${primaryTitle}' LIMIT 1;`
    );
    expect(roomId).toBeTruthy();

    await page.getByTestId("workroom-pause-btn").click();
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(page.getByTestId("workroom-group-paused")).toBeVisible();
    await expect(
      page.getByTestId("workroom-group-paused").getByTestId(`workroom-item-${roomId}`)
    ).toBeVisible();

    await page.getByTestId("workroom-header-archive-btn").click();
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(page.getByTestId("workroom-archived-banner")).toBeVisible();
    await expect(page.getByTestId("workroom-unarchive-btn")).toBeVisible();
    await expect(page.getByTestId("workroom-delete-btn")).toBeVisible();

    // Reload with Keeper active -> Archived group must start collapsed (aria-expanded="false").
    await page.getByText(keeperTitle).first().click();
    await page.reload();
    await openCoworkersView(page);
    const archivedToggle = page.getByTestId("workroom-group-archived-toggle");
    await expect(archivedToggle).toBeVisible();
    await expect(archivedToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId(`workroom-item-${roomId}`)).toBeHidden();

    // Expand Archived group and select the archived room.
    await archivedToggle.click();
    await expect(archivedToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId(`workroom-item-${roomId}`)).toBeVisible();
    await page.getByTestId(`workroom-item-${roomId}`).click();

    // 6. Open Settings on archived room -> General is read-only, Danger Zone allows Permanent Delete!
    await page.getByTestId("workroom-settings-btn").click();
    await expect(settingsModal.getByTestId("workroom-settings-archived-notice")).toBeVisible();
    await expect(settingsModal.getByTestId("workroom-settings-title")).toBeDisabled();
    await settingsModal.getByTestId("workroom-settings-tab-danger").click();
    await expect(settingsModal.getByTestId("workroom-settings-unarchive-btn")).toBeEnabled();
    await settingsModal.getByTestId("workroom-settings-delete-btn").click();

    // Confirm permanent delete with managed worktree cleanup checkbox.
    const wtCheckbox = page.getByTestId("confirm-delete-remove-worktrees");
    await expect(wtCheckbox).toBeVisible();
    await wtCheckbox.check();
    await page.getByTestId("confirm-action-confirm-btn").click();

    // Room vanishes immediately in UI & is removed from SQLite.
    await expect(settingsModal).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId(`workroom-item-${roomId}`)).toHaveCount(0);
    await expect
      .poll(() =>
        querySQLite(qaEnv, `SELECT COUNT(*) FROM workrooms WHERE id='${roomId}';`)
      )
      .toBe("0");
  });

  test.describe("Mobile 390×844 parity & EN/zh-CN zero-overflow", () => {
    test.use({ viewport: MOBILE_VIEWPORT });

    test("Mobile: full-screen WorkroomSettingsModal, Right Drawer controls, zh-CN zero raw keys, and Archive -> Permanent Delete", async ({
      page,
      qaEnv,
    }) => {
      test.setTimeout(90_000);

      await loginAndUnlock(page, qaEnv);
      await setMachineMode(page, "control");
      await openCoworkersView(page, true);

      await recruitCoworker(page, {
        id: "mob-life",
        name: "Mobile Life",
        title: "Mobile Engineer",
      });

      const mobileRoomTitle = "Mobile Settings Lifecycle Room";
      await createZeroPathWorkroom(page, {
        title: mobileRoomTitle,
        goal: "Verify mobile full-screen settings sheet and delete parity.",
        memberId: "mob-life",
      });

      // Mobile immersive top bar remains <= 48px and 0px horizontal overflow.
      const mobileTopBar = page.getByTestId("mobile-workroom-top-bar");
      await expect(mobileTopBar).toBeVisible();
      const topBarBox = await mobileTopBar.boundingBox();
      expect(topBarBox?.height ?? 999).toBeLessThanOrEqual(48);
      await expectNoHorizontalOverflow(page, "Mobile immersive feed");

      // Open right drawer -> tap Settings button -> verify full-screen settings modal with 0px overflow.
      await page.getByTestId("toggle-right-rail-btn").click();
      await expect(page.getByTestId("right-rail-manage-workspaces-btn")).toBeVisible();
      await expect(page.getByTestId("right-rail-settings-btn")).toBeVisible();
      await expect(page.getByTestId("right-rail-archive-btn")).toBeVisible();
      await page.getByTestId("right-rail-settings-btn").click();

      const settingsModal = page.getByTestId("workroom-settings-modal");
      await expect(settingsModal).toBeVisible();
      const modalBox = await settingsModal.boundingBox();
      expect(modalBox?.width ?? 0).toBeGreaterThanOrEqual(380);
      await expectNoHorizontalOverflow(page, "Mobile Settings Modal (EN)");

      // Switch to zh-CN, reopen Settings and check all 4 tabs have 0 raw keys and 0px overflow.
      await settingsModal.getByTestId("workroom-settings-close-btn").click();
      await page.evaluate(() => {
        window.localStorage.setItem("hydra.locale", "zh-CN");
      });
      await page.reload();
      await openCoworkersView(page, true);
      await page.getByTestId("mobile-workrooms-list").getByText(mobileRoomTitle).first().click();
      await page.getByTestId("toggle-right-rail-btn").click();
      await page.getByTestId("right-rail-settings-btn").click();
      await expect(settingsModal).toBeVisible();
      await expect(settingsModal).toContainText("基础");
      await expect(settingsModal).toContainText("工作区");
      await expect(settingsModal).toContainText("编制与熔断");
      await expect(settingsModal).toContainText("危险操作");
      await expect(page.locator("body")).not.toContainText("workroom.settings.");
      await expect(page.locator("body")).not.toContainText("rightRail.");
      await expectNoHorizontalOverflow(page, "Mobile Settings Modal (zh-CN)");

      // Archive via Danger Zone -> Delete Permanently via Archived Banner on mobile.
      await settingsModal.getByTestId("workroom-settings-tab-danger").click();
      await settingsModal.getByTestId("workroom-settings-archive-btn").click();
      await page.getByTestId("confirm-action-confirm-btn").click();
      await settingsModal.getByTestId("workroom-settings-close-btn").click();

      await expect(page.getByTestId("workroom-archived-banner")).toBeVisible();
      await expectNoHorizontalOverflow(page, "Mobile Archived Banner (zh-CN)");
      await page.getByTestId("workroom-delete-btn").click();
      await page.getByTestId("confirm-action-confirm-btn").click();

      await expect
        .poll(() =>
          querySQLite(
            qaEnv,
            `SELECT COUNT(*) FROM workrooms WHERE title='${mobileRoomTitle}';`
          )
        )
        .toBe("0");
    });
  });
});
