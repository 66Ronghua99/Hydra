import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionGetMachineConfig,
  ActionUpdateMachineConfig,
  type HydraClient,
  type MachineInfo,
  type SessionSummary,
  type WriteSigner,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { fileBlobCache } from "../cache/fileBlobCache.js";
import { buildFileTargetKey } from "../utils/mediaPreview.js";
import {
  FileViewerErrorBanner,
  addParentDirectoryToAllowedRoots,
  expandTildeWithHomeDir,
  isPathForbiddenOutsideRootsError,
  resolveAllowedRootCandidate,
} from "./FileViewerExternalGuard.js";
import { WorkspaceView } from "../views/WorkspaceView.js";
import { ProjectDetailView } from "../views/ProjectDetailView.js";
import { I18nProvider } from "../i18n/index.js";

const mockTreeCrud = vi.hoisted(() => ({
  treeMap: {
    ".": [
      { name: "src", path: "src", is_dir: true },
      { name: "README.md", path: "README.md", is_dir: false },
    ],
  } as Record<string, Array<{ name: string; path: string; is_dir: boolean }>>,
  openDialog: vi.fn(),
}));

vi.mock("../hooks/useFileTreeCrud.js", () => ({
  useFileTreeCrud: () => ({
    treeMap: mockTreeCrud.treeMap,
    expanded: {},
    loadingDirs: {},
    treeErr: "",
    filter: "",
    setFilter: vi.fn(),
    toggleDir: vi.fn(),
    refreshDir: vi.fn(),
    dialog: null,
    dialogBusy: false,
    dialogErr: "",
    openDialog: mockTreeCrud.openDialog,
    closeDialog: vi.fn(),
    handleSubmitNewFile: vi.fn(),
    handleSubmitNewFolder: vi.fn(),
    handleSubmitRename: vi.fn(),
    handleSubmitDelete: vi.fn(),
  }),
}));

import { FileViewerModal } from "./FileViewerModal.js";
import { FileViewerContent } from "./FileViewerContent.js";
import { SessionChatModals } from "./chat/SessionChatModals.js";

const TEST_BIG_KEY = buildFileTargetKey("m1", "/Users/dev/repo-a", "src/big.ts");
const TEST_ZIP_KEY = buildFileTargetKey("m1", "/Users/dev/repo-a", "dist/report.zip");
const TEST_SYMLINK_KEY = buildFileTargetKey("m1", "/Users/dev/repo-a", "docs/link.md");

afterEach(() => {
  fileBlobCache.evictFile(TEST_BIG_KEY);
  fileBlobCache.evictFile(TEST_ZIP_KEY);
  fileBlobCache.evictFile(TEST_SYMLINK_KEY);
  mockTreeCrud.openDialog.mockClear();
});

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machine_id: "m1",
    name: "Mac Studio",
    os: "darwin",
    arch: "arm64",
    online: true,
    mode: "control",
    last_seen_at: 1700000000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    machine_id: "m1",
    agent_type: "codex",
    project_id: "p-hydra",
    project_name: "Hydra",
    project_path: "/Users/dev/codes/Hydra",
    is_git_repo: true,
    session_id: "s-1",
    title: "Implement Wave 1B",
    status: "idle",
    control_mode: "native",
    is_automated: false,
    last_content_seq: 3,
    last_read_seq: 3,
    has_unread: false,
    watched: true,
    last_completed_at: Math.floor(Date.now() / 1000) - 60,
    ...overrides,
  };
}

