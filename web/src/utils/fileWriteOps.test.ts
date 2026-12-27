import { describe, expect, it } from "vitest";
import {
  joinRelPath,
  normalizeClientRelPath,
  parentRelDir,
  parseConflictCurrentSHA256,
  resolveFileWriteGate,
} from "./fileWriteOps.js";
import {
  closeWorkbenchFileTabsForPath,
  createInitialWorkbenchState,
  fileTab,
  openWorkbenchTab,
  renameWorkbenchFileTabs,
} from "../workbench/workbenchState.js";
import { detectEditorLanguage } from "../components/editor/CodeMirrorEditor.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";
import { buildFileTargetKey } from "./mediaPreview.js";

describe("fileWriteOps", () => {
  const sampleTextFile = {
    path: "docs/readme.md",
    content: "# Hi\n",
    encoding: "utf-8" as const,
    truncated: false,
    size: 5,
    sha256: "a".repeat(64),
  };

  it("enforces write gates for offline, readonly machine, readonly mount, truncated, and binary files", () => {
    expect(
      resolveFileWriteGate({
        machine: { online: false, mode: "control" },
        file: sampleTextFile,
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "offline",
      editReason: "offline",
    });

    expect(
      resolveFileWriteGate({
        machine: { online: true, mode: "readonly" },
        file: sampleTextFile,
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "readonly_machine",
      editReason: "readonly_machine",
    });

    expect(
      resolveFileWriteGate({
        machine: { online: true, mode: "control" },
        mountAccess: "ro",
        file: sampleTextFile,
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "readonly_mount",
      editReason: "readonly_mount",
    });

    expect(
      resolveFileWriteGate({
        machine: { online: true, mode: "control" },
        file: { ...sampleTextFile, truncated: true },
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: true,
      canEditFile: false,
      editReason: "truncated",
    });

    expect(
      resolveFileWriteGate({
        machine: { online: true, mode: "control" },
        file: sampleTextFile,
        isBinaryMedia: true,
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: true,
      canEditFile: false,
      editReason: "binary",
    });

    expect(
      resolveFileWriteGate({
        machine: { online: true, mode: "control" },
        file: sampleTextFile,
        hasVault: true,
      })
    ).toEqual({
      canTreeMutate: true,
      canEditFile: true,
    });
  });

  it("parses current_sha256 from ERR_CONFLICT messages and normalizes relative paths", () => {
    const hash = "0123456789abcdef".repeat(4);
    expect(
      parseConflictCurrentSHA256(`file changed on disk (current_sha256=${hash.toUpperCase()})`)
    ).toBe(hash);
    expect(parseConflictCurrentSHA256("file already exists")).toBeNull();

    expect(normalizeClientRelPath("  ./docs\\sub//note.md  ")).toBe("docs/sub/note.md");
    expect(joinRelPath(".", "notes.md")).toBe("notes.md");
    expect(joinRelPath("docs", "guide.md")).toBe("docs/guide.md");
    expect(parentRelDir("notes.md")).toBe(".");
    expect(parentRelDir("docs/sub/guide.md")).toBe("docs/sub");
  });

  it("remaps and closes workbench file tabs on rename/delete and evicts prefix cache", () => {
    let wb = createInitialWorkbenchState();
    const tabA = fileTab({
      machineId: "m1",
      projectPath: "/repo",
      projectName: "repo",
      filePath: "docs/a.md",
    });
    const tabB = fileTab({
      machineId: "m1",
      projectPath: "/repo",
      projectName: "repo",
      filePath: "src/index.ts",
    });
    wb = openWorkbenchTab(wb, tabA, "active");
    wb = openWorkbenchTab(wb, tabB, "active");

    const renamed = renameWorkbenchFileTabs(wb, "m1", "/repo", "docs", "guides");
    const fileTabsAfterRename = renamed.panes[0].tabs.filter((t) => t.kind === "file");
    expect(fileTabsAfterRename.map((t) => t.filePath)).toEqual(["guides/a.md", "src/index.ts"]);

    const closed = closeWorkbenchFileTabsForPath(renamed, "m1", "/repo", "guides");
    const fileTabsAfterDelete = closed.panes[0].tabs.filter((t) => t.kind === "file");
    expect(fileTabsAfterDelete.map((t) => t.filePath)).toEqual(["src/index.ts"]);

    const k1 = buildFileTargetKey("m1", "/repo", "docs/a.md");
    const k2 = buildFileTargetKey("m1", "/repo", "docs/sub/b.md");
    const k3 = buildFileTargetKey("m1", "/repo", "src/index.ts");
    runtimeMemoryCache.setFile(k1, { machineId: "m1", data: sampleTextFile });
    runtimeMemoryCache.setFile(k2, { machineId: "m1", data: sampleTextFile });
    runtimeMemoryCache.setFile(k3, { machineId: "m1", data: sampleTextFile });
    runtimeMemoryCache.evictFilesByPrefix(buildFileTargetKey("m1", "/repo", "docs/"));
    expect(runtimeMemoryCache.getFile(k1)).toBeUndefined();
    expect(runtimeMemoryCache.getFile(k2)).toBeUndefined();
    expect(runtimeMemoryCache.getFile(k3)).toBeDefined();
    runtimeMemoryCache.evictFile(k3);
  });

  it("detects CodeMirror languages for common file types", () => {
    expect(detectEditorLanguage("README.md")).toBe("markdown");
    expect(detectEditorLanguage("src/app.ts")).toBe("ts");
    expect(detectEditorLanguage("src/App.tsx")).toBe("tsx");
    expect(detectEditorLanguage("main.go")).toBe("go");
    expect(detectEditorLanguage("lib.rs")).toBe("rust");
    expect(detectEditorLanguage("script.py")).toBe("python");
    expect(detectEditorLanguage("package.json")).toBe("json");
    expect(detectEditorLanguage("styles.css")).toBe("css");
    expect(detectEditorLanguage("index.html")).toBe("html");
    expect(detectEditorLanguage("config.yaml")).toBe("yaml");
    expect(detectEditorLanguage("plain.txt")).toBe("plain");
  });
});
