import path from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { ensureQABinariesDir, startDesktopLocalHub } from "../src/desktop-hub.js";
import { createAgySession, waitForTurnIdle } from "../src/fixtures.js";
import {
  runHydraPairCLI,
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";

const test = base;

async function selectMachineInHeader(page: Page, machineName: string): Promise<void> {
  const switcher = page.locator('[data-tour="hub-machine-switcher"]');
  await expect(switcher).toBeVisible();
  if ((await switcher.textContent())?.includes(machineName)) {
    return;
  }
  await switcher.click();
  const menu = page.getByRole("menu", { name: "Machines" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitemradio", { name: new RegExp(machineName) }).click();
  await expect(switcher).toContainText(machineName);
}

async function recruitQuickCoworker(
  page: Page,
  opts: { id: string; name: string },
): Promise<void> {
  const visibleView = page.locator('[data-testid="coworkers-view"]:visible').first();
  await expect(visibleView).toBeVisible({ timeout: 15_000 });
  await visibleView.getByTestId("coworkers-tab-roster").click();
  await visibleView.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(opts.name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(opts.id);
  await dialog.getByLabel("Title", { exact: true }).fill("Engineer");
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill(`# ${opts.name}\nConcise.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();
  const closeDrawer = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeDrawer).toBeVisible();
  await closeDrawer.click();
  await expect(closeDrawer).toBeHidden();
  await expect(visibleView.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

test.describe("Track 2B: Per-Machine Independent Workbench Tabs (Inbox / Coworkers / Tasks)", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("opens independent per-machine tabs with always-visible hostnames, reuses same-machine tabs, and isolates content across Local-Node-A and Remote-Node-B", async ({
    browser,
  }) => {
    test.setTimeout(180_000);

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
      // 1. Start two real isolated peer nodes + real desktop-local Hub.
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_tabs_node_a",
        machineName: "Local-Node-A",
        projectName: "alpha-project",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_tabs_node_b",
        machineName: "Remote-Node-B",
        projectName: "beta-project",
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-tabs-hub-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      // 2. Bootstrap directly into desktop-local Dashboard (zero LoginView / VaultUnlockModal).
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hub.hubUrl}/`);

      const switcher = page.locator('[data-tour="hub-machine-switcher"]');
      await expect(switcher).toContainText("Local-Node-A", { timeout: 20_000 });

      // 3. Pair Remote-Node-B over real TLS peer channel via `hydra pair` CLI.
      const pairCode = runHydraPairCLI(binDir, nodeB);
      await switcher.click();
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill(nodeB.peerAddr);
      await page.getByTestId("manual-probe-btn").click();
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Remote-Node-B");
      await page.getByTestId("pairing-code-input").fill(pairCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(switcher).toContainText("Remote-Node-B", { timeout: 20_000 });

      // 4. Create one distinct live session on each node so Inbox content isolation is verifiable.
      const promptB = "INBOX_ISOLATION_BETA_NODE [delay:20]";
      await createAgySession(page, nodeB.projectDir, promptB);
      await expect(
        page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${promptB}`).first(),
      ).toBeVisible({ timeout: 20_000 });
      await waitForTurnIdle(page);

      await selectMachineInHeader(page, "Local-Node-A");
      const promptA = "INBOX_ISOLATION_ALPHA_NODE [delay:20]";
      await createAgySession(page, nodeA.projectDir, promptA);
      await expect(
        page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${promptA}`).first(),
      ).toBeVisible({ timeout: 20_000 });
      await waitForTurnIdle(page);

      // 5. Coworkers: open on Local-Node-A, recruit alpha-eng -> switch to Remote-Node-B, open Coworkers, recruit beta-eng -> verify 2 distinct tabs with always-visible hostnames and isolated rosters.
      const navCoworkers = page.locator('[data-tour="hub-nav-coworkers"]').first();
      await selectMachineInHeader(page, "Local-Node-A");
      await navCoworkers.click();
      const cwTabA = page.locator('[role="tab"][data-tab-id="coworkers:m_tabs_node_a"]');
      await expect(cwTabA).toBeVisible({ timeout: 15_000 });
      await expect(cwTabA.getByTestId("tab-machine-name")).toHaveText("Local-Node-A");
      await expect(cwTabA).toHaveAttribute("aria-selected", "true");
      await recruitQuickCoworker(page, { id: "alpha-eng", name: "Alpha Engineer" });

      await selectMachineInHeader(page, "Remote-Node-B");
      await navCoworkers.click();
      const cwTabB = page.locator('[role="tab"][data-tab-id="coworkers:m_tabs_node_b"]');
      await expect(cwTabB).toBeVisible({ timeout: 15_000 });
      await expect(cwTabB.getByTestId("tab-machine-name")).toHaveText("Remote-Node-B");
      await expect(cwTabB).toHaveAttribute("aria-selected", "true");
      await recruitQuickCoworker(page, { id: "beta-eng", name: "Beta Engineer" });

      // Both Coworkers tabs coexist in the tab strip with visible hostnames (no hover required).
      await expect(page.locator('[role="tab"][data-tab-id^="coworkers:"]')).toHaveCount(2);
      await expect(cwTabA.getByTestId("tab-machine-name")).toBeVisible();
      await expect(cwTabB.getByTestId("tab-machine-name")).toBeVisible();

      // Verify strict content isolation between the two simultaneously kept-alive Coworkers tabs:
      // Node B tab shows beta-eng and NEVER alpha-eng.
      const activeViewB = page.locator('[data-testid="coworkers-view"]:visible').first();
      await expect(activeViewB.getByTestId("coworker-card-beta-eng")).toBeVisible();
      await expect(activeViewB.getByTestId("coworker-card-alpha-eng")).toHaveCount(0);

      // Switch back to Local-Node-A and click Coworkers again -> MUST reuse existing tab (still 2, not 3)
      // and immediately show alpha-eng (NOT beta-eng).
      await selectMachineInHeader(page, "Local-Node-A");
      await navCoworkers.click();
      await expect(page.locator('[role="tab"][data-tab-id^="coworkers:"]')).toHaveCount(2);
      await expect(cwTabA).toHaveAttribute("aria-selected", "true");
      const activeViewA = page.locator('[data-testid="coworkers-view"]:visible').first();
      await expect(activeViewA.getByTestId("coworker-card-alpha-eng")).toBeVisible();
      await expect(activeViewA.getByTestId("coworker-card-beta-eng")).toHaveCount(0);

      // 6. Inbox: verify per-machine Inbox tabs coexist with always-visible hostnames, same-machine reuse, and isolated session content.
      const navInbox = page.locator('[data-tour="hub-nav-inbox"]').first();
      await selectMachineInHeader(page, "Local-Node-A");
      await navInbox.click();
      const inboxTabA = page.locator('[role="tab"][data-tab-id="inbox:m_tabs_node_a"]');
      await expect(inboxTabA).toBeVisible();
      await expect(inboxTabA.getByTestId("tab-machine-name")).toHaveText("Local-Node-A");
      await expect(page.locator('[data-testid="workbench-inbox-pane"][data-machine-id="m_tabs_node_a"]')).toBeVisible();

      await selectMachineInHeader(page, "Remote-Node-B");
      await navInbox.click();
      const inboxTabB = page.locator('[role="tab"][data-tab-id="inbox:m_tabs_node_b"]');
      await expect(inboxTabB).toBeVisible();
      await expect(inboxTabB.getByTestId("tab-machine-name")).toHaveText("Remote-Node-B");
      await expect(page.locator('[role="tab"][data-tab-id^="inbox:"]')).toHaveCount(2);
      await expect(page.locator('[data-testid="workbench-inbox-pane"][data-machine-id="m_tabs_node_b"]')).toBeVisible();

      // Clicking Local-Node-A's Inbox tab while header is still on Remote-Node-B renders Node A's Inbox (no cross-talk).
      await inboxTabA.click();
      await expect(inboxTabA).toHaveAttribute("aria-selected", "true");
      await expect(page.locator('[data-testid="workbench-inbox-pane"][data-machine-id="m_tabs_node_a"]')).toBeVisible();
      await expect(page.locator('[data-testid="workbench-inbox-pane"][data-machine-id="m_tabs_node_b"]')).toHaveCount(0);

      // Re-clicking Inbox while on Local-Node-A reuses existing tab (still 2).
      await selectMachineInHeader(page, "Local-Node-A");
      await navInbox.click();
      await expect(page.locator('[role="tab"][data-tab-id^="inbox:"]')).toHaveCount(2);

      // 7. Tasks (Workflow): verify per-machine Tasks tabs coexist with always-visible hostnames and same-machine reuse.
      const navTasks = page.locator('[data-tour="hub-nav-workflow"]').first();
      await selectMachineInHeader(page, "Local-Node-A");
      await navTasks.click();
      const tasksTabA = page.locator('[role="tab"][data-tab-id="tasks:m_tabs_node_a"]');
      await expect(tasksTabA).toBeVisible();
      await expect(tasksTabA.getByTestId("tab-machine-name")).toHaveText("Local-Node-A");

      await selectMachineInHeader(page, "Remote-Node-B");
      await navTasks.click();
      const tasksTabB = page.locator('[role="tab"][data-tab-id="tasks:m_tabs_node_b"]');
      await expect(tasksTabB).toBeVisible();
      await expect(tasksTabB.getByTestId("tab-machine-name")).toHaveText("Remote-Node-B");
      await expect(page.locator('[role="tab"][data-tab-id^="tasks:"]')).toHaveCount(2);

      await selectMachineInHeader(page, "Local-Node-A");
      await navTasks.click();
      await expect(page.locator('[role="tab"][data-tab-id^="tasks:"]')).toHaveCount(2);
      await expect(tasksTabA).toHaveAttribute("aria-selected", "true");

      // 8. Verify switching directly between Coworkers tabs preserves separate views with zero errors.
      await cwTabB.click();
      await expect(cwTabB).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("coworkers-view").last()).toBeVisible({ timeout: 15_000 });
      await cwTabA.click();
      await expect(cwTabA).toHaveAttribute("aria-selected", "true");

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("; ")}`).toEqual([]);
      expect(serverErrors, `Unexpected 5xx responses: ${serverErrors.join("; ")}`).toEqual([]);
    } finally {
      await context.close().catch(() => {});
      await hub?.stop().catch(() => {});
      await nodeB?.stop().catch(() => {});
      await nodeA?.stop().catch(() => {});
    }
  });
});
