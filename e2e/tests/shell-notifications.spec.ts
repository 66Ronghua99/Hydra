import { spawnSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

interface DesktopNativeCall {
  cmd: string;
  args?: Record<string, unknown>;
}

interface DesktopBridgeMockControl {
  permission: "default" | "granted" | "denied" | "unsupported";
  nextRequestResult: "default" | "granted" | "denied" | "unsupported";
  unfocused: boolean;
  calls: DesktopNativeCall[];
  sent: Array<{ title: string; body: string; tag?: string; target_json?: string }>;
  focusCalls: number;
  clearSent: () => void;
}

interface MobileBridgeMockControl {
  permission: "default" | "granted" | "denied" | "unsupported";
  nextRequestResult: "default" | "granted" | "denied" | "unsupported";
  unfocused: boolean;
  getPermCalls: number;
  requestPermCalls: number;
  sent: Array<{ title: string; body: string; tag?: string; target?: unknown }>;
  clearSent: () => void;
}

declare global {
  interface Window {
    __hydraDesktopNotifMock?: DesktopBridgeMockControl;
    __hydraMobileNotifMock?: MobileBridgeMockControl;
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
    __HYDRA_MOBILE_BRIDGE__?: {
      isNativeMobile?: boolean;
      getNotificationPermission?: () => Promise<string>;
      requestNotificationPermission?: () => Promise<string>;
      sendNotification?: (payload: {
        title: string;
        body: string;
        tag?: string;
        target?: unknown;
      }) => Promise<boolean>;
      downloadUrl?: (url: string, filename: string) => Promise<boolean> | boolean;
      saveFileBase64?: (
        base64: string,
        filename: string,
        mimeType?: string
      ) => Promise<boolean> | boolean;
    };
    __HYDRA_MOBILE_BRIDGE_BACK__?: () => boolean;
    __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (targetJson: unknown) => boolean;
  }
}

async function installDesktopTauriNotificationMock(
  page: Page,
  initialPermission: "default" | "granted" | "denied" = "default",
): Promise<void> {
  await page.addInitScript((defaultPerm: "default" | "granted" | "denied") => {
    const PERM_KEY = "__hydra_e2e_desktop_notif_perm";
    const stored = window.sessionStorage.getItem(PERM_KEY);
    let currentPerm: "default" | "granted" | "denied" | "unsupported" =
      stored === "granted" || stored === "denied" || stored === "default" ? stored : defaultPerm;
    window.sessionStorage.setItem(PERM_KEY, currentPerm);

    const control: DesktopBridgeMockControl = {
      get permission() {
        return currentPerm;
      },
      set permission(val) {
        currentPerm = val;
        window.sessionStorage.setItem(PERM_KEY, val);
      },
      nextRequestResult: "granted",
      unfocused: false,
      calls: [],
      sent: [],
      focusCalls: 0,
      clearSent() {
        control.sent.length = 0;
      },
    };

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (control.unfocused ? "hidden" : "visible"),
    });
    Object.defineProperty(document, "hasFocus", {
      configurable: true,
      value: () => !control.unfocused,
    });

    window.__TAURI_INTERNALS__ = {
      async invoke(cmd: string, args?: Record<string, unknown>) {
        control.calls.push({ cmd, args });
        if (cmd === "get_native_notification_permission") {
          return currentPerm;
        }
        if (cmd === "request_native_notification_permission") {
          currentPerm = control.nextRequestResult;
          window.sessionStorage.setItem(PERM_KEY, currentPerm);
          return currentPerm;
        }
        if (cmd === "send_native_notification") {
          const payload = (args?.payload ?? {}) as {
            title: string;
            body: string;
            tag?: string;
            target_json?: string;
          };
          control.sent.push(payload);
          return null;
        }
        if (cmd === "focus_main_window") {
          control.focusCalls += 1;
          return null;
        }
        throw new Error(`unexpected tauri cmd: ${cmd}`);
      },
    };
    window.__hydraDesktopNotifMock = control;
  }, initialPermission);
}

