import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateWorkroom,
  ActionUpdateWorkroom,
  EventWorkroomMessage,
  EventWorkroomUpdated,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";
import {
  DEFAULT_ALLOW_LEAD_STAFFING,
  DEFAULT_MAX_CONCURRENT_TURNS,
  parseAndValidateMaxConcurrentTurns,
  parseLeadCreatorId,
  resolveAllowLeadStaffing,
  resolveEffectiveMaxConcurrentTurns,
  resolveMemberOriginBadge,
} from "./workroomStaffingConfig.js";
import { formatRosterEventCopy, isRosterSystemNoticeMessage } from "./workGroupHelpers.js";
import { buildComposerMentionMenu } from "./workroomOrgHelpers.js";
import { NewWorkroomModal } from "./NewWorkroomModal.js";
import { WorkroomSettingsModal } from "./WorkroomSettingsModal.js";
import { WorkroomStaffingFields } from "./WorkroomStaffingBadges.js";
import { WorkroomRightRailMemberList } from "./WorkroomRightRailMemberList.js";
import { WorkroomRightRailOrgTree } from "./WorkroomRightRailOrgTree.js";
import { renderRosterCoworkerCard } from "./RosterCoworkerCard.js";
import { CoworkerProfileTrustPanels } from "./CoworkerProfileTrustPanels.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookState.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookState.slots[idx])
          : next;
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useMemo = ((fn: () => unknown) => fn()) as unknown as typeof actual.useMemo;
  const useEffect = (() => {}) as unknown as typeof actual.useEffect;
  const useRef = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;
  return {
    ...actual,
    default: { ...actual, useState, useMemo, useEffect, useRef },
    useState,
    useMemo,
    useEffect,
    useRef,
  };
});

function resetHooks(): void {
  hookState.slots = [];
  hookState.cursor = 0;
}

function findElement(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    if (el.type === WorkroomStaffingFields) {
      return findElement(
        WorkroomStaffingFields(
          el.props as unknown as Parameters<typeof WorkroomStaffingFields>[0]
        ),
        predicate
      );
    }
    return findElement(el.props.children as React.ReactNode, predicate);
  }
  return null;
}

function extractText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join(" ");
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    return extractText(el.props.children as React.ReactNode);
  }
  return "";
}

function makeCoworker(over: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "xqc",
    scope_root: "",
    name: "XQC",
    title: "Project Lead",
    runtime: { cli: "codex" },
    permissions: { cli_permission: "workspace-write" },
    trust_status: "trusted",
    config_hash: "hash-xqc",
    updated_at: 1700000000,
    ...over,
  };
}

function makeMember(over: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-staff-1",
    coworker_id: "xqc",
    scope_root: "",
    display_name: "XQC",
    title: "Lead",
    status: "idle",
    last_read_msg_id: 0,
    unread_count: 0,
    joined_at: 1700000000,
    ...over,
  };
}

function makeWorkroom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-staff-1",
    title: "Autonomous Room",
    goal: "Ship cleanly",
    status: "active",
    lead_coworker_id: "xqc",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    turn_stall_warn_sec: 600,
    turn_stall_hard_sec: 3600,
    allow_lead_staffing: true,
    max_concurrent_turns: 6,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [makeMember()],
    message_count: 0,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...over,
  };
}

afterEach(() => {
  resetHooks();
  vi.restoreAllMocks();
});

