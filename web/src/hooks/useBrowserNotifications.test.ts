import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventTaskAskOpened,
  EventWorkroomMessage,
  EventWorkroomNeedsAttention,
  type WireFrame,
} from "@hydra/protocol";
import {
  BROWSER_NOTIFICATION_ICON,
  DEFAULT_BROWSER_NOTIFICATION_PREFERENCES,
  saveBrowserNotificationPreferences,
} from "../utils/browserNotifications.js";
import {
  navigateBrowserNotificationTarget,
  startBrowserNotificationSubscription,
  type NotificationNavigationContext,
} from "./useBrowserNotifications.js";
import { useUiModalStore } from "../stores/uiModalStore.js";

const origWindow = globalThis.window;
const origDocument = globalThis.document;
const origBroadcastChannel = globalThis.BroadcastChannel;

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: origWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: origDocument,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: origBroadcastChannel,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

function setupRuntimeEnv(permission: NotificationPermission = "granted") {
  const storage = new Map<string, string>();
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const focus = vi.fn();

  const mockWindow = {
    isSecureContext: true,
    focus,
    Notification: Object.assign(function Notification() {}, {
      permission,
      requestPermission: vi.fn(),
    }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
    },
    addEventListener: (type: string, cb: (ev: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: (ev: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (ev: Event) => {
      for (const cb of listeners.get(ev.type) ?? []) cb(ev);
      return true;
    },
  };

  const mockDocument = {
    title: "(3) Hydra",
    visibilityState: "hidden",
    hasFocus: () => false,
  };

  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: mockDocument,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "BroadcastChannel", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  return { mockWindow, mockDocument, focus };
}

describe("startBrowserNotificationSubscription", () => {
  it("dispatches notifications with icon/tag when unfocused, binds onclick navigation, suppresses foreground, and cleans up on teardown", () => {
    const { mockWindow, mockDocument } = setupRuntimeEnv("granted");
    const wsHolder: { listener: ((frame: WireFrame) => void) | null } = { listener: null };
    const unsubscribeSpy = vi.fn(() => {
      wsHolder.listener = null;
    });
    const client = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.listener = cb;
        return unsubscribeSpy;
      }),
    };

    const created: Array<{
      title: string;
      options: NotificationOptions;
      onclick: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const onNavigateTarget = vi.fn();
    const focusWindow = vi.fn();
    let unfocused = true;

    const cleanup = startBrowserNotificationSubscription({
      client,
      getMachineName: (id) => (id === "m1" ? "Dev Mac" : undefined),
      onNavigateTarget,
      isUnfocused: () => unfocused,
      focusWindow,
      createNotification: (title, options) => {
        const entry = {
          title,
          options,
          onclick: null as (() => void) | null,
          close: vi.fn(),
        };
        created.push(entry);
        return entry as unknown as Notification;
      },
    });

    // Never auto-requests permission
    expect(mockWindow.Notification.requestPermission).not.toHaveBeenCalled();

    // Routine coworker message is ignored
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventWorkroomMessage,
      payload: { machine_id: "m1", room_id: "rm-1", notify: true },
    });
    expect(created).toHaveLength(0);

    // High-signal workroom.needs_attention triggers notification when unfocused
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventWorkroomNeedsAttention,
      payload: {
        machine_id: "m1",
        room_id: "rm-1",
        title: "Need Boss Decision",
        body: "Please choose Option A or B",
        notify: true,
      },
    });
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe("[Dev Mac] Need Boss Decision");
    expect(created[0]?.options.icon).toBe(BROWSER_NOTIFICATION_ICON);
    expect(created[0]?.options.tag).toMatch(/^hydra-coworkers-/);

    // Clicking notification focuses window, closes notification, and navigates to target
    created[0]?.onclick?.();
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(created[0]?.close).toHaveBeenCalledTimes(1);
    expect(onNavigateTarget).toHaveBeenCalledWith(
      { kind: "coworkers", machineId: "m1", roomId: "rm-1" },
      expect.objectContaining({ category: "coworkers" })
    );

    // Foreground focused state suppresses notification when onlyWhenUnfocused=true
    unfocused = false;
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventTaskAskOpened,
      payload: {
        machine_id: "m1",
        task_title: "QA Check",
        ask: { id: "ask-1", prompt: "Approve?" },
        notify: true,
      },
    });
    expect(created).toHaveLength(1);

    // Turning off onlyWhenUnfocused takes effect immediately via preference event
    saveBrowserNotificationPreferences({
      ...DEFAULT_BROWSER_NOTIFICATION_PREFERENCES,
      onlyWhenUnfocused: false,
    });
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventTaskAskOpened,
      payload: {
        machine_id: "m1",
        task_title: "QA Check",
        ask: { id: "ask-2", prompt: "Approve second?" },
        notify: true,
      },
    });
    expect(created).toHaveLength(2);
    expect(created[1]?.title).toBe("[Dev Mac · Tasks] Needs You");

    // Teardown unsubscribes & restores clean base document title
    cleanup();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(mockDocument.title).toBe("Hydra");
  });

  it("closes live notifications and invalidates onclick on logout/teardown so post-logout clicks cannot pollute state", () => {
    setupRuntimeEnv("granted");
    const wsHolder: { listener: ((frame: WireFrame) => void) | null } = { listener: null };
    const client = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.listener = cb;
        return () => {
          wsHolder.listener = null;
        };
      }),
    };

    const spawned: Array<{
      onclick: (() => void) | null;
      onclose: (() => void) | null;
      savedOnClick: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const onNavigateTarget = vi.fn();
    const focusWindow = vi.fn();
    let authenticated = true;

    const cleanup = startBrowserNotificationSubscription({
      client,
      isActive: () => authenticated,
      getMachineName: () => "Dev Mac",
      onNavigateTarget,
      isUnfocused: () => true,
      focusWindow,
      createNotification: () => {
        const entry = {
          onclick: null as (() => void) | null,
          onclose: null as (() => void) | null,
          savedOnClick: null as (() => void) | null,
          close: vi.fn(),
        };
        spawned.push(entry);
        return entry as unknown as Notification;
      },
    });

    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventWorkroomNeedsAttention,
      payload: {
        machine_id: "m1",
        room_id: "rm-secret",
        title: "Secret Room",
        body: "Decision needed",
        notify: true,
      },
    });
    expect(spawned).toHaveLength(1);
    const liveNotif = spawned[0]!;
    liveNotif.savedOnClick = liveNotif.onclick;
    expect(liveNotif.savedOnClick).toBeTypeOf("function");

    // Simulate logout/teardown
    authenticated = false;
    cleanup();

    expect(liveNotif.close).toHaveBeenCalledTimes(1);
    expect(liveNotif.onclick).toBeNull();
    expect(liveNotif.onclose).toBeNull();

    // Even if OS fires a previously captured click handler after logout, zero navigation/focus occurs
    liveNotif.savedOnClick?.();
    expect(focusWindow).not.toHaveBeenCalled();
    expect(onNavigateTarget).not.toHaveBeenCalled();
  });
});

