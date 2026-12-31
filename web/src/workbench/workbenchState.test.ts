import { describe, expect, it } from "vitest";
import type { SessionSummary, WorkroomWorkspaceMount } from "@hydra/protocol";
import type { CoworkersContextSnapshot } from "./types.js";
import { EXTERNAL_FILE_PROJECT_MARKER } from "../utils/resolveProjectFileLink.js";
import { buildWorkbenchTabTooltipData } from "../components/workbenchTabBarHelpers.js";
import {
  bindUnscopedSectionTabsToMachine,
  clampSplitRatio,
  closeWorkbenchTab,
  closeWorkbenchTabsForRemovedMachines,
  computeWorkbenchFocusContextKey,
  coworkersTab,
  createInitialWorkbenchState,
  diffTab,
  fileTab,
  focusWorkbenchPane,
  getActiveTab,
  inboxTab,
  moveTabToOtherPane,
  openWorkbenchTab,
  projectContextFromWorkroomMount,
  projectTab,
  rebindWorkbenchSessionTab,
  renameWorkbenchSessionTab,
  reorderOrMoveWorkbenchTab,
  resolveActiveProjectContext,
  resolveCoworkersContextForWorkbench,
  resolveFocusedTabProjectContext,
  resolveRightFileTreeState,
  selectWorkbenchTab,
  sessionTabFromSummary,
  splitActivePaneTab,
  tasksTab,
} from "./workbenchState.js";

const mockSession = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  machine_id: "m1",
  agent_type: "agy",
  project_id: "p1",
  project_name: "Hydra",
  project_path: "/Users/cory/codes/Hydra",
  is_git_repo: true,
  session_id: "s1",
  title: "Workbench design",
  status: "idle",
  control_mode: "managed",
  last_content_seq: 4,
  last_read_seq: 4,
  has_unread: false,
  watched: false,
  last_completed_at: 1000,
  ...over,
});

