import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { QAEnvHandle } from "../src/qa-env.js";

interface MemberCtxFile {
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

async function sendViaUDS(
  ctx: MemberCtxFile,
  opts: {
    to: string[];
    kind?: "message" | "handoff" | "escalation" | "completion";
    refMsgId?: number;
    body: string;
  }
): Promise<number> {
  const payload = JSON.stringify({
    to: opts.to,
    kind: opts.kind ?? "message",
    ref_msg_id: opts.refMsgId ?? 0,
    body: opts.body,
  });
  const res = await new Promise<{ status: number; data: { message_id?: number; message?: { id?: number } } }>(
    (resolve, reject) => {
      const req = http.request(
        {
          socketPath: ctx.sock,
          path: "/v1/coworker/send",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            "X-Hydra-Room-Token": ctx.token,
            "X-Hydra-Room-Id": ctx.room,
            "X-Hydra-Coworker-Id": ctx.coworker,
          },
        },
        (r) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8").trim();
            resolve({
              status: r.statusCode ?? 0,
              data: raw ? (JSON.parse(raw) as { message_id?: number; message?: { id?: number } }) : {},
            });
          });
        }
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    }
  );
  expect(res.status).toBe(200);
  return res.data.message_id ?? res.data.message?.id ?? 0;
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
    .fill(`# ${name}\nDeterministic coworker for Room Feed filter E2E.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
}

async function createWorkroom(
  page: Page,
  title: string,
  memberIds: string[]
): Promise<void> {
  await page.getByTestId("coworkers-tab-workrooms").click();
  await page.getByTestId("btn-new-workroom").click();
  const modal = page.getByRole("dialog", { name: "New Workroom" });
  await expect(modal).toBeVisible();
  await modal.getByPlaceholder(/Q2 Release Readiness/i).fill(title);
  for (const id of memberIds) {
    await modal.getByTestId(`workroom-member-option-${id}`).getByRole("button").first().click();
  }
  await modal.getByRole("button", { name: "Create Workroom" }).click();
  await expect(modal).toBeHidden({ timeout: 15_000 });
}

async function pauseActiveWorkroom(page: Page): Promise<void> {
  const pauseBtn = page.getByTestId("workroom-pause-btn");
  await pauseBtn.click();
  const pauseDialog = page.getByRole("dialog");
  await expect(pauseDialog).toBeVisible();
  await pauseDialog.getByRole("button", { name: /Pause/i }).click();
  await expect(pauseDialog).toBeHidden();
  await expect(pauseBtn).toBeHidden({ timeout: 10_000 });
}

test.describe("Workroom Room Feed Owner Filter (SQLite + Live WS + Cross-Filter Ref Jump)", () => {
  test("defaults to With Me even past 90 teammate messages, switches all 4 filters, preserves filter across Member View, filters live WS, jumps cross-filter #ref, shows honest empty state, and fits 390x844 en & zh-CN", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(180_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitQuickCoworker(page, "lead-f", "Lead F", "Room Lead");
    await recruitQuickCoworker(page, "dev-f", "Dev F", "Engineer");

    const ctxBefore = listMemberCtxFiles(qaEnv, "lead-f");
    await createWorkroom(page, "Feed Filter E2E", ["lead-f", "dev-f"]);

    // Default filter MUST be "owner" (With Me).
    const filterBar = page.getByTestId("room-feed-filter-bar");
    await expect(filterBar).toBeVisible();
    await expect(page.getByTestId("room-feed-filter-owner")).toHaveAttribute(
      "aria-selected",
      "true"
    );

    let leadCtxPath = "";
    await expect
      .poll(() => {
        const after = listMemberCtxFiles(qaEnv, "lead-f");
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
    const devCtx = readMemberCtx(leadCtxPath.replace("__lead-f.ctx", "__dev-f.ctx"));

    // Send 1 Owner message, wait for member idle, then pause room so seeding 90 teammate messages is instant & deterministic.
    const input = page.getByLabel("Workroom message input");
    await input.fill("@lead-f OWNER_KICKOFF_1 [cw-idle]");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "OWNER_KICKOFF_1" })
    ).toBeVisible({ timeout: 15_000 });

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-lead-f")).toContainText("idle", {
      timeout: 20_000,
    });

    // Pause room before bulk seeding so fake-acp turns don't run on 90 filler messages.
    await pauseActiveWorkroom(page);

    // Seed:
    //  - 1 hidden teammate message that will be referenced by a To-Owner reply
    //  - 1 To-Owner reply quoting that hidden teammate message
    //  - 1 Escalation message (kind=escalation)
    //  - 90 trailing teammate-to-teammate chatter messages (> 80 page cap!)
    const hiddenRefMsgId = await sendViaUDS(leadCtx, {
      to: ["@dev-f"],
      kind: "handoff",
      body: "HIDDEN_TEAM_REF_TARGET_42: internal implementation notes",
    });
    expect(hiddenRefMsgId).toBeGreaterThan(0);

    await sendViaUDS(leadCtx, {
      to: ["@owner"],
      kind: "message",
      refMsgId: hiddenRefMsgId,
      body: "TO_OWNER_WITH_REF: boss summary referencing internal handoff",
    });

    await sendViaUDS(devCtx, {
      to: ["@lead-f"],
      kind: "escalation",
      body: "ESCALATION_FOR_OWNER: blocker needs decision",
    });

    for (let i = 1; i <= 90; i++) {
      await sendViaUDS(i % 2 === 1 ? leadCtx : devCtx, {
        to: [i % 2 === 1 ? "@dev-f" : "@lead-f"],
        kind: "message",
        body: `TEAM_CHATTER_${i}: internal sync`,
      });
    }

    // 1. Hard reload -> default With Me filter MUST load all 3 Owner-related messages from SQLite
    //    despite 90 newer teammate messages after them!
    await page.reload();
    await openCoworkersView(page);
    await page.getByText("Feed Filter E2E").first().click();

    await expect(page.getByTestId("room-feed-filter-owner")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "OWNER_KICKOFF_1" })
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "TO_OWNER_WITH_REF" })
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "ESCALATION_FOR_OWNER" })
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "TEAM_CHATTER_90" })
    ).toHaveCount(0);
    await expect(page.getByTestId("room-feed-filter-all-count")).toContainText("(94)");

    // 2. Switch across all 4 filter modes & verify per-room persistence across Member Live View.
    await page.getByTestId("room-feed-filter-to_owner").click();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "TO_OWNER_WITH_REF" })
    ).toBeVisible();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "ESCALATION_FOR_OWNER" })
    ).toBeVisible();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "OWNER_KICKOFF_1" })
    ).toHaveCount(0);

    await page.getByTestId("room-feed-filter-from_owner").click();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "OWNER_KICKOFF_1" })
    ).toBeVisible();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "TO_OWNER_WITH_REF" })
    ).toHaveCount(0);

    await page.getByTestId("room-feed-filter-all").click();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "TEAM_CHATTER_90" })
    ).toBeVisible({ timeout: 15_000 });

    // Switch to Member Live View and back -> "All" filter MUST remain selected!
    await page.getByTestId("perspective-tab-member").click();
    await expect(page.getByTestId("coworkers-member-view")).toBeVisible();
    await page.getByTestId("perspective-tab-feed").click();
    await expect(page.getByTestId("room-feed-filter-all")).toHaveAttribute("aria-selected", "true");

    // 3. Switch back to With Me -> verify real-time WS filtering:
    //    - Teammate chatter stays hidden while All count increments live
    //    - To-Owner message appears immediately!
    await page.getByTestId("room-feed-filter-owner").click();
    await expect(page.getByTestId("room-feed-filter-all-count")).toContainText("(94)");

    await sendViaUDS(leadCtx, {
      to: ["@dev-f"],
      kind: "message",
      body: "LIVE_WS_TEAM_HIDDEN_95",
    });
    await expect(page.getByTestId("room-feed-filter-all-count")).toContainText("(95)", {
      timeout: 10_000,
    });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "LIVE_WS_TEAM_HIDDEN_95" })
    ).toHaveCount(0);

    await sendViaUDS(leadCtx, {
      to: ["@owner"],
      kind: "message",
      body: "LIVE_WS_TO_OWNER_96: live report arrived",
    });
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "LIVE_WS_TO_OWNER_96" })
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("room-feed-filter-all-count")).toContainText("(96)");

    // 4. Cross-filter #ref jump: click quote inside TO_OWNER_WITH_REF -> auto-switches to All & locates hidden ref!
    const refQuoteCard = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "TO_OWNER_WITH_REF" })
      .locator('[data-testid^="quoted-ref-"]')
      .first();
    await expect(refQuoteCard).toBeVisible();
    await refQuoteCard.click();

    await expect(page.getByTestId("room-feed-filter-all")).toHaveAttribute("aria-selected", "true", {
      timeout: 10_000,
    });
    const jumpedTarget = page.getByTestId(`workroom-message-${hiddenRefMsgId}`);
    await expect(jumpedTarget).toBeVisible({ timeout: 15_000 });
    await expect(jumpedTarget).toContainText("HIDDEN_TEAM_REF_TARGET_42");

    // 5. Contextual empty state + one-click "Show all messages" in a room with only teammate chatter.
    const ctxBeforeRoom2 = listMemberCtxFiles(qaEnv, "lead-f");
    await createWorkroom(page, "Teammate Only Filter Room", ["lead-f", "dev-f"]);
    let room2LeadCtxPath = "";
    await expect
      .poll(() => {
        const after = listMemberCtxFiles(qaEnv, "lead-f");
        for (const candidate of after) {
          if (!ctxBeforeRoom2.has(candidate)) {
            room2LeadCtxPath = candidate;
            return true;
          }
        }
        return false;
      })
      .toBe(true);
    const room2LeadCtx = readMemberCtx(room2LeadCtxPath);

    await pauseActiveWorkroom(page);

    await sendViaUDS(room2LeadCtx, {
      to: ["@dev-f"],
      kind: "message",
      body: "ONLY_TEAMMATE_MSG_1",
    });

    await expect(page.getByTestId("feed-filter-empty-title")).toContainText(
      "No messages with you yet",
      { timeout: 10_000 }
    );
    await page.getByTestId("feed-filter-empty-show-all").click();
    await expect(page.getByTestId("room-feed-filter-all")).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "ONLY_TEAMMATE_MSG_1" })
    ).toBeVisible({ timeout: 10_000 });

    // 6. Mobile 390x844 + zh-CN single-row <=36px & zero horizontal overflow verification.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await openCoworkersView(page);
    await page.getByTestId("coworkers-tab-workrooms").click();
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText("Feed Filter E2E").first().click();

    const mobileFilterBar = page.getByTestId("room-feed-filter-bar");
    await expect(mobileFilterBar).toBeVisible({ timeout: 15_000 });
    await expect(mobileFilterBar).toContainText("与我相关");
    await expect(mobileFilterBar).toContainText("发给我");
    await expect(mobileFilterBar).toContainText("我发出的");
    await expect(mobileFilterBar).toContainText("全部");
    await expect(page.locator("body")).not.toContainText("feed.filter.");

    const barBox = await mobileFilterBar.boundingBox();
    expect(barBox).not.toBeNull();
    expect(barBox!.height).toBeLessThanOrEqual(36);

    const hasPageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(hasPageOverflow).toBe(false);
  });
});
