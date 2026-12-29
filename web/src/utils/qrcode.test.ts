import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  encodeQRMatrix,
  inspectHubOriginSecurity,
  normalizeHubOriginForQR,
  qrMatrixToSvgPath,
} from "./qrcode.js";
import { isCacheableStaticAssetPath } from "./pwa.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("qrcode & hub origin normalization (SEC-PR3-2)", () => {
  it("strips credentials, path, query params, and hash fragments to encode strictly origin", () => {
    expect(
      normalizeHubOriginForQR(
        "https://user:secret@hydra-mac.tail1234.ts.net/m/m1/s/s1?token=actrl_pair_secret#jwt=xyz"
      )
    ).toBe("https://hydra-mac.tail1234.ts.net");

    expect(normalizeHubOriginForQR("https://hydra-mac.tail1234.ts.net:8443/foo?a=1")).toBe(
      "https://hydra-mac.tail1234.ts.net:8443"
    );
    expect(normalizeHubOriginForQR("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");

    expect(normalizeHubOriginForQR("javascript:alert(1)")).toBeNull();
    expect(normalizeHubOriginForQR("file:///etc/passwd")).toBeNull();
    expect(normalizeHubOriginForQR("")).toBeNull();
  });

  it("classifies HTTPS, Tailscale MagicDNS, loopback, and insecure HTTP accurately", () => {
    const ts = inspectHubOriginSecurity("https://hydra-mac.tail1234.ts.net");
    expect(ts).toMatchObject({
      origin: "https://hydra-mac.tail1234.ts.net",
      isHTTPS: true,
      isLoopback: false,
      isSecureContext: true,
      isTailscaleMagicDNS: true,
    });

    const local = inspectHubOriginSecurity("http://127.0.0.1:8080");
    expect(local).toMatchObject({
      origin: "http://127.0.0.1:8080",
      isHTTPS: false,
      isLoopback: true,
      isSecureContext: true,
      isTailscaleMagicDNS: false,
    });

    const insecure = inspectHubOriginSecurity("http://100.64.0.10:8080");
    expect(insecure).toMatchObject({
      origin: "http://100.64.0.10:8080",
      isHTTPS: false,
      isLoopback: false,
      isSecureContext: false,
      isTailscaleMagicDNS: false,
    });
  });

  it("generates a valid ISO/IEC 18004 QR matrix with exact finder patterns and deterministic SVG path", () => {
    const url = "https://hydra-mac.tail1234.ts.net:8443";
    const qr = encodeQRMatrix(url);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules).toHaveLength(qr.size);
    expect(qr.modules[0]).toHaveLength(qr.size);

    // Verify 7x7 finder borders at top-left, top-right, bottom-left and dark module.
    const checkFinder = (top: number, left: number) => {
      for (let i = 0; i < 7; i++) {
        expect(qr.modules[top][left + i]).toBe(true);
        expect(qr.modules[top + 6][left + i]).toBe(true);
        expect(qr.modules[top + i][left]).toBe(true);
        expect(qr.modules[top + i][left + 6]).toBe(true);
      }
      for (let r = 2; r <= 4; r++) {
        for (let c = 2; c <= 4; c++) {
          expect(qr.modules[top + r][left + c]).toBe(true);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(0, qr.size - 7);
    checkFinder(qr.size - 7, 0);
    expect(qr.modules[qr.size - 8][8]).toBe(true);

    const svg = qrMatrixToSvgPath(qr, 4);
    expect(svg.viewBoxSize).toBe(qr.size + 8);
    expect(svg.pathData.startsWith("M")).toBe(true);
    expect(svg.pathData.length).toBeGreaterThan(200);

    // Deterministic output for identical payload
    expect(qrMatrixToSvgPath(encodeQRMatrix(url), 4)).toEqual(svg);
    expect(() => encodeQRMatrix("")).toThrow();
  });
});

describe("PWA Service Worker zero-business-caching policy (SEC-PR3-1)", () => {
  it("never allows caching /api/*, /ws/*, /healthz, /sw.js, traversal/encoded paths, query strings, or HTML navigation", () => {
    for (const forbidden of [
      "/",
      "/index.html",
      "/m/m1/s/s1",
      "/api",
      "/api/machines",
      "/api/auth/me",
      "/api/machines/m1/rpc",
      "/ws",
      "/ws/client",
      "/ws/agent",
      "/healthz",
      "/sw.js",
      "/theme-init.js",
      "/manifest.webmanifest",
      "/assets/../api/machines",
      "/assets/%2e%2e/api/machines",
      "/assets/%2E%2E/api/machines",
      "/assets/%2f/secret",
      "/icons/%5c../api/machines",
      "/icons/foo\\bar.png",
    ]) {
      expect(isCacheableStaticAssetPath(forbidden), forbidden).toBe(false);
    }

    // Query-bearing asset requests must never be cached.
    expect(isCacheableStaticAssetPath("/assets/index-abc123.js", "?v=1")).toBe(false);
    expect(isCacheableStaticAssetPath("/icons/icon-192.png", "?token=secret")).toBe(false);

    for (const allowed of [
      "/assets/index-abc123.js",
      "/assets/index-abc123.css",
      "/icons/icon-192.png",
      "/icons/icon-512.png",
    ]) {
      expect(isCacheableStaticAssetPath(allowed), allowed).toBe(true);
    }
  });

  it("verifies web/public/sw.js enforces denylist for /api/, /ws/, query strings, encoded traversal, navigation, and no-cache/no-store", () => {
    const swPath = path.resolve(__dirname, "../../public/sw.js");
    const src = fs.readFileSync(swPath, "utf8");
    expect(src).toContain('pathname.startsWith("/api/")');
    expect(src).toContain('pathname.startsWith("/ws/")');
    expect(src).toContain('req.mode === "navigate"');
    expect(src).toContain("url.search");
    expect(src).toContain("ENCODED_TRAVERSAL_RE");
    expect(src).toContain('pathname.includes("..")');
    expect(src).toContain('cacheControl.includes("no-store")');
    expect(src).toContain('cacheControl.includes("no-cache")');
    expect(src).toContain('contentType.includes("application/json")');
    expect(src).toContain('contentType.includes("text/html")');
  });
});
