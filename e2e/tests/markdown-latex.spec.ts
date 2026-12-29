import {
  createAgySession,
  expect,
  loginAndUnlock,
  sendChatTurn,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

test.describe("Suite: Markdown LaTeX Math Rendering & Lazy Loading", () => {
  test("lazy-loads KaTeX on demand, renders inline/display formulas, preserves currency/code, and survives reload", async ({
    page,
    qaEnv,
  }) => {
    const katexRequests: string[] = [];
    const onRequest = (req: { url(): string }) => {
      const url = req.url();
      if (/katexLoader|katex(?:-vendor)?-|KaTeX_/i.test(url)) {
        katexRequests.push(url);
      }
    };
    page.on("request", onRequest);

    try {
      await loginAndUnlock(page, qaEnv);
      await setMachineMode(page, "control");

      // 1. Plain session with currency, shell vars, and inline code must NOT trigger KaTeX loading.
      const plainPrompt =
        "LATEX_LAZY_PLAIN: Costs $5 and $10, shell $HOME/$USER, inline `$x + y$`.";
      await createAgySession(page, qaEnv.repoDir, plainPrompt);
      await expect(page.getByText("FAKE_ACP_REPLY: LATEX_LAZY_PLAIN:")).toBeVisible();
      await waitForTurnIdle(page);

      expect(katexRequests).toEqual([]);
      await expect(page.locator(".katex")).toHaveCount(0);
      await expect(page.getByText("Costs $5 and $10, shell $HOME/$USER").first()).toBeVisible();
      await expect(page.locator("code", { hasText: "$x + y$" }).first()).toBeVisible();

      // 2. Send a turn containing inline & display LaTeX, currency, code blocks, and malformed TeX.
      const mathPrompt = [
        "LATEX_MATH_TURN:",
        "Inline dollar $E = mc^2$ and inline paren \\(\\alpha + \\beta = \\gamma\\).",
        "",
        "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$",
        "",
        "\\[\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\\]",
        "",
        "Price $5 and $10, inline code `$a + b$`, invalid $$\\frac{1}{$$.",
        "",
        "```math",
        "RAW_FENCED_MATH_BLOCK",
        "```",
      ].join("\n");

      await sendChatTurn(page, mathPrompt);
      await expect(page.getByText("FAKE_ACP_REPLY: LATEX_MATH_TURN:")).toBeVisible();
      await waitForTurnIdle(page);

      // KaTeX JS & CSS chunks must now have been loaded on demand.
      await expect
        .poll(() => katexRequests.some((u) => /katexLoader-.*\.js/i.test(u)))
        .toBe(true);
      await expect
        .poll(() => katexRequests.some((u) => /katex(?:-vendor)?-.*\.js/i.test(u)))
        .toBe(true);
      await expect
        .poll(() => katexRequests.some((u) => /(?:katexLoader|katex-vendor)-.*\.css/i.test(u)))
        .toBe(true);

      // Both user bubble and assistant reply render inline and display math via KaTeX.
      const inlineMaths = page.locator('[data-testid="math-inline"] .katex');
      const displayMaths = page.locator('[data-testid="math-display"] .katex-display');
      const errorMaths = page.locator('[data-testid="math-display"] .katex-error');
      await expect(inlineMaths.first()).toBeVisible();
      await expect(displayMaths.first()).toBeVisible();
      await expect(errorMaths.first()).toBeVisible();
      // 2 inline expressions ($E=mc^2$, \(\alpha+\beta=\gamma\)) x 2 messages (user + reply) = 4.
      expect(await inlineMaths.count()).toBeGreaterThanOrEqual(4);
      // 2 valid display expressions (integral, sum) x 2 messages = 4.
      expect(await displayMaths.count()).toBeGreaterThanOrEqual(4);
      // 1 malformed display expression (\frac{1}{) x 2 messages = 2 graceful KaTeX error spans.
      expect(await errorMaths.count()).toBeGreaterThanOrEqual(2);

      // Verify KaTeX stylesheet is active (MathML is visually hidden via absolute clipping)
      // and display container allows horizontal scrolling.
      const layoutCheck = await page.evaluate(() => {
        const mathml = document.querySelector(".katex .katex-mathml");
        const katexHtml = document.querySelector('[data-testid="math-display"] .katex-html');
        const displayWrap = document.querySelector('[data-testid="math-display"]');
        if (!mathml || !katexHtml || !displayWrap) {
          return null;
        }
        const mathmlStyle = getComputedStyle(mathml);
        const wrapStyle = getComputedStyle(displayWrap);
        const rect = katexHtml.getBoundingClientRect();
        return {
          mathmlPosition: mathmlStyle.position,
          wrapOverflowX: wrapStyle.overflowX,
          width: rect.width,
          height: rect.height,
        };
      });
      expect(layoutCheck).not.toBeNull();
      expect(layoutCheck?.mathmlPosition).toBe("absolute");
      expect(layoutCheck?.wrapOverflowX).toBe("auto");
      expect(layoutCheck?.width ?? 0).toBeGreaterThan(20);
      expect(layoutCheck?.height ?? 0).toBeGreaterThan(15);

      // Verify currency, inline code, and fenced ```math code block remain intact.
      await expect(page.getByText("Price $5 and $10").first()).toBeVisible();
      await expect(page.locator("code", { hasText: "$a + b$" }).first()).toBeVisible();
      await expect(page.locator("pre code", { hasText: "RAW_FENCED_MATH_BLOCK" }).first()).toBeVisible();

      // 3. Reload the browser and verify persisted LaTeX messages render cleanly again.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("button", { name: /^(Unlocked|Signing Key Unlocked)$/i }),
      ).toBeVisible();

      const expandBtn = page.getByRole("button", { name: "Expand demo-repo" });
      if (await expandBtn.isVisible().catch(() => false)) {
        await expandBtn.click();
      }
      await page.getByText("LATEX_LAZY_PLAIN").first().click();

      await expect(page.locator('[data-testid="math-inline"] .katex').first()).toBeVisible();
      await expect(page.locator('[data-testid="math-display"] .katex-display').first()).toBeVisible();
    } finally {
      page.off("request", onRequest);
    }
  });
});
