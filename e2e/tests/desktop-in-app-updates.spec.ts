import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { test as base, expect } from "@playwright/test";
import { ensureQABinariesDir, findFreeLoopbackPort } from "../src/desktop-hub.js";
import {
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";
import { buildSanitizedQAEnv, killProcessGroup, REPO_ROOT } from "../src/qa-env.js";

const test = base;

interface MockDesktopControlHandle {
  controlFile: string;
  applyRequests: Array<{ channel: string }>;
  close: () => Promise<void>;
}

async function startMockDesktopControlServer(
  rootDir: string,
): Promise<MockDesktopControlHandle> {
  const token = crypto.randomBytes(32).toString("hex");
  const applyRequests: Array<{ channel: string }> = [];

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "ERR_UNAUTHORIZED", error: "unauthorized" }));
      return;
    }
    if (req.headers.origin || req.headers["sec-fetch-site"]) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "ERR_FORBIDDEN", error: "browser header rejected" }));
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/desktop-update/status") {
      const channel = url.searchParams.get("channel") || "release";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          available: true,
          platform: "darwin",
          arch: "arm64",
          channel,
          current_version: "v0.1.0",
          current_commit: "111122223333",
          latest_version: channel === "dev" ? "dev-20261230-abc1234" : "v0.2.0",
          release_tag: channel === "dev" ? "dev-latest" : "v0.2.0",
          update_available: true,
          strategy: "macos_self_replace",
          can_auto_restart: true,
          session_survival_mode: "broker_detached",
          asset_name: "hydra-darwin-arm64.app.tar.gz",
          expected_sha256: "a".repeat(64),
          release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0",
          app_bundle_path: "/Applications/Hydra.app",
          app_bundle_writable: true,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/desktop-update/apply") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let parsed: { channel?: string } = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          parsed = {};
        }
        const channel = parsed.channel || "release";
        applyRequests.push({ channel });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            strategy: "macos_self_replace",
            release_tag: channel === "dev" ? "dev-latest" : "v0.2.0",
            asset_name: "hydra-darwin-arm64.app.tar.gz",
            sha256: "b".repeat(64),
            target_path: "/Applications/Hydra.app",
            restarted: true,
            message: "Updated Hydra. Closing this version and launching the new version...",
          }),
        );
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "ERR_NOT_FOUND", error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unexpected server address");
  }
  const addr = `127.0.0.1:${address.port}`;
  const controlFile = path.join(rootDir, "desktop-control.json");
  fs.writeFileSync(controlFile, JSON.stringify({ addr, token }) + "\n", { mode: 0o600 });

  return {
    controlFile,
    applyRequests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitForFileAndHealth(hubUrl: string, tokenFile: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(tokenFile)) {
      const tok = fs.readFileSync(tokenFile, "utf8").trim();
      if (tok) {
        try {
          const res = await fetch(`${hubUrl}/healthz`);
          if (res.ok) return tok;
        } catch {
          // retry
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for desktop-local hub at ${hubUrl}`);
}

test.describe("Desktop In-App Updates & Fleet Checklist Layout (Live Desktop Gateway)", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("renders Hydra Desktop update card at top, hides legacy Hub plist row, avoids vertical squishing on long reasons, and applies update end-to-end", async ({
    browser,
  }) => {
    let nodeA: StandalonePeerNodeHandle | undefined;
    let mockCtrl: MockDesktopControlHandle | undefined;
    let hubProc: ChildProcess | undefined;
    const tmpBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
    const hubDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, "hdupd-")));
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const url = msg.location()?.url ?? "";
      if (/status of 502/.test(text) && /\/api\/system\/updates(\?|$)/.test(url)) return;
      consoleErrors.push(url ? `${text} (${url})` : text);
    });
    page.on("response", (resp) => {
      if (resp.status() < 500) return;
      if (resp.status() === 502 && /\/api\/system\/updates(\?|$)/.test(resp.url())) return;
      serverErrors.push(`${resp.status()} ${resp.url()}`);
    });

    try {
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_desktop_upd_local",
        machineName: "CoryMacBook",
        projectName: "upd-project",
      });
      mockCtrl = await startMockDesktopControlServer(hubDir);

      const hubPort = await findFreeLoopbackPort();
      const hubUrl = `http://127.0.0.1:${hubPort}`;
      const dataDir = path.join(hubDir, "desktop-data");
      const tokenFile = path.join(hubDir, "launch.token");
      const hubLog = path.join(hubDir, "hub.log");
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      const fd = fs.openSync(hubLog, "a");
      hubProc = spawn(
        hubBin,
        [
          "serve",
          "--desktop-local",
          "--addr",
          `127.0.0.1:${hubPort}`,
          "--public-url",
          hubUrl,
          "--desktop-data-dir",
          dataDir,
          "--desktop-token-file",
          tokenFile,
          "--desktop-control-file",
          mockCtrl.controlFile,
          "--desktop-agent-config-dir",
          nodeA.configDir,
        ],
        {
          cwd: REPO_ROOT,
          env: buildSanitizedQAEnv({ HOME: nodeA.homeDir }),
          detached: true,
          stdio: ["ignore", fd, fd],
        },
      );
      fs.closeSync(fd);

      const token = await waitForFileAndHealth(hubUrl, tokenFile);

      // Stub ONLY /api/system/updates (which queries GitHub Releases over the internet)
      // so CI offline runners deterministically exercise FleetTargetsChecklist with a long
      // LaunchAgent plist error on Hub + a long ineligible_reason on a node!
      // All /api/desktop/app-update* calls go 100% REAL through Go Hub -> desktop-control.json!
      await page.route("**/api/system/updates*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            channel: "release",
            available: true,
            checked_at: 1796220000,
            manifest: {
              schema_version: 1,
              channel: "release",
              version: "v0.2.0",
              tag: "v0.2.0",
              commit: "abc1234567890",
              short_commit: "abc1234",
              built_at: "2026-12-30T10:00:00Z",
              release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0",
              notes: "## Release v0.2.0\n- Unified in-app desktop updates",
              artifacts: {},
            },
            hub: {
              role: "hub",
              name: "Hub",
              online: true,
              version: "v0.1.0",
              channel: "release",
              os: "darwin",
              arch: "arm64",
              update_available: true,
              eligible: false,
              ineligible_reason:
                "macOS LaunchAgent plist not found at ~/Library/LaunchAgents/com.hydra.hub.plist — run scripts/install-hub-service.sh first",
            },
            machines: [
              {
                role: "agent",
                machine_id: "m_desktop_upd_local",
                name: "CoryMacBook",
                online: true,
                mode: "control",
                version: "v0.1.0",
                channel: "release",
                os: "darwin",
                arch: "arm64",
                update_available: true,
                eligible: false,
                ineligible_reason:
                  "macOS LaunchAgent plist not found at ~/Library/LaunchAgents/com.hydra.agent.plist — self-update is managed by Hydra Desktop",
              },
            ],
          }),
        });
      });

      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await page.goto(`${hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hubUrl}/`);
      await expect(page.locator('[data-tour="hub-machine-switcher"]')).toContainText("CoryMacBook");

      // Open Settings -> System Updates
      await page.locator('[data-tour="hub-settings-btn"]').click();
      const settingsShell = page.getByTestId("settings-modal-shell");
      await expect(settingsShell).toBeVisible();
      await settingsShell.getByRole("button", { name: /^System Updates$/i }).click();

      // 1. Desktop App update card appears at the top, populated live via Go -> desktop-control.json
      const desktopCard = settingsShell.getByTestId("desktop-app-update-card");
      await expect(desktopCard).toBeVisible();
      await expect(desktopCard).toContainText("Hydra Desktop App (This Device)");
      await expect(desktopCard).toContainText("darwin/arm64");
      await expect(desktopCard).toContainText("v0.2.0");
      await expect(desktopCard.getByTestId("desktop-app-session-continuity")).toContainText(
        "runtime-broker",
      );

      // 2. Legacy Hub plist row is completely hidden in Desktop mode
      await expect(settingsShell.getByTestId("fleet-target-hub-row")).toHaveCount(0);
      await expect(settingsShell).not.toContainText("com.hydra.hub.plist");
      await expect(settingsShell).toContainText("Remote Nodes");

      // 3. Long ineligible_reason wraps cleanly underneath WITHOUT squeezing CoryMacBook vertically!
      const nodeNameEl = settingsShell
        .locator("label")
        .filter({ hasText: "CoryMacBook" })
        .getByText("CoryMacBook", { exact: true });
      await expect(nodeNameEl).toBeVisible();
      const nameBox = await nodeNameEl.boundingBox();
      expect(nameBox).not.toBeNull();
      expect(nameBox!.width, "Machine name must not be squeezed into a narrow vertical column").toBeGreaterThanOrEqual(60);
      expect(nameBox!.height, "Machine name must stay single-line").toBeLessThanOrEqual(32);
      await expect(settingsShell.getByTestId("node-ineligible-reason")).toContainText(
        "managed by Hydra Desktop",
      );

      // 4. Click "Update & Restart Hydra" -> confirm -> hits real POST /api/desktop/app-update/apply -> mock control server!
      await desktopCard.getByTestId("desktop-app-update-btn").click();
      await expect(desktopCard.getByTestId("desktop-app-update-confirm")).toBeVisible();
      await desktopCard.getByTestId("desktop-app-update-confirm-btn").click();
      await expect(desktopCard.getByTestId("desktop-app-restarting-banner")).toBeVisible();
      await expect(desktopCard.getByTestId("desktop-app-restarting-banner")).toContainText(
        "Restarting Hydra...",
      );
      expect(mockCtrl.applyRequests).toEqual([{ channel: "release" }]);

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
      expect(serverErrors, `Unexpected HTTP 5xx errors: ${serverErrors.join("\n")}`).toEqual([]);
    } finally {
      await Promise.allSettled([
        context.close(),
        hubProc?.pid ? killProcessGroup(hubProc.pid) : Promise.resolve(),
        mockCtrl ? mockCtrl.close() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
      fs.rmSync(hubDir, { recursive: true, force: true });
    }
  });
});
