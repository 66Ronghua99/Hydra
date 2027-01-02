import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventTaskAskOpened,
  EventTaskChainCompleted,
  EventTaskGroupUpdated,
  EventTaskUpdated,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomNeedsAttention,
  EventWorkroomUpdated,
  type WireFrame,
} from "@hydra/protocol";
import {
  BROWSER_NOTIFICATIONS_PREFS_EVENT,
  BROWSER_NOTIFICATIONS_STORAGE_KEY,
  DEFAULT_BROWSER_NOTIFICATION_PREFERENCES,
  computeTotalAttentionBadgeCount,
  createBrowserNotificationDeduplicator,
  extractBrowserNotification,
  formatDocumentTitleWithBadge,
  getBrowserNotificationSupport,
  isDocumentUnfocused,
  loadBrowserNotificationPreferences,
  normalizeBrowserNotificationPreferences,
  requestBrowserNotificationPermission,
  sanitizeNotificationText,
  saveBrowserNotificationPreferences,
  shouldDispatchBrowserNotification,
  spawnBrowserNotification,
  subscribeBrowserNotificationPreferences,
  syncAppBadge,
} from "./browserNotifications.js";

const origWindow = globalThis.window;
const origBroadcastChannel = globalThis.BroadcastChannel;

afterEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: origWindow,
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

function installMockWindow(opts?: {
  isSecureContext?: boolean;
  permission?: NotificationPermission;
  requestResult?: NotificationPermission;
  noNotificationApi?: boolean;
  throwingStorage?: boolean;
}) {
  const storage = new Map<string, string>();
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  let currentPerm: NotificationPermission = opts?.permission ?? "default";

  let MockNotification: unknown = undefined;
  if (!opts?.noNotificationApi) {
    const ctor = function Notification() {};
    Object.defineProperty(ctor, "permission", {
      get: () => currentPerm,
      configurable: true,
    });
    Object.defineProperty(ctor, "requestPermission", {
      value: vi.fn(async () => {
        currentPerm = opts?.requestResult ?? "granted";
        return currentPerm;
      }),
      configurable: true,
    });
    MockNotification = ctor;
  }

  const mockWindow = {
    isSecureContext: opts?.isSecureContext ?? true,
    Notification: MockNotification,
    localStorage: {
      getItem: vi.fn((k: string) => {
        if (opts?.throwingStorage) throw new Error("storage blocked");
        return storage.get(k) ?? null;
      }),
      setItem: vi.fn((k: string, v: string) => {
        if (opts?.throwingStorage) throw new Error("storage blocked");
        storage.set(k, v);
      }),
    },
    addEventListener: vi.fn((type: string, cb: (ev: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: (ev: Event) => void) => {
      listeners.get(type)?.delete(cb);
    }),
    dispatchEvent: vi.fn((ev: Event) => {
      for (const cb of listeners.get(ev.type) ?? []) {
        cb(ev);
      }
      return true;
    }),
  };

  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });

  return { mockWindow, storage, listeners };
}

