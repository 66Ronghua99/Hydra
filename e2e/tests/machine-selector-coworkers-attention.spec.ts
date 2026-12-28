import crypto from "node:crypto";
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

async function createWorkroom(
  page: Page,
  opts: { title: string; goal: string; leadId: string },
): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const roomModal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(roomModal).toBeVisible();

  await roomModal.getByLabel("Workroom Title").fill(opts.title);
  await roomModal.getByLabel(/Goal/i).fill(opts.goal);

  await roomModal
    .getByTestId(`workroom-member-option-${opts.leadId}`)
    .getByRole("button")
    .first()
    .click();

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
  const sendBtn = page.getByRole("button", { name: "Send", exact: true });
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect(input).toHaveValue("");
}

test.describe("Issue #113: GlobalMachineSelector cross-machine CoWorkers attention", () => {
  test("hydrates non-active machine needs_owner_attention on fresh load and displays trigger dot + per-machine dropdown badge without switching machines", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    const origin = new URL(qaEnv.hubUrl).origin;
    const roomTitle = "Issue 113 Selector Attention Room";
    let disposableId: string | null = null;
    let roomCreated = false;

    try {
      await loginAndUnlock(page, qaEnv);
      await setMachineMode(page, "control");
      await openCoworkersView(page);

      // 1. Recruit a coworker and create a workroom on qaEnv.machineId that enters needs_owner_attention.
      await recruitCoworker(page, {
        id: "ms-attn-lead",
        name: "Selector Lead",
        title: "Room Lead",
      });
      await createWorkroom(page, {
        title: roomTitle,
        goal: "Verify cross-machine Coworkers attention hydration in GlobalMachineSelector.",
        leadId: "ms-attn-lead",
      });
      roomCreated = true;

      await page.getByRole("button", { name: "@ms-attn-lead", exact: true }).click();
      await sendFeedMessage(
        page,
        "Escalate for selector check [cw-send:@owner|escalation:BOSS_ATTENTION_113] [cw-idle]",
      );

      const escalationMsg = page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "Selector Lead" })
        .filter({ hasText: "BOSS_ATTENTION_113" });
      await expect(escalationMsg.first()).toBeVisible({ timeout: 25_000 });
      await expect(page.getByTestId("workroom-action-banner")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("workroom-acknowledge-btn")).toBeVisible();

      // 2. Enroll a second disposable machine against qaEnv.hubUrl so we can select it as active.
      const pairingResp = await page.request.post(`${qaEnv.hubUrl}/api/machines/pairing-token`, {
        headers: { Origin: origin },
      });
      expect(pairingResp.status()).toBe(200);
      const { token } = (await pairingResp.json()) as { token: string };

      const disposablePubKey = crypto.randomBytes(32).toString("base64");
      const enrollResp = await page.request.post(`${qaEnv.hubUrl}/api/machines/enroll`, {
        headers: { Origin: origin },
        data: {
          token,
          name: "Disposable Selector Target",
          os: "linux",
          machine_pubkey: disposablePubKey,
        },
      });
      expect(enrollResp.status()).toBe(200);
      const enrolled = (await enrollResp.json()) as { machine_id: string };
      disposableId = enrolled.machine_id;
      expect(disposableId).toBeTruthy();

      // 3. Load the app completely fresh with the disposable machine selected as active
      //    so qaEnv.machineId is a non-active online machine without ever switching to it.
      await page.goto("about:blank");
      await page.goto(`${qaEnv.hubUrl}/#s=workspace&m=${encodeURIComponent(disposableId)}`, {
        waitUntil: "domcontentloaded",
      });

      const selectorTrigger = page.getByRole("button", { name: "Select active machine" }).first();
      await expect(selectorTrigger).toBeVisible({ timeout: 15_000 });
      await expect(selectorTrigger).toContainText("Disposable Selector Target");

      // 4. Assert collapsed trigger shows the amber attention dot + Coworkers attention accessible text.
      const triggerDot = selectorTrigger.getByTestId("other-machine-needs-you-dot");
      await expect(triggerDot).toBeVisible({ timeout: 15_000 });
      await expect(triggerDot).toHaveAttribute(
        "title",
        /Coworkers workroom\(s\) need attention on other machine\(s\)/,
      );
      await expect(selectorTrigger).toContainText(
        /Coworkers workroom\(s\) need attention on other machine\(s\)/,
      );

      // 5. Open the dropdown and assert the per-machine Coworkers attention badge on qaEnv.machineId has count >= 1.
      await selectorTrigger.click();
      const menu = page.getByRole("menu", { name: "Machines" });
      await expect(menu).toBeVisible();

      const badge = menu.getByTestId(`machine-coworkers-needs-boss-${qaEnv.machineId}`);
      await expect(badge).toBeVisible();
      await expect(badge).toHaveAttribute(
        "aria-label",
        /Coworkers workroom\(s\) need attention/,
      );
      const countText = ((await badge.textContent()) ?? "").trim();
      const count = Number.parseInt(countText, 10);
      expect(count).toBeGreaterThanOrEqual(1);

      await expect(menu.getByTestId(`machine-coworkers-needs-boss-${disposableId}`)).toBeHidden();
    } finally {
      // Clean up disposable machine and acknowledge the workroom so shared QA worker state stays clean.
      if (disposableId) {
        await page.request
          .delete(`${qaEnv.hubUrl}/api/machines/${encodeURIComponent(disposableId)}`, {
            headers: { Origin: origin },
          })
          .catch(() => {});
      }

      if (roomCreated) {
        try {
          await page.goto("about:blank");
          await page.goto(`${qaEnv.hubUrl}/#s=coworkers&m=${encodeURIComponent(qaEnv.machineId)}`, {
            waitUntil: "domcontentloaded",
          });
          await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });

          // Ensure vault is unlocked if needed before clicking Acknowledge.
          const unlockBtn = page.getByRole("button", {
            name: /^(Unlock Key|Unlock Signing Key)$/i,
          });
          if (await unlockBtn.isVisible().catch(() => false)) {
            await unlockBtn.click();
            const dialog = page.getByRole("dialog", { name: "Unlock Control Signing Key" });
            if (await dialog.isVisible().catch(() => false)) {
              await dialog.getByPlaceholder("Vault Passphrase").fill(qaEnv.vaultPassphrase);
              await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
              await expect(dialog).toBeHidden();
            }
          }

          const roomBtn = page.getByRole("button", { name: new RegExp(roomTitle) }).first();
          if (await roomBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
            await roomBtn.click();
            const ackBtn = page.getByTestId("workroom-acknowledge-btn");
            if (await ackBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
              await ackBtn.click();
              await expect(ackBtn).toBeHidden({ timeout: 10_000 });
            }
          }
        } catch {
          // Best-effort cleanup
        }
      }
    }
  });
});
