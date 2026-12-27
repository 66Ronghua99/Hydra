import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionConfigState } from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import { ComposerControlStrip } from "./ComposerControlStrip.js";

function baseConfig(overrides: Partial<SessionConfigState> = {}): SessionConfigState {
  return {
    permission_mode: "default",
    allow_full_access: false,
    current_model: "gemini-4",
    available_models: [{ id: "gemini-4", name: "Gemini 4" }],
    current_effort: "medium",
    available_efforts: ["low", "medium", "high"],
    current_agent_mode: "default",
    available_agent_modes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ],
    runtime_active: true,
    ...overrides,
  };
}

describe("ComposerControlStrip 4-tier permission & orthogonal Plan toggle", () => {
  it("renders a clickable 4-tier permission pill even when allow_full_access=false and an orthogonal Plan toggle", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ComposerControlStrip
          controlMode="native"
          agentType="agy"
          config={baseConfig({ permission_mode: "workspace-write", allow_full_access: false })}
          onUpdateConfig={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="composer-permission-pill"');
    expect(html).toContain("Workspace Auto");
    // Must remain clickable (no HTML disabled attribute) even when allow_full_access=false
    const pillTag = html.match(/<button[^>]*data-testid="composer-permission-pill"[^>]*>/)?.[0] ?? "";
    expect(pillTag).toBeTruthy();
    expect(pillTag).not.toMatch(/\sdisabled(?:=""|\s|>)/);
    // Orthogonal Plan toggle rendered; old duplicate Mode dropdown omitted
    expect(html).toContain('data-testid="composer-plan-toggle"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('aria-label="Select agent mode"');
  });

  it("omits Plan toggle when CLI does not advertise plan mode (e.g. codex/kimi-code)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ComposerControlStrip
          controlMode="native"
          agentType="codex"
          config={baseConfig({
            permission_mode: "read-only",
            available_agent_modes: [],
            current_agent_mode: "",
          })}
          onUpdateConfig={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain("Read-Only");
    expect(html).not.toContain('data-testid="composer-plan-toggle"');
  });

  it("marks Plan toggle aria-pressed=true when current_agent_mode is plan", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <ComposerControlStrip
          controlMode="native"
          agentType="agy"
          config={baseConfig({
            permission_mode: "full-access",
            allow_full_access: true,
            current_agent_mode: "plan",
          })}
          onUpdateConfig={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain("完全权限");
    expect(html).toContain('data-testid="composer-plan-toggle"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("计划");
  });

  it("renders single-row mobile config trigger capsule (h-8) and unified 4-section MobileBottomSheet on <768px", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ComposerControlStrip
          controlMode="native"
          agentType="agy"
          forceMobile={true}
          initialMobileSheetOpen={true}
          config={baseConfig({
            permission_mode: "workspace-write",
            allow_full_access: false,
            current_model: "gemini-4",
            current_effort: "high",
            current_agent_mode: "plan",
          })}
          onUpdateConfig={vi.fn()}
        />
      </I18nProvider>
    );

    // Single-row compact trigger capsule (h-8 = 32px, w-full, truncate, Plan badge)
    expect(html).toContain('data-testid="mobile-session-config-trigger"');
    expect(html).toContain("h-8 w-full min-w-0");
    expect(html).toContain("Gemini 4 · Workspace Auto · High");
    expect(html).toContain('data-testid="mobile-session-plan-badge"');
    // Desktop 4-pill toolbar is replaced on mobile
    expect(html).not.toContain('data-testid="composer-permission-pill"');

    // Unified MobileBottomSheet exposes all 4 sections with preserved testids & full-access policy gate
    expect(html).toContain('data-testid="mobile-session-config-sheet"');
    expect(html).toContain('data-testid="permission-option-read-only"');
    expect(html).toContain('data-testid="permission-option-default"');
    expect(html).toContain('data-testid="permission-option-workspace-write"');
    expect(html).toMatch(/<button[^>]*data-testid="permission-option-full-access"[^>]*disabled=""/);
    expect(html).toContain('data-testid="composer-plan-toggle"');
    expect(html).toContain('data-testid="mobile-model-option-gemini-4"');
    expect(html).toContain('data-testid="mobile-effort-option-high"');
  });

  it("keeps concise single-row local_tmux banner + Takeover on mobile", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ComposerControlStrip
          controlMode="local_tmux"
          paneId="%3"
          forceMobile={true}
          config={null}
          onUpdateConfig={vi.fn()}
          onTakeoverNative={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain("Local tmux %3");
    expect(html).toContain("Take over natively");
    expect(html).not.toContain('data-testid="mobile-session-config-trigger"');
  });

  it("disables all 4 mobile config sheet write controls while keeping trigger readable when writesDisabled=true", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ComposerControlStrip
          controlMode="native"
          agentType="agy"
          sessionKey="m1:sess-1"
          machineId="m1"
          writesDisabled={true}
          forceMobile={true}
          initialMobileSheetOpen={true}
          config={baseConfig({
            permission_mode: "workspace-write",
            allow_full_access: true,
            current_model: "gemini-4",
            current_effort: "medium",
            current_agent_mode: "default",
          })}
          onUpdateConfig={vi.fn()}
        />
      </I18nProvider>
    );

    // Trigger stays clickable for read-only inspection
    const triggerTag =
      html.match(/<button[^>]*data-testid="mobile-session-config-trigger"[^>]*>/)?.[0] ?? "";
    expect(triggerTag).toBeTruthy();
    expect(triggerTag).not.toMatch(/\sdisabled(?:=""|\s|>)/);

    // All 4 sections' write controls are explicitly disabled
    for (const tid of [
      "permission-option-read-only",
      "permission-option-default",
      "permission-option-workspace-write",
      "permission-option-full-access",
      "composer-plan-toggle",
      "mobile-model-option-gemini-4",
      "mobile-effort-option-low",
      "mobile-effort-option-medium",
      "mobile-effort-option-high",
    ]) {
      expect(html, `${tid} must be disabled under writesDisabled=true`).toMatch(
        new RegExp(`<button[^>]*data-testid="${tid}"[^>]*disabled=""`)
      );
    }
  });
});
