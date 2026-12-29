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
import { startBrowserNotificationSubscription } from "./useBrowserNotifications.js";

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
});
