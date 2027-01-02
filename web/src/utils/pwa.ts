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

/**
 * Returns true when running inside a native Hydra shell (Desktop Tauri v2 or Android WebView)
 * that serves local bundled assets and must never install a PWA Service Worker.
 */
export function isNativeWebViewShell(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__HYDRA_MOBILE_BRIDGE__" in window)
  );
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
