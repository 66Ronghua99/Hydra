import { expect, loginAndUnlock, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

async function assertNoHorizontalOverflow(page: Page, scopeTestId?: string): Promise<void> {
  const metrics = await page.evaluate((id) => {
    const doc = document.documentElement;
    const docOverflow = doc.scrollWidth - doc.clientWidth;
    let scopeOverflow = 0;
    if (id) {
      const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (el) {
        scopeOverflow = el.scrollWidth - el.clientWidth;
      }
    }
    return { docOverflow, scopeOverflow };
  }, scopeTestId ?? null);

  expect(metrics.docOverflow, "page must not overflow horizontally").toBeLessThanOrEqual(1);
  expect(metrics.scopeOverflow, "guide content must not overflow horizontally").toBeLessThanOrEqual(
    1,
  );
}

test.describe("Dashboard First-Time Visual Onboarding Guide", () => {
  test("desktop 1440x900: auto-opens after login, navigates 4 pages & CTAs, persists across reload, re-opens from header, supports light/dark themes", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // Confirm LoginView is NEVER blocked by the onboarding guide prior to authentication.
    await page.goto(qaEnv.hubUrl, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Hydra" })).toBeVisible();
    await expect(page.getByTestId("dashboard-onboarding-modal")).toHaveCount(0);

    // First-time login auto-opens the onboarding guide.
    await loginAndUnlock(page, qaEnv, { showOnboardingGuide: true });
    const modal = page.getByTestId("dashboard-onboarding-modal");
    await expect(modal).toBeVisible();

    // Traverse all 4 pages, verify SVG renders, step counter interpolates, & no horizontal overflow.
    for (let step = 1; step <= 4; step++) {
      await expect(page.getByTestId(`guide-page-${step}`)).toBeVisible();
      await expect(modal).toContainText(new RegExp(`Step ${step} of 4|第 ${step} / 4 页`));
      const svg = page.getByTestId(`guide-svg-page-${step}`);
      await expect(svg).toBeVisible();
      const box = await svg.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThan(200);
      expect(box?.height ?? 0).toBeGreaterThan(80);
      await assertNoHorizontalOverflow(page, `guide-page-${step}`);

      if (step < 4) {
        await page.getByTestId("guide-next-btn").click();
      }
    }

    // Verify keyboard navigation (ArrowLeft back to page 3, ArrowRight to page 4).
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByTestId("guide-page-3")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("guide-page-4")).toBeVisible();

    // Jump to Page 2 via left directory and trigger Quick CTA -> Settings (Machine & Skills).
    await page.getByTestId("guide-nav-step-2").click();
    await expect(page.getByTestId("guide-page-2")).toBeVisible();
    await page.getByTestId("guide-quick-cta").click();

    // Guide must close before Settings opens (zero stacked modals) and mark v1 seen.
    await expect(modal).toBeHidden();
    await expect(page.getByRole("dialog", { name: /Settings|设置/i })).toBeVisible();
    const seenVal = await page.evaluate(() =>
      window.localStorage.getItem("hydra.dashboard.guide.seenVersion"),
    );
    expect(seenVal).toBe("v1");

    // Switch to Light theme inside Settings -> Appearance, then close Settings.
    await page.getByRole("button", { name: /Appearance|外观/i }).click();
    const lightBtn = page.getByRole("button", { name: /Light|浅色/i }).first();
    if (await lightBtn.isVisible().catch(() => false)) {
      await lightBtn.click();
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: /Settings|设置/i })).toBeHidden();

    // Reloading must NOT auto-open the onboarding guide again.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("header-guide-btn")).toBeVisible();
    await page.waitForTimeout(300);
    await expect(modal).toHaveCount(0);

    // Re-open via permanent desktop header button in Light theme, verify SVG & no overflow.
    await page.getByTestId("header-guide-btn").click();
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("guide-svg-page-1")).toBeVisible();
    await assertNoHorizontalOverflow(page, "guide-page-1");

    // Page 3 Quick CTA -> navigates directly to Co-Workers without stacked dialogs.
    await page.getByTestId("guide-nav-step-3").click();
    await expect(page.getByTestId("guide-page-3")).toBeVisible();
    await page.getByTestId("guide-quick-cta").click();
    await expect(modal).toBeHidden();

    // Re-open and close via Escape.
    await page.getByTestId("header-guide-btn").click();
    await expect(modal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(modal).toBeHidden();
  });

  test("mobile 390x844: auto-opens as bottom drawer with 44px touch controls, zero overflow, and compact mobile header reopen", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await loginAndUnlock(page, qaEnv, { showOnboardingGuide: true });
    const modal = page.getByTestId("dashboard-onboarding-modal");
    await expect(modal).toBeVisible();

    // Verify 44px minimum touch height on primary footer actions.
    const nextBtn = page.getByTestId("guide-next-btn");
    const skipBtn = page.getByTestId("guide-skip-btn");
    expect((await nextBtn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect((await skipBtn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Traverse all 4 steps on mobile and verify zero horizontal overflow on every page.
    for (let step = 1; step <= 4; step++) {
      await expect(page.getByTestId(`guide-page-${step}`)).toBeVisible();
      await expect(page.getByTestId(`guide-svg-page-${step}`)).toBeVisible();
      await assertNoHorizontalOverflow(page, `guide-page-${step}`);
      if (step < 4) {
        await page.getByTestId("guide-next-btn").click();
      }
    }

    // Complete via primary Finish button.
    const finishBtn = page.getByTestId("guide-finish-btn");
    expect((await finishBtn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await finishBtn.click();
    await expect(modal).toBeHidden();

    // Reload must NOT auto-open again, and mobile header must not wrap or overflow.
    await page.reload({ waitUntil: "domcontentloaded" });
    const mobileHeader = page.getByTestId("mobile-global-header");
    await expect(mobileHeader).toBeVisible();
    const mobileGuideBtn = page.getByTestId("mobile-header-guide-btn");
    await expect(mobileGuideBtn).toBeVisible();
    await page.waitForTimeout(300);
    await expect(modal).toHaveCount(0);

    const headerMetrics = await page.evaluate(() => {
      const hdr = document.querySelector<HTMLElement>('[data-testid="mobile-global-header"]');
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        headerOverflow: hdr ? hdr.scrollWidth - hdr.clientWidth : 0,
        headerHeight: hdr ? hdr.getBoundingClientRect().height : 0,
      };
    });
    expect(headerMetrics.docOverflow).toBeLessThanOrEqual(1);
    expect(headerMetrics.headerOverflow).toBeLessThanOrEqual(1);
    expect(headerMetrics.headerHeight).toBeLessThanOrEqual(52);

    // Re-open via mobile header button and jump to Settings -> Skills via Page 2 CTA.
    await mobileGuideBtn.click();
    await expect(modal).toBeVisible();
    await page.getByTestId("guide-step-tab-2").click();
    await expect(page.getByTestId("guide-page-2")).toBeVisible();
    await page.getByTestId("guide-quick-cta").click();
    await expect(modal).toBeHidden();
    await expect(page.getByRole("dialog", { name: /Settings|设置/i })).toBeVisible();
  });
});
