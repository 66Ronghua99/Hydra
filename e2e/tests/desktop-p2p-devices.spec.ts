import { test as base, expect, type Page } from "@playwright/test";
import { ensureDesktopHubBinary, startDesktopLocalHub } from "../src/desktop-hub.js";

const test = base;

interface MockP2PState {
  machines: Array<Record<string, unknown>>;
  discoverable: boolean;
  pairing: { code?: string; expires_at?: number; remaining_seconds: number; active: boolean };
  controllers: Array<Record<string, unknown>>;
  removedPeers: string[];
  revokedControllers: string[];
}

async function installFrozenP2PRouteStubs(page: Page, state: MockP2PState): Promise<void> {
  await page.route("**/api/peers/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const id = decodeURIComponent(route.request().url().split("/api/peers/")[1] ?? "");
    state.removedPeers.push(id);
    state.machines = state.machines.filter((m) => m.machine_id !== id);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.route("**/api/machines", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ machines: state.machines }),
    });
  });

  await page.route("**/api/machines/sessions/stream", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: "event: done\ndata: {}\n\n",
    });
  });

  await page.route("**/api/machines/*/rpc", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        type: "rpc_response",
        payload: { sessions: [], tasks: [], workrooms: [], needs_update: false },
      }),
    });
  });

  await page.route("**/api/peers/discover**", async (route) => {
    const pairedIds = new Set(state.machines.map((m) => String(m.machine_id)));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        peers: [
          {
            machine_id: "m_local",
            name: "MacBook-Local",
            os: "darwin",
            arch: "arm64",
            version: "v0.1.0",
            machine_pubkey: "pk-self",
            addresses: ["100.64.0.10:7331"],
            sources: ["tailscale"],
            pairable: true,
            already_paired: true,
            is_self: true,
          },
          {
            machine_id: "m_remote_gpu",
            name: "Linux-GPU-Box",
            os: "linux",
            arch: "amd64",
            version: "v0.1.0",
            machine_pubkey: "pk-gpu",
            addresses: ["100.64.0.22:7331", "192.168.1.50:7331"],
            sources: ["tailscale", "lan"],
            pairable: false,
            already_paired: pairedIds.has("m_remote_gpu"),
            is_self: false,
          },
          {
            machine_id: "m_office_mac",
            name: "Office-Mac-Mini",
            os: "darwin",
            arch: "arm64",
            version: "v0.1.0",
            machine_pubkey: "pk-office",
            addresses: ["192.168.1.60:7331"],
            sources: ["lan"],
            pairable: true,
            already_paired: pairedIds.has("m_office_mac"),
            is_self: false,
          },
        ],
        tailscale_available: true,
        lan_available: true,
        scanned_at: Math.floor(Date.now() / 1000),
      }),
    });
  });

  await page.route("**/api/peers/probe", async (route) => {
    const body = route.request().postDataJSON() as { address?: string };
    if (body.address === "slow-box:7331") {
      await new Promise((r) => setTimeout(r, 400));
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          peer: {
            machine_id: "m_slow_hijack",
            name: "Late-Hijack-Box",
            os: "linux",
            arch: "amd64",
            version: "v0.1.0",
            machine_pubkey: "pk-late",
            addresses: ["slow-box:7331"],
            sources: ["manual"],
            pairable: true,
            already_paired: false,
            is_self: false,
          },
        }),
      });
    }
    if (body.address === "bad-host") {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ code: "ERR_INVALID_ADDRESS", error: "invalid address" }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        peer: {
          machine_id: "m_manual_linux",
          name: "Headless-Server",
          os: "linux",
          arch: "amd64",
          version: "v0.1.0",
          machine_pubkey: "pk-manual",
          addresses: [body.address || "100.64.0.99:7331"],
          sources: ["manual"],
          pairable: true,
          already_paired: false,
          is_self: false,
        },
      }),
    });
  });

  await page.route("**/api/peers/pair", async (route) => {
    const body = route.request().postDataJSON() as {
      address: string;
      addresses?: string[];
      code: string;
    };
    if (body.code === "111111") {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ code: "ERR_INVALID_CODE", error: "wrong code" }),
      });
    }
    if (body.code === "222222") {
      return route.fulfill({
        status: 410,
        contentType: "application/json",
        body: JSON.stringify({ code: "ERR_CODE_EXPIRED", error: "expired" }),
      });
    }
    if (body.code === "333333") {
      return route.fulfill({
        status: 423,
        contentType: "application/json",
        body: JSON.stringify({ code: "ERR_PAIRING_LOCKED", error: "locked" }),
      });
    }
    const isManual = body.address.includes("100.64.0.99");
    const newMachine = isManual
      ? {
          machine_id: "m_manual_linux",
          name: "Headless-Server",
          os: "linux",
          arch: "amd64",
          mode: "control",
          version: "v0.1.0",
          online: true,
          last_seen_at: Math.floor(Date.now() / 1000),
          is_local: false,
          addresses: [body.address],
          active_address: body.address,
        }
      : {
          machine_id: "m_remote_gpu",
          name: "Linux-GPU-Box",
          os: "linux",
          arch: "amd64",
          mode: "control",
          version: "v0.1.0",
          online: true,
          last_seen_at: Math.floor(Date.now() / 1000),
          is_local: false,
          addresses: body.addresses ?? [body.address],
          active_address: body.address,
        };
    if (!state.machines.some((m) => m.machine_id === newMachine.machine_id)) {
      state.machines.push(newMachine);
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        peer: {
          ...newMachine,
          machine_pubkey: isManual ? "pk-manual" : "pk-gpu",
          paired_at: Math.floor(Date.now() / 1000),
        },
      }),
    });
  });

  await page.route("**/api/local/peer-status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        machine_id: "m_local",
        name: "MacBook-Local",
        machine_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        peer_listen: "0.0.0.0:7331",
        discoverable: state.discoverable,
        addresses: ["100.64.0.10:7331", "192.168.1.20:7331"],
        pairing: state.pairing,
        controllers: state.controllers,
      }),
    });
  });

  await page.route("**/api/local/discoverable", async (route) => {
    const body = route.request().postDataJSON() as { discoverable: boolean };
    state.discoverable = Boolean(body.discoverable);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ discoverable: state.discoverable }),
    });
  });

  await page.route("**/api/local/pairing-code", async (route) => {
    const expiresAt = Math.floor(Date.now() / 1000) + 300;
    state.pairing = {
      active: true,
      code: "739204",
      expires_at: expiresAt,
      remaining_seconds: 300,
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(state.pairing),
    });
  });

  await page.route("**/api/local/pairing-code/cancel", async (route) => {
    state.pairing = { active: false, remaining_seconds: 0 };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(state.pairing),
    });
  });

  await page.route("**/api/local/controllers/*", async (route) => {
    const id = decodeURIComponent(route.request().url().split("/api/local/controllers/")[1] ?? "");
    state.revokedControllers.push(id);
    state.controllers = state.controllers.filter((c) => c.controller_id !== id);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, disconnected: 1 }),
    });
  });
}