describe("Desktop Workbench state machine", () => {
  it("opens, deduplicates, and focuses tabs cleanly in primary pane", () => {
    let st = createInitialWorkbenchState();
    expect(st.panes).toHaveLength(1);
    expect(getActiveTab(st)?.kind).toBe("inbox");

    const sTab = sessionTabFromSummary(mockSession());
    st = openWorkbenchTab(st, sTab);
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox", sTab.id]);
    expect(st.panes[0].activeTabId).toBe(sTab.id);

    // Opening the same file tab updates highlight in-place without duplicating
    const f1 = fileTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      filePath: "README.md",
      highlightStart: 10,
      highlightEnd: 15,
    });
    st = openWorkbenchTab(st, f1);
    const f1Updated = fileTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      filePath: "README.md",
      highlightStart: 42,
      highlightEnd: 42,
    });
    st = openWorkbenchTab(st, f1Updated);
    expect(st.panes[0].tabs).toHaveLength(3);
    const active = getActiveTab(st);
    expect(active?.kind === "file" && active.highlightStart).toBe(42);
  });

  it("opens side split pane, moves tabs across panes, and auto-collapses empty split", () => {
    let st = createInitialWorkbenchState();
    const sTab = sessionTabFromSummary(mockSession());
    const dTab = diffTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
    });

    st = openWorkbenchTab(st, sTab, "active");
    st = openWorkbenchTab(st, dTab, "side");

    expect(st.panes).toHaveLength(2);
    expect(st.activePaneId).toBe("secondary");
    expect(st.panes[0].activeTabId).toBe(sTab.id);
    expect(st.panes[1].activeTabId).toBe(dTab.id);

    // Closing the only tab in secondary auto-collapses back to single pane
    st = closeWorkbenchTab(st, "secondary", dTab.id);
    expect(st.panes).toHaveLength(1);
    expect(st.activePaneId).toBe("primary");
    expect(st.panes[0].activeTabId).toBe(sTab.id);

    // Split active tab and move tab across panes
    st = splitActivePaneTab(st, "primary");
    expect(st.panes).toHaveLength(2);
    st = focusWorkbenchPane(st, "primary");
    st = selectWorkbenchTab(st, "primary", "inbox");
    st = moveTabToOtherPane(st, "primary", "inbox");
    expect(st.panes[1].tabs.some((t) => t.id === "inbox")).toBe(true);
    expect(st.panes[0].tabs.some((t) => t.id === "inbox")).toBe(false);
  });

  it("promotes secondary pane to primary when primary pane is emptied, and restores Inbox if all tabs close", () => {
    let st = createInitialWorkbenchState();
    const fTab = fileTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      filePath: "AGENTS.md",
    });
    st = openWorkbenchTab(st, fTab, "side");
    st = closeWorkbenchTab(st, "primary", "inbox");
    expect(st.panes).toHaveLength(1);
    expect(st.panes[0].id).toBe("primary");
    expect(st.panes[0].activeTabId).toBe(fTab.id);

    st = closeWorkbenchTab(st, "primary", fTab.id);
    expect(st.panes).toHaveLength(1);
    expect(st.panes[0].activeTabId).toBe("inbox");
  });

  it("resolves active project context from active pane or sibling split pane and clamps split ratio", () => {
    let st = createInitialWorkbenchState();
    expect(resolveActiveProjectContext(st)).toBeNull();

    const pTab = projectTab({
      machineId: "m1",
      projectId: "p1",
      projectName: "Hydra",
      projectPath: "/Users/cory/codes/Hydra",
    });
    st = openWorkbenchTab(st, pTab, "side");
    expect(resolveActiveProjectContext(st)).toEqual({
      machineId: "m1",
      projectId: "p1",
      projectName: "Hydra",
      projectPath: "/Users/cory/codes/Hydra",
    });

    // Even when Inbox is focused in primary, sibling project tab supplies right file-tree context
    st = focusWorkbenchPane(st, "primary");
    expect(resolveActiveProjectContext(st)?.projectName).toBe("Hydra");

    expect(clampSplitRatio(0.1)).toBe(0.25);
    expect(clampSplitRatio(0.95)).toBe(0.75);
    expect(clampSplitRatio(Number.NaN)).toBe(0.5);
  });

  it("reorders tabs within a pane and moves tabs across panes (including drag-to-split and collapse)", () => {
    let st = createInitialWorkbenchState();
    const sTab = sessionTabFromSummary(mockSession());
    const fTab = fileTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      filePath: "README.md",
    });
    const dTab = diffTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
    });
    st = openWorkbenchTab(st, sTab);
    st = openWorkbenchTab(st, fTab);
    st = openWorkbenchTab(st, dTab);
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox", sTab.id, fTab.id, dTab.id]);

    // Move first tab ("inbox") to index 3 (after fTab)
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: "inbox",
      toPaneId: "primary",
      toIndex: 3,
    });
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([sTab.id, fTab.id, "inbox", dTab.id]);
    expect(st.panes[0].activeTabId).toBe("inbox");

    // Move last tab (dTab) to index 0
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: dTab.id,
      toPaneId: "primary",
      toIndex: 0,
    });
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([dTab.id, sTab.id, fTab.id, "inbox"]);

    // Drag fTab onto "secondary" while single-pane -> opens split pane with fTab
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: fTab.id,
      toPaneId: "secondary",
    });
    expect(st.panes).toHaveLength(2);
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([dTab.id, sTab.id, "inbox"]);
    expect(st.panes[1].tabs.map((t) => t.id)).toEqual([fTab.id]);
    expect(st.activePaneId).toBe("secondary");

    // Drag dTab from primary into secondary at index 0 -> inserts before fTab
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: dTab.id,
      toPaneId: "secondary",
      toIndex: 0,
    });
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([sTab.id, "inbox"]);
    expect(st.panes[1].tabs.map((t) => t.id)).toEqual([dTab.id, fTab.id]);
    expect(st.panes[1].activeTabId).toBe(dTab.id);

    // Dragging the last remaining tab out of a pane collapses back to single primary pane
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "secondary",
      tabId: dTab.id,
      toPaneId: "primary",
      toIndex: 1,
    });
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "secondary",
      tabId: fTab.id,
      toPaneId: "primary",
      toIndex: 0,
    });
    expect(st.panes).toHaveLength(1);
    expect(st.panes[0].id).toBe("primary");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([fTab.id, sTab.id, dTab.id, "inbox"]);
  });

  it("handles drag edge cases: no-op drop, single-tab split refusal, inactive cross-pane move, and duplicate tab dedupe", () => {
    // 1. Single-tab pane refuses drag-to-split
    const single = createInitialWorkbenchState();
    expect(
      reorderOrMoveWorkbenchTab(single, {
        fromPaneId: "primary",
        tabId: "inbox",
        toPaneId: "secondary",
      })
    ).toBe(single);

    // 2. Same-position drop on active focused tab is a true no-op
    const sTab = sessionTabFromSummary(mockSession());
    const fTab = fileTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
      filePath: "README.md",
    });
    let st = openWorkbenchTab(single, sTab);
    st = openWorkbenchTab(st, fTab);
    // Tabs: [inbox, sTab, fTab], active: fTab (index 2)
    expect(
      reorderOrMoveWorkbenchTab(st, {
        fromPaneId: "primary",
        tabId: fTab.id,
        toPaneId: "primary",
        toIndex: 2,
      })
    ).toBe(st);
    expect(
      reorderOrMoveWorkbenchTab(st, {
        fromPaneId: "primary",
        tabId: fTab.id,
        toPaneId: "primary",
        toIndex: 3,
      })
    ).toBe(st);

    // 3. Split duplicates active tab (fTab) into secondary, then drag fTab from primary into secondary -> deduplicates cleanly
    st = splitActivePaneTab(st, "primary");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox", sTab.id, fTab.id]);
    expect(st.panes[1].tabs.map((t) => t.id)).toEqual([fTab.id]);

    // First drag inactive tab ("inbox") from primary to secondary -> primary activeTabId stays fTab
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: "inbox",
      toPaneId: "secondary",
      toIndex: 0,
    });
    expect(st.panes[0].activeTabId).toBe(fTab.id);
    expect(st.panes[1].tabs.map((t) => t.id)).toEqual(["inbox", fTab.id]);

    // Now drag duplicate fTab from primary into secondary at index 0 -> deduplicated & moved to index 0
    st = reorderOrMoveWorkbenchTab(st, {
      fromPaneId: "primary",
      tabId: fTab.id,
      toPaneId: "secondary",
      toIndex: 0,
    });
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([sTab.id]);
    expect(st.panes[1].tabs.map((t) => t.id)).toEqual([fTab.id, "inbox"]);
    expect(st.panes[1].activeTabId).toBe(fTab.id);
  });

  it("opens, deduplicates, and closes standalone tasks tab cleanly", () => {
    let st = createInitialWorkbenchState();
    const tTab = tasksTab();
    expect(tTab.title).toBe("Workflow");
    st = openWorkbenchTab(st, tTab, "active");
    expect(getActiveTab(st)?.kind).toBe("tasks");
    expect(st.panes[0].tabs.filter((t) => t.kind === "tasks")).toHaveLength(1);

    // Re-opening tasksTab focuses without duplicating.
    st = openWorkbenchTab(st, tasksTab(), "active");
    expect(st.panes[0].tabs.filter((t) => t.kind === "tasks")).toHaveLength(1);

    st = closeWorkbenchTab(st, "primary", tTab.id);
    expect(st.panes[0].tabs.some((t) => t.kind === "tasks")).toBe(false);
  });

  it("opens, deduplicates, and closes standalone coworkers tab cleanly", () => {
    let st = createInitialWorkbenchState();
    const cTab = coworkersTab();
    expect(cTab).toEqual({ id: "coworkers", kind: "coworkers", title: "Coworkers" });
    st = openWorkbenchTab(st, cTab, "active");
    expect(getActiveTab(st)?.kind).toBe("coworkers");
    expect(st.panes[0].tabs.filter((t) => t.kind === "coworkers")).toHaveLength(1);
    expect(resolveActiveProjectContext(st)).toBeNull();

    // Re-opening coworkersTab focuses without duplicating.
    st = openWorkbenchTab(st, coworkersTab(), "active");
    expect(st.panes[0].tabs.filter((t) => t.kind === "coworkers")).toHaveLength(1);

    st = closeWorkbenchTab(st, "primary", cTab.id);
    expect(st.panes[0].tabs.some((t) => t.kind === "coworkers")).toBe(false);
  });

  it("prevents pure discussion workrooms and Team Roster from bleeding into background sessions or sibling panes", () => {
    let st = createInitialWorkbenchState();
    const bgSession = sessionTabFromSummary(
      mockSession({ project_name: "Hydra", project_path: "/Users/cory/codes/Hydra" })
    );
    const siblingDiff = diffTab({
      machineId: "m1",
      projectPath: "/Users/cory/codes/Hydra",
      projectName: "Hydra",
    });

    // Primary has [inbox, bgSession, coworkers], Secondary has [siblingDiff]
    st = openWorkbenchTab(st, bgSession, "active");
    st = openWorkbenchTab(st, siblingDiff, "side");
    st = focusWorkbenchPane(st, "primary");
    st = openWorkbenchTab(st, coworkersTab(), "active");
    expect(getActiveTab(st)?.kind).toBe("coworkers");
    expect(resolveFocusedTabProjectContext(st)).toBeNull();

    // 1. Pure discussion room (0 mounts) -> empty with workroom_no_workspace (NEVER bleeds into Hydra)
    const pureDiscussionCtx: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-discuss",
      roomTitle: "Strategy Chat",
      mounts: [],
      primaryMountId: null,
    };
    const discussRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: pureDiscussionCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(discussRes.project).toBeNull();
    expect(discussRes.source).toBeNull();
    expect(discussRes.autoProject).toBeNull();
    expect(discussRes.emptyReason).toBe("workroom_no_workspace");

    // 2. Team Roster -> empty with roster_view (NEVER bleeds into Hydra)
    const rosterCtx: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "roster",
      roomId: null,
      roomTitle: "",
      mounts: [],
      primaryMountId: null,
    };
    const rosterRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: rosterCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(rosterRes.project).toBeNull();
    expect(rosterRes.source).toBeNull();
    expect(rosterRes.emptyReason).toBe("roster_view");

    // 3. Focusing secondary Diff tab immediately binds to Tab context (Hydra)
    st = focusWorkbenchPane(st, "secondary");
    const diffRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: pureDiscussionCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(diffRes.project?.projectPath).toBe("/Users/cory/codes/Hydra");
    expect(diffRes.source).toBe("tab");
  });

  it("tracks multi-workspace room selection (selectedMountByRoomId) and isolated worktree metadata as Auto", () => {
    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, coworkersTab(), "active");

    const mount1: WorkroomWorkspaceMount = {
      id: "ws-hydra",
      path: "/Users/cory/codes/Hydra",
      label: "Hydra",
      access: "rw",
      is_primary: true,
      git_worktree: {
        enabled: true,
        branch: "workroom/rm-multi",
        base_ref: "dev",
        worktree_path: "/Users/cory/.hydra/workroom-worktrees/rm-multi/ws-hydra",
      },
    };
    const mount2: WorkroomWorkspaceMount = {
      id: "ws-docs",
      path: "/Users/cory/codes/DocsRepo",
      label: "DocsRepo",
      access: "ro",
      is_primary: false,
    };

    const multiCtx: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-multi",
      roomTitle: "Multi Repo Room",
      mounts: [mount1, mount2],
      primaryMountId: "ws-hydra",
    };

    // Default resolves primary isolated worktree mount with full metadata
    const defaultRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: multiCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(defaultRes.source).toBe("workroom");
    expect(defaultRes.project).toEqual({
      machineId: "m1",
      projectPath: "/Users/cory/.hydra/workroom-worktrees/rm-multi/ws-hydra",
      projectName: "Hydra",
      roomId: "rm-multi",
      roomTitle: "Multi Repo Room",
      mountId: "ws-hydra",
      mountAccess: "rw",
      isPrimaryMount: true,
      isIsolatedWorktree: true,
      branch: "workroom/rm-multi",
      sourcePath: "/Users/cory/codes/Hydra",
    });
    expect(defaultRes.activeWorkroom?.selectedMountId).toBe("ws-hydra");

    // Room-level remembered mount switches Auto binding to ws-docs (still source="workroom", NOT manual)
    const rememberedRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: multiCtx,
      selectedMountByRoomId: { "rm-multi": "ws-docs" },
      manualProjectCtx: null,
    });
    expect(rememberedRes.source).toBe("workroom");
    expect(rememberedRes.project?.projectPath).toBe("/Users/cory/codes/DocsRepo");
    expect(rememberedRes.project?.mountId).toBe("ws-docs");
    expect(rememberedRes.project?.mountAccess).toBe("ro");
    expect(rememberedRes.project?.isIsolatedWorktree).toBe(false);
    expect(rememberedRes.activeWorkroom?.selectedMountId).toBe("ws-docs");

    // Stale/removed remembered mount id falls back cleanly to primary mount
    const fallbackMountRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: multiCtx,
      selectedMountByRoomId: { "rm-multi": "ws-deleted" },
      manualProjectCtx: null,
    });
    expect(fallbackMountRes.project?.mountId).toBe("ws-hydra");
    expect(
      projectContextFromWorkroomMount("m1", "rm-multi", "Multi", mount1)?.isIsolatedWorktree
    ).toBe(true);
  });

  it("handles Inbox/Tasks inheritance in split panes and empty state in single pane", () => {
    const bgSession = sessionTabFromSummary(
      mockSession({ project_name: "Hydra", project_path: "/Users/cory/codes/Hydra" })
    );
    const workroomMount: WorkroomWorkspaceMount = {
      id: "ws-room",
      path: "/Users/cory/codes/RoomRepo",
      label: "RoomRepo",
      access: "rw",
      is_primary: true,
    };
    const coworkersCtx: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-1",
      roomTitle: "Cooking",
      mounts: [workroomMount],
      primaryMountId: "ws-room",
    };

    // 1. Single pane with background session tab, focused on Inbox -> NEVER grabs background session
    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, bgSession, "active");
    st = selectWorkbenchTab(st, "primary", "inbox");
    const singleInbox = resolveRightFileTreeState({
      state: st,
      coworkersCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(singleInbox.project).toBeNull();
    expect(singleInbox.emptyReason).toBe("no_focused_project");

    // 2. Single pane Tasks -> also empty no_focused_project
    st = openWorkbenchTab(st, tasksTab(), "active");
    const singleTasks = resolveRightFileTreeState({
      state: st,
      coworkersCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(singleTasks.project).toBeNull();
    expect(singleTasks.emptyReason).toBe("no_focused_project");

    // 3. Split pane: primary=Tasks (focused), secondary=Session -> inherits secondary Session
    st = openWorkbenchTab(st, bgSession, "side");
    st = focusWorkbenchPane(st, "primary");
    const splitTasksSession = resolveRightFileTreeState({
      state: st,
      coworkersCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(splitTasksSession.source).toBe("session");
    expect(splitTasksSession.project?.projectPath).toBe("/Users/cory/codes/Hydra");

    // 4. Split pane: primary=Inbox (focused), secondary=Coworkers (Workroom with mount) -> inherits secondary Workroom
    st = selectWorkbenchTab(st, "primary", "inbox");
    st = openWorkbenchTab(st, coworkersTab(), "secondary");
    st = focusWorkbenchPane(st, "primary");
    const splitInboxWorkroom = resolveRightFileTreeState({
      state: st,
      coworkersCtx,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(splitInboxWorkroom.source).toBe("workroom");
    expect(splitInboxWorkroom.project?.projectPath).toBe("/Users/cory/codes/RoomRepo");
    expect(splitInboxWorkroom.activeWorkroom?.roomId).toBe("rm-1");
  });

  it("supports temporary Manual override with autoProject preservation and deterministic focus-key invalidation", () => {
    const s1 = sessionTabFromSummary(
      mockSession({ session_id: "s1", project_name: "RepoA", project_path: "/repo/a" })
    );
    const s2 = sessionTabFromSummary(
      mockSession({ session_id: "s2", project_name: "RepoB", project_path: "/repo/b" })
    );
    const manualProj = {
      machineId: "m1",
      projectPath: "/repo/manual",
      projectName: "ManualRepo",
    };

    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, s1, "active");
    st = openWorkbenchTab(st, coworkersTab(), "side");
    st = focusWorkbenchPane(st, "primary");

    const roomA: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "workrooms",
      roomId: "rm-a",
      roomTitle: "Room A",
      mounts: [{ id: "ws-a", path: "/repo/room-a", label: "RoomA", access: "rw", is_primary: true }],
      primaryMountId: "ws-a",
    };
    const roomB: CoworkersContextSnapshot = {
      ...roomA,
      roomId: "rm-b",
      roomTitle: "Room B",
    };
    const roster: CoworkersContextSnapshot = {
      machineId: "m1",
      subView: "roster",
      roomId: null,
      roomTitle: "",
      mounts: [],
      primaryMountId: null,
    };

    // Manual override displays ManualRepo while preserving underlying Auto session (RepoA) for Back button
    const manualRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: roomA,
      selectedMountByRoomId: {},
      manualProjectCtx: manualProj,
    });
    expect(manualRes.source).toBe("manual");
    expect(manualRes.project).toEqual(manualProj);
    expect(manualRes.autoProject?.projectPath).toBe("/repo/a");
    expect(manualRes.autoSource).toBe("session");

    // Clearing manual override restores Auto seamlessly
    const backRes = resolveRightFileTreeState({
      state: st,
      coworkersCtx: roomA,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(backRes.source).toBe("session");
    expect(backRes.project?.projectPath).toBe("/repo/a");

    // Focus context key MUST change on: machine switch, tab switch, split focus switch, room switch, roster switch
    const kBase = computeWorkbenchFocusContextKey(st, "m1", roomA);
    const kMachine = computeWorkbenchFocusContextKey(st, "m2", roomA);
    expect(kMachine).not.toBe(kBase);

    const stOtherTab = openWorkbenchTab(st, s2, "primary");
    expect(computeWorkbenchFocusContextKey(stOtherTab, "m1", roomA)).not.toBe(kBase);

    const stSecondary = focusWorkbenchPane(st, "secondary");
    const kSecondaryRoomA = computeWorkbenchFocusContextKey(stSecondary, "m1", roomA);
    expect(kSecondaryRoomA).not.toBe(kBase);

    const kSecondaryRoomB = computeWorkbenchFocusContextKey(stSecondary, "m1", roomB);
    expect(kSecondaryRoomB).not.toBe(kSecondaryRoomA);

    const kSecondaryRoster = computeWorkbenchFocusContextKey(stSecondary, "m1", roster);
    expect(kSecondaryRoster).not.toBe(kSecondaryRoomA);
  });

  it("rebinds open session tabs in place across panes while preserving no-op identity when unmatched", () => {
    const oldSession = mockSession({ session_id: "s-old", title: "Original" });
    const otherSession = mockSession({ session_id: "s-other", title: "Other" });
    const reboundSummary = mockSession({ session_id: "s-new", title: "Rebound" });
    const oldKey = `${oldSession.machine_id}:${oldSession.agent_type}:${oldSession.session_id}`;

    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, sessionTabFromSummary(oldSession), "active");
    st = openWorkbenchTab(st, sessionTabFromSummary(otherSession), "side");
    // Also place oldSession in secondary pane (inactive) so both active & inactive matches are tested
    st = openWorkbenchTab(st, sessionTabFromSummary(oldSession), "secondary");
    st = selectWorkbenchTab(st, "secondary", sessionTabFromSummary(otherSession).id);

    const next = rebindWorkbenchSessionTab(st, oldKey, reboundSummary);
    const expectedNewTab = sessionTabFromSummary(reboundSummary);

    expect(next).not.toBe(st);
    // Primary pane had oldSession active -> activeTabId updated to new tab id
    expect(next.panes[0].tabs.map((t) => t.id)).toEqual(["inbox", expectedNewTab.id]);
    expect(next.panes[0].activeTabId).toBe(expectedNewTab.id);
    // Secondary pane had otherSession active -> activeTabId preserved, oldSession swapped in place
    expect(next.panes[1].tabs.map((t) => t.id)).toEqual([
      sessionTabFromSummary(otherSession).id,
      expectedNewTab.id,
    ]);
    expect(next.panes[1].activeTabId).toBe(sessionTabFromSummary(otherSession).id);

    // Unmatched key preserves exact state reference (strict no-op)
    expect(rebindWorkbenchSessionTab(next, oldKey, reboundSummary)).toBe(next);
  });

  it("renames matching session tabs across panes while preserving no-op identity", () => {
    const s1 = mockSession({ session_id: "s1", title: "Initial Title" });
    const s2 = mockSession({ session_id: "s2", title: "Other Session" });
    const s1Key = `${s1.machine_id}:${s1.agent_type}:${s1.session_id}`;

    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, sessionTabFromSummary(s1), "active");
    st = openWorkbenchTab(st, sessionTabFromSummary(s2), "side");

    // Empty title is a strict no-op
    expect(renameWorkbenchSessionTab(st, s1Key, "")).toBe(st);
    // Same title is a strict no-op
    expect(renameWorkbenchSessionTab(st, s1Key, "Initial Title")).toBe(st);
    // Unmatched key is a strict no-op
    expect(renameWorkbenchSessionTab(st, "m1:agy:missing", "Renamed")).toBe(st);

    const renamed = renameWorkbenchSessionTab(st, s1Key, "Updated Title");
    expect(renamed).not.toBe(st);
    expect(renamed.panes[0].tabs[1].title).toBe("Updated Title");
    // Unchanged sibling pane preserves exact object reference
    expect(renamed.panes[1]).toBe(st.panes[1]);
  });

  it("opens independent per-machine tabs for inbox, tasks, and coworkers while reusing same-machine tabs", () => {
    const m1 = { machineId: "m1", machineName: "MacBook-Pro" };
    const m2 = { machineId: "m2", machineName: "Linux-GPU" };

    let st = createInitialWorkbenchState(m1);
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox:m1"]);

    // Open coworkers for m1 and m2 -> 2 independent tabs coexist
    st = openWorkbenchTab(st, coworkersTab(m1), "active");
    st = openWorkbenchTab(st, coworkersTab(m2), "active");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox:m1", "coworkers:m1", "coworkers:m2"]);
    expect(getActiveTab(st)?.id).toBe("coworkers:m2");

    // Re-opening coworkers for m1 reuses & focuses existing tab without creating a 3rd tab
    st = openWorkbenchTab(st, coworkersTab(m1), "active");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox:m1", "coworkers:m1", "coworkers:m2"]);
    expect(getActiveTab(st)?.id).toBe("coworkers:m1");

    // Same for inbox and tasks across two machines
    st = openWorkbenchTab(st, inboxTab(m2), "active");
    st = openWorkbenchTab(st, inboxTab(m1), "active");
    st = openWorkbenchTab(st, tasksTab(m1), "active");
    st = openWorkbenchTab(st, tasksTab(m2), "active");
    st = openWorkbenchTab(st, tasksTab(m1), "active");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual([
      "inbox:m1",
      "coworkers:m1",
      "coworkers:m2",
      "inbox:m2",
      "tasks:m1",
      "tasks:m2",
    ]);
    expect(getActiveTab(st)?.id).toBe("tasks:m1");

    // Two per-machine coworkers tabs can be moved side-by-side into split panes
    st = moveTabToOtherPane(st, "primary", "coworkers:m2");
    expect(st.panes).toHaveLength(2);
    expect(st.panes[0].tabs.some((t) => t.id === "coworkers:m1")).toBe(true);
    expect(st.panes[1].tabs.some((t) => t.id === "coworkers:m2")).toBe(true);
  });

  it("migrates legacy unscoped section tabs cleanly without duplicates and closes per-machine tabs on machine removal", () => {
    // Legacy cold-start state with unscoped "inbox" and "coworkers"
    let st = createInitialWorkbenchState();
    st = openWorkbenchTab(st, coworkersTab(), "active");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox", "coworkers"]);

    // Binding unscoped tabs to m1 upgrades both in place and preserves active tab
    st = bindUnscopedSectionTabsToMachine(st, "m1", "Local-Mac");
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox:m1", "coworkers:m1"]);
    expect(st.panes[0].activeTabId).toBe("coworkers:m1");

    // Opening scoped tab directly when legacy unscoped exists upgrades in place instead of duplicating
    let legacy = createInitialWorkbenchState();
    legacy = openWorkbenchTab(legacy, inboxTab({ machineId: "m1", machineName: "Local-Mac" }));
    expect(legacy.panes[0].tabs.map((t) => t.id)).toEqual(["inbox:m1"]);

    // Add m2 tabs alongside m1 tabs, then revoke m1 -> all m1 tabs close, m2 tabs remain intact
    st = openWorkbenchTab(st, tasksTab({ machineId: "m1", machineName: "Local-Mac" }));
    st = openWorkbenchTab(st, coworkersTab({ machineId: "m2", machineName: "Remote-Linux" }));
    st = closeWorkbenchTabsForRemovedMachines(st, new Set(["m1"]), {
      machineId: "m2",
      machineName: "Remote-Linux",
    });
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["coworkers:m2"]);

    // Removing the only remaining machine falls back cleanly to an unscoped inbox tab
    st = closeWorkbenchTabsForRemovedMachines(st, new Set(["m2"]));
    expect(st.panes[0].tabs.map((t) => t.id)).toEqual(["inbox"]);
  });

  it("isolates RightFileTree CoworkersContextSnapshot per coworkers tab across split panes", () => {
    const mountA: WorkroomWorkspaceMount = {
      id: "ws-a",
      path: "/repo-a",
      label: "Repo A",
      access: "rw",
      is_primary: true,
    };
    const mountB: WorkroomWorkspaceMount = {
      id: "ws-b",
      path: "/repo-b",
      label: "Repo B",
      access: "rw",
      is_primary: true,
    };
    const ctxMap: Record<string, CoworkersContextSnapshot> = {
      "coworkers:m1": {
        machineId: "m1",
        subView: "workrooms",
        roomId: "rm-a",
        roomTitle: "Room A",
        mounts: [mountA],
        primaryMountId: "ws-a",
      },
      "coworkers:m2": {
        machineId: "m2",
        subView: "workrooms",
        roomId: "rm-b",
        roomTitle: "Room B",
        mounts: [mountB],
        primaryMountId: "ws-b",
      },
    };

    let st = createInitialWorkbenchState({ machineId: "m1", machineName: "Node-A" });
    st = openWorkbenchTab(st, coworkersTab({ machineId: "m1", machineName: "Node-A" }), "active");
    st = openWorkbenchTab(st, coworkersTab({ machineId: "m2", machineName: "Node-B" }), "side");

    // Secondary pane (coworkers:m2) is focused -> resolves Room B on m2
    expect(resolveCoworkersContextForWorkbench(st, ctxMap)?.roomId).toBe("rm-b");
    expect(resolveCoworkersContextForWorkbench(st, ctxMap)?.machineId).toBe("m2");

    // Focus primary pane (coworkers:m1) -> immediately resolves Room A on m1
    st = focusWorkbenchPane(st, "primary");
    expect(resolveCoworkersContextForWorkbench(st, ctxMap)?.roomId).toBe("rm-a");
    expect(resolveCoworkersContextForWorkbench(st, ctxMap)?.machineId).toBe("m1");

    // Unmounting m1's tab removes only coworkers:m1 from map without affecting coworkers:m2
    const withoutM1 = { "coworkers:m2": ctxMap["coworkers:m2"] };
    st = focusWorkbenchPane(st, "secondary");
    expect(resolveCoworkersContextForWorkbench(st, withoutM1)?.roomId).toBe("rm-b");
  });

  it("never lets an external file tab hijack the Right File Tree sidebar and shows external tooltip metadata", () => {
    const sess = mockSession({
      machine_id: "m1",
      project_id: "p1",
      project_name: "Hydra",
      project_path: "/Users/dev/codes/Hydra",
    });

    let st = createInitialWorkbenchState({ machineId: "m1", machineName: "Mac" });
    st = openWorkbenchTab(st, sessionTabFromSummary(sess), "active");
    const extTab = fileTab({
      machineId: "m1",
      projectPath: "~/.gemini/antigravity",
      projectName: EXTERNAL_FILE_PROJECT_MARKER,
      filePath: "plan.md",
      highlightStart: 10,
      highlightEnd: 20,
    });
    st = openWorkbenchTab(st, extTab, "side");

    // Focused tab is now the external file in the secondary pane, yet Right File Tree stays pinned to the sibling session!
    const resolved = resolveRightFileTreeState({
      state: st,
      coworkersCtx: null,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(resolved.project?.projectPath).toBe("/Users/dev/codes/Hydra");
    expect(resolved.source).toBe("session");

    // Tooltip formats external badge + full path rather than leaking internal marker
    const tooltip = buildWorkbenchTabTooltipData(extTab, [sess], [], "en");
    expect(tooltip.projectName).toBe("External");
    expect(tooltip.filePath).toBe("~/.gemini/antigravity/plan.md:L10-L20");

    // Single-pane external file tab returns null project (never hijacks sidebar to external folder)
    let singlePane = createInitialWorkbenchState({ machineId: "m1", machineName: "Mac" });
    singlePane = openWorkbenchTab(singlePane, extTab, "active");
    const singleResolved = resolveRightFileTreeState({
      state: singlePane,
      coworkersCtx: null,
      selectedMountByRoomId: {},
      manualProjectCtx: null,
    });
    expect(singleResolved.project).toBeNull();
  });
});
