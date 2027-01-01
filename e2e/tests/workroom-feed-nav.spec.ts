import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { QAEnvHandle } from "../src/qa-env.js";
import type { Locator, Page } from "@playwright/test";

function listWorkroomTokenIds(qaEnv: QAEnvHandle): Set<string> {
  const tokensDir = path.join(qaEnv.agentConfigDir, "workrooms", "_tokens");
  if (!fs.existsSync(tokensDir)) return new Set();
  return new Set(
    fs
      .readdirSync(tokensDir)
      .filter((f) => f.endsWith(".tok"))
      .map((f) => {
        const base = f.slice(0, -4);
        const sep = base.indexOf("__");
        return sep > 0 ? base.slice(0, sep) : base;
      }),
  );
}

function postCoworkerMessageViaCLI(
  qaEnv: QAEnvHandle,
  opts: {
    roomId: string;
    coworkerId: string;
    to: string;
    kind?: "message" | "handoff" | "escalation";
    refMsgId?: number | string;
    body: string;
  },
): void {
  const sockPath = path.join(qaEnv.agentConfigDir, "coworker.sock");
  const tokenFile = path.join(
    qaEnv.agentConfigDir,
    "workrooms",
    "_tokens",
    `${opts.roomId}__${opts.coworkerId}.tok`,
  );
  const args = [
    "coworker",
    "--sock",
    sockPath,
    "--room",
    opts.roomId,
    "--coworker",
    opts.coworkerId,
    "--token-file",
    tokenFile,
    "send",
    "--to",
    opts.to,
    "--kind",
    opts.kind ?? "message",
    ...(opts.refMsgId !== undefined ? ["--ref", String(opts.refMsgId)] : []),
    "--body-file",
    "-",
  ];
  const res = spawnSync(qaEnv.hydraBin, args, {
    input: opts.body,
    encoding: "utf8",
  });
  if (res.error) {
    throw new Error(`hydra coworker send failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `hydra coworker send exited with code ${res.status}:\n${res.stdout}\n${res.stderr}`,
    );
  }
}

function makeTallBody(tag: string, lines: number = 7): string {
  const bullets = Array.from({ length: lines }, (_, i) => `- ${tag} detail line ${i + 1}`).join(
    "\n",
  );
  return `${tag}\n\n${bullets}`;
}

async function recruitCoworker(
  page: Page,
  opts: { id: string; name: string; title: string },
): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  if (await page.getByTestId(`coworker-card-${opts.id}`).isVisible().catch(() => false)) {
    return;
  }
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(opts.name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(opts.id);
  await dialog.getByLabel("Title", { exact: true }).fill(opts.title);
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog
    .getByRole("textbox", { name: "SOUL.md content" })
    .fill(`# ${opts.name}\nRespond concisely.`);
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  await expect(closeProfileBtn).toBeVisible();
  await closeProfileBtn.click();
  await expect(closeProfileBtn).toBeHidden();
  await expect(page.getByTestId(`coworker-card-${opts.id}`)).toBeVisible();
}

async function sendOwnerFeedMessage(page: Page, text: string): Promise<void> {
  const input = page.getByLabel("Workroom message input");
  await expect(input).toBeVisible();
  await input.fill(text);
  const sendBtn = page.getByRole("button", { name: "Send", exact: true });
  await expect(sendBtn).toBeEnabled();
  await sendBtn.click();
  await expect(input).toHaveValue("");
}

async function getTimelineScrollMetrics(timeline: Locator): Promise<{
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  distanceFromBottom: number;
}> {
  return timeline.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
  }));
}

async function expectCardVisibleInTimeline(timeline: Locator, card: Locator): Promise<void> {
  await expect
    .poll(async () => {
      const cBox = await timeline.boundingBox();
      const mBox = await card.boundingBox();
      if (!cBox || !mBox) return false;
      const visibleTop = Math.max(cBox.y, mBox.y);
      const visibleBottom = Math.min(cBox.y + cBox.height, mBox.y + mBox.height);
      const overlap = visibleBottom - visibleTop;
      return overlap >= Math.min(mBox.height * 0.5, 40) && mBox.y >= cBox.y - 4;
    })
    .toBe(true);
}