describe("navigateBrowserNotificationTarget & pendingWorkroomTarget lifecycle", () => {
  function makeNavCtx(overrides: Partial<NotificationNavigationContext> = {}) {
    return {
      authenticated: true,
      isDesktop: true,
      hasMachine: vi.fn((id: string) => id === "m1"),
      findSession: vi.fn(() => undefined),
      closeSettingsIfOpen: vi.fn(),
      selectMachine: vi.fn(),
      selectSession: vi.fn(),
      backFromSession: vi.fn(),
      closeProject: vi.fn(),
      setSection: vi.fn(),
      openTasksForMachine: vi.fn(),
      bumpExternalOpenTasksSeq: vi.fn(),
      bumpExternalOpenCoworkersSeq: vi.fn(),
      setCreatedSessionForDesktop: vi.fn(),
      rememberWorkroom: vi.fn(),
      requestOpenWorkroom: vi.fn(),
      ...overrides,
    };
  }

  it("rejects clicks for removed/revoked machines or unauthenticated state without polluting cache or creating ghost tabs", () => {
    const ctxRemoved = makeNavCtx({ hasMachine: vi.fn(() => false) });
    expect(
      navigateBrowserNotificationTarget(
        { kind: "coworkers", machineId: "m-revoked", roomId: "rm-1" },
        { title: "Revoked Room" },
        ctxRemoved
      )
    ).toBe(false);
    expect(
      navigateBrowserNotificationTarget(
        { kind: "session", machineId: "m-revoked", agentType: "agy", sessionId: "s-1" },
        { title: "Revoked Session" },
        ctxRemoved
      )
    ).toBe(false);
    expect(ctxRemoved.selectMachine).not.toHaveBeenCalled();
    expect(ctxRemoved.rememberWorkroom).not.toHaveBeenCalled();
    expect(ctxRemoved.requestOpenWorkroom).not.toHaveBeenCalled();
    expect(ctxRemoved.setCreatedSessionForDesktop).not.toHaveBeenCalled();
    expect(ctxRemoved.bumpExternalOpenCoworkersSeq).not.toHaveBeenCalled();

    const ctxLoggedOut = makeNavCtx({ authenticated: false });
    expect(
      navigateBrowserNotificationTarget(
        { kind: "tasks", machineId: "m1" },
        { title: "Task" },
        ctxLoggedOut
      )
    ).toBe(false);
    expect(ctxLoggedOut.bumpExternalOpenTasksSeq).not.toHaveBeenCalled();
  });

  it("routes mobile coworkers clicks cleanly to the target machine and room", () => {
    const ctxMobile = makeNavCtx({ isDesktop: false });
    expect(
      navigateBrowserNotificationTarget(
        { kind: "coworkers", machineId: "m1", roomId: "rm-99" },
        { title: "Mobile Room" },
        ctxMobile
      )
    ).toBe(true);
    expect(ctxMobile.closeSettingsIfOpen).toHaveBeenCalledTimes(1);
    expect(ctxMobile.selectMachine).toHaveBeenCalledWith("m1");
    expect(ctxMobile.rememberWorkroom).toHaveBeenCalledWith("m1", "rm-99");
    expect(ctxMobile.requestOpenWorkroom).toHaveBeenCalledWith("m1", "rm-99");
    expect(ctxMobile.backFromSession).toHaveBeenCalledTimes(1);
    expect(ctxMobile.closeProject).toHaveBeenCalledTimes(1);
    expect(ctxMobile.setSection).toHaveBeenCalledWith("coworkers");
  });

  it("passes target machineId when routing desktop coworkers and tasks notifications so per-machine tabs stay isolated", () => {
    const ctxDesktop = makeNavCtx({
      isDesktop: true,
      hasMachine: vi.fn((id: string) => id === "m1" || id === "m2"),
    });
    expect(
      navigateBrowserNotificationTarget(
        { kind: "coworkers", machineId: "m2", roomId: "rm-42" },
        { title: "Node B Room" },
        ctxDesktop
      )
    ).toBe(true);
    expect(ctxDesktop.selectMachine).toHaveBeenCalledWith("m2");
    expect(ctxDesktop.bumpExternalOpenCoworkersSeq).toHaveBeenCalledWith("m2");

    expect(
      navigateBrowserNotificationTarget(
        { kind: "tasks", machineId: "m1" },
        { title: "Node A Task" },
        ctxDesktop
      )
    ).toBe(true);
    expect(ctxDesktop.selectMachine).toHaveBeenCalledWith("m1");
    expect(ctxDesktop.bumpExternalOpenTasksSeq).toHaveBeenCalledWith("m1");
  });

  it("prunes and clears pendingWorkroomTarget on machine prune, revoke, and machine switch", () => {
    const store = useUiModalStore.getState();
    store.resetModals();

    store.requestOpenWorkroom("m1", "rm-1");
    expect(useUiModalStore.getState().pendingWorkroomTarget).toMatchObject({
      machineId: "m1",
      roomId: "rm-1",
    });

    // Switching to same machine preserves target
    store.clearPendingWorkroomTargetIfOtherMachine("m1");
    expect(useUiModalStore.getState().pendingWorkroomTarget?.roomId).toBe("rm-1");

    // Switching to another machine clears stale target
    store.clearPendingWorkroomTargetIfOtherMachine("m2");
    expect(useUiModalStore.getState().pendingWorkroomTarget).toBeNull();

    // Prune removes target for disappeared machine
    store.requestOpenWorkroom("m-stale", "rm-2");
    store.prunePendingWorkroomTarget(new Set(["m1", "m2"]));
    expect(useUiModalStore.getState().pendingWorkroomTarget).toBeNull();

    // Revoke clears target for revoked machine
    store.requestOpenWorkroom("m-revoked", "rm-3");
    store.clearPendingWorkroomTargetForMachine("m-revoked");
    expect(useUiModalStore.getState().pendingWorkroomTarget).toBeNull();
  });
});

