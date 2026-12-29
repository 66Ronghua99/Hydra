import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import {
  createAgySession,
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

/**
 * Generates a minimal, strictly valid 2-page PDF with exact byte offsets and visible
 * colored rectangles + text on both pages so canvas pixel assertions prove real PDF.js rendering.
 */
function buildValidTwoPagePdf(): Buffer {
  const page1Stream = [
    "0.12 0.35 0.78 rg",
    "60 540 480 180 re f",
    "0 0 0 rg",
    "BT /F1 24 Tf 72 480 Td (Hydra Inline PDF Page 1) Tj ET",
  ].join("\n");

  const page2Stream = [
    "0.10 0.58 0.34 rg",
    "60 540 480 180 re f",
    "0 0 0 rg",
    "BT /F1 24 Tf 72 480 Td (Hydra Inline PDF Page 2) Tj ET",
  ].join("\n");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `6 0 obj\n<< /Length ${Buffer.byteLength(page1Stream, "utf8")} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${Buffer.byteLength(page2Stream, "utf8")} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "utf8")];
  const offsets: number[] = [0];
  let cursor = chunks[0]!.length;

  for (const obj of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(obj, "utf8");
    chunks.push(buf);
    cursor += buf.length;
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref`, `0 ${objects.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
  }
  const trailer = [
    ...xrefLines,
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF\n",
  ].join("\n");
  chunks.push(Buffer.from(trailer, "utf8"));
  return Buffer.concat(chunks);
}

async function countNonWhiteCanvasPixels(page: Page, canvasTestId: string): Promise<{
  width: number;
  height: number;
  nonWhitePixels: number;
}> {
  return page.getByTestId(canvasTestId).evaluate((el) => {
    const canvas = el as HTMLCanvasElement;
    const width = canvas.width;
    const height = canvas.height;
    if (width <= 0 || height <= 0) {
      return { width, height, nonWhitePixels: 0 };
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return { width, height, nonWhitePixels: 0 };
    const data = ctx.getImageData(0, 0, width, height).data;
    let nonWhitePixels = 0;
    // Sample every 16th pixel for speed while reliably detecting rendered shapes & text
    for (let i = 0; i < data.length; i += 64) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const a = data[i + 3]!;
      if (a > 0 && (r < 245 || g < 245 || b < 245)) {
        nonWhitePixels += 1;
      }
    }
    return { width, height, nonWhitePixels };
  });
}

test.describe("Inline PDF.js Canvas Viewer (Self-Hosted, Strict CSP, Multi-Viewport)", () => {
  test("Desktop (1280×720): renders real 2-page PDF via self-hosted pdfjs canvas with zoom, pagination, download, corrupt fallback, and zero CSP/console/CDN violations", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    const validPdfPath = path.join(qaEnv.repoDir, "inline-desktop-demo.pdf");
    const corruptPdfPath = path.join(qaEnv.repoDir, "corrupt-desktop-demo.pdf");
    fs.writeFileSync(validPdfPath, buildValidTwoPagePdf());
    fs.writeFileSync(
      corruptPdfPath,
      Buffer.from("%PDF-1.7\nTHIS_IS_A_CORRUPT_PDF_PAYLOAD_WITHOUT_XREF\n", "utf8")
    );

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    const hubOrigin = new URL(qaEnv.hubUrl).origin;

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("request", (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url) && !url.startsWith(hubOrigin)) {
        externalRequests.push(url);
      }
    });

    try {
      await page.setViewportSize({ width: 1280, height: 720 });
      await loginAndUnlock(page, qaEnv);
      await setMachineMode(page, "control");

      const seed = "INLINE_PDF_DESKTOP_SEED [delay:20]";
      await createAgySession(page, qaEnv.repoDir, seed);
      await expect(page.getByText(`FAKE_ACP_REPLY: ${seed}`)).toBeVisible({ timeout: 25_000 });
      await waitForTurnIdle(page);

      // Open desktop File Tree and click inline-desktop-demo.pdf
      await page.getByRole("button", { name: "Toggle File Tree sidebar" }).click();
      const validPdfBtn = page.getByRole("button", { name: "inline-desktop-demo.pdf", exact: true });
      await expect(validPdfBtn).toBeVisible({ timeout: 10_000 });
      await validPdfBtn.click();

      const pdfRoot = page.getByTestId("media-pdf-preview");
      await expect(pdfRoot).toBeVisible({ timeout: 15_000 });
      await expect(pdfRoot.locator("iframe")).toHaveCount(0);
      await expect(page.getByTestId("pdf-page-indicator")).toHaveText("1 / 2", { timeout: 15_000 });
      await expect(page.getByTestId("pdf-page-1")).toHaveAttribute("data-pdf-rendered", "true", {
        timeout: 15_000,
      });

      const desktopP1 = await countNonWhiteCanvasPixels(page, "pdf-canvas-1");
      expect(desktopP1.width).toBeGreaterThan(200);
      expect(desktopP1.height).toBeGreaterThan(200);
      expect(desktopP1.nonWhitePixels).toBeGreaterThan(50);

      // Zoom in -> 125% widens canvas CSS width; reset -> 100%; zoom out -> 75%
      const widthAt100 = await page
        .getByTestId("pdf-canvas-1")
        .evaluate((el) => el.getBoundingClientRect().width);
      await page.getByTestId("pdf-zoom-in-btn").click();
      await expect(page.getByTestId("pdf-zoom-reset-btn")).toContainText("125%");
      const widthAt125 = await page
        .getByTestId("pdf-canvas-1")
        .evaluate((el) => el.getBoundingClientRect().width);
      expect(widthAt125).toBeGreaterThan(widthAt100 + 20);
      await page.getByTestId("pdf-zoom-reset-btn").click();
      await expect(page.getByTestId("pdf-zoom-reset-btn")).toContainText("100%");
      await page.getByTestId("pdf-zoom-out-btn").click();
      await expect(page.getByTestId("pdf-zoom-reset-btn")).toContainText("75%");
      await page.getByTestId("pdf-zoom-reset-btn").click();
      await expect(page.getByTestId("pdf-zoom-reset-btn")).toContainText("100%");

      // Scroll to page 2 and verify page 2 renders non-empty pixels and page indicator updates
      await page.getByTestId("pdf-scroll-container").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(page.getByTestId("pdf-page-2")).toHaveAttribute("data-pdf-rendered", "true", {
        timeout: 15_000,
      });
      await expect(page.getByTestId("pdf-page-indicator")).toHaveText("2 / 2", { timeout: 10_000 });
      const desktopP2 = await countNonWhiteCanvasPixels(page, "pdf-canvas-2");
      expect(desktopP2.nonWhitePixels).toBeGreaterThan(50);

      // Download triggers clean browser download with basename
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 10_000 }),
        page.getByTestId("pdf-download-btn").click(),
      ]);
      expect(download.suggestedFilename()).toBe("inline-desktop-demo.pdf");

      // Corrupt PDF fallback (graceful alert + Download, zero pageerror)
      const corruptPdfBtn = page.getByRole("button", {
        name: "corrupt-desktop-demo.pdf",
        exact: true,
      });
      await expect(corruptPdfBtn).toBeVisible();
      await corruptPdfBtn.click();
      const errAlert = page.getByTestId("pdf-render-error");
      await expect(errAlert).toBeVisible({ timeout: 15_000 });
      await expect(errAlert.getByRole("button", { name: /Download/i })).toBeEnabled();

      expect(
        externalRequests,
        `Zero external CDN requests allowed: ${externalRequests.join(", ")}`
      ).toEqual([]);
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
      expect(
        consoleErrors.filter((m) => /Content Security Policy|CSP|worker/i.test(m)),
        `Unexpected CSP/worker console errors: ${consoleErrors.join("; ")}`
      ).toEqual([]);
    } finally {
      fs.rmSync(validPdfPath, { force: true });
      fs.rmSync(corruptPdfPath, { force: true });
    }
  });

  test("Tablet (768×1024) & Phone (390×844): renders real 2-page PDF inline canvas inside FileViewerModal with Fit-Width, zoom, download, zero iframe, and zero CSP/CDN violations", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    const validPdfPath = path.join(qaEnv.repoDir, "inline-mobile-demo.pdf");
    fs.writeFileSync(validPdfPath, buildValidTwoPagePdf());

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    const hubOrigin = new URL(qaEnv.hubUrl).origin;

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("request", (req) => {
      const url = req.url();
      if (/^https?:\/\//i.test(url) && !url.startsWith(hubOrigin)) {
        externalRequests.push(url);
      }
    });

    try {
      await page.setViewportSize({ width: 768, height: 1024 });
      await loginAndUnlock(page, qaEnv);
      await setMachineMode(page, "control");

      // Create a native Coding Session directly inside MobileAppShell
      await page.getByTestId("mobile-nav-workspace").click();
      await page.getByRole("button", { name: /^New( Session)?$/i }).first().click();
      const newSessionDialog = page.getByRole("dialog", { name: "New Session" });
      await expect(newSessionDialog).toBeVisible();
      await newSessionDialog.getByLabel("CLI Agent").selectOption("agy");
      await newSessionDialog.locator("#hydra-project-path-input").fill(qaEnv.repoDir);
      await newSessionDialog.locator("textarea").fill("INLINE_PDF_MOBILE_SEED [delay:20]");
      await newSessionDialog.getByRole("button", { name: "Create Session" }).click();
      await expect(newSessionDialog).toBeHidden({ timeout: 15_000 });
      await expect(
        page.getByTestId("session-message-timeline").getByText(/INLINE_PDF_MOBILE_SEED/).first()
      ).toBeVisible({ timeout: 25_000 });

      for (const vp of [
        { name: "Tablet 768×1024", width: 768, height: 1024, useOverflowMenu: false },
        { name: "Phone 390×844", width: 390, height: 844, useOverflowMenu: true },
      ]) {
        await page.setViewportSize({ width: vp.width, height: vp.height });

        if (vp.useOverflowMenu) {
          const toolsMenuBtn = page.getByTestId("session-tools-menu-btn");
          await expect(toolsMenuBtn).toBeVisible({ timeout: 10_000 });
          await toolsMenuBtn.click();
          await page.getByRole("menuitem", { name: /Browse Files|浏览文件/i }).click();
        } else {
          const filesBtn = page
            .getByRole("button", { name: /^Files$/i })
            .filter({ hasText: "Files" })
            .first();
          await expect(filesBtn).toBeVisible({ timeout: 10_000 });
          await filesBtn.click();
        }

        const modalPdfBtn = page
          .getByRole("button", { name: /inline-mobile-demo\.pdf/i })
          .first();
        await expect(modalPdfBtn).toBeVisible({ timeout: 10_000 });
        await modalPdfBtn.click();

        const mobilePdfRoot = page.getByTestId("media-pdf-preview");
        await expect(mobilePdfRoot).toBeVisible({ timeout: 15_000 });
        await expect(mobilePdfRoot.locator("iframe")).toHaveCount(0);
        await expect(page.getByTestId("pdf-page-indicator")).toHaveText("1 / 2", {
          timeout: 15_000,
        });
        await expect(page.getByTestId("pdf-page-1")).toHaveAttribute("data-pdf-rendered", "true", {
          timeout: 15_000,
        });

        const vpPixels = await countNonWhiteCanvasPixels(page, "pdf-canvas-1");
        expect(vpPixels.nonWhitePixels, `${vp.name} must render visible PDF pixels`).toBeGreaterThan(
          30
        );
        const canvasRect = await page
          .getByTestId("pdf-canvas-1")
          .evaluate((el) => el.getBoundingClientRect().width);
        expect(
          canvasRect,
          `${vp.name} Fit-Width canvas (${canvasRect}px) must fit inside ${vp.width}px viewport`
        ).toBeLessThanOrEqual(vp.width);

        // Verify zoom and download work on mobile/tablet modal as well
        await page.getByTestId("pdf-zoom-in-btn").click();
        await expect(page.getByTestId("pdf-zoom-reset-btn")).toContainText("125%");
        const [dl] = await Promise.all([
          page.waitForEvent("download", { timeout: 10_000 }),
          page.getByTestId("pdf-download-btn").click(),
        ]);
        expect(dl.suggestedFilename()).toBe("inline-mobile-demo.pdf");

        // Close FileViewerModal cleanly before testing next viewport
        await page
          .getByRole("button", { name: /^Close$|^关闭$/i })
          .first()
          .click();
        await expect(mobilePdfRoot).toBeHidden({ timeout: 5_000 });
      }

      expect(
        externalRequests,
        `Zero external CDN requests allowed: ${externalRequests.join(", ")}`
      ).toEqual([]);
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("; ")}`).toEqual([]);
      expect(
        consoleErrors.filter((m) => /Content Security Policy|CSP|worker/i.test(m)),
        `Unexpected CSP/worker console errors: ${consoleErrors.join("; ")}`
      ).toEqual([]);
    } finally {
      fs.rmSync(validPdfPath, { force: true });
    }
  });
});
