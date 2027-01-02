const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

/**
 * Pure allowlist matching web/public/sw.js (SEC-PR3-1).
 * NEVER caches /api/*, /ws/*, /healthz, HTML navigation, query-bearing requests,
 * traversal/encoded paths, no-cache resources, or sensitive payloads.
 */
export function isCacheableStaticAssetPath(pathname: string, search = ""): boolean {
  if (!pathname || search) return false;
  if (
    pathname.includes("..") ||
    pathname.includes("\\") ||
    ENCODED_TRAVERSAL_RE.test(pathname)
  ) {
    return false;
  }
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/ws" ||
    pathname.startsWith("/ws/") ||
    pathname === "/healthz" ||
    pathname === "/sw.js"
  ) {
    return false;
  }
  return pathname.startsWith("/assets/") || pathname.startsWith("/icons/");
}

export interface NativeWebViewShellWindow {
  __TAURI_INTERNALS__?: unknown;
  __HYDRA_MOBILE_BRIDGE__?: {
    isNativeMobile?: unknown;
  } | null;
}

function resolveShellWindow(
  targetWin?: NativeWebViewShellWindow | null
): NativeWebViewShellWindow | null {
  if (targetWin !== undefined) {
    return targetWin;
  }
  return typeof window !== "undefined"
    ? (window as unknown as NativeWebViewShellWindow)
    : null;
}

/**
 * Returns true when running inside the native Android WebView shell.
 */
export function isNativeAndroidShell(
  targetWin?: NativeWebViewShellWindow | null
): boolean {
  const win = resolveShellWindow(targetWin);
  return Boolean(win?.__HYDRA_MOBILE_BRIDGE__?.isNativeMobile);
}

/**
 * Returns true when running inside the native Desktop Tauri v2 shell.
 */
export function isNativeDesktopShell(
  targetWin?: NativeWebViewShellWindow | null
): boolean {
  const win = resolveShellWindow(targetWin);
  return !isNativeAndroidShell(win) && Boolean(win?.__TAURI_INTERNALS__);
}

/**
 * Single source of truth for whether Hydra is running inside a native WebView shell
 * (Desktop Tauri v2 or Android native mobile shell) rather than a standard browser.
 */
export function isNativeWebViewShell(
  targetWin?: NativeWebViewShellWindow | null
): boolean {
  const win = resolveShellWindow(targetWin);
  return isNativeDesktopShell(win) || isNativeAndroidShell(win);
}

/**
 * Registers the minimal static-shell PWA Service Worker in secure browser contexts.
 * Inside Desktop Tauri or Android native shells, skips registration and proactively
 * unregisters any stale Service Worker (e.g. legacy `hydra-shell-v1`).
 */
export function registerHydraServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return;
  }
  if (isNativeWebViewShell()) {
    if (
      "serviceWorker" in navigator &&
      typeof navigator.serviceWorker?.getRegistrations === "function"
    ) {
      void navigator.serviceWorker
        .getRegistrations()
        .then((regs) =>
          Promise.all(
            regs.map((reg) =>
              Promise.resolve(reg.unregister()).catch(() => false)
            )
          )
        )
        .catch(() => {
          // Ignore unregister errors in restricted WebViews.
        });
    }
    return;
  }
  if (!window.isSecureContext || !("serviceWorker" in navigator)) {
    return;
  }
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch(() => {
        // Ignore registration errors in restricted/private browsing contexts.
      });
  });
}
