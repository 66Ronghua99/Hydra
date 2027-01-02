import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n/index.js";
import { DEFAULT_BROWSER_NOTIFICATION_PREFERENCES } from "../../utils/browserNotifications.js";
import { NotificationsSettingsSection } from "./NotificationsSettingsSection.js";

describe("NotificationsSettingsSection", () => {
  it("renders permission CTA in default state and all 5 switches (EN & ZH-CN)", () => {
    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{ supported: true, secureContext: true, permission: "default" }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );

    expect(htmlEn).toContain('data-testid="notifications-settings-section"');
    expect(htmlEn).toContain('data-testid="notifications-permission-badge"');
    expect(htmlEn).toContain("Not Enabled");
    expect(htmlEn).toContain('data-testid="notifications-request-permission-btn"');
    expect(htmlEn).toContain("Enable Desktop Notifications");
    expect(htmlEn).not.toContain('data-testid="notifications-send-test-btn"');
    expect(htmlEn).not.toContain('data-testid="notifications-denied-guide"');
    expect(htmlEn).toContain('data-testid="notifications-toggle-enabled"');
    expect(htmlEn).toContain('data-testid="notifications-toggle-unfocused"');
    expect(htmlEn).toContain('data-testid="notifications-toggle-cat-coworkers"');
    expect(htmlEn).toContain('data-testid="notifications-toggle-cat-sessions"');
    expect(htmlEn).toContain('data-testid="notifications-toggle-cat-tasks"');
    expect(htmlEn).toContain('data-testid="notifications-delivery-note"');
    expect(htmlEn).toContain("ntfy");

    const htmlZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <NotificationsSettingsSection
          initialSupport={{ supported: true, secureContext: true, permission: "default" }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(htmlZh).toContain("开启桌面通知");
    expect(htmlZh).toContain("仅在后台标签页或窗口失焦时提醒");
    expect(htmlZh).toContain("群聊 @你 与告警");
    expect(htmlZh).toContain("会话审批与完成");
    expect(htmlZh).toContain("Bot 任务提醒");
  });

  it("renders Send Test Notification button when permission is granted", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{ supported: true, secureContext: true, permission: "granted" }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(html).toContain("Enabled");
    expect(html).toContain('data-testid="notifications-send-test-btn"');
    expect(html).toContain("Send Test Notification");
    expect(html).not.toContain('data-testid="notifications-request-permission-btn"');
  });

  it("renders unblock instructions without an enable button when permission is denied", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{ supported: true, secureContext: true, permission: "denied" }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(html).toContain("Blocked by Browser");
    expect(html).toContain('data-testid="notifications-denied-guide"');
    expect(html).not.toContain('data-testid="notifications-request-permission-btn"');
    expect(html).not.toContain('data-testid="notifications-send-test-btn"');
  });

  it("renders insecure context and missing API guidance cleanly in unsupported states", () => {
    const htmlInsecure = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{
            supported: false,
            secureContext: false,
            permission: "unsupported",
            reason: "insecure_context",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(htmlInsecure).toContain('data-testid="notifications-unsupported-guide"');
    expect(htmlInsecure).toContain("secure context");

    const htmlCompact = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          compactMobileHeader={true}
          initialSupport={{
            supported: false,
            secureContext: true,
            permission: "unsupported",
            reason: "no_api",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(htmlCompact).toContain('data-testid="notifications-permission-badge"');
    expect(htmlCompact).toContain("Web Notifications API");
  });

  it("renders desktop shell copy without browser/address-bar wording across default, denied, granted, and unsupported (EN & ZH-CN)", () => {
    const desktopDeniedZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "desktop",
            supported: true,
            secureContext: true,
            permission: "denied",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(desktopDeniedZh).toContain('data-shell="desktop"');
    expect(desktopDeniedZh).toContain("系统桌面通知");
    expect(desktopDeniedZh).toContain("前往系统设置 → 通知 → Hydra 允许通知");
    expect(desktopDeniedZh).toContain('data-testid="notifications-recheck-permission-btn"');
    expect(desktopDeniedZh).toContain("重新检查权限");
    expect(desktopDeniedZh).not.toContain("地址栏");
    expect(desktopDeniedZh).not.toContain("浏览器");

    const desktopDeniedEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "desktop",
            supported: true,
            secureContext: true,
            permission: "denied",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(desktopDeniedEn).toContain("System Desktop Notifications");
    expect(desktopDeniedEn).toContain("System Settings → Notifications → Hydra");
    expect(desktopDeniedEn).toContain('data-testid="notifications-recheck-permission-btn"');
    expect(desktopDeniedEn.toLowerCase()).not.toContain("address bar");
    expect(desktopDeniedEn.toLowerCase()).not.toContain("browser");

    const desktopDefaultZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "desktop",
            supported: true,
            secureContext: true,
            permission: "default",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(desktopDefaultZh).toContain("开启系统通知");
    expect(desktopDefaultZh).not.toContain("地址栏");
    expect(desktopDefaultZh).not.toContain("浏览器");

    const desktopUnsupportedEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "desktop",
            supported: false,
            secureContext: true,
            permission: "unsupported",
            reason: "bridge_unavailable",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(desktopUnsupportedEn).toContain("native notification bridge");
    expect(desktopUnsupportedEn.toLowerCase()).not.toContain("address bar");
    expect(desktopUnsupportedEn.toLowerCase()).not.toContain("browser");
  });

  it("renders mobile_android shell copy without browser/address-bar wording across default, denied, and unsupported (EN & ZH-CN)", () => {
    const mobileDeniedZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "mobile_android",
            supported: true,
            secureContext: true,
            permission: "denied",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(mobileDeniedZh).toContain('data-shell="mobile_android"');
    expect(mobileDeniedZh).toContain("应用系统通知");
    expect(mobileDeniedZh).toContain("前往系统设置 → 应用 → Hydra → 通知开启权限");
    expect(mobileDeniedZh).toContain('data-testid="notifications-recheck-permission-btn"');
    expect(mobileDeniedZh).not.toContain("地址栏");
    expect(mobileDeniedZh).not.toContain("浏览器");

    const mobileDeniedEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "mobile_android",
            supported: true,
            secureContext: true,
            permission: "denied",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(mobileDeniedEn).toContain("App System Notifications");
    expect(mobileDeniedEn).toContain("System Settings → Apps → Hydra → Notifications");
    expect(mobileDeniedEn).toContain('data-testid="notifications-recheck-permission-btn"');
    expect(mobileDeniedEn.toLowerCase()).not.toContain("address bar");
    expect(mobileDeniedEn.toLowerCase()).not.toContain("browser");

    const mobileUnsupportedZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <NotificationsSettingsSection
          initialSupport={{
            shell: "mobile_android",
            supported: false,
            secureContext: true,
            permission: "unsupported",
            reason: "bridge_unavailable",
          }}
          initialPreferences={DEFAULT_BROWSER_NOTIFICATION_PREFERENCES}
        />
      </I18nProvider>
    );
    expect(mobileUnsupportedZh).toContain("Android 客户端");
    expect(mobileUnsupportedZh).not.toContain("地址栏");
    expect(mobileUnsupportedZh).not.toContain("浏览器");
  });
});
