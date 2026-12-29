import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkroomMember, WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import {
  formatRecipientBadge,
  getAddressedMembersForMessage,
  getBusyTargetedMembers,
  getPrimaryWorkspacePath,
  kindBadgeLabel,
  resolveSenderLabel,
} from "./roomFeedHelpers.js";
import { RoomFeedBanners } from "./RoomFeedBanners.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { RoomFeedComposer } from "./RoomFeedComposer.js";
import { translate } from "../../i18n/index.js";

function makeMember(
  id: string,
  overrides: Partial<WorkroomMember> = {}
): WorkroomMember {
  return {
    room_id: "rm-1",
    coworker_id: id,
    scope_root: "",
    display_name: id === "lead" ? "Tech Lead" : `Member ${id}`,
    avatar: id === "lead" ? "⭐" : "🛠️",
    color: "info",
    workspace_access: { "ws-1": "rw" },
    session_agent_type: "agy",
    session_id: "s-1",
    status: "idle",
    consecutive_failures: 0,
    last_read_msg_id: 0,
    joined_at: 1700000000,
    last_active_at: 1700000500,
    sessions: [],
    ...overrides,
  };
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Refactor Room",
    goal: "Decompose RoomFeedPanel",
    status: "active",
    lead_coworker_id: "lead",
    workspaces: [
      {
        id: "ws-1",
        path: "/repo/hydra",
        label: "Hydra",
        access: "rw",
        is_primary: true,
        git_worktree: {
          enabled: true,
          worktree_path: "/repo/hydra-wt",
          branch: "feat/decompose",
        },
      },
    ],
    max_autonomous_turns: 12,
    soft_escalate_turns: 6,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [makeMember("lead"), makeMember("dev")],
    message_count: 2,
    created_at: 1700000000,
    updated_at: 1700000500,
    ...overrides,
  };
}

function makeMsg(
  id: number,
  overrides: Partial<WorkroomMessage> = {}
): WorkroomMessage {
  return {
    id,
    room_id: "rm-1",
    sender_type: "coworker",
    sender_id: "lead",
    recipients: ["@owner"],
    kind: "message",
    body_md: `Message body #${id}`,
    created_at: 1700000000 + id,
    ...overrides,
  };
}

const tEn = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
  translate("en", key, params);

describe("roomFeedHelpers extracted pure helpers", () => {
  it("resolves primary workspace path preferring git_worktree.worktree_path", () => {
    const room = makeRoom();
    expect(getPrimaryWorkspacePath(room)).toBe("/repo/hydra-wt");

    const plainRoom = makeRoom({
      workspaces: [{ id: "ws-1", path: "/repo/plain", label: "Plain", access: "rw", is_primary: false }],
    });
    expect(getPrimaryWorkspacePath(plainRoom)).toBe("/repo/plain");
    expect(getPrimaryWorkspacePath(makeRoom({ workspaces: [] }))).toBe("");
  });

  it("formats recipient badges and resolves sender labels accurately", () => {
    const room = makeRoom();
    expect(formatRecipientBadge("all", room)).toEqual({ label: "@all", isLead: false });
    expect(formatRecipientBadge("@owner", room)).toEqual({ label: "@owner", isLead: false });
    expect(formatRecipientBadge("lead", room)).toEqual({ label: "@lead", isLead: true });
    expect(formatRecipientBadge("@dev", room)).toEqual({ label: "@dev", isLead: false });

    expect(resolveSenderLabel({ sender_type: "owner", sender_id: "" }, room, "en").label).toBe(
      "Owner"
    );
    expect(resolveSenderLabel({ sender_type: "system", sender_id: "" }, room, "en").label).toBe(
      "System"
    );
    expect(resolveSenderLabel({ sender_type: "coworker", sender_id: "lead" }, room, "en")).toMatchObject({
      label: "Tech Lead",
      isLead: true,
    });
    expect(resolveSenderLabel({ sender_type: "coworker", sender_id: "ghost" }, room, "en")).toMatchObject({
      label: "@ghost",
      isLead: false,
    });
  });

  it("maps message kinds to badge metadata and filters addressed members", () => {
    expect(kindBadgeLabel("handoff", "en")?.label).toBe("Handoff");
    expect(kindBadgeLabel("escalation", "en")?.label).toBe("Escalation");
    expect(kindBadgeLabel("completion", "en")?.label).toBe("Completed");
    expect(kindBadgeLabel("fallback_reply", "en")?.label).toBe("Fallback Reply");
    expect(kindBadgeLabel("system_notice", "en")?.label).toBe("System");
    expect(kindBadgeLabel("message", "en")).toBeNull();

    const room = makeRoom();
    expect(
      getAddressedMembersForMessage(
        makeMsg(1, { kind: "context_refresh", recipients: ["all"] }),
        room
      )
    ).toEqual([]);
    expect(
      getAddressedMembersForMessage(
        makeMsg(2, { sender_type: "coworker", sender_id: "lead", recipients: ["all"] }),
        room
      ).map((m) => m.coworker_id)
    ).toEqual(["dev"]);
    expect(
      getAddressedMembersForMessage(
        makeMsg(3, { sender_type: "owner", sender_id: "", recipients: [] }),
        room
      ).map((m) => m.coworker_id)
    ).toEqual(["lead"]);
  });
});