describe("FileViewerExternalGuard & Allowed Roots 1-click flow", () => {
  it("detects outside-allowed-roots errors while refusing secret/symlink/fs-root targets", () => {
    expect(isPathForbiddenOutsideRootsError("ERR_PATH_FORBIDDEN: path outside allowed roots")).toBe(
      true
    );
    expect(isPathForbiddenOutsideRootsError("ERR_PATH_FORBIDDEN: secret file .env blocked")).toBe(
      false
    );
    expect(isPathForbiddenOutsideRootsError("ERR_PATH_FORBIDDEN: symlink escape denied")).toBe(
      false
    );
    expect(resolveAllowedRootCandidate("~/.gemini/antigravity", "plan.md")).toBe(
      "~/.gemini/antigravity"
    );
    expect(resolveAllowedRootCandidate("/", "etc")).toBeNull();
    expect(expandTildeWithHomeDir("~/.gemini/antigravity", "/Users/cory")).toBe(
      "/Users/cory/.gemini/antigravity"
    );
    expect(expandTildeWithHomeDir("~", "/Users/cory")).toBe("/Users/cory");
  });

  it("renders External path forbidden card with 1-click Allowed Roots button in control mode and hides button in readonly mode", () => {
    const client = { rpc: vi.fn() } as unknown as HydraClient;
    const vault = { isUnlocked: () => true, signWriteEnvelope: vi.fn() } as unknown as WriteSigner;

    const controlHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerErrorBanner
          client={client}
          vault={vault}
          machine={makeMachine({ mode: "control" })}
          machineId="m1"
          projectPath="~/.gemini/antigravity"
          filePath="plan.md"
          error="ERR_PATH_FORBIDDEN: path outside allowed roots"
          onAllowedRootAdded={() => {}}
        />
      </I18nProvider>
    );
    expect(controlHtml).toContain('data-testid="external-path-forbidden-card"');
    expect(controlHtml).toContain("~/.gemini/antigravity/plan.md");
    expect(controlHtml).toContain('data-testid="add-allowed-root-btn"');

    const readonlyHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerErrorBanner
          client={client}
          vault={vault}
          machine={makeMachine({ mode: "readonly" })}
          machineId="m1"
          projectPath="~/.gemini/antigravity"
          filePath="plan.md"
          error="ERR_PATH_FORBIDDEN: path outside allowed roots"
          onAllowedRootAdded={() => {}}
        />
      </I18nProvider>
    );
    expect(readonlyHtml).toContain('data-testid="external-path-forbidden-card"');
    expect(readonlyHtml).not.toContain('data-testid="add-allowed-root-btn"');
  });

  it("expands ~/..., signs, and dispatches ActionUpdateMachineConfig via addParentDirectoryToAllowedRoots", async () => {
    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionGetMachineConfig) {
        return {
          payload: {
            home_dir: "/Users/cory",
            allowed_roots: ["/Users/cory/codes"],
          },
        };
      }
      return { payload: { ok: true } };
    });
    const signWriteEnvelope = vi.fn(async (_mid: string, _action: string, payload: unknown) => ({
      signed: true,
      payload,
    }));

    const res = await addParentDirectoryToAllowedRoots({
      client: { rpc } as unknown as Pick<HydraClient, "rpc">,
      vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as WriteSigner,
      machineId: "m1",
      parentDir: "~/.gemini/antigravity",
    });

    expect(res).toEqual({ ok: true });
    expect(rpc).toHaveBeenNthCalledWith(1, "m1", ActionGetMachineConfig, {});
    expect(signWriteEnvelope).toHaveBeenCalledWith("m1", ActionUpdateMachineConfig, {
      allowed_roots: ["/Users/cory/codes", "/Users/cory/.gemini/antigravity"],
    });
    expect(rpc).toHaveBeenNthCalledWith(2, "m1", ActionUpdateMachineConfig, {
      signed: true,
      payload: {
        allowed_roots: ["/Users/cory/codes", "/Users/cory/.gemini/antigravity"],
      },
    });
  });
});

