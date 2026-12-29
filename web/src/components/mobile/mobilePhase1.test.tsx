import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkroomMember, WorkroomSummary } from "@hydra/protocol";
import { detectMobileKeyboardOpen } from "./useMobileKeyboard.js";
import { MobileTopBar } from "./MobileTopBar.js";
import { MobileBottomSheet } from "./MobileBottomSheet.js";
import {
  RoomFeedComposer,
  formatMobileRecipientSummary,
} from "../coworkers/RoomFeedComposer.js";
import { RoomFeedBanners } from "../coworkers/RoomFeedBanners.js";
import { translate, type TranslateFn } from "../../i18n/index.js";

const t: TranslateFn = (key, params) => translate("en", key, params);
const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);

function makeMember(idx: number, overrides: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-stress",
    coworker_id: `dev-${idx}`,
    scope_root: "",
    display_name: `Developer ${idx}`,
    title: idx === 1 ? "Tech Lead" : `Engineer ${idx}`,
    role_tag: idx === 1 ? "lead" : "member",
    status: idx === 2 ? "running" : "idle",
    consecutive_failures: 0,
    last_read_msg_id: 0,
    joined_at: 1000,
    last_active_at: 1000,
    ...overrides,
  };
}

function makeTenMemberWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  const members = Array.from({ length: 10 }, (_, i) => makeMember(i + 1));
  return {
    id: "rm-stress",
    title: "10-Member Mobile Stress Room",
    goal: "Verify mobile space budget and sheet selectors.",
    status: "active",
    lead_coworker_id: "dev-1",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 10,
    needs_owner_attention: true,
    members,
    message_count: 15,
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

describe("Mobile-APP Phase 1 primitives", () => {
  it("detects soft keyboard open via >22% height shrink or focused input with <=520px viewport", () => {
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 844,
        baselineHeight: 844,
        hasTextInputFocus: false,
      })
    ).toBe(false);

    // 390x844 shrinking to 390x480 is a 43% shrink -> keyboard open
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 480,
        baselineHeight: 844,
        hasTextInputFocus: false,
      })
    ).toBe(true);

    // Focused text input on <=520px viewport (e.g. Playwright simulated 390x480) -> keyboard open
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 480,
        visualHeight: 480,
        baselineHeight: 480,
        hasTextInputFocus: true,
      })
    ).toBe(true);

    // Minor Safari address-bar collapse (8%) must NOT false-trigger keyboard open
    expect(
      detectMobileKeyboardOpen({
        layoutHeight: 844,
        visualHeight: 775,
        baselineHeight: 844,
        hasTextInputFocus: true,
      })
    ).toBe(false);
  });

  it("renders MobileTopBar single-row (h-11 max-h-12) with back button, truncated title/subtitle, and right actions", () => {
    const html = renderToStaticMarkup(
      <MobileTopBar
        title="Mega Workroom With Very Long Title That Must Truncate Cleanly"
        subtitle="10 members · Needs You"
        onBack={vi.fn()}
        backAriaLabel="Back to Workrooms"
        testId="mobile-workroom-top-bar"
        backTestId="mobile-workroom-back-btn"
        rightActions={<button data-testid="toggle-right-rail-btn">10</button>}
      />
    );

    expect(html).toContain('data-testid="mobile-workroom-top-bar"');
    expect(html).toContain('data-testid="mobile-workroom-back-btn"');
    expect(html).toContain('data-testid="toggle-right-rail-btn"');
    expect(html).toContain("h-11 max-h-12");
    expect(html).toContain("truncate");
  });

  it("renders MobileBottomSheet only when open with dialog accessibility, drag handle, and 75dvh cap", () => {
    const closedHtml = renderToStaticMarkup(
      <MobileBottomSheet open={false} title="Recipients" onClose={vi.fn()}>
        <div>Body</div>
      </MobileBottomSheet>
    );
    expect(closedHtml).toBe("");

    const openHtml = renderToStaticMarkup(
      <MobileBottomSheet
        open={true}
        title="Send To"
        testId="mobile-recipient-sheet"
        onClose={vi.fn()}
      >
        <div>Member rows</div>
      </MobileBottomSheet>
    );
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('aria-modal="true"');
    expect(openHtml).toContain('data-testid="mobile-recipient-sheet"');
    expect(openHtml).toContain("max-h-[75dvh]");
    expect(openHtml).toContain("safe-pb");
  });
});

