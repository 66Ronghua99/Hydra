import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateCoworkerGroup,
  ActionPreviewWorkroomGroupSync,
  ActionSyncWorkroomGroup,
  EventCoworkerGroupsUpdated,
  EventWorkroomMessage,
  type CoworkerGroup,
  type CoworkerSummary,
  type GroupSyncReport,
  type HydraClient,
  type VaultKeyManager,
  type WireFrame,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import { fetchCoworkersSnapshot } from "../../hooks/coworkersDataFetchers.js";
import { TeamRosterPanel } from "./TeamRosterPanel.js";
import { CoworkerGroupModal } from "./CoworkerGroupModal.js";
import { NewWorkroomModal, buildCreateWorkroomPayload } from "./NewWorkroomModal.js";
import { WorkroomRightRail } from "./WorkroomRightRail.js";
import { WorkroomGroupSyncModal } from "./WorkroomGroupSyncModal.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { WorkroomRosterToast } from "./WorkroomRosterToast.js";
import {
  analyzeLinkedGroupsForCreate,
  formatRosterEventCopy,
  getOutOfSyncLinkedGroups,
  isGroupsUnsupportedError,
  validateCoworkerGroupDraft,
} from "./workGroupHelpers.js";

const hookHarness = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps?: unknown[]; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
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
      hookHarness.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    if (!hookHarness.active) {
      return actual.useRef(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useMemo(fn, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { val: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useCallback(fn as () => void, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useEffect(fn, deps as React.DependencyList);
    }
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useCallback,
      useEffect,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function renderWithHarness<T>(renderFn: () => T): T {
  hookHarness.active = true;
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = renderFn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] =
        typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.active = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

afterEach(() => {
  resetHarness();
  vi.useRealTimers();
});

function findElements(
  node: React.ReactNode,
  pred: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!React.isValidElement(n)) return;
    const el = n as React.ReactElement<Record<string, unknown>>;
    if (pred(el)) out.push(el);
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

const cwLead: CoworkerSummary = {
  id: "xqc",
  scope_root: "",
  name: "XQC",
  title: "Project Lead",
  runtime: { cli: "agy" },
  permissions: { cli_permission: "default" },
  trust_status: "trusted",
  config_hash: "h1",
  updated_at: 1700000000,
};

const cwDev: CoworkerSummary = {
  id: "swarm",
  scope_root: "",
  name: "Swarm",
  title: "Principal Engineer",
  runtime: { cli: "agy" },
  permissions: { cli_permission: "workspace-write" },
  trust_status: "trusted",
  config_hash: "h2",
  updated_at: 1700000000,
};

const cwQa: CoworkerSummary = {
  id: "buzzkill",
  scope_root: "",
  name: "Buzzkill",
  title: "QA Engineer",
  runtime: { cli: "agy" },
  permissions: { cli_permission: "default" },
  trust_status: "trusted",
  config_hash: "h3",
  updated_at: 1700000000,
};

const cwUntrusted: CoworkerSummary = {
  id: "sketchy",
  scope_root: "/repo/a",
  name: "Sketchy",
  title: "Local Helper",
  runtime: { cli: "agy" },
  permissions: { cli_permission: "default" },
  trust_status: "untrusted",
  config_hash: "h4",
  updated_at: 1700000000,
};

const groupCore: CoworkerGroup = {
  id: "core-dev",
  name: "Core Dev Squad",
  description: "Lead + Principal Engineer",
  default_lead_id: "xqc",
  revision: 2,
  linked_room_count: 1,
  members: [
    {
      coworker_id: "xqc",
      default_access: "rw",
      sort_order: 0,
      display_name: "XQC",
      trust_status: "trusted",
    },
    {
      coworker_id: "swarm",
      default_access: "rw",
      sort_order: 1,
      display_name: "Swarm",
      trust_status: "trusted",
    },
    {
      coworker_id: "sketchy",
      scope_root: "/repo/a",
      default_access: "ro",
      sort_order: 2,
      display_name: "Sketchy",
      trust_status: "untrusted",
    },
  ],
  created_at: 1700000000,
  updated_at: 1700000100,
};

const groupQa: CoworkerGroup = {
  id: "qa-squad",
  name: "QA Squad",
  default_lead_id: "buzzkill",
  revision: 1,
  members: [
    {
      coworker_id: "buzzkill",
      default_access: "ro",
      sort_order: 0,
      display_name: "Buzzkill",
      trust_status: "trusted",
    },
  ],
  created_at: 1700000000,
  updated_at: 1700000100,
};

const sampleWorkroom: WorkroomSummary = {
  id: "rm-1",
  title: "Sprint Room",
  status: "active",
  lead_coworker_id: "xqc",
  workspaces: [
    { id: "repo", path: "/repo/main", label: "main", access: "rw", is_primary: true },
  ],
  max_autonomous_turns: 10,
  soft_escalate_turns: 6,
  autonomous_turns_since_owner: 0,
  needs_owner_attention: false,
  roster_rev: 2,
  linked_groups: [
    {
      group_id: "core-dev",
      group_name: "Core Dev Squad",
      sync_mode: "manual",
      last_synced_rev: 1,
      current_rev: 2,
      out_of_sync: true,
      pending_additions: 1,
      pending_removals: 1,
      pending_removals_running: 0,
      linked_at: 1700000000,
      updated_at: 1700000100,
    },
  ],
  members: [
    {
      room_id: "rm-1",
      coworker_id: "xqc",
      scope_root: "",
      display_name: "XQC",
      status: "idle",
      consecutive_failures: 0,
      last_read_msg_id: 1,
      joined_at: 1700000000,
      last_active_at: 1700000000,
    },
  ],
  message_count: 1,
  created_at: 1700000000,
  updated_at: 1700000100,
};

function makeStubVault(): VaultKeyManager {
  return {
    isUnlocked: () => true,
    signWriteEnvelope: vi.fn(
      async (machineId: string, action: string, payload: unknown) => ({
        req_id: "req-1",
        machine_id: machineId,
        action,
        issued_at: 1700000100,
        nonce: "nonce-1",
        payload,
        owner_sig: "sig-test",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("workGroupHelpers", () => {
  it("validates group name, capacity, duplicate member IDs, charter cap, and default_lead_id membership", () => {
    expect(
      validateCoworkerGroupDraft({
        name: "  ",
        description: "",
        defaultCharter: "",
        defaultLeadId: "",
        members: [{ coworker_id: "xqc" }],
      })
    ).toBe("name_required");

    expect(
      validateCoworkerGroupDraft({
        name: "Bad\nName",
        description: "",
        defaultCharter: "",
        defaultLeadId: "",
        members: [{ coworker_id: "xqc" }],
      })
    ).toBe("name_control_chars");

    expect(
      validateCoworkerGroupDraft({
        name: "Valid",
        description: "",
        defaultCharter: "",
        defaultLeadId: "ghost",
        members: [{ coworker_id: "xqc" }],
      })
    ).toBe("lead_not_in_members");

    expect(
      validateCoworkerGroupDraft({
        name: "Dupes",
        description: "",
        defaultCharter: "",
        defaultLeadId: "xqc",
        members: [{ coworker_id: "xqc" }, { coworker_id: "xqc", scope_root: "/a" }],
      })
    ).toBe("members_duplicate_id");

    const thirteen = Array.from({ length: 13 }, (_, i) => ({ coworker_id: `cw-${i}` }));
    expect(
      validateCoworkerGroupDraft({
        name: "Too Big",
        description: "",
        defaultCharter: "",
        defaultLeadId: "",
        members: thirteen,
      })
    ).toBe("members_too_many");

    expect(
      validateCoworkerGroupDraft({
        name: "Core Dev",
        description: "Desc",
        defaultCharter: "Charter",
        defaultLeadId: "xqc",
        members: [{ coworker_id: "xqc", default_access: "rw" }],
      })
    ).toBeNull();
  });

  it("detects multi-group multi-Lead conflicts and untrusted group members", () => {
    const analysis = analyzeLinkedGroupsForCreate(
      [
        {
          group_id: "core-dev",
          group_name: "Core Dev Squad",
          sync_mode: "manual",
          default_lead_id: "xqc",
        },
        {
          group_id: "qa-squad",
          group_name: "QA Squad",
          sync_mode: "auto",
          default_lead_id: "buzzkill",
        },
      ],
      [groupCore, groupQa],
      [cwLead, cwDev, cwQa, cwUntrusted],
      ["xqc", "swarm", "buzzkill"]
    );
    expect(analysis.conflictingLeadIds).toHaveLength(2);
    expect(analysis.skippedUntrustedNames).toEqual(["@sketchy"]);
    expect(getOutOfSyncLinkedGroups(sampleWorkroom)).toHaveLength(1);
    expect(isGroupsUnsupportedError("ERR_NOT_SUPPORTED", "")).toBe(true);
    expect(isGroupsUnsupportedError("ERR_BAD_REQUEST", "unknown action: list_coworker_groups")).toBe(
      true
    );
    expect(isGroupsUnsupportedError("ERR_BAD_REQUEST", "name is required")).toBe(false);
  });

  it("formats roster system_notice events for Toast and timeline cards", () => {
    const t: TranslateFn = (key, params) => translate("en", key, params);
    const msg: WorkroomMessage = {
      id: 42,
      room_id: "rm-1",
      sender_type: "system",
      sender_id: "system",
      recipients: ["xqc"],
      kind: "system_notice",
      body_md: "Synced Core Dev Squad",
      meta: {
        roster_event_kind: "group_synced",
        group_id: "core-dev",
        group_name: "Core Dev Squad",
        added_members: ["swarm", "buzzkill"],
        removed_members: [],
      },
      created_at: 1700000100,
    };
    const copy = formatRosterEventCopy(msg, t);
    expect(copy.headline).toContain("Core Dev Squad");
    expect(copy.headline).toContain("+2");
    expect(copy.notifiedLead).toBe("xqc");
  });
});

describe("TeamRosterPanel, NewWorkroomModal, WorkroomRightRail & WorkroomGroupSyncModal", () => {
  it("keeps Coworkers tab active by default, renders Groups tab cards, and degrades cleanly when groupsSupported=false", () => {
    const defaultHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TeamRosterPanel
          coworkers={[cwLead, cwDev]}
          groups={[groupCore]}
          groupsSupported={true}
          onSelectCoworker={vi.fn()}
          onRecruitClick={vi.fn()}
          onCreateGroupClick={vi.fn()}
        />
      </I18nProvider>
    );
    expect(defaultHtml).toContain('data-testid="roster-tab-coworkers"');
    expect(defaultHtml).toContain('aria-selected="true"');
    expect(defaultHtml).toContain('data-testid="roster-tab-groups"');
    expect(defaultHtml).toContain('data-testid="coworker-card-xqc"');

    const groupsHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TeamRosterPanel
          coworkers={[cwLead, cwDev]}
          groups={[groupCore]}
          groupsSupported={true}
          initialRosterTab="groups"
          onSelectCoworker={vi.fn()}
          onRecruitClick={vi.fn()}
          onCreateGroupClick={vi.fn()}
          onEditGroupClick={vi.fn()}
          onDeleteGroup={vi.fn()}
          onStartWorkroomWithGroup={vi.fn()}
        />
      </I18nProvider>
    );
    expect(groupsHtml).toContain('data-testid="btn-new-group"');
    expect(groupsHtml).toContain('data-testid="coworker-group-card-core-dev"');
    expect(groupsHtml).toContain('data-testid="group-lead-badge-core-dev"');
    expect(groupsHtml).toContain('data-testid="group-linked-rooms-badge-core-dev"');
    expect(groupsHtml).toContain('data-testid="group-start-workroom-core-dev"');
    expect(groupsHtml).toContain('data-testid="group-edit-core-dev"');
    expect(groupsHtml).toContain('data-testid="group-delete-core-dev"');

    // Legacy Agent degradation: hides Groups tab completely
    const legacyHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TeamRosterPanel
          coworkers={[cwLead]}
          groups={[]}
          groupsSupported={false}
          onSelectCoworker={vi.fn()}
          onRecruitClick={vi.fn()}
        />
      </I18nProvider>
    );
    expect(legacyHtml).not.toContain('data-testid="roster-tab-groups"');
    expect(legacyHtml).toContain('data-testid="coworker-card-xqc"');
  });

  it("pre-loads initialGroupId in NewWorkroomModal with Manual default and emits linked_groups in CreateWorkroomRequest", () => {
    const client = { rpc: vi.fn() } as unknown as HydraClient;
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <NewWorkroomModal
          client={client}
          vault={makeStubVault()}
          machineId="m-1"
          coworkers={[cwLead, cwDev, cwQa, cwUntrusted]}
          groups={[groupCore, groupQa]}
          groupsSupported={true}
          initialGroupId="core-dev"
          onClose={vi.fn()}
          onCreated={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="new-workroom-import-group-bar"');
    expect(html).toContain('data-testid="new-workroom-linked-group-core-dev"');
    expect(html).toContain('data-testid="new-workroom-linked-group-mode-core-dev"');
    expect(html).toContain("Manual");
    expect(html).toContain('data-testid="new-workroom-group-untrusted-warning"');

    const payload = buildCreateWorkroomPayload({
      title: "Core Room",
      goal: "Ship Phase A",
      members: [
        { coworker_id: "xqc", scope_root: "", workspace_access: "rw" },
        { coworker_id: "swarm", scope_root: "", workspace_access: "rw" },
      ],
      leadCoworkerId: "xqc",
      workspaces: [],
      linkedGroups: [{ group_id: "core-dev", sync_mode: "manual" }],
    });
    expect(payload.linked_groups).toEqual([{ group_id: "core-dev", sync_mode: "manual" }]);
  });

  it("renders Linked Groups out_of_sync indicator in WorkroomRightRail and full categorized WorkroomGroupSyncModal preview with Force Remove unchecked by default", () => {
    const client = { rpc: vi.fn() } as unknown as HydraClient;
    const railHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomRightRail
          client={client}
          vault={makeStubVault()}
          machineId="m-1"
          workroom={sampleWorkroom}
          availableCoworkers={[cwLead, cwDev, cwQa]}
          groups={[groupCore, groupQa]}
          groupsSupported={true}
          onInspectMember={vi.fn()}
          onOpenGroupSync={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(railHtml).toContain('data-testid="right-rail-members-header"');
    expect(railHtml).toContain('data-testid="right-rail-linked-groups"');
    expect(railHtml).toContain('data-testid="rail-linked-group-core-dev"');
    expect(railHtml).toContain('data-testid="rail-linked-group-sync-core-dev"');

    const previewReport: GroupSyncReport = {
      group_id: "core-dev",
      group_name: "Core Dev Squad",
      dry_run: true,
      target_rev: 2,
      added: ["swarm"],
      removed: ["old-idle"],
      pending_removals_running: ["busy-dev"],
      skipped_untrusted: [{ coworker_id: "sketchy", scope_root: "/repo/a", reason: "untrusted" }],
      skipped_scope_mismatch: [
        { coworker_id: "other-repo", scope_root: "/repo/b", reason: "scope mismatch" },
      ],
      skipped_conflict: [{ coworker_id: "xqc", scope_root: "/repo/a", reason: "id conflict" }],
      skipped_capacity: [{ coworker_id: "extra-17", reason: "workroom full (16)" }],
      skipped_existing: ["xqc"],
    };

    const syncModalHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomGroupSyncModal
          client={client}
          vault={makeStubVault()}
          machineId="m-1"
          workroom={sampleWorkroom}
          groupId="core-dev"
          groupName="Core Dev Squad"
          initialReport={previewReport}
          onClose={vi.fn()}
          onSynced={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(syncModalHtml).toContain('data-testid="group-sync-section-added"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-removed"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-running"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-untrusted"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-scope-mismatch"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-conflict"');
    expect(syncModalHtml).toContain('data-testid="group-sync-section-capacity"');
    // Force Remove checkbox MUST default to unchecked (no `checked=""` attribute)
    expect(syncModalHtml).toContain('data-testid="group-sync-force-remove-checkbox"');
    expect(syncModalHtml).not.toMatch(/data-testid="group-sync-force-remove-checkbox"[^>]*checked=""/);
    // Notify Lead checkbox defaults to checked
    expect(syncModalHtml).toMatch(/data-testid="group-sync-notify-lead-checkbox"[^>]*checked=""/);
  });

  it("renders compact roster system_notice timeline card with Notified Lead badge", () => {
    const t: TranslateFn = (key, params) => translate("en", key, params);
    const noticeMsg: WorkroomMessage = {
      id: 99,
      room_id: "rm-1",
      sender_type: "system",
      sender_id: "system",
      recipients: ["xqc"],
      kind: "system_notice",
      body_md: "@swarm joined this Workroom",
      meta: {
        roster_event_kind: "member_joined",
        roster_rev: 3,
        added_members: ["swarm"],
      },
      created_at: 1700000100,
    };

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedMessageCard
          msg={noticeMsg}
          workroom={sampleWorkroom}
          primaryPath="/repo/main"
          isArchived={false}
          expanded={false}
          isJumpHighlighted={false}
          locale="en"
          t={t}
          onToggleRefreshMarker={vi.fn()}
          onQuoteForward={vi.fn()}
          registerMessageNode={vi.fn()}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="roster-notice-card-99"');
    expect(html).toContain('data-roster-event-kind="member_joined"');
    expect(html).toContain('data-testid="roster-notice-notified-lead-99"');
    expect(html).toContain("@swarm");
    expect(html).toContain("@xqc");
  });

  it("scopes 6s WorkroomRosterToast strictly to active (machineId, roomId) and auto-dismisses after 6s", () => {
    vi.useFakeTimers();
    const wsHolder: { cb: ((frame: WireFrame) => void) | null } = { cb: null };
    const client = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.cb = cb;
        return () => {
          wsHolder.cb = null;
        };
      }),
    } as unknown as HydraClient;

    let currentMachineId = "m-1";
    let currentRoomId = "rm-1";

    const renderToast = () =>
      renderWithHarness(() =>
        WorkroomRosterToast({
          client,
          machineId: currentMachineId,
          roomId: currentRoomId,
          durationMs: 6_000,
        })
      );

    let tree = renderToast();
    expect(tree).toBeNull();

    // Event from another machine or another room MUST be ignored
    wsHolder.cb?.({
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m-2",
      payload: {
        machine_id: "m-2",
        room_id: "rm-1",
        message: {
          id: 1,
          room_id: "rm-1",
          sender_type: "system",
          sender_id: "system",
          recipients: [],
          kind: "system_notice",
          body_md: "other machine",
          meta: { roster_event_kind: "member_joined", added_members: ["z"] },
          created_at: 1700000100,
        },
      },
    });
    tree = renderToast();
    expect(tree).toBeNull();

    // Matching live event triggers toast
    wsHolder.cb?.({
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        room_id: "rm-1",
        message: {
          id: 2,
          room_id: "rm-1",
          sender_type: "system",
          sender_id: "system",
          recipients: ["xqc"],
          kind: "system_notice",
          body_md: "joined",
          meta: { roster_event_kind: "member_joined", added_members: ["swarm"] },
          created_at: 1700000100,
        },
      },
    });
    tree = renderToast();
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "workroom-roster-toast")
    ).toHaveLength(1);

    // Switching room immediately clears toast
    currentRoomId = "rm-2";
    tree = renderToast();
    tree = renderToast();
    expect(tree).toBeNull();

    // Back to rm-1 -> fire another toast and verify 6s auto-dismiss
    currentRoomId = "rm-1";
    tree = renderToast();
    wsHolder.cb?.({
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m-1",
      payload: {
        machine_id: "m-1",
        room_id: "rm-1",
        message: {
          id: 3,
          room_id: "rm-1",
          sender_type: "system",
          sender_id: "system",
          recipients: [],
          kind: "system_notice",
          body_md: "synced",
          meta: {
            roster_event_kind: "group_synced",
            group_name: "Core Dev",
            added_members: ["buzzkill"],
          },
          created_at: 1700000200,
        },
      },
    });
    tree = renderToast();
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "workroom-roster-toast")
    ).toHaveLength(1);

    vi.advanceTimersByTime(6_000);
    tree = renderToast();
    expect(tree).toBeNull();
  });

  it("dispatches EventCoworkerGroupsUpdated and degrades silently when legacy agent returns ERR_NOT_SUPPORTED", async () => {
    const setGroups = vi.fn();
    const setGroupsSupported = vi.fn();

    const handled = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventCoworkerGroupsUpdated,
        machine_id: "m-1",
        payload: { machine_id: "m-1", groups: [groupCore] },
      },
      "m-1",
      {
        getSelectedWorkroomId: () => null,
        seenMessageIdsByRoom: new Map(),
        markWorkroomsInitialized: vi.fn(),
        setCoworkers: vi.fn(),
        setGroups,
        setGroupsSupported,
        setWorkrooms: vi.fn(),
        setSelectedWorkroomDetail: vi.fn(),
        setMessages: vi.fn(),
      }
    );
    expect(handled).toBe(true);
    expect(setGroupsSupported).toHaveBeenCalledWith(true);
    expect(setGroups).toHaveBeenCalledWith([groupCore]);

    // Legacy agent returns ERR_NOT_SUPPORTED on list_coworker_groups -> silent graceful hide
    const setGroupsLegacy = vi.fn();
    const setGroupsSupportedLegacy = vi.fn();
    const setError = vi.fn();
    await fetchCoworkersSnapshot({
      client: {
        listWorkrooms: vi.fn().mockResolvedValue({ payload: { workrooms: [] } }),
        listCoworkers: vi.fn().mockResolvedValue({ payload: { coworkers: [cwLead] } }),
        rpc: vi.fn().mockResolvedValue({
          error: { code: "ERR_NOT_SUPPORTED", message: "unknown action: list_coworker_groups" },
        }),
      } as unknown as Pick<HydraClient, "listWorkrooms" | "listCoworkers" | "rpc">,
      activeMachineId: "m-legacy",
      isOnline: true,
      refs: {
        unmountedRef: { current: false },
        loadAllSeqRef: { current: 0 },
        workroomsInitializedForMachineRef: { current: null },
      },
      setLoading: vi.fn(),
      setError,
      setWorkrooms: vi.fn(),
      setSelectedWorkroomId: vi.fn(),
      setCoworkers: vi.fn(),
      setTemplates: vi.fn(),
      setGroups: setGroupsLegacy,
      setGroupsSupported: setGroupsSupportedLegacy,
    });
    expect(setGroupsSupportedLegacy).toHaveBeenCalledWith(false);
    expect(setGroupsLegacy).toHaveBeenCalledWith([]);
    expect(setError).toHaveBeenCalledWith("");
    expect(ActionCreateCoworkerGroup).toBe("create_coworker_group");
    expect(ActionPreviewWorkroomGroupSync).toBe("preview_workroom_group_sync");
    expect(ActionSyncWorkroomGroup).toBe("sync_workroom_group");
  });

  it("ignores late RPC responses after WorkroomGroupSyncModal or CoworkerGroupModal unmounts (Nit 1)", async () => {
    let resolveSync!: (val: unknown) => void;
    const syncClient = {
      rpc: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSync = resolve;
          })
      ),
    } as unknown as HydraClient;
    const onSynced = vi.fn();
    const onCloseSync = vi.fn();

    const syncTree = renderWithHarness(() =>
      WorkroomGroupSyncModal({
        client: syncClient,
        vault: makeStubVault(),
        machineId: "m-1",
        workroom: sampleWorkroom,
        groupId: "core-dev",
        groupName: "Core Dev Squad",
        initialReport: {
          group_id: "core-dev",
          group_name: "Core Dev Squad",
          target_rev: 2,
          added: ["swarm"],
        },
        onClose: onCloseSync,
        onSynced,
        onRequestUnlock: vi.fn(),
      })
    );
    const syncBtn = findElements(
      syncTree,
      (el) => el.props["data-testid"] === "group-sync-confirm-btn"
    )[0]!;
    (syncBtn.props.onClick as () => void)();
    await Promise.resolve();
    // Unmount modal before RPC resolves (e.g. machine switch)
    resetHarness();
    resolveSync({
      type: "rpc_response",
      payload: {
        ok: true,
        workroom: sampleWorkroom,
        report: { group_id: "core-dev", group_name: "Core Dev Squad", target_rev: 2 },
      },
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(onSynced).not.toHaveBeenCalled();
    expect(onCloseSync).not.toHaveBeenCalled();

    // Same guard for CoworkerGroupModal
    let resolveSave!: (val: unknown) => void;
    const groupClient = {
      rpc: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveSave = resolve;
          })
      ),
    } as unknown as HydraClient;
    const onSaved = vi.fn();
    const onCloseGroup = vi.fn();

    const groupTree = renderWithHarness(() =>
      CoworkerGroupModal({
        client: groupClient,
        vault: makeStubVault(),
        machineId: "m-1",
        coworkers: [cwLead, cwDev],
        group: groupCore,
        onClose: onCloseGroup,
        onSaved,
        onRequestUnlock: vi.fn(),
      })
    );
    const saveBtn = findElements(
      groupTree,
      (el) => el.props["data-testid"] === "group-modal-submit-btn"
    )[0]!;
    (saveBtn.props.onClick as () => void)();
    await Promise.resolve();
    resetHarness();
    resolveSave({
      type: "rpc_response",
      payload: { ok: true, group: groupCore },
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onCloseGroup).not.toHaveBeenCalled();
  });
});
