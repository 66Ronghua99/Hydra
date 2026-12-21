import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  HydraClient,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import {
  RightFileTreeSidebar,
  buildRightFileTreeSwitcherGroups,
} from "./RightFileTreeSidebar.js";
import type {
  ActiveProjectContext,
  ResolvedRightFileTreeContext,
} from "../workbench/types.js";

function makeStubClient(): HydraClient {
  return {
    rpc: vi.fn().mockResolvedValue({ payload: { entries: [] } }),
  } as unknown as HydraClient;
}

const isolatedMount: WorkroomWorkspaceMount = {
  id: "ws-hydra",
  path: "/Users/cory/codes/Hydra",
  label: "Hydra",
  access: "rw",
  is_primary: true,
  git_worktree: {
    enabled: true,
    branch: "workroom/rm-1",
    base_ref: "dev",
    worktree_path: "/Users/cory/.hydra/workroom-worktrees/rm-1/ws-hydra",
  },
};

const docsMount: WorkroomWorkspaceMount = {
  id: "ws-docs",
  path: "/Users/cory/codes/DocsRepo",
  label: "DocsRepo",
  access: "ro",
  is_primary: false,
};

const activeWorktreeProject: ActiveProjectContext = {
  machineId: "m1",
  projectPath: "/Users/cory/.hydra/workroom-worktrees/rm-1/ws-hydra",
  projectName: "Hydra",
  roomId: "rm-1",
  roomTitle: "Mega Cooking",
  mountId: "ws-hydra",
  mountAccess: "rw",
  isPrimaryMount: true,
  isIsolatedWorktree: true,
  branch: "workroom/rm-1",
  sourcePath: "/Users/cory/codes/Hydra",
};

const availableProjects: ActiveProjectContext[] = [
  {
    machineId: "m1",
    projectId: "p-hydra",
    projectName: "Hydra",
    projectPath: "/Users/cory/codes/Hydra",
  },
  {
    machineId: "m1",
    projectId: "p-docs",
    projectName: "DocsRepo",
    projectPath: "/Users/cory/codes/DocsRepo",
  },
  {
    machineId: "m1",
    projectId: "p-other",
    projectName: "OtherRepo",
    projectPath: "/Users/cory/codes/OtherRepo",
  },
];

describe("RightFileTreeSidebar switcher grouping & deduplication", () => {
  it("pins Current Workroom mounts at top and deduplicates Other Projects by effective path", () => {
    const groups = buildRightFileTreeSwitcherGroups(
      {
        machineId: "m1",
        roomId: "rm-1",
        roomTitle: "Mega Cooking",
        mounts: [isolatedMount, docsMount],
        selectedMountId: "ws-hydra",
      },
      availableProjects,
      activeWorktreeProject
    );

    expect(groups.workroomTitle).toBe("Mega Cooking");
    expect(groups.workroomMounts.map((m) => m.mountId)).toEqual([
      "ws-hydra",
      "ws-docs",
    ]);
    expect(groups.workroomMounts[0]?.isSelected).toBe(true);
    expect(groups.workroomMounts[1]?.isSelected).toBe(false);

    // DocsRepo shares effective path `/Users/cory/codes/DocsRepo` -> deduplicated out of Other Projects!
    // Source `/Users/cory/codes/Hydra` has a DIFFERENT path from isolated worktree -> kept in Other Projects alongside OtherRepo!
    expect(groups.otherProjects.map((p) => p.context.projectPath)).toEqual([
      "/Users/cory/codes/Hydra",
      "/Users/cory/codes/OtherRepo",
    ]);
  });
});

