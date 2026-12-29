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

async function expectNoHorizontalOverflow(page: Page, context: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow detected during ${context}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  ).toBeLessThanOrEqual(metrics.innerWidth);
}

async function expectTooltipInsideViewport(page: Page, label: string): Promise<Locator> {
  const tooltip = page.getByRole("tooltip").first();
  await expect(tooltip, `${label}: tooltip should become visible`).toBeVisible({ timeout: 5_000 });

  // Must be rendered in document.body via portal so overflow-hidden/x-auto containers cannot clip it.
  const isBodyChild = await tooltip.evaluate((el) => el.parentElement === document.body);
  expect(isBodyChild, `${label}: tooltip must be portaled directly into document.body`).toBe(true);

  const box = await tooltip.boundingBox();
  expect(box, `${label}: tooltip must have a valid boundingBox`).not.toBeNull();
  expect(box!.x, `${label}: tooltip left edge must be >= 0`).toBeGreaterThanOrEqual(0);
  expect(box!.y, `${label}: tooltip top edge must be >= 0`).toBeGreaterThanOrEqual(0);
  expect(
    box!.x + box!.width,
    `${label}: tooltip right edge must stay within viewport (${DESKTOP_VIEWPORT.width}px)`,
  ).toBeLessThanOrEqual(DESKTOP_VIEWPORT.width);
  expect(
    box!.y + box!.height,
    `${label}: tooltip bottom edge must stay within viewport (${DESKTOP_VIEWPORT.height}px)`,
  ).toBeLessThanOrEqual(DESKTOP_VIEWPORT.height);

  await expectNoHorizontalOverflow(page, label);
  return tooltip;
}

async function dismissTooltipByEscape(page: Page, label: string): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("tooltip"),
    `${label}: tooltip must dismiss immediately on Escape`,
  ).toHaveCount(0);
  // Park mouse away from tab bar / buttons so subsequent hovers trigger cleanly.
  await page.mouse.move(640, 430);
}

