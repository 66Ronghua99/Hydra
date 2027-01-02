import path from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { ensureQABinariesDir, startDesktopLocalHub } from "../src/desktop-hub.js";
import {
  createAgySession,
  isBenignWebKitResizeObserverError,
  isBenignWebKitViewportConsoleError,
  sendChatTurn,
  setMachineMode,
  waitForTurnIdle,
} from "../src/fixtures.js";
import {
  runHydraPairCLI,
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";

const test = base;

interface ErrorCollectors {
  pageErrors: string[];
  consoleErrors: string[];
  serverErrors: string[];
}

function attachStrictErrorGuards(
  page: Page,
  projectName: string,
  opts?: { allowConsole?: RegExp[]; allowHttp?: RegExp[] },
): ErrorCollectors {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];
  const allowConsole = opts?.allowConsole ?? [];
  const allowHttp = opts?.allowHttp ?? [];

  page.on("pageerror", (err) => {
    if (isBenignWebKitResizeObserverError(err)) {
      return;
    }
    pageErrors.push(err.message || String(err));
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    const url = msg.location()?.url ?? "";
    if (isBenignWebKitViewportConsoleError(projectName, text)) return;
    if (/status of 502/.test(text) && /\/api\/system\/updates(\?|$)/.test(url)) return;
    if (allowConsole.some((re) => re.test(text) || re.test(`${text} (${url})`))) return;
    consoleErrors.push(url ? `${text} (${url})` : text);
  });
  page.on("response", (resp) => {
    if (resp.status() < 500) return;
    if (resp.status() === 502 && /\/api\/system\/updates(\?|$)/.test(resp.url())) return;
    const line = `${resp.status()} ${resp.url()}`;
    if (allowHttp.some((re) => re.test(line))) return;
    serverErrors.push(line);
  });

  return { pageErrors, consoleErrors, serverErrors };
}

function assertNoUnexpectedErrors(errors: ErrorCollectors): void {
  expect(errors.pageErrors, `Unexpected page errors:\n${errors.pageErrors.join("\n")}`).toEqual([]);
  expect(
    errors.consoleErrors,
    `Unexpected console errors:\n${errors.consoleErrors.join("\n")}`,
  ).toEqual([]);
  expect(
    errors.serverErrors,
    `Unexpected HTTP 5xx errors:\n${errors.serverErrors.join("\n")}`,
  ).toEqual([]);
}