describe("workroomStaffingConfig pure helpers", () => {
  it("resolves defaults, validates max_concurrent_turns 1..16, and parses Lead creator origin metadata", () => {
    expect(resolveAllowLeadStaffing(undefined)).toBe(DEFAULT_ALLOW_LEAD_STAFFING);
    expect(resolveAllowLeadStaffing(true)).toBe(true);
    expect(resolveAllowLeadStaffing(false)).toBe(false);

    expect(resolveEffectiveMaxConcurrentTurns(undefined)).toBe(DEFAULT_MAX_CONCURRENT_TURNS);
    expect(resolveEffectiveMaxConcurrentTurns(0)).toBe(6);
    expect(resolveEffectiveMaxConcurrentTurns(-3)).toBe(6);
    expect(resolveEffectiveMaxConcurrentTurns(1)).toBe(1);
    expect(resolveEffectiveMaxConcurrentTurns(16)).toBe(16);
    expect(resolveEffectiveMaxConcurrentTurns(99)).toBe(16);

    expect(parseAndValidateMaxConcurrentTurns("1")).toEqual({ ok: true, value: 1 });
    expect(parseAndValidateMaxConcurrentTurns("6")).toEqual({ ok: true, value: 6 });
    expect(parseAndValidateMaxConcurrentTurns("16")).toEqual({ ok: true, value: 16 });
    for (const bad of ["0", "17", "-1", "4.5", "", "abc"]) {
      expect(parseAndValidateMaxConcurrentTurns(bad)).toEqual({
        ok: false,
        errorKey: "workroom.settings.errMaxConcurrentTurnsRange",
      });
    }

    expect(parseLeadCreatorId(undefined)).toBeNull();
    expect(parseLeadCreatorId("")).toBeNull();
    expect(parseLeadCreatorId("owner")).toBeNull();
    expect(parseLeadCreatorId("lead:")).toBeNull();
    expect(parseLeadCreatorId("lead:xqc")).toBe("xqc");
    expect(parseLeadCreatorId("lead:@xqc")).toBe("xqc");

    expect(resolveMemberOriginBadge({})).toBeNull();
    expect(resolveMemberOriginBadge({ ephemeral: true, created_by: "lead:xqc" })).toEqual({
      kind: "ephemeral",
      leadCreatorId: "xqc",
    });
    expect(resolveMemberOriginBadge({ ephemeral: false, created_by: "lead:xqc" })).toEqual({
      kind: "lead_recruited",
      leadCreatorId: "xqc",
    });
  });

  it("propagates custom room max_concurrent_turns to Composer @all mention queue hint", () => {
    const room = makeWorkroom({
      max_concurrent_turns: 2,
      members: [
        makeMember({ coworker_id: "xqc", display_name: "XQC" }),
        makeMember({ coworker_id: "swarm", display_name: "Swarm" }),
        makeMember({ coworker_id: "terran", display_name: "Terran" }),
      ],
    });
    const menu = buildComposerMentionMenu(room, "all");
    const allItem = menu.items.find((i) => i.kind === "all");
    expect(allItem?.showQueueHint).toBe(true);
    expect(allItem?.maxConcurrentTurns).toBe(2);
  });
});