describe("startBrowserNotificationSubscription native desktop & android shells", () => {
  it("dispatches unfocused events via Tauri invoke with target_json and suppresses routine/foreground events", async () => {
    const { mockWindow } = setupRuntimeEnv("default");
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "get_native_notification_permission") return "granted";
      if (cmd === "send_native_notification") return null;
      if (cmd === "focus_main_window") return null;
      return null;
    });
    Object.assign(mockWindow, {
      __TAURI_INTERNALS__: { invoke },
    });

    const wsHolder: { listener: ((frame: WireFrame) => void) | null } = { listener: null };
    const client = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.listener = cb;
        return () => {
          wsHolder.listener = null;
        };
      }),
    };
    let unfocused = true;

    const cleanup = startBrowserNotificationSubscription({
      client,
      getMachineName: () => "Mac Studio",
      onNavigateTarget: vi.fn(),
      isUnfocused: () => unfocused,
    });

    // Routine message stays silent
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventWorkroomMessage,
      payload: { machine_id: "m1", room_id: "rm-1", notify: true },
    });

    // High-SNR task ask dispatches via send_native_notification
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventTaskAskOpened,
      payload: {
        machine_id: "m1",
        task_title: "Native Desktop Check",
        ask: { id: "ask-dt-1", prompt: "Approve deployment?" },
        notify: true,
      },
    });
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("send_native_notification", {
        payload: expect.objectContaining({
          title: "[Mac Studio · Tasks] Needs You",
          body: "Approve deployment?",
          target_json: JSON.stringify({ kind: "tasks", machineId: "m1" }),
        }),
      });
    });

    // Foreground event is suppressed
    const sentCountBefore = invoke.mock.calls.filter(
      (c) => c[0] === "send_native_notification"
    ).length;
    unfocused = false;
    wsHolder.listener?.({
      type: "event",
      machine_id: "m1",
      action: EventTaskAskOpened,
      payload: {
        machine_id: "m1",
        task_title: "Foreground Suppressed",
        ask: { id: "ask-dt-2", prompt: "Should stay silent" },
        notify: true,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const sentCountAfter = invoke.mock.calls.filter(
      (c) => c[0] === "send_native_notification"
    ).length;
    expect(sentCountAfter).toBe(sentCountBefore);

    cleanup();
  });

  it("dispatches via Android mobile bridge and routes validated __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ taps", async () => {
    const { mockWindow } = setupRuntimeEnv("default");
    const getNotificationPermission = vi.fn(async () => "granted");
    const sendNotification = vi.fn(async () => true);
    Object.assign(mockWindow, {
      __HYDRA_MOBILE_BRIDGE__: {
        isNativeMobile: true,
        getNotificationPermission,
        requestNotificationPermission: vi.fn(async () => "granted"),
        sendNotification,
      },
    });

    const wsHolder: { listener: ((frame: WireFrame) => void) | null } = { listener: null };
    const client = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.listener = cb;
        return () => {
          wsHolder.listener = null;
        };
      }),
    };
    const onNavigateTarget = vi.fn(() => true);
    const focusWindow = vi.fn();

    const cleanup = startBrowserNotificationSubscription({
      client,
      getMachineName: () => "Home Server",
      onNavigateTarget,
      isUnfocused: () => true,
      focusWindow,
    });

    wsHolder.listener?.({
      type: "event",
      machine_id: "m-android",
      action: EventWorkroomNeedsAttention,
      payload: {
        machine_id: "m-android",
        room_id: "rm-mob",
        title: "Need Approval",
        body: "Tap to open room",
        notify: true,
      },
    });
    await vi.waitFor(() => {
      expect(sendNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "[Home Server] Need Approval",
          body: "Tap to open room",
          target: { kind: "coworkers", machineId: "m-android", roomId: "rm-mob" },
        })
      );
    });

    const navHook = (
      mockWindow as unknown as {
        __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (raw: unknown) => boolean;
      }
    ).__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__;
    expect(navHook).toBeTypeOf("function");

    // Hostile payload is blocked
    expect(navHook?.('{"kind":"exec","machineId":"m-android"}')).toBe(false);
    expect(onNavigateTarget).not.toHaveBeenCalled();

    // Valid target routes cleanly
    expect(
      navHook?.(JSON.stringify({ kind: "coworkers", machineId: "m-android", roomId: "rm-mob" }))
    ).toBe(true);
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(onNavigateTarget).toHaveBeenCalledWith(
      { kind: "coworkers", machineId: "m-android", roomId: "rm-mob" },
      expect.objectContaining({ category: "coworkers" })
    );

    // Cleanup unregisters Android navigation hook
    cleanup();
    expect(
      (
        mockWindow as unknown as {
          __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: unknown;
        }
      ).__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__
    ).toBeUndefined();
  });
});
