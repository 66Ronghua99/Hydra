import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventWorkroomMessageDeleted,
  EventWorkroomMessageUpdated,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import {
  formatInterruptTargetsLabel,
  isEditableQueuedWorkroomMessage,
  selectQueuedWorkroomMessages,
  summarizeQueuedMessageAttachments,
} from "./workroomQueuedMessages.js";
import { WorkroomQueuedMessagesDock } from "./WorkroomQueuedMessagesDock.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import {
  markRoomMessageSeen,
  removeWorkroomMessage,
  replaceWorkroomMessage,
} from "../../lib/workroomState.js";
import { workroomCache } from "../../cache/workroomCache.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import { translate, type TranslateFn } from "../../i18n/index.js";

const tEn: TranslateFn = (key, params) => translate("en", key, params);
const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);

afterEach(() => {
  workroomCache.clearAll();
});

function makeRoom(overrides?: Partial<WorkroomSummary>): WorkroomSummary {
  return {
    id: "rm-queue-test",
    title: "Queue Ops Room",
    status: "active",
    pause_reason: "",
    lead_coworker_id: "alice",
    workspaces: [{ id: "main", path: "/repo", label: "repo", access: "rw", is_primary: true }],
    max_autonomous_turns: 40,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [
      {
        room_id: "rm-queue-test",
        coworker_id: "alice",
        scope_root: "",
        display_name: "Alice",
        status: "running",
        last_read_msg_id: 1,
        unread_count: 1,
        joined_at: 100,
      },
      {
        room_id: "rm-queue-test",
        coworker_id: "bob",
        scope_root: "",
        display_name: "Bob",
        status: "idle",
        last_read_msg_id: 1,
        unread_count: 0,
        joined_at: 100,
      },
    ],
    message_count: 2,
    created_at: 100,
    updated_at: 200,
    ...overrides,
  };
}

function makeMsg(overrides?: Partial<WorkroomMessage>): WorkroomMessage {
  return {
    id: 2,
    room_id: "rm-queue-test",
    sender_type: "owner",
    sender_id: "owner",
    recipients: ["alice"],
    kind: "message",
    body_md: "Queued follow-up",
    created_at: 200,
    ...overrides,
  };
}

describe("workroomQueuedMessages pure helpers", () => {
  it("selects only unread Owner standard messages in non-archived rooms and current epoch", () => {
    const room = makeRoom({ feed_epoch_msg_id: 5 });
    const msgs: WorkroomMessage[] = [
      makeMsg({ id: 4, body_md: "Old epoch" }),
      makeMsg({
        id: 6,
        sender_type: "coworker",
        sender_id: "alice",
        recipients: ["bob"],
        body_md: "CW",
      }),
      makeMsg({ id: 7, kind: "handoff", body_md: "Handoff" }),
      makeMsg({ id: 8, recipients: ["alice"], body_md: "Valid queued" }),
      makeMsg({ id: 9, recipients: ["alice", "bob"], body_md: "Partial read" }),
    ];

    const partialRoom = makeRoom({
      feed_epoch_msg_id: 5,
      members: [
        { ...room.members[0]!, last_read_msg_id: 5, status: "running" },
        { ...room.members[1]!, last_read_msg_id: 9, status: "idle" },
      ],
    });

    const items = selectQueuedWorkroomMessages(msgs, partialRoom);
    expect(items.map((i) => i.message.id)).toEqual([8]);
    expect(items[0]?.busyMembers.map((m) => m.coworker_id)).toEqual(["alice"]);
    expect(items[0]?.canInterrupt).toBe(true);
    expect(formatInterruptTargetsLabel(items[0]!.busyMembers)).toBe("@alice");

    expect(isEditableQueuedWorkroomMessage(msgs[3]!, { ...partialRoom, status: "archived" })).toBe(
      false
    );

    const pausedItems = selectQueuedWorkroomMessages(msgs, { ...partialRoom, status: "paused" });
    expect(pausedItems.map((i) => i.message.id)).toEqual([8]);
    expect(pausedItems[0]?.canInterrupt).toBe(false);
  });

  it("summarizes image and project_file attachments cleanly", () => {
    const summary = summarizeQueuedMessageAttachments({
      attachments: [
        { type: "image", mime_type: "image/png", name: "a.png" },
        { type: "image", mime_type: "image/jpeg", name: "b.jpg" },
        { type: "project_file", path: "src/app.ts" },
      ],
    });
    expect(summary).toEqual({ imageCount: 2, filePaths: ["src/app.ts"] });
  });

  it("builds localized interrupt-and-deliver confirmation specs in en and zh-CN", () => {
    const enSpec = buildWorkroomConfirmation(
      { kind: "interrupt_deliver_queued", targetLabels: "@alice" },
      tEn
    );
    expect(enSpec.tone).toBe("danger");
    expect(enSpec.title).toContain("@alice");
    expect(enSpec.description).toContain("@alice");

    const zhSpec = buildWorkroomConfirmation(
      { kind: "interrupt_deliver_queued", targetLabels: "@alice" },
      tZh
    );
    expect(zhSpec.title).toContain("@alice");
    expect(zhSpec.description).toContain("中止");
  });
});

