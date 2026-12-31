import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n/index.js";
import { ThemeProvider } from "../../theme/index.js";
import { AppearanceDisplayControls } from "./AppearanceDisplayControls.js";

describe("AppearanceDisplayControls", () => {
  it("renders typography, code font size, density, reduced motion controls, and live preview in English", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ThemeProvider>
          <AppearanceDisplayControls />
        </ThemeProvider>
      </I18nProvider>
    );

    expect(html).toContain('data-testid="appearance-display-controls"');
    expect(html).toContain('data-testid="appearance-live-preview"');
    expect(html).toContain('data-testid="appearance-live-preview-text"');
    expect(html).toContain('data-testid="appearance-live-preview-code"');
    expect(html).toContain("Typography, Density &amp; Motion");
    expect(html).toContain("UI 14px · Code 13px · Comfortable");

    for (const size of [13, 14, 15, 16]) {
      expect(html).toContain(`data-testid="ui-font-size-option-${size}"`);
    }
    for (const size of [12, 13, 14, 15]) {
      expect(html).toContain(`data-testid="code-font-size-option-${size}"`);
    }
    expect(html).toContain('data-testid="density-option-compact"');
    expect(html).toContain('data-testid="density-option-comfortable"');
    expect(html).toContain('data-testid="reduced-motion-option-system"');
    expect(html).toContain('data-testid="reduced-motion-option-reduce"');
    expect(html).toContain('data-testid="appearance-display-reset-btn"');
  });

  it("renders Simplified Chinese copy cleanly", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <ThemeProvider>
          <AppearanceDisplayControls />
        </ThemeProvider>
      </I18nProvider>
    );

    expect(html).toContain("字号、密度与动效");
    expect(html).toContain("界面字号");
    expect(html).toContain("代码等宽字号");
    expect(html).toContain("界面密度");
    expect(html).toContain("减弱动效");
    expect(html).toContain("实时预览");
    expect(html).toContain("恢复默认");
  });
});
