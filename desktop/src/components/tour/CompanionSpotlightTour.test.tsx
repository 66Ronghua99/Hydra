import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "../../i18n/en";
import { zhCN } from "../../i18n/zh-CN";
import { COMPANION_ONBOARDING_GUIDE_VERSION } from "../../utils/companionHelpers";
import {
  buildCompanionTourSteps,
  CompanionSpotlightTour,
  persistCompanionGuideSeen,
} from "./CompanionSpotlightTour";

describe("CompanionSpotlightTour", () => {
  it("builds 4-step WelcomeWizard script for unconfigured mode with Start Local Setup CTA", async () => {
    const startLocal = vi.fn();
    const steps = buildCompanionTourSteps({
      effectiveMode: "unconfigured",
      showWizard: true,
      hasHubUrl: false,
      t: en,
      setSettingsDrawerOpen: vi.fn(),
      restoreSettingsDrawer: vi.fn(),
      scrollToTop: vi.fn(),
      onStartLocalSetup: startLocal,
      onOpenHubAndStartTour: vi.fn(),
    });

    expect(steps.map((s) => s.id)).toEqual([
      "wizard-welcome",
      "wizard-local",
      "wizard-remote-roles",
      "wizard-guide-btn",
    ]);
    expect(steps[0].target).toBeNull();
    expect(steps[1].target).toContain('[data-tour="wizard-card-local"]');
    expect(steps[2].target).toContain('[data-tour="wizard-card-worker"]');
    expect(steps[3].target).toContain('[data-tour="companion-guide-btn"]');
    expect(steps[3].quickAction?.testId).toBe("tour-start-local-setup-btn");

    await steps[3].quickAction?.onClick();
    expect(startLocal).toHaveBeenCalledTimes(1);
  });

  it("builds 6-step RoleDashboard script that auto-expands Settings drawer on Steps 4-5 and restores it on Step 6", async () => {
    let drawerOpen = false;
    const setDrawer = vi.fn((next: boolean) => {
      drawerOpen = next;
    });
    const restoreDrawer = vi.fn(() => {
      drawerOpen = false;
    });
    const scrollTop = vi.fn();
    const openHubTour = vi.fn();

    const steps = buildCompanionTourSteps({
      effectiveMode: "local",
      showWizard: false,
      hasHubUrl: true,
      t: zhCN,
      setSettingsDrawerOpen: setDrawer,
      restoreSettingsDrawer: restoreDrawer,
      scrollToTop: scrollTop,
      onStartLocalSetup: vi.fn(),
      onOpenHubAndStartTour: openHubTour,
    });

    expect(steps.map((s) => s.id)).toEqual([
      "companion-welcome",
      "companion-access-mode",
      "companion-services",
      "companion-allowed-roots",
      "companion-clis-settings",
      "companion-open-hub",
    ]);

    // Step 2 collapses drawer and scrolls to top
    await steps[1].beforeEnter?.();
    expect(drawerOpen).toBe(false);
    expect(scrollTop).toHaveBeenCalledTimes(1);

    // Step 4 auto-expands Settings drawer for Allowed Roots
    await steps[3].beforeEnter?.();
    expect(drawerOpen).toBe(true);
    expect(steps[3].target).toContain('[data-tour="companion-allowed-roots"]');

    // Step 5 keeps Settings drawer open for CLIs/Skills/Settings
    await steps[4].beforeEnter?.();
    expect(drawerOpen).toBe(true);
    expect(steps[4].target).toContain('[data-tour="companion-clis-section"]');

    // Step 6 restores Settings drawer to pre-tour state, scrolls top, and offers Open Hub & Start Hub Tour CTA
    await steps[5].beforeEnter?.();
    expect(restoreDrawer).toHaveBeenCalledTimes(1);
    expect(drawerOpen).toBe(false);
    expect(scrollTop).toHaveBeenCalledTimes(2);
    expect(steps[5].target).toContain('[data-tour="companion-open-workbench"]');
    expect(steps[5].quickAction?.testId).toBe("tour-open-hub-and-tour-btn");
    expect(steps[5].quickAction?.label).toBe(zhCN.guide.openHubAndStartTourCta);

    await steps[5].quickAction?.onClick();
    expect(openHubTour).toHaveBeenCalledTimes(1);
  });

  it("renders both unconfigured and configured tours in EN and zh-CN without throwing", () => {
    const htmlWizard = renderToStaticMarkup(
      <CompanionSpotlightTour
        open
        effectiveMode="unconfigured"
        showWizard
        hasHubUrl={false}
        settingsDrawerOpen={false}
        onSettingsDrawerOpenChange={() => {}}
        t={en}
        initialStep={3}
        onClose={() => {}}
        onStartLocalSetup={() => {}}
        onOpenHubAndStartTour={() => {}}
      />
    );
    expect(htmlWizard).toContain("Step 4 / 4");
    expect(htmlWizard).toContain('data-testid="tour-start-local-setup-btn"');

    const htmlDashboard = renderToStaticMarkup(
      <CompanionSpotlightTour
        open
        effectiveMode="hub"
        showWizard={false}
        hasHubUrl
        settingsDrawerOpen={false}
        onSettingsDrawerOpenChange={() => {}}
        t={zhCN}
        initialStep={5}
        onClose={() => {}}
        onStartLocalSetup={() => {}}
        onOpenHubAndStartTour={() => {}}
      />
    );
    expect(htmlDashboard).toContain("步骤 6 / 6");
    expect(htmlDashboard).toContain('data-testid="tour-open-hub-and-tour-btn"');
    expect(htmlDashboard).toContain(zhCN.guide.openHubAndStartTourCta);
  });

  it("persists onboarding_guide_seen_version v2 locally first and tolerates backend errors", async () => {
    const events: string[] = [];
    const ok = await persistCompanionGuideSeen({
      onLocalSeen: (v) => events.push(`local:${v}`),
      savePrefsFn: async (patch) => {
        events.push(`save:${patch.onboarding_guide_seen_version}`);
        return {
          locale: "en",
          update_channel: "auto",
          onboarding_guide_seen_version: COMPANION_ONBOARDING_GUIDE_VERSION,
        };
      },
    });
    expect(ok).toBe(true);
    expect(events).toEqual(["local:v2", "save:v2"]);

    const localOnly: string[] = [];
    const failed = await persistCompanionGuideSeen({
      onLocalSeen: (v) => localOnly.push(v),
      savePrefsFn: async () => {
        throw new Error("Tauri IPC unavailable");
      },
    });
    expect(failed).toBe(false);
    expect(localOnly).toEqual(["v2"]);
  });
});