describe("NewWorkroomModal & WorkroomSettingsModal staffing settings", () => {
  it("NewWorkroomModal defaults allow_lead_staffing=true and max_concurrent_turns=6 and submits updated values", async () => {
    const rpc = vi.fn().mockResolvedValue({
      type: "rpc_response",
      payload: {
        ok: true,
        workroom: makeWorkroom({ allow_lead_staffing: false, max_concurrent_turns: 10 }),
      },
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, _a, payload) => ({
      req_id: "r-create-staff",
      machine_id: "m1",
      action: ActionCreateWorkroom,
      issued_at: 1,
      nonce: "n1",
      payload,
      owner_sig: "sig",
    }));

    const renderModal = () => {
      hookState.cursor = 0;
      return NewWorkroomModal({
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        coworkers: [makeCoworker()],
        initialMemberIds: ["xqc"],
        onClose: vi.fn(),
        onCreated: vi.fn(),
        onRequestUnlock: vi.fn(),
      });
    };

    let tree = renderModal();
    const allowCheckbox = findElement(
      tree,
      (el) => el.props["data-testid"] === "new-workroom-allow-lead-staffing"
    );
    const maxSelect = findElement(
      tree,
      (el) => el.props["data-testid"] === "new-workroom-max-concurrent-turns"
    );
    expect(allowCheckbox?.props.checked).toBe(true);
    expect(maxSelect?.props.value).toBe("6");

    const titleInput = findElement(
      tree,
      (el) =>
        el.type === "input" &&
        el.props.type === "text" &&
        typeof el.props.placeholder === "string" &&
        el.props.placeholder.includes("Q2 Release Readiness")
    );
    (titleInput?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Staffing Test Room" },
    });
    (allowCheckbox?.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    (maxSelect?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "10" },
    });

    tree = renderModal();
    const createBtn = findElement(
      tree,
      (el) => el.type === "button" && extractText(el).includes("Create Workroom")
    );
    await (createBtn?.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));

    expect(signWriteEnvelope).toHaveBeenCalledTimes(1);
    const payload = signWriteEnvelope.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(payload.allow_lead_staffing).toBe(false);
    expect(payload.max_concurrent_turns).toBe(10);
  });

  it("WorkroomSettingsModal echoes allow_lead_staffing & max_concurrent_turns (including 0->6) and submits signed update_workroom", async () => {
    resetHooks();
    const rpc = vi.fn().mockResolvedValue({
      type: "rpc_response",
      payload: {
        ok: true,
        workroom: makeWorkroom({ allow_lead_staffing: false, max_concurrent_turns: 12 }),
      },
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, _a, payload) => ({
      req_id: "r-update-staff",
      machine_id: "m1",
      action: ActionUpdateWorkroom,
      issued_at: 2,
      nonce: "n2",
      payload,
      owner_sig: "sig",
    }));
    const onWorkroomUpdated = vi.fn();

    const room = makeWorkroom({ allow_lead_staffing: true, max_concurrent_turns: 0 });
    const renderModal = () => {
      hookState.cursor = 0;
      return WorkroomSettingsModal({
        open: true,
        initialSection: "guardrails",
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        workroom: room,
        writesDisabled: false,
        onClose: vi.fn(),
        onWorkroomUpdated,
        onWorkroomDeleted: vi.fn(),
        onRequestUnlock: vi.fn(),
      });
    };

    let tree = renderModal();
    const allowCheckbox = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-allow-lead-staffing"
    );
    const maxSelect = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-max-concurrent-turns"
    );
    expect(allowCheckbox?.props.checked).toBe(true);
    expect(maxSelect?.props.value).toBe("6");

    (allowCheckbox?.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    (maxSelect?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "12" },
    });

    tree = renderModal();
    const form = findElement(tree, (el) => el.type === "form");
    await (form?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(signWriteEnvelope).toHaveBeenCalledTimes(1);
    const payload = signWriteEnvelope.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(payload.allow_lead_staffing).toBe(false);
    expect(payload.max_concurrent_turns).toBe(12);
    expect(onWorkroomUpdated).toHaveBeenCalledTimes(1);
  });
});

