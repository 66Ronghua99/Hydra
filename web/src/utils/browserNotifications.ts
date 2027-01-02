import {
  EventTaskAskOpened,
  EventTaskChainCompleted,
  EventTaskGroupUpdated,
  EventWorkroomNeedsAttention,
  type InteractionRequestedEvent,
  type SessionSummary,
  type TaskAskOpenedEvent,
  type TaskChainCompletedEvent,
  type TaskGroupSummary,
  type TurnCompletedEvent,
  type WireFrame,
  type WorkroomNeedsAttentionEvent,
} from "@hydra/protocol";
import {
  focusNativeDesktopWindow,
  getCachedNativeNotificationSupport,
  getNotificationRuntimeShell,
  normalizeNativeNotificationPermission,
  parseNotificationTarget,
  queryNativeNotificationSupport,
  registerMobileNotificationNavigateHandler,
  requestNativeNotificationPermission,
  sendNativeNotification,
  type NotificationRuntimeShell,
  type NotificationTargetPayload,
} from "./nativeNotifications.js";

export {
  getNotificationRuntimeShell,
  parseNotificationTarget,
  registerMobileNotificationNavigateHandler,
  type NotificationRuntimeShell,
};

export const BROWSER_NOTIFICATIONS_STORAGE_KEY = "hydra.browserNotifications.v1";
export const BROWSER_NOTIFICATIONS_PREFS_EVENT = "hydra:browser-notifications-prefs-changed";
export const BROWSER_NOTIFICATIONS_CHANNEL_NAME = "hydra-browser-notifications";
export const BROWSER_NOTIFICATION_ICON = "/icons/icon-192.png";
export const DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE = "Hydra";

const DEFAULT_DEDUPE_TTL_MS = 10_000;
const MAX_DEDUPE_ENTRIES = 200;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 180;

export type BrowserNotificationCategory = "coworkers" | "sessions" | "tasks";

export type BrowserNotificationPermission = "default" | "granted" | "denied" | "unsupported";

export type BrowserNotificationUnsupportedReason =
  | "no_api"
  | "insecure_context"
  | "bridge_unavailable";

export interface BrowserNotificationSupport {
  shell?: NotificationRuntimeShell;
  supported: boolean;
  secureContext: boolean;
  permission: BrowserNotificationPermission;
  reason?: BrowserNotificationUnsupportedReason;
}

export interface BrowserNotificationPreferences {
  enabled: boolean;
  onlyWhenUnfocused: boolean;
  categories: Record<BrowserNotificationCategory, boolean>;
}

export type BrowserNotificationTarget = NotificationTargetPayload;

export interface BrowserNotificationDescriptor {
  dedupeKey: string;
  tag: string;
  category: BrowserNotificationCategory;
  title: string;
  body: string;
  target: BrowserNotificationTarget;
}

export const DEFAULT_BROWSER_NOTIFICATION_PREFERENCES: BrowserNotificationPreferences = {
  enabled: true,
  onlyWhenUnfocused: true,
  categories: {
    coworkers: true,
    sessions: true,
    tasks: true,
  },
};

function cloneDefaultPreferences(): BrowserNotificationPreferences {
  return {
    enabled: DEFAULT_BROWSER_NOTIFICATION_PREFERENCES.enabled,
    onlyWhenUnfocused: DEFAULT_BROWSER_NOTIFICATION_PREFERENCES.onlyWhenUnfocused,
    categories: { ...DEFAULT_BROWSER_NOTIFICATION_PREFERENCES.categories },
  };
}

export function normalizeBrowserNotificationPreferences(
  raw: unknown
): BrowserNotificationPreferences {
  const defaults = cloneDefaultPreferences();
  if (!raw || typeof raw !== "object") {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const cats =
    obj.categories && typeof obj.categories === "object"
      ? (obj.categories as Record<string, unknown>)
      : {};
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
    onlyWhenUnfocused:
      typeof obj.onlyWhenUnfocused === "boolean"
        ? obj.onlyWhenUnfocused
        : defaults.onlyWhenUnfocused,
    categories: {
      coworkers:
        typeof cats.coworkers === "boolean" ? cats.coworkers : defaults.categories.coworkers,
      sessions: typeof cats.sessions === "boolean" ? cats.sessions : defaults.categories.sessions,
      tasks: typeof cats.tasks === "boolean" ? cats.tasks : defaults.categories.tasks,
    },
  };
}

