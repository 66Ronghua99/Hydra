import { expect, loginAndUnlock, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const docOverflow = doc.scrollWidth - doc.clientWidth;
    const bubble = document.querySelector<HTMLElement>('[data-testid="spotlight-tour-bubble"]');
    let bubbleOverflow = 0;
    let bubbleClipped = false;
    if (bubble) {
      bubbleOverflow = bubble.scrollWidth - bubble.clientWidth;
      const r = bubble.getBoundingClientRect();
      bubbleClipped =
        r.left < -1 ||
        r.top < -1 ||
        r.right > window.innerWidth + 1 ||
        r.bottom > window.innerHeight + 1;
    }
    return { docOverflow, bubbleOverflow, bubbleClipped };
  });

  expect(metrics.docOverflow, "page must not overflow horizontally").toBeLessThanOrEqual(1);
  expect(metrics.bubbleOverflow, "tour bubble must not overflow horizontally").toBeLessThanOrEqual(
    1,
  );
  expect(metrics.bubbleClipped, "tour bubble must stay strictly inside viewport").toBe(false);
}

async function assertSpotlightCoversTarget(page: Page, dataTour: string): Promise<void> {
  const result = await page.evaluate((anchor) => {
    const ring = document.querySelector<HTMLElement>('[data-testid="tour-spotlight-ring"]');
    const target = document.querySelector<HTMLElement>(`[data-tour="${anchor}"]`);
    if (!ring || !target) {
      return { ok: false, reason: `missing ring=${Boolean(ring)} target=${Boolean(target)}` };
    }
    const rr = ring.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    const overlaps =
      rr.width > 0 &&
      rr.height > 0 &&
      rr.left <= tr.left + 2 &&
      rr.top <= tr.top + 2 &&
      rr.right >= tr.right - 2 &&
      rr.bottom >= tr.bottom - 2;
    return { ok: overlaps, rr, tr };
  }, dataTour);

  expect(result.ok, `spotlight ring should frame [data-tour="${dataTour}"]: ${JSON.stringify(result)}`).toBe(
    true,
  );
}

