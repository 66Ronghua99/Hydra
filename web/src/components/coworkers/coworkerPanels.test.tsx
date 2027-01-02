import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  EventCoworkerRosterUpdated,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomUpdated,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import {
  DEFAULT_STARTER_TEMPLATES,
  dispatchSignedCoworkerAction,
  formatContextHealthBadgeText,
  formatContextHealthTooltip,
  getContextHealthPercent,
  getCoworkerColorToken,
  groupWorkroomsByAttention,
  shouldRefreshCoworkersOnEvent,
  sortWorkroomsForDashboard,
} from "./coworkerUtils.js";
import { TeamRosterPanel, filterRosterCoworkers } from "./TeamRosterPanel.js";
import {
  CoworkerProfileDrawer,
  buildTrustCoworkerPayload,
  buildUpdateCoworkerPayload,
  canSaveCoworkerProfile,
  resolveTrustPreviewSoul,
} from "./CoworkerProfileDrawer.js";
import {
  RecruitCoworkerModal,
  applyRecruitNameChange,
  buildCreateCoworkerPayload,
  createBlankRecruitForm,
  filterTemplatesByCategory,
  sanitizeSlugInputWhileTyping,
  templateToFormState,
} from "./RecruitCoworkerModal.js";
import {
  NewWorkroomModal,
  allocateUniqueWorkspaceId,
  appendWorkspaceMountDraft,
  buildCreateWorkroomPayload,
  normalizeWorkspaceMounts,
  normalizeWorkspacePath,
  reconcileLeadSelection,
  shouldShowSingleCwdHint,
  type WorkspaceMountDraft,
} from "./NewWorkroomModal.js";
import { RoomFeedPanel } from "./RoomFeedPanel.js";
import {
  getBusyTargetedMembers,
  getDefaultComposerRecipients,
  getMessageDeliveryStatus,
  getQuoteForwardRecipients,
  parseBodyMentions,
  reconcileComposerRecipients,
  resolveComposerRecipients,
  shouldShowWorkroomActionBanner,
} from "./roomFeedHelpers.js";
import {
  WorkroomRightRail,
  computeMemberUnreadCount,
  getInvitableCoworkers,
} from "./WorkroomRightRail.js";
import { WorkroomMemoryCard } from "./WorkroomMemoryCard.js";
import { CoworkerMemoryPanels } from "./CoworkerMemoryPanels.js";
import {
  applyMemberStatusToWorkroom,
  mergePostMessageWorkroomSnapshot,
  mergeWorkroomInList,
} from "../../lib/workroomState.js";

function makeStubClient(): HydraClient {
  return {
    rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: { ok: true } }),
    getCoworker: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
  } as unknown as HydraClient;
}

function makeStubVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: vi.fn().mockReturnValue(unlocked),
    signWriteEnvelope: vi.fn().mockResolvedValue({
      nonce: "n1",
      timestamp: 1700000000,
      payload: {},
      signature: "sig",
    }),
  } as unknown as VaultKeyManager;
}

function makeCoworker(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "staff-eng",
    scope_root: "",
    name: "Staff Engineer",
    title: "Architecture & Builder",
    avatar: "🛠️",
    color: "info",
    description: "Builds modular features with tests.",
    runtime: { cli: "agy", model: "gemini-4-neon", effort: "high" },
    permissions: { cli_permission: "workspace-write" },
    skills: ["go", "react", "testing"],
    trust_status: "trusted",
    config_hash: "hash-abc123456789",
    soul_preview: "# Staff Engineer\nKeep diffs clean and well-tested.",
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeMember(overrides: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-1",
    coworker_id: "staff-eng",
    scope_root: "",
    display_name: "Staff Engineer",
    title: "Architecture & Builder",
    avatar: "🛠️",
    color: "info",
    workspace_access: { "ws-hydra": "rw" },
    status: "idle",
    consecutive_failures: 0,
    last_read_msg_id: 1,
    joined_at: 1700000000,
    last_active_at: 1700000100,
    ...overrides,
  };
}

function makeWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Coworker Dashboard Build",
    goal: "Ship modular UI components",
    status: "active",
    pause_reason: "",
    lead_coworker_id: "staff-eng",
    workspaces: [
      {
        id: "ws-hydra",
        path: "/Users/dev/codes/hydra",
        label: "hydra",
        access: "rw",
        is_primary: true,
        git_worktree: {
          enabled: true,
          branch: "workroom/rm-1",
          base_ref: "dev",
        },
      },
    ],
    max_autonomous_turns: 12,
    soft_escalate_turns: 8,
    autonomous_turns_since_owner: 2,
    needs_owner_attention: false,
    members: [
      makeMember({ coworker_id: "staff-eng", display_name: "Staff Engineer", status: "running" }),
      makeMember({
        coworker_id: "sec-rev",
        display_name: "Security Reviewer",
        workspace_access: { "ws-hydra": "ro" },
        status: "idle",
      }),
    ],
    message_count: 3,
    created_at: 1700000000,
    updated_at: 1700000200,
    ...overrides,
  };
}

describe("coworkerUtils", () => {
  it("groups and sorts workrooms into Needs Boss -> Active -> Paused/Archived", () => {
    const rooms: WorkroomSummary[] = [
      makeWorkroom({ id: "rm-arch", status: "archived", needs_owner_attention: true, updated_at: 500 }),
      makeWorkroom({ id: "rm-active", status: "active", needs_owner_attention: false, updated_at: 400 }),
      makeWorkroom({ id: "rm-boss", status: "paused", needs_owner_attention: true, updated_at: 300 }),
      makeWorkroom({ id: "rm-done-boss", status: "completed", needs_owner_attention: true, updated_at: 450 }),
      makeWorkroom({ id: "rm-paused", status: "paused", needs_owner_attention: false, updated_at: 350 }),
    ];

    const grouped = groupWorkroomsByAttention(rooms);
    expect(grouped.needsBoss.map((r) => r.id)).toEqual(["rm-done-boss", "rm-boss"]);
    expect(grouped.active.map((r) => r.id)).toEqual(["rm-active"]);
    expect(grouped.paused.map((r) => r.id)).toEqual(["rm-paused"]);
    expect(grouped.archived.map((r) => r.id)).toEqual(["rm-arch"]);

    const flat = sortWorkroomsForDashboard(rooms);
    expect(flat.map((r) => r.id)).toEqual([
      "rm-done-boss",
      "rm-boss",
      "rm-active",
      "rm-paused",
      "rm-arch",
    ]);
  });

  it("identifies coworker & workroom refresh events accurately", () => {
    expect(shouldRefreshCoworkersOnEvent(EventCoworkerRosterUpdated)).toBe(true);
    expect(shouldRefreshCoworkersOnEvent(EventWorkroomUpdated)).toBe(true);
    expect(shouldRefreshCoworkersOnEvent(EventWorkroomMessage)).toBe(true);
    expect(shouldRefreshCoworkersOnEvent(EventWorkroomMemberStatus)).toBe(true);
    expect(shouldRefreshCoworkersOnEvent("task.updated")).toBe(false);
    expect(shouldRefreshCoworkersOnEvent(undefined)).toBe(false);
  });

  it("dispatches signed coworker actions and requests unlock when vault is locked", async () => {
    const client = makeStubClient();
    const lockedVault = makeStubVault(false);
    const onRequestUnlock = vi.fn();

    const lockedRes = await dispatchSignedCoworkerAction({
      client,
      vault: lockedVault,
      machineId: "m1",
      action: "create_coworker",
      payload: { id: "a" },
      onRequestUnlock,
    });
    expect(lockedRes).toEqual({ ok: false, locked: true });
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(client.rpc).not.toHaveBeenCalled();

    const unlockedVault = makeStubVault(true);
    const okRes = await dispatchSignedCoworkerAction({
      client,
      vault: unlockedVault,
      machineId: "m1",
      action: "create_coworker",
      payload: { id: "a" },
      onRequestUnlock,
    });
    expect(okRes.ok).toBe(true);
    expect(unlockedVault.signWriteEnvelope).toHaveBeenCalledWith("m1", "create_coworker", { id: "a" });
    expect(client.rpc).toHaveBeenCalledTimes(1);
  });

  it("maps coworker color tokens strictly to semantic theme classes", () => {
    const token = getCoworkerColorToken("purple", "c1");
    expect(token.badge).toContain("bg-accent-subtle");
    expect(token.badge).not.toMatch(/#|slate-|gray-|zinc-/);
  });
});

describe("TeamRosterPanel", () => {
  it("renders global and repo-local coworkers with CLI/model, permission, skills, and Needs Trust badge", () => {
    const globalCoworker = makeCoworker();
    const untrustedRepo = makeCoworker({
      id: "repo-auditor",
      scope_root: "/Users/dev/codes/hydra",
      name: "Repo Auditor",
      title: "Security Checker",
      trust_status: "untrusted",
      permissions: { cli_permission: "full-access" },
      runtime: { cli: "codex" },
    });

    const html = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[globalCoworker, untrustedRepo]}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
      />
    );

    expect(html).toContain("Team Roster");
    expect(html).toContain("Recruit Coworker");
    expect(html).toContain("Staff Engineer");
    expect(html).toContain("agy · gemini-4-neon");
    expect(html).toContain("workspace-write");
    expect(html).toContain("testing");
    expect(html).toContain("Repo Auditor");
    expect(html).toContain("Needs Trust");
    expect(html).toContain("full-access");
  });

  it("filters coworkers by scope and search query", () => {
    const list = [
      makeCoworker({ id: "g1", scope_root: "", name: "Global Writer", skills: ["docs"] }),
      makeCoworker({ id: "r1", scope_root: "/repo/a", name: "Repo Builder", skills: ["go"] }),
    ];
    expect(filterRosterCoworkers(list, "global", "").map((c) => c.id)).toEqual(["g1"]);
    expect(filterRosterCoworkers(list, "repo", "").map((c) => c.id)).toEqual(["r1"]);
    expect(filterRosterCoworkers(list, "all", "docs").map((c) => c.id)).toEqual(["g1"]);
  });

  it("renders roster-pending-memory-count and card pending memory badge, hides when 0, and opens drawer directly to memory tab on badge click", () => {
    const cleanCoworker = makeCoworker({ id: "clean-dev", pending_memory_candidates: 0 });
    const flaggedCoworker = makeCoworker({
      id: "flagged-dev",
      name: "Flagged Dev",
      pending_memory_candidates: 2,
    });

    // When all coworkers have 0 pending items, badges are hidden.
    const cleanHtml = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[cleanCoworker]}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
      />
    );
    expect(cleanHtml).not.toContain('data-testid="roster-pending-memory-count"');
    expect(cleanHtml).not.toContain('data-testid="coworker-pending-memory-badge-clean-dev"');

    // When pending_memory_candidates > 0, header pill, warning card border, and card badge render.
    const html = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[cleanCoworker, flaggedCoworker]}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="roster-pending-memory-count"');
    expect(html).toContain("2 Memory Review");
    expect(html).toContain('data-testid="coworker-pending-memory-badge-flagged-dev"');
    expect(html).toContain("2 memory review");
    expect(html).not.toContain('data-testid="coworker-pending-memory-badge-clean-dev"');
  });
});

