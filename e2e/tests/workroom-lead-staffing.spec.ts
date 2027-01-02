import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { QAEnvHandle } from "../src/qa-env.js";

interface MemberCtxFile {
  version?: number;
  sock: string;
  room: string;
  coworker: string;
  token: string;
}

function listMemberCtxFiles(qaEnv: QAEnvHandle, coworkerId: string): Set<string> {
  const tokensDir = path.join(qaEnv.agentConfigDir, "workrooms", "_tokens");
  if (!fs.existsSync(tokensDir)) return new Set();
  const suffix = `__${coworkerId}.ctx`;
  return new Set(
    fs
      .readdirSync(tokensDir)
      .filter((name) => name.endsWith(suffix))
      .map((name) => path.join(tokensDir, name))
  );
}

function readMemberCtx(ctxPath: string): MemberCtxFile {
  return JSON.parse(fs.readFileSync(ctxPath, "utf8")) as MemberCtxFile;
}

async function postCoworkerUDS<T = Record<string, unknown>>(
  ctx: MemberCtxFile,
  endpoint: string,
  body: Record<string, unknown>
): Promise<{ status: number; data: T }> {
  const payload = JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: ctx.sock,
        path: endpoint,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "X-Hydra-Room-Token": ctx.token,
          "X-Hydra-Room-Id": ctx.room,
          "X-Hydra-Coworker-Id": ctx.coworker,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          let parsed: T;
          try {
            parsed = (raw ? JSON.parse(raw) : {}) as T;
          } catch (err) {
            reject(new Error(`Invalid JSON from UDS ${endpoint} (status=${res.statusCode}): ${raw} (${String(err)})`));
            return;
          }
          resolve({ status: res.statusCode ?? 0, data: parsed });
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /^Coworkers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitQuickCoworker(
  page: Page,
  id: string,
  name: string,
  title: string
): Promise<void> {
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
  await dialog.getByLabel("Title", { exact: true }).fill(title);
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("workspace-write");
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill(`# ${name}\nDeterministic E2E coworker for Lead autonomous staffing.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
}

test.describe("Workroom Lead Autonomous Staffing Settings & Real-Time Events (Full-Stack Real SQLite + UDS)", () => {
  test("persists allow_lead_staffing & max_concurrent_turns in real SQLite, enforces UDS gate, and renders live spawn/update/abort/refresh/destroy events with zero mock or refresh across en & zh-CN", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    // Recruit two coworkers so NewWorkroomModal assigns @xqc as top Room Lead.
    await recruitQuickCoworker(page, "xqc", "XQC", "Project Lead");
    await recruitQuickCoworker(page, "swarm", "Swarm", "Core Engineer");

    const ctxBefore = listMemberCtxFiles(qaEnv, "xqc");

    // 1. Create Workroom with allow_lead_staffing=false and max_concurrent_turns=4 (100% real signed RPC -> SQLite).
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const modal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(modal).toBeVisible();

    const newAllowCheckbox = modal.getByTestId("new-workroom-allow-lead-staffing");
    const newMaxSelect = modal.getByTestId("new-workroom-max-concurrent-turns");
    await expect(newAllowCheckbox).toBeChecked();
    await expect(newMaxSelect).toHaveValue("6");
    await expect(modal).not.toContainText("workroom.settings.");

    await modal.getByPlaceholder(/Q2 Release Readiness/i).fill("Lead Staffing Real E2E Room");
    await modal.getByTestId("workroom-member-option-xqc").getByRole("button").first().click();
    await modal.getByTestId("workroom-member-option-swarm").getByRole("button").first().click();

    // Ensure @xqc is the Room Lead.
    const setLeadXqc = modal
      .getByTestId("workroom-member-option-xqc")
      .getByRole("button", { name: "Set Lead" });
    if (await setLeadXqc.isVisible().catch(() => false)) {
      await setLeadXqc.click();
    }

    await newAllowCheckbox.uncheck();
    await newMaxSelect.selectOption("4");
    await modal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(modal).toBeHidden({ timeout: 15_000 });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("lead-badge-xqc")).toBeVisible({ timeout: 15_000 });

    // Discover the newly created Workroom's real Lead UDS context file.
    let leadCtxPath = "";
    await expect
      .poll(() => {
        const after = listMemberCtxFiles(qaEnv, "xqc");
        for (const candidate of after) {
          if (!ctxBefore.has(candidate)) {
            leadCtxPath = candidate;
            return true;
          }
        }
        return false;
      })
      .toBe(true);
    const leadCtx = readMemberCtx(leadCtxPath);
    expect(leadCtx.room).toMatch(/^rm-/);
    expect(leadCtx.coworker).toBe("xqc");

    // 2. Verify real SQLite persisted allow_lead_staffing=false & max_concurrent_turns=4 across hard reload
    //    AND real UDS rejects spawn with 403 while disabled.
    const deniedSpawn = await postCoworkerUDS(leadCtx, "/v1/coworker/members", {
      action: "spawn",
      id: "perf-temp",
      name: "Perf Temp",
      title: "Profiler",
      runtime: { cli: "agy" },
      cli_permission: "workspace-write",
      soul_md: "# Perf Temp\nBenchmark memory usage.",
    });
    expect(deniedSpawn.status).toBe(403);

    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing Real E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    const settingsAllow = page.getByTestId("workroom-settings-allow-lead-staffing");
    const settingsMax = page.getByTestId("workroom-settings-max-concurrent-turns");
    await expect(settingsAllow).not.toBeChecked();
    await expect(settingsMax).toHaveValue("4");

    // Enable allow_lead_staffing=true and set max_concurrent_turns=10 -> Save -> hard reload -> verify SQLite persistence!
    await settingsAllow.check();
    await settingsMax.selectOption("10");
    await page.getByRole("button", { name: "Save Settings" }).click();
    await expect(settingsMax).toBeHidden();

    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing Real E2E Room").first().click();
    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(page.getByTestId("workroom-settings-allow-lead-staffing")).toBeChecked();
    await expect(page.getByTestId("workroom-settings-max-concurrent-turns")).toHaveValue("10");
    await page.getByRole("button", { name: "Close settings" }).click();

    // 3. Real UDS Lead autonomous staffing lifecycle -> expand All to observe system roster notices live!
    await page.getByTestId("room-feed-filter-all").click();
    // 3a. Spawn ephemeral member `perf-temp`.
    const spawnRes = await postCoworkerUDS<{
      ok: boolean;
      member?: { coworker_id: string; ephemeral?: boolean; created_by?: string };
    }>(leadCtx, "/v1/coworker/members", {
      action: "spawn",
      id: "perf-temp",
      name: "Perf Temp",
      title: "Profiler",
      runtime: { cli: "agy" },
      cli_permission: "workspace-write",
      soul_md: "# Perf Temp\nBenchmark memory usage.",
      role_tag: "member",
      reports_to: "xqc",
      room_mandate: "Benchmark memory usage",
    });
    expect(spawnRes.status).toBe(200);
    expect(spawnRes.data.ok).toBe(true);
    expect(spawnRes.data.member?.ephemeral).toBe(true);
    expect(spawnRes.data.member?.created_by).toBe("lead:xqc");

    await expect(rightRail.getByTestId("rail-member-perf-temp")).toBeVisible({ timeout: 15_000 });
    const ephemeralBadge = rightRail.getByTestId("member-origin-badge-perf-temp");
    await expect(ephemeralBadge).toBeVisible();
    await expect(ephemeralBadge).toHaveAttribute("data-origin-kind", "ephemeral");
    await expect(ephemeralBadge).toHaveText("Ephemeral");

    const spawnedCard = page
      .locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_spawned"]')
      .last();
    await expect(spawnedCard).toBeVisible({ timeout: 15_000 });
    await expect(spawnedCard).toHaveAttribute("data-roster-actor", "xqc");
    await expect(spawnedCard).toContainText("@xqc recruited @perf-temp into this Workroom");
    await expect(page.getByTestId("workroom-roster-toast")).toHaveAttribute(
      "data-roster-event-kind",
      "member_spawned"
    );

    // 3b. Update member mandate & verify live Org Tree badge + mandate update.
    const updateRes = await postCoworkerUDS<{ ok: boolean }>(leadCtx, "/v1/coworker/members", {
      action: "update",
      id: "perf-temp",
      room_mandate: "Audit SQLite lock contention",
    });
    expect(updateRes.status).toBe(200);
    expect(updateRes.data.ok).toBe(true);

    const updatedCard = page
      .locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_updated"]')
      .last();
    await expect(updatedCard).toBeVisible({ timeout: 15_000 });
    await expect(updatedCard).toHaveAttribute("data-roster-actor", "xqc");
    await expect(updatedCard).toContainText("@xqc updated @perf-temp");

    await rightRail.getByTestId("right-rail-view-org-tree").click();
    await expect(rightRail.getByTestId("org-tree-origin-badge-perf-temp")).toHaveText("Ephemeral");
    await expect(rightRail.getByTestId("org-tree-mandate-perf-temp")).toContainText(
      "Audit SQLite lock contention"
    );
    await rightRail.getByTestId("right-rail-view-list").click();

    // 3c. Abort member active turn via real UDS.
    const abortRes = await postCoworkerUDS<{ ok: boolean }>(leadCtx, "/v1/coworker/members", {
      action: "abort",
      id: "perf-temp",
    });
    expect(abortRes.status).toBe(200);
    expect(abortRes.data.ok).toBe(true);

    const abortedCard = page
      .locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_aborted"]')
      .last();
    await expect(abortedCard).toBeVisible({ timeout: 15_000 });
    await expect(abortedCard).toHaveAttribute("data-roster-actor", "xqc");
    await expect(abortedCard).toContainText("@xqc aborted @perf-temp's active turn");

    // 3d. Refresh member context via real UDS.
    const refreshRes = await postCoworkerUDS<{ ok: boolean }>(leadCtx, "/v1/coworker/members", {
      action: "refresh",
      id: "perf-temp",
      mode: "hard",
      note: "Clean context for benchmark",
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.data.ok).toBe(true);

    const refreshedCard = page
      .locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_refreshed"]')
      .last();
    await expect(refreshedCard).toBeVisible({ timeout: 15_000 });
    await expect(refreshedCard).toHaveAttribute("data-roster-actor", "xqc");
    await expect(refreshedCard).toContainText("@xqc refreshed @perf-temp's context");

    // 3e. Remove + destroy ephemeral member via real UDS -> vanishes live from right rail!
    const destroyRes = await postCoworkerUDS<{ ok: boolean }>(leadCtx, "/v1/coworker/members", {
      action: "remove",
      id: "perf-temp",
      destroy: true,
    });
    expect(destroyRes.status).toBe(200);
    expect(destroyRes.data.ok).toBe(true);

    await expect(rightRail.getByTestId("rail-member-perf-temp")).toHaveCount(0, {
      timeout: 15_000,
    });
    const destroyedCard = page
      .locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_destroyed"]')
      .last();
    await expect(destroyedCard).toBeVisible({ timeout: 15_000 });
    await expect(destroyedCard).toHaveAttribute("data-roster-actor", "xqc");
    await expect(destroyedCard).toContainText("@xqc removed and destroyed @perf-temp");

    // 4. Hard reload -> verify all 5 real SQLite-persisted timeline cards & member removal survived reload!
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing Real E2E Room").first().click();
    await page.getByTestId("room-feed-filter-all").click();
    await expect(rightRail.getByTestId("rail-member-perf-temp")).toHaveCount(0);
    for (const kind of [
      "member_spawned",
      "member_updated",
      "member_aborted",
      "member_refreshed",
      "member_destroyed",
    ]) {
      await expect(
        page.locator(`[data-testid^="roster-notice-card-"][data-roster-event-kind="${kind}"]`).first()
      ).toBeVisible({ timeout: 15_000 });
    }

    // 5. Switch to zh-CN -> reload -> verify localized settings & all 5 persisted notices with zero raw i18n keys.
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Lead Staffing Real E2E Room").first().click();
    await page.getByTestId("room-feed-filter-all").click();

    await expect(
      page.locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_spawned"]').first()
    ).toContainText("@xqc 招募并加入了 @perf-temp");
    await expect(
      page.locator('[data-testid^="roster-notice-card-"][data-roster-event-kind="member_destroyed"]').first()
    ).toContainText("@xqc 移出并销毁了 @perf-temp");

    await page.getByTestId("workroom-settings-btn").click();
    await page.getByTestId("workroom-settings-tab-guardrails").click();
    await expect(page.getByText("允许 Lead 自主编制")).toBeVisible();
    await expect(page.getByText("并发活跃成员上限（1–16）")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("workroom.settings.");
    await expect(page.locator("body")).not.toContainText("staffing.badge.");
    await expect(page.locator("body")).not.toContainText("groups.rosterEvent.");
  });
});
