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
 * Registers the minimal static-shell PWA Service Worker in secure browser contexts.
 */
export function registerHydraServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return;
  }
  if ("__TAURI_INTERNALS__" in window) {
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