async function bootstrapDesktopLocal(
  page: Page,
  hubUrl: string,
  token: string,
  expectedLocalName: string,
): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
  });
  await page.goto(`${hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(token)}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page).toHaveURL(`${hubUrl}/`);
  await expect(page.locator('[data-tour="hub-machine-switcher"]')).toContainText(expectedLocalName);
}

async function pairRemoteNodeManual(
  page: Page,
  binDir: string,
  nodeB: StandalonePeerNodeHandle,
): Promise<void> {
  const realCode = runHydraPairCLI(binDir, nodeB);
  const switcher = page.locator('[data-tour="hub-machine-switcher"]');
  await switcher.click();
  await page.getByTestId("menu-add-device-btn").click();
  await expect(page.getByTestId("add-device-modal")).toBeVisible();
  await page.getByTestId("add-device-tab-manual").click();
  await page.getByTestId("manual-address-input").fill(nodeB.peerAddr);
  await page.getByTestId("manual-probe-btn").click();
  await expect(page.getByTestId("selected-peer-summary")).toContainText(nodeB.machineName);
  await page.getByTestId("pairing-code-input").fill(realCode);
  await page.getByTestId("pair-submit-btn").click();
  await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
  await expect(switcher).toContainText(nodeB.machineName);
}

async function switchHeaderMachine(page: Page, machineName: string): Promise<void> {
  const switcher = page.locator('[data-tour="hub-machine-switcher"]');
  if ((await switcher.textContent())?.includes(machineName)) {
    return;
  }
  await switcher.click();
  const menu = page.getByRole("menu", { name: "Machines" });
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitemradio", { name: new RegExp(machineName) }).click();
  await expect(switcher).toContainText(machineName);
}

test.describe("P2P Chaos Resilience, Multi-Node Concurrency Stress & Security Boundaries", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("Scenario A: mid-session remote node crash & in-place restart auto-reconnects without re-pairing, preserves history, and completes signed follow-up turn with zero duplicates", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    let nodeA: StandalonePeerNodeHandle | undefined;
    let nodeB: StandalonePeerNodeHandle | undefined;
    let hub: Awaited<ReturnType<typeof startDesktopLocalHub>> | undefined;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const errors = attachStrictErrorGuards(page, testInfo.project.name, {
      // Transient 503/504/WS drops may surface while Remote-Node-B is intentionally hard-killed.
      allowConsole: [/status of 50[234]|WebSocket|offline|disconnect/i],
      allowHttp: [/^50[234]\s+/],
    });

    try {
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_chaos_node_a",
        machineName: "Chaos-Local-A",
        projectName: "chaos-local-proj",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_chaos_node_b",
        machineName: "Chaos-Remote-B",
        projectName: "chaos-remote-proj",
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-chaos-a-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      await bootstrapDesktopLocal(page, hub.hubUrl, hub.token, "Chaos-Local-A");
      await pairRemoteNodeManual(page, binDir, nodeB);

      const switcher = page.locator('[data-tour="hub-machine-switcher"]');
      const visibleTimeline = page.locator('[data-testid="session-message-timeline"]:visible').first();

      // 1. Run pre-crash turn on Remote-Node-B and confirm completion.
      const preCrashPrompt = "CHAOS_PRE_CRASH_TURN_1 [delay:20]";
      await createAgySession(page, nodeB.projectDir, preCrashPrompt);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${preCrashPrompt}`)).toBeVisible();
      await waitForTurnIdle(page);

      // 2. Hard-kill Remote-Node-B while keeping its config dir & paired state intact on disk.
      await nodeB.crash();

      // UI must transition Chaos-Remote-B cleanly to Offline state.
      await expect(switcher).toContainText(/Offline/i, { timeout: 25_000 });
      await expect(
        page.getByRole("button", { name: "Switch machine to Read-Only mode" }),
      ).toHaveCount(0);

      // 3. Restart Remote-Node-B in-place on the same port & configDir (NO re-pairing!).
      await nodeB.restart();

      // PeerClientManager must auto-reconnect without re-pairing and restore Online UI state.
      await expect(switcher).not.toContainText(/Offline/i, { timeout: 30_000 });
      await expect(
        page.getByRole("button", { name: "Switch machine to Read-Only mode" }),
      ).toBeVisible({ timeout: 25_000 });

      // 4. Pre-crash transcript history remains intact with zero duplication.
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${preCrashPrompt}`)).toHaveCount(1);

      // 5. Follow-up signed write prompt succeeds cleanly on the same session after auto-reconnect.
      const postCrashPrompt = "CHAOS_POST_RECOVERY_TURN_2 [delay:20]";
      await sendChatTurn(page, postCrashPrompt);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${postCrashPrompt}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);

      // Verify zero duplicate messages after crash-recovery cycle.
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${preCrashPrompt}`)).toHaveCount(1);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${postCrashPrompt}`)).toHaveCount(1);

      assertNoUnexpectedErrors(errors);
    } finally {
      await Promise.allSettled([context.close(), hub ? hub.stop() : Promise.resolve()]);
      await Promise.allSettled([
        nodeB ? nodeB.stop() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
    }
  });

  test("Scenario B: dual-node concurrent streaming with rapid workbench tab, header machine, and Settings switcher stress maintains 100% strict isolation and zero lost replies", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    let nodeA: StandalonePeerNodeHandle | undefined;
    let nodeB: StandalonePeerNodeHandle | undefined;
    let hub: Awaited<ReturnType<typeof startDesktopLocalHub>> | undefined;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const errors = attachStrictErrorGuards(page, testInfo.project.name);

    try {
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_stress_node_a",
        machineName: "Stress-Local-A",
        projectName: "stress-proj-a",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_stress_node_b",
        machineName: "Stress-Remote-B",
        projectName: "stress-proj-b",
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-stress-b-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      await bootstrapDesktopLocal(page, hub.hubUrl, hub.token, "Stress-Local-A");
      await pairRemoteNodeManual(page, binDir, nodeB);

      const visibleTimeline = page.locator('[data-testid="session-message-timeline"]:visible').first();
      const visibleComposer = page.locator("textarea:visible").last();
      const visibleSendBtn = page
        .locator('button[aria-label*="Send"]:visible, button[aria-label*="Queue"]:visible')
        .last();

      // 1. Seed one active session tab on Stress-Local-A.
      await switchHeaderMachine(page, "Stress-Local-A");
      const seedA = "STRESS_A_SEED [delay:20]";
      await createAgySession(page, nodeA.projectDir, seedA);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${seedA}`)).toBeVisible();
      await waitForTurnIdle(page);

      // 2. Seed one active session tab on Stress-Remote-B.
      await switchHeaderMachine(page, "Stress-Remote-B");
      const seedB = "STRESS_B_SEED [delay:20]";
      await createAgySession(page, nodeB.projectDir, seedB);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${seedB}`)).toBeVisible();
      await waitForTurnIdle(page);

      const tabA = page.getByRole("tab", { name: new RegExp("STRESS_A_SEED") }).first();
      const tabB = page.getByRole("tab", { name: new RegExp("STRESS_B_SEED") }).first();
      const tabInbox = page.getByRole("tab", { name: /Inbox/i }).first();
      await expect(tabA).toBeVisible();
      await expect(tabB).toBeVisible();

      // 3. Fire overlapping delayed streaming turns on BOTH nodes simultaneously.
      const streamB1 = "STRESS_B_STREAM_1 [delay:900]";
      await visibleComposer.fill(streamB1);
      await expect(visibleSendBtn).toBeEnabled();
      await visibleSendBtn.click();

      await tabA.click();
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${seedA}`)).toBeVisible();
      const streamA1 = "STRESS_A_STREAM_1 [delay:900]";
      await visibleComposer.fill(streamA1);
      await expect(visibleSendBtn).toBeEnabled();
      await visibleSendBtn.click();

      // 4. High-frequency chaos switching DURING active concurrent streaming:
      //    rapidly flip workbench tabs, switch header machines, and toggle Settings machine switcher!
      for (let i = 0; i < 3; i++) {
        await tabB.click();
        await tabInbox.click();
        await tabA.click();
      }
      await switchHeaderMachine(page, "Stress-Remote-B");
      await switchHeaderMachine(page, "Stress-Local-A");

      // Open SettingsModal mid-stream and switch machines inside the modal verifying isolated roots.
      await page.locator('[data-tour="hub-settings-btn"]').click();
      const settingsShell = page.getByTestId("settings-modal-shell");
      await expect(settingsShell).toBeVisible();
      const settingsSwitcherBtn = settingsShell.getByTestId("settings-machine-switcher-btn");
      await expect(settingsSwitcherBtn).toContainText("Stress-Local-A");
      await expect(settingsShell.getByTestId("machine-config-roots-list")).toContainText(
        nodeA.workspaceRoot,
      );

      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_stress_node_b").click();
      await expect(settingsSwitcherBtn).toContainText("Stress-Remote-B");
      await expect(settingsShell.getByTestId("machine-config-roots-list")).toContainText(
        nodeB.workspaceRoot,
      );
      await expect(settingsShell.getByTestId("machine-config-roots-list")).not.toContainText(
        nodeA.workspaceRoot,
      );

      await settingsSwitcherBtn.click();
      await settingsShell.getByTestId("settings-machine-option-m_stress_node_a").click();
      await expect(settingsSwitcherBtn).toContainText("Stress-Local-A");

      await page.keyboard.press("Escape");
      await expect(settingsShell).toHaveCount(0);

      // 5. Verify concurrent stream 1 finished cleanly on BOTH machines and fire round 2 on both.
      await tabA.click();
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${streamA1}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);
      const turnA2 = "STRESS_A_TURN_2 [delay:150]";
      await visibleComposer.fill(turnA2);
      await visibleSendBtn.click();

      await tabB.click();
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${streamB1}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);
      const turnB2 = "STRESS_B_TURN_2 [delay:150]";
      await visibleComposer.fill(turnB2);
      await visibleSendBtn.click();

      // 6. Strict end-to-end isolation check: zero cross-talk, zero lost replies, zero duplicates.
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${turnB2}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);
      const bodyB = await visibleTimeline.innerText();
      expect(bodyB).toContain(`FAKE_ACP_REPLY: ${seedB}`);
      expect(bodyB).toContain(`FAKE_ACP_REPLY: ${streamB1}`);
      expect(bodyB).toContain(`FAKE_ACP_REPLY: ${turnB2}`);
      expect(bodyB).not.toContain("STRESS_A_");

      await tabA.click();
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${turnA2}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);
      const bodyA = await visibleTimeline.innerText();
      expect(bodyA).toContain(`FAKE_ACP_REPLY: ${seedA}`);
      expect(bodyA).toContain(`FAKE_ACP_REPLY: ${streamA1}`);
      expect(bodyA).toContain(`FAKE_ACP_REPLY: ${turnA2}`);
      expect(bodyA).not.toContain("STRESS_B_");

      assertNoUnexpectedErrors(errors);
    } finally {
      await Promise.allSettled([context.close(), hub ? hub.stop() : Promise.resolve()]);
      await Promise.allSettled([
        nodeB ? nodeB.stop() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
    }
  });

  test("Scenario C: rejects inactive, wrong, and superseded 6-digit pairing codes and enforces Read-Only write interception while preserving read-only history viewing", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    let nodeA: StandalonePeerNodeHandle | undefined;
    let nodeB: StandalonePeerNodeHandle | undefined;
    let hub: Awaited<ReturnType<typeof startDesktopLocalHub>> | undefined;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const errors = attachStrictErrorGuards(page, testInfo.project.name, {
      allowConsole: [
        /status of 400.*\/api\/peers\/pair/i,
        /status of 403|ERR_MACHINE_READONLY|read[- ]?only/i,
      ],
    });

    try {
      nodeA = await startStandalonePeerNode(binDir, {
        machineId: "m_sec_node_a",
        machineName: "Sec-Local-A",
        projectName: "sec-local-proj",
      });
      nodeB = await startStandalonePeerNode(binDir, {
        machineId: "m_sec_node_b",
        machineName: "Sec-Remote-B",
        projectName: "sec-remote-proj",
      });

      const hubBin = path.join(binDir, process.platform === "win32" ? "hub.exe" : "hub");
      hub = await startDesktopLocalHub(hubBin, "hp2p-sec-c-", {
        agentConfigDir: nodeA.configDir,
        homeDir: nodeA.homeDir,
      });

      await bootstrapDesktopLocal(page, hub.hubUrl, hub.token, "Sec-Local-A");
      const switcher = page.locator('[data-tour="hub-machine-switcher"]');

      // 1. Open Add Device -> Manual Address -> Probe Sec-Remote-B BEFORE minting any pairing code.
      await switcher.click();
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill(nodeB.peerAddr);
      await page.getByTestId("manual-probe-btn").click();
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Sec-Remote-B");

      // (a) No active pairing code -> explicitly rejected (expired / inactive boundary).
      await page.getByTestId("pairing-code-input").fill("123456");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toBeVisible();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();

      // (b) Mint first code, then submit a WRONG 6-digit code -> explicitly rejected.
      const firstCode = runHydraPairCLI(binDir, nodeB);
      const wrongCode = firstCode === "000000" ? "111111" : "000000";
      await page.getByTestId("pairing-code-input").fill(wrongCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toContainText(
        /Incorrect 6-digit pairing code/i,
      );

      // (c) Mint a second code (invalidating/superseding firstCode) and unconditionally assert stale firstCode is rejected.
      let freshCode = runHydraPairCLI(binDir, nodeB);
      if (freshCode === firstCode) {
        freshCode = runHydraPairCLI(binDir, nodeB);
      }
      expect(freshCode, "re-minted 6-digit pairing code must differ from firstCode").not.toBe(
        firstCode,
      );
      await page.getByTestId("pairing-code-input").fill(firstCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toBeVisible();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();

      // (d) Valid fresh 6-digit code succeeds cleanly!
      await page.getByTestId("pairing-code-input").fill(freshCode);
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(switcher).toContainText("Sec-Remote-B");

      // 2. Seed a completed session on Sec-Remote-B, then flip Sec-Remote-B to Read-Only mode.
      const visibleTimeline = page.locator('[data-testid="session-message-timeline"]:visible').first();
      const seedPrompt = "SEC_RO_SEED_TURN [delay:20]";
      await createAgySession(page, nodeB.projectDir, seedPrompt);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${seedPrompt}`)).toBeVisible();
      await waitForTurnIdle(page);

      await setMachineMode(page, "readonly");

      // Read-only viewing MUST remain fully functional (even after navigating to Inbox and back).
      await page.getByRole("button", { name: "Inbox" }).first().click();
      await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
      const sessionTab = page.getByRole("tab", { name: new RegExp("SEC_RO_SEED_TURN") }).first();
      await sessionTab.click();
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${seedPrompt}`)).toBeVisible();

      // (a) UI guard: composer stays editable (for local slash commands), while submit button MUST be disabled.
      const blockedPrompt = "SEC_RO_MUST_NOT_EXECUTE";
      const composer = page.locator("textarea:visible").last();
      const sendBtn = page.getByTestId("composer-submit-button");
      await expect(composer).toBeVisible();
      await expect(composer).toBeEnabled();
      await composer.fill(blockedPrompt);
      await expect(sendBtn).toBeDisabled();

      // (b) Direct backend ControlGuard verification: a real Ed25519-signed send_prompt write RPC
      //     dispatched through the desktop gateway MUST be rejected by remote agent-server with ERR_MACHINE_READONLY.
      const directWriteResult = await page.evaluate(
        async ({ machineId, text }) => {
          type RPCErrorPayload = { code?: string; message?: string } | null;
          const listResp = await fetch(
            `/api/machines/${encodeURIComponent(machineId)}/rpc`,
            {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "list_sessions_summary", payload: {} }),
            },
          );
          const listData = (await listResp.json()) as {
            error?: { code?: string; message?: string };
            payload?: { mode?: string; sessions?: Array<{ session_id?: string }> };
          };
          const sessionId = listData.payload?.sessions?.[0]?.session_id ?? "";
          if (!listResp.ok || listData.error || !sessionId || listData.payload?.mode !== "readonly") {
            return {
              stage: "list_sessions_summary" as const,
              status: listResp.status,
              error: (listData.error ?? null) as RPCErrorPayload,
              detail: `mode=${listData.payload?.mode ?? "none"} sessionId=${sessionId || "missing"}`,
            };
          }

          const signResp = await fetch("/api/desktop/sign", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              machine_id: machineId,
              action: "send_prompt",
              payload: { session_id: sessionId, text },
            }),
          });
          const signData = (await signResp.json()) as {
            envelope?: Record<string, unknown>;
            error?: string;
          };
          if (!signResp.ok || !signData.envelope) {
            return {
              stage: "desktop_sign" as const,
              status: signResp.status,
              error: null as RPCErrorPayload,
              detail: signData.error ?? "missing envelope",
            };
          }

          const rpcResp = await fetch(
            `/api/machines/${encodeURIComponent(machineId)}/rpc`,
            {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "send_prompt",
                payload: signData.envelope,
              }),
            },
          );
          const rpcData = (await rpcResp.json()) as {
            error?: { code?: string; message?: string };
          };
          return {
            stage: "send_prompt" as const,
            status: rpcResp.status,
            error: (rpcData.error ?? null) as RPCErrorPayload,
            detail: "",
          };
        },
        { machineId: nodeB.machineId, text: blockedPrompt },
      );
      expect(
        directWriteResult.stage,
        `unexpected stage failure: ${JSON.stringify(directWriteResult)}`,
      ).toBe("send_prompt");
      expect(directWriteResult.error?.code).toBe("ERR_MACHINE_READONLY");
      expect(directWriteResult.error?.message).toMatch(/read[- ]?only/i);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${blockedPrompt}`)).toHaveCount(0);

      // (c) Deterministic New Session flow: modal opens and submitting a signed create_session RPC
      //     fails closed with remote ControlGuard's ERR_MACHINE_READONLY alert.
      const newSessionBtn = page.getByRole("button", { name: "New Session" });
      await expect(newSessionBtn).toBeVisible();
      await expect(newSessionBtn).toBeEnabled();
      await newSessionBtn.click();
      const dialog = page.getByRole("dialog", { name: "New Session" });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("CLI Agent").selectOption("agy");
      await dialog.locator("#hydra-project-path-input").fill(nodeB.projectDir);
      await dialog.locator("textarea").fill("SEC_RO_BLOCKED_NEW_SESSION");
      await dialog.getByRole("button", { name: "Create Session" }).click();
      await expect(dialog.getByRole("alert")).toContainText(/ERR_MACHINE_READONLY/i);
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(dialog).toHaveCount(0);

      // 3. Switching back to Control mode immediately restores signed writes.
      await setMachineMode(page, "control");
      const resumedPrompt = "SEC_RO_RESTORED_TURN [delay:20]";
      await sendChatTurn(page, resumedPrompt);
      await expect(visibleTimeline.getByText(`FAKE_ACP_REPLY: ${resumedPrompt}`)).toBeVisible({
        timeout: 25_000,
      });
      await waitForTurnIdle(page);

      assertNoUnexpectedErrors(errors);
    } finally {
      await Promise.allSettled([context.close(), hub ? hub.stop() : Promise.resolve()]);
      await Promise.allSettled([
        nodeB ? nodeB.stop() : Promise.resolve(),
        nodeA ? nodeA.stop() : Promise.resolve(),
      ]);
    }
  });
});
