import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { resolveWorkroomFileTarget } from "./coworkerFileLinks.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { FileLinkCandidatesModal } from "../FileLinkCandidatesModal.js";
import {
  extractContextHintPaths,
  isLikelySecretRelativePath,
  joinDisplayFilePath,
  matchesRelativePathSuffix,
  resolveProjectFileLink,
  splitExternalFileTarget,
} from "../../utils/resolveProjectFileLink.js";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";

const protocolSpy = vi.hoisted(() => ({
  extractMessageFileReferences: null as ReturnType<typeof vi.fn> | null,
}));

vi.mock("@hydra/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hydra/protocol")>();
  const spy = vi.fn(actual.extractMessageFileReferences);
  protocolSpy.extractMessageFileReferences = spy;
  return {
    ...actual,
    extractMessageFileReferences: spy,
  };
});

const hookHarness = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    if (!hookHarness.active) {
      return (actual.useState as (i: unknown) => unknown)(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useMemo(fn, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useMemo,
    },
    useState,
    useMemo,
  };
});

afterEach(() => {
  hookHarness.active = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  protocolSpy.extractMessageFileReferences?.mockClear();
});

function findElement(
  node: React.ReactNode,
  pred: (el: React.ReactElement<Record<string, unknown>>) => boolean
): React.ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, pred);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (pred(el)) return el;
  return findElement(el.props.children as React.ReactNode, pred);
}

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

    // Preserves explicit absolute path pointing to original repo (never silently rewrites to worktree)
    expect(
      resolveWorkroomFileTarget({ path: "/Users/dev/codes/mono/web/src/App.tsx" }, room)
    ).toEqual({
      ok: true,
      projectPath: "/Users/dev/codes/mono/web",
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

    // Resolves ~/... home-relative paths as external targets without attaching to workspace
    expect(
      resolveWorkroomFileTarget({ path: "~/.gemini/antigravity/plan.md" }, room)
    ).toEqual({
      ok: true,
      projectPath: "~/.gemini/antigravity",
      filePath: "plan.md",
      projectName: "antigravity",
      source: "absolute",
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

  it("clamps long inline file paths and referenced file chips inside narrow RoomFeedMessageCard containers", () => {
    const room = makeWorkroom();
    const longAbsPath =
      "/Users/cory/Movies/Temp/very_long_subdirectory_name/measure_ab_tokens_comparison_report.py";
    const html = renderCard(`Check \`${longAbsPath}\` please.`, room, "/Users/dev/codes/app");

    // Card body wrapper clamps overflow on narrow screens
    expect(html).toContain(
      'class="min-w-0 overflow-hidden text-xs text-fg leading-relaxed [overflow-wrap:anywhere]"'
    );
    // Inline file chip truncates cleanly inside card width
    expect(html).toMatch(
      /<button[^>]*data-testid="inline-file-link"[^>]*class="[^"]*max-w-full min-w-0[^"]*"/
    );
    expect(html).toContain(`<span class="truncate min-w-0">${longAbsPath}</span>`);
    // Referenced file chip bar also bounds and truncates long filenames
    expect(html).toMatch(
      /<button[^>]*data-testid="feed-file-chip"[^>]*class="[^"]*max-w-full min-w-0[^"]*"/
    );
    expect(html).toContain(
      '<span class="font-mono font-medium truncate min-w-0 max-w-[180px] sm:max-w-[220px]">measure_ab_tokens_comparison_report.py</span>'
    );
  });

  it("memoizes extractMessageFileReferences across unrelated workroom updates (MF-1 perf regression)", () => {
    const spy = protocolSpy.extractMessageFileReferences!;
    spy.mockClear();

    const baseRoom = makeWorkroom({
      updated_at: 1700000100,
      message_count: 3,
      members: [
        {
          room_id: "rm-1",
          coworker_id: "swarm",
          display_name: "Swarm",
          scope_root: "",
          status: "idle",
          consecutive_failures: 0,
          last_read_msg_id: 77,
          joined_at: 1700000000,
          last_active_at: 1700000100,
        },
      ],
    });
    const msg: WorkroomMessage = {
      id: 77,
      room_id: baseRoom.id,
      sender_type: "coworker",
      sender_id: "swarm",
      recipients: ["owner"],
      kind: "message",
      body_md: "Please check `docs/spec.md` and `src/App.tsx:10`.",
      created_at: 1700000100,
    };
    const stableT: TranslateFn = (k, p) => translate("en", k, p);
    const noop = () => {};
    const cardFn = (
      RoomFeedMessageCard as unknown as {
        type: (p: React.ComponentProps<typeof RoomFeedMessageCard>) => React.ReactNode;
      }
    ).type;

    const getRefsBar = (room: WorkroomSummary, overrideMsg = msg, primary = "/Users/dev/codes/app") => {
      const tree = cardFn({
        msg: overrideMsg,
        workroom: room,
        primaryPath: primary,
        isArchived: false,
        expanded: false,
        isJumpHighlighted: false,
        locale: "en",
        t: stableT,
        onToggleRefreshMarker: noop,
        onQuoteForward: noop,
        onOpenFileLink: noop,
        registerMessageNode: noop,
      });
      return findElement(tree, (el) => {
        const memoType = el.type as { $$typeof?: symbol; type?: { name?: string } };
        return (
          memoType?.$$typeof === Symbol.for("react.memo") &&
          Boolean(memoType?.type?.name?.startsWith("FeedReferencedFilesBar"))
        );
      });
    };

    // 1. Initial render: FeedReferencedFilesBar is React.memo-wrapped and extracts once
    const bar1 = getRefsBar(baseRoom);
    expect(bar1).not.toBeNull();
    expect(bar1!.props).not.toHaveProperty("workroom");

    const barFn = (
      bar1!.type as unknown as {
        type: (p: Record<string, unknown>) => React.ReactNode;
      }
    ).type;

    hookHarness.active = true;
    hookHarness.cursor = 0;
    barFn(bar1!.props);
    expect(spy).toHaveBeenCalledTimes(1);

    // 2. Unrelated workroom changes (updated_at, message_count, member status) with same workspaces ref:
    //    FeedReferencedFilesBar receives strictly Object.is-equal props (React.memo bailout)
    //    AND even if re-executed, useMemo hits cache -> still called strictly once.
    const updatedRoomSameWorkspaces: WorkroomSummary = {
      ...baseRoom,
      updated_at: 1700000999,
      message_count: 99,
      members: [{ ...baseRoom.members[0]!, status: "running" }],
    };
    const bar2 = getRefsBar(updatedRoomSameWorkspaces);
    expect(bar2).not.toBeNull();
    for (const key of Object.keys(bar1!.props)) {
      expect(Object.is(bar1!.props[key], bar2!.props[key]), `prop ${key} must remain referentially equal`).toBe(
        true
      );
    }

    // 3. Even when WS snapshot replaces workspaces with a brand-new array reference,
    //    FeedReferencedFilesBar re-renders and hits useMemo([bodyMd, primaryPath]) -> STILL 1 call!
    const updatedRoomNewWorkspaces: WorkroomSummary = {
      ...updatedRoomSameWorkspaces,
      workspaces: baseRoom.workspaces.map((w) => ({ ...w })),
    };
    const bar3 = getRefsBar(updatedRoomNewWorkspaces);
    expect(bar3).not.toBeNull();
    hookHarness.cursor = 0;
    barFn(bar3!.props);
    expect(spy).toHaveBeenCalledTimes(1);

    // 4. Only when body_md or primaryPath changes does extraction recompute
    const bar4 = getRefsBar(updatedRoomNewWorkspaces, {
      ...msg,
      body_md: "Updated reference `README.md`.",
    });
    hookHarness.cursor = 0;
    barFn(bar4!.props);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe("resolveProjectFileLink & FileLinkCandidatesModal", () => {
  it("enforces strict path-boundary suffix matching and detects likely secret paths", () => {
    expect(matchesRelativePathSuffix("episodes/ep01/script-v1.md", "script-v1.md")).toBe(true);
    expect(matchesRelativePathSuffix("episodes/ep01/script-v1.md", "ep01/script-v1.md")).toBe(true);
    expect(matchesRelativePathSuffix("script-v1.md", "script-v1.md")).toBe(true);
    expect(matchesRelativePathSuffix("episodes/ep01/my-script-v1.md", "script-v1.md")).toBe(false);
    expect(matchesRelativePathSuffix("episodes/ep01/script-v1.md.bak", "script-v1.md")).toBe(false);
    expect(matchesRelativePathSuffix("../outside/script-v1.md", "script-v1.md")).toBe(false);
    expect(matchesRelativePathSuffix("episodes/EP01/Script-V1.md", "ep01/script-v1.md", true)).toBe(
      true
    );

    expect(isLikelySecretRelativePath(".env")).toBe(true);
    expect(isLikelySecretRelativePath("episodes/ep01/.env.local")).toBe(true);
    expect(isLikelySecretRelativePath("certs/server.key")).toBe(true);
    expect(isLikelySecretRelativePath("credentials.json")).toBe(true);
    expect(isLikelySecretRelativePath("episodes/credentials/token.yaml")).toBe(false);
    expect(isLikelySecretRelativePath(".env.example")).toBe(false);
    expect(isLikelySecretRelativePath("deploy/.env.sample")).toBe(false);
    expect(isLikelySecretRelativePath(".env.template")).toBe(false);
    expect(isLikelySecretRelativePath(".env.dist")).toBe(false);
    expect(isLikelySecretRelativePath(".env.schema")).toBe(false);
    expect(isLikelySecretRelativePath(".my.cnf")).toBe(true);
    expect(isLikelySecretRelativePath(".git/config")).toBe(true);
    expect(isLikelySecretRelativePath("sub/.git/config")).toBe(true);
    expect(isLikelySecretRelativePath("episodes/ep01/script-v1.md")).toBe(false);

    expect(splitExternalFileTarget("~/.gemini/plan.md")).toEqual({
      projectPath: "~/.gemini",
      filePath: "plan.md",
      fullPath: "~/.gemini/plan.md",
      projectName: ".gemini",
      isHomeRelative: true,
    });
    expect(splitExternalFileTarget("~/notes.md")).toEqual({
      projectPath: "~",
      filePath: "notes.md",
      fullPath: "~/notes.md",
      projectName: "~",
      isHomeRelative: true,
    });
    expect(splitExternalFileTarget("/Users/cory/docs/spec.pdf")).toEqual({
      projectPath: "/Users/cory/docs",
      filePath: "spec.pdf",
      fullPath: "/Users/cory/docs/spec.pdf",
      projectName: "docs",
      isHomeRelative: false,
    });
    expect(splitExternalFileTarget("/a.txt")).toBeNull();
    expect(splitExternalFileTarget("src/App.tsx")).toBeNull();
    expect(joinDisplayFilePath("~/.gemini", "plan.md")).toBe("~/.gemini/plan.md");
    expect(joinDisplayFilePath("/Users/cory/docs", "spec.pdf")).toBe("/Users/cory/docs/spec.pdf");
  });

  it("resolves unique subdir/cross-workspace matches, flags duplicates with context-hint boost, and guards secret/missing paths", async () => {
    const rpc = vi.fn(
      async (_mid: string, _action: string, payload: { project_path: string; query: string }) => {
        if (payload.query === "script-v1.md" && payload.project_path === "/ws/primary") {
          return {
            payload: {
              entries: [
                { name: "script-v1.md.bak", path: "episodes/ep01/script-v1.md.bak", is_dir: false },
                { name: "script-v1.md", path: "episodes/ep01/script-v1.md", is_dir: false },
              ],
              truncated: false,
            },
          };
        }
        if (payload.query === "dup.md") {
          if (payload.project_path === "/ws/primary") {
            return {
              payload: {
                entries: [{ name: "dup.md", path: "ep01/dup.md", is_dir: false }],
                truncated: false,
              },
            };
          }
          return {
            payload: {
              entries: [{ name: "dup.md", path: "ep02/dup.md", is_dir: false }],
              truncated: false,
            },
          };
        }
        return { payload: { entries: [], truncated: false } };
      }
    );

    const roots = [
      { projectPath: "/ws/primary", projectName: "Primary", workspaceId: "ws1", isPrimary: true },
      { projectPath: "/ws/secondary", projectName: "Secondary", workspaceId: "ws2", isPrimary: false },
    ];

    const mockClient = { rpc } as unknown as Pick<HydraClient, "rpc">;

    // 1. Unique exact-boundary subdir match ignores .bak noise
    const single = await resolveProjectFileLink({
      client: mockClient,
      machineId: "m1",
      link: { path: "script-v1.md", startLine: 4 },
      roots,
    });
    expect(single).toEqual({
      kind: "open",
      candidate: expect.objectContaining({
        projectPath: "/ws/primary",
        filePath: "episodes/ep01/script-v1.md",
      }),
      link: { path: "episodes/ep01/script-v1.md", startLine: 4 },
    });

    // 2. Cross-workspace duplicates surface ambiguity picker with context-hint boosting
    const hints = extractContextHintPaths(["Earlier we edited `ep02/dup.md`."], "/ws/primary");
    const ambig = await resolveProjectFileLink({
      client: mockClient,
      machineId: "m1",
      link: { path: "dup.md" },
      roots,
      contextHintPaths: hints,
    });
    expect(ambig.kind).toBe("ambiguous");
    if (ambig.kind === "ambiguous") {
      expect(ambig.candidates.map((c) => `${c.projectName}:${c.filePath}`)).toEqual([
        "Secondary:ep02/dup.md",
        "Primary:ep01/dup.md",
      ]);
      expect(ambig.candidates[0]?.matchedContextHint).toBe(true);
    }

    // 3. Missing non-secret file returns not_found
    const missing = await resolveProjectFileLink({
      client: mockClient,
      machineId: "m1",
      link: { path: "does-not-exist.md" },
      roots,
      directFallback: { projectPath: "/ws/primary", projectName: "Primary", filePath: "does-not-exist.md" },
    });
    expect(missing.kind).toBe("not_found");

    // 4. Explicit secret filename falls back to direct target so backend ERR_PATH_FORBIDDEN fires
    const secretRes = await resolveProjectFileLink({
      client: mockClient,
      machineId: "m1",
      link: { path: ".env" },
      roots,
      directFallback: { projectPath: "/ws/primary", projectName: "Primary", filePath: ".env" },
    });
    expect(secretRes.kind).toBe("open");
    if (secretRes.kind === "open") {
      expect(secretRes.candidate.filePath).toBe(".env");
    }
  });

  it("renders FileLinkCandidatesModal cleanly in EN and zh-CN with context badges and zero raw i18n keys", () => {
    const state = {
      requestedPath: "script-v1.md",
      link: { path: "script-v1.md", startLine: 2 },
      candidates: [
        {
          projectPath: "/ws/a",
          projectName: "Repo A",
          filePath: "episodes/ep01/script-v1.md",
          isPrimary: true,
          matchedContextHint: true,
        },
        {
          projectPath: "/ws/b",
          projectName: "Repo B",
          filePath: "episodes/ep02/script-v1.md",
          isPrimary: false,
        },
      ],
    };

    for (const loc of ["en", "zh-CN"] as const) {
      const html = renderToStaticMarkup(
        <I18nProvider initialLocale={loc}>
          <FileLinkCandidatesModal state={state} onSelect={() => {}} onClose={() => {}} />
        </I18nProvider>
      );
      expect(html).toContain('data-testid="file-link-candidates-modal"');
      expect(html).toContain('role="listbox"');
      expect(html).toContain('role="option"');
      expect(html).toContain('data-candidate-path="episodes/ep01/script-v1.md"');
      expect(html).toContain('data-candidate-path="episodes/ep02/script-v1.md"');
      expect(html).toContain('data-testid="file-link-candidate-context-badge"');
      expect(html).toContain("Repo A");
      expect(html).toContain("Repo B");
      expect(html).not.toContain("files.linkCandidates");
    }
  });
});
