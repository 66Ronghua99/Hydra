import {
  createAgySession,
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";
import type { Locator, Page } from "@playwright/test";

const DESKTOP_VIEWPORT = { width: 1280, height: 860 };

async function getPaneTabIds(page: Page, pane: "primary" | "secondary"): Promise<string[]> {
  return page
    .locator(`section[data-pane="${pane}"] [role="tablist"] [role="tab"]`)
    .evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-id") ?? ""));
}

/**
 * Performs an HTML5 drag-and-drop between two locators using real mouse steps,
 * matching how Chromium and macOS WebKit/WKWebView dispatch dragstart -> dragover -> drop.
 */
async function dragTabToTarget(
  page: Page,
  source: Locator,
  target: Locator,
  targetOffsetRatioX = 0.85,
  targetOffsetRatioY = 0.5,
): Promise<void> {
  const srcBox = await source.boundingBox();
  const dstBox = await target.boundingBox();
  expect(srcBox, "drag source must be visible").not.toBeNull();
  expect(dstBox, "drag target must be visible").not.toBeNull();

  const startX = srcBox!.x + srcBox!.width * 0.4;
  const startY = srcBox!.y + srcBox!.height * 0.5;
  const endX = dstBox!.x + dstBox!.width * targetOffsetRatioX;
  const endY = dstBox!.y + dstBox!.height * targetOffsetRatioY;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 12, startY, { steps: 3 });
  await page.mouse.move(endX, endY, { steps: 10 });
  await page.mouse.up();
}

test.describe("Desktop Workbench Tab Drag Reorder & Split-Pane Drop (Chromium + WebKit)", () => {
  test.use({ viewport: DESKTOP_VIEWPORT });

  test("reorders tabs within the primary pane and splits a dragged tab into the secondary pane", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const prompt = "Workbench tab drag verification prompt [delay:20]";
    await createAgySession(page, qaEnv.repoDir, prompt);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${prompt}`)).toBeVisible({ timeout: 20_000 });
    await waitForTurnIdle(page);

    // Open a Project tab so the primary pane has at least 3 tabs (Inbox, Session, Project).
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions sidebar" });
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: /^demo-repo/i }).first().click();

    await expect
      .poll(async () => (await getPaneTabIds(page, "primary")).length, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3);

    const initialIds = await getPaneTabIds(page, "primary");
    const firstTabId = initialIds[0]!;
    const lastTabId = initialIds[initialIds.length - 1]!;
    expect(firstTabId).not.toBe(lastTabId);

    const firstTab = page.locator(
      `section[data-pane="primary"] [role="tab"][data-tab-id="${firstTabId}"]`,
    );
    const lastTab = page.locator(
      `section[data-pane="primary"] [role="tab"][data-tab-id="${lastTabId}"]`,
    );

    // Verify pointer-draggable tab attributes are rendered cleanly.
    const dragAttrs = await firstTab.evaluate((el) => ({
      tabId: el.getAttribute("data-tab-id"),
      paneId: el.getAttribute("data-pane-id"),
    }));
    expect(dragAttrs.tabId).toBe(firstTabId);
    expect(dragAttrs.paneId).toBe("primary");

    // 1. Reorder: drag the first tab past the right half of the last tab.
    await dragTabToTarget(page, firstTab, lastTab, 0.85, 0.5);

    await expect
      .poll(async () => {
        const ids = await getPaneTabIds(page, "primary");
        return ids[ids.length - 1];
      }, { timeout: 10_000 })
      .toBe(firstTabId);

    // 2. Drag to split: drag the last tab onto the right split drop zone of the primary pane body.
    const primaryBody = page.locator('[data-pane-body="primary"]');
    const draggedSplitTab = page.locator(
      `section[data-pane="primary"] [role="tab"][data-tab-id="${firstTabId}"]`,
    );
    await dragTabToTarget(page, draggedSplitTab, primaryBody, 0.85, 0.5);

    await expect(page.locator('section[data-pane="secondary"]')).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => getPaneTabIds(page, "secondary"), { timeout: 10_000 })
      .toEqual([firstTabId]);
    const remainingPrimary = await getPaneTabIds(page, "primary");
    expect(remainingPrimary).not.toContain(firstTabId);

    // 3. Cross-pane drag back: drag the tab from secondary pane back onto the primary tablist.
    const secondaryTab = page.locator(
      `section[data-pane="secondary"] [role="tab"][data-tab-id="${firstTabId}"]`,
    );
    const primaryTablist = page.locator('[role="tablist"][data-pane-tablist="primary"]');
    await dragTabToTarget(page, secondaryTab, primaryTablist, 0.85, 0.5);

    await expect(page.locator('section[data-pane="secondary"]')).toHaveCount(0, { timeout: 10_000 });
    await expect
      .poll(async () => getPaneTabIds(page, "primary"), { timeout: 10_000 })
      .toContain(firstTabId);
  });
});
