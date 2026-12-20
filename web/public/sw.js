/* Hydra minimal PWA Service Worker (SEC-PR3-1: ZERO business/API/WS caching). */
const CACHE_NAME = "hydra-shell-v1";
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

function isCacheableStaticPath(pathname) {
  if (typeof pathname !== "string" || !pathname) return false;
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

function isCacheableResponse(response) {
  if (!response || !response.ok || response.type !== "basic") {
    return false;
  }
  const cacheControl = (response.headers.get("Cache-Control") || "").toLowerCase();
  if (
    cacheControl.includes("no-store") ||
    cacheControl.includes("no-cache") ||
    cacheControl.includes("private")
  ) {
    return false;
  }
  const contentType = (response.headers.get("Content-Type") || "").toLowerCase();
  if (
    contentType.includes("text/html") ||
    contentType.includes("application/json") ||
    contentType.includes("application/x-ndjson")
  ) {
    return false;
  }
  return true;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET" || req.mode === "navigate") {
    return;
  }
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin || url.search) {
    return;
  }
  if (!isCacheableStaticPath(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((cached) => {
        if (cached) {
          return cached;
        }
        return fetch(req).then((networkResp) => {
          if (isCacheableResponse(networkResp)) {
            cache.put(req, networkResp.clone()).catch(() => {});
          }
          return networkResp;
        });
      })
    )
  );
});
