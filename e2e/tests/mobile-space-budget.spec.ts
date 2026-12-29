import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Locator, Page } from "@playwright/test";

// Minimal 1×1 valid PNG (67 bytes) for zero-network keyboard-state image attachment testing.
const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mustBox(locator: Locator, label: string) {
  await expect(locator, `${label} should be visible`).toBeVisible({ timeout: 15_000 });
  const box = await locator.boundingBox();
  expect(box, `${label} should have a boundingBox`).not.toBeNull();
  return box!;
}

async function expectZeroHorizontalOverflow(page: Page, context: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow in ${context}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

async function openCoworkersView(page: Page): Promise<void> {
  const mobileNav = page.getByTestId("mobile-nav-coworkers");
  if (await mobileNav.isVisible().catch(() => false)) {
    await mobileNav.click();
  } else {
    const navBtn = page.getByRole("button", { name: /Coworkers|Co-Workers|AI 同事/i }).first();
    await expect(navBtn).toBeVisible();
    await navBtn.click();
  }
  await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
}

async function ensureStressCoworker(
  page: Page,
  opts: { id: string; name: string; title: string }
): Promise<void> {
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
    .fill(`# ${opts.name}\nDeterministic E2E member for mobile space budget verification.`);
  await dialog.getByTestId("recruit-custom-submit-btn").click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  const closeDrawerBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeDrawerBtn.isVisible().catch(() => false)) {
    await closeDrawerBtn.click();
  }
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible({ timeout: 15_000 });
}