describe("CoworkerProfileDrawer", () => {
  it("renders SOUL.md/MEMORY.md editor and repo-local Trust review panel for untrusted coworkers", () => {
    const untrusted = makeCoworker({
      id: "repo-bot",
      scope_root: "/Users/dev/codes/hydra",
      trust_status: "modified",
      permissions: { cli_permission: "full-access" },
    });
    const detail: CoworkerDetail = {
      summary: untrusted,
      soul_md: "# Repo Bot\nRun security checks carefully.",
      memory_md: "- Prefers minimal diffs",
    };

    const html = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworker={untrusted}
        initialDetail={detail}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    expect(html).toContain("coworker-trust-review");
    expect(html).toContain("Re-Trust Coworker");
    expect(html).toContain("permission: full-access");
    expect(html).toContain("SOUL.md");
    expect(html).toContain("MEMORY.md");
    expect(html).toContain("Run security checks carefully.");
    expect(html).toContain("Save Changes");
  });

  it("builds valid update_coworker and trust_coworker payloads", () => {
    const summary = makeCoworker({
      id: "sec-bot",
      scope_root: "/repo/hydra",
      config_hash: "sha256-xyz",
    });
    const updatePayload = buildUpdateCoworkerPayload(summary, {
      name: "Security Bot",
      title: "AppSec Lead",
      avatar: "🛡️",
      color: "danger",
      description: "Audits PRs",
      cli: "codex",
      model: "o3",
      effort: "high",
      cliPermission: "default",
      skillsText: "security, concurrency, security",
      soulMd: "# Soul",
      memoryMd: "# Memory",
    });
    expect(updatePayload).toEqual({
      id: "sec-bot",
      scope_root: "/repo/hydra",
      name: "Security Bot",
      title: "AppSec Lead",
      avatar: "🛡️",
      color: "danger",
      description: "Audits PRs",
      runtime: { cli: "codex", model: "o3", effort: "high" },
      permissions: { cli_permission: "default" },
      skills: ["security", "concurrency"],
      soul_md: "# Soul",
      memory_md: "# Memory",
    });

    expect(buildTrustCoworkerPayload(summary)).toEqual({
      id: "sec-bot",
      scope_root: "/repo/hydra",
      config_hash: "sha256-xyz",
      trusted: true,
    });
  });

  it("blocks saving until full detail is loaded and keeps Trust review bound to loaded on-disk SOUL.md", () => {
    expect(canSaveCoworkerProfile({ loading: true, saving: false, detailLoaded: false })).toBe(false);
    expect(canSaveCoworkerProfile({ loading: false, saving: false, detailLoaded: false })).toBe(false);
    expect(canSaveCoworkerProfile({ loading: false, saving: true, detailLoaded: true })).toBe(false);
    expect(canSaveCoworkerProfile({ loading: false, saving: false, detailLoaded: true })).toBe(true);

    expect(resolveTrustPreviewSoul("# On-disk SOUL", "# Truncated preview")).toBe("# On-disk SOUL");
    expect(resolveTrustPreviewSoul("", "# Truncated preview")).toBe("# Truncated preview");
    expect(resolveTrustPreviewSoul("", "")).toBe("(empty SOUL.md)");

    const unloadedHtml = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworker={makeCoworker()}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(unloadedHtml).toContain("Loading SOUL.md &amp; MEMORY.md...");
    expect(unloadedHtml).not.toContain('aria-label="SOUL.md editor"');
    expect(unloadedHtml).toMatch(/disabled=""[^>]*>.*Save Changes/s);
  });

  it("opens directly on MEMORY.md tab when initialDoc='memory' and initializes warning badge from pending_memory_candidates", () => {
    const flagged = makeCoworker({
      id: "mem-reviewer",
      pending_memory_candidates: 3,
    });
    const detail: CoworkerDetail = {
      summary: flagged,
      soul_md: "# Soul",
      memory_md: "- Autonomous saved preference",
    };

    const html = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworker={flagged}
        initialDetail={detail}
        initialDoc="memory"
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    expect(html).toContain('aria-label="MEMORY.md editor"');
    expect(html).toContain("Autonomous saved preference");
    expect(html).toContain('data-testid="profile-memory-pending-badge"');
    expect(html).toContain("bg-warning-subtle");
    expect(html).toContain(">3<");
    expect(html).toContain("Flagged Memory Review (0)");
    expect(html).toContain(
      "No flagged memory items awaiting review. Routine memory updates are saved directly; only high-risk entries are held here."
    );
  });

  it("prevents flex-shrink collapse on mobile drawers, modals, and rails (min-h-0 scroll body + shrink-0 cards/headers/footers)", () => {
    const untrusted = makeCoworker({
      id: "mob-check",
      scope_root: "/Users/dev/codes/hydra",
      trust_status: "modified",
    });
    const detail: CoworkerDetail = {
      summary: untrusted,
      soul_md: "# Mobile Check\nNever squash SOUL.md.",
      memory_md: "- Keep cards uncollapsed.",
    };

    const drawerHtml = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworker={untrusted}
        initialDetail={detail}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    // Header & Footer stay pinned with shrink-0
    expect(drawerHtml).toMatch(
      /data-testid="coworker-profile-drawer-header"[^>]*class="[^"]*\bshrink-0\b/
    );
    expect(drawerHtml).toMatch(
      /data-testid="coworker-profile-drawer-footer"[^>]*class="[^"]*\bshrink-0\b/
    );
    // Scrollable body uses min-h-0 + block flow (space-y-4) instead of flex-col
    const bodyMatch = drawerHtml.match(
      /data-testid="coworker-profile-drawer-body"[^>]*class="([^"]*)"/
    );
    expect(bodyMatch?.[1]).toContain("min-h-0");
    expect(bodyMatch?.[1]).toContain("overflow-y-auto");
    expect(bodyMatch?.[1]).toContain("space-y-4");
    expect(bodyMatch?.[1]).not.toContain("flex-col");

    // Trust review panel + scrollable soul preview + SOUL/MEMORY editor card all declare shrink-0
    expect(drawerHtml).toMatch(
      /data-testid="coworker-trust-review"[^>]*class="[^"]*\bshrink-0\b/
    );
    expect(drawerHtml).toMatch(
      /class="[^"]*\bshrink-0\b[^"]*\bmax-h-36\b[^"]*\boverflow-y-auto\b/
    );
    expect(drawerHtml).toMatch(
      /data-testid="coworker-doc-editor-card"[^>]*class="[^"]*\bshrink-0\b[^"]*\boverflow-hidden\b/
    );

    // CoworkerMemoryPanels root, candidates section, and overflow-hidden revision history section all declare shrink-0
    const memPanelsHtml = renderToStaticMarkup(
      <CoworkerMemoryPanels
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworkerId="mob-check"
        scopeRoot=""
        onMemoryContentChanged={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(memPanelsHtml).toMatch(
      /data-testid="coworker-memory-panels"[^>]*class="[^"]*\bshrink-0\b/
    );
    expect(memPanelsHtml).toMatch(
      /data-testid="memory-candidates-section"[^>]*class="[^"]*\bshrink-0\b/
    );
    expect(memPanelsHtml).toMatch(
      /data-testid="memory-revisions-section"[^>]*class="[^"]*\bshrink-0\b[^"]*\boverflow-hidden\b/
    );

    // Horizontal sweep: RecruitCoworkerModal, NewWorkroomModal, WorkroomRightRail, WorkroomMemoryCard
    const recruitHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        initialTab="custom"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(recruitHtml).toMatch(/class="[^"]*\bflex-1\b[^"]*\bmin-h-0\b[^"]*\boverflow-y-auto\b[^"]*\bspace-y-4\b/);

    const newRoomHtml = renderToStaticMarkup(
      <NewWorkroomModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworkers={[makeCoworker()]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(newRoomHtml).toMatch(/class="[^"]*\bflex-1\b[^"]*\bmin-h-0\b[^"]*\boverflow-y-auto\b[^"]*\bspace-y-4\b/);

    const railHtml = renderToStaticMarkup(
      <WorkroomRightRail
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={makeWorkroom()}
        availableCoworkers={[]}
        onInspectMember={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(railHtml).toMatch(/<aside[^>]*class="[^"]*\bmin-h-0\b[^"]*\boverflow-y-auto\b/);
    expect(railHtml).toMatch(/data-testid="workroom-memory-card"[^>]*class="[^"]*\bshrink-0\b/);
  });
});

describe("RecruitCoworkerModal", () => {
  it("renders AI Draft tab by default and Starter Templates with multi-industry categories", () => {
    const aiHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(aiHtml).toContain("AI Draft");
    expect(aiHtml).toContain("Starter Templates");
    expect(aiHtml).toContain("Custom Form");
    expect(aiHtml).toContain("Generate in Background");

    const tplHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        initialTab="templates"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(tplHtml).toContain("Engineering");
    expect(tplHtml).toContain("Content &amp; Media");
    expect(tplHtml).toContain("Knowledge &amp; Ops");
    expect(tplHtml).toContain("Editorial Producer");
    expect(tplHtml).toContain("Research Analyst");
  });

  it("renders background generating and failed draft job cards in TeamRosterPanel", () => {
    const jobs: CoworkerDraftJob[] = [
      {
        job_id: "draft-running-1",
        machine_id: "m1",
        status: "running",
        prompt: "Recruit a strict Professor reviewer",
        cli: "agy",
        model: "gemini-4-neon",
        started_at: 1796220500,
        updated_at: 1796220500,
      },
      {
        job_id: "draft-failed-1",
        machine_id: "m1",
        status: "failed",
        prompt: "Broken coworker prompt",
        cli: "codex",
        started_at: 1796220400,
        updated_at: 1796220410,
        error: "invalid JSON output",
      },
    ];
    const html = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[]}
        draftJobs={jobs}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
        onCancelDraftJob={vi.fn()}
        onDismissDraftJob={vi.fn()}
        onRetryDraftJob={vi.fn()}
      />
    );
    expect(html).toContain("1 Generating");
    expect(html).toContain("Generating Coworker...");
    expect(html).toContain("Recruit a strict Professor reviewer");
    expect(html).toContain("Generation Failed");
    expect(html).toContain("invalid JSON output");
    expect(html).toContain("Retry");
    expect(html).toContain("Dismiss");
    expect(html).toContain("Cancel");
  });

  it("converts templates and blank forms into CreateCoworkerRequest payloads", () => {
    const mediaTemplates = filterTemplatesByCategory(
      DEFAULT_STARTER_TEMPLATES,
      "Content & Media"
    );
    expect(mediaTemplates.length).toBeGreaterThan(0);
    const fromTemplate = buildCreateCoworkerPayload(
      templateToFormState(mediaTemplates[0]!)
    );
    expect(fromTemplate.id).toBe(mediaTemplates[0]!.id);

    const blank = createBlankRecruitForm();
    blank.name = "Ops Helper";
    blank.title = "Incident Responder";
    const fromBlank = buildCreateCoworkerPayload(blank);
    expect(fromBlank.id).toBe("ops-helper");
    expect(fromBlank.title).toBe("Incident Responder");
  });

  it("preserves hyphens while typing Slug ID, keeps auto-slugifying Name until touched, and normalizes on submit", () => {
    expect(sanitizeSlugInputWhileTyping("staff-")).toBe("staff-");
    expect(sanitizeSlugInputWhileTyping("staff-engineer")).toBe("staff-engineer");
    expect(sanitizeSlugInputWhileTyping("Staff_Engineer ")).toBe("staff-engineer-");

    let form = createBlankRecruitForm();
    form = applyRecruitNameChange(form, "S", false);
    expect(form.id).toBe("s");
    form = applyRecruitNameChange(form, "Staff Engineer", false);
    expect(form.id).toBe("staff-engineer");

    // Once the user manually edits Slug ID (idTouched = true), subsequent Name edits do not overwrite it
    form = { ...form, id: sanitizeSlugInputWhileTyping("custom-slug-") };
    form = applyRecruitNameChange(form, "Renamed Role", true);
    expect(form.id).toBe("custom-slug-");

    // Final payload strips trailing hyphens via slugifyCoworkerId
    const payload = buildCreateCoworkerPayload({ ...form, title: "Lead" });
    expect(payload.id).toBe("custom-slug");
  });
});

