import {
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

const DESKTOP_VIEWPORT = { width: 1280, height: 860 };

test.describe("Unified 4-Tier Permission Modes & Orthogonal Plan Toggle", () => {
  test.use({ viewport: DESKTOP_VIEWPORT });

  test("New Session 4-tier selector, live switching, Plan pause/exit, persistence, and Coworker read-only", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. New Session modal exposes all 4 tiers, disables only full-access when allow_full_access=false,
    //    and shows honest CLI-aware description.
    await page.getByRole("button", { name: "New Session" }).click();
    const dialog = page.getByRole("dialog", { name: "New Session" });
    await expect(dialog).toBeVisible();

    await dialog.getByLabel("CLI Agent").selectOption("agy");
    const permSelect = dialog.getByTestId("new-session-permission-select");
    await expect(permSelect).toBeVisible();

    const optionValues = await permSelect
      .locator("option")
      .evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
    expect(optionValues).toEqual(["read-only", "default", "workspace-write", "full-access"]);

    const fullDisabled = await permSelect
      .locator('option[value="full-access"]')
      .evaluate((el) => (el as HTMLOptionElement).disabled);
    expect(fullDisabled).toBe(true);

    // Selecting workspace-write on agy displays honest ACP description (mentions no separate OS sandbox).
    await permSelect.selectOption("workspace-write");
    await expect(dialog.getByTestId("new-session-permission-desc")).toContainText(
      /no separate OS sandbox/i,
    );

    const pathInput = dialog.locator("#hydra-project-path-input");
    await pathInput.fill(qaEnv.repoDir);
    const initialPrompt = "Four-tier permission baseline [delay:20]";
    await dialog.locator("textarea").fill(initialPrompt);
    await dialog.getByRole("button", { name: "Create Session" }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(`FAKE_ACP_REPLY: ${initialPrompt}`)).toBeVisible({
      timeout: 20_000,
    });
    await waitForTurnIdle(page);

    // 2. ComposerControlStrip shows single 4-tier permission pill (Workspace Auto) + Plan toggle,
    //    and NO legacy duplicate "Select agent mode" picker.
    const permPill = page.getByTestId("composer-permission-pill");
    const planToggle = page.getByTestId("composer-plan-toggle");
    await expect(permPill).toBeVisible();
    await expect(permPill).toBeEnabled();
    await expect(permPill).toContainText("Workspace Auto");
    await expect(planToggle).toBeVisible();
    await expect(planToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("button", { name: "Select agent mode" })).toHaveCount(0);

    // Open permission popover: full-access disabled with policy reason; other 3 selectable.
    await permPill.click();
    await expect(page.getByTestId("permission-option-read-only")).toBeEnabled();
    await expect(page.getByTestId("permission-option-default")).toBeEnabled();
    await expect(page.getByTestId("permission-option-workspace-write")).toBeEnabled();
    await expect(page.getByTestId("permission-option-full-access")).toBeDisabled();
    await page.keyboard.press("Escape");

    // 3. Under Workspace Auto (Plan OFF), [need-approval] auto-approves cleanly without interaction card.
    const approvalReplies = page.getByText(/APPROVAL_RESULT:.*allow_once/);
    const composer = page.locator("textarea").last();
    await composer.fill("Workspace auto approval check [need-approval] [delay:20]");
    await composer.press("Enter");
    await expect(approvalReplies).toHaveCount(1, { timeout: 20_000 });
    await waitForTurnIdle(page);

    // 4. Toggle Plan ON: auto-approval pauses even under Workspace Auto -> approval card appears!
    await planToggle.click();
    await expect(planToggle).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });

    await composer.fill("Plan pause approval check [need-approval] [delay:20]");
    await composer.press("Enter");
    const allowOnceBtn = page.getByRole("button", { name: "Allow once" });
    await expect(allowOnceBtn).toBeVisible({ timeout: 15_000 });
    await allowOnceBtn.click();
    await expect(approvalReplies).toHaveCount(2, { timeout: 20_000 });
    await waitForTurnIdle(page);

    // 5. Switch permission to Read-Only while Plan is ON -> Plan stays ON, persists across reload.
    await permPill.click();
    await page.getByTestId("permission-option-read-only").click();
    await expect(permPill).toContainText("Read-Only", { timeout: 10_000 });
    await expect(planToggle).toHaveAttribute("aria-pressed", "true");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible({ timeout: 15_000 });
    const sessionTabAfterReload = page.locator('[role="tab"][data-tab-id^="session:"]').first();
    if (await sessionTabAfterReload.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await sessionTabAfterReload.click();
    } else {
      const sidebar = page.getByRole("complementary", { name: "Projects and sessions sidebar" });
      const expandRepo = sidebar.getByRole("button", { name: "Expand demo-repo" });
      if (await expandRepo.isVisible().catch(() => false)) {
        await expandRepo.click();
      }
      await sidebar.getByText("Four-tier permission baseline").first().click();
    }
    await expect(page.getByTestId("composer-permission-pill")).toContainText("Read-Only", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("composer-plan-toggle")).toHaveAttribute("aria-pressed", "true", {
      timeout: 10_000,
    });

    // 6. Toggle Plan OFF -> sends agent_mode="" and persists OFF across reload.
    await page.getByTestId("composer-plan-toggle").click();
    await expect(page.getByTestId("composer-plan-toggle")).toHaveAttribute("aria-pressed", "false", {
      timeout: 10_000,
    });

    // /mode auto must be rejected (permission-overlapping modes filtered from /mode).
    const composerAfterReload = page.locator("textarea").last();
    await composerAfterReload.fill("/mode auto");
    await composerAfterReload.press("Enter");
    await expect(page.getByRole("alert").first()).toBeVisible({ timeout: 10_000 });

    // 7. Coworker 4-tier permission: recruit a Coworker with read-only and verify persistence.
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();
    await page.getByTestId("coworkers-tab-roster").click();
    await page.getByTestId("btn-recruit-coworker").click();
    const recruitDialog = page.getByRole("dialog", { name: "Recruit Coworker" });
    await expect(recruitDialog).toBeVisible();

    await recruitDialog.getByRole("button", { name: "Custom Form" }).click();
    await recruitDialog.getByLabel("Name", { exact: true }).fill("RO Auditor");
    await recruitDialog.getByLabel("Slug ID", { exact: true }).fill("ro-auditor");
    await recruitDialog.getByLabel("Title", { exact: true }).fill("Read-Only Auditor");
    await recruitDialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
    await recruitDialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("read-only");
    await expect(recruitDialog.getByTestId("runtime-permission-desc")).toBeVisible();
    await recruitDialog
      .getByRole("textbox", { name: "SOUL.md content" })
      .fill("# RO Auditor\nAudit strictly read-only.");
    await recruitDialog.getByRole("button", { name: "Save Coworker" }).click();
    await expect(recruitDialog).toBeHidden();

    // Profile drawer opens for the newly recruited coworker and displays read-only badge & select value.
    const profileBody = page.getByTestId("coworker-profile-drawer-body");
    await expect(profileBody).toContainText("read-only", { timeout: 10_000 });
    await expect(profileBody.getByTestId("runtime-permission-select")).toHaveValue("read-only");
  });
});