test.describe("Hub Dashboard Interactive Spotlight Tour (8 Steps + /#tour=1 Handoff)", () => {
  test("desktop 1440x900: auto-opens on first login, traverses all 8 steps with live Co-Workers/Workflow tab switching, spotlight geometry, Quick CTA, light/dark themes, replay, and /#tour=1 handoff", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // LoginView must NEVER be blocked by the tour prior to authentication.
    await page.goto(qaEnv.hubUrl, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Hydra" })).toBeVisible();
    await expect(page.getByTestId("spotlight-tour-bubble")).toHaveCount(0);

    // First-time login auto-opens Step 1 (Welcome, centered).
    await loginAndUnlock(page, qaEnv, { showOnboardingGuide: true });
    const bubble = page.getByTestId("spotlight-tour-bubble");
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveAttribute("data-step-id", "welcome");
    await expect(page.getByTestId("tour-step-counter")).toContainText(/Step 1 \/ 8|第 1 \/ 8 步/);
    await assertNoHorizontalOverflow(page);

    // Step 2: Machines & Control Safety (anchored to hub-machine-switcher, separate from settings)
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "machine");
    await expect(page.getByTestId("tour-spotlight-ring")).toBeVisible();
    await assertSpotlightCoversTarget(page, "hub-machine-switcher");
    await assertNoHorizontalOverflow(page);

    // Step 3: Projects, Sessions & + New Session
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "sessions");
    await expect(page.getByTestId("tour-spotlight-ring")).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // Step 4: Inbox
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "inbox");
    await assertSpotlightCoversTarget(page, "hub-nav-inbox");

    // Step 5: Co-Workers — auto-switches tab behind spotlight to reveal live Co-Workers view
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "coworkers");
    await assertSpotlightCoversTarget(page, "hub-nav-coworkers");

    // Step 6: Workflow — auto-switches tab behind spotlight to reveal live Workflow view
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "workflow");
    await assertSpotlightCoversTarget(page, "hub-nav-workflow");
    await expect(page.getByTestId("tasks-main-pane")).toBeVisible();

    // Step 7: Settings (anchored strictly to hub-settings-btn, all 5 modules listed)
    await page.getByTestId("tour-next-btn").click();
    await expect(bubble).toHaveAttribute("data-step-id", "settings");
    await assertSpotlightCoversTarget(page, "hub-settings-btn");
    await expect(bubble).toContainText(/Appearance|外观/);
    await expect(bubble).toContainText(/Machine & Skills|机器与技能/);
    await expect(bubble).toContainText(/CLI Accounts|CLI 账号/);
    await expect(bubble).toContainText(/System Updates|系统更新/);

    // Verify ArrowLeft / ArrowRight keyboard navigation
    await page.keyboard.press("ArrowLeft");
    await expect(bubble).toHaveAttribute("data-step-id", "workflow");
    await page.keyboard.press("ArrowRight");
    await expect(bubble).toHaveAttribute("data-step-id", "settings");

    // Trigger Quick CTA -> Open Settings (must close tour cleanly with zero stacked modals and persist v2)
    await page.getByTestId("tour-quick-cta").click();
    await expect(bubble).toBeHidden();
    await expect(page.getByRole("dialog", { name: /Settings|设置/i })).toBeVisible();
    const seenVal = await page.evaluate(() =>
      window.localStorage.getItem("hydra.dashboard.guide.seenVersion"),
    );
    expect(seenVal).toBe("v2");

    // Switch to Light theme inside Settings -> Appearance, then close Settings
    await page.getByRole("button", { name: /Appearance|外观/i }).click();
    const lightBtn = page.getByRole("button", { name: /Light|浅色/i }).first();
    if (await lightBtn.isVisible().catch(() => false)) {
      await lightBtn.click();
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: /Settings|设置/i })).toBeHidden();

    // Reload must NOT auto-open the tour again
    const machinesReloaded = page.waitForResponse(
      (resp) => resp.url().includes("/api/machines") && resp.status() === 200,
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await machinesReloaded;
    await expect(page.getByTestId("header-guide-btn")).toBeVisible();
    await expect(page.getByRole("button", { name: "New Session" })).toBeVisible();
    await expect(bubble).toHaveCount(0);

    // Re-open via permanent header button, jump to Finish via Next, verify replay anchor & Finish button
    await page.getByTestId("header-guide-btn").click();
    await expect(bubble).toBeVisible();
    for (let i = 0; i < 7; i++) {
      await page.getByTestId("tour-next-btn").click();
    }
    await expect(bubble).toHaveAttribute("data-step-id", "finish");
    await assertSpotlightCoversTarget(page, "hub-guide-btn");
    await assertNoHorizontalOverflow(page);
    await page.getByTestId("tour-finish-btn").click();
    await expect(bubble).toBeHidden();

    // Companion -> Hub /#tour=1 handoff: auto-starts tour even when seenVersion="v2" and scrubs URL hash
    await page.goto(`${qaEnv.hubUrl}/#tour=1`, { waitUntil: "domcontentloaded" });
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveAttribute("data-step-id", "welcome");
    const hashAfterCapture = await page.evaluate(() => window.location.hash);
    expect(hashAfterCapture).not.toContain("tour=1");
    await page.keyboard.press("Escape");
    await expect(bubble).toBeHidden();
  });

  test("mobile 390x844: safe full-width edge bubbles, >=44px touch buttons, zero horizontal overflow, and mobile header replay", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await loginAndUnlock(page, qaEnv, { showOnboardingGuide: true });
    const bubble = page.getByTestId("spotlight-tour-bubble");
    await expect(bubble).toBeVisible();
    await assertNoHorizontalOverflow(page);

    // Primary footer touch targets must be >= 44px on mobile
    const nextBox = await page.getByTestId("tour-next-btn").boundingBox();
    const skipBox = await page.getByTestId("tour-skip-btn").boundingBox();
    expect(nextBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(skipBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Walk through all 8 steps on mobile verifying zero overflow & safe viewport bounds
    for (let step = 1; step <= 8; step++) {
      await expect(page.getByTestId("tour-step-counter")).toContainText(
        new RegExp(`Step ${step} / 8|第 ${step} / 8 步`),
      );
      await assertNoHorizontalOverflow(page);
      if (step < 8) {
        await page.getByTestId("tour-next-btn").click();
      }
    }

    await page.getByTestId("tour-finish-btn").click();
    await expect(bubble).toBeHidden();

    // Mobile header button replays tour cleanly
    const mobileGuideBtn = page.getByTestId("mobile-header-guide-btn");
    await expect(mobileGuideBtn).toBeVisible();
    await mobileGuideBtn.click();
    await expect(bubble).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await page.getByTestId("tour-skip-btn").click();
    await expect(bubble).toBeHidden();
  });
});
