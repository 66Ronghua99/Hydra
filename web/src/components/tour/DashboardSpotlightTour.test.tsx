import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MachineInfo } from "@hydra/protocol";
import { I18nProvider, type Locale } from "../../i18n/index.js";
import { DesktopWorkbenchHeader } from "../DesktopWorkbenchHeader.js";
import { GlobalMachineSelector } from "../GlobalMachineSelector.js";
import {
  DASHBOARD_TOUR_STEP_COUNT,
  DashboardSpotlightTour,
} from "./DashboardSpotlightTour.js";

function renderTourStep(
  locale: Locale,
  step: number,
  opts?: { isDesktop?: boolean; canCreateSession?: boolean }
): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: locale },
      React.createElement(DashboardSpotlightTour, {
        isDesktop: opts?.isDesktop ?? true,
        canCreateSession: opts?.canCreateSession ?? true,
        initialStep: step,
        onEnsureSidebarExpanded: () => {},
        onShowView: () => {},
        onRestoreView: () => {},
        onComplete: () => {},
        onSkip: () => {},
        onStayInCoworkers: () => {},
        onStayInWorkflow: () => {},
        onOpenSettingsSkills: () => {},
        onOpenNewSession: () => {},
      })
    )
  );
}

describe("DashboardSpotlightTour (8-step interactive walkthrough)", () => {
  it("renders all 8 steps in both en and zh-CN with interpolated progress counters and zero raw placeholders", () => {
    expect(DASHBOARD_TOUR_STEP_COUNT).toBe(8);
    const stepIds = [
      "welcome",
      "machine",
      "sessions",
      "inbox",
      "coworkers",
      "workflow",
      "settings",
      "finish",
    ];

    for (const locale of ["en", "zh-CN"] as const) {
      for (let idx = 0; idx < DASHBOARD_TOUR_STEP_COUNT; idx++) {
        const html = renderTourStep(locale, idx);
        expect(html).toContain('data-testid="spotlight-tour-bubble"');
        expect(html).toContain(`data-step-id="${stepIds[idx]}"`);
        expect(html).not.toContain("{{current}}");
        expect(html).not.toContain("{{total}}");
        expect(html).toContain(
          locale === "en" ? `Step ${idx + 1} / 8` : `第 ${idx + 1} / 8 步`
        );

        if (idx < DASHBOARD_TOUR_STEP_COUNT - 1) {
          expect(html).toContain('data-testid="tour-next-btn"');
          expect(html).not.toContain('data-testid="tour-finish-btn"');
        } else {
          expect(html).toContain('data-testid="tour-finish-btn"');
          expect(html).not.toContain('data-testid="tour-next-btn"');
        }
      }
    }
  });

  it("includes all 5 Settings modules + Vault note on Step 7 and AI Create workflow guidance on Step 6", () => {
    const step6En = renderTourStep("en", 5);
    expect(step6En).toContain("AI Create");
    expect(step6En).toContain("Needs You");
    expect(step6En).toContain('data-testid="tour-quick-cta"');

    const step7En = renderTourStep("en", 6);
    expect(step7En).toContain("Appearance");
    expect(step7En).toContain("Mobile &amp; Tailscale");
    expect(step7En).toContain("Machine &amp; Skills");
    expect(step7En).toContain("CLI Accounts");
    expect(step7En).toContain("System Updates");
    expect(step7En).toContain("Vault");
    expect(step7En).toContain("Open Settings");

    const step7Zh = renderTourStep("zh-CN", 6);
    expect(step7Zh).toContain("外观");
    expect(step7Zh).toContain("手机与 Tailscale");
    expect(step7Zh).toContain("机器与技能");
    expect(step7Zh).toContain("CLI 账号");
    expect(step7Zh).toContain("系统更新");
    expect(step7Zh).toContain("Vault");
    expect(step7Zh).toContain("打开 Settings");

    // Step 8 disables New Session CTA when machine is offline
    const step8Offline = renderTourStep("en", 7, { canCreateSession: false });
    expect(step8Offline).toContain("Connect an online machine first");
    expect(step8Offline).toContain('data-testid="tour-quick-cta" disabled=""');
  });

  it("separates data-tour anchors for hub-machine-switcher and hub-settings-btn in GlobalMachineSelector and preserves header-guide-btn placement", () => {
    const machine: MachineInfo = {
      machine_id: "m-1",
      name: "mac-mini",
      os: "darwin",
      mode: "control",
      online: true,
      last_seen_at: 1700000000,
    };

    const selectorHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: "en" },
        React.createElement(GlobalMachineSelector, {
          machines: [machine],
          activeMachine: machine,
          unreadByMachine: {},
          onSelectMachine: () => {},
          onToggleMode: () => {},
          onOpenAddMachine: () => {},
          onOpenSettings: () => {},
        })
      )
    );
    const machineIdx = selectorHtml.indexOf('data-tour="hub-machine-switcher"');
    const settingsIdx = selectorHtml.indexOf('data-tour="hub-settings-btn"');
    expect(machineIdx).toBeGreaterThan(-1);
    expect(settingsIdx).toBeGreaterThan(machineIdx);

    const headerHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: "en" },
        React.createElement(DesktopWorkbenchHeader, {
          leftSidebarOpen: true,
          onToggleLeftSidebar: () => {},
          onlineCount: 1,
          machines: [machine],
          activeMachine: machine,
          unreadByMachine: {},
          tasksNeedsYouByMachine: {},
          onSelectMachine: () => {},
          onToggleMode: () => {},
          onOpenAddMachine: () => {},
          onOpenSettings: () => {},
          skillsNeedsUpdate: false,
          releaseUpdateAvailable: false,
          onOpenNewSession: () => {},
          onOpenGuide: () => {},
          unlocked: true,
          onToggleUnlock: () => {},
          onLogout: () => {},
        })
      )
    );
    expect(headerHtml).toContain('data-tour="hub-new-session-btn"');
    expect(headerHtml).toContain('data-tour="hub-guide-btn"');
    const guideIdx = headerHtml.indexOf('data-testid="header-guide-btn"');
    const localeIdx = headerHtml.indexOf('data-testid="header-locale-toggle"');
    expect(guideIdx).toBeGreaterThan(-1);
    expect(localeIdx).toBeGreaterThan(guideIdx);
  });
});
