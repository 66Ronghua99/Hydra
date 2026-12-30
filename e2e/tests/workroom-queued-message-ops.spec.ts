import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitCoworker(
  page: Page,
  opts: { id: string; name: string; title: string },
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
    .fill(`# ${opts.name}\nRespond concisely.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

async function createRoomWithLead(
  page: Page,
  opts: { title: string; leadId: string },
): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const roomModal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(roomModal).toBeVisible();

  await roomModal.getByLabel("Workroom Title").fill(opts.title);
  await roomModal.getByLabel(/Goal/i).fill("Verify queued message edit, withdraw, and interrupt controls.");

  await roomModal.getByTestId(`workroom-member-option-${opts.leadId}`).getByRole("button").first().click();

  const leadBtn = roomModal
    .getByTestId(`workroom-member-option-${opts.leadId}`)
    .getByRole("button", { name: /Lead/i });
  if (await leadBtn.isVisible().catch(() => false)) {
    const txt = ((await leadBtn.textContent()) ?? "").trim();
    if (txt === "Set Lead") {
      await leadBtn.click();
    }
  }

  await roomModal.getByRole("button", { name: "Mount Directory" }).click();
  await expect(roomModal.getByRole("button", { name: /^demo-repo(?:\s+git)?$/i })).toBeVisible();
  await roomModal.getByRole("button", { name: "Select", exact: true }).first().click();

  await roomModal.getByRole("button", { name: "Create Workroom" }).click();
  await expect(roomModal).toBeHidden();
  await expect(page.getByLabel("Workroom message input")).toBeVisible();
}

async function sendFeedMessage(page: Page, text: string): Promise<void> {
  const input = page.getByLabel("Workroom message input");
  await expect(input).toBeVisible();
  await input.fill(text);
  const sendBtn = page.getByTestId("feed-send-btn");
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect(input).toHaveValue("");
}

test.describe("Workroom Queued Message Controls E2E", () => {
  test("supports queued dock display, in-place edit persistence, draft-safe withdraw, confirmed interrupt-and-send, and post-delivery cleanup", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitCoworker(page, {
      id: "professor",
      name: "Professor",
      title: "Room Lead",
    });

    await createRoomWithLead(page, {
      title: "Queued Controls Room",
      leadId: "professor",
    });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail).toBeVisible();

    // Dock must occupy zero space when nothing is queued.
    await expect(page.getByTestId("workroom-queued-dock")).toBeHidden();

    // 1. Start a hung turn so @professor stays deterministically running.
    await sendFeedMessage(page, "@professor hold turn open [hang-ignore-cancel]");
    await expect(rightRail.getByTestId("rail-member-professor")).toContainText("running", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("workroom-queued-dock")).toBeHidden();

    // 2. Send queued message A -> dock appears above composer + card shows quick edit/withdraw.
    await sendFeedMessage(
      page,
      "@professor ORIGINAL_QUEUED_A [cw-send:@owner:SHOULD_NOT_SEE_ORIGINAL]",
    );
    const dock = page.getByTestId("workroom-queued-dock");
    await expect(dock).toBeVisible();
    const itemA = dock.locator('[data-testid^="workroom-queued-item-"]').first();
    await expect(itemA).toBeVisible();
    await expect(itemA).toContainText("ORIGINAL_QUEUED_A");

    const itemATestId = (await itemA.getAttribute("data-testid")) ?? "";
    const msgAId = itemATestId.replace("workroom-queued-item-", "");
    expect(Number(msgAId)).toBeGreaterThan(0);

    await expect(page.getByTestId(`msg-card-edit-${msgAId}`)).toBeVisible();
    await expect(page.getByTestId(`msg-card-withdraw-${msgAId}`)).toBeVisible();

    // 3. Edit message A in place via dock inline editor and verify persistence across reload.
    await page.getByTestId(`workroom-queued-edit-${msgAId}`).click();
    const editInput = page.getByTestId(`workroom-queued-edit-input-${msgAId}`);
    await expect(editInput).toBeVisible();
    await editInput.fill("@professor EDITED_QUEUED_A [cw-send:@owner:EDITED_DELIVERED_OK]");
    await page.getByTestId(`workroom-queued-edit-save-${msgAId}`).click();

    await expect(editInput).toBeHidden();
    await expect(itemA).toContainText("EDITED_QUEUED_A");
    await expect(page.getByTestId(`workroom-message-${msgAId}`)).toContainText("EDITED_QUEUED_A");
    await expect(page.getByTestId(`msg-edited-badge-${msgAId}`)).toBeVisible();

    // Reload browser and confirm persisted edit in SQLite survives reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByText("Queued Controls Room").first().click();
    await expect(page.getByTestId("workroom-queued-dock")).toBeVisible();
    await expect(page.getByTestId(`workroom-queued-item-${msgAId}`)).toContainText("EDITED_QUEUED_A");
    await expect(page.getByTestId(`workroom-message-${msgAId}`)).toContainText("EDITED_QUEUED_A");
    await expect(page.getByTestId(`msg-edited-badge-${msgAId}`)).toBeVisible();

    // 4. Withdraw message B when composer is empty -> auto-refills composer + notice.
    await sendFeedMessage(page, "@professor WITHDRAW_EMPTY_REFILL_TEXT");
    const itemB = page
      .getByTestId("workroom-queued-dock")
      .locator('[data-testid^="workroom-queued-item-"]')
      .filter({ hasText: "WITHDRAW_EMPTY_REFILL_TEXT" });
    await expect(itemB).toBeVisible();
    const msgBId = ((await itemB.getAttribute("data-testid")) ?? "").replace(
      "workroom-queued-item-",
      "",
    );

    // 4a. Mobile 390x844 regression check: expanding inline edit on the 2nd queued item
    // must scroll the entire edit form (including Cancel / Save buttons) into the max-h-44 dock viewport.
    const originalViewport = page.viewportSize() ?? { width: 1440, height: 900 };
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("button", { name: /Coworkers/i })
      .click();
    await expect(page.getByTestId("mobile-workrooms-list")).toBeVisible();
    await page.getByTestId("mobile-workrooms-list").getByText("Queued Controls Room").first().click();
    await expect(page.getByTestId(`msg-card-edit-${msgBId}`)).toBeVisible();
    await page.getByTestId(`msg-card-edit-${msgBId}`).click();
    const editFormB = page.getByTestId(`workroom-queued-edit-form-${msgBId}`);
    const cancelBtnB = page.getByTestId(`workroom-queued-edit-cancel-${msgBId}`);
    const saveBtnB = page.getByTestId(`workroom-queued-edit-save-${msgBId}`);
    await expect(editFormB).toBeVisible();
    await expect(saveBtnB).toBeVisible();
    await expect(cancelBtnB).toBeVisible();

    await expect
      .poll(async () => {
        const listBox = await page.getByTestId("workroom-queued-list").boundingBox();
        const saveBox = await saveBtnB.boundingBox();
        const cancelBox = await cancelBtnB.boundingBox();
        if (!listBox || !saveBox || !cancelBox) return false;
        return (
          saveBox.y >= listBox.y - 1 &&
          saveBox.y + saveBox.height <= listBox.y + listBox.height + 1 &&
          cancelBox.y >= listBox.y - 1 &&
          cancelBox.y + cancelBox.height <= listBox.y + listBox.height + 1 &&
          saveBox.height >= 30 &&
          cancelBox.height >= 30
        );
      })
      .toBe(true);

    await cancelBtnB.click();
    await expect(editFormB).toBeHidden();
    await page.setViewportSize(originalViewport);
    await openCoworkersView(page);

    const feedInput = page.getByLabel("Workroom message input");
    await expect(feedInput).toHaveValue("");
    await page.getByTestId(`workroom-queued-withdraw-${msgBId}`).click();

    await expect(page.getByTestId(`workroom-queued-item-${msgBId}`)).toBeHidden();
    await expect(page.getByTestId(`workroom-message-${msgBId}`)).toBeHidden();
    await expect(feedInput).toHaveValue("@professor WITHDRAW_EMPTY_REFILL_TEXT");
    await expect(page.getByTestId("workroom-withdraw-notice")).toContainText(
      /Withdrawn and returned to input/i,
    );

    // 5. Withdraw message C while composer ALREADY has unsent draft -> preserve draft + one-click load!
    await feedInput.fill("");
    await sendFeedMessage(page, "@professor WITHDRAW_PRESERVE_DRAFT_TEXT");
    const itemC = page
      .getByTestId("workroom-queued-dock")
      .locator('[data-testid^="workroom-queued-item-"]')
      .filter({ hasText: "WITHDRAW_PRESERVE_DRAFT_TEXT" });
    await expect(itemC).toBeVisible();
    const msgCId = ((await itemC.getAttribute("data-testid")) ?? "").replace(
      "workroom-queued-item-",
      "",
    );

    await feedInput.fill("Keep my unsent draft intact");
    await page.getByTestId(`workroom-queued-withdraw-${msgCId}`).click();

    await expect(page.getByTestId(`workroom-queued-item-${msgCId}`)).toBeHidden();
    await expect(page.getByTestId(`workroom-message-${msgCId}`)).toBeHidden();
    await expect(feedInput).toHaveValue("Keep my unsent draft intact");
    const loadBtn = page.getByTestId("workroom-withdraw-load-btn");
    await expect(loadBtn).toBeVisible();
    await loadBtn.click();
    await expect(feedInput).toHaveValue("@professor WITHDRAW_PRESERVE_DRAFT_TEXT");
    await feedInput.fill("");

    // 6. Interrupt & Send on edited message A: cancel first, then confirm!
    await page.getByTestId(`workroom-queued-interrupt-${msgAId}`).click();
    const confirmModal = page.getByTestId("confirm-action-dialog");
    await expect(confirmModal).toBeVisible();
    await expect(confirmModal).toContainText("@professor");

    await confirmModal.getByRole("button", { name: "Cancel" }).click();
    await expect(confirmModal).toBeHidden();
    await expect(page.getByTestId(`workroom-queued-item-${msgAId}`)).toBeVisible();

    await page.getByTestId(`workroom-queued-interrupt-${msgAId}`).click();
    await expect(confirmModal).toBeVisible();
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(confirmModal).toBeHidden();

    // Verify @professor aborts hung turn and delivers the EDITED message A!
    const editedReply = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "Professor" })
      .filter({ hasText: "EDITED_DELIVERED_OK" });
    await expect(editedReply.first()).toBeVisible({ timeout: 25_000 });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({
        hasText: "SHOULD_NOT_SEE_ORIGINAL",
      }),
    ).toHaveCount(0);

    // 7. Once delivered, dock hides and message card Edit/Withdraw buttons disappear!
    await expect(page.getByTestId("workroom-queued-dock")).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId(`msg-card-edit-${msgAId}`)).toBeHidden();
    await expect(page.getByTestId(`msg-card-withdraw-${msgAId}`)).toBeHidden();
    await expect(page.getByTestId(`msg-delivery-status-${msgAId}`)).toContainText("Delivered");
    await expect(rightRail.getByTestId("rail-member-professor")).toContainText("idle", {
      timeout: 20_000,
    });
  });
});
