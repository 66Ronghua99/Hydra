import fs from "node:fs";
import path from "node:path";
import {
  createAgySession,
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

test.describe("Controlled File Editing, Markdown Split & File Tree CRUD", () => {
  test("creates, edits markdown in split preview, detects ERR_CONFLICT, manages tree CRUD, and enforces readonly & secret guards", async ({
    page,
    qaEnv,
  }) => {
    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Start a session in demo-repo so the workbench binds demo-repo as active project context.
    const seed = `FILE_EDITING_E2E_SEED_${Date.now()} [delay:20]`;
    await createAgySession(page, qaEnv.repoDir, seed);
    await expect(
      page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${seed}`).first()
    ).toBeVisible();
    await waitForTurnIdle(page);

    // Open the right File Tree sidebar.
    await page.getByTestId("toggle-files-sidebar-btn").click();
    await expect(page.getByTestId("tree-new-file-btn")).toBeVisible();

    // 1. Create a new Markdown file (`notes.md`) -> opens directly in Split edit mode.
    await page.getByTestId("tree-new-file-btn").click();
    await expect(page.getByTestId("file-tree-dialog-new_file")).toBeVisible();
    await page.getByTestId("file-tree-dialog-input").fill("notes.md");
    await page.getByTestId("file-tree-dialog-submit").click();
    await expect(page.getByTestId("file-tree-dialog-new_file")).toBeHidden();

    // Wait for lazy-loaded CodeMirror chunk and Markdown Split preview pane.
    const cmContent = page.getByTestId("codemirror-content");
    await expect(cmContent).toBeVisible();
    const splitPreview = page.getByTestId("markdown-split-preview");
    await expect(splitPreview).toBeVisible();

    // 2. Edit Markdown and verify live Split preview updates before saving.
    await cmContent.click();
    await page.keyboard.type("# Live Split Title");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Hello **Hydra** Editor!");

    await expect(splitPreview.getByRole("heading", { name: "Live Split Title" })).toBeVisible();
    await expect(splitPreview.locator("strong", { hasText: "Hydra" })).toBeVisible();
    await expect(page.getByTestId("file-unsaved-badge")).toBeVisible();
    await expect(page.getByTestId("tab-unsaved-dot")).toBeVisible();

    // Save via Save button and assert real disk persistence.
    await page.getByTestId("file-save-btn").click();
    await expect(page.getByTestId("file-saved-badge")).toBeVisible();
    await expect(page.getByTestId("file-unsaved-badge")).toBeHidden();

    const notesPath = path.join(qaEnv.repoDir, "notes.md");
    expect(fs.readFileSync(notesPath, "utf-8")).toBe("# Live Split Title\n\nHello **Hydra** Editor!");

    // 3. Simulate external modification on disk -> trigger ERR_CONFLICT banner -> overwrite cleanly.
    fs.writeFileSync(notesPath, "# External Disk Change\n", "utf-8");

    await cmContent.click();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Local draft wins.");
    await expect(page.getByTestId("file-unsaved-badge")).toBeVisible();
    await page.getByTestId("file-save-btn").click();

    await expect(page.getByTestId("file-conflict-banner")).toBeVisible();
    expect(fs.readFileSync(notesPath, "utf-8")).toBe("# External Disk Change\n");

    await page.getByTestId("file-conflict-overwrite-btn").click();
    await expect(page.getByTestId("file-conflict-banner")).toBeHidden();
    await expect(page.getByTestId("file-saved-badge")).toBeVisible();
    expect(fs.readFileSync(notesPath, "utf-8")).toContain("Local draft wins.");

    // 4. Create folder `guides`, rename `notes.md` -> `guides/handbook.md`, then delete non-empty folder.
    await page.getByTestId("tree-new-folder-btn").click();
    await page.getByTestId("file-tree-dialog-input").fill("guides");
    await page.getByTestId("file-tree-dialog-submit").click();
    await expect(page.getByTestId("file-tree-dialog-new_folder")).toBeHidden();
    await expect(page.getByTestId("tree-row-guides")).toBeVisible();
    expect(fs.statSync(path.join(qaEnv.repoDir, "guides")).isDirectory()).toBe(true);

    await page.getByTestId("tree-row-notes.md").hover();
    await page.getByTestId("tree-rename-notes.md").click();
    await expect(page.getByTestId("file-tree-dialog-rename")).toBeVisible();
    await page.getByTestId("file-tree-dialog-input").fill("guides/handbook.md");
    await page.getByTestId("file-tree-dialog-submit").click();
    await expect(page.getByTestId("file-tree-dialog-rename")).toBeHidden();

    expect(fs.existsSync(notesPath)).toBe(false);
    expect(fs.existsSync(path.join(qaEnv.repoDir, "guides", "handbook.md"))).toBe(true);
    await expect(page.getByRole("tab", { name: /handbook\.md/ })).toBeVisible();

    // Attempt to delete non-empty folder `guides` -> requires typing folder name for recursive delete.
    await page.getByTestId("tree-row-guides").hover();
    await page.getByTestId("tree-delete-guides").click();
    await expect(page.getByTestId("file-tree-dialog-delete")).toBeVisible();
    await page.getByTestId("file-tree-dialog-submit").click();

    const confirmInput = page.getByTestId("file-tree-delete-confirm-input");
    await expect(confirmInput).toBeVisible();
    await expect(page.getByTestId("file-tree-dialog-submit")).toBeDisabled();
    await confirmInput.fill("guides");
    await expect(page.getByTestId("file-tree-dialog-submit")).toBeEnabled();
    await page.getByTestId("file-tree-dialog-submit").click();
    await expect(page.getByTestId("file-tree-dialog-delete")).toBeHidden();

    expect(fs.existsSync(path.join(qaEnv.repoDir, "guides"))).toBe(false);
    await expect(page.getByRole("tab", { name: /handbook\.md/ })).toBeHidden();

    // 5. Security guards: backend blocks creating .env and .git/hooks/pre-commit.
    for (const forbiddenPath of [".env.local", ".git/hooks/pre-commit"]) {
      await page.getByTestId("tree-new-file-btn").click();
      await page.getByTestId("file-tree-dialog-input").fill(forbiddenPath);
      await page.getByTestId("file-tree-dialog-submit").click();
      await expect(page.getByTestId("file-tree-dialog-error")).toContainText("ERR_PATH_FORBIDDEN");
      await page.getByTestId("file-tree-dialog-cancel").click();
    }
    expect(fs.existsSync(path.join(qaEnv.repoDir, ".env.local"))).toBe(false);
    expect(fs.existsSync(path.join(qaEnv.repoDir, ".git", "hooks", "pre-commit"))).toBe(false);

    // 6. ModeReadOnly disables both tree CRUD and file editing.
    await setMachineMode(page, "readonly");
    await expect(page.getByTestId("tree-new-file-btn")).toBeDisabled();
    await expect(page.getByTestId("tree-new-folder-btn")).toBeDisabled();

    await page.getByRole("button", { name: "hello.ts", exact: true }).click();
    await expect(page.getByText("export function greet")).toBeVisible();
    await expect(page.getByTestId("file-mode-edit")).toBeDisabled();
  });

  test("mobile 390x844 FileViewerModal keeps title & unsaved badge visible and preserves MobileBackStack depth across repeated unsaved back gestures", async ({
    page,
    qaEnv,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    fs.writeFileSync(path.join(qaEnv.repoDir, "README.md"), "# Mobile Readme\n\nInitial text.\n", "utf-8");

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    const seed = `MOBILE_FILE_EDIT_SEED_${Date.now()} [delay:20]`;
    await page.getByTestId("mobile-nav-workspace").click();
    await page.getByRole("button", { name: /^New( Session)?$/i }).first().click();
    const newSessionDialog = page.getByRole("dialog", { name: "New Session" });
    await expect(newSessionDialog).toBeVisible();
    await newSessionDialog.getByLabel("CLI Agent").selectOption("agy");
    await newSessionDialog.locator("#hydra-project-path-input").fill(qaEnv.repoDir);
    await newSessionDialog.locator("textarea").fill(seed);
    await newSessionDialog.getByRole("button", { name: "Create Session" }).click();
    await expect(newSessionDialog).toBeHidden({ timeout: 15_000 });
    await expect(
      page.getByTestId("session-message-timeline").getByText(`FAKE_ACP_REPLY: ${seed}`).first()
    ).toBeVisible({ timeout: 25_000 });
    await waitForTurnIdle(page);

    const readDepth = () =>
      page.evaluate(() => {
        const s = window.history.state as { __hydraMobileDepth?: number } | null;
        return typeof s?.__hydraMobileDepth === "number" ? s.__hydraMobileDepth : -1;
      });
    await expect.poll(readDepth).toBe(1);

    // Open mobile FileViewerModal from session tools menu -> Browse Files, then select README.md.
    await page.getByTestId("session-tools-menu-btn").click();
    await page.getByRole("menuitem", { name: /Browse Files/i }).click();
    await expect(page.getByTestId("file-viewer-modal")).toBeVisible();
    await page.getByRole("button", { name: "README.md" }).first().click();

    // Wait for MobileBackStack reconciliation: session (1) + file-modal (1) = depth 2 (no duplicate host layer!).
    await expect.poll(readDepth).toBe(2);

    // Enter Edit mode and make unsaved edits.
    await page.getByTestId("modal-file-mode-edit").click();
    const cmContent = page.getByTestId("codemirror-content");
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Mobile edit!");

    // Verify filename and Unsaved badge are visibly rendered (not squeezed to 0px) and within 390px viewport.
    const titleEl = page.getByTestId("modal-file-title");
    const unsavedEl = page.getByTestId("modal-file-unsaved-badge");
    const saveBtn = page.getByTestId("modal-file-save-btn");
    await expect(titleEl).toBeVisible();
    await expect(unsavedEl).toBeVisible();
    await expect(saveBtn).toBeVisible();

    const titleBox = await titleEl.boundingBox();
    const unsavedBox = await unsavedEl.boundingBox();
    const saveBox = await saveBtn.boundingBox();
    expect(titleBox && titleBox.width).toBeGreaterThan(40);
    expect(titleBox && titleBox.x + titleBox.width).toBeLessThanOrEqual(390);
    expect(unsavedBox && unsavedBox.width).toBeGreaterThan(30);
    expect(unsavedBox && unsavedBox.x + unsavedBox.width).toBeLessThanOrEqual(390);
    expect(saveBox && saveBox.x + saveBox.width).toBeLessThanOrEqual(390);

    // Back #1 while dirty -> ConfirmActionModal opens (depth reconciles to 3), Keep Editing restores depth to 2!
    await page.goBack();
    await expect(page.getByTestId("confirm-action-dialog")).toBeVisible();
    await expect(page.getByTestId("file-viewer-modal")).toBeVisible();
    await expect.poll(readDepth).toBe(3);

    await page.getByTestId("confirm-action-cancel-btn").click();
    await expect(page.getByTestId("confirm-action-dialog")).toBeHidden();
    await expect(page.getByTestId("file-viewer-modal")).toBeVisible();
    await expect.poll(readDepth).toBe(2);
    await expect(cmContent).toContainText("Mobile edit!");

    // Back #2 while dirty -> ConfirmActionModal opens again (depth 3); pressing Back again closes only ConfirmActionModal back to depth 2!
    await page.goBack();
    await expect(page.getByTestId("confirm-action-dialog")).toBeVisible();
    await expect.poll(readDepth).toBe(3);

    await page.goBack();
    await expect(page.getByTestId("confirm-action-dialog")).toBeHidden();
    await expect(page.getByTestId("file-viewer-modal")).toBeVisible();
    await expect.poll(readDepth).toBe(2);
    await expect(cmContent).toContainText("Mobile edit!");

    // Save changes and verify clean Back closes FileViewerModal back to session (depth 1).
    await saveBtn.click();
    await expect(page.getByTestId("modal-file-saved-badge")).toBeVisible();
    expect(fs.readFileSync(path.join(qaEnv.repoDir, "README.md"), "utf-8")).toContain("Mobile edit!");

    await page.goBack();
    await expect(page.getByTestId("file-viewer-modal")).toBeHidden();
    await expect.poll(readDepth).toBe(1);
  });
});