describe("Mobile Workroom Composer & Direct Overlay Image Picker", () => {
  const noopKeyboard = {
    onKeyDown: () => {},
    onCompositionStart: () => {},
    onCompositionEnd: () => {},
    onBlur: () => {},
  };

  it("formats mobile recipient summary concisely for single, multi, and @all selections", () => {
    const room = makeTenMemberWorkroom();
    expect(formatMobileRecipientSummary(room, ["dev-1"], t)).toEqual({
      text: "@dev-1",
      includesLead: true,
    });
    expect(formatMobileRecipientSummary(room, ["dev-1", "dev-2", "dev-3"], t)).toEqual({
      text: "@dev-1 +2",
      includesLead: true,
    });
    expect(formatMobileRecipientSummary(room, ["all"], t)).toEqual({
      text: "@all (10)",
      includesLead: false,
    });
    expect(formatMobileRecipientSummary(room, ["all"], tZh)).toEqual({
      text: "@all（10 人）",
      includesLead: false,
    });
  });

  it("renders mobile RoomFeedComposer with single-row To: trigger, 16px 1-row textarea, + button, and direct overlay <input type=file accept=image/*> inside MobileBottomSheet", () => {
    const room = makeTenMemberWorkroom();
    const html = renderToStaticMarkup(
      <RoomFeedComposer
        workroom={room}
        primaryPath="/repo"
        isArchived={false}
        writesDisabled={false}
        sending={false}
        error=""
        quotedMsg={null}
        draftBody=""
        effectiveRecipients={["dev-1", "dev-2"]}
        recipientsFromMention={false}
        busyTargetedMembers={[]}
        composerKeyboard={noopKeyboard}
        isMobile={true}
        initialActionsSheetOpen={true}
        t={t}
        onDraftBodyChange={vi.fn()}
        onClearQuote={vi.fn()}
        onToggleRecipient={vi.fn()}
        onSend={vi.fn()}
      />
    );

    expect(html).toContain('data-testid="mobile-recipient-trigger"');
    expect(html).toContain('data-testid="mobile-composer-plus-btn"');
    expect(html).toContain('data-testid="feed-send-btn"');
    expect(html).toContain("text-[16px]");
    expect(html).toContain('rows="1"');
    expect(html).toContain('placeholder="Message the room..."');
    // Must NOT render desktop multi-row recipient chips wall
    expect(html).not.toContain("@dev-10");
    // Mobile actions sheet uses a direct-hit full-bleed transparent <input type="file" accept="image/*">
    // instead of cross-layer <label htmlFor> -> remote sr-only/aria-hidden input.
    expect(html).toContain('data-testid="mobile-composer-actions-sheet"');
    expect(html).toContain('data-testid="mobile-attach-image-label"');
    expect(html).toMatch(
      /<input[^>]*type="file"[^>]*data-testid="feed-image-input"[^>]*accept="image\/\*"[^>]*multiple=""/
    );
    expect(html).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(html).not.toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*sr-only/);
    expect(html).not.toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*aria-hidden="true"/);
    expect(html).not.toMatch(/<label[^>]*data-testid="mobile-attach-image-label"/);
  });

  it("renders desktop RoomFeedComposer with direct overlay <input type=file accept=image/*> inside feed-attach-image-btn (no sr-only or htmlFor)", () => {
    const room = makeTenMemberWorkroom();
    const feedDesktopHtml = renderToStaticMarkup(
      <RoomFeedComposer
        workroom={room}
        primaryPath="/repo"
        isArchived={false}
        writesDisabled={false}
        sending={false}
        error=""
        quotedMsg={null}
        draftBody=""
        effectiveRecipients={["dev-1"]}
        recipientsFromMention={false}
        busyTargetedMembers={[]}
        composerKeyboard={noopKeyboard}
        isMobile={false}
        t={t}
        onDraftBodyChange={vi.fn()}
        onClearQuote={vi.fn()}
        onToggleRecipient={vi.fn()}
        onSend={vi.fn()}
      />
    );
    expect(feedDesktopHtml).toContain('data-testid="feed-attach-image-btn"');
    expect(feedDesktopHtml).toMatch(
      /<input[^>]*type="file"[^>]*data-testid="feed-image-input"[^>]*accept="image\/\*"[^>]*multiple=""/
    );
    expect(feedDesktopHtml).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(feedDesktopHtml).not.toMatch(/<input[^>]*data-testid="feed-image-input"[^>]*sr-only/);
    expect(feedDesktopHtml).not.toMatch(
      /<input[^>]*data-testid="feed-image-input"[^>]*aria-hidden="true"/
    );
    expect(feedDesktopHtml).not.toMatch(/<label[^>]*data-testid="feed-attach-image-btn"/);
  });

  it("renders RoomFeedBanners as compact single-row (h-10 max-h-11) on mobile", () => {
    const room = makeTenMemberWorkroom({
      status: "completed",
      needs_owner_attention: true,
      completion_summary: "Long summary text that moves into details bottom sheet on mobile.",
    });
    const html = renderToStaticMarkup(
      <RoomFeedBanners
        workroom={room}
        showActionBanner={true}
        isArchived={false}
        writesDisabled={false}
        bannerBusy={null}
        bannerError=""
        isMobile={true}
        t={t}
        onBannerAction={vi.fn()}
        onDismissBannerError={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="workroom-action-banner"');
    expect(html).toContain("h-10 max-h-11");
    expect(html).toContain('data-testid="workroom-acknowledge-btn"');
    expect(html).toContain('data-testid="workroom-continue-btn"');
    expect(html).toContain('data-testid="workroom-archive-btn"');
  });
});
