import path from "node:path";
import { test as base, expect } from "@playwright/test";
import { ensureQABinariesDir, startDesktopLocalHub } from "../src/desktop-hub.js";
import {
  runHydraPairCLI,
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";

const test = base;

test.describe("SettingsModal: In-Modal Machine Switcher (Real Dual-Node P2P)", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("switches machines inside SettingsModal without closing, isolates per-machine config/write RPCs across tabs, and works in compact mobile layout", async ({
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
        machineId: "m_settings_node_a",
        machineName: "Local-Node-A",
        projectName: "local-project",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_settings_node_b",
        machineName: "Remote-Node-B",
        projectName: "remote-project",
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hset-hub-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      // 2. Open Desktop Gateway & suppress onboarding spotlight.
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hub.hubUrl}/`);

      // Wait for local Node A auto-connect.
      const dashboardMachineSwitcher = page.locator('[data-tour="hub-machine-switcher"]');
      await expect(dashboardMachineSwitcher).toContainText("Local-Node-A");

      // 3. Pair Remote-Node-B via real `hydra pair` CLI + Add Device modal.
      const realPairCode = runHydraPairCLI(binDir, nodeB);
      await dashboardMachineSwitcher.click();
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill(nodeB.peerAddr);
      await page.getByTestId("manual-probe-btn").click();
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Remote-Node-B");
      await page.getByTestId("pairing-code-input").fill(realPairCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(dashboardMachineSwitcher).toContainText("Remote-Node-B");

      // Switch main Dashboard BACK to Local-Node-A so the main page stays on Local-Node-A.
      await dashboardMachineSwitcher.click();
      await page.getByRole("menuitemradio", { name: /Local-Node-A/i }).click();
      await expect(dashboardMachineSwitcher).toContainText("Local-Node-A");

      // 4. Open Settings modal while main Dashboard is on Local-Node-A.
      await page.locator('[data-tour="hub-settings-btn"]').click();
      const settingsShell = page.getByTestId("settings-modal-shell");
      await expect(settingsShell).toBeVisible();

      const settingsSwitcherBtn = settingsShell.getByTestId("settings-machine-switcher-btn");
      await expect(settingsSwitcherBtn).toContainText("Local-Node-A");
      await expect(settingsShell.getByTestId("settings-machine-switcher-local-badge")).toContainText(
        "This Device",
      );
      await expect(settingsShell.getByTestId("machine-config-name-input")).toHaveValue("Local-Node-A");
      await expect(settingsShell.getByTestId("machine-config-roots-list")).toContainText(
        nodeA.workspaceRoot,
      );
      await expect(settingsShell.getByTestId("machine-config-roots-list")).not.toContainText(
        nodeB.workspaceRoot,
      );

      // Escape inside open switcher menu closes ONLY the menu and keeps SettingsModal open.
      await settingsSwitcherBtn.click();
      await expect(settingsShell.getByTestId("settings-machine-switcher-menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(settingsShell.getByTestId("settings-machine-switcher-menu")).toHaveCount(0);
      await expect(settingsShell).toBeVisible();

      // 5. Without closing Settings modal, switch target machine to Remote-Node-B.
      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_settings_node_b").click();
      await expect(settingsShell.getByTestId("settings-machine-switcher-menu")).toHaveCount(0);
      await expect(settingsSwitcherBtn).toContainText("Remote-Node-B");
      await expect(settingsShell.getByTestId("settings-machine-switcher-local-badge")).toHaveCount(0);

      // Verify live RPC fetched Remote-Node-B config cleanly with zero crosstalk from Local-Node-A.
      await expect(settingsShell.getByTestId("machine-config-name-input")).toHaveValue("Remote-Node-B");
      await expect(settingsShell.getByTestId("machine-config-roots-list")).toContainText(
        nodeB.workspaceRoot,
      );
      await expect(settingsShell.getByTestId("machine-config-roots-list")).not.toContainText(
        nodeA.workspaceRoot,
      );

      // 6. Execute a real signed write RPC (Control -> Read-Only) on Remote-Node-B inside Settings.
      const modeToggleBtn = settingsShell.getByTestId("machine-control-mode-toggle-btn");
      await expect(modeToggleBtn).toContainText("Set Read-Only");
      await modeToggleBtn.click();
      await expect(modeToggleBtn).toContainText("Enable Control");
      await expect(settingsShell.getByTestId("settings-machine-switcher-ro-badge")).toContainText(
        "Read-only",
      );

      // Switch inside Settings back to Local-Node-A: confirm Local-Node-A was NOT affected!
      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_settings_node_a").click();
      await expect(settingsSwitcherBtn).toContainText("Local-Node-A");
      await expect(settingsShell.getByTestId("settings-machine-switcher-ro-badge")).toHaveCount(0);
      await expect(settingsShell.getByTestId("machine-control-mode-toggle-btn")).toContainText(
        "Set Read-Only",
      );
      await expect(settingsShell.getByTestId("machine-config-name-input")).toHaveValue("Local-Node-A");
      await expect(settingsShell.getByTestId("machine-config-roots-list")).toContainText(
        nodeA.workspaceRoot,
      );

      // Switch back to Remote-Node-B: confirm Remote-Node-B is still Read-Only, then restore Control.
      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_settings_node_b").click();
      await expect(settingsShell.getByTestId("settings-machine-switcher-ro-badge")).toContainText(
        "Read-only",
      );
      await settingsShell.getByTestId("machine-control-mode-toggle-btn").click();
      await expect(settingsShell.getByTestId("machine-control-mode-toggle-btn")).toContainText(
        "Set Read-Only",
      );
      await expect(settingsShell.getByTestId("settings-machine-switcher-ro-badge")).toHaveCount(0);

      // Verify CLI Engines tab loads live CLI status on Remote-Node-B.
      await settingsShell.getByRole("tab", { name: /CLI Engines/i }).click();
      await expect(settingsShell.getByTestId("machine-cli-engines-panel")).toBeVisible();
      await expect(settingsShell.getByTestId("cli-engines-rescan-btn")).toBeEnabled();

      // 7. Verify selected machine persists across Accounts & System Updates tabs, and hides on Appearance.
      await settingsShell.getByRole("button", { name: /^Accounts$/i }).click();
      await expect(settingsSwitcherBtn).toContainText("Remote-Node-B");
      await expect(settingsShell).toContainText("CLI Accounts — Remote-Node-B");

      await settingsShell.getByRole("button", { name: /^System Updates$/i }).click();
      await expect(settingsSwitcherBtn).toContainText("Remote-Node-B");
      await expect(settingsShell.getByTestId("system-updates-coding-clis-card")).toContainText(
        "Remote-Node-B",
      );

      // Switch to Local-Node-A right inside System Updates and verify Coding CLIs card follows.
      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_settings_node_a").click();
      await expect(settingsShell.getByTestId("system-updates-coding-clis-card")).toContainText(
        "Local-Node-A",
      );

      // Global sections hide the machine switcher.
      await settingsShell.getByRole("button", { name: /^Appearance$/i }).click();
      await expect(settingsShell.getByTestId("settings-machine-switcher")).toHaveCount(0);

      // Close Settings modal and verify main Dashboard remained on Local-Node-A.
      await settingsShell.getByRole("button", { name: "Close settings" }).click();
      await expect(settingsShell).toHaveCount(0);
      await expect(dashboardMachineSwitcher).toContainText("Local-Node-A");

      // 8. Verify compact mobile viewport (< 1024px) inline Settings machine switcher end-to-end.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-tour="hub-settings-btn"]').click();
      await expect(page.getByTestId("mobile-settings-index")).toBeVisible();
      await page.getByTestId("mobile-settings-row-machine_skills").click();

      const mobileSwitcher = page.getByTestId("mobile-settings-machine-switcher");
      await expect(mobileSwitcher).toBeVisible();
      const mobileSwitcherBtn = mobileSwitcher.getByTestId("settings-machine-switcher-btn");
      await expect(mobileSwitcherBtn).toContainText("Local-Node-A");
      await expect(page.getByTestId("machine-config-name-input")).toHaveValue("Local-Node-A");

      await mobileSwitcherBtn.click();
      await expect(mobileSwitcher.getByTestId("settings-machine-switcher-menu")).toBeVisible();
      await mobileSwitcher.getByTestId("settings-machine-option-m_settings_node_b").click();
      await expect(mobileSwitcherBtn).toContainText("Remote-Node-B");
      await expect(page.getByTestId("machine-config-name-input")).toHaveValue("Remote-Node-B");
      await expect(page.getByTestId("machine-config-roots-list")).toContainText(
        nodeB.workspaceRoot,
      );

      await mobileSwitcherBtn.click();
      await mobileSwitcher.getByTestId("settings-machine-option-m_settings_node_a").click();
      await expect(mobileSwitcherBtn).toContainText("Local-Node-A");
      await expect(page.getByTestId("machine-config-name-input")).toHaveValue("Local-Node-A");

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
