import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { resolveWorkroomFileTarget } from "./coworkerFileLinks.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { translate } from "../../i18n/index.js";

function makeWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Hydra Room",
    status: "active",
    workspaces: [
      {
        id: "app",
        path: "/Users/dev/codes/app",
        label: "App",
        access: "rw",
        is_primary: true,
      },
    ],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [],
    message_count: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

describe("resolveWorkroomFileTarget", () => {
  it("resolves absolute paths with longest-prefix workspace & git worktree matching", () => {
    const room = makeWorkroom({
      workspaces: [
        {
          id: "mono",
          path: "/Users/dev/codes/mono",
          label: "Mono",
          access: "rw",
          is_primary: true,
        },
        {
          id: "sub-web",
          path: "/Users/dev/codes/mono/web",
          label: "Web",
          access: "rw",
          is_primary: false,
          git_worktree: {
            enabled: true,
            branch: "feat/x",
            worktree_path: "/Users/dev/codes/mono/.hydra/wt-web",
          },
        },
      ],
    });

    // Matches longest prefix (sub-web original path) and routes to its effective worktree path
    expect(
      resolveWorkroomFileTarget({ path: "/Users/dev/codes/mono/web/src/App.tsx" }, room)
    ).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/mono/.hydra/wt-web",
      filePath: "src/App.tsx",
      projectName: "Web",
      workspaceId: "sub-web",
      source: "workspace",
    });

    // Matches effective worktree path directly
    expect(
      resolveWorkroomFileTarget(
        { path: "/Users/dev/codes/mono/.hydra/wt-web/README.md" },
        room
      )
    ).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/mono/.hydra/wt-web",
      filePath: "README.md",
      projectName: "Web",
      workspaceId: "sub-web",
      source: "workspace",
    });
  });

  it("splits unmounted absolute paths into dirname + basename and rejects filesystem roots", () => {
    const emptyRoom = makeWorkroom({ workspaces: [] });

    expect(
      resolveWorkroomFileTarget({ path: "/Users/dev/other/report.pdf" }, emptyRoom)
    ).toEqual({
      ok: true,
      projectPath: "/Users/dev/other",
      filePath: "report.pdf",
      projectName: "other",
      source: "absolute",
    });

    expect(resolveWorkroomFileTarget({ path: "/root.txt" }, emptyRoom)).toEqual({
      ok: false,
      reason: "filesystem_root",
    });

    expect(resolveWorkroomFileTarget({ path: "C:\\root.txt" }, emptyRoom)).toEqual({
      ok: false,
      reason: "filesystem_root",
    });

    expect(resolveWorkroomFileTarget({ path: "C:\\work\\docs\\spec.pdf" }, emptyRoom)).toEqual({
      ok: true,
      projectPath: "C:\\work\\docs",
      filePath: "spec.pdf",
      projectName: "docs",
      source: "absolute",
    });
  });

  it("matches Windows drive absolute paths case-insensitively against mounted workspaces", () => {
    const winRoom = makeWorkroom({
      workspaces: [
        {
          id: "win-app",
          path: "C:\\Work\\Hydra",
          label: "Hydra",
          access: "rw",
          is_primary: true,
        },
      ],
    });

    expect(resolveWorkroomFileTarget({ path: "c:/work/hydra/docs/spec.md" }, winRoom)).toEqual({
      ok: true,
      projectPath: "C:\\Work\\Hydra",
      filePath: "docs/spec.md",
      projectName: "Hydra",
      workspaceId: "win-app",
      source: "workspace",
    });
  });

  it("routes relative paths by preferredWorkspaceId, non-primary workspace prefix, primary default, and rejects 0-workspace rooms", () => {
    const multiRoom = makeWorkroom({
      workspaces: [
        {
          id: "app",
          path: "/Users/dev/codes/app",
          label: "App",
          access: "rw",
          is_primary: true,
        },
        {
          id: "docs",
          path: "/Users/dev/codes/product-docs",
          label: "Docs",
          access: "ro",
          is_primary: false,
        },
      ],
    });

    // Explicit preferredWorkspaceId overrides default
    expect(resolveWorkroomFileTarget({ path: "guide.pdf" }, multiRoom, "docs")).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/product-docs",
      filePath: "guide.pdf",
      projectName: "Docs",
      workspaceId: "docs",
      source: "workspace",
    });

    // Prefix matches non-primary workspace id/label ("docs/spec.pdf") -> strips prefix
    expect(resolveWorkroomFileTarget({ path: "docs/spec.pdf" }, multiRoom)).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/product-docs",
      filePath: "spec.pdf",
      projectName: "Docs",
      workspaceId: "docs",
      source: "workspace",
    });

    // Default routes to Primary workspace
    expect(resolveWorkroomFileTarget({ path: "./src/index.ts" }, multiRoom)).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/app",
      filePath: "src/index.ts",
      projectName: "App",
      workspaceId: "app",
      source: "workspace",
    });

    // 0-workspace room fails cleanly with no_workspace
    expect(
      resolveWorkroomFileTarget({ path: "README.md" }, makeWorkroom({ workspaces: [] }))
    ).toEqual({
      ok: false,
      reason: "no_workspace",
    });

    // Traversal rejected
    expect(resolveWorkroomFileTarget({ path: "../../etc/passwd" }, multiRoom)).toEqual({
      ok: false,
      reason: "invalid_path",
    });
  });
});

