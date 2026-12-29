import {
  createAgySession,
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

const DESKTOP_VIEWPORT = { width: 1280, height: 860 };

test.describe("Issue #13: /rename Session Command & Unified Hydra Slash Command Layer", () => {
  test.use({ viewport: DESKTOP_VIEWPORT });

  test("supports Hydra control slash commands, /rename persistence, inline header rename, /pin, /diff, and Read-Only ControlGuard rejection", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const initialPrompt = "Issue 13 slash rename baseline turn [delay:20]";
    await createAgySession(page, qaEnv.repoDir, initialPrompt);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${initialPrompt}`)).toBeVisible({
      timeout: 20_000,
    });
    await waitForTurnIdle(page);

    const composer = page.locator("textarea").last();
    await expect(composer).toBeVisible();

    // 1. Typing `/` opens SlashCommandPopover with dedicated Hydra Controls group.
    await composer.click();
    await composer.type("/");
    const controlsGroup = page.getByTestId("slash-group-controls");
    await expect(controlsGroup).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("slash-control-rename")).toBeVisible();
    await expect(page.getByTestId("slash-control-diff")).toBeVisible();
    await expect(page.getByTestId("slash-control-pin")).toBeVisible();

    // Dismiss popover via Escape cleanly before typing full command.
    await page.keyboard.press("Escape");
    await expect(controlsGroup).toBeHidden();

    // 2. Submit `/rename E2E Custom Title` -> intercepted by Hydra control layer (never sent to CLI),
    //    updates Header + Sidebar + Workbench Tab immediately, and persists across page reload.
    await composer.fill("/rename E2E Custom Title");
    await composer.press("Enter");

    await expect(composer).toHaveValue("");
    await expect(page.getByTestId("session-control-notice")).toContainText("E2E Custom Title", {
      timeout: 10_000,
    });

    const headerTitle = page.getByTestId("session-header-title");
    const sessionTab = page.locator('[role="tab"][data-tab-id^="session:"]').first();
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions sidebar" });

    await expect(headerTitle).toHaveText("E2E Custom Title", { timeout: 10_000 });
    await expect(sessionTab).toContainText("E2E Custom Title", { timeout: 10_000 });

    const expandRepoBtn = sidebar.getByRole("button", { name: "Expand demo-repo" });
    if (await expandRepoBtn.isVisible().catch(() => false)) {
      await expandRepoBtn.click();
    }
    await expect(sidebar).toContainText("E2E Custom Title", { timeout: 10_000 });

    // Confirm `/rename` was NOT sent to fake-acp as a regular prompt.
    const bodyTextAfterRename = await page.locator("body").innerText();
    expect(bodyTextAfterRename).not.toContain("FAKE_ACP_REPLY: /rename E2E Custom Title");

    // 3. Reload the browser and verify custom_title persists from SQLite state.db.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible({ timeout: 15_000 });

    const sidebarAfterReload = page.getByRole("complementary", {
      name: "Projects and sessions sidebar",
    });
    await expect(sidebarAfterReload).toBeVisible({ timeout: 15_000 });
    const expandAfterReload = sidebarAfterReload.getByRole("button", { name: "Expand demo-repo" });
    if (await expandAfterReload.isVisible().catch(() => false)) {
      await expandAfterReload.click();
    }
    await expect(sidebarAfterReload).toContainText("E2E Custom Title", { timeout: 15_000 });

    // Ensure session tab is active and shows persisted custom title.
    const sessionTabAfterReload = page.locator('[role="tab"][data-tab-id^="session:"]').first();
    if (await sessionTabAfterReload.isVisible().catch(() => false)) {
      await sessionTabAfterReload.click();
    } else {
      await sidebarAfterReload.getByText("E2E Custom Title").first().click();
    }
    await expect(page.getByTestId("session-header-title")).toHaveText("E2E Custom Title", {
      timeout: 10_000,
    });
    await expect(
      page.locator('[role="tab"][data-tab-id^="session:"]').first(),
    ).toContainText("E2E Custom Title", { timeout: 10_000 });

    // 4. Inline header rename updates Header + Tab + Sidebar.
    const renameBtn = page.getByTestId("session-rename-button");
    await expect(renameBtn).toBeEnabled();
    await renameBtn.click();

    const renameInput = page.getByTestId("session-rename-input");
    await expect(renameInput).toBeVisible();
    await renameInput.fill("Inline Renamed Title");
    await renameInput.press("Enter");

    await expect(renameInput).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId("session-header-title")).toHaveText("Inline Renamed Title", {
      timeout: 10_000,
    });
    await expect(
      page.locator('[role="tab"][data-tab-id^="session:"]').first(),
    ).toContainText("Inline Renamed Title", { timeout: 10_000 });
    await expect(sidebarAfterReload).toContainText("Inline Renamed Title", { timeout: 10_000 });

    // 5. Zero-arg control command `/pin` toggles pin state without sending to CLI.
    const composerAfterReload = page.locator("textarea").last();
    await expect(composerAfterReload).toBeVisible();
    await composerAfterReload.fill("/pin");
    await composerAfterReload.press("Enter");
    await expect(composerAfterReload).toHaveValue("");
    await expect(page.getByRole("button", { name: "Unpin session" }).first()).toBeVisible({
      timeout: 10_000,
    });

    // 6. Zero-arg control command `/diff` opens the project Git Diff tab.
    await composerAfterReload.fill("/diff");
    await composerAfterReload.press("Enter");
    const diffTab = page.locator('[role="tab"][data-tab-id^="diff:"]').first();
    await expect(diffTab).toBeVisible({ timeout: 10_000 });

    // Return to session tab for Read-Only guard check.
    await page.locator('[role="tab"][data-tab-id^="session:"]').first().click();
    await expect(page.getByTestId("session-header-title")).toHaveText("Inline Renamed Title");

    // 7. Read-Only mode disables inline rename button and ControlGuard rejects `/rename`.
    await setMachineMode(page, "readonly");
    await expect(page.getByTestId("session-rename-button")).toBeDisabled();

    const roComposer = page.locator("textarea").last();
    await roComposer.fill("/rename Blocked In RO");
    await roComposer.press("Enter");

    const errorAlert = page.getByRole("alert").filter({ hasText: /ERR_MACHINE_READONLY/i }).first();
    await expect(errorAlert).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("session-header-title")).toHaveText("Inline Renamed Title");
    await expect(
      page.locator('[role="tab"][data-tab-id^="session:"]').first(),
    ).toContainText("Inline Renamed Title");

    const finalBodyText = await page.locator("body").innerText();
    expect(finalBodyText).not.toContain("FAKE_ACP_REPLY: /rename Blocked In RO");
    expect(finalBodyText).not.toContain("FAKE_ACP_REPLY: /pin");
    expect(finalBodyText).not.toContain("FAKE_ACP_REPLY: /diff");

    // Restore control mode cleanly and verify zero horizontal overflow.
    await setMachineMode(page, "control");
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
  });
});
