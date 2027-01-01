import { spawnSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test, waitForTurnIdle } from "../src/fixtures.js";

interface CapturedNotification {
  id: number;
  title: string;
  body: string;
  icon: string;
  tag: string;
  closed: boolean;
}

interface NotifMockControl {
  permission: NotificationPermission;
  nextRequestResult: NotificationPermission;
  unfocused: boolean;
  requestPermissionCalls: number;
  focusCalls: number;
  appBadgeHistory: number[];
  notifications: CapturedNotification[];
  clear: () => void;
  triggerClick: (index: number) => boolean;
}

declare global {
  interface Window {
    __hydraNotifMock?: NotifMockControl;
  }
}

async function installNotificationMock(
  page: Page,
  initialPermission: NotificationPermission = "default",
): Promise<void> {
  await page.addInitScript((defaultPerm: NotificationPermission) => {
    const PERM_STORAGE_KEY = "__hydra_e2e_notif_perm";
    const storedPerm = window.sessionStorage.getItem(PERM_STORAGE_KEY);
    let currentPermission: NotificationPermission =
      storedPerm === "granted" || storedPerm === "denied" || storedPerm === "default"
        ? storedPerm
        : defaultPerm;
    window.sessionStorage.setItem(PERM_STORAGE_KEY, currentPermission);

    const instances: Array<{ onclick: ((ev: Event) => unknown) | null; record: CapturedNotification }> =
      [];
    let nextId = 1;

    const control: NotifMockControl = {
      get permission() {
        return currentPermission;
      },
      set permission(val: NotificationPermission) {
        currentPermission = val;
        window.sessionStorage.setItem(PERM_STORAGE_KEY, val);
      },
      nextRequestResult: "granted",
      unfocused: false,
      requestPermissionCalls: 0,
      focusCalls: 0,
      appBadgeHistory: [],
      notifications: [],
      clear() {
        instances.length = 0;
        control.notifications.length = 0;
      },
      triggerClick(index: number) {
        const entry = instances[index];
        if (!entry) return false;
        if (typeof entry.onclick === "function") {
          entry.onclick(new Event("click"));
          return true;
        }
        return false;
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

    const origFocus = window.focus?.bind(window);
    window.focus = () => {
      control.focusCalls += 1;
      try {
        origFocus?.();
      } catch {
        // Ignore headless focus restrictions
      }
    };

    Object.defineProperty(navigator, "setAppBadge", {
      configurable: true,
      value: async (count?: number) => {
        control.appBadgeHistory.push(typeof count === "number" ? count : 1);
      },
    });
    Object.defineProperty(navigator, "clearAppBadge", {
      configurable: true,
      value: async () => {
        control.appBadgeHistory.push(0);
      },
    });

    class MockNotification {
      static get permission(): NotificationPermission {
        return currentPermission;
      }

      static async requestPermission(): Promise<NotificationPermission> {
        control.requestPermissionCalls += 1;
        currentPermission = control.nextRequestResult;
        window.sessionStorage.setItem(PERM_STORAGE_KEY, currentPermission);
        return currentPermission;
      }

      readonly title: string;
      readonly body: string;
      readonly icon: string;
      readonly tag: string;
      onclick: ((ev: Event) => unknown) | null = null;
      private readonly _record: CapturedNotification;

      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.body = options?.body ?? "";
        this.icon = options?.icon ?? "";
        this.tag = options?.tag ?? "";
        this._record = {
          id: nextId++,
          title: this.title,
          body: this.body,
          icon: this.icon,
          tag: this.tag,
          closed: false,
        };
        control.notifications.push(this._record);
        instances.push({
          get onclick() {
            return selfRef.onclick;
          },
          set onclick(fn) {
            selfRef.onclick = fn;
          },
          record: this._record,
        });
        const selfRef = this;
      }

      close() {
        this._record.closed = true;
      }
    }

    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: MockNotification,
    });
    window.__hydraNotifMock = control;
  }, initialPermission);
}

