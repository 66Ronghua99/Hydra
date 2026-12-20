import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MobileTailscaleSection } from "./MobileTailscaleSection.js";
import { I18nProvider } from "../i18n/index.js";

describe("MobileTailscaleSection (AC-3.2 / SEC-PR3-2)", () => {
  it("renders local SVG QR encoding strictly normalized Hub Origin without any token/query leakage", () => {
    const html = renderToStaticMarkup(
      <MobileTailscaleSection hubOriginOverride="https://hydra-mac.tail1234.ts.net/m/m1?token=super_secret_tok#jwt=leak" />
    );

    expect(html).toContain('data-testid="mobile-tailscale-qr-card"');
    expect(html).toContain('data-testid="hub-origin-qr-svg"');
    expect(html).toContain("https://hydra-mac.tail1234.ts.net");
    expect(html).toContain("Tailscale HTTPS");
    expect(html).toContain("Generated 100% locally");
    expect(html).toContain("iOS (Safari)");
    expect(html).toContain("Android (Chrome)");
    expect(html).not.toContain("super_secret_tok");
    expect(html).not.toContain("jwt=leak");
    expect(html).not.toContain('data-testid="mobile-insecure-origin-warning"');
  });

  it("displays an explicit warning when served over non-loopback plain HTTP", () => {
    const html = renderToStaticMarkup(
      <MobileTailscaleSection hubOriginOverride="http://100.64.0.10:8080" />
    );

    expect(html).toContain('data-testid="mobile-insecure-origin-warning"');
    expect(html).toContain("Insecure HTTP");
    expect(html).toContain("Browser Secure Context is inactive over plain HTTP");
  });

  it("renders localized zh-CN copy cleanly", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <MobileTailscaleSection hubOriginOverride="https://hydra-mac.tail1234.ts.net" />
      </I18nProvider>
    );

    expect(html).toContain("移动与组网访问");
    expect(html).toContain("添加到手机主屏幕（PWA）");
    expect(html).toContain("100% 本地前端生成");
  });
});
