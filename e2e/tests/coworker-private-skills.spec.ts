import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitQuickCoworker(page: Page, id: string, name: string): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(id);
  await dialog.getByLabel("Title", { exact: true }).fill("Release Engineer");
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("workspace-write");
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill("# Release Engineer\nMaintain private skills cleanly.");
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
}

test.describe("Coworker Private Skills & Ephemeral Setup Chat E2E", () => {
  test("manages private skills, runs 1v1 Setup Chat with fake-acp & approval card, destroys cleanly without Inbox pollution, and adapts to zh-CN + 390x844", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    const coworkerId = "skills-dev";
    await recruitQuickCoworker(page, coworkerId, "SkillsDev");

    // Seed a real private skill + helper script inside this coworker's isolated skills/ dir
    const skillDir = path.join(
      qaEnv.agentConfigDir,
      "coworkers",
      coworkerId,
      "skills",
      "deploy-checklist"
    );
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Deploy Checklist",
        "description: Verify release invariants before shipping.",
        "---",
        "",
        "# Deploy Checklist",
        "",
        "Always check `HYDRA_PRIVATE_SKILL_SENTINEL` before cutover.",
        "",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(skillDir, "scripts", "verify.sh"),
      "#!/bin/sh\necho HYDRA_HELPER_SCRIPT_OK\n",
      "utf8"
    );

    // Reload to verify Roster private_skill_count badge picks up the seeded skill
    await page.reload();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-roster").click();

    const skillsBadge = page.getByTestId(`coworker-private-skills-badge-${coworkerId}`);
    await expect(skillsBadge).toBeVisible({ timeout: 15_000 });
    await expect(skillsBadge).toContainText("1 skill");
    await skillsBadge.click();

    // 1. Skills tab: browse SKILL.md + helper file preview
    await expect(page.getByTestId("coworker-skills-tab")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("coworker-skill-item-deploy-checklist")).toBeVisible();
    await expect(page.getByTestId("coworker-skill-preview")).toContainText(
      "HYDRA_PRIVATE_SKILL_SENTINEL",
      { timeout: 15_000 }
    );

    await page.getByTestId("coworker-skill-file-btn-scripts/verify.sh").click();
    await expect(page.getByTestId("coworker-skill-preview")).toContainText(
      "HYDRA_HELPER_SCRIPT_OK",
      { timeout: 15_000 }
    );

    // 2. Uninstall private skill via ConfirmActionModal -> lands in empty state -> jump to Setup Chat
    await page.getByTestId("coworker-skill-delete-deploy-checklist").click();
    const confirmDialog = page.getByTestId("confirm-action-dialog");
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByTestId("confirm-action-confirm-btn").click();
    await expect(confirmDialog).toBeHidden();

    await expect(page.getByTestId("coworker-skills-empty")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("coworker-skills-open-setup-btn").click();
    await expect(page.getByTestId("coworker-setup-chat-panel")).toBeVisible();

    // 3. Start ephemeral 1v1 Setup Chat and verify real fake-acp reply (accounts for first-turn Setup Bootstrap prefix)
    const seed = "SETUP_CHAT_E2E_SEED [delay:20]";
    const input = page.getByTestId("setup-chat-input");
    await input.fill(seed);
    await page.getByTestId("setup-chat-send-btn").click();

    await expect(page.getByTestId("setup-chat-messages")).toContainText(
      /FAKE_ACP_REPLY:[\s\S]*SETUP_CHAT_E2E_SEED/,
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("setup-chat-status-badge")).toContainText("Idle", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("profile-setup-active-dot")).toBeVisible();

    // 4. Trigger permission approval card via [need-approval] and click Allow once
    await input.fill("[need-approval]");
    await page.getByTestId("setup-chat-send-btn").click();

    const approvalCard = page.getByTestId("setup-chat-interaction-card");
    await expect(approvalCard).toBeVisible({ timeout: 20_000 });
    await expect(approvalCard).toContainText("Run QA verification command");
    await approvalCard.getByRole("button", { name: /Allow once/i }).click();

    await expect(page.getByTestId("setup-chat-messages")).toContainText(
      /APPROVAL_RESULT:.*allow_once/,
      { timeout: 20_000 }
    );
    await expect(approvalCard).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId("setup-chat-status-badge")).toContainText("Idle", {
      timeout: 15_000,
    });

    // 5. End & Destroy ephemeral Setup Chat process
    await page.getByTestId("setup-chat-destroy-btn").click();
    await expect(page.getByTestId("setup-chat-empty")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("profile-setup-active-dot")).toBeHidden();

    // Close drawer and verify ZERO pollution in main Inbox / Sessions
    await page.getByRole("button", { name: "Close coworker drawer" }).click();
    const inboxNav = page.getByRole("button", { name: /Inbox|收件箱/i }).first();
    if (await inboxNav.isVisible().catch(() => false)) {
      await inboxNav.click();
      await expect(page.locator("body")).not.toContainText("SETUP_CHAT_E2E_SEED");
    }

    // 6. Switch to zh-CN + 390x844 mobile viewport -> verify localization & zero horizontal overflow
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);

    const rosterTab = page.getByTestId("coworkers-tab-roster");
    await expect(rosterTab).toBeVisible({ timeout: 15_000 });
    await rosterTab.click();

    await page.getByTestId(`coworker-setup-chat-btn-${coworkerId}`).click();
    await expect(page.getByTestId("coworker-profile-tabs")).toContainText("私有 Skills");
    await expect(page.getByTestId("coworker-profile-tabs")).toContainText("临时调教");
    await expect(page.getByTestId("coworker-setup-chat-panel")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("setupChat.emptyTitle");

    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
  });
});