describe("RoomFeed stateless presentational subcomponents", () => {
  it("renders RoomFeedBanners action, completed long-summary, archived, and dismissible error states with mobile-safe responsive layout", () => {
    const html = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={makeRoom({
          status: "completed",
          needs_owner_attention: true,
          completion_summary: "All PRs merged cleanly with full mobile and E2E verification.",
        })}
        showActionBanner={true}
        isArchived={true}
        writesDisabled={false}
        bannerBusy={null}
        bannerError="Action failed"
        t={tEn}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="workroom-action-banner"');
    expect(html).toContain('data-testid="workroom-action-banner-text"');
    expect(html).toContain("flex flex-col sm:flex-row sm:flex-wrap sm:items-start sm:justify-between gap-2.5");
    expect(html).toContain("sm:min-w-[220px] flex-1");
    expect(html).toContain("break-words max-h-24 sm:max-h-32 overflow-y-auto");
    expect(html).toContain("flex flex-wrap items-center gap-1.5 shrink-0");
    expect(html).toContain('data-testid="workroom-acknowledge-btn"');
    expect(html).toContain('data-testid="workroom-continue-btn"');
    expect(html).toContain('data-testid="workroom-archive-btn"');
    expect(html).toContain('data-testid="workroom-archived-banner"');
    expect(html).toContain("flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 shrink-0");
    expect(html).toContain("self-start sm:self-auto");
    expect(html).toContain('data-testid="workroom-banner-error"');
    expect(html).toContain("Action failed");
  });

  it("renders completion_summary strictly when status === completed and never leaks stale summaries into active or paused banners", () => {
    const staleSummary = "STALE_PREVIOUS_ROUND_COMPLETION_SUMMARY";

    const completedHtml = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={makeRoom({
          status: "completed",
          needs_owner_attention: true,
          completion_summary: staleSummary,
        })}
        showActionBanner={true}
        isArchived={false}
        writesDisabled={false}
        bannerBusy={null}
        bannerError=""
        t={tEn}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(completedHtml).toContain(staleSummary);

    // Active Needs Boss Attention banner must ignore any stale completion_summary and render defaultDesc.
    const activeHtml = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={makeRoom({
          status: "active",
          needs_owner_attention: true,
          completion_summary: staleSummary,
        })}
        showActionBanner={true}
        isArchived={false}
        writesDisabled={false}
        bannerBusy={null}
        bannerError=""
        t={tEn}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(activeHtml).toContain(tEn("feed.banner.needsBossTitle"));
    expect(activeHtml).not.toContain(staleSummary);
    expect(activeHtml).toContain(tEn("feed.banner.defaultDesc"));

    // Paused hard_fuse banner must render hardFuseDesc, never stale completion_summary.
    const hardFuseHtml = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={makeRoom({
          status: "paused",
          pause_reason: "hard_fuse",
          autonomous_turns_since_owner: 12,
          needs_owner_attention: true,
          completion_summary: staleSummary,
        })}
        showActionBanner={true}
        isArchived={false}
        writesDisabled={false}
        bannerBusy={null}
        bannerError=""
        t={tEn}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(hardFuseHtml).not.toContain(staleSummary);
    expect(hardFuseHtml).toContain(tEn("feed.banner.hardFuseDesc"));

    // Paused owner_paused banner must render defaultDesc, never stale completion_summary.
    const ownerPausedHtml = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={makeRoom({
          status: "paused",
          pause_reason: "owner_paused",
          needs_owner_attention: false,
          completion_summary: staleSummary,
        })}
        showActionBanner={true}
        isArchived={false}
        writesDisabled={false}
        bannerBusy={null}
        bannerError=""
        t={tEn}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(ownerPausedHtml).not.toContain(staleSummary);
    expect(ownerPausedHtml).toContain(tEn("feed.banner.defaultDesc"));
  });

  it("renders RoomFeedMessageCard for both context_refresh and highlighted @owner messages", () => {
    const room = makeRoom();
    const refreshHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={makeMsg(7, { kind: "context_refresh", body_md: "Summary text" })}
        workroom={room}
        primaryPath="/repo/hydra"
        isArchived={false}
        expanded={true}
        isJumpHighlighted={false}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(refreshHtml).toContain('data-testid="context-refresh-marker-7"');
    expect(refreshHtml).toContain("Summary text");

    const ownerMsgHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={makeMsg(8, { kind: "escalation", sender_id: "lead", recipients: ["@owner"], ref_msg_id: 7 })}
        workroom={room}
        primaryPath="/repo/hydra"
        isArchived={false}
        expanded={false}
        referencedMsg={makeMsg(7, { body_md: "Prior update" })}
        isJumpHighlighted={true}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(ownerMsgHtml).toContain('data-testid="workroom-message-8"');
    expect(ownerMsgHtml).toContain('data-addressed-to-owner="true"');
    expect(ownerMsgHtml).toContain('data-testid="lead-to-owner-badge-8"');
    expect(ownerMsgHtml).toContain('data-testid="quoted-ref-8"');
    expect(ownerMsgHtml).toContain("ring-2");
  });

  it("renders RoomFeedComposer mention-sync hint and busy queue warning", () => {
    const room = makeRoom({
      members: [makeMember("lead", { status: "running" }), makeMember("dev")],
    });
    const html = renderToStaticMarkup(
      <RoomFeedComposer
        workroom={room}
        isArchived={false}
        writesDisabled={false}
        sending={false}
        error=""
        quotedMsg={makeMsg(9, { body_md: "Quoted context" })}
        draftBody="@lead please check"
        effectiveRecipients={["lead"]}
        recipientsFromMention={true}
        busyTargetedMembers={[room.members[0]!]}
        composerKeyboard={{
          onCompositionStart: vi.fn(),
          onCompositionEnd: vi.fn(),
          onBlur: vi.fn(),
          onKeyDown: vi.fn(),
        }}
        t={tEn}
        onDraftBodyChange={vi.fn()}
        onClearQuote={vi.fn()}
        onToggleRecipient={vi.fn()}
        onSend={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="composer-mention-sync-hint"');
    expect(html).toContain('data-testid="composer-busy-queue-hint"');
    expect(html).toContain("Quoted context");
  });

  it("renders RoomFeedMessageCard lightweight image/@file attachments and omits empty body on attachment-only messages", () => {
    const room = makeRoom();
    const mixedHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={makeMsg(20, {
          sender_type: "owner",
          sender_id: "owner",
          recipients: ["lead"],
          body_md: "Review attached files",
          attachments: [
            { type: "image", mime_type: "image/png", name: "shot.png", size_bytes: 2048 },
            { type: "project_file", path: "src/index.ts", start_line: 5, end_line: 12 },
          ],
        })}
        workroom={room}
        primaryPath="/repo/hydra"
        isArchived={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        onOpenFileLink={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(mixedHtml).toContain('data-testid="workroom-msg-attachments-20"');
    expect(mixedHtml).toContain('data-testid="workroom-msg-image-20-0"');
    expect(mixedHtml).toContain("shot.png");
    expect(mixedHtml).toContain("2 KB");
    expect(mixedHtml).toContain('data-testid="workroom-msg-file-20-1"');
    expect(mixedHtml).toContain("@src/index.ts");
    expect(mixedHtml).toContain(":L5-L12");

    const pureAttachmentHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={makeMsg(21, {
          sender_type: "owner",
          sender_id: "owner",
          recipients: ["lead"],
          body_md: "   ",
          attachments: [
            { type: "image", mime_type: "image/jpeg", name: "only.jpg", size_bytes: 512 },
          ],
        })}
        workroom={room}
        primaryPath="/repo/hydra"
        isArchived={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(pureAttachmentHtml).toContain('data-testid="workroom-msg-attachments-21"');
    expect(pureAttachmentHtml).toContain("only.jpg");
    expect(pureAttachmentHtml).toContain("512 B");
    expect(pureAttachmentHtml).not.toContain("leading-relaxed");
  });

  it("gates RoomFeedComposer attachment buttons, drag hint, pure-attachment Send, and busy-member hint", () => {
    const room = makeRoom({
      members: [makeMember("lead", { status: "running" }), makeMember("dev")],
    });
    const kb = {
      onCompositionStart: vi.fn(),
      onCompositionEnd: vi.fn(),
      onBlur: vi.fn(),
      onKeyDown: vi.fn(),
    };

    const noWsHtml = renderToStaticMarkup(
      <RoomFeedComposer
        workroom={{ ...room, workspaces: [] }}
        primaryPath=""
        isArchived={false}
        writesDisabled={false}
        sending={false}
        error=""
        quotedMsg={null}
        draftBody=""
        dragActive={true}
        attachedImages={[
          {
            id: "img-1",
            name: "pure.png",
            mimeType: "image/png",
            dataBase64: "AAAA",
            sizeBytes: 68,
            previewUrl: "blob:pure",
          },
        ]}
        effectiveRecipients={["lead"]}
        recipientsFromMention={false}
        busyTargetedMembers={[]}
        composerKeyboard={kb}
        t={tEn}
        onDraftBodyChange={vi.fn()}
        onClearQuote={vi.fn()}
        onToggleRecipient={vi.fn()}
        onSend={vi.fn()}
      />
    );
    expect(noWsHtml).toContain('data-testid="feed-attach-image-btn"');
    expect(noWsHtml).toContain('data-testid="feed-image-input"');
    expect(noWsHtml).toContain('accept="image/*"');
    expect(noWsHtml).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(noWsHtml).not.toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*aria-hidden="true"/);
    expect(noWsHtml).toContain('data-testid="feed-attach-file-btn"');
    expect(noWsHtml).toMatch(
      /<button[^>]*data-testid="feed-attach-file-btn"[^>]*disabled=""|<button[^>]*disabled=""[^>]*data-testid="feed-attach-file-btn"/
    );
    expect(noWsHtml).toContain('title="Mount a workspace to attach project files"');
    expect(noWsHtml).toContain("Drop images to attach");
    // Pure attachment enables Send button even when draftBody is empty.
    expect(noWsHtml).not.toMatch(/<button[^>]*disabled=""[^>]*title="Send \(Enter\)"/);

    // Mobile RoomFeedComposer sheet renders direct overlay <input type="file" accept="image/*">
    const mobileSheetHtml = renderToStaticMarkup(
      <RoomFeedComposer
        workroom={room}
        primaryPath="/repo/hydra-wt"
        isArchived={false}
        writesDisabled={false}
        sending={false}
        error=""
        quotedMsg={null}
        draftBody=""
        effectiveRecipients={["lead"]}
        recipientsFromMention={false}
        busyTargetedMembers={[]}
        composerKeyboard={kb}
        isMobile={true}
        initialActionsSheetOpen={true}
        t={tEn}
        onDraftBodyChange={vi.fn()}
        onClearQuote={vi.fn()}
        onToggleRecipient={vi.fn()}
        onSend={vi.fn()}
      />
    );
    expect(mobileSheetHtml).toContain('data-testid="mobile-attach-image-label"');
    expect(mobileSheetHtml).toMatch(
      /<input[^>]*data-testid="feed-image-input"[^>]*accept="image\/\*"[^>]*multiple=""/
    );
    expect(mobileSheetHtml).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(mobileSheetHtml).not.toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*aria-hidden="true"/);

    // getBusyTargetedMembers respects hasAttachments when draftBody is empty.
    expect(
      getBusyTargetedMembers({
        draftBody: "",
        hasAttachments: true,
        effectiveRecipients: ["lead"],
        room,
      }).map((m) => m.coworker_id)
    ).toEqual(["lead"]);
    expect(
      getBusyTargetedMembers({
        draftBody: "",
        hasAttachments: false,
        effectiveRecipients: ["lead"],
        room,
      })
    ).toEqual([]);
  });
});
