import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import {
  ensureDesktopHubBinary,
  resolveWorktreeBinCacheDir,
  startDesktopLocalHub,
} from "../src/desktop-hub.js";

const test = base;

test.describe("Desktop-Local Loopback Gateway E2E", () => {
  let hubBin = "";

  test.beforeAll(() => {
    hubBin = ensureDesktopHubBinary();
  });

  test("boots without hub init via /api/desktop/bootstrap, persists across reload, hides Web-only controls, and signs writes", async ({
    browser,
  }) => {
    const hub = await startDesktopLocalHub(hubBin);
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      // Token file must be owner-only (0600 on Unix) and NEVER printed to hub.log.
      if (process.platform !== "win32") {
        const mode = fs.statSync(hub.tokenFile).mode & 0o777;
        expect(mode).toBe(0o600);
      }
      const hubLog = fs.readFileSync(hub.logPath, "utf8");
      expect(hubLog).not.toContain(hub.token);

      // Mark onboarding guide seen before landing on Dashboard.
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });

      // Open via one-time GET /api/desktop/bootstrap?token=...
      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });

      // Redirected cleanly to `/` without leaving token in the address bar.
      await expect(page).toHaveURL(`${hub.hubUrl}/`);

      // Zero LoginView, zero VaultUnlockModal — straight into Dashboard header.
      await expect(page.getByText("Hydra", { exact: true }).first()).toBeVisible();
      await expect(page.getByLabel("Owner Password")).toHaveCount(0);
      await expect(page.getByPlaceholder(/Vault Passphrase/i)).toHaveCount(0);

      // Web-only Logout and Unlock Key / Lock Vault controls are hidden.
      await expect(page.getByRole("button", { name: /^(Log ?out|Sign Out)$/i })).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: /^(Unlock Key|Unlocked|Signing Key Unlocked)$/i }),
      ).toHaveCount(0);

      // Page reload stays seamlessly authenticated in Dashboard (no login wall).
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByText("Hydra", { exact: true }).first()).toBeVisible();
      await expect(page.getByLabel("Owner Password")).toHaveCount(0);

      // Same-origin /api/desktop/sign returns a real signed envelope from inside the page.
      const signResult = await page.evaluate(async () => {
        const resp = await fetch("/api/desktop/sign", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            machine_id: "m_local_test",
            action: "set_machine_mode",
            payload: { mode: "control" },
          }),
        });
        return { status: resp.status, body: await resp.json() };
      });
      expect(signResult.status).toBe(200);
      expect(signResult.body?.envelope?.machine_id).toBe("m_local_test");
      expect(signResult.body?.envelope?.action).toBe("set_machine_mode");
      expect(typeof signResult.body?.envelope?.owner_sig).toBe("string");
      expect(signResult.body.envelope.owner_sig.length).toBeGreaterThan(20);

      // Replaying the consumed launch token in a fresh browser context returns 401.
      const replayResp = await fetch(
        `${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`,
        { redirect: "manual" },
      );
      expect(replayResp.status).toBe(401);
    } finally {
      await context.close();
      await hub.stop();
    }
  });

  test("exchanges ?desktop_token=... URL param via frontend bootstrap and strips token from URL", async ({
    browser,
  }) => {
    const hub = await startDesktopLocalHub(hubBin);
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });

      await page.goto(`${hub.hubUrl}/?desktop_token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });

      // Frontend scrubs ?desktop_token via history.replaceState and lands directly in Dashboard.
      await expect(page).toHaveURL(`${hub.hubUrl}/`);
      await expect(page.getByText("Hydra", { exact: true }).first()).toBeVisible();
      await expect(page.getByLabel("Owner Password")).toHaveCount(0);
      await expect(page.getByRole("button", { name: /^(Log ?out|Sign Out)$/i })).toHaveCount(0);
    } finally {
      await context.close();
      await hub.stop();
    }
  });

  test("isolates QA binary cache directories per worktree path so parallel QA sandboxes never collide", () => {
    const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-wt-iso-test-"));
    try {
      const wtA = path.join(wtRoot, "wt-alpha");
      const wtB = path.join(wtRoot, "wt-beta");
      fs.mkdirSync(wtA);
      fs.mkdirSync(wtB);

      const dirA1 = resolveWorktreeBinCacheDir(wtA);
      const dirA2 = resolveWorktreeBinCacheDir(wtA);
      const dirB = resolveWorktreeBinCacheDir(wtB);

      expect(dirA1).toBe(dirA2);
      expect(dirA1).not.toBe(dirB);
      expect(path.basename(dirA1)).toMatch(/^hydra-e2e-bins-[0-9a-f]{12}$/);
      expect(path.basename(dirB)).toMatch(/^hydra-e2e-bins-[0-9a-f]{12}$/);
    } finally {
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });
});