export function loadBrowserNotificationPreferences(): BrowserNotificationPreferences {
  if (typeof window === "undefined") {
    return cloneDefaultPreferences();
  }
  try {
    const raw = window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY);
    if (!raw) return cloneDefaultPreferences();
    return normalizeBrowserNotificationPreferences(JSON.parse(raw));
  } catch {
    return cloneDefaultPreferences();
  }
}

export function saveBrowserNotificationPreferences(
  prefs: BrowserNotificationPreferences
): BrowserNotificationPreferences {
  const normalized = normalizeBrowserNotificationPreferences(prefs);
  if (typeof window === "undefined") {
    return normalized;
  }
  try {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota / private mode failures
  }
  try {
    window.dispatchEvent(
      new CustomEvent<BrowserNotificationPreferences>(BROWSER_NOTIFICATIONS_PREFS_EVENT, {
        detail: normalized,
      })
    );
  } catch {
    // Ignore CustomEvent dispatch failures in restricted environments
  }
  return normalized;
}

export function subscribeBrowserNotificationPreferences(
  listener: (prefs: BrowserNotificationPreferences) => void
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const handleCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail;
    listener(
      detail !== undefined
        ? normalizeBrowserNotificationPreferences(detail)
        : loadBrowserNotificationPreferences()
    );
  };
  const handleStorage = (ev: StorageEvent) => {
    if (ev.key === null || ev.key === BROWSER_NOTIFICATIONS_STORAGE_KEY) {
      listener(loadBrowserNotificationPreferences());
    }
  };
  window.addEventListener(BROWSER_NOTIFICATIONS_PREFS_EVENT, handleCustom);
  window.addEventListener("storage", handleStorage);
  return () => {
    window.removeEventListener(BROWSER_NOTIFICATIONS_PREFS_EVENT, handleCustom);
    window.removeEventListener("storage", handleStorage);
  };
}

function browserUnsupported(
  secureContext: boolean,
  reason: "no_api" | "insecure_context"
): BrowserNotificationSupport {
  return { shell: "browser", supported: false, secureContext, permission: "unsupported", reason };
}

export function getBrowserNotificationSupport(): BrowserNotificationSupport {
  if (typeof window === "undefined") {
    return browserUnsupported(false, "no_api");
  }
  const nativeSupport = getCachedNativeNotificationSupport();
  if (nativeSupport) {
    return nativeSupport;
  }
  if (window.isSecureContext === false) {
    return browserUnsupported(false, "insecure_context");
  }
  const NotificationCtor = (window as unknown as { Notification?: typeof Notification })
    .Notification;
  if (typeof NotificationCtor !== "function") {
    return browserUnsupported(true, "no_api");
  }
  try {
    const perm = normalizeNativeNotificationPermission(NotificationCtor.permission);
    if (perm === "unsupported") {
      return browserUnsupported(true, "no_api");
    }
    return { shell: "browser", supported: true, secureContext: true, permission: perm };
  } catch {
    return browserUnsupported(true, "no_api");
  }
}

export async function queryNotificationSupport(): Promise<BrowserNotificationSupport> {
  return (await queryNativeNotificationSupport()) ?? getBrowserNotificationSupport();
}

