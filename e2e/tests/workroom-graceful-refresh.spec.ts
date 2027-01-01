import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

function queryPendingCandidates(dbPath: string, coworkerId: string): string {
  if (!fs.existsSync(dbPath)) return "";
  return execFileSync(
    "sqlite3",
    [dbPath, `SELECT entry_md FROM coworker_memory_candidates WHERE coworker_id='${coworkerId}' AND status='pending';`],
    { encoding: "utf8" },
  );
}

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitCoworker(
  page: Page,
  opts: { id: string; name: string; title: string; soul: string },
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
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill(opts.soul);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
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

test.describe("Workroom Graceful Refresh, Refresh All, Force Reset & Memory Evolution", () => {
  test("Refresh All gracefully persists MEMORY.md + real handoff_summary, injects both into next session, exposes archived history, and Force Reset hard-resets immediately", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // 1. Recruit 2 agy coworkers (gr-lead, gr-dev).
    await recruitCoworker(page, {
      id: "gr-lead",
      name: "Grace Lead",
      title: "Room Lead",
      soul: "# Grace Lead\nCoordinate graceful context rotations and memory evolution.",
    });
    await recruitCoworker(page, {
      id: "gr-dev",
      name: "Grace Dev",
      title: "Full-Stack Engineer",
      soul: "# Grace Dev\nPersist durable lessons cleanly before context refresh.",
    });

    // 2. Create a Workroom with both members (no Lead auto-watchdog noise needed, keep gr-lead as Lead).
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();
    await roomModal.getByLabel("Workroom Title").fill("Graceful Refresh E2E Room");
    await roomModal
      .getByLabel(/Goal/i)
      .fill("Verify graceful two-phase refresh, Refresh All, Force Reset, and MEMORY.md evolution.");

    await roomModal.getByTestId("workroom-member-option-gr-lead").getByRole("button").first().click();
    await roomModal.getByTestId("workroom-member-option-gr-dev").getByRole("button").first().click();
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden();

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-gr-lead")).toBeVisible();
    await expect(rightRail.getByTestId("rail-member-gr-dev")).toBeVisible();

    // Right rail Members header & stage header must stay crisp single-row with no wrapping/collision.
    const membersHeader = rightRail.getByTestId("right-rail-members-header");
    const membersHeaderBox = await membersHeader.boundingBox();
    expect(membersHeaderBox).not.toBeNull();
    expect(membersHeaderBox!.height).toBeLessThanOrEqual(32);
    const railRefreshBtnBox = await rightRail.getByTestId("right-rail-refresh-all-btn").boundingBox();
    expect(railRefreshBtnBox).not.toBeNull();
    expect(railRefreshBtnBox!.height).toBeLessThanOrEqual(30);
    const inviteBtnBox = await rightRail.getByRole("button", { name: "Invite Coworker" }).boundingBox();
    expect(inviteBtnBox).not.toBeNull();
    expect(inviteBtnBox!.height).toBeLessThanOrEqual(30);

    const memberTabBox = await page.getByTestId("perspective-tab-member").boundingBox();
    const stageRefreshBox = await page.getByTestId("workroom-refresh-all-btn").boundingBox();
    expect(memberTabBox).not.toBeNull();
    expect(stageRefreshBox).not.toBeNull();
    expect(stageRefreshBox!.x - (memberTabBox!.x + memberTabBox!.width)).toBeGreaterThanOrEqual(6);

    // 3. Wake @gr-dev with an initial message so it has a live persistent session
    //    (leave @gr-lead unstarted to prove Refresh All skips unstarted members cleanly).
    await sendFeedMessage(
      page,
      "@gr-dev Kick off milestone 1 [cw-send:@owner:GR_DEV_MILESTONE_1_OK] [cw-idle]",
    );
    const m1Reply = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "Grace Dev" })
      .filter({ hasText: "GR_DEV_MILESTONE_1_OK" })
      .first();
    await expect(m1Reply).toBeVisible({ timeout: 25_000 });
    await expect(rightRail.getByTestId("rail-member-gr-dev")).toContainText("idle", {
      timeout: 20_000,
    });

    // Force Reset button appears on started @gr-dev, NOT on unstarted @gr-lead.
    await expect(rightRail.getByTestId("right-rail-force-reset-gr-dev")).toBeVisible();
    await expect(rightRail.getByTestId("right-rail-force-reset-gr-lead")).toHaveCount(0);

    // 4. Click top-bar Refresh All -> verify confirmation guard:
    //    (a) Cancel must send 0 refresh_workroom_all RPCs and NOT rotate session;
    //    (b) Confirm triggers Phase 1 wrap-up + rotation cleanly.
    const refreshAllBtn = page.getByTestId("workroom-refresh-all-btn");
    await expect(refreshAllBtn).toBeVisible();

    let refreshAllRpcCount = 0;
    const onRpcRequest = (req: import("@playwright/test").Request) => {
      if (req.method() === "POST" && req.url().includes("/rpc")) {
        const body = req.postData() ?? "";
        if (body.includes('"refresh_workroom_all"')) {
          refreshAllRpcCount += 1;
        }
      }
    };
    page.on("request", onRpcRequest);

    await refreshAllBtn.click();
    const confirmDialog = page.getByTestId("confirm-action-dialog");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toHaveAttribute("data-tone", "warning");
    await expect(confirmDialog).not.toContainText("workroom.confirm.");
    await page.getByTestId("confirm-action-cancel-btn").click();
    await expect(confirmDialog).toBeHidden();
    // Flush two browser animation frames and verify zero refresh_workroom_all RPC fired.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(refreshAllBtn).toBeEnabled();
    expect(refreshAllRpcCount).toBe(0);
    await expect(page.locator('[data-testid^="context-refresh-marker-"]')).toHaveCount(0);

    // Re-open Refresh All and confirm -> triggers real Phase 1 wrap-up and rotation.
    await page.getByTestId("room-feed-filter-all").click();
    await refreshAllBtn.click();
    await expect(confirmDialog).toBeVisible();
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(confirmDialog).toBeHidden();
    page.off("request", onRpcRequest);
    await expect.poll(() => refreshAllRpcCount, { timeout: 5_000 }).toBe(1);

    // Context Refresh marker appears in Feed with the REAL structured handoff summary (not hardcoded manual text).
    const refreshMarker = page.locator('[data-testid^="context-refresh-marker-"]').first();
    await expect(refreshMarker).toBeVisible({ timeout: 25_000 });
    await refreshMarker.locator("button").first().click();
    await expect(refreshMarker).toContainText(
      "Graceful handoff from @gr-dev: memory persisted and ready for next milestone.",
    );

    await expect(rightRail.getByTestId("rail-member-gr-dev")).toContainText("idle", {
      timeout: 20_000,
    });

    // Verify the clean wrap-up `memory append` entry was saved DIRECTLY to global MEMORY.md
    // (autonomous write with zero quarantine candidates) and is inherited seamlessly after Graceful Refresh!
    const devMemoryPath = path.join(qaEnv.agentConfigDir, "coworkers", "gr-dev", "MEMORY.md");
    await expect
      .poll(
        () => (fs.existsSync(devMemoryPath) ? fs.readFileSync(devMemoryPath, "utf8") : ""),
        { timeout: 10_000 },
      )
      .toContain("WRAPUP_MEMORY_FOR_gr-dev: durable preference persisted before rotation.");

    const coworkersDB = path.join(qaEnv.agentConfigDir, "coworkers.db");
    expect(queryPendingCandidates(coworkersDB, "gr-dev")).toBe("");

    // 5. Wake @gr-dev in a brand-new session and assert the fresh session's bootstrap preamble
    //    actually received BOTH the newly persisted MEMORY.md (inside data_only fence) AND the real handoff_summary!
    await sendFeedMessage(
      page,
      "@gr-dev Verify post-refresh bootstrap [cw-send:@owner:POST_REFRESH_CHECK {{BOOTSTRAP_CHECK}}] [cw-idle]",
    );
    const postRefreshReply = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "Grace Dev" })
      .filter({ hasText: "POST_REFRESH_CHECK" })
      .first();
    await expect(postRefreshReply).toBeVisible({ timeout: 25_000 });
    await expect(postRefreshReply).toContainText("has_wrapup_mem=true");
    await expect(postRefreshReply).toContainText("has_handoff=true");
    await expect(postRefreshReply).toContainText("has_data_fence=true");
    await expect(rightRail.getByTestId("rail-member-gr-dev")).toContainText("idle", {
      timeout: 20_000,
    });

    // 6. Inspect @gr-dev in Member Live View -> historical session dropdown exposes the archived pre-refresh session!
    await rightRail.getByTestId("rail-member-gr-dev").locator("button").first().click();
    await expect(page.getByTestId("coworkers-member-view")).toBeVisible();
    const historySelect = page.getByTestId("member-session-history-select");
    await expect(historySelect).toBeVisible({ timeout: 15_000 });
    const historyOptions = await historySelect.locator("option").allTextContents();
    expect(historyOptions.length).toBeGreaterThanOrEqual(2);

    // Switch back to Feed and test Force Reset escape hatch on @gr-dev (immediate hard reset while hung).
    await page.getByTestId("member-view-back-btn").click();
    await expect(page.getByLabel("Workroom message input")).toBeVisible();

    await sendFeedMessage(page, "@gr-dev Simulate stuck turn [hang-ignore-cancel]");
    await expect(rightRail.getByTestId("rail-member-gr-dev")).toContainText("running", {
      timeout: 15_000,
    });

    // Click Force Reset in Right Rail -> verify danger confirmation dialog & warning copy -> confirm to kill/reset!
    const forceResetBtn = rightRail.getByTestId("right-rail-force-reset-gr-dev");
    await expect(forceResetBtn).toBeVisible();
    await forceResetBtn.click();
    const forceDialog = page.getByTestId("confirm-action-dialog");
    await expect(forceDialog).toBeVisible();
    await expect(forceDialog).toHaveAttribute("data-tone", "danger");
    await expect(forceDialog).toContainText(/WITHOUT a graceful handoff/i);
    await expect(forceDialog).not.toContainText("workroom.confirm.");
    await page.getByTestId("confirm-action-confirm-btn").click();
    await expect(forceDialog).toBeHidden();

    await expect(rightRail.getByTestId("rail-member-gr-dev")).toContainText("idle", {
      timeout: 20_000,
    });
    // Force Reset button hides once session_id is cleared back to unstarted idle.
    await expect(forceResetBtn).toHaveCount(0);

    // At least 2 context_refresh markers now exist (1 from Graceful Refresh All + 1 from Force Reset).
    await expect(page.locator('[data-testid^="context-refresh-marker-"]')).toHaveCount(2, {
      timeout: 15_000,
    });

    // 7. Verify zh-CN localized confirmation copy (zero raw i18n keys) & Escape cancellation.
    const localeBtn = page.getByTestId("desktop-header-locale-toggle");
    if (await localeBtn.isVisible()) {
      await localeBtn.click();
      await page.getByTestId("workroom-refresh-all-btn").click();
      const zhDialog = page.getByTestId("confirm-action-dialog");
      await expect(zhDialog).toBeVisible();
      await expect(zhDialog).toContainText("确认刷新");
      await expect(zhDialog).not.toContainText("workroom.confirm.");
      await page.keyboard.press("Escape");
      await expect(zhDialog).toBeHidden();
      // Restore English locale for clean session state.
      await localeBtn.click();
    }
  });
});