async function installAndroidNotificationMock(
  page: Page,
  opts: {
    initialPermission?: "default" | "granted" | "denied";
    withMethods?: boolean;
  } = {},
): Promise<void> {
  await page.addInitScript(
    (cfg: { initialPermission: "default" | "granted" | "denied"; withMethods: boolean }) => {
      const PERM_KEY = "__hydra_e2e_android_notif_perm";
      const stored = window.sessionStorage.getItem(PERM_KEY);
      let currentPerm: "default" | "granted" | "denied" | "unsupported" =
        stored === "granted" || stored === "denied" || stored === "default"
          ? stored
          : cfg.initialPermission;
      window.sessionStorage.setItem(PERM_KEY, currentPerm);

      const control: MobileBridgeMockControl = {
        get permission() {
          return currentPerm;
        },
        set permission(val) {
          currentPerm = val;
          window.sessionStorage.setItem(PERM_KEY, val);
        },
        nextRequestResult: "granted",
        unfocused: false,
        getPermCalls: 0,
        requestPermCalls: 0,
        sent: [],
        clearSent() {
          control.sent.length = 0;
        },
      };

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (control.unfocused ? "hidden" : "visible"),
      });
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        value: () => !control.unfocused,
      });

      if (cfg.withMethods) {
        window.__HYDRA_MOBILE_BRIDGE__ = {
          isNativeMobile: true,
          async getNotificationPermission() {
            control.getPermCalls += 1;
            return currentPerm;
          },
          async requestNotificationPermission() {
            control.requestPermCalls += 1;
            currentPerm = control.nextRequestResult;
            window.sessionStorage.setItem(PERM_KEY, currentPerm);
            return currentPerm;
          },
          async sendNotification(payload) {
            control.sent.push(payload);
            return true;
          },
        };
      } else {
        window.__HYDRA_MOBILE_BRIDGE__ = {
          isNativeMobile: true,
        };
      }
      window.__hydraMobileNotifMock = control;
    },
    {
      initialPermission: opts.initialPermission ?? "default",
      withMethods: opts.withMethods ?? true,
    },
  );
}

async function openDesktopSettingsNotifications(page: Page, locale: "en" | "zh-CN" = "en") {
  const settingsBtnName = locale === "zh-CN" ? "设置" : "Settings";
  const notifTabName = locale === "zh-CN" ? "通知" : "Notifications";
  await page.getByRole("button", { name: settingsBtnName }).first().click();
  const dialog = page.getByRole("dialog", { name: settingsBtnName });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: notifTabName }).click();
  await expect(dialog.getByTestId("notifications-settings-section")).toBeVisible();
  return dialog;
}

async function openMobileSettingsNotifications(page: Page, locale: "en" | "zh-CN" = "en") {
  const settingsBtnName = locale === "zh-CN" ? "设置" : "Settings";
  await page.getByRole("button", { name: settingsBtnName }).first().click();
  const dialog = page.getByRole("dialog", { name: settingsBtnName });
  await expect(dialog.getByTestId("mobile-settings-index")).toBeVisible();
  await dialog.getByTestId("mobile-settings-row-notifications").click();
  await expect(dialog.getByTestId("notifications-settings-section")).toBeVisible();
  return dialog;
}