describe("FileViewerModal mobile enhancements (virtualization, subdir create, attach, Workroom mounts)", () => {
  it("virtualizes large raw files instead of rendering every line, exposes subdir New File/Folder buttons, Attach button, and Workroom mount switcher", () => {
    const client = { rpc: vi.fn(async () => ({ payload: { entries: [] } })) } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as WriteSigner;
    const bigContent = Array.from({ length: 2000 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join(
      "\n"
    );
    const key = TEST_BIG_KEY;
    fileBlobCache.setFile(key, {
      machineId: "m1",
      data: {
        path: "src/big.ts",
        content: bigContent,
        encoding: "utf-8",
        mime_type: "text/plain",
        truncated: false,
        size: bigContent.length,
      },
    });

    const mounts: WorkroomWorkspaceMount[] = [
      { id: "repo-a", path: "/Users/dev/repo-a", label: "Repo A", access: "rw", is_primary: true },
      { id: "repo-b", path: "/Users/dev/repo-b", label: "Repo B", access: "ro", is_primary: false },
    ];

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerModal
          client={client}
          vault={vault}
          machine={makeMachine()}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          initialPath="src/big.ts"
          workroomMounts={mounts}
          onAttachToChat={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );

    // 1. Virtualized container renders only a bounded viewport slice (not all 2,000 lines!)
    expect(html).toContain('data-testid="modal-virtualized-lines"');
    const renderedRows = html.match(/data-index="/g) ?? [];
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(120);
    expect(html).toContain("const line_1 = 1;");
    expect(html).not.toContain("const line_1999 = 1999;");

    // 2. Subdirectory New File / New Folder buttons on directory rows
    expect(html).toContain('data-testid="modal-tree-new-file-src"');
    expect(html).toContain('data-testid="modal-tree-new-folder-src"');

    // 3. Attach to Chat button in header
    expect(html).toContain('data-testid="modal-file-attach-btn"');

    // 4. Workroom multi-mount switcher
    expect(html).toContain('data-testid="modal-workroom-mount-select"');
    expect(html).toContain("Repo A");
    expect(html).toContain("Repo B");
  });

  it("renders external badge with full path for external/~/ files and hides Attach button", () => {
    const client = { rpc: vi.fn(async () => ({ payload: { entries: [] } })) } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as WriteSigner;

    const extHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerModal
          client={client}
          vault={vault}
          machine={makeMachine()}
          machineId="m1"
          projectPath="~/.gemini/antigravity"
          initialPath="plan.md"
          isExternal
          onAttachToChat={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect(extHtml).toContain('data-testid="file-external-badge"');
    expect(extHtml).toContain("~/.gemini/antigravity/plan.md");
    expect(extHtml).not.toContain('data-testid="modal-file-attach-btn"');
  });

  it("exposes Files and Git Diff quick action buttons on WorkspaceView project cards and ProjectDetailView header", () => {
    const machine = makeMachine();
    const session = makeSession();

    const wsHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkspaceView
          machines={[machine]}
          sessions={[session]}
          selectedMachineId="m1"
          expandedProjectIds={{}}
          activeSessionKey={null}
          onToggleExpandProject={() => {}}
          onOpenProjectHistory={() => {}}
          onSelectSession={() => {}}
          onTogglePin={() => {}}
          onOpenAddMachine={() => {}}
          onOpenNewSession={() => {}}
        />
      </I18nProvider>
    );
    expect(wsHtml).toContain('data-testid="workspace-project-files-p-hydra"');
    expect(wsHtml).toContain('data-testid="workspace-project-diff-p-hydra"');

    const pdHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ProjectDetailView
          machine={machine}
          sessions={[session]}
          machineId="m1"
          projectId="p-hydra"
          agentFilter="all"
          showAutomated={false}
          activeSessionKey={null}
          onBack={() => {}}
          onChangeAgentFilter={() => {}}
          onToggleShowAutomated={() => {}}
          onSelectSession={() => {}}
          onTogglePin={() => {}}
          onOpenNewSession={() => {}}
        />
      </I18nProvider>
    );
    expect(pdHtml).toContain('data-testid="project-detail-files-btn"');
    expect(pdHtml).toContain('data-testid="project-detail-diff-btn"');
  });

  it("wires onAttachToChat through SessionChatModals to FileViewerModal for native session file modals", () => {
    const client = { rpc: vi.fn(async () => ({ payload: { entries: [] } })) } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as WriteSigner;
    const machine = makeMachine();
    const session = makeSession({ project_path: "/Users/dev/repo-a" });
    fileBlobCache.setFile(TEST_BIG_KEY, {
      machineId: "m1",
      data: {
        path: "src/big.ts",
        content: "export const ok = true;\n",
        encoding: "utf-8",
        mime_type: "text/plain",
        truncated: false,
        size: 24,
      },
    });

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <SessionChatModals
          client={client}
          vault={vault}
          machine={machine}
          session={session}
          messages={[]}
          fileModal={{ path: "src/big.ts", startLine: 1, endLine: 1 }}
          fileLinkCandidates={null}
          showDiff={false}
          rewindTarget={null}
          rewindBusy={false}
          rewindErr=""
          onRequestUnlock={() => {}}
          onAttachToChat={() => {}}
          onCloseFileModal={() => {}}
          onSelectFileLinkCandidate={() => {}}
          onCloseFileLinkCandidates={() => {}}
          onCloseDiff={() => {}}
          onCloseRewind={() => {}}
          onConfirmRewind={() => {}}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="file-viewer-modal"');
    expect(html).toContain('data-testid="modal-file-attach-btn"');
  });

  it("shows Download button for non-sensitive unsupported binaries and text files, never for 403 forbidden errors", () => {
    const client = { rpc: vi.fn(async () => ({ payload: { entries: [] } })) } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as WriteSigner;
    const machine = makeMachine();

    // Non-sensitive .zip binary -> unsupported binary card with Download File button
    fileBlobCache.setFile(TEST_ZIP_KEY, {
      machineId: "m1",
      data: {
        path: "dist/report.zip",
        content: "",
        encoding: "base64",
        mime_type: "application/zip",
        truncated: false,
        size: 8192,
      },
    });

    const zipContentHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerContent
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          filePath="dist/report.zip"
          onOpenFileLink={() => {}}
        />
      </I18nProvider>
    );
    expect(zipContentHtml).toContain('data-testid="file-unsupported-binary-card"');
    expect(zipContentHtml).toContain('data-testid="file-download-btn"');
    expect(zipContentHtml).toContain("Download File");

    const zipModalHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <FileViewerModal
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          initialPath="dist/report.zip"
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect(zipModalHtml).toContain('data-testid="file-unsupported-binary-card"');
    expect(zipModalHtml).toContain('data-testid="file-download-btn"');
    expect(zipModalHtml).toContain("下载文件");

    // Text/code file -> lightweight toolbar Download button
    fileBlobCache.setFile(TEST_BIG_KEY, {
      machineId: "m1",
      data: {
        path: "src/big.ts",
        content: "export const ok = true;\n",
        encoding: "utf-8",
        mime_type: "text/plain",
        truncated: false,
        size: 24,
      },
    });
    const textContentHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerContent
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          filePath="src/big.ts"
          onOpenFileLink={() => {}}
        />
      </I18nProvider>
    );
    expect(textContentHtml).toContain('data-testid="file-download-btn"');

    // 403 / ERR_PATH_FORBIDDEN error banner -> MUST NEVER render download button
    const forbiddenHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerErrorBanner
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          filePath=".env"
          error="ERR_PATH_FORBIDDEN: secret file .env is blocked"
          onAllowedRootAdded={() => {}}
        />
      </I18nProvider>
    );
    expect(forbiddenHtml).not.toContain('data-testid="file-download-btn"');
  });

  it("displays Symlink (read-only) badge and disables Edit button when file_read returns is_symlink: true", () => {
    const client = { rpc: vi.fn(async () => ({ payload: { entries: [] } })) } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as WriteSigner;
    const machine = makeMachine({ mode: "control", online: true });

    fileBlobCache.setFile(TEST_SYMLINK_KEY, {
      machineId: "m1",
      data: {
        path: "docs/link.md",
        content: "# Linked Doc\n",
        encoding: "utf-8",
        mime_type: "text/markdown",
        truncated: false,
        size: 13,
        is_symlink: true,
      } as unknown as import("@hydra/protocol").FileContentResponse,
    });

    const contentHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <FileViewerContent
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          filePath="docs/link.md"
          onOpenFileLink={() => {}}
        />
      </I18nProvider>
    );
    expect(contentHtml).toContain('data-testid="file-symlink-badge"');
    expect(contentHtml).toContain("Symlink (read-only)");
    expect(contentHtml).toMatch(/data-testid="file-mode-edit"[^>]*disabled=""/);
    expect(contentHtml).toContain("symbolic link and cannot be overwritten");

    const modalHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <FileViewerModal
          client={client}
          vault={vault}
          machine={machine}
          machineId="m1"
          projectPath="/Users/dev/repo-a"
          initialPath="docs/link.md"
          onClose={() => {}}
        />
      </I18nProvider>
    );
    expect(modalHtml).toContain('data-testid="file-symlink-badge"');
    expect(modalHtml).toContain("符号链接（只读）");
    expect(modalHtml).toMatch(/data-testid="modal-file-mode-edit"[^>]*disabled=""/);
  });
});