test.describe("Issue #9: Rich Workbench Tab & Action Button Tooltips", () => {
  test.use({ viewport: DESKTOP_VIEWPORT });

  test("renders portaled rich hover cards on Session/Project/File/Diff tabs with machine status, context, and zh-CN i18n, and dismisses action button tooltips on Escape/click", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const prompt = "Issue 9 tooltip verification session prompt [delay:20]";
    await createAgySession(page, qaEnv.repoDir, prompt);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${prompt}`)).toBeVisible({ timeout: 20_000 });
    await waitForTurnIdle(page);

    // 1. Open Project tab from left sidebar so Project tab is present in tab bar.
    //    Match /^demo-repo/i so we click the project row button (not the "Expand demo-repo" chevron).
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions sidebar" });
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: /^demo-repo/i }).first().click();

    // 2. Open File Tree sidebar and open README.md in a File tab.
    await page.getByRole("button", { name: "Toggle File Tree sidebar" }).first().click();
    const fileTree = page.getByRole("complementary", { name: "Project File Tree" });
    await expect(fileTree).toBeVisible({ timeout: 15_000 });
    await fileTree.getByRole("button", { name: /README\.md/i }).first().click();

    // 3. Open Git Diff tab from File Tree sidebar.
    await fileTree.getByRole("button", { name: "Open Git Diff tab" }).click();

    // Verify all 4 machine-scoped tab kinds are open in the workbench.
    const sessionTab = page.locator('[role="tab"][data-tab-id^="session:"]').first();
    const projectTab = page.locator('[role="tab"][data-tab-id^="project:"]').first();
    const fileTab = page.locator('[role="tab"][data-tab-id^="file:"]').first();
    const diffTab = page.locator('[role="tab"][data-tab-id^="diff:"]').first();

    for (const [name, tab] of [
      ["session", sessionTab],
      ["project", projectTab],
      ["file", fileTab],
      ["diff", diffTab],
    ] as const) {
      await expect(tab, `${name} tab should be open`).toBeVisible();
      // Native browser title attribute must be absent so it cannot collide with rich <Tooltip>.
      expect(
        await tab.getAttribute("title"),
        `${name} tab must not carry a native title attribute`,
      ).toBeNull();
    }

    // 4. Hover Session tab -> rich card displays machine name, Online status, agent type, project path, drag hint.
    await sessionTab.hover();
    const sessionTooltip = await expectTooltipInsideViewport(page, "Session tab tooltip (EN)");
    await expect(sessionTooltip).toContainText(qaEnv.machineName);
    await expect(sessionTooltip).toContainText("Online");
    await expect(sessionTooltip).toContainText("agy");
    await expect(sessionTooltip).toContainText(qaEnv.repoDir);
    await expect(sessionTooltip).toContainText("Drag to reorder or move between panes");
    await dismissTooltipByEscape(page, "Session tab tooltip (EN)");

    // 5. Hover File tab -> rich card displays machine name, Online status, README.md file path, project path.
    await fileTab.hover();
    const fileTooltip = await expectTooltipInsideViewport(page, "File tab tooltip (EN)");
    await expect(fileTooltip).toContainText(qaEnv.machineName);
    await expect(fileTooltip).toContainText("Online");
    await expect(fileTooltip).toContainText("README.md");
    await expect(fileTooltip).toContainText(qaEnv.repoDir);
    await dismissTooltipByEscape(page, "File tab tooltip (EN)");

    // 6. Hover Diff tab -> rich card displays Diff title, machine name, Online status, project path.
    await diffTab.hover();
    const diffTooltip = await expectTooltipInsideViewport(page, "Diff tab tooltip (EN)");
    await expect(diffTooltip).toContainText("Diff: demo-repo");
    await expect(diffTooltip).toContainText(qaEnv.machineName);
    await expect(diffTooltip).toContainText("Online");
    await expect(diffTooltip).toContainText(qaEnv.repoDir);
    await dismissTooltipByEscape(page, "Diff tab tooltip (EN)");

    // 7. Hover Project tab -> rich card displays project title, machine name, Online status, project path.
    await projectTab.hover();
    const projectTooltip = await expectTooltipInsideViewport(page, "Project tab tooltip (EN)");
    await expect(projectTooltip).toContainText("demo-repo");
    await expect(projectTooltip).toContainText(qaEnv.machineName);
    await expect(projectTooltip).toContainText("Online");
    await expect(projectTooltip).toContainText(qaEnv.repoDir);
    await dismissTooltipByEscape(page, "Project tab tooltip (EN)");

    // 8. Switch machine mode to Read-Only and confirm tab tooltip reflects Read-Only status immediately.
    await setMachineMode(page, "readonly");
    await sessionTab.hover();
    const roTooltip = await expectTooltipInsideViewport(page, "Session tab tooltip (Read-Only)");
    await expect(roTooltip).toContainText(qaEnv.machineName);
    await expect(roTooltip).toContainText("Read-Only");
    await dismissTooltipByEscape(page, "Session tab tooltip (Read-Only)");
    await setMachineMode(page, "control");

    // 9. Focus Session tab and verify action button tooltips across TabBar, SessionChatHeader, and Composer.
    await sessionTab.click();
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    // 9A. WorkbenchPaneTabBar Split pane right button -> shows tooltip + shortcut, closes on Escape.
    const splitBtn = page.getByRole("button", { name: "Split pane right" }).first();
    expect(await splitBtn.getAttribute("title")).toBeNull();
    await splitBtn.hover();
    const splitTooltip = await expectTooltipInsideViewport(page, "Split pane right tooltip");
    await expect(splitTooltip).toContainText("Split pane right");
    await expect(splitTooltip).toContainText("⌘\\");
    await dismissTooltipByEscape(page, "Split pane right tooltip");

    // 9B. SessionChatHeader Files icon button -> shows tooltip, closes immediately on click.
    const headerFilesBtn = page.getByRole("button", { name: "Files", exact: true }).first();
    expect(await headerFilesBtn.getAttribute("title")).toBeNull();
    await headerFilesBtn.hover();
    const headerFilesTooltip = await expectTooltipInsideViewport(page, "SessionChatHeader Files tooltip");
    await expect(headerFilesTooltip).toContainText("Toggle Project File Tree");
    await headerFilesBtn.click();
    await expect(
      page.getByRole("tooltip"),
      "Action button tooltip must close immediately on click",
    ).toHaveCount(0);

    // 9C. Composer attach image button -> shows tooltip, closes on Escape.
    // Note: <input type="file" title=""> intentionally sets an empty title to suppress Chromium's native "No file chosen" hover tooltip.
    const attachImgBtn = page.getByRole("button", { name: "Attach image" }).first();
    expect((await attachImgBtn.getAttribute("title")) ?? "").toBe("");
    await attachImgBtn.hover();
    const attachImgTooltip = await expectTooltipInsideViewport(page, "Composer Attach image tooltip");
    await expect(attachImgTooltip).toContainText(/Attach image/i);
    await dismissTooltipByEscape(page, "Composer Attach image tooltip");

    // 10. Switch to zh-CN and verify localized rich tab tooltip & action button tooltip with zero raw i18n keys.
    await page.getByTestId("header-locale-toggle").click();
    await expect(page.getByTestId("header-locale-toggle")).toContainText("中");

    await sessionTab.hover();
    const zhTabTooltip = await expectTooltipInsideViewport(page, "Session tab tooltip (zh-CN)");
    await expect(zhTabTooltip).toContainText("主机");
    await expect(zhTabTooltip).toContainText(qaEnv.machineName);
    await expect(zhTabTooltip).toContainText("在线");
    await expect(zhTabTooltip).toContainText("拖拽排序或跨分屏移动");
    expect(await zhTabTooltip.innerText()).not.toMatch(/workbench\.tooltip\./);
    await dismissTooltipByEscape(page, "Session tab tooltip (zh-CN)");

    const zhSplitBtn = page.getByRole("button", { name: "向右分屏" }).first();
    await zhSplitBtn.hover();
    const zhSplitTooltip = await expectTooltipInsideViewport(page, "Split pane right tooltip (zh-CN)");
    await expect(zhSplitTooltip).toContainText("向右分屏");
    await dismissTooltipByEscape(page, "Split pane right tooltip (zh-CN)");

    // Switch back to EN cleanly.
    await page.getByTestId("header-locale-toggle").click();
    await expect(page.getByTestId("header-locale-toggle")).toContainText("EN");
    await expectNoHorizontalOverflow(page, "Final state");
  });
});
