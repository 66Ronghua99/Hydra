import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchRuntimeNotification,
  focusBrowserWindow,
  getBrowserNotificationSupport,
  getNotificationRuntimeShell,
  parseNotificationTarget,
  queryNotificationSupport,
  registerMobileNotificationNavigateHandler,
  requestBrowserNotificationPermission,
} from "./browserNotifications.js";

const origWindow = globalThis.window;

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: origWindow,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

function setMockWindow(win: Record<string, unknown>) {
  Object.defineProperty(globalThis, "window", {
    value: win,
    configurable: true,
    writable: true,
  });
}

describe("nativeNotifications runtime shell detection & bridges", () => {
  it("detects desktop, mobile_android (with & without bridge methods), and browser shells accurately", () => {
    setMockWindow({ isSecureContext: true });
    expect(getNotificationRuntimeShell()).toBe("browser");

    // Theme-only bridge without isNativeMobile stays browser
    setMockWindow({ isSecureContext: true, __HYDRA_MOBILE_BRIDGE__: { syncTheme: vi.fn() } });
    expect(getNotificationRuntimeShell()).toBe("browser");

    // Desktop Tauri shell
    setMockWindow({ __TAURI_INTERNALS__: { invoke: vi.fn() } });
    expect(getNotificationRuntimeShell()).toBe("desktop");

    // Desktop Tauri shell missing invoke -> graceful bridge_unavailable
    setMockWindow({ __TAURI_INTERNALS__: {} });
    expect(getNotificationRuntimeShell()).toBe("desktop");
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "desktop",
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    });

    // Older Android shell without notification bridge methods -> graceful bridge_unavailable
    setMockWindow({ __HYDRA_MOBILE_BRIDGE__: { isNativeMobile: true } });
    expect(getNotificationRuntimeShell()).toBe("mobile_android");
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "mobile_android",
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    });
  });

  it("queries, requests, dispatches, and focuses via Tauri desktop commands", async () => {
    let perm = "default";
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "get_native_notification_permission") return perm;
      if (cmd === "request_native_notification_permission") {
        perm = "granted";
        return perm;
      }
      if (cmd === "send_native_notification") return args;
      if (cmd === "focus_main_window") return null;
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    const winFocus = vi.fn();
    setMockWindow({
      __TAURI_INTERNALS__: { invoke },
      focus: winFocus,
    });

    expect(await queryNotificationSupport()).toEqual({
      shell: "desktop",
      supported: true,
      secureContext: true,
      permission: "default",
    });
    expect(invoke).toHaveBeenCalledWith("get_native_notification_permission");

    expect(await requestBrowserNotificationPermission()).toBe("granted");
    expect(invoke).toHaveBeenCalledWith("request_native_notification_permission");
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "desktop",
      supported: true,
      secureContext: true,
      permission: "granted",
    });

    const sent = await dispatchRuntimeNotification({
      title: "[Mac Studio] Escalation",
      body: "Need decision",
      tag: "hydra-coworkers-abc12345",
      target: { kind: "coworkers", machineId: "m-1", roomId: "rm-7" },
    });
    expect(sent).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledWith("send_native_notification", {
      payload: {
        title: "[Mac Studio] Escalation",
        body: "Need decision",
        tag: "hydra-coworkers-abc12345",
        target_json: JSON.stringify({ kind: "coworkers", machineId: "m-1", roomId: "rm-7" }),
      },
    });

    focusBrowserWindow();
    expect(invoke).toHaveBeenCalledWith("focus_main_window");
    expect(winFocus).toHaveBeenCalledTimes(1);
  });

  it("fails closed on Tauri command errors without throwing", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("plugin unavailable");
    });
    setMockWindow({ __TAURI_INTERNALS__: { invoke } });

    expect(await queryNotificationSupport()).toEqual({
      shell: "desktop",
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    });

    const res = await dispatchRuntimeNotification({ title: "Hi", body: "Body" });
    expect(res.ok).toBe(false);
  });

  it("queries, requests, and dispatches via Android mobile notification bridge", async () => {
    let perm = "default";
    const getNotificationPermission = vi.fn(async () => perm);
    const requestNotificationPermission = vi.fn(async () => {
      perm = "granted";
      return perm;
    });
    const sendNotification = vi.fn(async () => true);

    setMockWindow({
      __HYDRA_MOBILE_BRIDGE__: {
        isNativeMobile: true,
        getNotificationPermission,
        requestNotificationPermission,
        sendNotification,
      },
    });

    expect(await queryNotificationSupport()).toEqual({
      shell: "mobile_android",
      supported: true,
      secureContext: true,
      permission: "default",
    });
    expect(await requestBrowserNotificationPermission()).toBe("granted");
    expect(getBrowserNotificationSupport().permission).toBe("granted");

    const res = await dispatchRuntimeNotification({
      title: "[Mac] Task Ready",
      body: "Approve task",
      tag: "hydra-tasks-11223344",
      target: { kind: "tasks", machineId: "m-9" },
    });
    expect(res).toEqual({ ok: true });
    expect(sendNotification).toHaveBeenCalledWith({
      title: "[Mac] Task Ready",
      body: "Approve task",
      tag: "hydra-tasks-11223344",
      target: { kind: "tasks", machineId: "m-9" },
    });

    sendNotification.mockResolvedValueOnce(false);
    expect(await dispatchRuntimeNotification({ title: "Test", body: "Fail" })).toEqual({
      ok: false,
    });
  });

  it("validates notification targets strictly and rejects malformed, unknown, or oversized payloads", () => {
    expect(parseNotificationTarget(JSON.stringify({ kind: "tasks", machineId: "m-1", extra: "drop" }))).toEqual({
      kind: "tasks",
      machineId: "m-1",
    });
    expect(
      parseNotificationTarget({ kind: "coworkers", machineId: "m-1", roomId: "rm-42" })
    ).toEqual({
      kind: "coworkers",
      machineId: "m-1",
      roomId: "rm-42",
    });
    expect(parseNotificationTarget({ kind: "coworkers", machineId: "m-1" })).toEqual({
      kind: "coworkers",
      machineId: "m-1",
    });
    expect(
      parseNotificationTarget(
        JSON.stringify({
          kind: "session",
          machineId: "m-1",
          agentType: "agy",
          sessionId: "sess-1",
        })
      )
    ).toEqual({
      kind: "session",
      machineId: "m-1",
      agentType: "agy",
      sessionId: "sess-1",
    });

    // Rejects invalid / hostile shapes
    expect(parseNotificationTarget(null)).toBeNull();
    expect(parseNotificationTarget("")).toBeNull();
    expect(parseNotificationTarget("{invalid-json")).toBeNull();
    expect(parseNotificationTarget("[]")).toBeNull();
    expect(parseNotificationTarget("a".repeat(5000))).toBeNull();
    expect(parseNotificationTarget({ kind: "shell", machineId: "m-1", cmd: "rm -rf /" })).toBeNull();
    expect(parseNotificationTarget({ kind: "tasks", machineId: "   " })).toBeNull();
    expect(parseNotificationTarget({ kind: "tasks", machineId: "m-1\nspoof" })).toBeNull();
    expect(parseNotificationTarget({ kind: "coworkers", machineId: "m-1", roomId: 123 })).toBeNull();
    expect(
      parseNotificationTarget({ kind: "session", machineId: "m-1", agentType: "agy" })
    ).toBeNull();
  });

  it("registers and cleans up window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ safely", () => {
    const prev = vi.fn(() => true);
    const win: {
      __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (targetJson: unknown) => boolean;
    } = {
      __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__: prev,
    };

    const onNav = vi.fn(() => true);
    const cleanup = registerMobileNotificationNavigateHandler(onNav, win);

    // Invalid payload is blocked before reaching callback
    expect(
      win.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?.('{"kind":"evil","machineId":"m-1"}')
    ).toBe(false);
    expect(onNav).not.toHaveBeenCalled();

    // Valid payload is parsed and forwarded
    expect(
      win.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?.(
        JSON.stringify({ kind: "coworkers", machineId: "m-1", roomId: "rm-5" })
      )
    ).toBe(true);
    expect(onNav).toHaveBeenCalledWith({
      kind: "coworkers",
      machineId: "m-1",
      roomId: "rm-5",
    });

    // Cleanup restores previous handler idempotently
    cleanup();
    cleanup();
    expect(win.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__).toBe(prev);
  });
});
