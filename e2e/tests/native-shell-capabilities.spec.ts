import type { Page } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

interface SwTrackingState {
  registerCalls: string[];
  unregisterCalls: number;
}

interface DesktopDownloadRecord {
  filename: string;
  data_base64: string;
  mime_type?: string;
}

interface AndroidDownloadRecord {
  base64: string;
  filename: string;
  mimeType?: string;
}

declare global {
  interface Window {
    __hydraSwTrack?: SwTrackingState;
    __hydraDesktopDownloads?: DesktopDownloadRecord[];
    __hydraAndroidBase64Downloads?: AndroidDownloadRecord[];
    __hydraAndroidUrlDownloads?: Array<{ url: string; filename: string }>;
    __hydraExecCopyCaptured?: string[];
  }
}

async function installDesktopShellHarness(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const swTrack: SwTrackingState = { registerCalls: [], unregisterCalls: 0 };
    window.__hydraSwTrack = swTrack;
    window.__hydraDesktopDownloads = [];
    window.__hydraExecCopyCaptured = [];

    const mockSw = {
      async register(url: string) {
        swTrack.registerCalls.push(String(url));
        return {};
      },
      async getRegistrations() {
        return [
          {
            async unregister() {
              swTrack.unregisterCalls += 1;
              return true;
            },
          },
        ];
      },
    };
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: mockSw,
      });
    } catch {
      // WebKit may mark navigator.serviceWorker non-configurable in some contexts.
    }

    // Force clipboard.writeText to reject so execCommand("copy") fallback is exercised end-to-end.
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText() {
            throw new DOMException("Denied in WebView", "NotAllowedError");
          },
          async readText() {
            throw new DOMException("Denied in WebView", "NotAllowedError");
          },
        },
      });
    } catch {
      // Ignore if non-configurable.
    }

    const origExecCommand = document.execCommand?.bind(document);
    document.execCommand = ((cmd: string) => {
      if (cmd === "copy") {
        const active = document.activeElement as HTMLTextAreaElement | null;
        if (active && typeof active.value === "string") {
          window.__hydraExecCopyCaptured?.push(active.value);
          return true;
        }
      }
      return origExecCommand ? origExecCommand(cmd) : false;
    }) as Document["execCommand"];

    window.__TAURI_INTERNALS__ = {
      async invoke(cmd: string, args?: Record<string, unknown>) {
        if (cmd === "get_native_notification_permission") return "default";
        if (cmd === "request_native_notification_permission") return "granted";
        if (cmd === "send_native_notification") return null;
        if (cmd === "focus_main_window") return null;
        if (cmd === "save_desktop_download") {
          const payload = (args?.payload ?? {}) as DesktopDownloadRecord;
          window.__hydraDesktopDownloads?.push(payload);
          return payload.filename;
        }
        throw new Error(`unexpected tauri cmd: ${cmd}`);
      },
    };
  });
}

async function installAndroidShellHarness(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const swTrack: SwTrackingState = { registerCalls: [], unregisterCalls: 0 };
    window.__hydraSwTrack = swTrack;
    window.__hydraAndroidBase64Downloads = [];
    window.__hydraAndroidUrlDownloads = [];
    window.__hydraExecCopyCaptured = [];

    const mockSw = {
      async register(url: string) {
        swTrack.registerCalls.push(String(url));
        return {};
      },
      async getRegistrations() {
        return [
          {
            async unregister() {
              swTrack.unregisterCalls += 1;
              return true;
            },
          },
        ];
      },
    };
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: mockSw,
      });
    } catch {
      // Ignore if non-configurable.
    }

    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText() {
            throw new DOMException("Denied in Android WebView", "NotAllowedError");
          },
          async readText() {
            throw new DOMException("Denied in Android WebView", "NotAllowedError");
          },
        },
      });
    } catch {
      // Ignore if non-configurable.
    }

    const origExecCommand = document.execCommand?.bind(document);
    document.execCommand = ((cmd: string) => {
      if (cmd === "copy") {
        const active = document.activeElement as HTMLTextAreaElement | null;
        if (active && typeof active.value === "string") {
          window.__hydraExecCopyCaptured?.push(active.value);
          return true;
        }
      }
      return origExecCommand ? origExecCommand(cmd) : false;
    }) as Document["execCommand"];

    window.__HYDRA_MOBILE_BRIDGE__ = {
      isNativeMobile: true,
      async getNotificationPermission() {
        return "default";
      },
      async requestNotificationPermission() {
        return "granted";
      },
      async sendNotification() {
        return true;
      },
      // Truthfully mirrors apps/mobile/src/bridge/mobileWebBridge.ts:289 (rejects blob:/data:)
      async downloadUrl(url: string, filename: string) {
        if (!url || /^(?:blob|data):/i.test(url)) {
          return false;
        }
        window.__hydraAndroidUrlDownloads?.push({ url, filename });
        return true;
      },
      async saveFileBase64(base64: string, filename: string, mimeType?: string) {
        window.__hydraAndroidBase64Downloads?.push({ base64, filename, mimeType });
        return true;
      },
    };
  });
}

