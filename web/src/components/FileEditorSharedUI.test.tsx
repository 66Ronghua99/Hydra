import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FileEditorModeButtons } from "./FileEditorSharedUI.js";

function extractButtonClasses(html: string, testId: string): string[] {
  const escaped = testId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = html.match(new RegExp(`<button[^>]*data-testid="${escaped}"[^>]*>`));
  expect(match, `expected button with data-testid="${testId}"`).not.toBeNull();
  const classMatch = match![0].match(/class="([^"]*)"/);
  expect(classMatch, `expected class attribute on ${testId}`).not.toBeNull();
  return classMatch![1].trim().split(/\s+/);
}

describe("FileEditorModeButtons", () => {
  it.each([
    { testIdPrefix: "modal-file" as const, compact: false },
    { testIdPrefix: "file" as const, compact: true },
  ])(
    "hides markdown split button below md breakpoint without bare inline-flex collision ($testIdPrefix)",
    ({ testIdPrefix, compact }) => {
      const html = renderToStaticMarkup(
        <FileEditorModeButtons
          testIdPrefix={testIdPrefix}
          compact={compact}
          isMarkdown
          showMarkdownPreviewOnly
          isEditing={false}
          editMode="preview"
          canEditFile
          onSelectPreview={vi.fn()}
          onSelectMode={vi.fn()}
        />
      );

      const splitClasses = extractButtonClasses(html, `${testIdPrefix}-mode-split`);
      expect(splitClasses).toContain("hidden");
      expect(splitClasses).toContain("md:inline-flex");
      expect(splitClasses).not.toContain("inline-flex");

      const previewClasses = extractButtonClasses(html, `${testIdPrefix}-mode-preview`);
      expect(previewClasses).toContain("inline-flex");
      expect(previewClasses).not.toContain("hidden");

      const editClasses = extractButtonClasses(html, `${testIdPrefix}-mode-edit`);
      expect(editClasses).toContain("inline-flex");
      expect(editClasses).not.toContain("hidden");
    }
  );
});