describe("workroomState, cache, and WS event dispatch for message updated/deleted", () => {
  it("replaces and removes messages idempotently across state, cache, and seen sets", () => {
    const m1 = makeMsg({ id: 1, body_md: "First" });
    const m2 = makeMsg({ id: 2, body_md: "Second" });
    const m2Edited = makeMsg({ id: 2, body_md: "Second edited", meta: { edited_at: 300 } });

    expect(replaceWorkroomMessage([m1, m2], m2Edited)[1]?.body_md).toBe("Second edited");
    expect(removeWorkroomMessage([m1, m2], 2).map((m) => m.id)).toEqual([1]);

    const room = makeRoom();
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: room.id,
      workroom: room,
      messages: [m1, m2],
      referencedMessagesById: { 2: m2 },
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });

    const seenMap = new Map<string, Set<number>>();
    markRoomMessageSeen(seenMap, room.id, 1);
    markRoomMessageSeen(seenMap, room.id, 2);

    let currentMsgs = [m1, m2];
    const handlers = {
      getSelectedWorkroomId: () => room.id,
      seenMessageIdsByRoom: seenMap,
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: vi.fn(),
      setWorkrooms: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => {
        currentMsgs = updater(currentMsgs);
      },
    };

    const handledUpd = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessageUpdated,
        machine_id: "m1",
        payload: { machine_id: "m1", room_id: room.id, message: m2Edited },
      },
      "m1",
      handlers
    );
    expect(handledUpd).toBe(true);
    expect(currentMsgs[1]?.body_md).toBe("Second edited");
    expect(workroomCache.getWorkroom("m1", room.id)?.messages[1]?.body_md).toBe("Second edited");

    const handledDel = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessageDeleted,
        machine_id: "m1",
        payload: { machine_id: "m1", room_id: room.id, message_id: 2 },
      },
      "m1",
      handlers
    );
    expect(handledDel).toBe(true);
    expect(currentMsgs.map((m) => m.id)).toEqual([1]);
    expect(workroomCache.getWorkroom("m1", room.id)?.messages.map((m) => m.id)).toEqual([1]);
    expect(seenMap.get(room.id)?.has(2)).toBe(false);
  });
});

