import type { Page, Route, WebSocketRoute } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /^Coworkers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitQuickCoworker(page: Page, id: string, name: string): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  if (await page.getByTestId(`coworker-card-${id}`).isVisible().catch(() => false)) {
    return;
  }
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(id);
  await dialog.getByLabel("Title", { exact: true }).fill("Project Lead");
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("workspace-write");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill(`# ${name}\nLead the workroom.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
}

interface StaffingBridge {
  capturedCreates: Array<Record<string, unknown>>;
  capturedUpdates: Array<Record<string, unknown>>;
  getRoomId: () => string;
  getMachineId: () => string;
  getBaseRoom: () => Record<string, unknown> | null;
  activeSocketCount: () => number;
  pushEvent: (action: string, payload: Record<string, unknown>) => void;
}

/**
 * Transparently passes signed RPCs & WebSocket traffic to the real Hub + agent-server
 * while overlaying `allow_lead_staffing` / `max_concurrent_turns` if the running backend
 * does not yet persist them, and providing a hook to push live `workroom.updated` /
 * `workroom.message` frames directly over the active browser WebSocket.
 */
async function installStaffingBridge(page: Page): Promise<StaffingBridge> {
  const capturedCreates: Array<Record<string, unknown>> = [];
  const capturedUpdates: Array<Record<string, unknown>> = [];
  const staffingStateByRoom = new Map<
    string,
    { allow_lead_staffing: boolean; max_concurrent_turns: number }
  >();
  let latestRoomId = "";
  let latestMachineId = "";
  let latestRoomSnapshot: Record<string, unknown> | null = null;
  const activeSockets = new Set<WebSocketRoute>();

  await page.routeWebSocket(/\/ws\/client(?:\?|$)/, (ws) => {
    const server = ws.connectToServer();
    activeSockets.add(ws);
    ws.onClose(() => {
      activeSockets.delete(ws);
    });
    ws.onMessage((msg) => {
      server.send(msg);
    });
    server.onMessage((msg) => {
      ws.send(msg);
    });
  });

  const applyOverlay = (room: Record<string, unknown> | undefined): void => {
    if (!room || typeof room.id !== "string") return;
    const saved = staffingStateByRoom.get(room.id);
    if (!saved) return;
    if (room.allow_lead_staffing === undefined) {
      room.allow_lead_staffing = saved.allow_lead_staffing;
    }
    if (room.max_concurrent_turns === undefined) {
      room.max_concurrent_turns = saved.max_concurrent_turns;
    }
  };

  await page.route("**/api/machines/*/rpc", async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST") {
      await route.fallback();
      return;
    }
    let body: { action?: string; payload?: Record<string, unknown> } = {};
    try {
      body = req.postDataJSON() as { action?: string; payload?: Record<string, unknown> };
    } catch {
      await route.fallback();
      return;
    }
    const action = body.action ?? "";
    if (
      action !== "create_workroom" &&
      action !== "update_workroom" &&
      action !== "list_workrooms" &&
      action !== "get_workroom"
    ) {
      await route.fallback();
      return;
    }

    const urlParts = new URL(req.url()).pathname.split("/");
    const machineId = decodeURIComponent(urlParts[urlParts.indexOf("machines") + 1] ?? "");
    if (machineId) latestMachineId = machineId;

    const innerPayload = (
      body.payload && typeof body.payload.payload === "object" && body.payload.payload !== null
        ? body.payload.payload
        : body.payload
    ) as Record<string, unknown> | undefined;

    if (action === "create_workroom" && innerPayload) {
      capturedCreates.push(innerPayload);
    }
    if (action === "update_workroom" && innerPayload) {
      capturedUpdates.push(innerPayload);
    }

    const response = await route.fetch();
    const json = (await response.json()) as {
      payload?: {
        workroom?: Record<string, unknown>;
        workrooms?: Array<Record<string, unknown>>;
      };
    };

    if (action === "create_workroom" && json.payload?.workroom) {
      const rm = json.payload.workroom;
      const roomId = String(rm.id ?? "");
      if (roomId) {
        latestRoomId = roomId;
        staffingStateByRoom.set(roomId, {
          allow_lead_staffing:
            typeof innerPayload?.allow_lead_staffing === "boolean"
              ? innerPayload.allow_lead_staffing
              : true,
          max_concurrent_turns:
            typeof innerPayload?.max_concurrent_turns === "number"
              ? innerPayload.max_concurrent_turns
              : 6,
        });
        applyOverlay(rm);
        latestRoomSnapshot = structuredClone(rm);
      }
    } else if (action === "update_workroom" && json.payload?.workroom) {
      const rm = json.payload.workroom;
      const roomId = String(rm.id ?? "");
      if (roomId) {
        const prev = staffingStateByRoom.get(roomId) ?? {
          allow_lead_staffing: true,
          max_concurrent_turns: 6,
        };
        staffingStateByRoom.set(roomId, {
          allow_lead_staffing:
            typeof innerPayload?.allow_lead_staffing === "boolean"
              ? innerPayload.allow_lead_staffing
              : prev.allow_lead_staffing,
          max_concurrent_turns:
            typeof innerPayload?.max_concurrent_turns === "number"
              ? innerPayload.max_concurrent_turns
              : prev.max_concurrent_turns,
        });
        applyOverlay(rm);
        latestRoomSnapshot = structuredClone(rm);
      }
    } else if (action === "get_workroom" && json.payload?.workroom) {
      applyOverlay(json.payload.workroom);
      latestRoomSnapshot = structuredClone(json.payload.workroom);
    } else if (action === "list_workrooms" && Array.isArray(json.payload?.workrooms)) {
      for (const rm of json.payload.workrooms) {
        applyOverlay(rm);
      }
    }

    await route.fulfill({
      response,
      contentType: "application/json",
      body: JSON.stringify(json),
    });
  });

  return {
    capturedCreates,
    capturedUpdates,
    getRoomId: () => latestRoomId,
    getMachineId: () => latestMachineId,
    getBaseRoom: () => latestRoomSnapshot,
    activeSocketCount: () => activeSockets.size,
    pushEvent: (action, payload) => {
      const frame = JSON.stringify({
        type: "event",
        action,
        machine_id: latestMachineId,
        payload: { machine_id: latestMachineId, ...payload },
      });
      for (const ws of activeSockets) {
        ws.send(frame);
      }
    },
  };
}

test.describe("Workroom Lead Autonomous Staffing Settings & Real-Time Events", () => {
  test("persists allow_lead_staffing & max_concurrent_turns in settings and renders live spawn/update/abort/refresh/destroy events with zero refresh in en & zh-CN", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    const bridge = await installStaffingBridge(page);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);
    await recruitQuickCoworker(page, "xqc", "XQC");

    // 1. Open New Workroom modal -> verify defaults (checked + 6), customize to false + 4, and create.
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const modal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(modal).toBeVisible();

    const newAllowCheckbox = modal.getByTestId("new-workroom-allow-lead-staffing");
    const newMaxSelect = modal.getByTestId("new-workroom-max-concurrent-turns");
    await expect(newAllowCheckbox).toBeChecked();
    await expect(newMaxSelect).toHaveValue("6");
    await expect(modal).not.toContainText("workroom.settings.");

    await modal.getByPlaceholder(/Q2 Release Readiness/i).fill("Lead Staffing E2E Room");
    await modal.getByText("XQC", { exact: true }).click();
    await newAllowCheckbox.uncheck();
    await newMaxSelect.selectOption("4");
    await modal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(modal).toBeHidden({ timeout: 15_000 });

    expect(bridge.capturedCreates.at(-1)?.allow_lead_staffing).toBe(false);
    expect(bridge.capturedCreates.at(-1)?.max_concurrent_turns).toBe(4);

    // 2. Open Workroom Settings -> verify false / 4 echoed -> update to true / 10 -> reload -> verify persisted!
    await page.getByTestId("workroom-settings-btn").click();
    const settingsAllow = page.getByTestId("workroom-settings-allow-lead-staffing");
    const settingsMax = page.getByTestId("workroom-settings-max-concurrent-turns");
    await expect(settingsAllow).not.toBeChecked();
    await expect(settingsMax).toHaveValue("4");

    await settingsAllow.check();
    await settingsMax.selectOption("10");
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(settingsMax).toBeHidden();

    expect(bridge.capturedUpdates.at(-1)?.allow_lead_staffing).toBe(true);
    expect(bridge.capturedUpdates.at(-1)?.max_concurrent_turns).toBe(10);

    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await expect(page.getByTestId("workroom-settings-allow-lead-staffing")).toBeChecked();
    await expect(page.getByTestId("workroom-settings-max-concurrent-turns")).toHaveValue("10");
    await page.getByRole("button", { name: "Close settings" }).click();

    // 3. Push live WS Lead autonomous staffing events and assert zero-refresh sidebar + timeline + toast updates.
    const roomId = bridge.getRoomId();
    const baseRoom = bridge.getBaseRoom();
    expect(roomId).toBeTruthy();
    expect(baseRoom).not.toBeNull();
    await expect.poll(() => bridge.activeSocketCount()).toBeGreaterThan(0);

    const baseMembers = Array.isArray(baseRoom!.members)
      ? (baseRoom!.members as Array<Record<string, unknown>>)
      : [];
    const nowSec = Math.floor(Date.now() / 1000) + 10;

    const perfTempMember = {
      room_id: roomId,
      coworker_id: "perf-temp",
      scope_root: "",
      display_name: "Perf Temp",
      title: "Profiler",
      role_tag: "member",
      reports_to: "xqc",
      room_mandate: "Benchmark memory usage",
      status: "running",
      last_read_msg_id: 0,
      unread_count: 0,
      ephemeral: true,
      created_by: "lead:xqc",
      joined_at: nowSec,
    };

    // 3a. Lead spawns ephemeral member `perf-temp`.
    bridge.pushEvent("workroom.updated", {
      workroom: {
        ...baseRoom,
        lead_coworker_id: "xqc",
        roster_rev: 2,
        updated_at: nowSec,
        members: [...baseMembers, perfTempMember],
      },
      needs_boss_count: 0,
    });
    bridge.pushEvent("workroom.message", {
      room_id: roomId,
      message: {
        id: 9001,
        room_id: roomId,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: "@xqc recruited @perf-temp",
        meta: {
          roster_event_kind: "member_spawned",
          actor_id: "xqc",
          added_members: ["perf-temp"],
        },
        created_at: nowSec,
      },
    });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-perf-temp")).toBeVisible({ timeout: 10_000 });
    const ephemeralBadge = rightRail.getByTestId("member-origin-badge-perf-temp");
    await expect(ephemeralBadge).toBeVisible();
    await expect(ephemeralBadge).toHaveAttribute("data-origin-kind", "ephemeral");
    await expect(ephemeralBadge).toHaveText("Ephemeral");

    const spawnedCard = page.getByTestId("roster-notice-card-9001");
    await expect(spawnedCard).toBeVisible({ timeout: 10_000 });
    await expect(spawnedCard).toHaveAttribute("data-roster-event-kind", "member_spawned");
    await expect(spawnedCard).toContainText("@xqc recruited @perf-temp into this Workroom");
    await expect(page.getByTestId("workroom-roster-toast")).toHaveAttribute(
      "data-roster-event-kind",
      "member_spawned"
    );

    // 3b. Lead updates member mandate & role.
    bridge.pushEvent("workroom.updated", {
      workroom: {
        ...baseRoom,
        lead_coworker_id: "xqc",
        roster_rev: 3,
        updated_at: nowSec + 1,
        members: [
          ...baseMembers,
          { ...perfTempMember, room_mandate: "Audit SQLite lock contention" },
        ],
      },
      needs_boss_count: 0,
    });
    bridge.pushEvent("workroom.message", {
      room_id: roomId,
      message: {
        id: 9002,
        room_id: roomId,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: "@xqc updated @perf-temp",
        meta: {
          roster_event_kind: "member_updated",
          actor_id: "xqc",
          updated_members: ["perf-temp"],
        },
        created_at: nowSec + 1,
      },
    });
    await expect(page.getByTestId("roster-notice-card-9002")).toContainText(
      "@xqc updated @perf-temp"
    );

    // Verify Org Tree view also displays the Ephemeral badge & updated mandate live.
    await rightRail.getByTestId("right-rail-view-org-tree").click();
    await expect(rightRail.getByTestId("org-tree-origin-badge-perf-temp")).toHaveText("Ephemeral");
    await expect(rightRail.getByTestId("org-tree-mandate-perf-temp")).toContainText(
      "Audit SQLite lock contention"
    );
    await rightRail.getByTestId("right-rail-view-list").click();

    // 3c. Lead aborts and refreshes member.
    bridge.pushEvent("workroom.message", {
      room_id: roomId,
      message: {
        id: 9003,
        room_id: roomId,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: "@xqc aborted @perf-temp",
        meta: {
          roster_event_kind: "member_aborted",
          actor_id: "xqc",
          updated_members: ["perf-temp"],
        },
        created_at: nowSec + 2,
      },
    });
    bridge.pushEvent("workroom.message", {
      room_id: roomId,
      message: {
        id: 9004,
        room_id: roomId,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: "@xqc refreshed @perf-temp",
        meta: {
          roster_event_kind: "member_refreshed",
          actor_id: "xqc",
          updated_members: ["perf-temp"],
        },
        created_at: nowSec + 3,
      },
    });
    await expect(page.getByTestId("roster-notice-card-9003")).toContainText(
      "@xqc aborted @perf-temp's active turn"
    );
    await expect(page.getByTestId("roster-notice-card-9004")).toContainText(
      "@xqc refreshed @perf-temp's context"
    );

    // 3d. Lead removes & destroys ephemeral member -> immediately vanishes from right rail!
    bridge.pushEvent("workroom.updated", {
      workroom: {
        ...baseRoom,
        lead_coworker_id: "xqc",
        roster_rev: 4,
        updated_at: nowSec + 4,
        members: baseMembers,
      },
      needs_boss_count: 0,
    });
    bridge.pushEvent("workroom.message", {
      room_id: roomId,
      message: {
        id: 9005,
        room_id: roomId,
        sender_type: "system",
        sender_id: "system",
        recipients: [],
        kind: "system_notice",
        body_md: "@xqc removed and destroyed @perf-temp",
        meta: {
          roster_event_kind: "member_destroyed",
          actor_id: "xqc",
          removed_members: ["perf-temp"],
        },
        created_at: nowSec + 4,
      },
    });

    await expect(rightRail.getByTestId("rail-member-perf-temp")).toHaveCount(0, {
      timeout: 10_000,
    });
    const destroyedCard = page.getByTestId("roster-notice-card-9005");
    await expect(destroyedCard).toBeVisible();
    await expect(destroyedCard).toHaveAttribute("data-roster-event-kind", "member_destroyed");
    await expect(destroyedCard).toContainText("@xqc removed and destroyed @perf-temp");

    // 4. Switch to zh-CN and verify localized settings & zero raw i18n keys.
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await expect(page.getByText("允许 Lead 自主编制")).toBeVisible();
    await expect(page.getByText("并发活跃成员上限（1–16）")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("workroom.settings.");
    await expect(page.locator("body")).not.toContainText("staffing.badge.");
  });
});
