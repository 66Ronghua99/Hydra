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

  test("resolves bare filenames in subdirs, across multi-workspace mounts, disambiguates duplicate names via candidate picker, and blocks missing/subdir .env secrets", async ({
    page,
    qaEnv,
  }) => {
    test.setTimeout(150_000);

    // Prepare Scenario 1-4 disk fixtures strictly inside allowed_roots (workspaceRoot)
    const workspaceRoot = path.dirname(qaEnv.repoDir);
    const extraWsDir = path.join(workspaceRoot, "extra-ws");

    // 1. Bare filename located inside a subdirectory of primary repo
    fs.mkdirSync(path.join(qaEnv.repoDir, "episodes", "ep01"), { recursive: true });
    fs.mkdirSync(path.join(qaEnv.repoDir, "episodes", "ep02"), { recursive: true });
    fs.writeFileSync(
      path.join(qaEnv.repoDir, "episodes", "ep01", "script-v1.md"),
      "# Episode 01\nHYDRA_SUBDIR_BARE_LINK_OK\n",
      "utf8"
    );

    // 2. Duplicate filenames in two subdirectories for ambiguity picker
    fs.writeFileSync(
      path.join(qaEnv.repoDir, "episodes", "ep01", "dup-script.md"),
      "# Dup EP01\nHYDRA_DUP_EP01_SENTINEL\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(qaEnv.repoDir, "episodes", "ep02", "dup-script.md"),
      "# Dup EP02\nHYDRA_DUP_EP02_SENTINEL\n",
      "utf8"
    );

    // 3. Subdirectory secret file that MUST NEVER be discovered or leaked via file_search
    fs.writeFileSync(
      path.join(qaEnv.repoDir, "episodes", "ep01", ".env"),
      "HYDRA_SUBDIR_ENV_SECRET_NEVER_LEAK=top-secret-subdir\n",
      "utf8"
    );

    // 4. Secondary workspace with a nested file NOT present in primary repo
    fs.mkdirSync(path.join(extraWsDir, "stories", "ep99"), { recursive: true });
    fs.writeFileSync(
      path.join(extraWsDir, "stories", "ep99", "cross-ws-script.md"),
      "# Cross Workspace\nHYDRA_CROSS_WS_LINK_OK\n",
      "utf8"
    );

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");
    await openCoworkersView(page);

    await recruitQuickCoworker(page, "resolve-dev", "ResolveDev");

    // Create multi-workspace Workroom mounting BOTH demo-repo (primary) AND extra-ws (secondary)
    await page.getByTestId("coworkers-tab-workrooms").click();
    await page.getByTestId("btn-new-workroom").click();
    const wrModal = page.getByRole("dialog", { name: "New Workroom" });
    await expect(wrModal).toBeVisible();
    await wrModal.getByPlaceholder(/Q2 Release Readiness/i).fill("Bare File Resolution E2E");
    await wrModal.getByText("ResolveDev", { exact: true }).click();

    const mountDirByName = async (dirName: string, goUpFirst = false) => {
      await wrModal.getByRole("button", { name: "Mount Directory" }).click();
      if (goUpFirst) {
        const upBtn = wrModal.getByRole("button", { name: /Parent directory|上一级目录/i }).first();
        await expect(upBtn).toBeEnabled({ timeout: 10_000 });
        await upBtn.click();
      }
      const dirBtn = wrModal.getByRole("button", { name: new RegExp(dirName, "i") }).first();
      await expect(dirBtn).toBeVisible({ timeout: 10_000 });
      await dirBtn.click();
      await expect(wrModal).toContainText(dirName);
      await wrModal
        .getByRole("button", {
          name: /Use This Folder|Use This Directory|使用此目录|选择当前目录/i,
        })
        .click();
    };

    await mountDirByName(path.basename(qaEnv.repoDir));
    await mountDirByName("extra-ws", true);

    await wrModal.getByRole("button", { name: "Create Workroom" }).click();
    await expect(wrModal).toBeHidden({ timeout: 15_000 });

    const input = page.getByLabel("Workroom message input");
    await expect(input).toBeVisible();
    await input.fill(
      [
        "Bare subdir file: `script-v1.md`.",
        "Cross-workspace bare file: `cross-ws-script.md`.",
        "Duplicate bare file: `dup-script.md`.",
        "Missing file: `nonexistent-script-404.md`.",
        "Subdir secret trap: [subdir-env](episodes/ep01/.env) and [bare-env](.env).",
      ].join("\n")
    );
    await page.getByRole("button", { name: "Send", exact: true }).click();

    const refBar = page.locator('[data-testid^="feed-referenced-files-"]').first();
    await expect(refBar).toBeVisible({ timeout: 15_000 });
    const inlineLinks = page.locator('[data-testid="inline-file-link"]');

    // Scenario 1A: Click inline bare filename `script-v1.md` -> seamlessly opens episodes/ep01/script-v1.md
    await inlineLinks.filter({ hasText: "script-v1.md" }).first().click();
    await expect(page.getByText("HYDRA_SUBDIR_BARE_LINK_OK")).toBeVisible({ timeout: 15_000 });

    // Scenario 1B: Click bottom Referenced Files chip for `script-v1.md` -> also opens real file cleanly
    await refBar
      .locator('[data-testid="feed-file-chip"]')
      .filter({ hasText: "script-v1.md" })
      .first()
      .click();
    await expect(page.getByText("HYDRA_SUBDIR_BARE_LINK_OK")).toBeVisible({ timeout: 15_000 });

    // Scenario 2: Click inline bare filename `cross-ws-script.md` -> resolves across to 2nd workspace `extra-ws`
    await inlineLinks.filter({ hasText: "cross-ws-script.md" }).first().click();
    await expect(page.getByText("HYDRA_CROSS_WS_LINK_OK")).toBeVisible({ timeout: 15_000 });

    // Scenario 3: Click duplicate `dup-script.md` -> opens candidate picker with BOTH exact paths
    await inlineLinks.filter({ hasText: "dup-script.md" }).first().click();
    const picker = page.getByTestId("file-link-candidates-modal");
    await expect(picker).toBeVisible({ timeout: 15_000 });
    const ep01Item = picker.locator('[data-candidate-path="episodes/ep01/dup-script.md"]');
    const ep02Item = picker.locator('[data-candidate-path="episodes/ep02/dup-script.md"]');
    await expect(ep01Item).toBeVisible();
    await expect(ep02Item).toBeVisible();

    // Pick EP01 -> opens EP01 content
    await ep01Item.click();
    await expect(picker).toBeHidden();
    await expect(page.getByText("HYDRA_DUP_EP01_SENTINEL")).toBeVisible({ timeout: 15_000 });

    // Re-click `dup-script.md` and pick EP02 -> opens EP02 content
    await inlineLinks.filter({ hasText: "dup-script.md" }).first().click();
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await picker.locator('[data-candidate-path="episodes/ep02/dup-script.md"]').click();
    await expect(picker).toBeHidden();
    await expect(page.getByText("HYDRA_DUP_EP02_SENTINEL")).toBeVisible({ timeout: 15_000 });

    // Scenario 4A: Missing file shows clear alert without crashing or opening broken tab
    await inlineLinks.filter({ hasText: "nonexistent-script-404.md" }).first().click();
    const notFoundAlert = page.getByRole("alert").filter({
      hasText: /nonexistent-script-404\.md/i,
    });
    await expect(notFoundAlert.first()).toBeVisible({ timeout: 15_000 });

    // Scenario 4B: Subdirectory .env secret is strictly blocked and NEVER leaked via file_search fallback
    await page.getByRole("button", { name: "subdir-env", exact: true }).first().click();
    const forbiddenAlert = page.getByRole("alert").filter({
      hasText: /sensitive|blocked|forbidden|ERR_PATH_FORBIDDEN|denied/i,
    });
    await expect(forbiddenAlert.first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("body")).not.toContainText("HYDRA_SUBDIR_ENV_SECRET_NEVER_LEAK");

    // Verify mobile 390x844 candidate BottomSheet + MobileBackStack + zero overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await openCoworkersView(page);
    const mobileList = page.getByTestId("mobile-workrooms-list");
    await expect(mobileList).toBeVisible({ timeout: 15_000 });
    await mobileList.getByText("Bare File Resolution E2E").first().click();

    await page
      .locator('[data-testid="inline-file-link"]')
      .filter({ hasText: "dup-script.md" })
      .first()
      .click();
    const mobilePicker = page.getByTestId("file-link-candidates-modal");
    await expect(mobilePicker).toBeVisible({ timeout: 15_000 });
    const mobileHasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(mobileHasOverflow).toBe(false);

    // System Back closes ONLY the mobile candidate BottomSheet (stays inside Workroom)
    await page.goBack();
    await expect(mobilePicker).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId("mobile-workroom-top-bar")).toBeVisible();

    // Re-open candidate BottomSheet and pick EP01 -> opens FileViewerModal with EP01 content
    await page
      .locator('[data-testid="inline-file-link"]')
      .filter({ hasText: "dup-script.md" })
      .first()
      .click();
    await expect(mobilePicker).toBeVisible({ timeout: 15_000 });
    await mobilePicker.locator('[data-candidate-path="episodes/ep01/dup-script.md"]').click();
    const viewerModal = page.getByTestId("file-viewer-modal");
    await expect(viewerModal).toBeVisible({ timeout: 15_000 });
    await expect(viewerModal).toContainText("HYDRA_DUP_EP01_SENTINEL");
  });
});
