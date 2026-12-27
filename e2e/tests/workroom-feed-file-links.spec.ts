import fs from "node:fs";
import path from "node:path";
import { expect, loginAndUnlock, setMachineMode, test } from "../src/fixtures.js";
import type { Page } from "@playwright/test";

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// Minimal valid PDF 1.4 document
const MINIMAL_PDF_CONTENT = [
  "%PDF-1.4",
  "1 0 obj",
  "<< /Type /Catalog /Pages 2 0 R >>",
  "endobj",
  "2 0 obj",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "endobj",
  "3 0 obj",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
  "endobj",
  "xref",
  "0 4",
  "0000000000 65535 f ",
  "0000000009 00000 n ",
  "0000000058 00000 n ",
  "0000000115 00000 n ",
  "trailer",
  "<< /Size 4 /Root 1 0 R >>",
  "startxref",
  "189",
  "%%EOF",
  "",
].join("\n");

async function openCoworkersView(page: Page): Promise<void> {
  const navBtn = page.getByRole("button", { name: /Coworkers|Co-Workers|AI 同事/i }).first();
  await expect(navBtn).toBeVisible();
  await navBtn.click();
  await expect(page.getByTestId("coworkers-view")).toBeVisible();
}

async function recruitQuickCoworker(page: Page, id: string, name: string): Promise<void> {
  await page.getByTestId("coworkers-tab-roster").click();
  await page.getByTestId("btn-recruit-coworker").click();
  const dialog = page.getByRole("dialog", { name: "Recruit Coworker" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Custom Form" }).click();
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByLabel("Slug ID", { exact: true }).fill(id);
  await dialog.getByLabel("Title", { exact: true }).fill("Engineer");
  await dialog.getByRole("combobox", { name: "Runtime CLI" }).selectOption("agy");
  await dialog.getByRole("combobox", { name: "CLI Permission" }).selectOption("workspace-write");
  await dialog.getByRole("textbox", { name: "SOUL.md content" }).fill("# Engineer\nShare file references.");
  await dialog.getByRole("button", { name: "Save Coworker" }).click();
  await expect(dialog).toBeHidden();

  const closeProfileBtn = page.getByRole("button", { name: "Close coworker drawer" });
  if (await closeProfileBtn.isVisible().catch(() => false)) {
    await closeProfileBtn.click();
    await expect(closeProfileBtn).toBeHidden();
  }
}

test.describe("Workroom Feed Clickable File References E2E", () => {
  test("renders inline file chips and Referenced Files bar, previews code/PNG/PDF, filters CLI commands & secrets, and adapts cleanly to zh-CN + 390x844 mobile", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(120_000);

    // Prepare real text/code, PNG image, and minimal PDF files inside demo-repo
    const docsDir = path.join(qaEnv.repoDir, "docs");
    const assetsDir = path.join(qaEnv.repoDir, "assets");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(assetsDir, { recursive: true });

    fs.writeFileSync(
      path.join(docsDir, "notes.ts"),
      [
        "// Hydra feed link fixture",
        "export const FEED_FILE_SENTINEL = 'HYDRA_E2E_TEXT_OK';",
        "export const SECOND_LINE = 42;",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(assetsDir, "diagram.png"),
      Buffer.from(TINY_PNG_BASE64, "base64")
    );
    fs.writeFileSync(path.join(docsDir, "report.pdf"), MINIMAL_PDF_CONTENT, "utf8");
    fs.writeFileSync(
      path.join(qaEnv.repoDir, ".env"),
      "HYDRA_E2E_SECRET_DO_NOT_LEAK=top-secret-value\n",
      "utf8"
    );

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitQuickCoworker(page, "file-dev", "FileDev");

    // Create Workroom mounting demo-repo
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const wrModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(wrModal).toBeVisible();
    await wrModal.getByPlaceholder(/Q2 Release Readiness/i).fill("Feed File Links E2E");
    await wrModal.getByText("FileDev", { exact: true }).click();
    await wrModal.getByRole("button", { name: "Mount Directory" }).click();

    const demoName = path.basename(qaEnv.repoDir);
    const demoDirBtn = wrModal.getByRole("button", { name: new RegExp(demoName, "i") }).first();
    await expect(demoDirBtn).toBeVisible({ timeout: 10_000 });
    await demoDirBtn.click();
    await expect(wrModal).toContainText(demoName);
    await wrModal
      .getByRole("button", {
        name: /Use This Folder|Use This Directory|使用此目录|选择当前目录/i,
      })
      .click();
    await wrModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(wrModal).toBeHidden();

    // Post a feed message containing inline code paths, bare absolute PDF path, plus negative traps
    const absPdfPath = path.join(qaEnv.repoDir, "docs", "report.pdf");
    const msgText = [
      "Please inspect `docs/notes.ts:2-3`, `assets/diagram.png`, and " + absPdfPath + ".",
      "Ignore CLI `go test ./...`, version `v1.2.3`, and secret `.env` (explicit trap: [secret](.env)).",
    ].join("\n");

    const input = page.getByLabel("Workroom message input");
    await expect(input).toBeVisible();
    await input.fill(msgText);
    await page.getByRole("button", { name: "Send", exact: true }).click();

    // 1. Verify inline file chips & bottom Referenced Files bar appear and exclude CLI/version/.env
    const refBar = page.locator('[data-testid^="feed-referenced-files-"]').first();
    await expect(refBar).toBeVisible({ timeout: 15_000 });
    await expect(refBar.locator('[data-testid="feed-file-chip"][data-file-kind="code"]')).toContainText(
      "notes.ts"
    );
    await expect(refBar.locator('[data-testid="feed-file-chip"][data-file-kind="image"]')).toContainText(
      "diagram.png"
    );
    await expect(refBar.locator('[data-testid="feed-file-chip"][data-file-kind="pdf"]')).toContainText(
      "report.pdf"
    );
    await expect(refBar).not.toContainText(".env");
    await expect(refBar).not.toContainText("go test");
    await expect(refBar).not.toContainText("v1.2.3");

    const inlineLinks = page.locator('[data-testid="inline-file-link"]');
    await expect(inlineLinks.filter({ hasText: "docs/notes.ts:2-3" }).first()).toBeVisible();
    await expect(inlineLinks.filter({ hasText: "go test" })).toHaveCount(0);
    await expect(inlineLinks.filter({ hasText: ".env" })).toHaveCount(0);

    // 2. Click inline code link docs/notes.ts:2-3 -> verify real code content loads
    await inlineLinks.filter({ hasText: "docs/notes.ts:2-3" }).first().click();
    await expect(page.getByText("HYDRA_E2E_TEXT_OK")).toBeVisible({ timeout: 15_000 });

    // 3. Click PNG chip -> verify real <img> blob preview loads
    await refBar.locator('[data-testid="feed-file-chip"][data-file-kind="image"]').click();
    await expect(page.locator('img[src^="blob:"]').first()).toBeVisible({ timeout: 15_000 });

    // 4. Click PDF chip -> verify real PDF preview loads
    await refBar.locator('[data-testid="feed-file-chip"][data-file-kind="pdf"]').click();
    await expect(
      page.locator('iframe[src^="blob:"], object[data^="blob:"], [data-testid="media-pdf-preview"]').first()
    ).toBeVisible({ timeout: 15_000 });

    // 4b. Click explicit sensitive link [secret](.env) -> verify backend rejection error is shown and secret never leaks
    const secretLinkBtn = page.getByRole("button", { name: "secret", exact: true }).first();
    await expect(secretLinkBtn).toBeVisible();
    await secretLinkBtn.click();
    const viewerAlert = page.getByRole("alert").filter({
      hasText: /sensitive|blocked|forbidden|ERR_PATH_FORBIDDEN|denied/i,
    });
    await expect(viewerAlert.first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("body")).not.toContainText("HYDRA_E2E_SECRET_DO_NOT_LEAK");

    // 5. Switch to zh-CN and test 390x844 mobile FileViewerModal with zero horizontal overflow
    await page.evaluate(() => {
      window.localStorage.setItem("hydra.locale", "zh-CN");
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);

    const mobileList = page.getByTestId("mobile-workrooms-list");
    if (await mobileList.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await mobileList.getByText("Feed File Links E2E").first().click();
    }

    const mobileRefBar = page.locator('[data-testid^="feed-referenced-files-"]').first();
    await expect(mobileRefBar).toBeVisible({ timeout: 15_000 });
    await expect(mobileRefBar).toContainText("引用文件");
    await expect(page.locator("body")).not.toContainText("feed.referencedFilesTitle");

    await mobileRefBar.locator('[data-testid="feed-file-chip"][data-file-kind="code"]').click();
    const viewerModal = page.getByTestId("file-viewer-modal");
    await expect(viewerModal).toBeVisible({ timeout: 15_000 });
    await expect(viewerModal).toContainText("HYDRA_E2E_TEXT_OK");
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
  });
});
