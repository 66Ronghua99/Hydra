import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider, type Locale } from "../i18n/index.js";
import { DashboardOnboardingModal } from "./DashboardOnboardingModal.js";
import { DesktopWorkbenchHeader } from "./DesktopWorkbenchHeader.js";

function renderModal(locale: Locale, initialStep: number, canCreateSession = true): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: locale },
      React.createElement(DashboardOnboardingModal, {
        initialStep,
        canCreateSession,
        onClose: () => {},
        onOpenNewSession: () => {},
        onOpenSettingsSkills: () => {},
        onOpenCoworkers: () => {},
      })
    )
  );
}

describe("DashboardOnboardingModal", () => {
  it("renders all 4 pages with CSP-safe theme-token SVGs and CTAs in both en and zh-CN", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      for (let step = 0; step < 4; step++) {
        const html = renderModal(locale, step, true);
        expect(html).toContain('role="dialog"');
        expect(html).toContain('aria-modal="true"');
        expect(html).toContain('data-testid="dashboard-onboarding-modal"');
        expect(html).toContain(`data-testid="guide-page-${step + 1}"`);
        expect(html).toContain(`data-testid="guide-svg-page-${step + 1}"`);
        expect(html).toContain("var(--bg-surface)");
        expect(html).toContain('data-testid="guide-quick-cta"');
        // Ensure stepProgress placeholders are interpolated (never raw {current}/{total}).
        expect(html).not.toContain("{current}");
        expect(html).not.toContain("{total}");
        expect(html).toContain(
          locale === "en" ? `Step ${step + 1} of 4` : `第 ${step + 1} / 4 页`
        );
        // CSP & security: no <img> tags or external http(s) src/href URLs (SVG xmlns is fine).
        expect(html).not.toContain("<img");
        expect(html).not.toMatch(/(?:src|href|xlink:href)="https?:\/\//i);

        if (step < 3) {
          expect(html).toContain('data-testid="guide-next-btn"');
          expect(html).not.toContain('data-testid="guide-finish-btn"');
        } else {
          expect(html).toContain('data-testid="guide-finish-btn"');
          expect(html).not.toContain('data-testid="guide-next-btn"');
        }
      }
    }
  });

  it("renders key product guidance for Sessions, Settings Skills, Co-Workers, and AI-Native Workflows", () => {
    const p1Zh = renderModal("zh-CN", 0, true);
    expect(p1Zh).toContain("Vault Passphrase");
    expect(p1Zh).toContain("新建一个会话");

    const p1Offline = renderModal("zh-CN", 0, false);
    expect(p1Offline).toContain("disabled");
    expect(p1Offline).toContain("请先接入至少一台在线机器");

    const p2Zh = renderModal("zh-CN", 1, true);
    expect(p2Zh).toContain("Skills");
    expect(p2Zh).toContain("Workflow");
    expect(p2Zh).toContain("打开 Settings → Skills");

    const p3Zh = renderModal("zh-CN", 2, true);
    expect(p3Zh).toContain("Workroom");
    expect(p3Zh).toContain("Needs You");
    expect(p3Zh).toContain("SOUL.md");
    expect(p3Zh).toContain("前往 Co-Workers");

    const p4Zh = renderModal("zh-CN", 3, true);
    expect(p4Zh).toContain("Bot YAML");
    expect(p4Zh).toContain("Task Schema");
    expect(p4Zh).toContain("打开新会话，让 AI 帮我建 Workflow");
    expect(p4Zh).toContain("开始使用 Hydra");
  });

  it("renders permanent header guide button to the left of locale toggle on desktop header", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: "en" },
        React.createElement(DesktopWorkbenchHeader, {
          leftSidebarOpen: true,
          onToggleLeftSidebar: () => {},
          onlineCount: 1,
          machines: [],
          activeMachine: null,
          unreadByMachine: {},
          tasksNeedsYouByMachine: {},
          onSelectMachine: () => {},
          onToggleMode: () => {},
          onOpenAddMachine: () => {},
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

    const guideIdx = html.indexOf('data-testid="header-guide-btn"');
    const localeIdx = html.indexOf('data-testid="header-locale-toggle"');
    expect(guideIdx).toBeGreaterThan(-1);
    expect(localeIdx).toBeGreaterThan(guideIdx);
  });
});
