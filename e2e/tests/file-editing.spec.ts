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
    const seed = "FILE_EDITING_E2E_SEED [delay:20]";
    await createAgySession(page, qaEnv.repoDir, seed);
    await expect(page.getByText(`FAKE_ACP_REPLY: ${seed}`)).toBeVisible();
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
});