async function openCoworkersView(page: Page, isMobile: boolean): Promise<void> {
  if (isMobile) {
    const mobileBtn = page.getByTestId("mobile-nav-coworkers");
    await expect(mobileBtn).toBeVisible({ timeout: 15_000 });
    await mobileBtn.click();
  } else {
    const desktopBtn = page.getByRole("button", { name: /^Coworkers/i }).first();
    await expect(desktopBtn).toBeVisible({ timeout: 15_000 });
    await desktopBtn.click();
  }
  await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
}

async function ensureCoworker(
  page: Page,
  opts: { id: string; name: string; title: string },
): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  if (
    await page
      .getByTestId(`coworker-card-${opts.id}`)
      .isVisible()
      .catch(() => false)
  ) {
    return;
  }
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(opts.name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(opts.id);
  await dialog.getByLabel("Title", { exact: true }).fill(opts.title);
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill(`# ${opts.name}\nConcise.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

test.describe("Native Shell Compatibility (Desktop Tauri v2 & Android WebView)", () => {
  test("Desktop Tauri shell: skips SW & cleans stale SW, routes coworker bundle download to save_desktop_download, uses clipboard fallback, and shows shell-aware Settings tab", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installDesktopShellHarness(page);
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. SW registration is skipped and stale SW is unregistered.
    await expect
      .poll(() => page.evaluate(() => window.__hydraSwTrack?.unregisterCalls ?? 0))
      .toBeGreaterThanOrEqual(1);
    expect(await page.evaluate(() => window.__hydraSwTrack?.registerCalls.length ?? -1)).toBe(0);

    // 2. SettingsModal uses shell-aware "System Notifications" copy (no Browser/PWA subtitle).
    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "System Notifications" }).click();
    await expect(settingsDialog.getByTestId("notifications-settings-section")).toBeVisible();
    const settingsText = (await settingsDialog.innerText()).toLowerCase();
    expect(settingsText).not.toContain("browser & desktop pwa");
    await settingsDialog.getByRole("button", { name: "Close settings" }).click();
    await expect(settingsDialog).toBeHidden();

    // 3. Coworker export: JSON download routes through Tauri save_desktop_download & clipboard copy uses execCommand fallback.
    await openCoworkersView(page, false);
    await ensureCoworker(page, { id: "ns-desktop-dev", name: "Shell Dev", title: "Engineer" });
    await page.getByTestId("coworker-card-ns-desktop-dev").click();
    await expect(page.getByRole("button", { name: "Close coworker drawer" })).toBeVisible();

    await page.getByTestId("profile-transfer-menu-btn").click();
    await page.getByTestId("profile-transfer-download").click();

    await expect
      .poll(() => page.evaluate(() => window.__hydraDesktopDownloads?.length ?? 0))
      .toBe(1);
    const saved = await page.evaluate(() => window.__hydraDesktopDownloads?.[0] ?? null);
    expect(saved?.filename).toMatch(/\.json$/);
    expect(saved?.mime_type).toContain("application/json");
    const decodedJson = Buffer.from(saved?.data_base64 ?? "", "base64").toString("utf8");
    expect(decodedJson).toContain("ns-desktop-dev");

    // Copy JSON falls back cleanly to execCommand("copy") when navigator.clipboard.writeText rejects.
    await page.getByTestId("profile-transfer-menu-btn").click();
    await page.getByTestId("profile-transfer-copy").click();
    await expect
      .poll(() => page.evaluate(() => window.__hydraExecCopyCaptured?.length ?? 0))
      .toBeGreaterThanOrEqual(1);
    const copied = await page.evaluate(() => window.__hydraExecCopyCaptured?.at(-1) ?? "");
    expect(copied).toContain("ns-desktop-dev");
  });

  test("Android 390x844 shell: skips SW, saves Blob via saveFileBase64, handles paste fallback, and consumes hardware back layer-by-layer (Confirm -> Settings -> Workroom)", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installAndroidShellHarness(page);
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // 1. SW registration is skipped and stale SW is unregistered.
    await expect
      .poll(() => page.evaluate(() => window.__hydraSwTrack?.unregisterCalls ?? 0))
      .toBeGreaterThanOrEqual(1);
    expect(await page.evaluate(() => window.__hydraSwTrack?.registerCalls.length ?? -1)).toBe(0);

    // 2. Coworker export routes Blob JSON to Android saveFileBase64 (NOT rejected downloadUrl("blob:...")).
    await openCoworkersView(page, true);
    await ensureCoworker(page, { id: "ns-android-dev", name: "Android Dev", title: "Engineer" });
    await page.getByTestId("coworker-card-ns-android-dev").click();
    await page.getByTestId("profile-transfer-menu-btn").click();
    await page.getByTestId("profile-transfer-download").click();

    await expect
      .poll(() => page.evaluate(() => window.__hydraAndroidBase64Downloads?.length ?? 0))
      .toBe(1);
    const androidSaved = await page.evaluate(
      () => window.__hydraAndroidBase64Downloads?.[0] ?? null,
    );
    expect(androidSaved?.filename).toMatch(/\.json$/);
    expect(androidSaved?.mimeType).toContain("application/json");
    const decoded = Buffer.from(androidSaved?.base64 ?? "", "base64").toString("utf8");
    expect(decoded).toContain("ns-android-dev");
    expect(await page.evaluate(() => window.__hydraAndroidUrlDownloads?.length ?? -1)).toBe(0);

    // 3. Import modal Paste Clipboard button gracefully focuses textarea & guides manual paste when readText rejects.
    const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
    if (await closeProfileBtn.isVisible().catch(() => false)) {
      await closeProfileBtn.click();
    }
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByTestId("roster-import-btn").click();
    const transferModal = page.getByTestId("coworker-transfer-modal");
    await expect(transferModal).toBeVisible();
    await transferModal.getByRole("button", { name: /Paste/i }).click();
    await expect(transferModal.getByTestId("transfer-parse-error")).toContainText("Cmd/Ctrl+V");
    const isTextareaFocused = await page.evaluate(
      () =>
        document.activeElement?.getAttribute("data-testid") === "transfer-json-textarea",
    );
    expect(isTextareaFocused).toBe(true);

    // Hardware Back closes CoworkerTransferModal cleanly without exiting Coworkers view.
    const closedTransfer = await page.evaluate(() =>
      window.__HYDRA_MOBILE_BRIDGE_BACK__?.() ?? false,
    );
    expect(closedTransfer).toBe(true);
    await expect(transferModal).toBeHidden();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();

    // 4. Create Workroom -> open WorkroomSettingsModal -> open Delete ConfirmActionModal ->
    //    Hardware Back closes Confirm first (Settings stays open), second Back closes Settings (Workroom stays open!).
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const newRoomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(newRoomModal).toBeVisible();
    await newRoomModal.getByLabel("Workroom Title").fill("Android Back Stack Room");
    await newRoomModal.getByLabel(/Goal/i).fill("Verify layered hardware back key behavior.");
    await newRoomModal
      .getByTestId("workroom-member-option-ns-android-dev")
      .getByRole("button")
      .first()
      .click();
    await newRoomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(newRoomModal).toBeHidden();
    await expect(page.getByLabel("Workroom message input")).toBeVisible({ timeout: 15_000 });

    // Open mobile right drawer -> Room Settings -> Danger Zone -> Delete Confirm dialog.
    await page.getByTestId("toggle-right-rail-btn").click();
    await expect(page.getByTestId("right-rail-settings-btn")).toBeVisible();
    await page.getByTestId("right-rail-settings-btn").click();
    const settingsModal = page.getByTestId("workroom-settings-modal");
    await expect(settingsModal).toBeVisible();

    await settingsModal.getByTestId("workroom-settings-tab-danger").click();
    await settingsModal.getByTestId("workroom-settings-delete-btn").click();
    const confirmDialog = page.getByRole("dialog", { name: /Permanently delete/i });
    await expect(confirmDialog).toBeVisible();

    // 1st hardware back press: closes top-most ConfirmActionModal ONLY; WorkroomSettingsModal remains open!
    const back1 = await page.evaluate(() => window.__HYDRA_MOBILE_BRIDGE_BACK__?.() ?? false);
    expect(back1).toBe(true);
    await expect(confirmDialog).toBeHidden();
    await expect(settingsModal).toBeVisible();

    // 2nd hardware back press: closes WorkroomSettingsModal; underlying Workroom feed remains intact!
    const back2 = await page.evaluate(() => window.__HYDRA_MOBILE_BRIDGE_BACK__?.() ?? false);
    expect(back2).toBe(true);
    await expect(settingsModal).toBeHidden();
    await expect(page.getByLabel("Workroom message input")).toBeVisible();
  });
});