test.describe("Mobile Space Budget Gate (Phase 1 — 10-Member Stress Workroom + iOS Bug Guards)", () => {
  test("enforces >=65% (390×844), >=55% (375×667), >=42% (390×480 keyboard + image), 16px input, recipient & + sheets, direct overlay image picker (no duplicate chooser), and EN/zh-CN zero raw keys", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(180_000);

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // 1. Recruit 10 coworkers for heavy multi-member stress testing
    await page.getByTestId("coworkers-tab-roster").click();
    const memberIds = Array.from({ length: 10 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, "0");
      return {
        id: `sb-dev-${n}`,
        name: `Stress Dev ${n}`,
        title: idx === 0 ? "Lead Architect" : `Engineer ${n}`,
      };
    });
    for (const m of memberIds) {
      await ensureStressCoworker(page, m);
    }

    // 2. Create 10-member Workroom with action banner + long messages
    const roomTitle = "10-Member Space Budget Room";
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();
    await roomModal.getByLabel("Workroom Title").fill(roomTitle);
    await roomModal
      .getByLabel(/Goal/i)
      .fill("Verify strict mobile space budgets across 390x844, 375x667, and 390x480.");

    for (const m of memberIds) {
      await roomModal
        .getByTestId(`workroom-member-option-${m.id}`)
        .getByRole("button")
        .first()
        .click();
    }
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden({ timeout: 20_000 });

    // Seed long message + owner-attention completion banner so worst-case chrome is active
    const desktopComposer = page.getByLabel("Workroom message input");
    await expect(desktopComposer).toBeVisible({ timeout: 15_000 });
    const longParagraph = Array.from(
      { length: 6 },
      (_, i) =>
        `Paragraph ${i + 1}: Verifying multi-paragraph readable timeline height under 10-member stress on mobile viewports.`
    ).join("\n\n");
    await desktopComposer.fill(
      `@sb-dev-01 ${longParagraph}\n[cw-complete:Release milestone ready for Owner review across all 10 mobile stress agents.] [cw-send:@owner:OWNER_SIGN_OFF_PING] [cw-idle]`
    );
    await page.getByTestId("feed-send-btn").click();
    await expect(page.getByTestId("workroom-action-banner")).toBeVisible({ timeout: 25_000 });
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "OWNER_SIGN_OFF_PING" })
        .first()
    ).toBeVisible({ timeout: 25_000 });

    // =========================================================================
    // 3. Viewport A: 390×844 (iPhone 14/15/16) — >= 65% (>= 548px) timeline
    // =========================================================================
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText(roomTitle).first().click();

    const topBar = page.getByTestId("mobile-workroom-top-bar");
    const actionBanner = page.getByTestId("workroom-action-banner");
    const recipientTrigger = page.getByTestId("mobile-recipient-trigger");
    const timeline = page.getByTestId("room-feed-timeline");

    // Global nav & redundant bars MUST be hidden in immersive Workroom mode
    await expect(page.getByTestId("mobile-bottom-nav")).toBeHidden();
    await expect(page.getByTestId("mobile-global-header")).toBeHidden();
    await expect(page.getByTestId("coworkers-top-bar")).toBeHidden();

    const topBarBox = await mustBox(topBar, "mobile-workroom-top-bar (390×844)");
    expect(topBarBox.height, "MobileTopBar must be <= 48px").toBeLessThanOrEqual(48);

    const bannerBox = await mustBox(actionBanner, "workroom-action-banner (390×844)");
    expect(bannerBox.height, "Mobile compact action banner must be <= 44px").toBeLessThanOrEqual(44);

    // Ensure @owner floating jump pill never overlaps the action banner
    const ownerJumpNav = page.getByTestId("owner-jump-nav");
    if (await ownerJumpNav.isVisible().catch(() => false)) {
      const jumpBox = await ownerJumpNav.boundingBox();
      if (jumpBox) {
        expect(
          jumpBox.y,
          "@owner floating pill must never overlap workroom-action-banner"
        ).toBeGreaterThanOrEqual(bannerBox.y + bannerBox.height);
      }
    }

    const recipientBox = await mustBox(recipientTrigger, "mobile-recipient-trigger (390×844)");
    expect(recipientBox.height, "To: trigger bar must be <= 36px even with 10 members").toBeLessThanOrEqual(36);

    const timelineBox844 = await mustBox(timeline, "room-feed-timeline (390×844)");
    expect(
      timelineBox844.height,
      `390×844 timeline height (${timelineBox844.height}px) must be >= 548px (>= 65%)`
    ).toBeGreaterThanOrEqual(548);
    await expectZeroHorizontalOverflow(page, "390×844 immersive 10-member workroom (EN)");

    // =========================================================================
    // 4. Recipient BottomSheet (10 members: search + toggle) -> To: stays <= 36px
    // =========================================================================
    await recipientTrigger.click();
    const recipientSheet = page.getByTestId("mobile-recipient-sheet");
    await expect(recipientSheet).toBeVisible();
    const searchInput = recipientSheet.getByTestId("mobile-recipient-search");
    await expect(searchInput).toBeVisible();
    await searchInput.fill("sb-dev-09");
    const dev09Option = recipientSheet.getByTestId("mobile-recipient-option-sb-dev-09");
    await expect(dev09Option).toBeVisible();
    await dev09Option.click();
    await page.keyboard.press("Escape");
    await expect(recipientSheet).toBeHidden();

    const recipientBoxAfter = await mustBox(recipientTrigger, "mobile-recipient-trigger after multi-select");
    expect(recipientBoxAfter.height, "To: trigger bar must remain <= 36px after multi-select").toBeLessThanOrEqual(36);

    // =========================================================================
    // 5. `+` Attachment Actions BottomSheet & Direct Overlay Image Picker (390×844)
    // =========================================================================
    await page.getByTestId("mobile-composer-plus-btn").click();
    const actionsSheet = page.getByTestId("mobile-composer-actions-sheet");
    await expect(actionsSheet).toBeVisible();
    const attachRow = actionsSheet.getByTestId("mobile-attach-image-label");
    await expect(attachRow).toBeVisible();
    const feedInput = actionsSheet.getByTestId("feed-image-input");
    const feedInputMeta = await feedInput.evaluate((el) => ({
      tagName: el.tagName,
      type: (el as HTMLInputElement).type,
      accept: (el as HTMLInputElement).accept,
      ariaHidden: el.getAttribute("aria-hidden"),
      display: window.getComputedStyle(el).display,
    }));
    expect(feedInputMeta.tagName).toBe("INPUT");
    expect(feedInputMeta.type).toBe("file");
    expect(feedInputMeta.accept).toBe("image/*");
    expect(feedInputMeta.ariaHidden).toBeNull();
    expect(feedInputMeta.display).not.toBe("none");

    const attachRowBox = await mustBox(attachRow, "mobile-attach-image-label (390×844)");
    const feedInputBox = await mustBox(feedInput, "feed-image-input overlay (390×844)");
    expect(Math.abs(feedInputBox.width - attachRowBox.width)).toBeLessThanOrEqual(4);
    expect(Math.abs(feedInputBox.height - attachRowBox.height)).toBeLessThanOrEqual(4);

    // Single tap on the photo row MUST immediately open a single native filechooser;
    // a rapid duplicate tap while the picker is pending MUST be blocked by the reentry guard;
    // selecting a file attaches the preview and auto-closes the actions sheet with zero stray popups.
    let workroomChooserCount = 0;
    const countWorkroomChooser = () => {
      workroomChooserCount += 1;
    };
    page.on("filechooser", countWorkroomChooser);
    try {
      const [workroomChooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5_000 }),
        attachRow.click(),
      ]);
      // Rapid second tap before OS gallery returns must NOT open a second filechooser.
      await attachRow.click();
      await workroomChooser.setFiles({
        name: "mobile-workroom-direct.png",
        mimeType: "image/png",
        buffer: TINY_PNG_BUFFER,
      });
      await expect(page.getByTestId("composer-attachment-bar")).toBeVisible({ timeout: 10_000 });
      await expect(actionsSheet).toBeHidden({ timeout: 5_000 });
      expect(workroomChooserCount).toBe(1);
    } finally {
      page.off("filechooser", countWorkroomChooser);
    }

    // Clear preview so step 7 starts from empty attachment state before keyboard-open test.
    await page
      .getByTestId("composer-attachment-bar")
      .getByRole("button", { name: /Remove mobile-workroom-direct\.png/i })
      .click();
    await expect(page.getByTestId("composer-attachment-bar")).toBeHidden();

    // =========================================================================
    // 6. Viewport B: 375×667 (iPhone SE) — >= 55% (>= 366px) timeline
    // =========================================================================
    await page.setViewportSize({ width: 375, height: 667 });
    const timelineBox667 = await mustBox(timeline, "room-feed-timeline (375×667)");
    expect(
      timelineBox667.height,
      `375×667 timeline height (${timelineBox667.height}px) must be >= 366px (>= 55%)`
    ).toBeGreaterThanOrEqual(366);
    await expectZeroHorizontalOverflow(page, "375×667 immersive 10-member workroom (EN)");

    // =========================================================================
    // 7. Viewport C: 390×480 (Keyboard Open + 1 Attached Image) — >= 42% (>= 200px)
    //    AND textarea computed fontSize >= 16px (prevents iOS Safari zoom)
    // =========================================================================
    await page.setViewportSize({ width: 390, height: 480 });
    const mobileTextarea = page.getByLabel("Workroom message input");
    await mobileTextarea.click();

    const textareaFontSize = await mobileTextarea.evaluate((el) =>
      parseFloat(window.getComputedStyle(el).fontSize)
    );
    expect(
      textareaFontSize,
      `Mobile composer textarea fontSize (${textareaFontSize}px) must be >= 16px to prevent iOS zoom`
    ).toBeGreaterThanOrEqual(16);

    const timelineBox480 = await mustBox(timeline, "room-feed-timeline (390×480 keyboard)");
    expect(
      timelineBox480.height,
      `390×480 timeline height (${timelineBox480.height}px) must be >= 200px (>= 42%)`
    ).toBeGreaterThanOrEqual(200);

    // Attach 1 PNG image via `+` -> direct overlay filechooser while keyboard is open,
    // verify textarea blurs on `+` tap, then re-focus textarea to assert keyboard+image budget.
    await page.getByTestId("mobile-composer-plus-btn").click();
    await expect(actionsSheet).toBeVisible();
    const isTextareaFocusedAfterPlus = await mobileTextarea.evaluate(
      (el) => document.activeElement === el
    );
    expect(isTextareaFocusedAfterPlus).toBe(false);
    const [kbdWorkroomChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5_000 }),
      actionsSheet.getByTestId("mobile-attach-image-label").click(),
    ]);
    await kbdWorkroomChooser.setFiles({
      name: "mobile-budget.png",
      mimeType: "image/png",
      buffer: TINY_PNG_BUFFER,
    });
    await expect(page.getByTestId("composer-attachment-bar")).toBeVisible({ timeout: 10_000 });
    await expect(actionsSheet).toBeHidden({ timeout: 5_000 });
    await mobileTextarea.click();

    const timelineBox480Img = await mustBox(timeline, "room-feed-timeline (390×480 keyboard + image)");
    expect(
      timelineBox480Img.height,
      `390×480 + image timeline height (${timelineBox480Img.height}px) must stay >= 200px (>= 42%)`
    ).toBeGreaterThanOrEqual(200);

    const textareaBox480 = await mustBox(mobileTextarea, "textarea (390×480 + image)");
    const sendBtnBox480 = await mustBox(page.getByTestId("feed-send-btn"), "send btn (390×480 + image)");
    expect(textareaBox480.y + textareaBox480.height).toBeLessThanOrEqual(480);
    expect(sendBtnBox480.y + sendBtnBox480.height).toBeLessThanOrEqual(480);
    await expectZeroHorizontalOverflow(page, "390×480 keyboard + image");

    // =========================================================================
    // 8. Bilingual EN & zh-CN zero raw keys + 0 pageerror
    // =========================================================================
    const bodyTextEn = await page.locator("body").innerText();
    expect(bodyTextEn).not.toContain("mobile.workroom.");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await expect(page.getByTestId("mobile-workrooms-list")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("mobile-workrooms-list").getByText(roomTitle).first().click();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect(page.getByTestId("mobile-recipient-trigger")).toBeVisible();

    const bodyTextZh = await page.locator("body").innerText();
    expect(bodyTextZh).not.toContain("mobile.workroom.");
    expect(bodyTextZh).not.toContain("feed.banner.");
    await expectZeroHorizontalOverflow(page, "390×844 immersive 10-member workroom (zh-CN)");

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
  });

  test("Coding Session Phase 2 mobile budget: >=70% (390×844), >=48% (390×480 keyboard), single-row <=34px config trigger (0 right clipping), unified config sheet, >=40px + sheet with direct overlay image picker, 16px <=48px textarea, and EN/zh-CN zero raw keys", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. Create a native Coding Session on mobile
    await page.getByTestId("mobile-nav-workspace").click();
    await page.getByRole("button", { name: /^New( Session)?$/i }).first().click();
    const newSessionDialog = page.getByRole("dialog", { name: "New Session" });
    await expect(newSessionDialog).toBeVisible();
    await newSessionDialog.getByLabel("CLI Agent").selectOption("agy");
    await newSessionDialog.locator("#hydra-project-path-input").fill(qaEnv.repoDir);
    await newSessionDialog
      .locator("textarea")
      .fill("Phase 2 mobile coding session space budget baseline [delay:20]");
    // Verify NewSessionModal direct overlay image picker also opens cleanly on mobile (390×844)
    const newSessionAttachBtn = newSessionDialog.getByTestId("new-session-attach-image-btn");
    await expect(newSessionAttachBtn).toBeVisible();
    const [newSessionChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5_000 }),
      newSessionAttachBtn.click(),
    ]);
    await newSessionChooser.setFiles({
      name: "new-session-mobile.png",
      mimeType: "image/png",
      buffer: TINY_PNG_BUFFER,
    });
    await expect(newSessionDialog.getByTestId("composer-attachment-bar")).toBeVisible({
      timeout: 10_000,
    });
    await newSessionDialog
      .getByTestId("composer-attachment-bar")
      .getByRole("button", { name: /Remove new-session-mobile\.png/i })
      .click();
    await expect(newSessionDialog.getByTestId("composer-attachment-bar")).toBeHidden();

    await newSessionDialog.getByRole("button", { name: "Create Session" }).click();
    await expect(newSessionDialog).toBeHidden({ timeout: 15_000 });

    const timeline = page.getByTestId("session-message-timeline");
    await expect(
      timeline.getByText(/FAKE_ACP_REPLY:.*Phase 2 mobile coding session space budget baseline/).first()
    ).toBeVisible({ timeout: 25_000 });

    // =========================================================================
    // 2. 390×844 Static Budget: message list >= 70% (>= 590px), config trigger
    //    <= 34px with 0 right-edge clipping, textarea >= 16px & <= 48px empty
    // =========================================================================
    const configTrigger = page.getByTestId("mobile-session-config-trigger");
    const plusBtn = page.getByTestId("mobile-session-plus-btn");
    const textarea = page.locator("textarea:visible").last();

    const timelineBox844 = await mustBox(timeline, "session-message-timeline (390×844)");
    expect(
      timelineBox844.height,
      `390×844 Coding Session timeline (${timelineBox844.height}px) must be >= 590px (>= 70%)`
    ).toBeGreaterThanOrEqual(590);

    const configTriggerBox = await mustBox(configTrigger, "mobile-session-config-trigger (390×844)");
    expect(
      configTriggerBox.height,
      `mobile-session-config-trigger height (${configTriggerBox.height}px) must be <= 34px`
    ).toBeLessThanOrEqual(34);
    expect(
      configTriggerBox.x + configTriggerBox.width,
      "mobile-session-config-trigger must not clip past right edge of 390px viewport"
    ).toBeLessThanOrEqual(390 + 0.5);

    const plusBtnBox = await mustBox(plusBtn, "mobile-session-plus-btn (390×844)");
    expect(plusBtnBox.width, "+ button width must be >= 40px").toBeGreaterThanOrEqual(40);
    expect(plusBtnBox.height, "+ button height must be >= 40px").toBeGreaterThanOrEqual(40);

    const textareaBox844 = await mustBox(textarea, "session textarea (390×844)");
    expect(
      textareaBox844.height,
      `Empty mobile session textarea height (${textareaBox844.height}px) must be <= 48px`
    ).toBeLessThanOrEqual(48);
    const fontSizePx = await textarea.evaluate((el) =>
      parseFloat(window.getComputedStyle(el).fontSize)
    );
    expect(
      fontSizePx,
      `Mobile session textarea fontSize (${fontSizePx}px) must be >= 16px`
    ).toBeGreaterThanOrEqual(16);
    await expectZeroHorizontalOverflow(page, "390×844 Coding Session (EN)");

    // =========================================================================
    // 3. Unified Config BottomSheet: Permission (full-access policy disabled),
    //    Plan toggle, Model, Reasoning Effort
    // =========================================================================
    await configTrigger.click();
    const configSheet = page.getByTestId("mobile-session-config-sheet");
    await expect(configSheet).toBeVisible();
    await expect(configSheet.getByTestId("permission-option-read-only")).toBeEnabled();
    await expect(configSheet.getByTestId("permission-option-default")).toBeEnabled();
    await expect(configSheet.getByTestId("permission-option-workspace-write")).toBeEnabled();
    await expect(configSheet.getByTestId("permission-option-full-access")).toBeDisabled();

    const planToggle = configSheet.getByTestId("composer-plan-toggle");
    await expect(planToggle).toBeVisible();
    await planToggle.click();
    await expect(planToggle).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(configSheet).toBeHidden();
    await expect(page.getByTestId("mobile-session-plan-badge")).toBeVisible();

    // =========================================================================
    // 4. `+` Actions BottomSheet: direct overlay <input type="file" accept="image/*">
    // =========================================================================
    await plusBtn.click();
    const actionsSheet = page.getByTestId("mobile-session-actions-sheet");
    await expect(actionsSheet).toBeVisible();
    const attachImgRow = actionsSheet.getByTestId("mobile-session-attach-image-label");
    await expect(attachImgRow).toBeVisible();
    const fileInput = actionsSheet.getByTestId("session-image-input");
    const fileInputMeta = await fileInput.evaluate((el) => ({
      tagName: el.tagName,
      type: (el as HTMLInputElement).type,
      accept: (el as HTMLInputElement).accept,
      ariaHidden: el.getAttribute("aria-hidden"),
      display: window.getComputedStyle(el).display,
    }));
    expect(fileInputMeta.tagName).toBe("INPUT");
    expect(fileInputMeta.type).toBe("file");
    expect(fileInputMeta.accept).toBe("image/*");
    expect(fileInputMeta.ariaHidden).toBeNull();
    expect(fileInputMeta.display).not.toBe("none");

    const sessionRowBox = await mustBox(attachImgRow, "mobile-session-attach-image-label (390×844)");
    const sessionInputBox = await mustBox(fileInput, "session-image-input overlay (390×844)");
    expect(Math.abs(sessionInputBox.width - sessionRowBox.width)).toBeLessThanOrEqual(4);
    expect(Math.abs(sessionInputBox.height - sessionRowBox.height)).toBeLessThanOrEqual(4);

    await expect(actionsSheet.getByTestId("mobile-session-attach-file-btn")).toBeVisible();
    await expect(actionsSheet.getByTestId("mobile-session-slash-btn")).toBeVisible();

    let sessionChooserCount = 0;
    const countSessionChooser = () => {
      sessionChooserCount += 1;
    };
    page.on("filechooser", countSessionChooser);
    try {
      const [sessionChooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5_000 }),
        attachImgRow.click(),
      ]);
      // Rapid second tap while picker is pending must NOT spawn a duplicate chooser.
      await attachImgRow.click();
      await sessionChooser.setFiles({
        name: "mobile-session-direct.png",
        mimeType: "image/png",
        buffer: TINY_PNG_BUFFER,
      });
      await expect(page.getByTestId("composer-attachment-bar")).toBeVisible({ timeout: 10_000 });
      await expect(actionsSheet).toBeHidden({ timeout: 5_000 });
      expect(sessionChooserCount).toBe(1);
    } finally {
      page.off("filechooser", countSessionChooser);
    }

    await page
      .getByTestId("composer-attachment-bar")
      .getByRole("button", { name: /Remove mobile-session-direct\.png/i })
      .click();
    await expect(page.getByTestId("composer-attachment-bar")).toBeHidden();

    // =========================================================================
    // 5. 390×480 Keyboard-Open Budget: message list >= 48% (>= 230px)
    // =========================================================================
    await page.setViewportSize({ width: 390, height: 480 });
    await textarea.click();
    const timelineBox480 = await mustBox(timeline, "session-message-timeline (390×480 keyboard)");
    expect(
      timelineBox480.height,
      `390×480 Coding Session timeline (${timelineBox480.height}px) must be >= 230px (>= 48%)`
    ).toBeGreaterThanOrEqual(230);

    const textareaBox480 = await mustBox(textarea, "session textarea (390×480)");
    const submitBox480 = await mustBox(
      page.getByTestId("composer-submit-button"),
      "composer-submit-button (390×480)"
    );
    expect(textareaBox480.y + textareaBox480.height).toBeLessThanOrEqual(480);
    expect(submitBox480.y + submitBox480.height).toBeLessThanOrEqual(480);
    await expectZeroHorizontalOverflow(page, "390×480 Coding Session keyboard (EN)");

    // =========================================================================
    // 6. Bilingual EN & zh-CN zero raw keys + 0 pageerror
    // =========================================================================
    const bodyTextEn = await page.locator("body").innerText();
    expect(bodyTextEn).not.toContain("chat.controls.mobile");
    expect(bodyTextEn).not.toContain("chat.composer.mobile");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    const zhConfigTrigger = page.getByTestId("mobile-session-config-trigger");
    const navWorkspace = page.getByTestId("mobile-nav-workspace");
    // Avoid reload hydration TOCTOU: mobile-nav-workspace may render momentarily
    // before the active coding session auto-restores and unmounts bottom nav.
    await expect(async () => {
      if (await zhConfigTrigger.isVisible().catch(() => false)) {
        return;
      }
      if (await navWorkspace.isVisible().catch(() => false)) {
        await navWorkspace.click({ timeout: 2_000 }).catch(() => {});
        const expandRepoZh = page
          .getByRole("button", { name: /Expand demo-repo|展开 demo-repo/i })
          .first();
        if (await expandRepoZh.isVisible().catch(() => false)) {
          await expandRepoZh.click({ timeout: 2_000 }).catch(() => {});
        }
        const sessionItem = page
          .getByText("Phase 2 mobile coding session space budget baseline")
          .first();
        if (await sessionItem.isVisible().catch(() => false)) {
          await sessionItem.click({ timeout: 2_000 }).catch(() => {});
        }
      }
      await expect(zhConfigTrigger).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 25_000, intervals: [250, 500, 1000] });

    await expect(zhConfigTrigger).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("mobile-session-plus-btn")).toBeVisible();
    await expectZeroHorizontalOverflow(page, "390×844 Coding Session (zh-CN)");
    const bodyTextZh = await page.locator("body").innerText();
    expect(bodyTextZh).not.toContain("chat.controls.mobile");
    expect(bodyTextZh).not.toContain("chat.composer.mobile");

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
  });

  test("Phase 3 mobile budget @ 375×667: full-screen 2-level Settings (>=75% detail body, 0px overlay), 10-member Roster (>=65% list, single Recruit CTA), Tasks (>=68% list, Filter sheet), EN/zh-CN zero raw keys", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(180_000);

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Ensure 10 coworkers exist for Roster stress verification
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();
    for (let idx = 1; idx <= 10; idx += 1) {
      const n = String(idx).padStart(2, "0");
      await ensureStressCoworker(page, {
        id: `sb-dev-${n}`,
        name: `Stress Dev ${n}`,
        title: idx === 1 ? "Lead Architect" : `Engineer ${n}`,
      });
    }

    // Switch to iPhone SE 375×667 viewport
    await page.setViewportSize({ width: 375, height: 667 });
    await page.reload();

    // =========================================================================
    // 1. Mobile Settings @ 375×667: full-screen (top === 0, height === 667),
    //    Index -> Detail (>= 75% / >= 500px body) -> Back to Index across 3 sections
    // =========================================================================
    // Wait for post-reload mobile shell hydration & retry click if initial hash/state sync absorbs it
    const settingsBtn = page.getByRole("button", { name: /^Settings$/i }).first();
    const settingsDialog = page.getByRole("dialog", { name: /^Settings$/i });
    await expect(settingsBtn).toBeVisible({ timeout: 15_000 });
    await expect(async () => {
      if (!(await settingsDialog.isVisible())) {
        await settingsBtn.click();
      }
      await expect(settingsDialog).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    const dialogBox = await mustBox(settingsDialog, "Settings dialog (375×667)");
    const shellBox = await mustBox(
      settingsDialog.getByTestId("settings-modal-shell"),
      "Settings modal shell (375×667)"
    );
    expect(dialogBox.y, "Mobile Settings dialog must start at top=0").toBeLessThanOrEqual(0.5);
    expect(dialogBox.height, "Mobile Settings dialog must fill full 667px height").toBeGreaterThanOrEqual(666);
    expect(shellBox.y, "Mobile Settings shell must have 0px top black overlay").toBeLessThanOrEqual(0.5);
    expect(shellBox.height, "Mobile Settings shell must fill full 667px height").toBeGreaterThanOrEqual(666);

    const indexList = settingsDialog.getByTestId("mobile-settings-index");
    await expect(indexList).toBeVisible();
    await expectZeroHorizontalOverflow(page, "375×667 Mobile Settings Index (EN)");

    const sectionChecks: Array<{ tabName: string; bodyTestId: string }> = [
      { tabName: "Machine & Skills", bodyTestId: "machine-skills-body" },
      { tabName: "Accounts", bodyTestId: "accounts-settings-body" },
      { tabName: "System Updates", bodyTestId: "system-updates-body" },
    ];

    for (const check of sectionChecks) {
      await indexList.getByRole("tab", { name: check.tabName }).click();
      await expect(settingsDialog.getByTestId("mobile-settings-detail")).toBeVisible();
      const bodyBox = await mustBox(
        settingsDialog.getByTestId(check.bodyTestId),
        `${check.tabName} detail body (375×667)`
      );
      expect(
        bodyBox.height,
        `${check.tabName} detail body (${bodyBox.height}px) must be >= 500px (>= 75% of 667)`
      ).toBeGreaterThanOrEqual(500);
      await expectZeroHorizontalOverflow(page, `375×667 Settings ${check.tabName} (EN)`);

      await settingsDialog.getByTestId("mobile-settings-back-btn").click();
      await expect(indexList).toBeVisible();
    }

    await settingsDialog.getByRole("button", { name: /Close settings/i }).click();
    await expect(settingsDialog).toBeHidden();

    // =========================================================================
    // 2. Coworkers Roster (10-member stress @ 375×667):
    //    scrollable list >= 65% (>= 433px), visible Recruit CTA strictly === 1
    // =========================================================================
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();

    const rosterScroll = page.getByTestId("roster-list-scroll");
    const rosterScrollBox = await mustBox(rosterScroll, "roster-list-scroll (375×667)");
    expect(
      rosterScrollBox.height,
      `375×667 Roster list height (${rosterScrollBox.height}px) must be >= 433px (>= 65%)`
    ).toBeGreaterThanOrEqual(433);

    // Strictly 1 visible Recruit CTA on screen (no duplicate purple buttons)
    const visibleRecruitCount = await page
      .locator("button:visible")
      .filter({ hasText: /^Recruit( Coworker)?$|^招募(同事)?$/ })
      .count();
    expect(
      visibleRecruitCount,
      "Mobile Roster must render strictly 1 visible Recruit CTA button"
    ).toBe(1);
    await expect(page.getByTestId("roster-header-recruit-btn")).toHaveCount(0);

    // Open & close Roster Filter BottomSheet
    await page.getByTestId("mobile-roster-filter-btn").click();
    const rosterFilterSheet = page.getByTestId("mobile-roster-filter-sheet");
    await expect(rosterFilterSheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(rosterFilterSheet).toBeHidden();
    await expectZeroHorizontalOverflow(page, "375×667 10-member Roster (EN)");

    // =========================================================================
    // 3. Tasks View @ 375×667: list scroll >= 68% (>= 453px), compact 2-row bar,
    //    Filter BottomSheet, 0px horizontal overflow
    // =========================================================================
    await page.getByTestId("mobile-nav-tasks").click();
    const tasksHeader = page.getByTestId("mobile-tasks-header");
    const tasksHeaderBox = await mustBox(tasksHeader, "mobile-tasks-header (375×667)");
    expect(
      tasksHeaderBox.height,
      `mobile-tasks-header height (${tasksHeaderBox.height}px) must stay compact <= 82px`
    ).toBeLessThanOrEqual(82);

    const tasksMainPane = page.getByTestId("tasks-main-pane");
    const tasksPaneBox = await mustBox(tasksMainPane, "tasks-main-pane (375×667)");
    expect(
      tasksPaneBox.height,
      `375×667 Tasks list height (${tasksPaneBox.height}px) must be >= 453px (>= 68%)`
    ).toBeGreaterThanOrEqual(453);

    await page.getByTestId("mobile-tasks-filter-btn").click();
    const tasksFilterSheet = page.getByTestId("mobile-tasks-filter-sheet");
    await expect(tasksFilterSheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(tasksFilterSheet).toBeHidden();
    await expectZeroHorizontalOverflow(page, "375×667 Tasks View (EN)");

    // =========================================================================
    // 4. Bilingual EN & zh-CN zero raw keys + 0 pageerror
    // =========================================================================
    const bodyTextEn = await page.locator("body").innerText();
    expect(bodyTextEn).not.toContain("tasks.mobile.");
    expect(bodyTextEn).not.toContain("mobile.roster.");
    expect(bodyTextEn).not.toContain("settings.mobileSummary.");

    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.getByRole("button", { name: /^设置$/ }).first().click();
    const zhSettings = page.getByRole("dialog", { name: /^设置$/ });
    await expect(zhSettings.getByTestId("mobile-settings-index")).toBeVisible();
    const zhSettingsText = await zhSettings.innerText();
    expect(zhSettingsText).not.toContain("settings.mobileSummary.");
    await expectZeroHorizontalOverflow(page, "375×667 Mobile Settings Index (zh-CN)");
    await zhSettings.getByRole("button", { name: /关闭设置/i }).click();

    await page.getByTestId("mobile-nav-tasks").click();
    await expect(page.getByTestId("mobile-tasks-header")).toBeVisible();
    const zhTasksText = await page.locator("body").innerText();
    expect(zhTasksText).not.toContain("tasks.mobile.");
    await expectZeroHorizontalOverflow(page, "375×667 Tasks View (zh-CN)");

    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();
    await expect(page.getByTestId("mobile-roster-toolbar")).toBeVisible();
    const zhRosterText = await page.locator("body").innerText();
    expect(zhRosterText).not.toContain("mobile.roster.");
    await expectZeroHorizontalOverflow(page, "375×667 Roster View (zh-CN)");

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
  });
});