describe("NewWorkroomModal", () => {
  it("handles 0/1/N workspace mounts, optional Git Worktree only on Git repos, Lead selection, and single-cwd CLI hint", () => {
    expect(reconcileLeadSelection(["a"], "")).toBe("");
    expect(reconcileLeadSelection(["a", "b"], "")).toBe("a");
    expect(reconcileLeadSelection(["a", "b"], "b")).toBe("b");
    expect(reconcileLeadSelection(["b", "c"], "a")).toBe("b");

    const kimiCoworker = makeCoworker({ id: "kimi-dev", runtime: { cli: "kimi-code" } });
    const agyCoworker = makeCoworker({ id: "agy-lead", runtime: { cli: "agy" } });

    expect(shouldShowSingleCwdHint([kimiCoworker], 1)).toBe(false);
    expect(shouldShowSingleCwdHint([agyCoworker], 2)).toBe(false);
    expect(shouldShowSingleCwdHint([agyCoworker, kimiCoworker], 2)).toBe(true);

    const mounts: WorkspaceMountDraft[] = [
      {
        id: "repo-a",
        path: "/code/repo-a",
        label: "repo-a",
        access: "rw",
        is_primary: true,
        isGitRepo: true,
        gitWorktreeEnabled: false,
        gitBaseRef: "",
      },
      {
        id: "docs-dir",
        path: "/notes/docs",
        label: "docs",
        access: "ro",
        is_primary: false,
        isGitRepo: false,
        gitWorktreeEnabled: true, // ignored because isGitRepo is false
        gitBaseRef: "main",
      },
    ];

    const normalized = normalizeWorkspaceMounts(mounts);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]?.git_worktree).toBeUndefined();
    expect(normalized[1]?.git_worktree).toBeUndefined();

    const payload = buildCreateWorkroomPayload({
      title: "Multi-repo Audit",
      goal: "Check cross-repo contract",
      members: [
        { coworker_id: "agy-lead", scope_root: "", workspace_access: "rw" },
        { coworker_id: "kimi-dev", scope_root: "", workspace_access: "ro" },
      ],
      leadCoworkerId: "agy-lead",
      workspaces: mounts,
    });
    expect(payload.lead_coworker_id).toBe("agy-lead");
    expect(payload.workspaces).toHaveLength(2);

    const html = renderToStaticMarkup(
      <NewWorkroomModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworkers={[agyCoworker, kimiCoworker]}
        initialMemberIds={["agy-lead", "kimi-dev"]}
        initialWorkspaces={mounts}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    expect(html).toContain("single-cwd-cli-hint");
    expect(html).toContain("Lead: @agy-lead");
    // Isolate in Git Worktree appears once (only for repo-a, NOT for non-git docs-dir)
    const worktreeOccurrences = html.match(/Isolate in Git Worktree/g) ?? [];
    expect(worktreeOccurrences).toHaveLength(1);
  });

  it("deduplicates normalized workspace paths and allocates collision-free IDs across add/remove cycles", () => {
    expect(normalizeWorkspacePath(" /code/repo/// ")).toBe("/code/repo");
    expect(normalizeWorkspacePath("///")).toBe("/");

    expect(allocateUniqueWorkspaceId(["foo", "foo-3"], "/other/foo")).toBe("foo-2");
    expect(allocateUniqueWorkspaceId(["foo", "foo-2", "foo-3"], "/other/foo")).toBe("foo-4");

    let mounts: WorkspaceMountDraft[] = [];
    mounts = appendWorkspaceMountDraft(mounts, "/a/foo/", true);
    expect(mounts.map((w) => [w.id, w.path, w.is_primary])).toEqual([
      ["foo", "/a/foo", true],
    ]);

    // Duplicate path with/without trailing slash is ignored
    mounts = appendWorkspaceMountDraft(mounts, "/a/foo", true);
    expect(mounts).toHaveLength(1);

    mounts = appendWorkspaceMountDraft(mounts, "/b/foo", false);
    mounts = appendWorkspaceMountDraft(mounts, "/c/foo", false);
    expect(mounts.map((w) => w.id)).toEqual(["foo", "foo-2", "foo-3"]);

    // Remove foo-2, then add /d/foo -> must allocate foo-2 instead of colliding with foo-3
    mounts = mounts.filter((w) => w.id !== "foo-2");
    mounts = appendWorkspaceMountDraft(mounts, "/d/foo", false);
    expect(mounts.map((w) => w.id)).toEqual(["foo", "foo-3", "foo-2"]);
    expect(new Set(mounts.map((w) => w.id)).size).toBe(3);
  });
});