async function expectCardTopAlignedInTimeline(timeline: Locator, card: Locator): Promise<void> {
  await expect
    .poll(async () => {
      const cBox = await timeline.boundingBox();
      const mBox = await card.boundingBox();
      if (!cBox || !mBox) return null;
      const topDelta = mBox.y - cBox.y;
      return {
        topDelta,
        cardHeight: mBox.height,
        viewportHeight: cBox.height,
      };
    })
    .toEqual(
      expect.objectContaining({
        // Card top must land near the top of the timeline viewport (16px padding),
        // never scrolled far above into the middle of a tall message.
        topDelta: expect.any(Number),
      }),
    );

  await expect
    .poll(async () => {
      const cBox = await timeline.boundingBox();
      const mBox = await card.boundingBox();
      if (!cBox || !mBox) return Number.NaN;
      return mBox.y - cBox.y;
    })
    .toBeGreaterThanOrEqual(-4);

  await expect
    .poll(async () => {
      const cBox = await timeline.boundingBox();
      const mBox = await card.boundingBox();
      if (!cBox || !mBox) return Number.POSITIVE_INFINITY;
      return mBox.y - cBox.y;
    })
    .toBeLessThanOrEqual(48);
}

test.describe("Issue #76: Workroom Feed Auto-Scroll, @owner Highlighting & Quick Prev/Next Jump", () => {
  test("auto-scrolls to bottom on open & perspective switch, keeps sticky bottom, prevents yank when scrolled up, distinguishes @owner messages, and navigates prev/next without skipping", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
    await expect(navBtn).toBeVisible();
    await navBtn.click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();

    await recruitCoworker(page, { id: "lead-fox", name: "Lead Fox", title: "Room Lead" });
    await recruitCoworker(page, { id: "helper-bee", name: "Helper Bee", title: "Engineer" });

    const beforeRoomIds = listWorkroomTokenIds(qaEnv);

    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();

    await roomModal.getByLabel("Workroom Title").fill("Feed Nav Audit Room");
    await roomModal
      .getByLabel(/Goal/i)
      .fill("Verify feed auto-scroll, @owner highlights, and prev/next jump nav.");
    await roomModal.getByTestId("workroom-member-option-lead-fox").getByRole("button").first().click();
    await roomModal
      .getByTestId("workroom-member-option-helper-bee")
      .getByRole("button")
      .first()
      .click();

    const leadBtn = roomModal
      .getByTestId("workroom-member-option-lead-fox")
      .getByRole("button", { name: /Lead/i });
    if (await leadBtn.isVisible().catch(() => false)) {
      const txt = ((await leadBtn.textContent()) ?? "").trim();
      if (txt === "Set Lead") {
        await leadBtn.click();
      }
    }

    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden();

    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("lead-badge-lead-fox")).toBeVisible();

    // Expand All filter so internal coworker chatter and @all broadcasts render alongside @owner messages.
    await page.getByTestId("room-feed-filter-all").click();

    // Seed the first Owner message so the dispatcher materializes the room's UDS token file.
    await sendOwnerFeedMessage(page, "@lead-fox OWNER_SELF_1: kick off feed audit [cw-idle]");
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "OWNER_SELF_1" }),
    ).toBeVisible();

    let roomId = "";
    await expect
      .poll(() => {
        const after = listWorkroomTokenIds(qaEnv);
        for (const id of after) {
          if (!beforeRoomIds.has(id)) {
            roomId = id;
            return id;
          }
        }
        return "";
      })
      .not.toBe("");

    // Seed a genuinely long timeline with 3 @owner messages, internal coworker chatter,
    // @all broadcasts, and Owner's own messages (resetting autonomous turn counter).

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@owner",
      kind: "message",
      body: makeTallBody("OWNER_TARGET_1_LEAD: Initial checkpoint ready for boss review", 6),
    });

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@helper-bee",
      kind: "message",
      body: makeTallBody("INTERNAL_CHATTER_1 [cw-idle]", 6),
    });

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "helper-bee",
      to: "@all",
      kind: "message",
      body: makeTallBody("BROADCAST_ALL_1 [cw-idle]", 6),
    });

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "helper-bee",
      to: "@owner",
      kind: "message",
      // Intentionally taller than the timeline viewport (>1000px) so jumping via
      // @owner prev/next or #ref verifies top-start alignment (never landing in the middle).
      body: makeTallBody("OWNER_TARGET_2_MEMBER: QA findings ready for boss", 52),
    });

    // Owner follow-up keeps autonomous turn counter well below soft-escalate threshold
    // and proves Owner's own messages are never counted as @owner targets.
    await sendOwnerFeedMessage(page, "@lead-fox OWNER_SELF_2: acknowledged, proceed [cw-idle]");

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@owner",
      kind: "escalation",
      body: makeTallBody("OWNER_TARGET_3_ESCALATION: Final release sign-off needed", 6),
    });

    // Tall tail cluster AFTER OWNER_TARGET_3_ESCALATION so the latest @owner card
    // genuinely scrolls ABOVE the viewport when positioned at the bottom.
    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@helper-bee",
      kind: "message",
      body: makeTallBody("TAIL_FILLER_1 [cw-idle]", 8),
    });
    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "helper-bee",
      to: "@lead-fox",
      kind: "message",
      body: makeTallBody("TAIL_FILLER_2 [cw-idle]", 8),
    });
    await sendOwnerFeedMessage(page, makeTallBody("@helper-bee TAIL_OWNER_SELF_3 [cw-idle]", 6));
    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "helper-bee",
      to: "@all",
      kind: "message",
      body: makeTallBody("TAIL_FILLER_4_ALL [cw-idle]", 8),
    });

    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "TAIL_FILLER_4_ALL" }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(rightRail.getByTestId("rail-member-lead-fox")).toContainText("idle", {
      timeout: 20_000,
    });
    await expect(rightRail.getByTestId("rail-member-helper-bee")).toContainText("idle", {
      timeout: 20_000,
    });

    const timeline = page.getByTestId("room-feed-timeline");
    await expect(timeline).toBeVisible();

    // Verify genuine vertical scroll overflow (> 500px beyond clientHeight).
    const initialMetrics = await getTimelineScrollMetrics(timeline);
    expect(initialMetrics.scrollHeight - initialMetrics.clientHeight).toBeGreaterThan(500);

    // 1. Auto-scroll to bottom on fresh open (reload -> Coworkers -> Feed) AND on Member View -> Feed switch.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();
    await page.getByRole("button", { name: /Feed Nav Audit Room/i }).first().click();
    await expect(timeline).toBeVisible();
    await page.getByTestId("room-feed-filter-all").click();
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "TAIL_FILLER_4_ALL" }),
    ).toBeVisible({ timeout: 20_000 });

    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).distanceFromBottom)
      .toBeLessThanOrEqual(2);
    await expect(page.getByTestId("feed-jump-bottom-btn")).toBeHidden();

    // Switch into Member View and back to Feed: must auto-scroll to bottom again.
    await rightRail.getByTestId("rail-member-lead-fox").getByRole("button").first().click();
    await expect(page.getByTestId("coworkers-member-view")).toBeVisible();
    await page.getByTestId("perspective-tab-feed").click();
    await expect(timeline).toBeVisible();

    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).distanceFromBottom)
      .toBeLessThanOrEqual(2);
    await expect(page.getByTestId("feed-jump-bottom-btn")).toBeHidden();

    // 2. Sticky bottom on live incoming message while at bottom.
    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "helper-bee",
      to: "@lead-fox",
      kind: "message",
      body: makeTallBody("LIVE_STICKY_BOTTOM_MSG [cw-idle]", 5),
    });
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "LIVE_STICKY_BOTTOM_MSG" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).distanceFromBottom)
      .toBeLessThanOrEqual(2);

    // 3. Scroll up (> 100px from bottom): Latest button appears, new live message must NOT yank scrollTop,
    //    and clicking Latest returns to bottom.
    //    Dispatch a wheel event first so useRoomFeedScrollNavigation releases any 180ms
    //    programmatic-bottom-scroll lock left over from the preceding live-message stickiness.
    await timeline.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop = 100;
      el.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    await expect(page.getByTestId("feed-jump-bottom-btn")).toBeVisible();

    const scrollBeforeLiveMsg = await getTimelineScrollMetrics(timeline);
    expect(scrollBeforeLiveMsg.distanceFromBottom).toBeGreaterThan(200);

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@helper-bee",
      kind: "message",
      body: makeTallBody("LIVE_NO_YANK_MSG [cw-idle]", 5),
    });
    // With virtualization active, an off-screen message appended at the bottom
    // grows virtual scrollHeight without mounting off-screen DOM or yanking scrollTop.
    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).scrollHeight, {
        timeout: 15_000,
      })
      .toBeGreaterThan(scrollBeforeLiveMsg.scrollHeight);

    const scrollAfterLiveMsg = await getTimelineScrollMetrics(timeline);
    expect(Math.abs(scrollAfterLiveMsg.scrollTop - scrollBeforeLiveMsg.scrollTop)).toBeLessThanOrEqual(
      2,
    );
    expect(scrollAfterLiveMsg.distanceFromBottom).toBeGreaterThan(200);
    await expect(page.getByTestId("feed-jump-bottom-btn")).toBeVisible();

    // Click Latest -> smoothly scrolls back to bottom, mounts LIVE_NO_YANK_MSG, and hides Latest button.
    await page.getByTestId("feed-jump-bottom-btn").click();
    await expect(
      page
        .locator('article[data-testid^="workroom-message-"]')
        .filter({ hasText: "LIVE_NO_YANK_MSG" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).distanceFromBottom)
      .toBeLessThanOrEqual(2);
    await expect(page.getByTestId("feed-jump-bottom-btn")).toBeHidden();

    // Wait for coworkers to settle idle after live filler messages.
    await expect(rightRail.getByTestId("rail-member-lead-fox")).toContainText("idle", {
      timeout: 20_000,
    });
    await expect(rightRail.getByTestId("rail-member-helper-bee")).toContainText("idle", {
      timeout: 20_000,
    });

    // 4 & 5. @owner visual distinction + Prev/Next (@owner jump nav) under virtualization:
    //    metadata counter tracks all 3 @owner messages even when off-screen/unmounted,
    //    first click on prev from bottom jumps to #3 (3 / 3) without skipping, then
    //    cycles #2 -> #1 -> #3 and next #1 -> #2 while asserting visual distinction on each card.
    const ownerCard1 = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "OWNER_TARGET_1_LEAD" })
      .first();
    const ownerCard2 = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "OWNER_TARGET_2_MEMBER" })
      .first();
    const ownerCard3 = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "OWNER_TARGET_3_ESCALATION" })
      .first();

    const ownerSelfCard = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "TAIL_OWNER_SELF_3" })
      .first();
    await expect(ownerSelfCard).toBeVisible();
    await expect(ownerSelfCard).not.toHaveAttribute("data-addressed-to-owner", "true");

    const jumpNav = page.getByTestId("owner-jump-nav");
    const jumpCounter = page.getByTestId("owner-jump-counter");
    const prevBtn = page.getByTestId("owner-jump-prev");
    const nextBtn = page.getByTestId("owner-jump-next");

    await expect(jumpNav).toBeVisible();
    await expect(jumpCounter).toHaveText("– / 3");

    // Verify OWNER_TARGET_3_ESCALATION is strictly above the visible viewport (or unmounted) while at bottom.
    const isCard3AboveOrUnmounted = await page.evaluate(() => {
      const container = document.querySelector('[data-testid="room-feed-timeline"]');
      const cards = Array.from(
        document.querySelectorAll('article[data-testid^="workroom-message-"]'),
      );
      const card = cards.find((el) => el.textContent?.includes("OWNER_TARGET_3_ESCALATION"));
      if (!container) return false;
      if (!card) return true;
      return card.getBoundingClientRect().bottom <= container.getBoundingClientRect().top + 1;
    });
    expect(isCard3AboveOrUnmounted).toBe(true);

    // First click on ↑ from bottom MUST land on #3 (3 / 3), NOT skip to #2!
    await prevBtn.click();
    await expect(jumpCounter).toHaveText("3 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard3);
    await expect(ownerCard3).toHaveAttribute("data-addressed-to-owner", "true");
    await expect(ownerCard3.locator('[data-recipient="owner"]')).toBeVisible();
    const id3 = await ownerCard3.getAttribute("data-workroom-msg-id");
    expect(id3).toBeTruthy();
    await expect(ownerCard3.getByTestId(`lead-to-owner-badge-${id3}`)).toContainText("Lead → You");

    // Second click on ↑ -> #2 (2 / 3), tall (>viewport) non-Lead @owner card must align its TOP near viewport top!
    await prevBtn.click();
    await expect(jumpCounter).toHaveText("2 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard2);
    await expectCardTopAlignedInTimeline(timeline, ownerCard2);
    const tallTimelineBox = await timeline.boundingBox();
    const tallCardBox = await ownerCard2.boundingBox();
    expect(tallTimelineBox).not.toBeNull();
    expect(tallCardBox).not.toBeNull();
    expect(tallCardBox!.height).toBeGreaterThan(tallTimelineBox!.height);
    await expect(ownerCard2).toHaveAttribute("data-addressed-to-owner", "true");
    await expect(ownerCard2.locator('[data-recipient="owner"]')).toBeVisible();
    const id2 = await ownerCard2.getAttribute("data-workroom-msg-id");
    expect(id2).toBeTruthy();
    await expect(ownerCard2.getByTestId(`lead-to-owner-badge-${id2}`)).toHaveCount(0);

    // Third click on ↑ -> #1 (1 / 3), Lead @owner card + verify nearby internal/broadcast cards are NOT @owner.
    await prevBtn.click();
    await expect(jumpCounter).toHaveText("1 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard1);
    await expect(ownerCard1).toHaveAttribute("data-addressed-to-owner", "true");
    await expect(ownerCard1.locator('[data-recipient="owner"]')).toBeVisible();
    const id1 = await ownerCard1.getAttribute("data-workroom-msg-id");
    expect(id1).toBeTruthy();
    await expect(ownerCard1.getByTestId(`lead-to-owner-badge-${id1}`)).toContainText("Lead → You");

    const internalCard = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "INTERNAL_CHATTER_1" })
      .first();
    const broadcastCard = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "BROADCAST_ALL_1" })
      .first();
    await expect(internalCard).not.toHaveAttribute("data-addressed-to-owner", "true");
    await expect(broadcastCard).not.toHaveAttribute("data-addressed-to-owner", "true");

    // Fourth click on ↑ -> wrap around to #3 (3 / 3)
    await prevBtn.click();
    await expect(jumpCounter).toHaveText("3 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard3);

    // Click ↓ -> wrap forward to #1 (1 / 3)
    await nextBtn.click();
    await expect(jumpCounter).toHaveText("1 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard1);

    // Click ↓ -> advance to #2 (2 / 3) from above: tall card TOP must still land near viewport top.
    await nextBtn.click();
    await expect(jumpCounter).toHaveText("2 / 3");
    await expectCardVisibleInTimeline(timeline, ownerCard2);
    await expectCardTopAlignedInTimeline(timeline, ownerCard2);

    // 6. Quoted #ref jump from the bottom to tall message #2 must also land at the card's TOP, not middle.
    await page.getByTestId("feed-jump-bottom-btn").click();
    await expect
      .poll(async () => (await getTimelineScrollMetrics(timeline)).distanceFromBottom)
      .toBeLessThanOrEqual(2);

    postCoworkerMessageViaCLI(qaEnv, {
      roomId,
      coworkerId: "lead-fox",
      to: "@helper-bee",
      kind: "message",
      refMsgId: id2!,
      body: "TAIL_REF_TO_TALL_OWNER_CARD [cw-idle]",
    });
    const refCard = page
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "TAIL_REF_TO_TALL_OWNER_CARD" })
      .first();
    await expect(refCard).toBeVisible({ timeout: 15_000 });
    const refCardId = await refCard.getAttribute("data-workroom-msg-id");
    expect(refCardId).toBeTruthy();
    await refCard.getByTestId(`quoted-ref-${refCardId}`).click();
    await expectCardVisibleInTimeline(timeline, ownerCard2);
    await expectCardTopAlignedInTimeline(timeline, ownerCard2);
  });

  test("renders the last message in viewport with zero manual scrolling on cold load of a 54-message Workroom and preserves mid-scroll across keep-alive tab switch", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
    await expect(navBtn).toBeVisible();
    await navBtn.click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();

    await recruitCoworker(page, { id: "virt-lead", name: "Virt Lead", title: "Lead" });
    await recruitCoworker(page, { id: "virt-dev", name: "Virt Dev", title: "Dev" });

    const beforeRoomIds = listWorkroomTokenIds(qaEnv);

    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();
    await roomModal.getByLabel("Workroom Title").fill("Long Virtualized Room");
    await roomModal.getByLabel(/Goal/i).fill("Verify zero-blank initial paint for 50+ messages.");
    await roomModal.getByTestId("workroom-member-option-virt-lead").getByRole("button").first().click();
    await roomModal.getByTestId("workroom-member-option-virt-dev").getByRole("button").first().click();
    const leadBtn = roomModal
      .getByTestId("workroom-member-option-virt-lead")
      .getByRole("button", { name: /Lead/i });
    if (await leadBtn.isVisible().catch(() => false)) {
      if (((await leadBtn.textContent()) ?? "").trim() === "Set Lead") {
        await leadBtn.click();
      }
    }
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden();

    // Seed first owner message so room UDS token materializes.
    await sendOwnerFeedMessage(page, "@virt-lead LONG_ROOM_SEED_0 [cw-idle]");
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "LONG_ROOM_SEED_0" }),
    ).toBeVisible();

    let roomId = "";
    await expect
      .poll(() => {
        const after = listWorkroomTokenIds(qaEnv);
        for (const id of after) {
          if (!beforeRoomIds.has(id)) {
            roomId = id;
            return id;
          }
        }
        return "";
      })
      .not.toBe("");

    // Seed 54 messages via coworker CLI (all idle-tagged so fake-acp finishes cleanly without runaway turns).
    // Include an @owner message every 15 messages or post as alternating coworkers with [cw-idle].
    for (let i = 1; i <= 54; i++) {
      postCoworkerMessageViaCLI(qaEnv, {
        roomId,
        coworkerId: i % 2 === 1 ? "virt-lead" : "virt-dev",
        to: "@owner",
        kind: "message",
        body: makeTallBody(`LONG_ROOM_MSG_${i}`, 5),
      });
    }

    // Cold browser reload -> open Coworkers -> open Long Virtualized Room -> ZERO manual scroll!
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();
    await page.getByRole("button", { name: /Long Virtualized Room/i }).first().click();

    const timeline = page.getByTestId("room-feed-timeline");
    await expect(timeline).toBeVisible();

    // ZERO manual scrolling: the 54th message card must be immediately visible in the viewport!
    const lastCard = timeline
      .locator('article[data-testid^="workroom-message-"]')
      .filter({ hasText: "LONG_ROOM_MSG_54" })
      .first();
    await expect(lastCard).toBeVisible({ timeout: 20_000 });
    await expectCardVisibleInTimeline(timeline, lastCard);

    const coldMetrics = await getTimelineScrollMetrics(timeline);
    expect(coldMetrics.scrollHeight - coldMetrics.clientHeight).toBeGreaterThan(2000);
    expect(coldMetrics.distanceFromBottom).toBeLessThanOrEqual(4);

    // Scroll mid-history (2600px), wait for above-viewport overscan ResizeObserver measurements
    // & anchor compensation to fully settle via rAF polling, then switch to Inbox and back.
    const scrolledAtMs = Date.now();
    await timeline.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop = 2600;
      el.dispatchEvent(new Event("scroll", { bubbles: false }));
    });

    const sampleRoomViewport = () =>
      timeline.evaluate(
        (el) =>
          new Promise<{
            settled: boolean;
            scrollTop: number;
            scrollHeight: number;
            distanceFromBottom: number;
            anchorMsgId: string | null;
            visibleMsgIds: string[];
          }>((resolve) => {
            const read = () => {
              const cRect = el.getBoundingClientRect();
              const visibleMsgIds = Array.from(
                el.querySelectorAll('article[data-testid^="workroom-message-"]'),
              )
                .filter((card) => {
                  const r = card.getBoundingClientRect();
                  return r.bottom > cRect.top + 8 && r.top < cRect.bottom - 8;
                })
                .map((card) => card.getAttribute("data-workroom-msg-id") ?? "")
                .filter(Boolean);
              return {
                scrollTop: Math.round(el.scrollTop),
                scrollHeight: Math.round(el.scrollHeight),
                distanceFromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
                anchorMsgId: visibleMsgIds[0] ?? null,
                visibleMsgIds,
              };
            };
            const first = read();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const second = read();
                resolve({
                  settled:
                    second.visibleMsgIds.length > 0 &&
                    second.anchorMsgId !== null &&
                    second.anchorMsgId === first.anchorMsgId &&
                    Math.abs(second.scrollTop - first.scrollTop) <= 1 &&
                    Math.abs(second.scrollHeight - first.scrollHeight) <= 1,
                  ...second,
                });
              });
            });
          }),
      );

    let beforeHide = await sampleRoomViewport();
    await expect
      .poll(async () => {
        beforeHide = await sampleRoomViewport();
        // Allow TanStack Virtual's WebKit wheel-hold timer (150ms) to flush before capturing baseline.
        return Date.now() - scrolledAtMs >= 220 && beforeHide.settled;
      })
      .toBe(true);
    expect(beforeHide.anchorMsgId).not.toBeNull();
    expect(beforeHide.scrollTop).toBeGreaterThan(500);
    expect(beforeHide.distanceFromBottom).toBeGreaterThan(500);

    await page.getByRole("button", { name: "Inbox" }).first().click();
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(timeline).toBeVisible();

    // ZERO manual scroll: the exact same visual anchor card must remain visible in viewport
    // with zero blank paint, zero drift, and zero yank to bottom!
    let restored = await sampleRoomViewport();
    await expect
      .poll(async () => {
        restored = await sampleRoomViewport();
        return restored.settled && restored.visibleMsgIds.includes(beforeHide.anchorMsgId!);
      })
      .toBe(true);

    expect(Math.abs(restored.scrollTop - beforeHide.scrollTop)).toBeLessThanOrEqual(80);
    expect(restored.scrollTop).toBeGreaterThan(500);
    expect(restored.distanceFromBottom).toBeGreaterThan(500);
  });
});
