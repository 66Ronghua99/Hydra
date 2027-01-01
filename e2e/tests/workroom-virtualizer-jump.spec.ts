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

/**
 * Produces a realistic ~2200-2800px Markdown audit report so the virtualizer
 * encounters extreme height variance (44px short lines interleaved with 2500px
 * multi-section reports).
 */
function makeMegaMarkdownReport(tag: string, sections: number = 14): string {
  const parts: string[] = [
    `## ${tag}`,
    "",
    "| Check | Target | Result | Notes |",
    "| --- | --- | --- | --- |",
    `| Virtualizer | \`${tag}\` | PASS | Extreme variable-height report |`,
    `| WebKit Paint | \`WKWebView\` | VERIFY | Must never render blank viewport |`,
    "",
  ];
  for (let s = 1; s <= sections; s++) {
    parts.push(`### Section ${s} — ${tag}`);
    parts.push(
      `- Finding ${s}.1: Verifying virtualizer measurement stability across large height deltas for **${tag}**.`,
    );
    parts.push(
      `- Finding ${s}.2: Ensuring \`scrollToIndex\` and \`scrollToEnd\` never conflict with \`shouldAdjustScrollPositionOnItemSizeChange\`.`,
    );
    parts.push("```ts");
    parts.push(`const report_${s} = { tag: "${tag}", section: ${s}, ok: true };`);
    parts.push(`console.log(report_${s}.tag, report_${s}.section);`);
    parts.push("```");
    parts.push("");
  }
  return parts.join("\n");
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

interface ViewportPaintSnapshot {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  distanceFromBottom: number;
  mountedCardCount: number;
  visibleCardCount: number;
  visibleTexts: string[];
}

async function readViewportPaintSnapshot(timeline: Locator): Promise<ViewportPaintSnapshot> {
  return timeline.evaluate((el) => {
    const cRect = el.getBoundingClientRect();
    const cards = Array.from(el.querySelectorAll('article[data-testid^="workroom-message-"]'));
    const visibleTexts: string[] = [];
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      const overlapTop = Math.max(cRect.top, r.top);
      const overlapBottom = Math.min(cRect.bottom, r.bottom);
      if (overlapBottom - overlapTop >= Math.min(24, r.height * 0.5) && r.width > 0 && r.height > 0) {
        visibleTexts.push((card.textContent ?? "").slice(0, 120));
      }
    }
    return {
      scrollTop: Math.round(el.scrollTop),
      scrollHeight: Math.round(el.scrollHeight),
      clientHeight: Math.round(el.clientHeight),
      distanceFromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
      mountedCardCount: cards.length,
      visibleCardCount: visibleTexts.length,
      visibleTexts,
    };
  });
}

async function waitTwoAnimationFrames(timeline: Locator): Promise<void> {
  await timeline.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      }),
  );
}

interface FrameAuditResult {
  blankFrames: number;
  totalFrames: number;
  minVisibleCards: number;
  maxScrollHeight: number;
  minScrollTop: number;
  maxScrollTop: number;
  samples: Array<{ f: number; top: number; h: number; mounted: number; vis: number }>;
}