test.describe("Shell-Aware Native Notifications (Desktop Tauri v2 & Android WebView)", () => {
  test("Desktop Tauri shell: async permission flow, OS settings denied guide (EN/zh-CN, zero address-bar wording), test notification, and live WS native dispatch", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installDesktopTauriNotificationMock(page, "default");
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Must never auto-request permission on load.
    const autoReqCalls = await page.evaluate(
      () =>
        window.__hydraDesktopNotifMock?.calls.filter(
          (c) => c.cmd === "request_native_notification_permission",
        ).length ?? -1,
    );
    expect(autoReqCalls).toBe(0);

    // 1. EN default state -> Desktop shell copy, zero browser/address-bar wording.
    const dialog = await openDesktopSettingsNotifications(page, "en");
    const section = dialog.getByTestId("notifications-settings-section");
    await expect(section).toHaveAttribute("data-shell", "desktop");
    await expect(section).toContainText("System Desktop Notifications");
    await expect(section).toContainText("Enable System Notifications");
    const enDefaultText = (await section.innerText()).toLowerCase();
    expect(enDefaultText).not.toContain("address bar");
    expect(enDefaultText).not.toContain("browser");

    // 2. Request native permission (default -> granted) and send native test notification.
    await dialog.getByTestId("notifications-request-permission-btn").click();
    await expect(dialog.getByTestId("notifications-permission-badge")).toContainText("Enabled");
    await expect(dialog.getByTestId("notifications-send-test-btn")).toBeVisible();

    await dialog.getByTestId("notifications-send-test-btn").click();
    await expect(dialog.getByTestId("notifications-test-status")).toContainText(
      "Test notification sent.",
    );
    const desktopSent = await page.evaluate(() => window.__hydraDesktopNotifMock?.sent ?? []);
    expect(desktopSent).toHaveLength(1);
    expect(desktopSent[0]).toMatchObject({
      title: "Hydra System Notifications",
      tag: "hydra-test-notification",
    });

    // 3. Flip OS permission to denied -> focus refresh shows System Settings guide + Re-check button.
    await page.evaluate(() => {
      if (window.__hydraDesktopNotifMock) {
        window.__hydraDesktopNotifMock.permission = "denied";
      }
      window.dispatchEvent(new Event("focus"));
    });
    const deniedGuide = dialog.getByTestId("notifications-denied-guide");
    await expect(deniedGuide).toBeVisible();
    await expect(deniedGuide).toContainText("System Settings → Notifications → Hydra");
    await expect(dialog.getByTestId("notifications-recheck-permission-btn")).toBeVisible();
    const enDeniedText = (await section.innerText()).toLowerCase();
    expect(enDeniedText).not.toContain("address bar");
    expect(enDeniedText).not.toContain("browser");

    // 4. Switch to zh-CN and verify exact Chinese System Settings guidance without 地址栏/浏览器.
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const zhDialog = await openDesktopSettingsNotifications(page, "zh-CN");
    const zhSection = zhDialog.getByTestId("notifications-settings-section");
    await expect(zhSection).toHaveAttribute("data-shell", "desktop");
    await expect(zhSection).toContainText("系统桌面通知");
    await expect(zhDialog.getByTestId("notifications-denied-guide")).toContainText(
      "前往系统设置 → 通知 → Hydra 允许通知",
    );
    const zhDeniedText = await zhSection.innerText();
    expect(zhDeniedText).not.toContain("地址栏");
    expect(zhDeniedText).not.toContain("浏览器");

    // 5. Grant in OS and click "重新检查权限" -> immediately recovers to 已开启.
    await page.evaluate(() => {
      if (window.__hydraDesktopNotifMock) {
        window.__hydraDesktopNotifMock.permission = "granted";
      }
    });
    await zhDialog.getByTestId("notifications-recheck-permission-btn").click();
    await expect(zhDialog.getByTestId("notifications-permission-badge")).toContainText("已开启");
    await expect(zhDialog.getByTestId("notifications-send-test-btn")).toBeVisible();
    await zhDialog.getByRole("button", { name: "关闭设置" }).click();
    await expect(zhDialog).toBeHidden();

    // 6. Real WS event (task.ask_opened) while unfocused dispatches via send_native_notification with target_json.
    await page.evaluate(() => {
      if (window.__hydraDesktopNotifMock) {
        window.__hydraDesktopNotifMock.unfocused = true;
        window.__hydraDesktopNotifMock.clearSent();
      }
    });
    const taskTitle = "E2E_DESKTOP_TAURI_NATIVE_NOTIF";
    const taskRes = spawnSync(
      qaEnv.hydraBin,
      [
        "--sock",
        qaEnv.controlSockPath,
        "task",
        "create",
        "--type",
        "qa.check",
        "--title",
        taskTitle,
        "--bot",
        "qa-worker-bot",
      ],
      { encoding: "utf8" },
    );
    expect(taskRes.status, `hydra task create failed: ${taskRes.stdout}\n${taskRes.stderr}`).toBe(0);

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            window.__hydraDesktopNotifMock?.sent.find((n) => n.tag?.startsWith("hydra-tasks-")) ??
            null,
        ),
      )
      .toMatchObject({
        body: expect.stringContaining(taskTitle),
      });

    const targetJson = await page.evaluate(
      () =>
        window.__hydraDesktopNotifMock?.sent.find((n) => n.tag?.startsWith("hydra-tasks-"))
          ?.target_json ?? "",
    );
    expect(JSON.parse(targetJson)).toEqual({
      kind: "tasks",
      machineId: qaEnv.machineId,
    });
  });

  test("Android Mobile shell (390x844): async permission flow, OS settings guide (EN/zh-CN), live bridge dispatch, and validated notification tap navigation", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installAndroidNotificationMock(page, { initialPermission: "default", withMethods: true });
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    expect(await page.evaluate(() => window.__hydraMobileNotifMock?.requestPermCalls ?? -1)).toBe(
      0,
    );

    // 1. Mobile 390x844 Settings -> Notifications (EN): zero horizontal overflow, Android copy.
    const dialog = await openMobileSettingsNotifications(page, "en");
    const section = dialog.getByTestId("notifications-settings-section");
    await expect(section).toHaveAttribute("data-shell", "mobile_android");
    await expect(dialog.getByTestId("notifications-request-permission-btn")).toContainText(
      "Enable App Notifications",
    );
    const enText = (await section.innerText()).toLowerCase();
    expect(enText).not.toContain("address bar");
    expect(enText).not.toContain("browser");

    const overflow = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1);

    // 2. Grant permission & send test via __HYDRA_MOBILE_BRIDGE__.sendNotification.
    await dialog.getByTestId("notifications-request-permission-btn").click();
    await expect(dialog.getByTestId("notifications-permission-badge")).toContainText("Enabled");
    await dialog.getByTestId("notifications-send-test-btn").click();
    await expect(dialog.getByTestId("notifications-test-status")).toContainText(
      "Test notification sent.",
    );
    const testCalls = await page.evaluate(() => window.__hydraMobileNotifMock?.sent ?? []);
    expect(testCalls).toHaveLength(1);
    expect(testCalls[0]).toMatchObject({
      title: "Hydra App Notifications",
      tag: "hydra-test-notification",
    });

    // 3. Denied state in zh-CN shows Android Settings path + Re-check button, zero 地址栏/浏览器.
    await page.evaluate(() => {
      if (window.__hydraMobileNotifMock) {
        window.__hydraMobileNotifMock.permission = "denied";
      }
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const zhDialog = await openMobileSettingsNotifications(page, "zh-CN");
    const zhSection = zhDialog.getByTestId("notifications-settings-section");
    await expect(zhDialog.getByTestId("notifications-denied-guide")).toContainText(
      "前往系统设置 → 应用 → Hydra → 通知开启权限",
    );
    const zhText = await zhSection.innerText();
    expect(zhText).not.toContain("地址栏");
    expect(zhText).not.toContain("浏览器");

    // Re-check recovers to granted.
    await page.evaluate(() => {
      if (window.__hydraMobileNotifMock) {
        window.__hydraMobileNotifMock.permission = "granted";
      }
    });
    await zhDialog.getByTestId("notifications-recheck-permission-btn").click();
    await expect(zhDialog.getByTestId("notifications-permission-badge")).toContainText("已开启");
    await zhDialog.getByRole("button", { name: "关闭设置" }).click();
    await expect(zhDialog).toBeHidden();

    // 4. Live WS event while unfocused dispatches via Android bridge with target object.
    await page.evaluate(() => {
      if (window.__hydraMobileNotifMock) {
        window.__hydraMobileNotifMock.unfocused = true;
        window.__hydraMobileNotifMock.clearSent();
      }
    });
    const taskTitle = "E2E_ANDROID_BRIDGE_NOTIF_TAP";
    const taskRes = spawnSync(
      qaEnv.hydraBin,
      [
        "--sock",
        qaEnv.controlSockPath,
        "task",
        "create",
        "--type",
        "qa.check",
        "--title",
        taskTitle,
        "--bot",
        "qa-worker-bot",
      ],
      { encoding: "utf8" },
    );
    expect(taskRes.status, `hydra task create failed: ${taskRes.stdout}\n${taskRes.stderr}`).toBe(0);

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            window.__hydraMobileNotifMock?.sent.find((n) => n.tag?.startsWith("hydra-tasks-")) ??
            null,
        ),
      )
      .toMatchObject({
        body: expect.stringContaining(taskTitle),
        target: { kind: "tasks", machineId: qaEnv.machineId },
      });

    // 5. Invalid notification tap payload is rejected safely; valid tap navigates to Workflow task ask!
    const badTap = await page.evaluate(() =>
      window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?.(
        '{"kind":"shell","machineId":"evil"}',
      ),
    );
    expect(badTap).toBe(false);
    await expect(page.getByTestId("tasks-main-pane")).toHaveCount(0);

    const validTap = await page.evaluate((machineId) => {
      return window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?.(
        JSON.stringify({ kind: "tasks", machineId }),
      );
    }, qaEnv.machineId);
    expect(validTap).toBe(true);
    const tasksPane = page.getByTestId("tasks-main-pane");
    await expect(tasksPane).toBeVisible({ timeout: 15_000 });
    await expect(tasksPane.getByText(`Approve starting task "${taskTitle}"`)).toBeVisible();
  });

  test("Older Android shell without notification bridge methods degrades gracefully without browser/address-bar copy", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installAndroidNotificationMock(page, { withMethods: false });
    await loginAndUnlock(page, qaEnv);

    const dialog = await openMobileSettingsNotifications(page, "en");
    const section = dialog.getByTestId("notifications-settings-section");
    await expect(section).toHaveAttribute("data-shell", "mobile_android");
    await expect(dialog.getByTestId("notifications-permission-badge")).toContainText("Unsupported");
    await expect(dialog.getByTestId("notifications-unsupported-guide")).toContainText(
      "native notification bridge",
    );
    const text = (await section.innerText()).toLowerCase();
    expect(text).not.toContain("address bar");
    expect(text).not.toContain("web notifications api");
    expect(text).not.toContain("browser");
  });
});
