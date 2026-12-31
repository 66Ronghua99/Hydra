import fs from "node:fs";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import { ensureQABinariesDir, startDesktopLocalHub } from "../src/desktop-hub.js";
import { createAgySession, waitForTurnIdle } from "../src/fixtures.js";
import {
  findFreeLoopbackUDPPort,
  probeLoopbackPeerInfo,
  runHydraPairCLI,
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";

const test = base;

test.describe("Phase 5A: Zero-Stub Live Multi-Node P2P Full-Stack E2E", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("auto-connects local Node A, pairs remote Node B via real hydra pair CLI, executes live fake-acp + file R/W + HYB1 preview over TLS /ws/peer, toggles discoverable, and unpairs cleanly", async ({
    browser,
  }) => {
    let nodeA: StandalonePeerNodeHandle | undefined;
    let nodeB: StandalonePeerNodeHandle | undefined;
    let hub: Awaited<ReturnType<typeof startDesktopLocalHub>> | undefined;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const url = msg.location()?.url ?? "";
      // Expected 400 from the intentional wrong 6-digit pairing code check below.
      if (/status of 400/.test(text) && /\/api\/peers\/pair(\?|$)/.test(url)) return;
      // Best-effort GitHub Releases update probe may return 502 on offline CI runners.
      if (/status of 502/.test(text) && /\/api\/system\/updates(\?|$)/.test(url)) return;
      consoleErrors.push(url ? `${text} (${url})` : text);
    });
    page.on("response", (resp) => {
      if (resp.status() < 500) return;
      if (resp.status() === 502 && /\/api\/system\/updates(\?|$)/.test(resp.url())) return;
      serverErrors.push(`${resp.status()} ${resp.url()}`);
    });

    try {
      // 1. Start two completely isolated real `agent-server --peer-enabled` nodes + real desktop-local Hub.
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_live_node_a",
        machineName: "Local-Node-A",
        projectName: "local-project",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_live_node_b",
        machineName: "Remote-Node-B",
        projectName: "remote-project",
        seedSampleImage: true,
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-hub-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      // 2. Open Desktop Gateway via one-time launch token — zero LoginView, zero VaultUnlockModal.
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hub.hubUrl}/`);
      await expect(page.getByLabel("Owner Password")).toHaveCount(0);
      await expect(page.getByPlaceholder(/Vault Passphrase/i)).toHaveCount(0);

      // 3. Verify local Node A auto-authorized & connected over TLS /ws/peer with "This Device" badge and no remove button.
      const machineSwitcher = page.locator('[data-tour="hub-machine-switcher"]');
      await expect(machineSwitcher).toContainText("Local-Node-A");
      await machineSwitcher.click();
      await expect(page.getByTestId("machine-local-badge-m_live_node_a")).toContainText("This Device");
      await expect(page.getByTestId("remove-peer-btn-m_live_node_a")).toHaveCount(0);
      await page.keyboard.press("Escape");

      // 4. Execute a real fake-acp turn on local Node A with zero Vault/signing modal (silent desktop-local Ed25519 sign).
      const localPrompt = "LIVE_P2P_LOCAL_NODE_A [delay:20]";
      await createAgySession(page, nodeA.projectDir, localPrompt);
      await expect(
        page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${localPrompt}`).first(),
      ).toBeVisible();
      await waitForTurnIdle(page);
      await expect(page.getByPlaceholder(/Vault Passphrase/i)).toHaveCount(0);

      // 5. Mint a real 6-digit pairing code on Node B via the compiled `hydra pair` CLI.
      const realPairCode = runHydraPairCLI(binDir, nodeB);
      const wrongPairCode = realPairCode === "000000" ? "111111" : "000000";

      // 6. Pair Node B in the real browser: Manual Address -> Probe -> wrong code error -> real code success!
      await machineSwitcher.click();
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill(nodeB.peerAddr);
      await page.getByTestId("manual-probe-btn").click();
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Remote-Node-B");

      // Wrong 6-digit code surfaces real backend ERR_INVALID_CODE mapped to localized copy.
      await page.getByTestId("pairing-code-input").fill(wrongPairCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toContainText(/Incorrect 6-digit pairing code/i);

      // Correct 6-digit code completes real TLS channel-bound pairing & switches to Remote-Node-B.
      await page.getByTestId("pairing-code-input").fill(realPairCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(machineSwitcher).toContainText("Remote-Node-B");

      // 7. Full-stack test on remote Node B over pinned TLS /ws/peer:
      //    (a) Live fake-acp session turn (signed write RPC + real-time streaming event fan-out).
      const remotePrompt = "LIVE_P2P_REMOTE_NODE_B [delay:20]";
      await createAgySession(page, nodeB.projectDir, remotePrompt);
      await expect(
        page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${remotePrompt}`).first(),
      ).toBeVisible();
      await waitForTurnIdle(page);

      //    (b) Real controlled file write on remote Node B + disk verification.
      await page.getByTestId("toggle-files-sidebar-btn").click();
      await expect(page.getByTestId("tree-new-file-btn")).toBeVisible();
      await page.getByTestId("tree-new-file-btn").click();
      await expect(page.getByTestId("file-tree-dialog-new_file")).toBeVisible();
      await page.getByTestId("file-tree-dialog-input").fill("p2p-live-note.md");
      await page.getByTestId("file-tree-dialog-submit").click();
      await expect(page.getByTestId("file-tree-dialog-new_file")).toBeHidden();

      const cmContent = page.getByTestId("codemirror-content");
      await expect(cmContent).toBeVisible();
      await cmContent.click();
      await page.keyboard.type("# Hello Remote P2P");
      await page.getByTestId("file-save-btn").click();
      await expect(page.getByTestId("file-saved-badge")).toBeVisible();
      expect(fs.readFileSync(path.join(nodeB.projectDir, "p2p-live-note.md"), "utf8")).toBe(
        "# Hello Remote P2P",
      );

      //    (c) Real HYB1 raw image preview of `logo.png` on remote Node B over pinned TLS /ws/peer.
      await page.getByTestId("tree-row-logo.png").click();
      const previewImg = page.getByRole("img", { name: "logo.png" });
      await expect(previewImg).toBeVisible();
      await expect
        .poll(async () =>
          previewImg.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth === 1),
        )
        .toBe(true);

      // 8. "Pair This Device" modal wired to real Node A local admin socket + live TLS /peer/info check.
      await page.getByTestId("header-pair-this-device-btn").click();
      await expect(page.getByTestId("pair-this-device-modal")).toBeVisible();

      const discToggle = page.getByTestId("local-discoverable-toggle");
      await expect(discToggle).toHaveAttribute("aria-checked", "true");
      expect((await probeLoopbackPeerInfo(nodeA.peerPort)).status).toBe(200);

      // Toggle Allow Discovery OFF -> real Node A /peer/info immediately returns 404.
      await discToggle.click();
      await expect(discToggle).toHaveAttribute("aria-checked", "false");
      expect((await probeLoopbackPeerInfo(nodeA.peerPort)).status).toBe(404);

      // Toggle Allow Discovery back ON -> real Node A /peer/info immediately returns 200.
      await discToggle.click();
      await expect(discToggle).toHaveAttribute("aria-checked", "true");
      expect((await probeLoopbackPeerInfo(nodeA.peerPort)).status).toBe(200);

      // Opening PairThisDeviceModal auto-generates a real 6-digit pairing code + QR SVG immediately.
      await expect(page.getByTestId("local-pairing-code-value")).toContainText(/\d{3}\s\d{3}/);
      await expect(page.getByTestId("local-pairing-code-countdown")).toContainText(/\d{2}:\d{2}/);
      await expect(page.getByTestId("local-pairing-qr-svg")).toBeVisible();

      // Cancel returns to idle Generate button (no auto-regenerate loop), and manual re-generate works.
      await page.getByTestId("local-pairing-cancel-btn").click();
      await expect(page.getByTestId("local-pairing-generate-btn")).toBeVisible();
      await page.getByTestId("local-pairing-generate-btn").click();
      await expect(page.getByTestId("local-pairing-code-value")).toContainText(/\d{3}\s\d{3}/);
      await expect(page.getByTestId("local-pairing-qr-svg")).toBeVisible();
      await page.getByTestId("local-pairing-cancel-btn").click();
      await expect(page.getByTestId("local-pairing-generate-btn")).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(page.getByTestId("pair-this-device-modal")).toHaveCount(0);

      // 9. Remove remote Node B via sidebar & ConfirmActionModal; Node A stays online.
      await machineSwitcher.click();
      await page.getByTestId("remove-peer-btn-m_live_node_b").click();
      await expect(page.getByTestId("confirm-action-dialog")).toBeVisible();
      await page.getByTestId("confirm-action-confirm-btn").click();
      await expect(page.getByTestId("confirm-action-dialog")).toHaveCount(0);

      await expect(machineSwitcher).toContainText("Local-Node-A");
      await machineSwitcher.click();
      await expect(page.getByTestId("remove-peer-btn-m_live_node_b")).toHaveCount(0);
      await expect(page.getByTestId("machine-local-badge-m_live_node_a")).toContainText("This Device");

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
      expect(serverErrors, `Unexpected HTTP 5xx errors: ${serverErrors.join("\n")}`).toEqual([]);
    } finally {
      await Promise.allSettled([
        context.close(),
        hub ? hub.stop() : Promise.resolve(),
      ]);
      await Promise.allSettled([
        nodeB ? nodeB.stop() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
    }
  });

  test("discovers remote Node B automatically over real _hydra-peer._tcp mDNS, pairs directly from Discover tab, and brings legacy hub_url config online as This Device", async ({
    browser,
  }) => {
    let nodeA: StandalonePeerNodeHandle | undefined;
    let nodeB: StandalonePeerNodeHandle | undefined;
    let hub: Awaited<ReturnType<typeof startDesktopLocalHub>> | undefined;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
      const mdnsPort = await findFreeLoopbackUDPPort();
      const mdnsEnv = {
        HYDRA_ENABLE_MDNS_IN_SANDBOX: "1",
        HYDRA_MDNS_ALLOW_LOOPBACK: "1",
        HYDRA_MDNS_TEST_ADDR: `127.0.0.1:${mdnsPort}`,
      };

      // 1. Node A starts from a legacy dirty config.yaml (hub_url present, peer_enabled omitted)
      //    launched with `--peer-enabled` -> must still auto-connect as This Device!
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_legacy_node_a",
        machineName: "Legacy-Local-A",
        projectName: "legacy-project",
        legacyHubUrl: "https://127.0.0.1:1",
      });

      // 2. Node B advertises itself via real RFC 6762/6763 `_hydra-peer._tcp` mDNS.
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_mdns_node_b",
        machineName: "MDNS-Node-B",
        projectName: "mdns-project",
        extraEnv: mdnsEnv,
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-mdns-hub-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
        extraEnv: mdnsEnv,
      });

      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hub.hubUrl}/`);

      // 3. Verify legacy Node A automatically came online as This Device.
      const machineSwitcher = page.locator('[data-tour="hub-machine-switcher"]');
      await expect(machineSwitcher).toContainText("Legacy-Local-A");
      await machineSwitcher.click();
      await expect(page.getByTestId("machine-local-badge-m_legacy_node_a")).toContainText("This Device");

      // 4. Open Add Device -> stay on Discover tab -> real mDNS discovers MDNS-Node-B automatically!
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      const discoveredCard = page.getByTestId("discovered-peer-m_mdns_node_b");
      await expect(discoveredCard).toBeVisible();
      await expect(discoveredCard).toContainText("MDNS-Node-B");
      await expect(discoveredCard).toContainText("LAN");

      // 5. Click Connect directly from Discover tab (even before pairing code exists -> shows guidance!).
      await page.getByTestId("peer-connect-btn-m_mdns_node_b").click();
      await expect(page.getByTestId("pair-code-guidance")).toContainText("MDNS-Node-B");

      // 6. Mint real 6-digit code via compiled `hydra pair` CLI and complete pinned TLS pairing.
      const realCode = runHydraPairCLI(binDir, nodeB);
      await page.getByTestId("pairing-code-input").fill(realCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(machineSwitcher).toContainText("MDNS-Node-B");

      // 7. Run a real fake-acp turn on mDNS-discovered Node B to prove end-to-end TLS /ws/peer closure.
      const prompt = "MDNS_DISCOVERED_LIVE_TURN [delay:20]";
      await createAgySession(page, nodeB.projectDir, prompt);
      await expect(
        page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${prompt}`).first(),
      ).toBeVisible();
      await waitForTurnIdle(page);

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
      expect(serverErrors, `Unexpected HTTP 5xx errors: ${serverErrors.join("\n")}`).toEqual([]);
    } finally {
      await Promise.allSettled([
        context.close(),
        hub ? hub.stop() : Promise.resolve(),
      ]);
      await Promise.allSettled([
        nodeB ? nodeB.stop() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
    }
  });
});
