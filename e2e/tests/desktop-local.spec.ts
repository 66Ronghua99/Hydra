import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import {
  buildQABinaries,
  buildSanitizedQAEnv,
  hasPrebuiltBinaries,
  killProcessGroup,
  REPO_ROOT,
} from "../src/qa-env.js";

const test = base;

async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForHealthz(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${url}/healthz`);
      if (resp.ok) return;
    } catch {
      // Wait for process startup.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

interface DesktopHubHandle {
  hubUrl: string;
  dataDir: string;
  tokenFile: string;
  token: string;
  logPath: string;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

async function startDesktopLocalHub(hubBin: string): Promise<DesktopHubHandle> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-e2e-desktop-local-"));
  const dataDir = path.join(tmpDir, "desktop-data");
  const tokenFile = path.join(tmpDir, "launch.token");
  const logPath = path.join(tmpDir, "hub.log");
  const port = await findFreeLoopbackPort();
  const hubUrl = `http://127.0.0.1:${port}`;

  const fd = fs.openSync(logPath, "a");
  const proc = spawn(
    hubBin,
    [
      "serve",
      "--desktop-local",
      "--addr",
      `127.0.0.1:${port}`,
      "--public-url",
      hubUrl,
      "--desktop-data-dir",
      dataDir,
      "--desktop-token-file",
      tokenFile,
    ],
    {
      cwd: REPO_ROOT,
      env: buildSanitizedQAEnv(),
      detached: true,
      stdio: ["ignore", fd, fd],
    },
  );
  fs.closeSync(fd);

  try {
    await waitForHealthz(hubUrl);
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    if (!token) {
      throw new Error("desktop launch token file is empty");
    }
    return {
      hubUrl,
      dataDir,
      tokenFile,
      token,
      logPath,
      proc,
      stop: async () => {
        if (proc.pid) {
          await killProcessGroup(proc.pid);
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (proc.pid) {
      await killProcessGroup(proc.pid);
    }
    const logTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`Failed to start desktop-local hub: ${String(err)}\n${logTail}`);
  }
}

function ensureHubBinary(): string {
  const prebuiltDir = process.env.HYDRA_QA_BIN_DIR?.trim() ?? "";
  const binName = process.platform === "win32" ? "hub.exe" : "hub";
  if (prebuiltDir && hasPrebuiltBinaries(prebuiltDir)) {
    return path.join(prebuiltDir, binName);
  }
  const sharedDir = path.join(os.tmpdir(), "hydra-e2e-desktop-local-bins");
  const hubBin = path.join(sharedDir, binName);
  if (!fs.existsSync(hubBin) || process.env.HYDRA_QA_SKIP_BUILD !== "1") {
    buildQABinaries(sharedDir, { skipWebBuild: process.env.HYDRA_QA_SKIP_BUILD === "1" });
  }
  return hubBin;
}

test.describe("Desktop-Local Loopback Gateway E2E", () => {
  let hubBin = "";

  test.beforeAll(() => {
    hubBin = ensureHubBinary();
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
});
