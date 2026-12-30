import fs from "node:fs";
import path from "node:path";
import {
  createAgySession,
  expect,
  loginAndUnlock,
  sendChatTurn,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

function listAgySessionDirs(agyBrainDir: string): Set<string> {
  if (!fs.existsSync(agyBrainDir)) return new Set();
  return new Set(
    fs
      .readdirSync(agyBrainDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name),
  );
}

function appendTurnsToAgyTranscript(
  transcriptPath: string,
  repoDir: string,
  turns: number,
): void {
  const baseMs = Date.now() - turns * 100;
  const lines: string[] = [];
  for (let i = 1; i <= turns; i++) {
    const prompt = [
      `LONG_SESSION_PROMPT_${i}: verify virtualizer cold load paint`,
      `- prompt detail line A for turn ${i}`,
      `- prompt detail line B for turn ${i}`,
    ].join("\n");
    const reply = [
      `LONG_SESSION_REPLY_${i}: verified reply body`,
      `- assistant paragraph 1 for turn ${i}`,
      `- assistant paragraph 2 for turn ${i}`,
      `- assistant paragraph 3 for turn ${i}`,
      `- assistant paragraph 4 for turn ${i}`,
    ].join("\n");
    lines.push(
      JSON.stringify({
        step_index: 100 + (i - 1) * 2,
        type: "USER_INPUT",
        cwd: repoDir,
        project_path: repoDir,
        content: prompt,
        created_at: new Date(baseMs + i * 50).toISOString(),
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: 100 + (i - 1) * 2 + 1,
        type: "PLANNER_RESPONSE",
        cwd: repoDir,
        project_path: repoDir,
        content: reply,
        created_at: new Date(baseMs + i * 50 + 25).toISOString(),
      }),
    );
  }
  fs.appendFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
}

test.describe("Suite 2: Session Chat, Streaming, Content-Only Sync & Inbox", () => {
  test("streams multi-turn replies, hides reasoning/tool blocks, and updates Inbox unread state cleanly", async ({
    page,
    qaEnv,
  }) => {
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const turn1 = "CHAT_SYNC_TURN_1 [delay:25]";
    await createAgySession(page, qaEnv.repoDir, turn1);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${turn1}`)).toBeVisible();
    await waitForTurnIdle(page);

    // Content-Only Sync: hidden thought/system/tool strings must never surface in UI.
    const bodyAfterTurn1 = await page.locator("body").innerText();
    expect(bodyAfterTurn1).not.toContain("FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK");
    expect(bodyAfterTurn1).not.toContain("FAKE_SYSTEM_MESSAGE_MUST_NOT_LEAK");
    expect(bodyAfterTurn1).not.toContain("FAKE_TOOL_STDOUT_MUST_NOT_LEAK");

    // Trigger a delayed second turn and immediately navigate away to Inbox so the reply arrives in background.
    const turn2 = "CHAT_SYNC_BG_TURN_2 [delay:700]";
    await sendChatTurn(page, turn2);
    await page.getByRole("button", { name: "Inbox" }).first().click();
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

    // Wait for background turn to finish and appear in Inbox or Workspace, then re-open session.
    const expandBtn = page.getByRole("button", { name: "Expand demo-repo" });
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click();
    }
    await page.getByText(turn1).first().click();

    await expect(page.getByText(`FAKE_ACP_REPLY: ${turn2}`)).toBeVisible();
    await waitForTurnIdle(page);

    // Full browser reload must restore both turns with zero leaked internal content.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click();
    }
    await page.getByText(turn1).first().click();

    await expect(page.getByText(`FAKE_ACP_REPLY: ${turn1}`)).toBeVisible();
    await expect(page.getByText(`FAKE_ACP_REPLY: ${turn2}`)).toBeVisible();

    const reloadedBody = await page.locator("body").innerText();
    expect(reloadedBody).not.toContain("FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK");
    expect(reloadedBody).not.toContain("FAKE_SYSTEM_MESSAGE_MUST_NOT_LEAK");
    expect(reloadedBody).not.toContain("FAKE_TOOL_STDOUT_MUST_NOT_LEAK");
  });

  test("renders the last message in viewport with zero manual scrolling on cold load of a 60-message session and after keep-alive tab switch", async ({
    page,
    qaEnv,
  }) => {
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const beforeDirs = listAgySessionDirs(qaEnv.agyBrainDir);
    const seedTurn = "LONG_SESSION_SEED_0 [delay:20]";
    await createAgySession(page, qaEnv.repoDir, seedTurn);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${seedTurn}`)).toBeVisible();
    await waitForTurnIdle(page);

    // Locate the newly created agy session's real transcript.jsonl and append 30 turns (60 messages).
    let transcriptPath = "";
    await expect
      .poll(() => {
        for (const dir of listAgySessionDirs(qaEnv.agyBrainDir)) {
          if (beforeDirs.has(dir)) continue;
          const candidate = path.join(
            qaEnv.agyBrainDir,
            dir,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          if (fs.existsSync(candidate)) {
            transcriptPath = candidate;
            return candidate;
          }
        }
        return "";
      })
      .not.toBe("");

    appendTurnsToAgyTranscript(transcriptPath, qaEnv.repoDir, 30);

    // Full browser reload -> open the 62-message session cold -> ZERO manual scroll!
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
    ).toBeVisible();

    const expandBtn = page.getByRole("button", { name: "Expand demo-repo" });
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click();
    }
    const sessionRow = page.getByText(seedTurn).first();
    await expect(sessionRow).toBeVisible({ timeout: 20_000 });
    await sessionRow.click();

    const timeline = page.getByTestId("session-message-timeline").first();
    await expect(timeline).toBeVisible();

    // ZERO manual scroll: the last message (LONG_SESSION_REPLY_30) must be immediately painted
    // and visibly overlapping the timeline viewport (no blank white paint!).
    const lastReply = timeline.getByText("LONG_SESSION_REPLY_30", { exact: false }).first();
    await expect(lastReply).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(async () => {
        const cBox = await timeline.boundingBox();
        const mBox = await lastReply.boundingBox();
        if (!cBox || !mBox) return false;
        const overlap =
          Math.min(cBox.y + cBox.height, mBox.y + mBox.height) - Math.max(cBox.y, mBox.y);
        return overlap >= 20;
      })
      .toBe(true);

    const coldMetrics = await timeline.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
    }));
    expect(coldMetrics.scrollHeight - coldMetrics.clientHeight).toBeGreaterThan(2000);
    expect(coldMetrics.distanceFromBottom).toBeLessThanOrEqual(4);

    // Keep-alive tab switch while scrolled mid-history: scroll to ~2800px, wait for
    // above-viewport overscan ResizeObserver measurements & scroll anchor compensation
    // to fully settle via rAF polling, then switch to Inbox and back -> ZERO manual
    // scroll must keep the exact same visual anchor message visible at the same scrollTop.
    const scrolledAtMs = Date.now();
    await timeline.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      el.scrollTop = 2800;
      el.dispatchEvent(new Event("scroll", { bubbles: false }));
    });

    const sampleSessionViewport = () =>
      timeline.evaluate(
        (el) =>
          new Promise<{
            settled: boolean;
            scrollTop: number;
            scrollHeight: number;
            distanceFromBottom: number;
            anchorIndex: string | null;
            visibleIndices: string[];
          }>((resolve) => {
            const read = () => {
              const cRect = el.getBoundingClientRect();
              const visibleIndices = Array.from(el.querySelectorAll("[data-index]"))
                .filter((item) => {
                  const r = item.getBoundingClientRect();
                  return r.bottom > cRect.top + 8 && r.top < cRect.bottom - 8;
                })
                .map((item) => item.getAttribute("data-index") ?? "")
                .filter(Boolean);
              return {
                scrollTop: Math.round(el.scrollTop),
                scrollHeight: Math.round(el.scrollHeight),
                distanceFromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
                anchorIndex: visibleIndices[0] ?? null,
                visibleIndices,
              };
            };
            const first = read();
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const second = read();
                resolve({
                  settled:
                    second.visibleIndices.length > 0 &&
                    second.anchorIndex !== null &&
                    second.anchorIndex === first.anchorIndex &&
                    Math.abs(second.scrollTop - first.scrollTop) <= 1 &&
                    Math.abs(second.scrollHeight - first.scrollHeight) <= 1,
                  ...second,
                });
              });
            });
          }),
      );

    let beforeHide = await sampleSessionViewport();
    await expect
      .poll(async () => {
        beforeHide = await sampleSessionViewport();
        // Allow TanStack Virtual's WebKit wheel-hold timer (150ms) to flush before capturing baseline.
        return Date.now() - scrolledAtMs >= 220 && beforeHide.settled;
      })
      .toBe(true);
    expect(beforeHide.anchorIndex).not.toBeNull();
    expect(beforeHide.scrollTop).toBeGreaterThan(500);
    expect(beforeHide.distanceFromBottom).toBeGreaterThan(500);

    // Hide session tab by switching to Inbox, then switch back to the keep-alive session tab.
    await page.getByRole("button", { name: "Inbox" }).first().click();
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await page.getByText(seedTurn).first().click();
    await expect(timeline).toBeVisible();

    // Zero manual scroll after returning to keep-alive tab: the exact same visual anchor
    // message must remain visible in the viewport (no blank paint, no drift, no yank to bottom).
    let restored = await sampleSessionViewport();
    await expect
      .poll(async () => {
        restored = await sampleSessionViewport();
        return restored.settled && restored.visibleIndices.includes(beforeHide.anchorIndex!);
      })
      .toBe(true);

    expect(Math.abs(restored.scrollTop - beforeHide.scrollTop)).toBeLessThanOrEqual(80);
    expect(restored.scrollTop).toBeGreaterThan(500);
    expect(restored.distanceFromBottom).toBeGreaterThan(500);
  });
});