describe("Ephemeral & Lead-recruited origin badges and staffing timeline events", () => {
  it("renders Ephemeral & Lead-recruited badges in member sidebar, org tree, roster cards, and profile scope panel", () => {
    const tEn: TranslateFn = (key, params) => translate("en", key, params);
    const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);

    const ownerMember = makeMember({ coworker_id: "xqc", display_name: "XQC" });
    const ephemeralMember = makeMember({
      coworker_id: "perf-temp",
      display_name: "Perf Temp",
      ephemeral: true,
      created_by: "lead:xqc",
    });
    const leadGlobalMember = makeMember({
      coworker_id: "sec-helper",
      display_name: "Sec Helper",
      ephemeral: false,
      created_by: "lead:xqc",
    });
    const room = makeWorkroom({
      members: [ownerMember, ephemeralMember, leadGlobalMember],
    });

    const listHtmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomRightRailMemberList
          workroom={room}
          unreadCountsByMember={new Map()}
          isArchived={false}
          writesDisabled={false}
          busyKey={null}
          onInspectMember={vi.fn()}
          onRequestConfirm={vi.fn()}
          onSetLead={vi.fn()}
          locale="en"
          t={tEn}
        />
      </I18nProvider>
    );
    expect(listHtmlEn).not.toContain('data-testid="member-origin-badge-xqc"');
    expect(listHtmlEn).toContain('data-testid="member-origin-badge-perf-temp"');
    expect(listHtmlEn).toContain('data-origin-kind="ephemeral"');
    expect(listHtmlEn).toContain("Ephemeral");
    expect(listHtmlEn).toContain('data-testid="member-origin-badge-sec-helper"');
    expect(listHtmlEn).toContain('data-origin-kind="lead_recruited"');
    expect(listHtmlEn).toContain("Lead-recruited");

    const orgTreeHtmlZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <WorkroomRightRailOrgTree
          charter=""
          charterExpanded={false}
          onToggleCharterExpanded={vi.fn()}
          isArchived={false}
          writesDisabled={false}
          orgTreeRows={[
            { member: ownerMember, effectiveRole: "lead", depth: 0, parentId: "", directReportCount: 2 },
            { member: ephemeralMember, effectiveRole: "member", depth: 1, parentId: "xqc", directReportCount: 0 },
            { member: leadGlobalMember, effectiveRole: "member", depth: 1, parentId: "xqc", directReportCount: 0 },
          ]}
          onInspectMember={vi.fn()}
          locale="zh-CN"
          t={tZh}
        />
      </I18nProvider>
    );
    expect(orgTreeHtmlZh).toContain("临时成员");
    expect(orgTreeHtmlZh).toContain("Lead 招募");
    expect(orgTreeHtmlZh).not.toContain("staffing.badge.");

    const leadCoworker = makeCoworker({
      id: "sec-helper",
      name: "Sec Helper",
      created_by: "lead:xqc",
      origin_room_id: "rm-staff-1",
    });
    const rosterCardHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        {renderRosterCoworkerCard({
          t: tEn,
          locale: "en",
          coworker: leadCoworker,
          compositeKey: "::sec-helper",
          selectMode: false,
          selected: false,
          onToggleCheckedKey: vi.fn(),
          onSelectCoworker: vi.fn(),
        })}
      </I18nProvider>
    );
    expect(rosterCardHtml).toContain('data-testid="coworker-origin-badge-sec-helper"');
    expect(rosterCardHtml).toContain("Lead-recruited");

    const trustPanelHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CoworkerProfileTrustPanels
          summary={leadCoworker}
          needsTrust={false}
          showScopeCard={true}
          loadedSoulMd=""
          trusting={false}
          onTrust={vi.fn()}
          t={tEn}
        />
      </I18nProvider>
    );
    expect(trustPanelHtml).toContain('data-testid="profile-scope-origin-meta"');
    expect(trustPanelHtml).toContain("Recruited by @xqc");
    expect(trustPanelHtml).toContain("rm-staff-1");
  });

  it("formats and renders all Lead autonomous staffing timeline events in EN and zh-CN without self-notified badges", () => {
    const tEn: TranslateFn = (key, params) => translate("en", key, params);
    const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);
    const room = makeWorkroom();

    const cases: Array<{
      id: number;
      kind: string;
      meta: WorkroomMessage["meta"];
      recipients?: string[];
      expectEn: string;
      expectZh: string;
    }> = [
      {
        id: 101,
        kind: "member_spawned",
        meta: { roster_event_kind: "member_spawned", actor_id: "xqc", added_members: ["perf-temp"] },
        recipients: ["xqc"],
        expectEn: "@xqc recruited @perf-temp into this Workroom",
        expectZh: "@xqc 招募并加入了 @perf-temp",
      },
      {
        id: 102,
        kind: "member_updated",
        meta: { roster_event_kind: "member_updated", actor_id: "xqc", updated_members: ["perf-temp"] },
        expectEn: "@xqc updated @perf-temp",
        expectZh: "@xqc 调整了 @perf-temp 的配置与职责",
      },
      {
        id: 103,
        kind: "member_aborted",
        meta: { roster_event_kind: "member_aborted", actor_id: "xqc", updated_members: ["perf-temp"] },
        expectEn: "@xqc aborted @perf-temp's active turn",
        expectZh: "@xqc 中止了 @perf-temp 的当前轮次",
      },
      {
        id: 104,
        kind: "member_refreshed",
        meta: { roster_event_kind: "member_refreshed", actor_id: "xqc", updated_members: ["perf-temp"] },
        expectEn: "@xqc refreshed @perf-temp's context",
        expectZh: "@xqc 刷新了 @perf-temp 的上下文",
      },
      {
        id: 105,
        kind: "member_destroyed",
        meta: { roster_event_kind: "member_destroyed", actor_id: "xqc", removed_members: ["perf-temp"] },
        expectEn: "@xqc removed and destroyed @perf-temp",
        expectZh: "@xqc 移出并销毁了 @perf-temp",
      },
      {
        id: 106,
        kind: "member_joined",
        meta: { roster_event_kind: "member_joined", actor_id: "xqc", added_members: ["swarm"] },
        recipients: ["all"],
        expectEn: "@xqc invited @swarm to this Workroom",
        expectZh: "@xqc 邀请 @swarm 加入本房",
      },
      {
        id: 107,
        kind: "member_left",
        meta: { roster_event_kind: "member_left", actor_id: "xqc", removed_members: ["swarm"] },
        expectEn: "@xqc removed @swarm from this Workroom",
        expectZh: "@xqc 将 @swarm 移出本房",
      },
    ];

    for (const tc of cases) {
      const msg: WorkroomMessage = {
        id: tc.id,
        room_id: room.id,
        sender_type: "system",
        sender_id: "system",
        recipients: tc.recipients ?? [],
        kind: "system_notice",
        body_md: "fallback",
        meta: tc.meta,
        created_at: 1700000100 + tc.id,
      };
      expect(isRosterSystemNoticeMessage(msg)).toBe(true);
      const copyEn = formatRosterEventCopy(msg, tEn);
      const copyZh = formatRosterEventCopy(msg, tZh);
      expect(copyEn.headline).toBe(tc.expectEn);
      expect(copyZh.headline).toBe(tc.expectZh);
      expect(copyEn.actorId).toBe("xqc");
      expect(copyEn.notifiedLead).toBeNull();

      const cardHtml = renderToStaticMarkup(
        <I18nProvider initialLocale="en">
          <RoomFeedMessageCard
            msg={msg}
            workroom={room}
            primaryPath=""
            isArchived={false}
            expanded={false}
            isJumpHighlighted={false}
            locale="en"
            t={tEn}
            onToggleRefreshMarker={vi.fn()}
            onQuoteForward={vi.fn()}
            registerMessageNode={vi.fn()}
          />
        </I18nProvider>
      );
      expect(cardHtml).toContain(`data-testid="roster-notice-card-${tc.id}"`);
      expect(cardHtml).toContain(`data-roster-event-kind="${tc.kind}"`);
      expect(cardHtml).toContain(`data-roster-actor="xqc"`);
      expect(cardHtml).not.toContain(`roster-notice-notified-lead-${tc.id}`);
    }
  });

  it("applies live workroom.updated and workroom.message staffing WS events with zero refresh", () => {
    let rooms = [makeWorkroom()];
    let selectedDetail: WorkroomSummary | null = rooms[0]!;
    let messages: WorkroomMessage[] = [];
    const seenMessageIdsByRoom = new Map<string, Set<number>>();

    const handlers = {
      getSelectedWorkroomId: () => "rm-staff-1",
      seenMessageIdsByRoom,
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: vi.fn(),
      setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => {
        rooms = updater(rooms);
      },
      setSelectedWorkroomDetail: (
        updater:
          | WorkroomSummary
          | null
          | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
      ) => {
        selectedDetail = typeof updater === "function" ? updater(selectedDetail) : updater;
      },
      setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => {
        messages = updater(messages);
      },
    };

    const spawnedMember = makeMember({
      coworker_id: "perf-temp",
      display_name: "Perf Temp",
      ephemeral: true,
      created_by: "lead:xqc",
    });

    const updatedOk = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomUpdated,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          workroom: makeWorkroom({
            roster_rev: 2,
            allow_lead_staffing: true,
            max_concurrent_turns: 8,
            members: [makeMember(), spawnedMember],
            updated_at: 1700000500,
          }),
          needs_boss_count: 0,
        },
      },
      "m1",
      handlers
    );
    expect(updatedOk).toBe(true);
    expect(selectedDetail?.members.map((m) => m.coworker_id)).toEqual(["xqc", "perf-temp"]);
    expect(selectedDetail?.members[1]?.ephemeral).toBe(true);
    expect(selectedDetail?.members[1]?.created_by).toBe("lead:xqc");
    expect(selectedDetail?.max_concurrent_turns).toBe(8);

    const msgOk = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomMessage,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          room_id: "rm-staff-1",
          message: {
            id: 501,
            room_id: "rm-staff-1",
            sender_type: "system",
            sender_id: "system",
            recipients: [],
            kind: "system_notice",
            body_md: "@xqc recruited @perf-temp",
            meta: {
              roster_event_kind: "member_spawned",
              actor_id: "xqc",
              added_members: ["perf-temp"],
            },
            created_at: 1700000501,
          },
        },
      },
      "m1",
      handlers
    );
    expect(msgOk).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.meta?.roster_event_kind).toBe("member_spawned");
    expect(messages[0]?.meta?.actor_id).toBe("xqc");
  });
});