describe("RoomFeedPanel", () => {
  it("renders From -> To badges, Quote/Forward, collapsible Context Refreshed markers, and Needs-Boss banner", () => {
    const room = makeWorkroom({
      status: "paused",
      pause_reason: "hard_fuse",
      needs_owner_attention: true,
      autonomous_turns_since_owner: 12,
    });
    const messages: WorkroomMessage[] = [
      {
        id: 1,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "Please review the coworker protocol.",
        created_at: 1700000100,
      },
      {
        id: 2,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: ["sec-rev"],
        kind: "handoff",
        ref_msg_id: 1,
        body_md: "Handing off security check to @sec-rev.",
        created_at: 1700000150,
      },
      {
        id: 3,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: ["all"],
        kind: "context_refresh",
        body_md: "Handoff summary: completed T5 roster & modal components.",
        created_at: 1700000180,
      },
    ];

    expect(shouldShowWorkroomActionBanner(room)).toBe(true);
    expect(shouldShowWorkroomActionBanner(makeWorkroom({ status: "active", needs_owner_attention: false }))).toBe(false);
    expect(getDefaultComposerRecipients(room)).toEqual(["staff-eng"]);

    const html = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        messages={messages}
        onRequestUnlock={vi.fn()}
      />
    );

    expect(html).toContain("workroom-action-banner");
    expect(html).toContain("Autonomous Turn Fuse Reached (12/12)");
    expect(html).toContain("Continue");
    expect(html).toContain("Archive");
    expect(html).toContain("Quote / Forward");
    expect(html).toContain("quoted-ref-2");
    expect(html).toContain("Re: #1");
    expect(html).toContain("context-refresh-marker-3");
    expect(html).toContain("Context Refreshed");
    // Collapsed by default so handoff summary body is hidden until expanded
    expect(html).not.toContain("completed T5 roster");
    // Composer placeholder advertises Enter to send · Shift+Enter for newline
    expect(html).toContain(
      "Write an instruction or reply... (Enter to send · Shift+Enter for newline)"
    );
    expect(html).not.toContain("Cmd/Ctrl+Enter to send");
    // Paused + needs_owner_attention shows Acknowledge, Continue, and Archive
    expect(html).toContain('data-testid="workroom-acknowledge-btn"');
    expect(html).toContain('data-testid="workroom-continue-btn"');
    expect(html).toContain('data-testid="workroom-archive-btn"');
    // Timeline test anchor & pb-14 anti-occlusion padding
    expect(html).toContain('data-testid="room-feed-timeline"');
    expect(html).toContain("pb-14");
    expect(html).toContain('data-workroom-msg-id="1"');
    expect(html).toContain('data-workroom-msg-id="2"');
    // No @owner-addressed messages in this fixture -> owner-jump-nav is hidden
    expect(html).not.toContain('data-testid="owner-jump-nav"');
    expect(html).not.toContain('data-addressed-to-owner="true"');
  });

  it("highlights @owner, escalation, and completion messages with Lead -> You badge and renders owner jump navigation", () => {
    const room = makeWorkroom();
    const messages: WorkroomMessage[] = [
      {
        id: 1,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "Owner outgoing prompt",
        created_at: 1700000100,
      },
      {
        id: 2,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: ["sec-rev"],
        kind: "handoff",
        body_md: "Internal handoff",
        created_at: 1700000120,
      },
      {
        id: 3,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: ["@Owner"],
        kind: "message",
        body_md: "Lead status report for Boss",
        created_at: 1700000140,
      },
      {
        id: 4,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "sec-rev",
        recipients: ["all"],
        kind: "message",
        body_md: "Broadcast to all",
        created_at: 1700000160,
      },
      {
        id: 5,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "sec-rev",
        recipients: ["owner"],
        kind: "escalation",
        body_md: "Need Boss approval",
        created_at: 1700000180,
      },
      {
        id: 6,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: ["all"],
        kind: "completion",
        body_md: "Workroom task complete",
        created_at: 1700000200,
      },
      {
        id: 7,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "sec-rev",
        recipients: ["staff-eng"],
        kind: "escalation",
        body_md: "Internal escalation to Lead only",
        created_at: 1700000220,
      },
    ];

    const html = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        messages={messages}
        onRequestUnlock={vi.fn()}
      />
    );

    // Exactly 3 messages addressed to owner (#3, #5, #6); internal coworker->Lead escalation (#7) excluded
    expect((html.match(/data-addressed-to-owner="true"/g) ?? []).length).toBe(3);
    expect(html).toContain('data-testid="workroom-message-7"');
    expect(html).not.toContain('data-testid="workroom-message-7" data-workroom-msg-id="7" data-sender-type="coworker" data-addressed-to-owner="true"');
    expect(html).toContain('data-recipient="owner"');
    expect(html).toContain('data-testid="lead-to-owner-badge-3"');
    expect(html).toContain("Lead → You");
    // #5 is from non-lead sec-rev -> no Lead -> You badge
    expect(html).not.toContain('data-testid="lead-to-owner-badge-5"');
    // #6 is Lead completion -> Lead -> You badge present
    expect(html).toContain('data-testid="lead-to-owner-badge-6"');
    // Jump nav capsule present with total count 3
    expect(html).toContain('data-testid="owner-jump-nav"');
    expect(html).toContain('data-testid="owner-jump-counter"');
    expect(html).toContain("– / 3");
    expect(html).toContain('data-testid="owner-jump-prev"');
    expect(html).toContain('data-testid="owner-jump-next"');
    // Uses semantic tokens only (no raw Tailwind palette classes)
    expect(html).not.toMatch(/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|amber|blue|emerald)-\d{2,3}\b/);
  });

  it("renders Acknowledge without Continue on active attention banner, and Archived banner with Unarchive on archived rooms", () => {
    const activeAttentionRoom = makeWorkroom({
      status: "active",
      needs_owner_attention: true,
    });
    const activeHtml = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={activeAttentionRoom}
        messages={[]}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(activeHtml).toContain('data-testid="workroom-action-banner"');
    expect(activeHtml).toContain('data-testid="workroom-acknowledge-btn"');
    expect(activeHtml).toContain('data-testid="workroom-archive-btn"');
    expect(activeHtml).not.toContain('data-testid="workroom-continue-btn"');
    expect(activeHtml).not.toContain('data-testid="workroom-archived-banner"');

    const pausedNoAttnRoom = makeWorkroom({
      status: "paused",
      pause_reason: "owner_paused",
      needs_owner_attention: false,
    });
    const pausedHtml = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={pausedNoAttnRoom}
        messages={[]}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(pausedHtml).not.toContain('data-testid="workroom-acknowledge-btn"');
    expect(pausedHtml).toContain('data-testid="workroom-continue-btn"');
    expect(pausedHtml).toContain('data-testid="workroom-archive-btn"');

    const archivedRoom = makeWorkroom({ status: "archived", archived_at: 1700000900 });
    const archivedHtml = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={archivedRoom}
        messages={[]}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(archivedHtml).not.toContain('data-testid="workroom-action-banner"');
    expect(archivedHtml).toContain('data-testid="workroom-archived-banner"');
    expect(archivedHtml).toContain('data-testid="workroom-unarchive-btn"');
    expect(archivedHtml).toContain("Unarchive");

    // writesDisabled disables Unarchive button on archived rooms
    const archivedReadOnlyHtml = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={archivedRoom}
        messages={[]}
        writesDisabled={true}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(archivedReadOnlyHtml).toMatch(
      /<button\b[^>]*data-testid="workroom-unarchive-btn"[^>]*disabled=""/
    );
  });

  it("reconciles composer recipients on member removal, guards quote-forward for removed members, and tolerates missing/duplicate recipients", () => {
    const room = makeWorkroom();
    expect(reconcileComposerRecipients(["sec-rev"], room)).toEqual(["sec-rev"]);
    expect(reconcileComposerRecipients(["all"], room)).toEqual(["all"]);

    // Remove sec-rev from room -> falls back to lead (staff-eng)
    const afterRemoval = makeWorkroom({
      members: [makeMember({ coworker_id: "staff-eng", display_name: "Staff Engineer" })],
    });
    expect(reconcileComposerRecipients(["sec-rev"], afterRemoval)).toEqual(["staff-eng"]);
    expect(reconcileComposerRecipients(["staff-eng", "sec-rev"], afterRemoval)).toEqual([
      "staff-eng",
    ]);

    // Quote/Forward from removed member falls back to default recipients instead of targeting removed ID
    expect(
      getQuoteForwardRecipients(
        { sender_type: "coworker", sender_id: "sec-rev" },
        afterRemoval
      )
    ).toEqual(["staff-eng"]);
    expect(
      getQuoteForwardRecipients(
        { sender_type: "coworker", sender_id: "sec-rev" },
        room
      )
    ).toEqual(["sec-rev"]);

    // Guard missing/duplicate recipients in message rendering
    const edgeMessages: WorkroomMessage[] = [
      {
        id: 10,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "staff-eng",
        recipients: undefined as unknown as string[],
        kind: "message",
        body_md: "Fallback recipient test",
        created_at: 1700000200,
      },
      {
        id: 11,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["sec-rev", "sec-rev"],
        kind: "message",
        body_md: "Duplicate recipient badge test",
        created_at: 1700000210,
      },
    ];
    const html = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        messages={edgeMessages}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain("@all");
    expect(html).toContain("Duplicate recipient badge test");
  });

  it("renders Feed image/file attach buttons, disables @file when 0 workspaces, renders lightweight attachment chips, and supports attachment-only messages", () => {
    const roomWithWs = makeWorkroom();
    const roomNoWs = makeWorkroom({ id: "rm-no-ws", workspaces: [] });
    const messagesWithAttachments: WorkroomMessage[] = [
      {
        id: 21,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "Check this screenshot and file",
        attachments: [
          {
            type: "image",
            mime_type: "image/png",
            name: "screenshot.png",
            size_bytes: 2048,
          },
          {
            type: "project_file",
            path: "src/app.ts",
            start_line: 10,
            end_line: 25,
          },
        ],
        created_at: 1700000300,
      },
      {
        id: 22,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "",
        attachments: [
          {
            type: "image",
            mime_type: "image/jpeg",
            name: "pure.jpg",
            size_bytes: 512,
          },
        ],
        created_at: 1700000310,
      },
    ];

    const htmlWithWs = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={roomWithWs}
        messages={messagesWithAttachments}
        onOpenFileLink={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(htmlWithWs).toContain('data-testid="feed-attach-image-btn"');
    expect(htmlWithWs).toContain('data-testid="feed-image-input"');
    expect(htmlWithWs).toContain('data-testid="feed-attach-file-btn"');
    expect(htmlWithWs).not.toMatch(/data-testid="feed-attach-file-btn"[^>]*disabled=""/);
    expect(htmlWithWs).toContain('data-testid="workroom-msg-attachments-21"');
    expect(htmlWithWs).toContain('data-testid="workroom-msg-image-21-0"');
    expect(htmlWithWs).toContain("screenshot.png");
    expect(htmlWithWs).toContain("2 KB");
    expect(htmlWithWs).toContain('data-testid="workroom-msg-file-21-1"');
    expect(htmlWithWs).toContain("@src/app.ts");
    expect(htmlWithWs).toContain(":L10-L25");
    expect(htmlWithWs).toContain('data-testid="workroom-msg-attachments-22"');
    expect(htmlWithWs).toContain('data-testid="workroom-msg-image-22-0"');
    expect(htmlWithWs).toContain("pure.jpg");
    expect(htmlWithWs).toContain("512 B");
    // Pure-attachment message #22 must not render an empty markdown body container.
    const msg22Start = htmlWithWs.indexOf('data-testid="workroom-message-22"');
    expect(msg22Start).toBeGreaterThan(-1);
    const msg22Slice = htmlWithWs.slice(msg22Start, htmlWithWs.indexOf("</article>", msg22Start));
    expect(msg22Slice).not.toContain("prose-invert");

    const htmlNoWs = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={roomNoWs}
        messages={[]}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(htmlNoWs).toMatch(/<button[^>]*data-testid="feed-attach-file-btn"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="feed-attach-file-btn"/);
    expect(htmlNoWs).toContain('title="Mount a workspace to attach project files"');

    // Pure-attachment drafts targeting busy members trigger the busy queue hint.
    expect(
      getBusyTargetedMembers({
        draftBody: "",
        hasAttachments: true,
        effectiveRecipients: ["staff-eng"],
        room: roomWithWs,
      }).map((m) => m.coworker_id)
    ).toEqual(["staff-eng"]);
    expect(
      getBusyTargetedMembers({
        draftBody: "",
        hasAttachments: false,
        effectiveRecipients: ["staff-eng"],
        room: roomWithWs,
      })
    ).toEqual([]);
  });
});

