/**
 * Pure allowlist matching web/public/sw.js (SEC-PR3-1).
 * NEVER caches /api/*, /ws/*, /healthz, HTML navigation, or sensitive payloads.
 */
export function isCacheableStaticAssetPath(pathname: string): boolean {
  if (!pathname) return false;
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
  return (
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/icons/") ||
    pathname === "/manifest.webmanifest"
  );
}

/**
 * Registers the minimal static-shell PWA Service Worker in secure browser contexts.
 */
export function registerHydraServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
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