describe("browserNotifications preferences & storage", () => {
  it("normalizes partial/invalid payloads safely without leaking arbitrary keys", () => {
    expect(normalizeBrowserNotificationPreferences(null)).toEqual(
      DEFAULT_BROWSER_NOTIFICATION_PREFERENCES
    );
    expect(
      normalizeBrowserNotificationPreferences({
        enabled: false,
        onlyWhenUnfocused: "yes",
        secretMessage: "must-not-persist",
        categories: { coworkers: false, sessions: 123 },
      })
    ).toEqual({
      enabled: false,
      onlyWhenUnfocused: true,
      categories: { coworkers: false, sessions: true, tasks: true },
    });
  });

  it("saves sanitized booleans only, notifies same-tab & cross-tab subscribers, and handles storage failures", () => {
    const { mockWindow, storage } = installMockWindow();
    const seen: unknown[] = [];
    const unsub = subscribeBrowserNotificationPreferences((p) => seen.push(p));

    const saved = saveBrowserNotificationPreferences({
      enabled: true,
      onlyWhenUnfocused: false,
      categories: { coworkers: true, sessions: false, tasks: true },
    });
    expect(saved.onlyWhenUnfocused).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(saved);

    const rawStored = storage.get(BROWSER_NOTIFICATIONS_STORAGE_KEY);
    expect(rawStored).toBeTruthy();
    expect(JSON.parse(rawStored!)).toEqual(saved);
    expect(loadBrowserNotificationPreferences()).toEqual(saved);

    // Cross-tab storage event triggers reload
    storage.set(
      BROWSER_NOTIFICATIONS_STORAGE_KEY,
      JSON.stringify({
        enabled: false,
        onlyWhenUnfocused: true,
        categories: { coworkers: false, sessions: false, tasks: false },
      })
    );
    mockWindow.dispatchEvent({
      type: "storage",
      key: BROWSER_NOTIFICATIONS_STORAGE_KEY,
    } as unknown as Event);
    expect(seen).toHaveLength(2);
    expect((seen[1] as { enabled: boolean }).enabled).toBe(false);

    unsub();

    // Storage errors degrade safely to defaults
    installMockWindow({ throwingStorage: true });
    expect(loadBrowserNotificationPreferences()).toEqual(DEFAULT_BROWSER_NOTIFICATION_PREFERENCES);
    expect(() =>
      saveBrowserNotificationPreferences(DEFAULT_BROWSER_NOTIFICATION_PREFERENCES)
    ).not.toThrow();
    expect(BROWSER_NOTIFICATIONS_PREFS_EVENT).toBe("hydra:browser-notifications-prefs-changed");
  });
});

describe("browserNotifications capability & permission detection", () => {
  it("reports unsupported on insecure context or missing Notification API", () => {
    installMockWindow({ isSecureContext: false, permission: "granted" });
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "browser",
      supported: false,
      secureContext: false,
      permission: "unsupported",
      reason: "insecure_context",
    });

    installMockWindow({ isSecureContext: true, noNotificationApi: true });
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "browser",
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "no_api",
    });
  });

  it("reads permission and requests permission explicitly", async () => {
    installMockWindow({ permission: "default", requestResult: "granted" });
    expect(getBrowserNotificationSupport()).toEqual({
      shell: "browser",
      supported: true,
      secureContext: true,
      permission: "default",
    });
    const next = await requestBrowserNotificationPermission();
    expect(next).toBe("granted");
    expect(getBrowserNotificationSupport().permission).toBe("granted");
  });
});

describe("browserNotifications focus & dispatch gating", () => {
  it("detects unfocused/hidden document states accurately", () => {
    expect(isDocumentUnfocused({ visibilityState: "hidden", hasFocus: () => true })).toBe(true);
    expect(isDocumentUnfocused({ visibilityState: "visible", hasFocus: () => false })).toBe(true);
    expect(isDocumentUnfocused({ visibilityState: "visible", hasFocus: () => true })).toBe(false);
  });

  it("gates dispatch on granted permission, enabled master switch, category toggle, and focus policy", () => {
    const prefs = DEFAULT_BROWSER_NOTIFICATION_PREFERENCES;
    expect(
      shouldDispatchBrowserNotification({
        permission: "granted",
        prefs,
        category: "coworkers",
        unfocused: true,
      })
    ).toBe(true);
    expect(
      shouldDispatchBrowserNotification({
        permission: "granted",
        prefs,
        category: "coworkers",
        unfocused: false,
      })
    ).toBe(false);
    expect(
      shouldDispatchBrowserNotification({
        permission: "granted",
        prefs: { ...prefs, onlyWhenUnfocused: false },
        category: "coworkers",
        unfocused: false,
      })
    ).toBe(true);
    expect(
      shouldDispatchBrowserNotification({
        permission: "denied",
        prefs,
        category: "coworkers",
        unfocused: true,
      })
    ).toBe(false);
    expect(
      shouldDispatchBrowserNotification({
        permission: "granted",
        prefs: { ...prefs, categories: { ...prefs.categories, tasks: false } },
        category: "tasks",
        unfocused: true,
      })
    ).toBe(false);
  });
});

