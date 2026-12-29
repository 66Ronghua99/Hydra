import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers|Co-Workers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

test.describe("Coworker Global vs Project-Local Scope E2E", () => {
  test("creates Project-Local coworker in demo-repo, persists discovery across reload, trusts explicitly, mounts bound project with one click in New Workroom, and adapts to zh-CN + 390x844 mobile", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    const demoRepoName = path.basename(qaEnv.repoDir);

    // 1. Open Recruit Coworker -> switch to Project-Local -> browse to demo-repo -> Custom Form
    await page.getByTestId("coworkers-tab-roster").click();
    await page.getByTestId("btn-recruit-coworker").click();

    const recruitDialog = page.getByRole("dialog", { name: "Recruit Coworker" });
    await expect(recruitDialog).toBeVisible();

    await recruitDialog.getByTestId("recruit-scope-project-btn").click();
    // AI Draft tab must show untrusted notice and NEVER render auto_trust checkbox
    await expect(recruitDialog.getByTestId("recruit-ai-untrusted-notice")).toBeVisible();
    await expect(recruitDialog.getByTestId("recruit-auto-trust-checkbox")).toHaveCount(0);

    // Select demo-repo via quick-select dropdown if already known, else Browse DirectoryPicker
    const projectSelect = recruitDialog.getByTestId("recruit-scope-project-select");
    const hasDemoOption = await projectSelect
      .locator(`option[value="${qaEnv.repoDir}"]`)
      .count();
    if (hasDemoOption > 0) {
      await projectSelect.selectOption(qaEnv.repoDir);
    } else {
      await recruitDialog.getByTestId("recruit-scope-browse-btn").click();
      const picker = recruitDialog.getByTestId("recruit-scope-dir-picker");
      await expect(picker).toBeVisible();
      const demoDirBtn = picker.getByRole("button", { name: new RegExp(demoRepoName, "i") }).first();
      await expect(demoDirBtn).toBeVisible({ timeout: 10_000 });
      await demoDirBtn.click();
      await expect(picker).toContainText(demoRepoName);
      const useThisBtn = picker.getByRole("button", {
        name: /Use This Folder|Use This Directory|使用此目录|选择当前目录/i,
      });
      await expect(useThisBtn).toBeVisible();
      await useThisBtn.click();
    }

    await expect(recruitDialog.getByTestId("recruit-scope-path-preview")).toContainText(
      ".hydra/coworkers"
    );

    // Switch to Custom Form -> selected Project-Local scope must be preserved!
    await recruitDialog.getByRole("button", { name: "Custom Form" }).click();
    await expect(recruitDialog.getByTestId("recruit-scope-path-preview")).toContainText(
      demoRepoName
    );
    // auto_trust checkbox MUST default to unchecked (false)
    const autoTrustCheckbox = recruitDialog.getByTestId("recruit-auto-trust-checkbox");
    await expect(autoTrustCheckbox).toBeVisible();
    await expect(autoTrustCheckbox).not.toBeChecked();

    await recruitDialog.getByLabel("Name", { exact: true }).fill("Repo Guardian");
    await recruitDialog.getByLabel("Slug ID", { exact: true }).fill("repo-guardian");
    await recruitDialog.getByLabel("Title", { exact: true }).fill("Repo Auditor");
    await recruitDialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
    await recruitDialog
      .getByRole("combobox", { name: "CLI Permission" })
      .selectOption("workspace-write");
    await recruitDialog
      .getByRole("textbox", { name: "SOUL.md content" })
      .fill("# Repo Guardian\nGuard project invariants.");

    await recruitDialog.getByTestId("recruit-custom-submit-btn").click();
    await expect(recruitDialog).toBeHidden();

    // Close auto-opened profile drawer if open
    const closeDrawerBtn = page.getByRole("button", { name: "Close coworker drawer" });
    if (await closeDrawerBtn.isVisible().catch(() => false)) {
      await closeDrawerBtn.click();
      await expect(closeDrawerBtn).toBeHidden();
    }

    // 2. Reload page -> verify auto-discovery preserves Project-Local coworker!
    await page.reload();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();
    await page.getByTestId("roster-scope-tab-repo").click();
    await expect(page.getByTestId("roster-project-filter-bar")).toBeVisible();
    const guardianCard = page.getByTestId("coworker-card-repo-guardian");
    await expect(guardianCard).toBeVisible();
    await expect(guardianCard).toContainText("Needs Trust");

    // 3. Open Profile Drawer -> verify Scope Card + full path -> explicitly Trust
    await guardianCard.getByText("Repo Guardian").click();
    await expect(page.getByTestId("coworker-profile-scope-card")).toBeVisible();
    await expect(page.getByTestId("profile-scope-full-path")).toContainText(
      `.hydra/coworkers/repo-guardian`
    );
    const trustBtn = page.getByRole("button", { name: "Trust Coworker" });
    await expect(trustBtn).toBeVisible();
    await trustBtn.click();
    await expect(page.getByTestId("profile-scope-trust-badge")).toContainText("Trusted");
    await page.getByRole("button", { name: "Close coworker drawer" }).click();

    // 4. Open New Workroom -> select trusted Project-Local coworker -> one-click Mount bound project
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const wrModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(wrModal).toBeVisible();

    await wrModal.getByTestId("workroom-member-option-repo-guardian").getByText("Repo Guardian").click();
    const mountBanner = wrModal.getByTestId("workroom-mount-bound-projects-banner");
    await expect(mountBanner).toBeVisible();
    await mountBanner.getByTestId("mount-bound-scope-btn-0").click();
    await expect(mountBanner).toBeHidden();
    await expect(wrModal.locator('[data-testid^="workspace-mount-"]').first()).toContainText(
      demoRepoName
    );
    await wrModal.getByRole("button", { name: "Close new workroom modal" }).click();
    await expect(wrModal).toBeHidden();

    // 5. Switch to zh-CN and verify localized terminology + 390x844 mobile zero horizontal overflow
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();
    await page.getByTestId("mobile-roster-filter-btn").click();
    await expect(page.getByTestId("mobile-roster-filter-sheet")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("roster-scope-tab-repo")).toContainText("项目专属");
    await expect(page.locator("body")).not.toContainText("scope.selectorTitle");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("mobile-roster-filter-sheet")).toBeHidden({ timeout: 10_000 });

    await page.getByTestId("btn-recruit-coworker").click();
    await expect(page.getByTestId("recruit-scope-selector")).toBeVisible();
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(mobileOverflow).toBe(false);
  });
});