export async function requestBrowserNotificationPermission(): Promise<BrowserNotificationPermission> {
  const nativePerm = await requestNativeNotificationPermission();
  if (nativePerm !== null) {
    return nativePerm;
  }
  const support = getBrowserNotificationSupport();
  if (!support.supported) {
    return "unsupported";
  }
  const NotificationCtor = (window as unknown as { Notification?: typeof Notification })
    .Notification;
  if (typeof NotificationCtor?.requestPermission !== "function") {
    return "unsupported";
  }
  try {
    const result = await new Promise<NotificationPermission>((resolve, reject) => {
      try {
        const maybePromise = NotificationCtor.requestPermission((legacyResult) => {
          resolve(legacyResult);
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(resolve, reject);
        }
      } catch (err) {
        reject(err);
      }
    });
    return normalizeNativeNotificationPermission(result);
  } catch {
    return getBrowserNotificationSupport().permission;
  }
}

export function isDocumentUnfocused(
  doc?: Pick<Document, "visibilityState" | "hasFocus"> | null
): boolean {
  const target = doc !== undefined ? doc : typeof document !== "undefined" ? document : null;
  if (!target) return true;
  try {
    if (target.visibilityState !== "visible") {
      return true;
    }
    if (typeof target.hasFocus === "function") {
      return !target.hasFocus();
    }
    return false;
  } catch {
    return false;
  }
}

export function shouldDispatchBrowserNotification(params: {
  permission: BrowserNotificationPermission;
  prefs: BrowserNotificationPreferences;
  category: BrowserNotificationCategory;
  unfocused: boolean;
}): boolean {
  if (params.permission !== "granted") return false;
  if (!params.prefs.enabled) return false;
  if (!params.prefs.categories[params.category]) return false;
  if (params.prefs.onlyWhenUnfocused && !params.unfocused) return false;
  return true;
}

function firstNonEmpty(...values: Array<unknown>): string {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return "";
}

export function sanitizeNotificationText(input: unknown, maxChars: number): string {
  if (typeof input !== "string") return "";
  // Replace line breaks/tabs with spaces, strip C0/DEL/C1 control characters, collapse spaces.
  const cleaned = input
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (maxChars <= 0) return "";
  const runes = Array.from(cleaned);
  if (runes.length <= maxChars) return cleaned;
  return `${runes.slice(0, maxChars).join("")}...`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function buildNotificationTag(category: BrowserNotificationCategory, dedupeKey: string): string {
  return `hydra-${category}-${fnv1aHex(dedupeKey)}`;
}

/**
 * Always prefer the Hub-authenticated wire envelope `frame.machine_id` over an untrusted
 * agent payload `machine_id` to prevent cross-machine spoofing.
 */
function resolveAuthoritativeMachineId(
  frame: Pick<WireFrame, "machine_id">,
  payloadMachineId: unknown
): string {
  return firstNonEmpty(frame.machine_id, payloadMachineId);
}

export interface SpawnBrowserNotificationOptions {
  title: string;
  body: string;
  tag?: string;
  icon?: string;
  onClick?: (notification: Notification) => void;
  onClose?: (notification: Notification) => void;
  createNotification?: (title: string, options: NotificationOptions) => Notification | null;
}

export type SpawnBrowserNotificationResult =
  | { ok: true; notification: Notification }
  | { ok: false; error?: unknown };

export function focusBrowserWindow(): void {
  if (typeof window === "undefined") return;
  if (getNotificationRuntimeShell() === "desktop") {
    void focusNativeDesktopWindow();
  }
  try {
    window.focus();
  } catch {
    // Ignore focus restrictions
  }
}

export type DispatchRuntimeNotificationResult =
  | { ok: true; notification?: Notification }
  | { ok: false; error?: unknown };

export async function dispatchRuntimeNotification(
  opts: SpawnBrowserNotificationOptions & { target?: BrowserNotificationTarget }
): Promise<DispatchRuntimeNotificationResult> {
  const shell = getNotificationRuntimeShell();
  if (!opts.createNotification && (shell === "desktop" || shell === "mobile_android")) {
    return sendNativeNotification({
      title: opts.title,
      body: opts.body,
      tag: opts.tag,
      target: opts.target,
    });
  }
  return spawnBrowserNotification(opts);
}

export function safeCloseBrowserNotification(notification: Notification): void {
  try {
    notification.close();
  } catch {
    // Ignore close errors on already-closed notifications
  }
}

/**
 * Constructs a native browser Notification and binds optional onclick/onclose handlers
 * in isolated try/catch blocks so handler restrictions never mask successful dispatch.
 */
export function spawnBrowserNotification(
  opts: SpawnBrowserNotificationOptions
): SpawnBrowserNotificationResult {
  const notifOpts: NotificationOptions = {
    body: opts.body,
    icon: opts.icon ?? BROWSER_NOTIFICATION_ICON,
    tag: opts.tag,
  };

  let notification: Notification | null = null;
  try {
    if (opts.createNotification) {
      notification = opts.createNotification(opts.title, notifOpts);
    } else {
      if (typeof window === "undefined") {
        return { ok: false };
      }
      const NotificationCtor = (window as unknown as { Notification?: typeof Notification })
        .Notification;
      if (typeof NotificationCtor !== "function") {
        return { ok: false };
      }
      notification = new NotificationCtor(opts.title, notifOpts);
    }
  } catch (error) {
    return { ok: false, error };
  }

  if (!notification) {
    return { ok: false };
  }

  if (opts.onClose) {
    const onClose = opts.onClose;
    try {
      notification.onclose = () => {
        onClose(notification);
      };
    } catch {
      // Ignore environments where onclose assignment is restricted
    }
  }

  if (opts.onClick) {
    const onClick = opts.onClick;
    try {
      notification.onclick = () => {
        onClick(notification);
      };
    } catch {
      // Ignore environments where onclick assignment is restricted
    }
  }

  return { ok: true, notification };
}

/**
 * Extracts a sanitized desktop notification descriptor strictly from the 6 high-SNR
 * `notify === true` event contracts aligned with `internal/agent/client/notify_meta.go`.
 * All other wire frames (including routine workroom chat & status updates) return null.
 */
export function extractBrowserNotification(
  frame: WireFrame,
  opts?: { getMachineName?: (machineId: string) => string | undefined }
): BrowserNotificationDescriptor | null {
  if (!frame || frame.type !== "event" || !frame.payload || typeof frame.payload !== "object") {
    return null;
  }

  const resolveMachineLabel = (machineId: string, payloadMachineName?: string): string =>
    firstNonEmpty(payloadMachineName, opts?.getMachineName?.(machineId), machineId);

  switch (frame.action) {
    case EventWorkroomNeedsAttention: {
      const ev = frame.payload as Partial<WorkroomNeedsAttentionEvent>;
      if (ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      if (!machineId) return null;
      const roomId = firstNonEmpty(ev.room_id) || undefined;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const rawTitle = sanitizeNotificationText(ev.title, MAX_TITLE_CHARS);
      let title: string;
      if (!rawTitle) {
        title = sanitizeNotificationText(`[${mLabel} · Coworkers] Needs Attention`, MAX_TITLE_CHARS);
      } else if (mLabel && !rawTitle.includes(mLabel)) {
        title = sanitizeNotificationText(`[${mLabel}] ${rawTitle}`, MAX_TITLE_CHARS);
      } else {
        title = rawTitle;
      }
      const body =
        sanitizeNotificationText(ev.body, MAX_BODY_CHARS) || "Workroom requires your attention";
      const dedupeKey = `${EventWorkroomNeedsAttention}:${machineId}:${roomId ?? ""}:${title}:${body}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("coworkers", dedupeKey),
        category: "coworkers",
        title,
        body,
        target: { kind: "coworkers", machineId, roomId },
      };
    }

    case "session.interaction_requested": {
      const ev = frame.payload as Partial<InteractionRequestedEvent>;
      if (ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      const agentType = firstNonEmpty(ev.agent_type);
      const sessionId = firstNonEmpty(ev.session_id);
      if (!machineId || !agentType || !sessionId) return null;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const projLabel = firstNonEmpty(ev.project_name, ev.session_title, sessionId);
      const prefix = ev.kind === "question" ? "Question: " : "Approval needed: ";
      const firstQuestion =
        Array.isArray(ev.questions) && ev.questions.length > 0 ? ev.questions[0]?.prompt : "";
      const detail = firstNonEmpty(ev.summary, ev.title, firstQuestion, "Action required");
      const title = sanitizeNotificationText(`[${mLabel} · ${agentType}] ${projLabel}`, MAX_TITLE_CHARS);
      const body = sanitizeNotificationText(`${prefix}${detail}`, MAX_BODY_CHARS);
      const stableId = firstNonEmpty(
        ev.interaction_id,
        typeof ev.created_at === "number" && ev.created_at > 0 ? String(ev.created_at) : "",
        detail
      );
      const dedupeKey = `session.interaction_requested:${machineId}:${agentType}:${sessionId}:${stableId}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("sessions", dedupeKey),
        category: "sessions",
        title,
        body,
        target: { kind: "session", machineId, agentType, sessionId },
      };
    }

    case "session.turn_completed": {
      const ev = frame.payload as Partial<TurnCompletedEvent>;
      if (ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      const agentType = firstNonEmpty(ev.agent_type);
      const sessionId = firstNonEmpty(ev.session_id);
      if (!machineId || !agentType || !sessionId) return null;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const projLabel = firstNonEmpty(ev.project_name, ev.title, sessionId);
      const rawBody = firstNonEmpty(
        ev.preview,
        ev.title ? `${ev.title} completed` : "",
        "Turn completed"
      );
      const title = sanitizeNotificationText(`[${mLabel} · ${agentType}] ${projLabel}`, MAX_TITLE_CHARS);
      const body = sanitizeNotificationText(rawBody, MAX_BODY_CHARS);
      const stableId =
        typeof ev.completed_at === "number" && ev.completed_at > 0
          ? String(ev.completed_at)
          : body;
      const dedupeKey = `session.turn_completed:${machineId}:${agentType}:${sessionId}:${stableId}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("sessions", dedupeKey),
        category: "sessions",
        title,
        body,
        target: { kind: "session", machineId, agentType, sessionId },
      };
    }

    case EventTaskAskOpened: {
      const ev = frame.payload as Partial<TaskAskOpenedEvent>;
      if (ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      if (!machineId) return null;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const projName = firstNonEmpty(ev.project_name);
      const title = sanitizeNotificationText(
        projName ? `[${mLabel} · ${projName}] Needs You` : `[${mLabel} · Tasks] Needs You`,
        MAX_TITLE_CHARS
      );
      const detail = firstNonEmpty(ev.ask?.prompt, ev.task_title, "Task requires your attention");
      const body = sanitizeNotificationText(detail, MAX_BODY_CHARS);
      const stableId = firstNonEmpty(ev.ask?.id, ev.ask?.task_id, body);
      const dedupeKey = `${EventTaskAskOpened}:${machineId}:${stableId}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("tasks", dedupeKey),
        category: "tasks",
        title,
        body,
        target: { kind: "tasks", machineId },
      };
    }

    case EventTaskGroupUpdated: {
      const ev = frame.payload as Partial<TaskGroupSummary>;
      if (ev.status !== "pending_approval" || ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      if (!machineId) return null;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const projName = firstNonEmpty(ev.project_name);
      const title = sanitizeNotificationText(
        projName && projName !== "Global"
          ? `[${mLabel} · ${projName}] Approval Needed`
          : `[${mLabel} · Tasks] Approval Needed`,
        MAX_TITLE_CHARS
      );
      const body = sanitizeNotificationText(
        firstNonEmpty(ev.title, "Task group awaiting approval"),
        MAX_BODY_CHARS
      );
      const stableId = firstNonEmpty(
        ev.id,
        typeof ev.updated_at === "number" && ev.updated_at > 0 ? String(ev.updated_at) : "",
        body
      );
      const dedupeKey = `${EventTaskGroupUpdated}:${machineId}:${stableId}:${ev.updated_at ?? ""}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("tasks", dedupeKey),
        category: "tasks",
        title,
        body,
        target: { kind: "tasks", machineId },
      };
    }

    case EventTaskChainCompleted: {
      const ev = frame.payload as Partial<TaskChainCompletedEvent>;
      if (ev.notify !== true) return null;
      const machineId = resolveAuthoritativeMachineId(frame, ev.machine_id);
      if (!machineId) return null;
      const mLabel = resolveMachineLabel(machineId, ev.machine_name);
      const projName = firstNonEmpty(ev.project_name);
      const status = firstNonEmpty(ev.status, "completed");
      const title = sanitizeNotificationText(
        projName ? `[${mLabel} · ${projName}] Task ${status}` : `[${mLabel} · Tasks] ${status}`,
        MAX_TITLE_CHARS
      );
      const taskCount =
        typeof ev.task_count === "number" && Number.isFinite(ev.task_count) ? ev.task_count : 0;
      const rawBody = firstNonEmpty(ev.title, `Task chain ${status} (${taskCount} tasks)`);
      const body = sanitizeNotificationText(rawBody, MAX_BODY_CHARS);
      const stableId = firstNonEmpty(ev.root_id, body);
      const dedupeKey = `${EventTaskChainCompleted}:${machineId}:${stableId}:${status}`;
      return {
        dedupeKey,
        tag: buildNotificationTag("tasks", dedupeKey),
        category: "tasks",
        title,
        body,
        target: { kind: "tasks", machineId },
      };
    }

    default:
      return null;
  }
}

export interface BrowserNotificationDeduplicator {
  claim: (dedupeKey: string, now?: number) => boolean;
  clear: () => void;
  close: () => void;
}

interface DedupeBroadcastMessage {
  type: "notified";
  key: string;
  ts: number;
}

export function createBrowserNotificationDeduplicator(opts?: {
  ttlMs?: number;
  maxEntries?: number;
  channelName?: string;
}): BrowserNotificationDeduplicator {
  const ttlMs = Math.max(500, opts?.ttlMs ?? DEFAULT_DEDUPE_TTL_MS);
  const maxEntries = Math.max(16, opts?.maxEntries ?? MAX_DEDUPE_ENTRIES);
  const channelName = opts?.channelName ?? BROWSER_NOTIFICATIONS_CHANNEL_NAME;
  const seen = new Map<string, number>();

  const prune = (now: number) => {
    for (const [k, ts] of seen) {
      if (now - ts > ttlMs) {
        seen.delete(k);
      }
    }
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next();
      if (oldest.done) break;
      seen.delete(oldest.value);
    }
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = (ev: MessageEvent<unknown>) => {
        const msg = ev.data as Partial<DedupeBroadcastMessage> | null;
        if (!msg || msg.type !== "notified" || typeof msg.key !== "string" || !msg.key) {
          return;
        }
        const now = Date.now();
        const ts = typeof msg.ts === "number" && Number.isFinite(msg.ts) ? msg.ts : now;
        prune(now);
        seen.set(msg.key, Math.min(ts, now));
      };
    } catch {
      channel = null;
    }
  }

  return {
    claim(dedupeKey: string, now = Date.now()): boolean {
      prune(now);
      // Broadcast & store only an opaque hash so no message payload ever leaves memory.
      const opaqueKey = fnv1aHex(dedupeKey);
      const existing = seen.get(opaqueKey);
      if (existing !== undefined && now - existing <= ttlMs) {
        return false;
      }
      seen.set(opaqueKey, now);
      if (channel) {
        try {
          const payload: DedupeBroadcastMessage = { type: "notified", key: opaqueKey, ts: now };
          channel.postMessage(payload);
        } catch {
          // Ignore BroadcastChannel post errors
        }
      }
      return true;
    },
    clear() {
      seen.clear();
    },
    close() {
      seen.clear();
      if (channel) {
        try {
          channel.onmessage = null;
          channel.close();
        } catch {
          // Ignore close errors
        }
        channel = null;
      }
    },
  };
}

function sumPositiveCounts(map: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const val of Object.values(map)) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      total += Math.floor(val);
    }
  }
  return total;
}

export function computeTotalAttentionBadgeCount(params: {
  tasksNeedsYouByMachine: Readonly<Record<string, number>>;
  coworkersNeedsBossByMachine: Readonly<Record<string, number>>;
  sessions: ReadonlyArray<Pick<SessionSummary, "status">>;
}): number {
  const waitingSessions = params.sessions.reduce(
    (acc, session) => acc + (session.status === "waiting_input" ? 1 : 0),
    0
  );
  return (
    sumPositiveCounts(params.tasksNeedsYouByMachine) +
    sumPositiveCounts(params.coworkersNeedsBossByMachine) +
    waitingSessions
  );
}

export function formatDocumentTitleWithBadge(baseTitle: string, count: number): string {
  const cleanBase = baseTitle.trim() || DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE;
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safeCount > 0 ? `(${safeCount}) ${cleanBase}` : cleanBase;
}

interface AppBadgeNavigator {
  setAppBadge?: (contents?: number) => Promise<void> | void;
  clearAppBadge?: () => Promise<void> | void;
}

export function syncAppBadge(count: number, nav?: AppBadgeNavigator | null): void {
  const target =
    nav !== undefined ? nav : typeof navigator !== "undefined" ? (navigator as unknown as AppBadgeNavigator) : null;
  if (!target) return;
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  try {
    if (safeCount > 0) {
      if (typeof target.setAppBadge === "function") void Promise.resolve(target.setAppBadge(safeCount)).catch(() => {});
    } else if (typeof target.clearAppBadge === "function") {
      void Promise.resolve(target.clearAppBadge()).catch(() => {});
    } else if (typeof target.setAppBadge === "function") {
      void Promise.resolve(target.setAppBadge(0)).catch(() => {});
    }
  } catch {
    // Ignore unsupported / permission-restricted Badging API errors
  }
}
