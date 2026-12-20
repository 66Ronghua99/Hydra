import { expect, loginAndUnlock, test } from "../src/fixtures.js";

test.describe("PR 3: PWA, Zero-Business SW Caching, Local QR & Rootless Shared Linux Enroll", () => {
  test("registers PWA manifest & SW with zero /api or /ws caching, renders local offline QR, and shows safe rootless shared-Linux enroll flow", async ({
    page,
    qaEnv,
  }) => {
    const externalRequests: string[] = [];
    const cspViolations: string[] = [];
    const hubOrigin = new URL(qaEnv.hubUrl).origin;

    await page.route("**/*", (route) => {
      const reqUrl = route.request().url();
      if (
        !reqUrl.startsWith(hubOrigin) &&
        !reqUrl.startsWith("data:") &&
        !reqUrl.startsWith("blob:")
      ) {
        externalRequests.push(reqUrl);
        return route.abort();
      }
      return route.continue();
    });

    await page.addInitScript(() => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (e) => {
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective}:${e.blockedURI}`,
        );
      });
    });

    await loginAndUnlock(page, qaEnv);

    // 1. Verify manifest.webmanifest and sw.js HTTP headers & content directly.
    const swResp = await page.request.get(`${qaEnv.hubUrl}/sw.js`);
    expect(swResp.status()).toBe(200);
    expect(swResp.headers()["cache-control"]).toBe("no-cache");
    const manResp = await page.request.get(`${qaEnv.hubUrl}/manifest.webmanifest`);
    expect(manResp.status()).toBe(200);
    expect(manResp.headers()["content-type"]).toContain("application/manifest+json");
    const manifestJson = (await manResp.json()) as {
      display: string;
      icons: Array<{ src: string }>;
    };
    expect(manifestJson.display).toBe("standalone");
    expect(manifestJson.icons.length).toBeGreaterThanOrEqual(3);
    for (const icon of manifestJson.icons) {
      const iconResp = await page.request.get(`${qaEnv.hubUrl}${icon.src}`);
      expect(iconResp.status()).toBe(200);
    }

    // 2. Wait for Service Worker to register & become ready, then audit CacheStorage:
    //    ZERO /api/*, /ws/*, /healthz, or HTML entries may ever be cached (SEC-PR3-1).
    await page.evaluate(async () => {
      if ("serviceWorker" in navigator) {
        await navigator.serviceWorker.ready;
      }
      await fetch("/api/machines", { credentials: "include" });
    });

    const cachedUrls = await page.evaluate(async () => {
      const urls: string[] = [];
      const keys = await caches.keys();
      for (const k of keys) {
        const cache = await caches.open(k);
        const reqs = await cache.keys();
        for (const r of reqs) {
          urls.push(r.url);
        }
      }
      return urls;
    });
    for (const u of cachedUrls) {
      const p = new URL(u).pathname;
      expect(p.startsWith("/api/")).toBe(false);
      expect(p.startsWith("/ws/")).toBe(false);
      expect(p).not.toBe("/healthz");
      expect(p).not.toBe("/");
    }

    // 3. Open Settings -> Mobile & Tailscale and verify local SVG QR renders with 0 external requests.
    await page.getByRole("button", { name: "Settings" }).first().click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole("button", { name: "Mobile & Tailscale" }).click();

    await expect(settingsDialog.getByTestId("mobile-tailscale-qr-card")).toBeVisible();
    const qrSvg = settingsDialog.getByTestId("hub-origin-qr-svg");
    await expect(qrSvg).toBeVisible();
    const qrBox = await qrSvg.boundingBox();
    expect(qrBox?.width ?? 0).toBeGreaterThan(100);
    expect(qrBox?.height ?? 0).toBeGreaterThan(100);
    await expect(settingsDialog.getByText(hubOrigin)).toBeVisible();
    await expect(settingsDialog.getByText("iOS (Safari)")).toBeVisible();
    await expect(settingsDialog.getByText("Android (Chrome)")).toBeVisible();
    await settingsDialog.getByRole("button", { name: "Close settings" }).click();
    await expect(settingsDialog).toBeHidden();

    // 4. Open EnrollMachineModal -> switch to Rootless Shared Linux (Tailscale UDS) mode.
    await page.getByRole("button", { name: "Select active machine" }).click();
    await page.getByRole("menuitem", { name: /Enroll New Machine/i }).click();
    const enrollDialog = page.getByRole("dialog", { name: "Enroll New Machine" });
    await expect(enrollDialog).toBeVisible();

    await enrollDialog.getByTestId("enroll-mode-rootless").click();
    await expect(enrollDialog.getByTestId("enroll-rootless-panel")).toBeVisible();

    const separateToken = (await enrollDialog.getByTestId("enroll-separate-token").innerText()).trim();
    expect(separateToken.length).toBeGreaterThan(8);

    const wizardCmd = (await enrollDialog.getByTestId("enroll-rootless-wizard-cmd").innerText()).trim();
    const manualCmd = (await enrollDialog.getByTestId("enroll-rootless-manual-cmd").innerText()).trim();
    expect(wizardCmd).toContain("hydra setup --role worker --rootless");
    expect(manualCmd).toContain("--hub-transport tailscale_uds");
    expect(manualCmd).toContain("--token-file -");
    // SEC-PR3-3: neither command may include plaintext token or 127.0.0.1 SOCKS5 proxy.
    expect(wizardCmd).not.toContain(separateToken);
    expect(manualCmd).not.toContain(separateToken);
    expect(manualCmd).not.toContain("--token ");
    expect(wizardCmd).not.toContain("--socks5-server");
    expect(manualCmd).not.toContain("--socks5-server");

    // ACL JSON template must parse cleanly and pin tag:hydra-worker.
    const aclText = await enrollDialog.getByTestId("enroll-acl-template").innerText();
    const aclObj = JSON.parse(aclText) as {
      tagOwners: Record<string, string[]>;
      acls: Array<{ src: string[]; dst: string[] }>;
    };
    expect(aclObj.tagOwners["tag:hydra-worker"]).toEqual(["autogroup:admin"]);
    expect(aclObj.acls[0]?.src).toEqual(["tag:hydra-worker"]);

    // 5. Verify Mobile viewport (390x844) layout has zero horizontal overflow inside Enroll modal & Mobile Settings.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);

    await enrollDialog.getByRole("button", { name: "Close" }).click();
    await expect(enrollDialog).toBeHidden();

    // Verify 0 external requests and 0 CSP violations throughout.
    const pageViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    cspViolations.push(...pageViolations);
    expect(externalRequests).toEqual([]);
    expect(cspViolations).toEqual([]);
  });
});