async function startFrameBlankAudit(timeline: Locator): Promise<void> {
  await timeline.evaluate((el) => {
    const win = window as unknown as Record<string, unknown>;
    const state = {
      running: true,
      blankFrames: 0,
      totalFrames: 0,
      minVisibleCards: Number.POSITIVE_INFINITY,
      maxScrollHeight: 0,
      minScrollTop: Number.POSITIVE_INFINITY,
      maxScrollTop: 0,
      samples: [] as Array<{ f: number; top: number; h: number; mounted: number; vis: number }>,
    };
    win.__hydraFrameAudit = state;
    const tick = () => {
      if (!state.running) return;
      state.totalFrames++;
      const cRect = el.getBoundingClientRect();
      const cards = Array.from(el.querySelectorAll('article[data-testid^="workroom-message-"]'));
      let vis = 0;
      for (const card of cards) {
        const r = card.getBoundingClientRect();
        const overlap = Math.min(cRect.bottom, r.bottom) - Math.max(cRect.top, r.top);
        if (overlap >= Math.min(24, r.height * 0.5) && r.width > 0 && r.height > 0) {
          vis++;
        }
      }
      if (vis === 0) {
        state.blankFrames++;
        if (state.samples.length < 15) {
          state.samples.push({
            f: state.totalFrames,
            top: Math.round(el.scrollTop),
            h: Math.round(el.scrollHeight),
            mounted: cards.length,
            vis,
          });
        }
      }
      if (vis < state.minVisibleCards) state.minVisibleCards = vis;
      if (el.scrollHeight > state.maxScrollHeight) state.maxScrollHeight = Math.round(el.scrollHeight);
      if (el.scrollTop < state.minScrollTop) state.minScrollTop = Math.round(el.scrollTop);
      if (el.scrollTop > state.maxScrollTop) state.maxScrollTop = Math.round(el.scrollTop);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function stopFrameBlankAudit(timeline: Locator): Promise<FrameAuditResult> {
  return timeline.evaluate(() => {
    const win = window as unknown as Record<string, unknown>;
    const state = win.__hydraFrameAudit as FrameAuditResult & { running: boolean };
    state.running = false;
    return {
      blankFrames: state.blankFrames,
      totalFrames: state.totalFrames,
      minVisibleCards: state.minVisibleCards,
      maxScrollHeight: state.maxScrollHeight,
      minScrollTop: state.minScrollTop,
      maxScrollTop: state.maxScrollTop,
      samples: state.samples,
    };
  });
}

async function assertViewportNotBlank(
  timeline: Locator,
  label: string,
  expectedText?: string,
): Promise<ViewportPaintSnapshot> {
  // Poll until animation/layout settles, then verify real DOM intersection over two extra frames
  // so a transient paint followed by a blank-paint snap-away also fails!
  let snap = await readViewportPaintSnapshot(timeline);
  await expect
    .poll(
      async () => {
        snap = await readViewportPaintSnapshot(timeline);
        if (snap.visibleCardCount < 1) return `blank(${label}):mounted=${snap.mountedCardCount},top=${snap.scrollTop},h=${snap.scrollHeight}`;
        if (expectedText && !snap.visibleTexts.some((t) => t.includes(expectedText))) {
          return `missing(${label}:${expectedText}):visible=${snap.visibleTexts.join(" | ")}`;
        }
        return "ok";
      },
      { timeout: 10_000 },
    )
    .toBe("ok");

  await waitTwoAnimationFrames(timeline);
  const settled = await readViewportPaintSnapshot(timeline);
  expect(
    settled.visibleCardCount,
    `${label}: viewport went blank after settling (scrollTop=${settled.scrollTop}, scrollHeight=${settled.scrollHeight}, mounted=${settled.mountedCardCount})`,
  ).toBeGreaterThanOrEqual(1);
  if (expectedText) {
    expect(
      settled.visibleTexts.some((t) => t.includes(expectedText)),
      `${label}: expected "${expectedText}" to stay intersecting viewport after settling`,
    ).toBe(true);
  }
  return settled;
}

async function assertNoCardOverlapInTimeline(
  timeline: Locator,
  label: string,
): Promise<{ checkedCards: number; visibleCards: number }> {
  await waitTwoAnimationFrames(timeline);
  const res = await timeline.evaluate((el) => {
    const cRect = el.getBoundingClientRect();
    const cards = Array.from(el.querySelectorAll('article[data-testid^="workroom-message-"]'))
      .map((card) => {
        const r = card.getBoundingClientRect();
        return {
          id: card.getAttribute("data-workroom-msg-id") ?? "",
          top: r.top,
          bottom: r.bottom,
          height: r.height,
          width: r.width,
        };
      })
      .filter((c) => c.width > 0 && c.height > 0)
      .sort((a, b) => a.top - b.top);

    const overlaps: Array<{ prevId: string; prevBottom: number; nextId: string; nextTop: number }> =
      [];
    for (let i = 1; i < cards.length; i++) {
      const prev = cards[i - 1]!;
      const next = cards[i]!;
      if (prev.bottom > next.top + 1) {
        overlaps.push({
          prevId: prev.id,
          prevBottom: Math.round(prev.bottom),
          nextId: next.id,
          nextTop: Math.round(next.top),
        });
      }
    }

    const visibleCards = cards.filter(
      (c) => Math.min(cRect.bottom, c.bottom) - Math.max(cRect.top, c.top) >= Math.min(24, c.height * 0.5),
    ).length;

    return {
      checkedCards: cards.length,
      visibleCards,
      overlaps,
    };
  });

  expect(
    res.visibleCards,
    `${label}: viewport went blank after resize (checkedCards=${res.checkedCards})`,
  ).toBeGreaterThanOrEqual(1);
  expect(
    res.overlaps,
    `${label}: detected overlapping cards after resize: ${JSON.stringify(res.overlaps)}`,
  ).toEqual([]);
  return { checkedCards: res.checkedCards, visibleCards: res.visibleCards };
}

test.describe("Workroom Virtualizer Jump & Latest Blank-Paint Stress Regression", () => {
  test("never paints a blank viewport across 125 drastically variable-height messages during rapid @owner prev/next, Latest, and manual scroll + jump cycles", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(180_000);

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const navBtn = page.getByRole("button", { name: /Coworkers/i }).first();
    await expect(navBtn).toBeVisible();
    await navBtn.click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();

    await recruitCoworker(page, { id: "vjump-lead", name: "VJump Lead", title: "Lead" });
    await recruitCoworker(page, { id: "vjump-dev", name: "VJump Dev", title: "Dev" });

    const beforeRoomIds = listWorkroomTokenIds(qaEnv);

    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const roomModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(roomModal).toBeVisible();
    await roomModal.getByLabel("Workroom Title").fill("Mega Variable Height Room");
    await roomModal
      .getByLabel(/Goal/i)
      .fill("Reproduce and prevent blank viewport on @owner prev/next and Latest jumps.");
    await roomModal.getByTestId("workroom-member-option-vjump-lead").getByRole("button").first().click();
    await roomModal.getByTestId("workroom-member-option-vjump-dev").getByRole("button").first().click();
    const leadBtn = roomModal
      .getByTestId("workroom-member-option-vjump-lead")
      .getByRole("button", { name: /Lead/i });
    if (await leadBtn.isVisible().catch(() => false)) {
      if (((await leadBtn.textContent()) ?? "").trim() === "Set Lead") {
        await leadBtn.click();
      }
    }
    await roomModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(roomModal).toBeHidden();

    // Seed first owner message so room UDS token materializes.
    const input = page.getByLabel("Workroom message input");
    await expect(input).toBeVisible();
    await input.fill("@vjump-lead MEGA_SEED_0 [cw-idle]");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      page.locator('article[data-testid^="workroom-message-"]').filter({ hasText: "MEGA_SEED_0" }),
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

    // Wait for the seed turn to finish and explicitly pause the workroom BEFORE seeding
    // 124 messages so zero background mock-ACP turns or auto-escalations can fire on slow CI.
    const rightRail = page.getByTestId("workrooms-right-rail");
    await expect(rightRail.getByTestId("rail-member-vjump-lead")).toContainText("idle", {
      timeout: 20_000,
    });
    const pauseBtn = page.getByTestId("workroom-pause-btn");
    await expect(pauseBtn).toBeVisible();
    await pauseBtn.click();
    const pauseDialog = page.getByRole("dialog");
    await expect(pauseDialog).toBeVisible();
    await pauseDialog.getByRole("button", { name: /Pause/i }).click();
    await expect(pauseDialog).toBeHidden();
    await expect(pauseBtn).toBeHidden();
    await expect(rightRail.getByTestId("rail-member-vjump-lead")).toContainText("idle", {
      timeout: 15_000,
    });
    await expect(rightRail.getByTestId("rail-member-vjump-dev")).toContainText("idle", {
      timeout: 15_000,
    });

    // Seed 124 messages with drastic height variance while paused:
    // - Short 1-line notices (~44-80px)
    // - Huge multi-section Markdown reports (~2200-2800px) every 4th message
    // - 8 @owner targets distributed across the entire 125-message timeline (some short, some huge)
    const ownerIndices = new Set([6, 20, 38, 56, 74, 92, 108, 118]);
    let ownerSeq = 0;
    for (let i = 1; i <= 124; i++) {
      const isOwnerTarget = ownerIndices.has(i);
      const isMegaReport = i % 4 === 0 || (isOwnerTarget && i % 2 === 0);
      const coworkerId = i % 2 === 1 ? "vjump-lead" : "vjump-dev";
      if (isOwnerTarget) {
        ownerSeq += 1;
        const tag = `MEGA_OWNER_TARGET_${ownerSeq}`;
        postCoworkerMessageViaCLI(qaEnv, {
          roomId,
          coworkerId,
          to: "@owner",
          kind: ownerSeq % 3 === 0 ? "escalation" : "message",
          body: isMegaReport ? makeMegaMarkdownReport(tag, 12) : `${tag}: short status ping`,
        });
      } else {
        const tag = `MEGA_FILLER_${i}`;
        postCoworkerMessageViaCLI(qaEnv, {
          roomId,
          coworkerId,
          to: coworkerId === "vjump-lead" ? "@vjump-dev" : "@vjump-lead",
          kind: "message",
          body: isMegaReport
            ? `${makeMegaMarkdownReport(tag, 14)}\n\n[cw-idle]`
            : `${tag} quick ack [cw-idle]`,
        });
      }
    }

    // Cold reload into the heavy 125-message room.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Coworkers/i }).first().click();
    await expect(page.getByTestId("coworkers-view")).toBeVisible();
    await page.getByRole("button", { name: /Mega Variable Height Room/i }).first().click();

    const timeline = page.getByTestId("room-feed-timeline");
    await expect(timeline).toBeVisible();

    // Switch to All filter so all 125 drastically variable-height messages (including MEGA_FILLER_*) render.
    await page.getByTestId("room-feed-filter-all").click();

    // Wait for initial cold load (latest 80 messages + Load older messages button).
    await assertViewportNotBlank(timeline, "cold-load-bottom", "MEGA_FILLER_124");

    // Load older messages so all 125 drastically variable-height messages are in the virtualized list.
    const loadOlderBtn = timeline.getByRole("button", { name: /Load older/i });
    if (await loadOlderBtn.isVisible().catch(() => false)) {
      await loadOlderBtn.click();
      await expect(page.getByTestId("owner-jump-counter")).toContainText("/ 8", {
        timeout: 15_000,
      });
    }

    // Return to bottom first.
    const jumpBottomBtn = page.getByTestId("feed-jump-bottom-btn");
    if (await jumpBottomBtn.isVisible().catch(() => false)) {
      await jumpBottomBtn.click();
      await assertViewportNotBlank(timeline, "after-load-older-jump-bottom", "MEGA_FILLER_124");
    }

    const prevBtn = page.getByTestId("owner-jump-prev");
    const nextBtn = page.getByTestId("owner-jump-next");
    const jumpCounter = page.getByTestId("owner-jump-counter");
    await expect(prevBtn).toBeVisible();

    await startFrameBlankAudit(timeline);

    // 1. Walk backwards through ALL 8 @owner targets across huge unmeasured height jumps!
    for (let step = 8; step >= 1; step--) {
      await prevBtn.click();
      await expect(jumpCounter).toHaveText(`${step} / 8`);
      await assertViewportNotBlank(timeline, `owner-prev-to-${step}`, `MEGA_OWNER_TARGET_${step}`);
    }

    // 2. From target #1 near top of the 125-message timeline, click "Latest" across ~120 cards!
    await expect(jumpBottomBtn).toBeVisible();
    await jumpBottomBtn.click();
    const afterLatestFromTop = await assertViewportNotBlank(
      timeline,
      "latest-from-top",
      "MEGA_FILLER_124",
    );
    expect(afterLatestFromTop.distanceFromBottom).toBeLessThanOrEqual(8);

    // 3. Rapid-fire @owner ^ clicks (4 clicks in rapid succession without waiting for settle),
    //    then verify viewport settles on target #5 with zero blank paint!
    await prevBtn.click();
    await prevBtn.click();
    await prevBtn.click();
    await prevBtn.click();
    await expect(jumpCounter).toHaveText("5 / 8");
    await assertViewportNotBlank(timeline, "rapid-prev-4x", "MEGA_OWNER_TARGET_5");

    // 4. Rapid-fire @owner v clicks -> target #8, then manual wheel scroll into unmeasured region,
    //    then immediate @owner ^ and Latest jumps!
    await nextBtn.click();
    await nextBtn.click();
    await nextBtn.click();
    await expect(jumpCounter).toHaveText("8 / 8");
    await assertViewportNotBlank(timeline, "rapid-next-3x", "MEGA_OWNER_TARGET_8");

    // Use real browser mouse.wheel on the timeline (exercises WebKit wheel hold timer & momentum)
    // followed immediately by @owner ^ and Latest!
    const box = await timeline.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.wheel(0, -1800);
    await assertViewportNotBlank(timeline, "real-mouse-wheel-up");

    await prevBtn.click();
    await assertViewportNotBlank(timeline, "owner-prev-after-wheel");

    await expect(jumpBottomBtn).toBeVisible();
    await jumpBottomBtn.click();
    const finalBottom = await assertViewportNotBlank(
      timeline,
      "final-latest-after-wheel",
      "MEGA_FILLER_124",
    );
    expect(finalBottom.distanceFromBottom).toBeLessThanOrEqual(8);

    const audit = await stopFrameBlankAudit(timeline);
    expect(audit.blankFrames, `Detected blank frames: ${JSON.stringify(audit)}`).toBe(0);

    // 5. Window resize / maximize overlap & blank-paint regression (#3497 / #3499):
    //    Resize medium desktop (1080x720, >= 1024px workbench breakpoint) -> jump to mid-history
    //    -> maximize (1680x960) -> shrink back (1080x720), verifying zero card overlap
    //    (`prev.bottom <= next.top + 1`) and non-blank viewport after each resize.
    await page.setViewportSize({ width: 1080, height: 720 });
    await prevBtn.click();
    await assertViewportNotBlank(timeline, "resize-baseline-1080x720");
    await assertNoCardOverlapInTimeline(timeline, "resize-baseline-1080x720");

    await page.setViewportSize({ width: 1680, height: 960 });
    await assertViewportNotBlank(timeline, "resize-maximize-1680x960");
    await assertNoCardOverlapInTimeline(timeline, "resize-maximize-1680x960");

    // Also verify shrinking back (text wraps taller -> classic absolute-position overlap trigger)
    await page.setViewportSize({ width: 1080, height: 720 });
    await assertViewportNotBlank(timeline, "resize-shrink-1080x720");
    await assertNoCardOverlapInTimeline(timeline, "resize-shrink-1080x720");

    // Restore default viewport and verify Latest jump still converges cleanly after resizes.
    await page.setViewportSize({ width: 1440, height: 900 });
    await waitTwoAnimationFrames(timeline);
    if (await jumpBottomBtn.isVisible().catch(() => false)) {
      await jumpBottomBtn.click();
    }
    const afterResizeBottom = await assertViewportNotBlank(
      timeline,
      "post-resize-latest",
      "MEGA_FILLER_124",
    );
    expect(afterResizeBottom.distanceFromBottom).toBeLessThanOrEqual(8);
    await assertNoCardOverlapInTimeline(timeline, "post-resize-latest");
  });
});