describe("RoomFeedMessageCard Referenced Files chip bar", () => {
  function renderCard(bodyMd: string, workroom: WorkroomSummary, primaryPath: string): string {
    const msg: WorkroomMessage = {
      id: 77,
      room_id: workroom.id,
      sender_type: "coworker",
      sender_id: "swarm",
      recipients: ["owner"],
      kind: "message",
      body_md: bodyMd,
      created_at: 1700000100,
    };
    return renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={msg}
        workroom={workroom}
        primaryPath={primaryPath}
        isArchived={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={(k, p) => translate("en", k, p)}
        onToggleRefreshMarker={() => {}}
        onQuoteForward={() => {}}
        onOpenFileLink={() => {}}
        registerMessageNode={() => {}}
      />
    );
  }

  it("renders Referenced Files chips with semantic media kinds, line tags, multi-workspace selector, and >6 collapse toggle", () => {
    const multiRoom = makeWorkroom({
      workspaces: [
        { id: "app", path: "/Users/dev/codes/app", label: "App", access: "rw", is_primary: true },
        { id: "docs", path: "/Users/dev/codes/docs", label: "Docs", access: "ro", is_primary: false },
      ],
    });
    const body = [
      "Checked `src/App.tsx:42-60`, `docs/spec.md`, `assets/arch.png`, `out/report.pdf`, `README.md`, `config/app.yaml`, and `notes/todo.txt`.",
      "Ignored `go test ./...`, `.env`, `m.roster.Create`, and fenced code:",
      "```ts",
      'const fake = "/Users/dev/fake/ignored.pdf";',
      "```",
    ].join("\n");

    const html = renderCard(body, multiRoom, "/Users/dev/codes/app");
    expect(html).toContain('data-testid="feed-referenced-files-77"');
    expect(html).toContain('data-testid="feed-file-workspace-select-77"');
    expect(html).toContain('data-file-kind="code"');
    expect(html).toContain('data-file-kind="markdown"');
    expect(html).toContain('data-file-kind="image"');
    expect(html).toContain('data-file-kind="pdf"');
    expect(html).toContain(":L42-L60");
    // 7 valid files -> 6 visible + "+1 more" collapse toggle
    expect(html).toContain('data-testid="feed-referenced-files-toggle-77"');
    expect(html).toContain("+1 more");
    // Fenced code, secrets, and CLI commands never appear as chips
    expect(html).not.toContain('data-file-path="/Users/dev/fake/ignored.pdf"');
    expect(html).not.toContain('data-file-path=".env"');
    expect(html).not.toContain('data-file-path="go test ./..."');
  });

  it("disables relative file chips in 0-workspace rooms while allowing absolute paths", () => {
    const emptyRoom = makeWorkroom({ workspaces: [] });
    const body = "See `README.md` and `/Users/dev/demo/report.pdf`.";
    const html = renderCard(body, emptyRoom, "");

    expect(html).toContain('data-testid="feed-referenced-files-77"');
    expect(html).toContain('data-file-path="/Users/dev/demo/report.pdf"');
    expect(html).not.toContain('data-file-path="README.md"');
    expect(html).not.toContain('data-testid="feed-file-workspace-select-77"');
  });
});