describe("WorkroomRightRail", () => {
  it("renders members with status dots, Lead badge, RW/RO pills, and workspaces with Git worktree branch + Browse/Diff buttons", () => {
    const room = makeWorkroom({
      members: [
        makeMember({
          coworker_id: "staff-eng",
          display_name: "Staff Engineer",
          status: "running",
          session_id: "sess-live-1",
        }),
        makeMember({
          coworker_id: "sec-rev",
          display_name: "Security Reviewer",
          workspace_access: { "ws-hydra": "ro" },
          status: "idle",
          session_id: "",
        }),
      ],
    });
    const extraTrusted = makeCoworker({ id: "writer", name: "Editorial Producer" });
    const extraUntrusted = makeCoworker({
      id: "untrusted-x",
      scope_root: "/repo/x",
      trust_status: "untrusted",
    });

    const invitable = getInvitableCoworkers(
      [makeCoworker({ id: "staff-eng" }), extraTrusted, extraUntrusted],
      room.members
    );
    expect(invitable.map((c) => c.id)).toEqual(["writer"]);

    const html = renderToStaticMarkup(
      <WorkroomRightRail
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        availableCoworkers={[extraTrusted]}
        onInspectMember={vi.fn()}
        onBrowseWorkspace={vi.fn()}
        onOpenWorkspaceDiff={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    expect(html).toContain("member-status-dot-staff-eng");
    expect(html).toContain("lead-badge-staff-eng");
    expect(html).toContain('data-testid="right-rail-refresh-all-btn"');
    expect(html).toContain('data-testid="right-rail-force-reset-staff-eng"');
    expect(html).not.toContain('data-testid="right-rail-force-reset-sec-rev"');
    expect(html).toContain("Invite Coworker");
    expect(html).toContain("Refresh All");
    expect(html).toContain("Refresh Context");
    expect(html).toContain("Force Reset");
    expect(html).toContain("Abort");
    expect(html).toContain("Make Lead");
    expect(html).toContain("workroom/rm-1");
    expect(html).toContain("Browse Files");
    expect(html).toContain("Git Diff");
  });

  it("clearly indicates isolated worktree path and dual-path tooltip on workspace card while keeping non-worktree mounts unchanged", () => {
    const isolatedPath = "/Users/dev/.hydra/worktrees/rm-1/hydra";
    const sourcePath = "/Users/dev/codes/hydra";
    const plainPath = "/Users/dev/codes/docs-site";
    const fallbackWtPath = "/Users/dev/codes/shared-lib";

    const room = makeWorkroom({
      workspaces: [
        {
          id: "ws-isolated",
          path: sourcePath,
          label: "hydra",
          access: "rw",
          is_primary: true,
          git_worktree: {
            enabled: true,
            branch: "workroom/rm-1",
            base_ref: "dev",
            worktree_path: isolatedPath,
          },
        },
        {
          id: "ws-plain",
          path: plainPath,
          label: "docs-site",
          access: "ro",
          is_primary: false,
        },
        {
          id: "ws-wt-no-path",
          path: fallbackWtPath,
          label: "shared-lib",
          access: "rw",
          is_primary: false,
          git_worktree: {
            enabled: true,
            branch: "workroom/shared",
          },
        },
      ],
    });

    const html = renderToStaticMarkup(
      <WorkroomRightRail
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        availableCoworkers={[]}
        onInspectMember={vi.fn()}
        onBrowseWorkspace={vi.fn()}
        onOpenWorkspaceDiff={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );

    // Isolated worktree card shows effective worktree short path, Isolated badge, and dual-path aria-label
    expect(html).toContain('data-testid="rail-workspace-path-ws-isolated"');
    expect(html).toContain("…/rm-1/hydra");
    expect(html).not.toContain(">…/codes/hydra<");
    expect(html).toContain('data-testid="rail-workspace-isolated-badge-ws-isolated"');
    expect(html).toContain(">Isolated<");
    expect(html).toContain(
      `aria-label="Worktree: ${isolatedPath} · Source: ${sourcePath}"`
    );

    // Non-worktree mount remains unchanged: shows source path with native title and no worktree/isolated badges
    expect(html).toContain('data-testid="rail-workspace-path-ws-plain"');
    expect(html).toContain(`title="${plainPath}"`);
    expect(html).toContain("…/codes/docs-site");
    expect(html).not.toContain('data-testid="rail-workspace-worktree-ws-plain"');
    expect(html).not.toContain('data-testid="rail-workspace-isolated-badge-ws-plain"');

    // Worktree enabled without distinct worktree_path falls back cleanly to mount.path without Isolated badge
    expect(html).toContain('data-testid="rail-workspace-path-ws-wt-no-path"');
    expect(html).toContain(`title="${fallbackWtPath}"`);
    expect(html).toContain('data-testid="rail-workspace-worktree-ws-wt-no-path"');
    expect(html).not.toContain('data-testid="rail-workspace-isolated-badge-ws-wt-no-path"');

    // Semantic theme token hygiene on isolated worktree card
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(html).not.toMatch(/\b(slate|gray|zinc|neutral|stone)-\d{2,3}\b/);
  });

  it("parses @mention body routing, delivery status, and member unread backlog accurately", () => {
    const room = makeWorkroom({
      lead_coworker_id: "staff-eng",
      members: [
        makeMember({
          coworker_id: "staff-eng",
          display_name: "Staff Engineer",
          status: "running",
          last_read_msg_id: 1,
        }),
        makeMember({
          coworker_id: "sec-rev",
          display_name: "Security Reviewer",
          status: "idle",
          last_read_msg_id: 2,
        }),
      ],
    });

    // @mention parsing resolves members, @lead, @all, and ignores email addresses.
    expect(parseBodyMentions("@sec-rev please audit qa@hydra.local", room)).toEqual(["sec-rev"]);
    expect(parseBodyMentions("cc @lead and @sec-rev", room)).toEqual(["staff-eng", "sec-rev"]);
    expect(parseBodyMentions("hey @all check in", room)).toEqual(["all"]);
    expect(parseBodyMentions("plain email test@sec-rev.dev", room)).toEqual([]);

    // Auto-routing vs manual override.
    expect(
      resolveComposerRecipients({
        draftBody: "@sec-rev check auth",
        selectedRecipients: ["staff-eng"],
        manuallySet: false,
        room,
      })
    ).toEqual({ recipients: ["sec-rev"], fromMention: true });
    expect(
      resolveComposerRecipients({
        draftBody: "@sec-rev check auth",
        selectedRecipients: ["staff-eng"],
        manuallySet: true,
        room,
      })
    ).toEqual({ recipients: ["staff-eng"], fromMention: false });

    const messages: WorkroomMessage[] = [
      {
        id: 1,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "Initial task",
        created_at: 1700000010,
      },
      {
        id: 2,
        room_id: "rm-1",
        sender_type: "owner",
        sender_id: "owner",
        recipients: ["staff-eng"],
        kind: "message",
        body_md: "Follow-up while running",
        created_at: 1700000020,
      },
      {
        id: 3,
        room_id: "rm-1",
        sender_type: "coworker",
        sender_id: "sec-rev",
        recipients: ["staff-eng"],
        kind: "handoff",
        body_md: "Review complete",
        created_at: 1700000030,
      },
    ];

    expect(getMessageDeliveryStatus(messages[0]!, room)).toEqual({
      state: "delivered",
      label: "Delivered",
    });
    expect(getMessageDeliveryStatus(messages[1]!, room)).toEqual({
      state: "queued",
      label: "Queued · @staff-eng running",
    });
    expect(computeMemberUnreadCount(room, room.members[0]!, messages)).toBe(2);
    expect(computeMemberUnreadCount(room, room.members[1]!, messages)).toBe(0);

    const feedHtml = renderToStaticMarkup(
      <RoomFeedPanel
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        messages={messages}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(feedHtml).toContain('data-testid="msg-delivery-status-1"');
    expect(feedHtml).toContain("Delivered");
    expect(feedHtml).toContain("Queued · @staff-eng running");
    // Initial empty composer draft must not show the busy queue hint even when a targeted member is running.
    expect(feedHtml).not.toContain('data-testid="composer-busy-queue-hint"');

    // Busy queue hint gating: hidden when draft is empty/whitespace or room is archived,
    // shown only when composing a non-empty draft targeting a running or waiting_input coworker.
    expect(
      getBusyTargetedMembers({
        draftBody: "",
        effectiveRecipients: ["staff-eng"],
        room,
      })
    ).toEqual([]);
    expect(
      getBusyTargetedMembers({
        draftBody: "   \n\t  ",
        effectiveRecipients: ["staff-eng"],
        room,
      })
    ).toEqual([]);
    expect(
      getBusyTargetedMembers({
        draftBody: "Follow-up while running",
        effectiveRecipients: ["staff-eng"],
        room,
      }).map((m) => m.coworker_id)
    ).toEqual(["staff-eng"]);
    expect(
      getBusyTargetedMembers({
        draftBody: "Message to idle member",
        effectiveRecipients: ["sec-rev"],
        room,
      })
    ).toEqual([]);
    const waitingRoom = makeWorkroom({
      members: [
        makeMember({ coworker_id: "staff-eng", status: "running" }),
        makeMember({ coworker_id: "sec-rev", status: "waiting_input" }),
      ],
    });
    expect(
      getBusyTargetedMembers({
        draftBody: "Broadcast while busy",
        effectiveRecipients: ["all"],
        room: waitingRoom,
      }).map((m) => m.coworker_id)
    ).toEqual(["staff-eng", "sec-rev"]);
    expect(
      getBusyTargetedMembers({
        draftBody: "Draft in archived room",
        effectiveRecipients: ["all"],
        room: { ...waitingRoom, status: "archived" },
      })
    ).toEqual([]);

    const railHtml = renderToStaticMarkup(
      <WorkroomRightRail
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        messages={messages}
        availableCoworkers={[]}
        onInspectMember={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(railHtml).toContain('data-testid="member-unread-badge-staff-eng"');
    expect(railHtml).toContain("2 queued");

    // applyMemberStatusToWorkroom resets unread_count to 0 even if omitted on wire.
    const cleared = applyMemberStatusToWorkroom(
      makeWorkroom({
        members: [makeMember({ coworker_id: "staff-eng", status: "running", unread_count: 2 })],
      }),
      {
        machine_id: "m1",
        room_id: "rm-1",
        member: makeMember({ coworker_id: "staff-eng", status: "idle", last_read_msg_id: 5 }),
      }
    );
    expect(cleared.members[0]?.unread_count).toBe(0);

    // mergePostMessageWorkroomSnapshot must not regress live WS waiting_input / newer watermark.
    const liveRoom = makeWorkroom({
      needs_owner_attention: true,
      members: [
        makeMember({
          coworker_id: "sunny",
          status: "waiting_input",
          last_read_msg_id: 13,
          unread_count: 0,
        }),
      ],
    });
    const staleHttpRoom = makeWorkroom({
      needs_owner_attention: false,
      members: [
        makeMember({
          coworker_id: "sunny",
          status: "running",
          last_read_msg_id: 12,
          unread_count: 1,
        }),
      ],
    });
    const merged = mergePostMessageWorkroomSnapshot(liveRoom, staleHttpRoom);
    expect(merged.members[0]?.status).toBe("waiting_input");
    expect(merged.members[0]?.last_read_msg_id).toBe(13);
    expect(merged.members[0]?.unread_count).toBe(0);
    expect(merged.needs_owner_attention).toBe(true);

    // mergePostMessageWorkroomSnapshot must not regress a newer WS completed/paused state
    // back to stale HTTP "active" / empty completion_summary when HTTP response arrives late.
    const liveCompletedRoom = makeWorkroom({
      status: "completed",
      pause_reason: "",
      completion_summary: "All PRs verified and completed.",
      autonomous_turns_since_owner: 3,
      needs_owner_attention: true,
      message_count: 17,
      updated_at: 1700000500,
      members: [
        makeMember({ coworker_id: "staff-eng", status: "idle", last_read_msg_id: 16 }),
      ],
    });
    const staleActiveHttpRoom = makeWorkroom({
      status: "active",
      pause_reason: "",
      completion_summary: "",
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      message_count: 16,
      updated_at: 1700000499,
      members: [
        makeMember({ coworker_id: "staff-eng", status: "running", last_read_msg_id: 15 }),
      ],
    });
    const mergedCompleted = mergePostMessageWorkroomSnapshot(
      liveCompletedRoom,
      staleActiveHttpRoom
    );
    expect(mergedCompleted.status).toBe("completed");
    expect(mergedCompleted.completion_summary).toBe("All PRs verified and completed.");
    expect(mergedCompleted.autonomous_turns_since_owner).toBe(3);
    expect(mergedCompleted.needs_owner_attention).toBe(true);
    expect(mergedCompleted.message_count).toBe(17);

    // Conversely, when Owner posts a new follow-up resuming a completed room (incoming is newer)
    // and Go `omitempty` omits cleared completion_summary/pause_reason on the wire,
    // the fresh HTTP snapshot transitions status back to "active" and clears completion_summary to "".
    const resumedHttpRoom = makeWorkroom({
      status: "active",
      pause_reason: undefined,
      completion_summary: undefined,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      message_count: 18,
      updated_at: 1700000600,
      members: [
        makeMember({ coworker_id: "staff-eng", status: "running", last_read_msg_id: 16 }),
      ],
    });
    const mergedResumed = mergePostMessageWorkroomSnapshot(
      liveCompletedRoom,
      resumedHttpRoom,
      18
    );
    expect(mergedResumed.status).toBe("active");
    expect(mergedResumed.pause_reason).toBe("");
    expect(mergedResumed.completion_summary).toBe("");
    expect(mergedResumed.autonomous_turns_since_owner).toBe(0);
    expect(mergedResumed.needs_owner_attention).toBe(false);
    expect(mergedResumed.message_count).toBe(18);
    expect(mergedResumed.members[0]?.status).toBe("running");

    // Fast-turn race regression: when WS EventWorkroomMemberStatus("idle") arrives BEFORE
    // the HTTP PostWorkroomMessageResponse for postedMsgId=20 (both carrying last_read_msg_id=20),
    // mergePostMessageWorkroomSnapshot MUST NOT regress status from "idle" back to stale "running"
    // even when message_count and updated_at are identical.
    const liveAlreadyIdleRoom = makeWorkroom({
      message_count: 20,
      updated_at: 1700000700,
      members: [
        makeMember({ coworker_id: "att-lead", status: "idle", last_read_msg_id: 20, unread_count: 0 }),
      ],
    });
    const staleRunningPostRespRoom = makeWorkroom({
      message_count: 20,
      updated_at: 1700000700,
      members: [
        makeMember({ coworker_id: "att-lead", status: "running", last_read_msg_id: 20, unread_count: 0 }),
      ],
    });
    const mergedFastTurn = mergePostMessageWorkroomSnapshot(
      liveAlreadyIdleRoom,
      staleRunningPostRespRoom,
      20
    );
    expect(mergedFastTurn.members[0]?.status).toBe("idle");

    // Likewise, an out-of-order EventWorkroomUpdated with older message_count/updated_at
    // must not clobber a newer idle member status back to running at the same last_read_msg_id.
    const liveRepliedIdleRoom = makeWorkroom({
      message_count: 21,
      updated_at: 1700000701,
      members: [
        makeMember({ coworker_id: "att-lead", status: "idle", last_read_msg_id: 20, unread_count: 0 }),
      ],
    });
    const mergedWsSummary = mergeWorkroomInList([liveRepliedIdleRoom], staleRunningPostRespRoom);
    expect(mergedWsSummary[0]?.members[0]?.status).toBe("idle");
  });
});

describe("Semantic theme token hygiene", () => {
  it("uses Hydra semantic theme tokens with zero hardcoded hex or raw slate/gray/zinc colors across rendered panels", () => {
    const coworker = makeCoworker();
    const room = makeWorkroom({ needs_owner_attention: true });
    const renderedPanels = [
      renderToStaticMarkup(
        <TeamRosterPanel
          coworkers={[coworker]}
          onSelectCoworker={vi.fn()}
          onRecruitClick={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <CoworkerProfileDrawer
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          coworker={coworker}
          initialDetail={{ summary: coworker, soul_md: "# Soul", memory_md: "# Memory" }}
          onClose={vi.fn()}
          onUpdated={vi.fn()}
          onDeleted={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <RecruitCoworkerModal
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          initialTab="templates"
          onClose={vi.fn()}
          onCreated={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <NewWorkroomModal
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          coworkers={[coworker]}
          onClose={vi.fn()}
          onCreated={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <RoomFeedPanel
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          workroom={room}
          messages={[]}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <WorkroomRightRail
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          workroom={room}
          availableCoworkers={[]}
          onInspectMember={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <WorkroomMemoryCard
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          workroom={room}
          onRequestUnlock={vi.fn()}
        />
      ),
      renderToStaticMarkup(
        <CoworkerMemoryPanels
          client={makeStubClient()}
          vault={makeStubVault()}
          machineId="m1"
          coworkerId="staff-eng"
          scopeRoot=""
          onMemoryContentChanged={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      ),
    ];

    const rawColorRe = /\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone)-\d{2,3}\b/;
    for (const html of renderedPanels) {
      expect(html).not.toMatch(rawColorRe);
    }
  });

  it("applyMemberStatusToWorkroom clears omitted omitempty runtime fields (session_id, last_error) after refresh/reset", () => {
    const room = makeWorkroom({
      members: [
        makeMember({
          coworker_id: "staff-eng",
          display_name: "Staff Engineer",
          status: "error",
          session_id: "sess-old-1",
          session_agent_type: "agy",
          last_error: "hung turn",
          consecutive_failures: 3,
          pending_refresh_summary: "old summary",
          context_health: {
            level: "heavy",
            turn_count: 22,
            total_bytes: 260000,
            compaction_count: 1,
          },
        }),
      ],
    });
    // Simulate Go JSON payload where empty/zero fields with `omitempty` are absent.
    const wireMember = {
      room_id: room.id,
      coworker_id: "staff-eng",
      display_name: "Staff Engineer",
      status: "idle",
      last_read_msg_id: 5,
      joined_at: 1700000000,
      last_active_at: 1700000200,
    } as unknown as WorkroomMember;

    const updated = applyMemberStatusToWorkroom(room, {
      machine_id: "m1",
      room_id: room.id,
      member: wireMember,
    });
    const m = updated.members[0]!;
    expect(m.status).toBe("idle");
    expect(m.session_id).toBe("");
    expect(m.last_error).toBe("");
    expect(m.consecutive_failures).toBe(0);
    expect(m.pending_refresh_summary).toBe("");
    expect(m.context_health).toBeUndefined();
  });

  it("renders WorkroomRightRail context health pills and NewWorkroomModal auto-rotate toggle with semantic colors", () => {
    const coworker = makeCoworker();
    const room = makeWorkroom({
      members: [
        makeMember({
          coworker_id: "staff-eng",
          session_id: "sess-1",
          context_health: {
            level: "heavy",
            turn_count: 21,
            total_bytes: 256000,
            compaction_count: 2,
            last_input_tokens: 170000,
            context_window_tokens: 200000,
          },
        }),
        makeMember({
          coworker_id: "sec-rev",
          session_id: "",
        }),
      ],
    });
    const railHtml = renderToStaticMarkup(
      <WorkroomRightRail
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        workroom={room}
        availableCoworkers={[coworker]}
        onInspectMember={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(railHtml).toContain('data-testid="member-context-health-staff-eng"');
    expect(railHtml).toContain("Heavy 85%");
    expect(railHtml).toContain("tabular-nums");
    expect(railHtml).toContain("85% context");
    expect(railHtml).not.toContain("170000/200000");
    // Context health pill must use portaled <Tooltip> + aria-label, NEVER native title=.
    const badgeTagMatch = railHtml.match(/<span[^>]*data-testid="member-context-health-staff-eng"[^>]*>/);
    expect(badgeTagMatch?.[0]).toBeTruthy();
    expect(badgeTagMatch?.[0]).toContain("aria-label=");
    expect(badgeTagMatch?.[0]).not.toContain("title=");
    expect(railHtml).not.toContain('data-testid="member-context-health-sec-rev"');

    const modalHtml = renderToStaticMarkup(
      <NewWorkroomModal
        client={makeStubClient()}
        vault={makeStubVault()}
        machineId="m1"
        coworkers={[coworker]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(modalHtml).toContain('data-testid="new-workroom-auto-rotate"');
    expect(
      buildCreateWorkroomPayload({
        title: "Auto Room",
        goal: "",
        members: [{ coworker_id: "staff-eng", scope_root: "", workspace_access: "rw" }],
        leadCoworkerId: "staff-eng",
        workspaces: [],
        autoRotateOnIdle: true,
      }).auto_rotate_on_idle
    ).toBe(true);
  });

  it("formatContextHealthTooltip shows integer percentage without raw tokens or K/M units and guards invalid numbers", () => {
    const enTip = formatContextHealthTooltip(
      {
        level: "fresh",
        turn_count: 15,
        total_bytes: 140 * 1024,
        compaction_count: 0,
        last_input_tokens: 13601,
        context_window_tokens: 1048576,
      },
      "en"
    );
    expect(enTip).toBe("Context: Fresh · 15 turns · ~140 KB · 0 compactions · 1% context");
    expect(enTip).not.toMatch(/13601|1048576|13\.6K|1\.05M|tokens/i);

    const zhTip = formatContextHealthTooltip(
      {
        level: "warm",
        turn_count: 8,
        total_bytes: 64 * 1024,
        compaction_count: 1,
        last_input_tokens: 685000,
        context_window_tokens: 1000000,
      },
      "zh-CN"
    );
    expect(zhTip).toBe("上下文：偏高 · 8 轮 · 约 64 KB · 1 次压缩 · 窗口 69%");

    // Overflow >100% still renders cleanly as integer percent.
    const overflowTip = formatContextHealthTooltip(
      {
        level: "heavy",
        turn_count: 5,
        total_bytes: 10 * 1024,
        compaction_count: 0,
        last_input_tokens: 210000,
        context_window_tokens: 200000,
      },
      "en"
    );
    expect(overflowTip).toContain("105% context");

    // Non-finite, zero, or missing window/tokens fall back cleanly to Layer 1 tooltip without % or NaN.
    for (const bad of [
      { last_input_tokens: 0, context_window_tokens: 1048576 },
      { last_input_tokens: 50000, context_window_tokens: 0 },
      { last_input_tokens: Number.NaN, context_window_tokens: 200000 },
      { last_input_tokens: 50000, context_window_tokens: Number.POSITIVE_INFINITY },
    ]) {
      const tip = formatContextHealthTooltip(
        {
          level: "fresh",
          turn_count: 2,
          total_bytes: 2048,
          compaction_count: 0,
          ...bad,
        },
        "en"
      );
      expect(tip).toBe("Context: Fresh · 2 turns · ~2 KB · 0 compactions");
      expect(tip).not.toContain("%");
      expect(tip).not.toContain("NaN");
    }
  });

  it("getContextHealthPercent and formatContextHealthBadgeText display percent when telemetry is valid and omit it otherwise", () => {
    expect(
      getContextHealthPercent({ last_input_tokens: 140000, context_window_tokens: 1000000 })
    ).toBe(14);
    expect(
      formatContextHealthBadgeText(
        {
          level: "fresh",
          turn_count: 3,
          total_bytes: 8192,
          compaction_count: 0,
          last_input_tokens: 140000,
          context_window_tokens: 1000000,
        },
        "en"
      )
    ).toBe("Fresh 14%");
    expect(
      formatContextHealthBadgeText(
        {
          level: "fresh",
          turn_count: 3,
          total_bytes: 8192,
          compaction_count: 0,
          last_input_tokens: 140000,
          context_window_tokens: 1000000,
        },
        "zh-CN"
      )
    ).toBe("清爽 14%");
    expect(
      formatContextHealthBadgeText(
        {
          level: "warm",
          turn_count: 8,
          total_bytes: 32768,
          compaction_count: 1,
          last_input_tokens: 680000,
          context_window_tokens: 1000000,
        },
        "zh-CN"
      )
    ).toBe("偏高 68%");
    expect(
      formatContextHealthBadgeText(
        {
          level: "heavy",
          turn_count: 12,
          total_bytes: 65536,
          compaction_count: 2,
          last_input_tokens: 170000,
          context_window_tokens: 200000,
        },
        "zh-CN"
      )
    ).toBe("过载 85%");

    // Missing, zero, negative, or non-finite telemetry falls back cleanly with NO %, NaN, or 0%.
    for (const bad of [
      {},
      { last_input_tokens: 0, context_window_tokens: 1048576 },
      { last_input_tokens: 50000, context_window_tokens: 0 },
      { last_input_tokens: -100, context_window_tokens: 200000 },
      { last_input_tokens: Number.NaN, context_window_tokens: 200000 },
      { last_input_tokens: 50000, context_window_tokens: Number.POSITIVE_INFINITY },
    ]) {
      expect(getContextHealthPercent(bad)).toBeNull();
      const badgeEn = formatContextHealthBadgeText(
        {
          level: "fresh",
          turn_count: 2,
          total_bytes: 2048,
          compaction_count: 0,
          ...bad,
        },
        "en"
      );
      expect(badgeEn).toBe("Fresh");
      expect(badgeEn).not.toContain("%");
      expect(badgeEn).not.toContain("NaN");
      const badgeZh = formatContextHealthBadgeText(
        {
          level: "warm",
          turn_count: 2,
          total_bytes: 2048,
          compaction_count: 0,
          ...bad,
        },
        "zh-CN"
      );
      expect(badgeZh).toBe("偏高");
    }
  });
});