describe("WorkroomQueuedMessagesDock & RoomFeedMessageCard markup", () => {
  const baseDockCallbacks = {
    onEditingDraftChange: vi.fn(),
    onStartEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onSaveEdit: vi.fn(),
    onWithdraw: vi.fn(),
    onRequestInterrupt: vi.fn(),
    onCancelInterrupt: vi.fn(),
    onConfirmInterrupt: vi.fn(),
    onDismissError: vi.fn(),
    onDismissNotice: vi.fn(),
    onLoadWithdrawnIntoDraft: vi.fn(),
  };

  it("renders nothing when there are no queued items, notices, or errors", () => {
    const html = renderToStaticMarkup(
      <WorkroomQueuedMessagesDock
        workroom={makeRoom()}
        items={[]}
        editingMessageId={null}
        editingDraft=""
        busyIds={new Set()}
        dockError=""
        withdrawNotice={null}
        interruptConfirmItem={null}
        interruptBusy={false}
        writesDisabled={false}
        t={tEn}
        {...baseDockCallbacks}
      />
    );
    expect(html).toBe("");
  });

  it("renders queued items with Edit, Withdraw, Interrupt & Send, inline editor, and draft-preserved notice", () => {
    const room = makeRoom();
    const m2 = makeMsg({
      id: 2,
      body_md: "Queued prompt text",
      meta: { edited_at: 321 },
      attachments: [
        { type: "image", mime_type: "image/png", name: "shot.png" },
        { type: "project_file", path: "README.md" },
      ],
    });
    const items = selectQueuedWorkroomMessages([m2], room);

    const normalHtml = renderToStaticMarkup(
      <WorkroomQueuedMessagesDock
        workroom={room}
        items={items}
        editingMessageId={null}
        editingDraft=""
        busyIds={new Set()}
        dockError=""
        withdrawNotice={{ mode: "preserved", text: "Old withdrawn body" }}
        interruptConfirmItem={null}
        interruptBusy={false}
        writesDisabled={false}
        t={tEn}
        {...baseDockCallbacks}
      />
    );
    expect(normalHtml).toContain('data-testid="workroom-queued-dock"');
    expect(normalHtml).toContain('data-testid="workroom-queued-item-2"');
    expect(normalHtml).toContain('data-testid="workroom-queued-interrupt-2"');
    expect(normalHtml).toContain('data-testid="workroom-queued-edit-2"');
    expect(normalHtml).toContain('data-testid="workroom-queued-withdraw-2"');
    expect(normalHtml).toContain('data-testid="workroom-withdraw-load-btn"');
    expect(normalHtml).toContain("@README.md");
    expect(normalHtml).toContain("(Edited)");

    const editingHtml = renderToStaticMarkup(
      <WorkroomQueuedMessagesDock
        workroom={room}
        items={items}
        editingMessageId={2}
        editingDraft="Editing draft"
        busyIds={new Set()}
        dockError=""
        withdrawNotice={null}
        interruptConfirmItem={null}
        interruptBusy={false}
        writesDisabled={false}
        t={tEn}
        {...baseDockCallbacks}
      />
    );
    expect(editingHtml).toContain('data-testid="workroom-queued-edit-form-2"');
    expect(editingHtml).toContain('data-testid="workroom-queued-edit-save-2"');
  });

  it("shows quick Edit/Withdraw on RoomFeedMessageCard only while message is undelivered", () => {
    const room = makeRoom();
    const queuedMsg = makeMsg({ id: 2, meta: { edited_at: 400 } });

    const queuedHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={queuedMsg}
        workroom={room}
        primaryPath="/repo"
        isArchived={false}
        writesDisabled={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        onEditQueuedMessage={vi.fn()}
        onWithdrawQueuedMessage={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(queuedHtml).toContain('data-testid="msg-card-edit-2"');
    expect(queuedHtml).toContain('data-testid="msg-card-withdraw-2"');
    expect(queuedHtml).toContain('data-testid="msg-edited-badge-2"');

    const deliveredRoom = makeRoom({
      members: [
        { ...room.members[0]!, last_read_msg_id: 2, status: "idle" },
        room.members[1]!,
      ],
    });
    const deliveredHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={queuedMsg}
        workroom={deliveredRoom}
        primaryPath="/repo"
        isArchived={false}
        writesDisabled={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={tEn}
        onToggleRefreshMarker={vi.fn()}
        onQuoteForward={vi.fn()}
        onEditQueuedMessage={vi.fn()}
        onWithdrawQueuedMessage={vi.fn()}
        registerMessageNode={vi.fn()}
      />
    );
    expect(deliveredHtml).not.toContain('data-testid="msg-card-edit-2"');
    expect(deliveredHtml).not.toContain('data-testid="msg-card-withdraw-2"');
  });
});