async function openDesktopSettingsNotifications(page: Page) {
  await page.getByRole("button", { name: "Settings" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Notifications" }).click();
  await expect(dialog.getByTestId("notifications-settings-section")).toBeVisible();
  return dialog;
}

async function recruitCoworker(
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
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill(`# ${opts.name}\nRespond concisely.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

async function createWorkroom(
  page: Page,
  opts: { title: string; goal: string; memberIds: string[] },
): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const roomModal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(roomModal).toBeVisible();

  await roomModal.getByLabel("Workroom Title").fill(opts.title);
  await roomModal.getByLabel(/Goal/i).fill(opts.goal);

  for (const id of opts.memberIds) {
    await roomModal
      .getByTestId(`workroom-member-option-${id}`)
      .getByRole("button")
      .first()
      .click();
  }

  await roomModal.getByRole("button", { name: "Mount Directory" }).click();
  await expect(roomModal.getByRole("button", { name: /^demo-repo(?:\s+git)?$/i })).toBeVisible();
  await roomModal.getByRole("button", { name: "Select", exact: true }).first().click();

  await roomModal.getByRole("button", { name: "Create Workroom" }).click();
  await expect(roomModal).toBeHidden();
  await expect(page.getByLabel("Workroom message input")).toBeVisible();
}

async function sendFeedMessage(page: Page, text: string): Promise<void> {
  const input = page.getByLabel("Workroom message input");
  await expect(input).toBeVisible();
  await input.fill(text);
  const sendBtn = page.getByRole("button", { name: "Send", exact: true });
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect(input).toHaveValue("");
}

test.describe("Browser & Desktop PWA Native Notifications", () => {
  test("Settings permission flow (default->granted & denied), test notification, persistence across reload, and desktop + mobile responsive layout", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installNotificationMock(page, "default");
    await loginAndUnlock(page, qaEnv);

    // Must never auto-request permission on initial page load.
    const autoCalls = await page.evaluate(() => window.__hydraNotifMock?.requestPermissionCalls ?? -1);
    expect(autoCalls).toBe(0);

    // 1. Open Settings -> Notifications in default permission state.
    const dialog = await openDesktopSettingsNotifications(page);
    await expect(dialog.getByTestId("notifications-permission-badge")).toContainText("Not Enabled");
    await expect(dialog.getByTestId("notifications-request-permission-btn")).toBeVisible();
    await expect(dialog.getByTestId("notifications-send-test-btn")).toBeHidden();
    await expect(dialog.getByTestId("notifications-delivery-note")).toContainText("ntfy");

    // 2. Explicitly grant permission via CTA button -> badge updates & Send Test appears.
    await dialog.getByTestId("notifications-request-permission-btn").click();
    await expect(dialog.getByTestId("notifications-permission-badge")).toContainText("Enabled");
    await expect(dialog.getByTestId("notifications-send-test-btn")).toBeVisible();
    expect(await page.evaluate(() => window.__hydraNotifMock?.requestPermissionCalls ?? 0)).toBe(1);

    // 3. Send test notification -> real Notification constructed + inline success feedback.
    await dialog.getByTestId("notifications-send-test-btn").click();
    await expect(dialog.getByTestId("notifications-test-status")).toContainText("Test notification sent.");
    const sentTest = await page.evaluate(() => window.__hydraNotifMock?.notifications ?? []);
    expect(sentTest).toHaveLength(1);
    expect(sentTest[0]?.icon).toBe("/icons/icon-192.png");
    expect(sentTest[0]?.tag).toBe("hydra-test-notification");

    // 4. Toggle switches and verify persistence across reload + sanitized storage payload.
    const unfocusedSwitch = dialog.getByTestId("notifications-toggle-unfocused");
    const sessionsSwitch = dialog.getByTestId("notifications-toggle-cat-sessions");
    await expect(unfocusedSwitch).toHaveAttribute("aria-checked", "true");
    await expect(sessionsSwitch).toHaveAttribute("aria-checked", "true");
    await unfocusedSwitch.click();
    await sessionsSwitch.click();
    await expect(unfocusedSwitch).toHaveAttribute("aria-checked", "false");
    await expect(sessionsSwitch).toHaveAttribute("aria-checked", "false");

    const storedJson = await page.evaluate(() =>
      window.localStorage.getItem("hydra.browserNotifications.v1"),
    );
    expect(JSON.parse(storedJson ?? "{}")).toEqual({
      enabled: true,
      onlyWhenUnfocused: false,
      categories: { coworkers: true, sessions: false, tasks: true },
    });

    // Desktop (1440x900) zero horizontal overflow inside modal & viewport.
    const desktopOverflow = await page.evaluate(() => ({
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
    }));
    expect(desktopOverflow.docScroll).toBeLessThanOrEqual(desktopOverflow.docClient + 1);

    // Reload and verify switches persisted.
    await page.reload({ waitUntil: "domcontentloaded" });
    const dialogAfterReload = await openDesktopSettingsNotifications(page);
    await expect(dialogAfterReload.getByTestId("notifications-permission-badge")).toContainText("Enabled");
    await expect(dialogAfterReload.getByTestId("notifications-toggle-unfocused")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(dialogAfterReload.getByTestId("notifications-toggle-cat-sessions")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await dialogAfterReload.getByRole("button", { name: "Close settings" }).click();
    await expect(dialogAfterReload).toBeHidden();

    // 5. Mobile (390x844) Settings index -> Notifications detail layout check (zero horizontal overflow).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Settings" }).first().click();
    const mobileDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(mobileDialog.getByTestId("mobile-settings-index")).toBeVisible();
    await mobileDialog.getByTestId("mobile-settings-row-notifications").click();
    await expect(mobileDialog.getByTestId("notifications-settings-section")).toBeVisible();
    await expect(mobileDialog.getByTestId("notifications-send-test-btn")).toBeVisible();

    const mobileOverflow = await page.evaluate(() => ({
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
    }));
    expect(mobileOverflow.docScroll).toBeLessThanOrEqual(mobileOverflow.docClient + 1);
    await mobileDialog.getByRole("button", { name: "Close settings" }).click();
    await expect(mobileDialog).toBeHidden();

    // 6. Denied state displays browser site-settings unblock guide without enable/test buttons.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.permission = "denied";
      }
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const deniedDialog = await openDesktopSettingsNotifications(page);
    await expect(deniedDialog.getByTestId("notifications-permission-badge")).toContainText(
      "Blocked by Browser",
    );
    await expect(deniedDialog.getByTestId("notifications-denied-guide")).toBeVisible();
    await expect(deniedDialog.getByTestId("notifications-request-permission-btn")).toBeHidden();
    await expect(deniedDialog.getByTestId("notifications-send-test-btn")).toBeHidden();
  });

  test("delivers live unfocused notifications for workroom/task/session events, suppresses foreground & routine coworker chatter, navigates on click, and syncs title badge", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await installNotificationMock(page, "granted");
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Ensure default preferences (enabled=true, onlyWhenUnfocused=true, all categories=true).
    await page.evaluate(() => {
      window.localStorage.removeItem("hydra.browserNotifications.v1");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: /Coworkers/i }).first()).toBeVisible({
      timeout: 15_000,
    });
    // Re-unlock vault if needed after reload.
    const unlockBtn = page.getByRole("button", { name: /^(Unlock Key|Unlock Signing Key)$/i });
    if (await unlockBtn.isVisible().catch(() => false)) {
      await unlockBtn.click();
      const unlockDialog = page.getByRole("dialog", { name: "Unlock Control Signing Key" });
      await expect(unlockDialog).toBeVisible();
      await unlockDialog.getByPlaceholder("Vault Passphrase").fill(qaEnv.vaultPassphrase);
      await unlockDialog.getByRole("button", { name: "Unlock", exact: true }).click();
      await expect(unlockDialog).toBeHidden();
    }

    // --- PART 1: Coworkers anti-noise, foreground suppression, unfocused escalation + click jump + title badge ---
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();

    await recruitCoworker(page, { id: "bn-lead", name: "Notif Lead", title: "Lead" });
    await recruitCoworker(page, { id: "bn-peer", name: "Notif Peer", title: "Engineer" });
    await createWorkroom(page, {
      title: "Browser Notif Room",
      goal: "Verify browser notification anti-noise, focus suppression, and click navigation.",
      memberIds: ["bn-lead", "bn-peer"],
    });

    // Switch to All filter so Step 1A's internal coworker message (ROUTINE_INTERNAL_NO_NOTIF) renders in the feed.
    await page.getByTestId("room-feed-filter-all").click();

    // 1A. Routine internal coworker message (while unfocused) MUST NOT fire a desktop notification.
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = true;
        window.__hydraNotifMock.clear();
      }
    });
    await page.getByRole("button", { name: "@bn-lead", exact: true }).click();
    const routineB64 = Buffer.from("ROUTINE_INTERNAL_NO_NOTIF [cw-idle]").toString("base64");
    await sendFeedMessage(
      page,
      `Internal sync [cw-send-b64:@bn-peer:${routineB64}] [cw-idle]`,
    );
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "ROUTINE_INTERNAL_NO_NOTIF" })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    expect(await page.evaluate(() => window.__hydraNotifMock?.notifications.length ?? -1)).toBe(0);

    // 1B. Focused foreground state with onlyWhenUnfocused=true MUST suppress escalation popup.
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = false;
        window.__hydraNotifMock.clear();
      }
    });
    await page.getByRole("button", { name: "@bn-peer", exact: true }).click();
    await sendFeedMessage(
      page,
      "Focused check [cw-send:@owner|escalation:FOCUSED_SUPPRESSED_ESC] [cw-idle]",
    );
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "FOCUSED_SUPPRESSED_ESC" })
        .first(),
    ).toBeVisible({ timeout: 25_000 });
    expect(await page.evaluate(() => window.__hydraNotifMock?.notifications.length ?? -1)).toBe(0);
    // Title badge still reflects active attention count (1) Hydra.
    await expect.poll(() => page.title()).toMatch(/^\(\d+\) Hydra$/);

    // Acknowledge so badge resets to clean "Hydra".
    await expect(page.getByTestId("workroom-acknowledge-btn")).toBeVisible();
    await page.getByTestId("workroom-acknowledge-btn").click();
    await expect(page.getByTestId("workroom-acknowledge-btn")).toBeHidden({ timeout: 10_000 });
    await expect.poll(() => page.title()).toBe("Hydra");

    // 1C. Unfocused escalation triggers real Notification -> click jumps from Inbox back to Coworkers room.
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = true;
        window.__hydraNotifMock.clear();
      }
    });
    await page.getByRole("button", { name: "@bn-lead", exact: true }).click();
    await sendFeedMessage(
      page,
      "Background check [cw-send:@owner|escalation:BG_WORKROOM_ESC] [cw-idle]",
    );
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            window.__hydraNotifMock?.notifications.find(
              (n) => n.tag.startsWith("hydra-coworkers-") && n.body.includes("BG_WORKROOM_ESC"),
            ) ?? null,
        ),
      )
      .toMatchObject({
        icon: "/icons/icon-192.png",
        body: expect.stringContaining("BG_WORKROOM_ESC"),
      });
    await expect.poll(() => page.title()).toMatch(/^\(\d+\) Hydra$/);

    // Navigate away to Inbox, then click the Coworkers notification to jump back.
    await page.getByRole("button", { name: /^Inbox/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeHidden();
    const cwClickOk = await page.evaluate(() => {
      const m = window.__hydraNotifMock;
      if (!m) return false;
      const idx = m.notifications.findIndex(
        (n) => n.tag.startsWith("hydra-coworkers-") && n.body.includes("BG_WORKROOM_ESC"),
      );
      return idx >= 0 ? m.triggerClick(idx) : false;
    });
    expect(cwClickOk).toBe(true);
    await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("workroom-acknowledge-btn")).toBeVisible();
    expect(await page.evaluate(() => window.__hydraNotifMock?.focusCalls ?? 0)).toBeGreaterThanOrEqual(
      1,
    );

    // Acknowledge to clear badge cleanly.
    await page.getByTestId("workroom-acknowledge-btn").click();
    await expect(page.getByTestId("workroom-acknowledge-btn")).toBeHidden({ timeout: 10_000 });
    await expect.poll(() => page.title()).toBe("Hydra");

    // --- PART 2: Real task.ask notification when unfocused + click jump to Workflow ---
    await page.getByRole("button", { name: /^Inbox/i }).first().click();
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = true;
        window.__hydraNotifMock.clear();
      }
    });

    const taskTitle = "E2E_BROWSER_NOTIF_TASK_ASK";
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
            window.__hydraNotifMock?.notifications.find((n) => n.tag.startsWith("hydra-tasks-")) ??
            null,
        ),
      )
      .toMatchObject({
        icon: "/icons/icon-192.png",
        body: expect.stringContaining(taskTitle),
      });
    await expect.poll(() => page.title()).toMatch(/^\(\d+\) Hydra$/);

    // Click the task notification -> jumps directly to Workflow (TasksView) showing the Needs You ask.
    const taskClickOk = await page.evaluate(() => {
      const m = window.__hydraNotifMock;
      if (!m) return false;
      const idx = m.notifications.findIndex((n) => n.tag.startsWith("hydra-tasks-"));
      return idx >= 0 ? m.triggerClick(idx) : false;
    });
    expect(taskClickOk).toBe(true);
    const tasksPane = page.getByTestId("tasks-main-pane");
    await expect(tasksPane).toBeVisible({ timeout: 15_000 });
    await expect(tasksPane.getByText(`Approve starting task "${taskTitle}"`)).toBeVisible();

    await tasksPane.getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(tasksPane.getByText(`Approve starting task "${taskTitle}"`)).toBeHidden();
    await expect.poll(() => page.title()).toBe("Hydra");

    // --- PART 3: Real session.interaction_requested notification when unfocused + click jump to Session ---
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = false;
        window.__hydraNotifMock.clear();
      }
    });
    await page.getByRole("button", { name: "New Session" }).click();
    const newSessDialog = page.getByRole("dialog", { name: "New Session" });
    await expect(newSessDialog).toBeVisible();
    await newSessDialog.getByLabel("CLI Agent").selectOption("agy");
    await newSessDialog.getByTestId("new-session-permission-select").selectOption("default");
    await newSessDialog.locator("#hydra-project-path-input").fill(qaEnv.repoDir);
    await newSessDialog.locator("textarea").fill("Browser notif session baseline [delay:20]");
    await newSessDialog.getByRole("button", { name: "Create Session" }).click();
    await expect(newSessDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText("FAKE_ACP_REPLY: Browser notif session baseline [delay:20]")).toBeVisible({
      timeout: 20_000,
    });
    await waitForTurnIdle(page);

    // Trigger real approval interaction while unfocused.
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = true;
        window.__hydraNotifMock.clear();
      }
    });
    const composer = page.locator("textarea").last();
    await composer.fill("Need approval notification [need-approval]");
    await composer.press("Enter");

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            window.__hydraNotifMock?.notifications.find(
              (n) => n.tag.startsWith("hydra-sessions-") && n.body.includes("Approval needed:"),
            ) ?? null,
        ),
      )
      .toMatchObject({
        icon: "/icons/icon-192.png",
        body: expect.stringContaining("Approval needed:"),
      });
    await expect.poll(() => page.title()).toMatch(/^\(\d+\) Hydra$/);

    // Switch away to Inbox, then click the Session notification -> jumps back to the Session tab!
    await page.getByRole("button", { name: /^Inbox/i }).first().click();
    const allowOnceBtn = page.getByRole("button", { name: "Allow once" });
    await expect(allowOnceBtn).toBeHidden();

    const sessClickOk = await page.evaluate(() => {
      const m = window.__hydraNotifMock;
      if (!m) return false;
      const idx = m.notifications.findIndex(
        (n) => n.tag.startsWith("hydra-sessions-") && n.body.includes("Approval needed:"),
      );
      return idx >= 0 ? m.triggerClick(idx) : false;
    });
    expect(sessClickOk).toBe(true);
    await expect(allowOnceBtn).toBeVisible({ timeout: 15_000 });
    await allowOnceBtn.click();
    await expect(page.getByText(/APPROVAL_RESULT:.*allow_once/)).toBeVisible({ timeout: 20_000 });
    await waitForTurnIdle(page);
    await expect.poll(() => page.title()).toBe("Hydra");

    // --- PART 4: Mobile (390x844) cold-mount notification click enters target workroom feed directly ---
    // Load the main page at Mobile 390x844 on #s=inbox so CoworkersView is completely unmounted,
    // then trigger a real escalation from a focused helper page (which stays silent under
    // onlyWhenUnfocused=true) and click the notification on the unfocused mobile page.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${qaEnv.hubUrl}/#s=inbox&m=${encodeURIComponent(qaEnv.machineId)}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.getByRole("button", { name: /Coworkers/i }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("coworkers-view")).toHaveCount(0);
    await page.evaluate(() => {
      if (window.__hydraNotifMock) {
        window.__hydraNotifMock.unfocused = true;
        window.__hydraNotifMock.clear();
      }
    });

    const helperPage = await page.context().newPage();
    try {
      await helperPage.setViewportSize({ width: 1440, height: 900 });
      await installNotificationMock(helperPage, "granted");
      await helperPage.goto(`${qaEnv.hubUrl}/#s=coworkers&m=${encodeURIComponent(qaEnv.machineId)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(helperPage.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
      // Keep helperPage focused so it never claims cross-tab BroadcastChannel dedupe.
      await helperPage.evaluate(() => {
        if (window.__hydraNotifMock) {
          window.__hydraNotifMock.unfocused = false;
        }
      });
      const helperUnlock = helperPage.getByRole("button", {
        name: /^(Unlock Key|Unlock Signing Key)$/i,
      });
      if (await helperUnlock.isVisible().catch(() => false)) {
        await helperUnlock.click();
        const unlockDialog = helperPage.getByRole("dialog", { name: "Unlock Control Signing Key" });
        await expect(unlockDialog).toBeVisible();
        await unlockDialog.getByPlaceholder("Vault Passphrase").fill(qaEnv.vaultPassphrase);
        await unlockDialog.getByRole("button", { name: "Unlock", exact: true }).click();
        await expect(unlockDialog).toBeHidden();
      }
      const helperRoomBtn = helperPage.getByRole("button", { name: /Browser Notif Room/i }).first();
      if (await helperRoomBtn.isVisible().catch(() => false)) {
        await helperRoomBtn.click();
      }
      await expect(helperPage.getByLabel("Workroom message input")).toBeVisible({
        timeout: 15_000,
      });
      await helperPage.getByRole("button", { name: "@bn-lead", exact: true }).click();
      await sendFeedMessage(
        helperPage,
        "Mobile cold-mount jump [cw-send:@owner|escalation:MOBILE_COLD_MOUNT_ESC] [cw-idle]",
      );

      await expect
        .poll(
          async () =>
            page.evaluate(
              () =>
                window.__hydraNotifMock?.notifications.find(
                  (n) =>
                    n.tag.startsWith("hydra-coworkers-") &&
                    n.body.includes("MOBILE_COLD_MOUNT_ESC"),
                ) ?? null,
            ),
          { timeout: 25_000 },
        )
        .toMatchObject({
          icon: "/icons/icon-192.png",
          body: expect.stringContaining("MOBILE_COLD_MOUNT_ESC"),
        });

      // Click the mobile coworkers notification -> MUST cold-mount CoworkersView and enter the
      // target room feed directly (mobileInRoom=true), NOT get reset back to the workrooms list!
      const mobileCwClickOk = await page.evaluate(() => {
        const m = window.__hydraNotifMock;
        if (!m) return false;
        const idx = m.notifications.findIndex(
          (n) =>
            n.tag.startsWith("hydra-coworkers-") && n.body.includes("MOBILE_COLD_MOUNT_ESC"),
        );
        return idx >= 0 ? m.triggerClick(idx) : false;
      });
      expect(mobileCwClickOk).toBe(true);
      await expect(page.getByTestId("coworkers-view")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByLabel("Workroom message input")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("workroom-acknowledge-btn")).toBeVisible({ timeout: 15_000 });
    } finally {
      await helperPage.close();
    }
  });
});
