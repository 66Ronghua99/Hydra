import type { HydraMobileBridge } from "./mobileBridge.js";

export type NotificationRuntimeShell = "desktop" | "mobile_android" | "browser";

export type NativeNotificationPermission = "default" | "granted" | "denied" | "unsupported";

export type NotificationTargetPayload =
  | { kind: "coworkers"; machineId: string; roomId?: string }
  | { kind: "session"; machineId: string; agentType: string; sessionId: string }
  | { kind: "tasks"; machineId: string };

export interface TauriInternalsLike {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export interface NativeNotificationWindow {
  __TAURI_INTERNALS__?: TauriInternalsLike | null;
  __HYDRA_MOBILE_BRIDGE__?: HydraMobileBridge | null;
  __HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__?: (targetJson: unknown) => boolean;
  focus?: () => void;
}

export interface NativeNotificationSendPayload {
  title: string;
  body: string;
  tag?: string;
  target?: NotificationTargetPayload;
}

export type NativeNotificationSendResult = { ok: true } | { ok: false; error?: unknown };

export interface NativeNotificationSupportSnapshot {
  shell: "desktop" | "mobile_android";
  supported: boolean;
  secureContext: boolean;
  permission: NativeNotificationPermission;
  reason?: "bridge_unavailable";
}

const MAX_TARGET_JSON_BYTES = 4096;
const MAX_TARGET_FIELD_CHARS = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

// WeakMap keyed by the host bridge object (__TAURI_INTERNALS__ or __HYDRA_MOBILE_BRIDGE__)
// so each runtime instance caches its latest async OS permission with zero cross-test leakage.
const nativePermissionCache = new WeakMap<object, NativeNotificationPermission>();

function getHostWindow(
  targetWin?: NativeNotificationWindow | null
): NativeNotificationWindow | null {
  if (targetWin !== undefined) {
    return targetWin;
  }
  return typeof window !== "undefined" ? (window as unknown as NativeNotificationWindow) : null;
}

function getMobileBridgeObject(
  targetWin?: NativeNotificationWindow | null
): HydraMobileBridge | null {
  const host = getHostWindow(targetWin);
  if (!host) return null;
  try {
    const raw = host.__HYDRA_MOBILE_BRIDGE__;
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

function getTauriInternalsObject(
  targetWin?: NativeNotificationWindow | null
): TauriInternalsLike | null {
  const host = getHostWindow(targetWin);
  if (!host) return null;
  try {
    const raw = host.__TAURI_INTERNALS__;
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

export function normalizeNativeNotificationPermission(
  value: unknown
): NativeNotificationPermission {
  if (value === "granted" || value === "denied" || value === "default") {
    return value;
  }
  return "unsupported";
}

/**
 * Detects whether Hydra is running inside the native Android WebView shell,
 * Desktop Tauri v2 shell, or a standard web browser / PWA.
 */
export function getNotificationRuntimeShell(
  targetWin?: NativeNotificationWindow | null
): NotificationRuntimeShell {
  const bridge = getMobileBridgeObject(targetWin);
  if (
    bridge &&
    (Boolean(bridge.isNativeMobile) ||
      typeof bridge.getNotificationPermission === "function" ||
      typeof bridge.requestNotificationPermission === "function" ||
      typeof bridge.sendNotification === "function")
  ) {
    return "mobile_android";
  }

  const tauri = getTauriInternalsObject(targetWin);
  if (tauri) {
    return "desktop";
  }

  return "browser";
}

export function hasNativeNotificationBridge(
  shell: NotificationRuntimeShell,
  targetWin?: NativeNotificationWindow | null
): boolean {
  if (shell === "desktop") {
    const tauri = getTauriInternalsObject(targetWin);
    return typeof tauri?.invoke === "function";
  }
  if (shell === "mobile_android") {
    const bridge = getMobileBridgeObject(targetWin);
    return (
      typeof bridge?.getNotificationPermission === "function" &&
      typeof bridge?.sendNotification === "function"
    );
  }
  return false;
}

function getCacheKey(
  shell: "desktop" | "mobile_android",
  targetWin?: NativeNotificationWindow | null
): object | null {
  return shell === "desktop"
    ? getTauriInternalsObject(targetWin)
    : getMobileBridgeObject(targetWin);
}

export function getCachedNativeNotificationSupport(
  targetWin?: NativeNotificationWindow | null
): NativeNotificationSupportSnapshot | null {
  const shell = getNotificationRuntimeShell(targetWin);
  if (shell === "browser") {
    return null;
  }
  if (!hasNativeNotificationBridge(shell, targetWin)) {
    return {
      shell,
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    };
  }
  const key = getCacheKey(shell, targetWin);
  const cached = key ? nativePermissionCache.get(key) : undefined;
  if (cached === "unsupported") {
    return {
      shell,
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    };
  }
  return {
    shell,
    supported: true,
    secureContext: true,
    permission: cached ?? "default",
  };
}

function cacheNativePermission(
  shell: "desktop" | "mobile_android",
  permission: NativeNotificationPermission,
  targetWin?: NativeNotificationWindow | null
): void {
  const key = getCacheKey(shell, targetWin);
  if (key) {
    nativePermissionCache.set(key, permission);
  }
}

export async function queryNativeNotificationSupport(
  targetWin?: NativeNotificationWindow | null
): Promise<NativeNotificationSupportSnapshot | null> {
  const shell = getNotificationRuntimeShell(targetWin);
  if (shell === "browser") {
    return null;
  }
  if (!hasNativeNotificationBridge(shell, targetWin)) {
    return {
      shell,
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    };
  }
  try {
    let raw: unknown;
    if (shell === "desktop") {
      const tauri = getTauriInternalsObject(targetWin);
      raw = await tauri?.invoke?.("get_native_notification_permission");
    } else {
      const bridge = getMobileBridgeObject(targetWin);
      raw = await bridge?.getNotificationPermission?.();
    }
    const permission = normalizeNativeNotificationPermission(raw);
    cacheNativePermission(shell, permission, targetWin);
    if (permission === "unsupported") {
      return {
        shell,
        supported: false,
        secureContext: true,
        permission: "unsupported",
        reason: "bridge_unavailable",
      };
    }
    return {
      shell,
      supported: true,
      secureContext: true,
      permission,
    };
  } catch {
    cacheNativePermission(shell, "unsupported", targetWin);
    return {
      shell,
      supported: false,
      secureContext: true,
      permission: "unsupported",
      reason: "bridge_unavailable",
    };
  }
}

export async function requestNativeNotificationPermission(
  targetWin?: NativeNotificationWindow | null
): Promise<NativeNotificationPermission | null> {
  const shell = getNotificationRuntimeShell(targetWin);
  if (shell === "browser") {
    return null;
  }
  if (!hasNativeNotificationBridge(shell, targetWin)) {
    return "unsupported";
  }
  try {
    let raw: unknown;
    if (shell === "desktop") {
      const tauri = getTauriInternalsObject(targetWin);
      raw = await tauri?.invoke?.("request_native_notification_permission");
    } else {
      const bridge = getMobileBridgeObject(targetWin);
      if (typeof bridge?.requestNotificationPermission !== "function") {
        return "unsupported";
      }
      raw = await bridge.requestNotificationPermission();
    }
    const permission = normalizeNativeNotificationPermission(raw);
    cacheNativePermission(shell, permission, targetWin);
    return permission;
  } catch {
    const refreshed = await queryNativeNotificationSupport(targetWin);
    return refreshed?.permission ?? "unsupported";
  }
}

export async function sendNativeNotification(
  payload: NativeNotificationSendPayload,
  targetWin?: NativeNotificationWindow | null
): Promise<NativeNotificationSendResult> {
  const shell = getNotificationRuntimeShell(targetWin);
  if (shell === "browser" || !hasNativeNotificationBridge(shell, targetWin)) {
    return { ok: false };
  }

  try {
    if (shell === "desktop") {
      const tauri = getTauriInternalsObject(targetWin);
      let targetJson: string | undefined;
      if (payload.target) {
        targetJson = JSON.stringify(payload.target);
      }
      await tauri?.invoke?.("send_native_notification", {
        payload: {
          title: payload.title,
          body: payload.body,
          ...(payload.tag ? { tag: payload.tag } : {}),
          ...(targetJson ? { target_json: targetJson } : {}),
        },
      });
      return { ok: true };
    }

    const bridge = getMobileBridgeObject(targetWin);
    const ok = await bridge?.sendNotification?.({
      title: payload.title,
      body: payload.body,
      ...(payload.tag ? { tag: payload.tag } : {}),
      ...(payload.target ? { target: payload.target } : {}),
    });
    return ok ? { ok: true } : { ok: false };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function focusNativeDesktopWindow(
  targetWin?: NativeNotificationWindow | null
): Promise<boolean> {
  if (getNotificationRuntimeShell(targetWin) !== "desktop") {
    return false;
  }
  const tauri = getTauriInternalsObject(targetWin);
  if (typeof tauri?.invoke !== "function") {
    return false;
  }
  try {
    await tauri.invoke("focus_main_window");
    return true;
  } catch {
    return false;
  }
}

function readSafeTargetField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TARGET_FIELD_CHARS || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Strictly validates a notification navigation payload received from a native shell
 * (JSON string or plain object) against the allowlisted target schema.
 */
export function parseNotificationTarget(raw: unknown): NotificationTargetPayload | null {
  let candidate: unknown = raw;
  if (typeof candidate === "string") {
    if (candidate.length === 0 || candidate.length > MAX_TARGET_JSON_BYTES) {
      return null;
    }
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }

  const obj = candidate as Record<string, unknown>;
  const kind = obj.kind;
  const machineId = readSafeTargetField(obj.machineId);
  if (!machineId) {
    return null;
  }

  if (kind === "tasks") {
    return { kind: "tasks", machineId };
  }

  if (kind === "coworkers") {
    if (obj.roomId === undefined || obj.roomId === null || obj.roomId === "") {
      return { kind: "coworkers", machineId };
    }
    const roomId = readSafeTargetField(obj.roomId);
    if (!roomId) {
      return null;
    }
    return { kind: "coworkers", machineId, roomId };
  }

  if (kind === "session") {
    const agentType = readSafeTargetField(obj.agentType);
    const sessionId = readSafeTargetField(obj.sessionId);
    if (!agentType || !sessionId) {
      return null;
    }
    return { kind: "session", machineId, agentType, sessionId };
  }

  return null;
}

/**
 * Registers an exception-safe, schema-validated notification tap router on
 * `window.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__`.
 * Returns an idempotent cleanup function that restores any previous handler.
 */
export function registerMobileNotificationNavigateHandler(
  fn: (target: NotificationTargetPayload) => boolean,
  targetWin?: NativeNotificationWindow | null
): () => void {
  const host = getHostWindow(targetWin);
  if (!host) {
    return () => {};
  }
  const previous = host.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__;
  const wrapper = (rawTarget: unknown): boolean => {
    const parsed = parseNotificationTarget(rawTarget);
    if (!parsed) {
      return false;
    }
    try {
      return Boolean(fn(parsed));
    } catch {
      return false;
    }
  };
  try {
    host.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ = wrapper;
  } catch {
    return () => {};
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (host.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ === wrapper) {
        if (previous !== undefined) {
          host.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__ = previous;
        } else {
          delete host.__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__;
        }
      }
    } catch {
      // Ignore restricted window teardown errors.
    }
  };
}