test.describe("Phase 3: Desktop P2P Device Management UI E2E", () => {
  let hubBin = "";

  test.beforeAll(() => {
    hubBin = ensureDesktopHubBinary();
  });

  test("full Orca-style discovery, 6-digit error & success pairing, manual probe, peer removal, local pairing code, controller revoke, and EN/zh-CN + mobile 390x844 layout", async ({
    browser,
  }) => {
    const hub = await startDesktopLocalHub(hubBin, "hydra-e2e-p2p-ui-");
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (/status of (400|410|423|502)/.test(text)) return;
      consoleErrors.push(text);
    });

    const state: MockP2PState = {
      machines: [
        {
          machine_id: "m_office_mac",
          name: "Office-Mac-Mini",
          os: "darwin",
          arch: "arm64",
          mode: "control",
          version: "v0.1.0",
          online: true,
          last_seen_at: Math.floor(Date.now() / 1000),
          is_local: false,
        },
        {
          machine_id: "m_local",
          name: "MacBook-Local",
          os: "darwin",
          arch: "arm64",
          mode: "control",
          version: "v0.1.0",
          online: true,
          last_seen_at: Math.floor(Date.now() / 1000),
          is_local: true,
        },
      ],
      discoverable: true,
      pairing: { active: false, remaining_seconds: 0 },
      controllers: [
        {
          controller_id: "ctrl_self",
          name: "MacBook-Local",
          pubkey: "pk-self",
          paired_at: 1735500000,
          last_seen_at: 1735500000,
          is_local: true,
        },
        {
          controller_id: "ctrl_remote_laptop",
          name: "Partner-Laptop",
          pubkey: "pk-partner",
          paired_at: 1735500100,
          last_seen_at: 1735500200,
          is_local: false,
        },
      ],
      removedPeers: [],
      revokedControllers: [],
    };

    try {
      await page.addInitScript(() => {
        window.localStorage.setItem("hydra.dashboard.guide.seenVersion", "v2");
      });
      await installFrozenP2PRouteStubs(page, state);

      await page.goto(`${hub.hubUrl}/api/desktop/bootstrap?token=${encodeURIComponent(hub.token)}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(`${hub.hubUrl}/`);

      // 1. Open machine selector -> verify local machine pinned with "This Device" & no remove button.
      await page.locator('[data-tour="hub-machine-switcher"]').click();
      await expect(page.getByTestId("machine-local-badge-m_local")).toContainText("This Device");
      await expect(page.getByTestId("remove-peer-btn-m_local")).toHaveCount(0);
      await expect(page.getByTestId("remove-peer-btn-m_office_mac")).toBeVisible();

      // 2. Open "+ Add Device" -> verify Tailscale+LAN discovery list (self hidden, already_paired marked Added).
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toBeVisible();
      await expect(page.getByTestId("discovered-peer-m_remote_gpu")).toBeVisible();
      await expect(page.getByTestId("discovered-peer-m_local")).toHaveCount(0);
      await expect(page.getByTestId("peer-added-badge-m_office_mac")).toContainText("Added");

      // 2b. Slow manual probe aborted on switching back to Discover tab must NOT hijack selected peer or typed code.
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill("slow-box:7331");
      await page.getByTestId("manual-probe-btn").click();
      await page.getByTestId("add-device-tab-discover").click();

      // 3. Connect (even when pairable=false!) -> shows guidance banner -> test ERR_INVALID_CODE, ERR_CODE_EXPIRED, ERR_PAIRING_LOCKED, then valid pasted "482 917".
      await page.getByTestId("peer-connect-btn-m_remote_gpu").click();
      const codeInput = page.getByTestId("pairing-code-input");
      await expect(codeInput).toBeVisible();
      await expect(page.getByTestId("pair-code-guidance")).toContainText("Linux-GPU-Box");
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Linux-GPU-Box");
      await expect(page.getByTestId("selected-peer-summary")).not.toContainText("Late-Hijack-Box");

      await codeInput.fill("111111");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toContainText(/Incorrect 6-digit pairing code/i);

      await codeInput.fill("222222");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toContainText(/expired/i);

      await codeInput.fill("333333");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("pair-error-alert")).toContainText(/locked/i);

      await codeInput.fill("482 917");
      await expect(codeInput).toHaveValue("482 917");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);

      // Newly paired Linux-GPU-Box becomes active in machine switcher.
      await expect(page.locator('[data-tour="hub-machine-switcher"]')).toContainText("Linux-GPU-Box");

      // 4. Manual Address tab: probe & pair Headless Linux server.
      await page.locator('[data-tour="hub-machine-switcher"]').click();
      await page.getByTestId("menu-add-device-btn").click();
      await page.getByTestId("add-device-tab-manual").click();
      await page.getByTestId("manual-address-input").fill("100.64.0.99:7331");
      await page.getByTestId("manual-probe-btn").click();
      await expect(page.getByTestId("selected-peer-summary")).toContainText("Headless-Server");
      await page.getByTestId("pairing-code-input").fill("654321");
      await page.getByTestId("pair-submit-btn").click();
      await expect(page.getByTestId("add-device-modal")).toHaveCount(0);
      await expect(page.locator('[data-tour="hub-machine-switcher"]')).toContainText("Headless-Server");

      // 5. Remove remote peer with confirmation modal.
      await page.locator('[data-tour="hub-machine-switcher"]').click();
      await page.getByTestId("remove-peer-btn-m_office_mac").click();
      await expect(page.getByTestId("confirm-action-dialog")).toBeVisible();
      await page.getByTestId("confirm-action-confirm-btn").click();
      await expect(page.getByTestId("confirm-action-dialog")).toHaveCount(0);
      expect(state.removedPeers).toContain("m_office_mac");

      // 6. Open "Pair This Device" modal -> toggle discoverable, generate/cancel code, revoke remote controller.
      await page.getByTestId("header-pair-this-device-btn").click();
      await expect(page.getByTestId("pair-this-device-modal")).toBeVisible();

      const discToggle = page.getByTestId("local-discoverable-toggle");
      await expect(discToggle).toHaveAttribute("aria-checked", "true");
      await discToggle.click();
      await expect(discToggle).toHaveAttribute("aria-checked", "false");

      // Opening modal auto-generates a 6-digit code & renders QR SVG immediately.
      await expect(page.getByTestId("local-pairing-code-value")).toContainText("739 204");
      await expect(page.getByTestId("local-pairing-code-countdown")).toContainText(/\d{2}:\d{2}/);
      await expect(page.getByTestId("local-pairing-qr-svg")).toBeVisible();
      await page.getByTestId("local-pairing-cancel-btn").click();
      await expect(page.getByTestId("local-pairing-generate-btn")).toBeVisible();
      await page.getByTestId("local-pairing-generate-btn").click();
      await expect(page.getByTestId("local-pairing-code-value")).toContainText("739 204");
      await expect(page.getByTestId("local-pairing-qr-svg")).toBeVisible();
      await page.getByTestId("local-pairing-cancel-btn").click();
      await expect(page.getByTestId("local-pairing-generate-btn")).toBeVisible();

      // Local controller protected (no revoke button); remote controller revokes after confirm dialog.
      await expect(page.getByTestId("controller-local-badge-ctrl_self")).toBeVisible();
      await expect(page.getByTestId("revoke-controller-btn-ctrl_self")).toHaveCount(0);
      await page.getByTestId("revoke-controller-btn-ctrl_remote_laptop").click();
      await expect(page.getByTestId("confirm-action-dialog")).toBeVisible();
      await page.getByTestId("confirm-action-confirm-btn").click();
      await expect(page.getByTestId("authorized-controller-ctrl_remote_laptop")).toHaveCount(0);
      expect(state.revokedControllers).toContain("ctrl_remote_laptop");

      // Close modal & switch to zh-CN -> verify Chinese labels & zero overflow at 1280x840 and 390x844.
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("pair-this-device-modal")).toHaveCount(0);
      await page.getByTestId("header-locale-toggle").click();
      await page.getByTestId("header-pair-this-device-btn").click();
      await expect(page.getByTestId("pair-this-device-modal")).toContainText("配对手机或其他设备到本机");
      await expect(page.getByTestId("pair-this-device-modal")).not.toContainText("desktopDevices.");

      const desktopOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(desktopOverflow).toBe(false);

      // Mobile 390x844 responsive check with zero horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("pair-this-device-modal")).toBeVisible();
      const mobileOverflowPair = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(mobileOverflowPair).toBe(false);
      await page.keyboard.press("Escape");

      await page.locator('[data-tour="hub-machine-switcher"]').click();
      await page.getByTestId("menu-add-device-btn").click();
      await expect(page.getByTestId("add-device-modal")).toContainText("添加远端设备");
      const mobileOverflowAdd = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(mobileOverflowAdd).toBe(false);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
      await hub.stop();
    }
  });
});