describe("extractBrowserNotification 6 high-SNR events & anti-noise contract", () => {
  const getMachineName = (id: string) => (id === "m-1" ? "Mac Studio" : undefined);

  it("extracts all 6 notify=true events with sanitized text and exact targets", () => {
    // 1. workroom.needs_attention
    const wr = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: EventWorkroomNeedsAttention,
        payload: {
          machine_id: "m-1",
          room_id: "rm-42",
          title: "Escalation\u0007\nNeed Owner",
          body: "Please approve\tplan\u0000 now",
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(wr).toMatchObject({
      category: "coworkers",
      title: "[Mac Studio] Escalation Need Owner",
      body: "Please approve plan now",
      target: { kind: "coworkers", machineId: "m-1", roomId: "rm-42" },
    });
    expect(wr?.tag).toMatch(/^hydra-coworkers-[0-9a-f]{8}$/);

    // 2. session.interaction_requested
    const inter = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: "session.interaction_requested",
        payload: {
          interaction_id: "int-1",
          machine_id: "m-1",
          agent_type: "agy",
          session_id: "s-1",
          project_name: "Hydra",
          kind: "approval",
          title: "Run tests",
          summary: "Allow bash tool?",
          created_at: 1000,
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(inter).toMatchObject({
      category: "sessions",
      title: "[Mac Studio · agy] Hydra",
      body: "Approval needed: Allow bash tool?",
      target: { kind: "session", machineId: "m-1", agentType: "agy", sessionId: "s-1" },
    });

    // 3. session.turn_completed
    const turn = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: "session.turn_completed",
        payload: {
          machine_id: "m-1",
          machine_name: "Mac Studio",
          agent_type: "codex",
          project_name: "Hydra",
          session_id: "s-2",
          title: "Refactor",
          status: "completed",
          preview: "All 42 tests passed.",
          completed_at: 2000,
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(turn).toMatchObject({
      category: "sessions",
      title: "[Mac Studio · codex] Hydra",
      body: "All 42 tests passed.",
      target: { kind: "session", machineId: "m-1", agentType: "codex", sessionId: "s-2" },
    });

    // 4. task.ask
    const ask = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: EventTaskAskOpened,
        payload: {
          machine_id: "m-1",
          project_name: "Hydra",
          task_title: "Deploy check",
          ask: { id: "ask-1", task_id: "t-1", prompt: "Approve starting task?" },
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(ask).toMatchObject({
      category: "tasks",
      title: "[Mac Studio · Hydra] Needs You",
      body: "Approve starting task?",
      target: { kind: "tasks", machineId: "m-1" },
    });

    // 5. task_group.updated (pending_approval + notify)
    const tg = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: EventTaskGroupUpdated,
        payload: {
          id: "tg-1",
          machine_id: "m-1",
          project_name: "Hydra",
          title: "Release v1.0",
          status: "pending_approval",
          updated_at: 3000,
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(tg).toMatchObject({
      category: "tasks",
      title: "[Mac Studio · Hydra] Approval Needed",
      body: "Release v1.0",
      target: { kind: "tasks", machineId: "m-1" },
    });

    // 6. task.chain_completed
    const chain = extractBrowserNotification(
      {
        type: "event",
        machine_id: "m-1",
        action: EventTaskChainCompleted,
        payload: {
          machine_id: "m-1",
          project_name: "Hydra",
          root_id: "root-1",
          title: "CI pipeline",
          status: "completed",
          task_count: 3,
          notify: true,
        },
      },
      { getMachineName }
    );
    expect(chain).toMatchObject({
      category: "tasks",
      title: "[Mac Studio · Hydra] Task completed",
      body: "CI pipeline",
      target: { kind: "tasks", machineId: "m-1" },
    });
  });

  it("ignores non-notifying and routine anti-noise events strictly", () => {
    const ignoredFrames: WireFrame[] = [
      {
        type: "event",
        machine_id: "m-1",
        action: EventWorkroomMessage,
        payload: { machine_id: "m-1", room_id: "rm-1", message: { body_md: "internal chat" }, notify: true },
      },
      {
        type: "event",
        machine_id: "m-1",
        action: EventWorkroomMemberStatus,
        payload: { machine_id: "m-1", room_id: "rm-1", notify: true },
      },
      {
        type: "event",
        machine_id: "m-1",
        action: EventWorkroomUpdated,
        payload: { machine_id: "m-1", workroom: { id: "rm-1" }, notify: true },
      },
      {
        type: "event",
        machine_id: "m-1",
        action: EventTaskUpdated,
        payload: { machine_id: "m-1", notify: true },
      },
      {
        type: "event",
        machine_id: "m-1",
        action: EventWorkroomNeedsAttention,
        payload: { machine_id: "m-1", room_id: "rm-1", title: "Muted", body: "Nope", notify: false },
      },
      {
        type: "event",
        machine_id: "m-1",
        action: EventTaskGroupUpdated,
        payload: { id: "tg-1", machine_id: "m-1", title: "Active", status: "active", notify: true },
      },
    ];

    for (const frame of ignoredFrames) {
      expect(extractBrowserNotification(frame)).toBeNull();
    }
  });

  it("strips control characters and truncates long strings cleanly by Unicode code points", () => {
    expect(sanitizeNotificationText("a\u0000b\r\nc\td", 20)).toBe("ab c d");
    expect(sanitizeNotificationText("🚀".repeat(10), 4)).toBe("🚀🚀🚀🚀...");
  });

  it("prefers Hub-authenticated envelope frame.machine_id over spoofed payload machine_id across all 6 events", () => {
    const spoofedFrames: WireFrame[] = [
      {
        type: "event",
        machine_id: "m-auth",
        action: EventWorkroomNeedsAttention,
        payload: {
          machine_id: "m-spoofed",
          room_id: "rm-1",
          title: "Escalation",
          body: "Need Boss",
          notify: true,
        },
      },
      {
        type: "event",
        machine_id: "m-auth",
        action: "session.interaction_requested",
        payload: {
          interaction_id: "int-1",
          machine_id: "m-spoofed",
          agent_type: "agy",
          session_id: "s-1",
          kind: "approval",
          title: "Approve",
          created_at: 1000,
          notify: true,
        },
      },
      {
        type: "event",
        machine_id: "m-auth",
        action: "session.turn_completed",
        payload: {
          machine_id: "m-spoofed",
          machine_name: "Spoof",
          agent_type: "codex",
          project_name: "Repo",
          session_id: "s-2",
          title: "Done",
          status: "completed",
          preview: "Finished",
          completed_at: 2000,
          notify: true,
        },
      },
      {
        type: "event",
        machine_id: "m-auth",
        action: EventTaskAskOpened,
        payload: {
          machine_id: "m-spoofed",
          task_title: "Task",
          ask: { id: "ask-1", prompt: "Approve?" },
          notify: true,
        },
      },
      {
        type: "event",
        machine_id: "m-auth",
        action: EventTaskGroupUpdated,
        payload: {
          id: "tg-1",
          machine_id: "m-spoofed",
          title: "Group",
          status: "pending_approval",
          updated_at: 3000,
          notify: true,
        },
      },
      {
        type: "event",
        machine_id: "m-auth",
        action: EventTaskChainCompleted,
        payload: {
          machine_id: "m-spoofed",
          root_id: "root-1",
          title: "Chain",
          status: "completed",
          task_count: 2,
          notify: true,
        },
      },
    ];

    for (const frame of spoofedFrames) {
      const desc = extractBrowserNotification(frame);
      expect(desc).not.toBeNull();
      expect(desc?.target.machineId).toBe("m-auth");
    }
  });
});

describe("spawnBrowserNotification error isolation", () => {
  it("returns ok=true even if binding onclick/onclose throws on a successfully constructed notification", () => {
    const restrictedNotif = {
      close: vi.fn(),
    };
    Object.defineProperty(restrictedNotif, "onclick", {
      set() {
        throw new Error("onclick setter blocked");
      },
    });
    Object.defineProperty(restrictedNotif, "onclose", {
      set() {
        throw new Error("onclose setter blocked");
      },
    });

    const result = spawnBrowserNotification({
      title: "Test",
      body: "Body",
      createNotification: () => restrictedNotif as unknown as Notification,
      onClick: vi.fn(),
      onClose: vi.fn(),
    });
    expect(result.ok).toBe(true);
  });

  it("returns ok=false with error when notification construction throws", () => {
    const boom = new Error("constructor failed");
    const result = spawnBrowserNotification({
      title: "Test",
      body: "Body",
      createNotification: () => {
        throw boom;
      },
    });
    expect(result).toEqual({ ok: false, error: boom });
  });
});

describe("cross-tab deduplicator, document title & PWA badge", () => {
  it("deduplicates within TTL across BroadcastChannel peers and allows after TTL", () => {
    const channels: Array<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }> = [];
    class MockBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer !== this && peer.name === this.name && peer.onmessage) {
            peer.onmessage({ data } as MessageEvent);
          }
        }
      }
      close() {
        const idx = channels.indexOf(this);
        if (idx >= 0) channels.splice(idx, 1);
      }
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      value: MockBroadcastChannel,
      configurable: true,
      writable: true,
    });

    const tabA = createBrowserNotificationDeduplicator({ ttlMs: 5000 });
    const tabB = createBrowserNotificationDeduplicator({ ttlMs: 5000 });

    const t0 = 1_700_000_000_000;
    expect(tabA.claim("event:1", t0)).toBe(true);
    // Same tab duplicate suppressed
    expect(tabA.claim("event:1", t0 + 100)).toBe(false);
    // Peer tab suppressed via BroadcastChannel
    expect(tabB.claim("event:1", t0 + 200)).toBe(false);
    // Allowed again after TTL expires
    expect(tabA.claim("event:1", t0 + 6000)).toBe(true);

    tabA.close();
    tabB.close();
  });

  it("computes total attention badge count, formats title, and syncs app badge safely", () => {
    expect(
      computeTotalAttentionBadgeCount({
        tasksNeedsYouByMachine: { m1: 2, m2: 1 },
        coworkersNeedsBossByMachine: { m1: 1 },
        sessions: [
          { status: "waiting_input" },
          { status: "running" },
          { status: "waiting_input" },
        ],
      })
    ).toBe(6);

    expect(formatDocumentTitleWithBadge("Hydra", 0)).toBe("Hydra");
    expect(formatDocumentTitleWithBadge("Hydra", 3)).toBe("(3) Hydra");
    expect(formatDocumentTitleWithBadge("", -2)).toBe("Hydra");

    const setAppBadge = vi.fn(() => Promise.resolve());
    const clearAppBadge = vi.fn(() => Promise.resolve());
    syncAppBadge(4, { setAppBadge, clearAppBadge });
    expect(setAppBadge).toHaveBeenCalledWith(4);
    syncAppBadge(0, { setAppBadge, clearAppBadge });
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
    // Never throws when API is missing or throws
    expect(() =>
      syncAppBadge(2, {
        setAppBadge: () => {
          throw new Error("unsupported");
        },
      })
    ).not.toThrow();
  });
});