describe("RightFileTreeSidebar compact header, isolated worktree UI & empty states", () => {
  it("renders isolated worktree header with branch, Isolated badge, dual-path Tooltip (zero native title), and multi-workspace switcher in EN & zh-CN", () => {
    const resolved: ResolvedRightFileTreeContext = {
      project: activeWorktreeProject,
      source: "workroom",
      autoProject: activeWorktreeProject,
      autoSource: "workroom",
      activeWorkroom: {
        machineId: "m1",
        roomId: "rm-1",
        roomTitle: "Mega Cooking",
        mounts: [isolatedMount, docsMount],
        selectedMountId: "ws-hydra",
      },
      emptyReason: null,
    };

    const enHtml = renderToStaticMarkup(
      <RightFileTreeSidebar
        client={makeStubClient()}
        resolvedContext={resolved}
        availableProjects={availableProjects}
        selectedFilePath={null}
        onSelectWorkroomMount={vi.fn()}
        onSelectProject={vi.fn()}
        onReturnToAuto={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenDiff={vi.fn()}
        onClose={vi.fn()}
        initialSwitcherOpen={true}
      />
    );

    // Row 1: Switcher trigger + Workroom pill (no Back button in Auto mode)
    expect(enHtml).toContain('data-testid="files-context-switcher-btn"');
    expect(enHtml).toContain('data-testid="files-context-source-badge"');
    expect(enHtml).toContain('data-source="workroom"');
    expect(enHtml).toContain(">Workroom<");
    expect(enHtml).not.toContain('data-testid="files-return-to-auto-btn"');

    // Row 2: Isolated worktree branch + Isolated micro-badge + dual-path aria-label (no native title=)
    expect(enHtml).toContain('data-testid="files-worktree-indicator"');
    expect(enHtml).toContain("workroom/rm-1");
    expect(enHtml).toContain('data-testid="files-isolated-badge"');
    expect(enHtml).toContain(">Isolated<");
    expect(enHtml).toContain(
      "Worktree: /Users/cory/.hydra/workroom-worktrees/rm-1/ws-hydra · Source: /Users/cory/codes/Hydra"
    );
    expect(enHtml).not.toMatch(/data-testid="files-worktree-indicator"[^>]*title="/);
    expect(enHtml).not.toMatch(/data-testid="files-context-path"[^>]*title="/);

    // Switcher Popover groups + badges
    expect(enHtml).toContain('data-testid="files-switcher-workroom-group"');
    expect(enHtml).toContain("Current Workroom (Mega Cooking)");
    expect(enHtml).toContain("Primary");
    expect(enHtml).toContain("Isolated · workroom/rm-1");
    expect(enHtml).toContain(">RO<");
    expect(enHtml).toContain('data-testid="files-switcher-other-projects-group"');
    expect(enHtml).toContain("Other Projects on Machine");
    expect(enHtml).toContain("OtherRepo");

    // Semantic theme tokens only: no hardcoded hex or slate/gray utilities
    expect(enHtml).not.toMatch(/\b(?:slate|gray|zinc)-\d{2,3}\b/);

    // zh-CN parity
    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <RightFileTreeSidebar
          client={makeStubClient()}
          resolvedContext={resolved}
          availableProjects={availableProjects}
          selectedFilePath={null}
          onSelectWorkroomMount={vi.fn()}
          onSelectProject={vi.fn()}
          onReturnToAuto={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenDiff={vi.fn()}
          onClose={vi.fn()}
          initialSwitcherOpen={true}
        />
      </I18nProvider>
    );
    expect(zhHtml).toContain(">协作室<");
    expect(zhHtml).toContain(">隔离<");
    expect(zhHtml).toContain("当前协作室（Mega Cooking）");
    expect(zhHtml).toContain("隔离 · workroom/rm-1");
    expect(zhHtml).toContain("本机其他项目");
  });

  it("renders Manual source pill with one-click Back button only when autoProject exists", () => {
    const manualProj = availableProjects[2]!;
    const manualWithAuto: ResolvedRightFileTreeContext = {
      project: manualProj,
      source: "manual",
      autoProject: activeWorktreeProject,
      autoSource: "workroom",
      activeWorkroom: null,
      emptyReason: null,
    };

    const enHtml = renderToStaticMarkup(
      <RightFileTreeSidebar
        client={makeStubClient()}
        resolvedContext={manualWithAuto}
        availableProjects={availableProjects}
        selectedFilePath={null}
        onSelectProject={vi.fn()}
        onReturnToAuto={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenDiff={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(enHtml).toContain('data-source="manual"');
    expect(enHtml).toContain(">Manual<");
    expect(enHtml).toContain('data-testid="files-return-to-auto-btn"');
    expect(enHtml).toContain(">Back<");

    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <RightFileTreeSidebar
          client={makeStubClient()}
          resolvedContext={manualWithAuto}
          availableProjects={availableProjects}
          selectedFilePath={null}
          onSelectProject={vi.fn()}
          onReturnToAuto={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenDiff={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );
    expect(zhHtml).toContain(">手动<");
    expect(zhHtml).toContain(">回到当前<");

    // Manual from an empty context (autoProject === null) hides Back button
    const manualNoAuto: ResolvedRightFileTreeContext = {
      ...manualWithAuto,
      autoProject: null,
      autoSource: null,
    };
    const noBackHtml = renderToStaticMarkup(
      <RightFileTreeSidebar
        client={makeStubClient()}
        resolvedContext={manualNoAuto}
        availableProjects={availableProjects}
        selectedFilePath={null}
        onSelectProject={vi.fn()}
        onReturnToAuto={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenDiff={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(noBackHtml).toContain(">Manual<");
    expect(noBackHtml).not.toContain('data-testid="files-return-to-auto-btn"');
  });

  it("renders explicit empty states for workroom_no_workspace, roster_view, and no_focused_project with machine projects list", () => {
    const cases: Array<{
      reason: ResolvedRightFileTreeContext["emptyReason"];
      enText: string;
      zhText: string;
    }> = [
      {
        reason: "workroom_no_workspace",
        enText: "discussion-only",
        zhText: "纯讨论室",
      },
      {
        reason: "roster_view",
        enText: "Team Roster is not bound to a repository",
        zhText: "团队阵容视图未绑定具体仓库",
      },
      {
        reason: "no_focused_project",
        enText: "No project is currently focused",
        zhText: "当前未聚焦具体项目",
      },
    ];

    for (const c of cases) {
      const resolved: ResolvedRightFileTreeContext = {
        project: null,
        source: null,
        autoProject: null,
        autoSource: null,
        activeWorkroom: null,
        emptyReason: c.reason,
      };
      const enHtml = renderToStaticMarkup(
        <RightFileTreeSidebar
          client={makeStubClient()}
          resolvedContext={resolved}
          availableProjects={availableProjects}
          selectedFilePath={null}
          onSelectProject={vi.fn()}
          onOpenFile={vi.fn()}
          onOpenDiff={vi.fn()}
          onClose={vi.fn()}
        />
      );
      expect(enHtml).toContain(`data-empty-reason="${c.reason}"`);
      expect(enHtml).toContain(c.enText);
      expect(enHtml).toContain("OtherRepo");

      const zhHtml = renderToStaticMarkup(
        <I18nProvider initialLocale="zh-CN">
          <RightFileTreeSidebar
            client={makeStubClient()}
            resolvedContext={resolved}
            availableProjects={availableProjects}
            selectedFilePath={null}
            onSelectProject={vi.fn()}
            onOpenFile={vi.fn()}
            onOpenDiff={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>
      );
      expect(zhHtml).toContain(c.zhText);
    }
  });
});
