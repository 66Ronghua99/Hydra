import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1440, height: 900 };

async function readMobileDepth(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const st = window.history.state as Record<string, unknown> | null;
    if (!st || typeof st.__hydraMobileDepth !== "number") return null;
    return st.__hydraMobileDepth;
  });
}

async function readHistoryLength(page: Page): Promise<number> {
  return page.evaluate(() => window.history.length);
}

async function readHashParam(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => {
    const raw = window.location.hash.replace(/^#/, "");
    return new URLSearchParams(raw).get(k);
  }, key);
}

async function ensureCoworker(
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
    .fill(`# ${opts.name}\nDeterministic E2E member for hierarchical mobile back navigation.`);
  await dialog.getByTestId("recruit-custom-submit-btn").click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  const closeDrawerBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeDrawerBtn.isVisible().catch(() => false)) {
    await closeDrawerBtn.click();
  }
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible({ timeout: 15_000 });
}

test.describe("Mobile Hierarchical Back Navigation (Native APP Back Stack)", () => {
  test("never jumps back across machines or tabs, pops Workroom/Drawer/Member/Settings/Session layers deterministically, mixes in-app back cleanly, and keeps desktop untouched", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(180_000);

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // Inject a synthetic offline peer machine into GET /api/machines so we can verify
    // real multi-machine switching via GlobalMachineSelector without generating offline RPC errors.
    const peerMachineId = "m-peer-lab";
    const peerMachineName = "Peer Lab Server";
    await page.route("**/api/machines", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      const resp = await route.fetch();
      const body = await resp.json();
      const existing = Array.isArray(body?.machines) ? body.machines : [];
      const hasPeer = existing.some(
        (m: { machine_id?: string }) => m.machine_id === peerMachineId
      );
      const nextMachines = hasPeer
        ? existing
        : [
            ...existing,
            {
              machine_id: peerMachineId,
              name: peerMachineName,
              os: "linux",
              online: false,
              mode: "control",
              last_seen_at: Math.floor(Date.now() / 1000) - 300,
            },
          ];
      await route.fulfill({
        status: resp.status(),
        headers: resp.headers(),
        contentType: "application/json",
        body: JSON.stringify({ ...body, machines: nextMachines }),
      });
    });

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Seed 1 coworker + 1 workroom on desktop first so test fixtures are deterministic.
    await page.getByRole("button", { name: /Coworkers|Co-Workers|AI 同事/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("coworkers-tab-roster").click();
    await ensureCoworker(page, {
      id: "back-dev",
      name: "Back Nav Dev",
      title: "Mobile Engineer",
    });

    const roomTitle = "Back Stack Verification Room";
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();
    await roomModal.getByLabel("Workroom Title").fill(roomTitle);
    await roomModal.getByLabel(/Goal/i).fill("Verify hierarchical mobile back stack.");
    await roomModal
      .getByTestId("workroom-member-option-back-dev")
      .getByRole("button")
      .first()
      .click();
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden({ timeout: 20_000 });

    // Seed a real turn so Member Live View mounts cleanly.
    const desktopComposer = page.getByLabel("Workroom message input");
    await expect(desktopComposer).toBeVisible({ timeout: 15_000 });
    await desktopComposer.fill("@back-dev seed back stack room [cw-send:@owner:BACK_SEED_OK]");
    await page.getByTestId("feed-send-btn").click();
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "BACK_SEED_OK" })
        .first()
    ).toBeVisible({ timeout: 25_000 });

    // Switch to Mobile 390×844 viewport and reload cleanly at root depth = 0.
    await page.setViewportSize(MOBILE_VIEWPORT);
    await page.reload();
    await expect(page.getByTestId("mobile-bottom-nav")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => readMobileDepth(page)).toBe(0);

    // =========================================================================
    // 1. Guard against cross-machine / cross-tab history pollution (Owner #2034)
    // =========================================================================
    const baselineHistoryLen = await readHistoryLength(page);

    await page.getByTestId("mobile-nav-workspace").click();
    await page.getByTestId("mobile-nav-coworkers").click();
    await page.getByTestId("mobile-nav-inbox").click();
    await page.getByTestId("mobile-nav-workspace").click();

    // Switch Machine A -> Peer Machine B via GlobalMachineSelector
    const machineSwitcher = page.locator('[data-tour="hub-machine-switcher"]').first();
    await expect(machineSwitcher).toBeVisible();
    await machineSwitcher.click();
    await page.getByRole("menuitemradio", { name: new RegExp(peerMachineName) }).click();
    await expect(machineSwitcher).toContainText(peerMachineName);
    await expect.poll(() => readHashParam(page, "m")).toBe(peerMachineId);

    // Neither tab switches nor machine switches may push history entries!
    expect(await readHistoryLength(page)).toBe(baselineHistoryLen);
    expect(await readMobileDepth(page)).toBe(0);

    // Open Settings on Peer Machine B -> drill into Appearance -> Back x2 stays strictly on Peer Machine B
    await page.getByRole("button", { name: /^Settings$/i }).first().click();
    const peerSettings = page.getByRole("dialog", { name: /^Settings$/i });
    await expect(peerSettings.getByTestId("mobile-settings-index")).toBeVisible();
    await peerSettings.getByRole("tab", { name: "Appearance" }).click();
    await expect(peerSettings.getByTestId("mobile-settings-detail")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    await page.goBack();
    await expect(peerSettings.getByTestId("mobile-settings-index")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    await page.goBack();
    await expect(peerSettings).toBeHidden();
    await expect.poll(() => readMobileDepth(page)).toBe(0);
    // CRITICAL: Still pinned on Peer Machine B + Workspace tab (NEVER reverted to Machine A!)
    await expect(machineSwitcher).toContainText(peerMachineName);
    expect(await readHashParam(page, "m")).toBe(peerMachineId);
    expect(await readHashParam(page, "s")).toBe("workspace");

    // Switch back to the live online QA machine for full interactive flows
    await machineSwitcher.click();
    await page.getByRole("menuitemradio", { name: new RegExp(qaEnv.machineName) }).click();
    await expect(machineSwitcher).toContainText(qaEnv.machineName);
    await expect.poll(() => readHashParam(page, "m")).toBe(qaEnv.machineId);
    expect(await readMobileDepth(page)).toBe(0);

    // =========================================================================
    // 2. Workroom 3-layer pop: List -> Room Feed -> To: Sheet -> Back -> Back
    // =========================================================================
    await page.getByTestId("mobile-nav-coworkers").click();
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText(roomTitle).first().click();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    await page.getByTestId("mobile-recipient-trigger").click();
    const recipientSheet = page.getByTestId("mobile-recipient-sheet");
    await expect(recipientSheet).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    // 1st goBack: ONLY closes To: sheet, stays inside Workroom chat!
    await page.goBack();
    await expect(recipientSheet).toBeHidden();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // 2nd goBack: returns to SAME-MACHINE Workrooms list (never jumps tabs/machines!)
    await page.goBack();
    await expect(mobileList).toBeVisible();
    await expect(page.getByTestId("mobile-bottom-nav")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);
    expect(await readHashParam(page, "m")).toBe(qaEnv.machineId);
    expect(await readHashParam(page, "s")).toBe("coworkers");

    // =========================================================================
    // 3. Workroom Right Drawer -> Member Perspective pop
    // =========================================================================
    await mobileList.getByText(roomTitle).first().click();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    await page.getByTestId("toggle-right-rail-btn").click();
    const closeInfoDrawerBtn = page.getByRole("button", { name: "Close room info drawer" });
    await expect(closeInfoDrawerBtn).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    // goBack closes ONLY right drawer, staying inside Workroom feed
    await page.goBack();
    await expect(closeInfoDrawerBtn).toBeHidden();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // Re-open right drawer and drill into Member Live View (drawer closes + subview opens in 1 commit)
    await page.getByTestId("toggle-right-rail-btn").click();
    const openMemberCard = page.locator('[data-testid="rail-member-back-dev"]:visible');
    await expect(openMemberCard).toBeVisible({ timeout: 10_000 });
    await openMemberCard.getByRole("button").first().click();

    const memberView = page.getByTestId("coworkers-member-view");
    await expect(memberView).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    // 1st goBack: Member Live View -> Workroom Group Feed
    await page.goBack();
    await expect(memberView).toBeHidden();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // 2nd goBack: Workroom Group Feed -> Workrooms list
    await page.goBack();
    await expect(mobileList).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);

    // =========================================================================
    // 4. Settings 2-level pop: Index -> Machine & Skills Detail -> Index -> Close
    // =========================================================================
    await page.getByRole("button", { name: /^Settings$/i }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: /^Settings$/i });
    const settingsIndex = settingsDialog.getByTestId("mobile-settings-index");
    await expect(settingsIndex).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    await settingsIndex.getByRole("tab", { name: "Machine & Skills" }).click();
    await expect(settingsDialog.getByTestId("mobile-settings-detail")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    // 1st goBack: Detail -> Index
    await page.goBack();
    await expect(settingsIndex).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // 2nd goBack: Index -> Close Settings, staying on Coworkers
    await page.goBack();
    await expect(settingsDialog).toBeHidden();
    await expect(mobileList).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);

    // =========================================================================
    // 5. Mixed in-app `<-` + `page.goBack()` (zero double-pop, zero ghost entry)
    // =========================================================================
    await mobileList.getByText(roomTitle).first().click();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // Click in-app back arrow
    await page.getByTestId("mobile-workroom-back-btn").click();
    await expect(mobileList).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);

    // Re-enter Workroom, then use system Back -> pops cleanly 1 step back to list
    await mobileList.getByText(roomTitle).first().click();
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    await page.goBack();
    await expect(mobileList).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);
    expect(await readHashParam(page, "s")).toBe("coworkers");

    // =========================================================================
    // 6. Coding Session pop: Workspace -> Session -> Config Sheet -> Session -> Workspace
    // =========================================================================
    await page.getByTestId("mobile-nav-workspace").click();
    await page.getByRole("button", { name: /^New( Session)?$/i }).first().click();
    const newSessionDialog = page.getByRole("dialog", { name: "New Session" });
    await expect(newSessionDialog).toBeVisible();
    await newSessionDialog.getByLabel("CLI Agent").selectOption("agy");
    await newSessionDialog.locator("#hydra-project-path-input").fill(qaEnv.repoDir);
    await newSessionDialog
      .locator("textarea")
      .fill("Mobile back stack coding session test [delay:20]");
    await newSessionDialog.getByRole("button", { name: "Create Session" }).click();
    await expect(newSessionDialog).toBeHidden({ timeout: 15_000 });

    const timeline = page.getByTestId("session-message-timeline");
    await expect(
      timeline.getByText(/FAKE_ACP_REPLY:.*Mobile back stack coding session test/).first()
    ).toBeVisible({ timeout: 25_000 });
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // Open mobile session config sheet (depth -> 2)
    await page.getByTestId("mobile-session-config-trigger").click();
    const configSheet = page.getByTestId("mobile-session-config-sheet");
    await expect(configSheet).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(2);

    // 1st goBack: ONLY closes config sheet, stays in session chat!
    await page.goBack();
    await expect(configSheet).toBeHidden();
    await expect(timeline).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(1);

    // 2nd goBack: exits Session back to SAME-MACHINE Workspace!
    await page.goBack();
    await expect(page.getByTestId("mobile-bottom-nav")).toBeVisible();
    await expect.poll(() => readMobileDepth(page)).toBe(0);
    expect(await readHashParam(page, "m")).toBe(qaEnv.machineId);
    expect(await readHashParam(page, "s")).toBe("workspace");

    // =========================================================================
    // 7. Desktop (1440×900) zero regression
    // =========================================================================
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await expect(page.getByTestId("mobile-bottom-nav")).toBeHidden();
    await expect(page.getByRole("button", { name: /^Settings$/i }).first()).toBeVisible({
      timeout: 15_000,
    });

    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
  });
});
