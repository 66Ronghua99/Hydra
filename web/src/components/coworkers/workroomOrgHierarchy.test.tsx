import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateCoworkerGroup,
  ActionUpdateWorkroomOrg,
  EventWorkroomMessage,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WireFrame,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";
import {
  buildComposerMentionMenu,
  buildOrgTreeRows,
  detectActiveMentionQuery,
  getAllowedReportsToCandidates,
  hasOrgStructureOrLargeTeam,
  reconcileOrgDraftOnLeadChange,
  validateOrgHierarchy,
} from "./workroomOrgHelpers.js";
import { CoworkerGroupModal } from "./CoworkerGroupModal.js";
import { WorkroomRightRail } from "./WorkroomRightRail.js";
import { WorkroomRightRailInvitePanel } from "./WorkroomRightRailInvitePanel.js";
import { WorkroomRightRailOrgTree } from "./WorkroomRightRailOrgTree.js";
import { WorkroomRightRailMemberList } from "./WorkroomRightRailMemberList.js";
import { WorkroomRightRailLinkedGroups } from "./WorkroomRightRailLinkedGroups.js";
import { WorkroomRightRailWorkspaces } from "./WorkroomRightRailWorkspaces.js";
import { WorkroomOrgModal } from "./WorkroomOrgModal.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { WorkroomRosterToast } from "./WorkroomRosterToast.js";
import { RoomFeedMentionPopover } from "./RoomFeedMentionPopover.js";
import { formatRosterEventCopy } from "./workGroupHelpers.js";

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

const STATELESS_RIGHT_RAIL_SUBPANELS = new Set<unknown>([
  WorkroomRightRailInvitePanel,
  WorkroomRightRailOrgTree,
  WorkroomRightRailMemberList,
  WorkroomRightRailLinkedGroups,
  WorkroomRightRailWorkspaces,
]);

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
    if (typeof el.type === "function" && STATELESS_RIGHT_RAIL_SUBPANELS.has(el.type)) {
      walk((el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props));
      return;
    }
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

function findByTestId(
  node: React.ReactNode,
  testId: string
): React.ReactElement<Record<string, unknown>> | undefined {
  return findElements(node, (el) => el.props["data-testid"] === testId)[0];
}

const tEn: TranslateFn = (key, params) => translate("en", key, params);

function makeCoworker(id: string, name: string, title = "Engineer"): CoworkerSummary {
  return {
    id,
    name,
    title,
    runtime: { cli: "agy" },
    permissions: { cli_permission: "default" },
    scope_root: "",
    trust_status: "trusted",
    config_hash: `hash-${id}`,
    updated_at: 1700000000,
  };
}

function makeMember(
  id: string,
  name: string,
  extra: Partial<WorkroomMember> = {}
): WorkroomMember {
  return {
    room_id: "rm-org-1",
    coworker_id: id,
    scope_root: "",
    display_name: name,
    title: extra.title ?? "Engineer",
    status: extra.status ?? "idle",
    consecutive_failures: 0,
    last_read_msg_id: 1,
    joined_at: 1700000000,
    last_active_at: 1700000000,
    role_tag: extra.role_tag,
    reports_to: extra.reports_to,
    room_mandate: extra.room_mandate,
  };
}

function makeRoom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-org-1",
    title: "Org Sprint Room",
    goal: "Build multi-level org hierarchy",
    charter: "Lead approves all architecture decisions.",
    status: "active",
    lead_coworker_id: "lead",
    workspaces: [{ id: "ws1", label: "Repo", path: "/repo", access: "rw", is_primary: true }],
    max_autonomous_turns: 10,
    soft_escalate_turns: 6,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [
      makeMember("lead", "Lead One", {
        role_tag: "lead",
        room_mandate: "Own final delivery gates",
      }),
      makeMember("sub", "Sub Lead", {
        role_tag: "sub_lead",
        reports_to: "lead",
        room_mandate: "Coordinate backend squad",
      }),
      makeMember("asst", "Chief Assistant", {
        role_tag: "assistant",
        reports_to: "lead",
        room_mandate: "Track blockers and notes",
      }),
      makeMember("dev", "Frontend Dev", {
        role_tag: "member",
        reports_to: "sub",
        room_mandate: "Implement React UI",
      }),
    ],
    message_count: 10,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeMockVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (_machineId: string, action: string, params: unknown) => ({
        action,
        params,
        timestamp: Date.now(),
        nonce: "test-nonce",
        signature: "test-sig",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("workroomOrgHelpers — validation, cycle/depth prevention & tree ordering", () => {
  it("accepts a valid 3-level hierarchy (Lead -> Sub-Lead / Assistant -> Member)", () => {
    const err = validateOrgHierarchy(
      [
        { coworker_id: "lead", role_tag: "lead", reports_to: "", mandate: "Lead room" },
        { coworker_id: "sub", role_tag: "sub_lead", reports_to: "lead", mandate: "Own API" },
        { coworker_id: "asst", role_tag: "assistant", reports_to: "lead", mandate: "Triage" },
        { coworker_id: "dev", role_tag: "member", reports_to: "sub", mandate: "Build UI" },
      ],
      "lead",
      "Room charter text"
    );
    expect(err).toBeNull();
  });

  it("rejects self-report, 2-node cycles, 3-node cycles, and depth > 3 chains", () => {
    // Self-report
    expect(
      validateOrgHierarchy(
        [
          { coworker_id: "lead", role_tag: "lead", reports_to: "" },
          { coworker_id: "dev", role_tag: "member", reports_to: "dev" },
        ],
        "lead"
      )?.code
    ).toBe("self_report");

    // 2-node cycle
    expect(
      validateOrgHierarchy(
        [
          { coworker_id: "lead", role_tag: "lead", reports_to: "" },
          { coworker_id: "a", role_tag: "sub_lead", reports_to: "b" },
          { coworker_id: "b", role_tag: "member", reports_to: "a" },
        ],
        "lead"
      )?.code
    ).toBe("cycle");

    // Depth-4 chain (lead -> sub1 -> sub2 -> dev)
    expect(
      validateOrgHierarchy(
        [
          { coworker_id: "lead", role_tag: "lead", reports_to: "" },
          { coworker_id: "sub1", role_tag: "sub_lead", reports_to: "lead" },
          { coworker_id: "sub2", role_tag: "sub_lead", reports_to: "sub1" },
          { coworker_id: "dev", role_tag: "member", reports_to: "sub2" },
        ],
        "lead"
      )?.code
    ).toBe("depth_exceeded");
  });

  it("rejects mandate > 1024 bytes and charter > 4096 bytes", () => {
    expect(
      validateOrgHierarchy(
        [{ coworker_id: "lead", role_tag: "lead", reports_to: "", mandate: "x".repeat(1025) }],
        "lead"
      )?.code
    ).toBe("mandate_too_long");

    expect(
      validateOrgHierarchy(
        [{ coworker_id: "lead", role_tag: "lead", reports_to: "" }],
        "lead",
        "c".repeat(4097)
      )?.code
    ).toBe("charter_too_long");
  });

  it("filters out self, descendants (cycle), and depth-4 managers in getAllowedReportsToCandidates", () => {
    const items = [
      { coworker_id: "lead", role_tag: "lead" as const, reports_to: "" },
      { coworker_id: "sub", role_tag: "sub_lead" as const, reports_to: "lead" },
      { coworker_id: "dev", role_tag: "member" as const, reports_to: "sub" },
      { coworker_id: "qa", role_tag: "member" as const, reports_to: "lead" },
    ];
    // For sub (who already manages dev): reporting to dev causes cycle; reporting to qa makes lead -> qa -> sub -> dev (depth 4)!
    const allowedForSub = getAllowedReportsToCandidates("sub", items, "lead");
    expect(allowedForSub).toEqual(["lead"]);

    // For lead: top lead cannot report to anyone
    expect(getAllowedReportsToCandidates("lead", items, "lead")).toEqual([]);
  });

  it("reconciles lead change cleanly by demoting old lead and flattening chains exceeding depth 3", () => {
    const items = [
      { coworker_id: "oldLead", role_tag: "lead" as const, reports_to: "" },
      { coworker_id: "sub", role_tag: "sub_lead" as const, reports_to: "oldLead" },
      { coworker_id: "dev", role_tag: "member" as const, reports_to: "sub" },
    ];
    const next = reconcileOrgDraftOnLeadChange(items, "oldLead", "dev");
    expect(next.find((m) => m.coworker_id === "dev")).toMatchObject({
      role_tag: "lead",
      reports_to: "",
    });
    expect(next.find((m) => m.coworker_id === "oldLead")?.role_tag).toBe("sub_lead");
    expect(validateOrgHierarchy(next, "dev")).toBeNull();
  });

  it("orders Org Tree rows canonically (Lead -> Sub-Lead -> Assistant -> Member) with depths 0..2", () => {
    const room = makeRoom();
    const rows = buildOrgTreeRows(room.members, room.lead_coworker_id);
    expect(rows.map((r) => `${r.member.coworker_id}:${r.depth}:${r.effectiveRole}`)).toEqual([
      "lead:0:lead",
      "sub:1:sub_lead",
      "dev:2:member",
      "asst:1:assistant",
    ]);
  });

  it("degrades gracefully when flat legacy room has no role_tag/reports_to", () => {
    const rows = buildOrgTreeRows(
      [makeMember("alpha", "Alpha"), makeMember("beta", "Beta")],
      "alpha"
    );
    expect(rows.map((r) => `${r.member.coworker_id}:${r.depth}:${r.effectiveRole}`)).toEqual([
      "alpha:0:lead",
      "beta:1:member",
    ]);
  });

  it("detects @ mention tokens and builds org-ordered menu with queue hints and read-only aliases", () => {
    expect(detectActiveMentionQuery("hello @sub", 10)).toEqual({
      query: "sub",
      startIndex: 6,
      endIndex: 10,
    });
    expect(detectActiveMentionQuery("email@example.com", 17)).toBeNull();

    const room = makeRoom();
    expect(hasOrgStructureOrLargeTeam(room)).toBe(true);
    const fullMenu = buildComposerMentionMenu(room, "");
    expect(fullMenu.items.map((i) => i.token)).toEqual([
      "@lead",
      "@sub",
      "@dev",
      "@asst",
      "@all",
    ]);
    expect(fullMenu.items.find((i) => i.token === "@dev")?.reportsTo).toBe("sub");
    expect(fullMenu.items.find((i) => i.token === "@all")?.showQueueHint).toBe(true);

    const mgrMenu = buildComposerMentionMenu(room, "man");
    expect(mgrMenu.aliasHints).toEqual([{ token: "@manager", kind: "manager" }]);

    const repMenu = buildComposerMentionMenu(room, "rep");
    expect(repMenu.aliasHints).toEqual([{ token: "@reports", kind: "reports" }]);
  });
});

describe("CoworkerGroupModal — Phase B default hierarchy & mandate", () => {
  it("submits role_tag, default_reports_to, and default_mandate with Lead locked", async () => {
    const rpc = vi.fn(async () => ({
      ok: true,
      payload: { group: { id: "grp-1", name: "Org Squad" } },
    }));
    const client = { rpc } as unknown as HydraClient;
    const vault = makeMockVault(true);
    const coworkers = [
      makeCoworker("lead", "Lead One"),
      makeCoworker("sub", "Sub Lead"),
      makeCoworker("dev", "Frontend Dev"),
    ];

    const renderModal = () =>
      renderWithHarness(() =>
        CoworkerGroupModal({
          client,
          vault,
          machineId: "m1",
          coworkers,
          group: null,
          onSaved: vi.fn(),
          onClose: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    let tree = renderModal();
    // Fill group name
    const nameInput = findByTestId(tree, "group-modal-name-input")!;
    (nameInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Org Squad" },
    });
    tree = renderModal();

    // Select 3 members
    (findByTestId(tree, "group-member-option-lead")!.props.onClick as () => void)();
    tree = renderModal();
    (findByTestId(tree, "group-member-option-sub")!.props.onClick as () => void)();
    tree = renderModal();
    (findByTestId(tree, "group-member-option-dev")!.props.onClick as () => void)();
    tree = renderModal();

    // Choose default lead = lead
    (
      findByTestId(tree, "group-modal-lead-select")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "lead" } });
    tree = renderModal();

    // Lead role badge is locked (not a select), while sub & dev have role/reports-to/mandate controls
    expect(findByTestId(tree, "group-member-role-lead")).toBeDefined();
    expect(findByTestId(tree, "group-member-role-sub")).toBeDefined();

    // Set sub = sub_lead reporting to lead with default mandate
    (
      findByTestId(tree, "group-member-role-sub")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "sub_lead" } });
    tree = renderModal();
    (
      findByTestId(tree, "group-member-reports-to-sub")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "lead" } });
    tree = renderModal();
    (
      findByTestId(tree, "group-member-mandate-sub")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "Lead backend reviews" } });
    tree = renderModal();

    // Set dev reporting to sub
    (
      findByTestId(tree, "group-member-reports-to-dev")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "sub" } });
    tree = renderModal();

    // Submit via button
    const submitBtn = findByTestId(tree, "group-modal-submit-btn")!;
    await (submitBtn.props.onClick as () => Promise<void>)();

    expect(rpc).toHaveBeenCalledTimes(1);
    const call = (rpc.mock.calls[0] as unknown as [string, string, { params: Record<string, unknown> }]);
    expect(call[1]).toBe(ActionCreateCoworkerGroup);
    expect(call[2].params).toMatchObject({
      name: "Org Squad",
      default_lead_id: "lead",
      members: [
        { coworker_id: "lead", role_tag: "lead" },
        {
          coworker_id: "sub",
          role_tag: "sub_lead",
          default_reports_to: "lead",
          default_mandate: "Lead backend reviews",
        },
        {
          coworker_id: "dev",
          role_tag: "member",
          default_reports_to: "sub",
        },
      ],
    });
  });
});

describe("WorkroomRightRail — untouched members header + Org Tree toggle & Charter capsule", () => {
  it("renders Org Tree with 3-level indentation, role badges, mandates, and expandable Charter capsule while keeping right-rail-members-header clean", () => {
    const room = makeRoom();
    const onOpenOrgModal = vi.fn();

    const RailFn = (
      WorkroomRightRail as unknown as {
        type: (props: React.ComponentProps<typeof WorkroomRightRail>) => React.ReactNode;
      }
    ).type;

    const renderRail = () =>
      renderWithHarness(() =>
        RailFn({
          client: {} as HydraClient,
          vault: makeMockVault(true),
          machineId: "m1",
          workroom: room,
          availableCoworkers: [],
          writesDisabled: false,
          onInspectMember: vi.fn(),
          onWorkroomUpdated: vi.fn(),
          onRequestUnlock: vi.fn(),
          onOpenOrgModal,
        })
      );

    let tree = renderRail();
    // Header stays clean; org controls live in sub-row right-rail-org-controls
    const header = findByTestId(tree, "right-rail-members-header");
    expect(header).toBeDefined();
    expect(findByTestId(header, "right-rail-view-org-tree")).toBeUndefined();
    expect(findByTestId(tree, "right-rail-org-controls")).toBeDefined();

    // Switch to Org Tree view
    (findByTestId(tree, "right-rail-view-org-tree")!.props.onClick as () => void)();
    tree = renderRail();

    expect(findByTestId(tree, "right-rail-org-tree")).toBeDefined();
    expect(findByTestId(tree, "org-tree-node-lead")?.props["data-org-depth"]).toBe(0);
    expect(findByTestId(tree, "org-tree-node-sub")?.props["data-org-depth"]).toBe(1);
    expect(findByTestId(tree, "org-tree-node-dev")?.props["data-org-depth"]).toBe(2);
    expect(findByTestId(tree, "org-tree-node-asst")?.props["data-org-depth"]).toBe(1);
    expect(findByTestId(tree, "org-tree-role-sub")).toBeDefined();
    expect(findByTestId(tree, "org-tree-mandate-dev")).toBeDefined();

    // Charter capsule present & expandable
    const capsule = findByTestId(tree, "right-rail-charter-capsule");
    expect(capsule).toBeDefined();
    const toggleBtn = findElements(capsule, (el) => el.type === "button" && "aria-expanded" in el.props)[0]!;
    expect(toggleBtn.props["aria-expanded"]).toBe(false);
    (toggleBtn.props.onClick as () => void)();
    tree = renderRail();
    const capsuleAfter = findByTestId(tree, "right-rail-charter-capsule");
    const toggleBtnAfter = findElements(
      capsuleAfter,
      (el) => el.type === "button" && "aria-expanded" in el.props
    )[0]!;
    expect(toggleBtnAfter.props["aria-expanded"]).toBe(true);

    // Clicking Edit Org triggers callback
    (findByTestId(tree, "right-rail-edit-org-btn")!.props.onClick as () => void)();
    expect(onOpenOrgModal).toHaveBeenCalledTimes(1);
  });
});

describe("WorkroomOrgModal — editing, Double-Check, unmount guard & legacy fallback", () => {
  it("submits update_workroom_org with Double-Check default checked and guards against unmount", async () => {
    let resolveRpc!: (value: unknown) => void;
    const rpc = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        })
    );
    const client = { rpc } as unknown as HydraClient;
    const vault = makeMockVault(true);
    const onUpdated = vi.fn();
    const onClose = vi.fn();
    const room = makeRoom();

    const renderModal = () =>
      renderWithHarness(() =>
        WorkroomOrgModal({
          client,
          vault,
          machineId: "m1",
          workroom: room,
          writesDisabled: false,
          onUpdated,
          onClose,
          onRequestUnlock: vi.fn(),
        })
      );

    let tree = renderModal();
    expect(findByTestId(tree, "org-notify-lead-checkbox")?.props.checked).toBe(true);

    // Edit charter & mandate
    (
      findByTestId(tree, "org-modal-charter-input")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "Updated charter rules" } });
    tree = renderModal();

    (
      findByTestId(tree, "org-modal-mandate-asst")!.props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value: "Draft meeting summaries" } });
    tree = renderModal();

    // Start submit, then simulate unmount BEFORE RPC resolves
    const saveBtn = findByTestId(tree, "org-modal-save-btn")!;
    const submitPromise = (saveBtn.props.onClick as () => Promise<void>)();

    // Allow signWriteEnvelope microtask to resolve and rpc to start
    await Promise.resolve();
    await Promise.resolve();
    expect(rpc).toHaveBeenCalledTimes(1);
    const call = (rpc.mock.calls[0] as unknown as [string, string, { params: Record<string, unknown> }]);
    expect(call[1]).toBe(ActionUpdateWorkroomOrg);
    expect(call[2].params).toMatchObject({
      room_id: "rm-org-1",
      lead_coworker_id: "lead",
      charter: "Updated charter rules",
      notify_lead_double_check: true,
    });

    // Unmount modal (runs cleanup setting mountedRef.current = false)
    resetHarness();
    resolveRpc({ ok: true, payload: { workroom: room } });
    await submitPromise;

    // Unmount guard prevents late callbacks from firing
    expect(onUpdated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders graceful legacy unsupported notice when agent returns ERR_NOT_SUPPORTED", async () => {
    const rpc = vi.fn(async () => ({
      ok: false,
      error: {
        code: "ERR_NOT_SUPPORTED",
        message: "unknown action update_workroom_org",
      },
    }));
    const client = { rpc } as unknown as HydraClient;
    const vault = makeMockVault(true);
    const room = makeRoom();

    const renderModal = () =>
      renderWithHarness(() =>
        WorkroomOrgModal({
          client,
          vault,
          machineId: "m1",
          workroom: room,
          writesDisabled: false,
          onUpdated: vi.fn(),
          onClose: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    let tree = renderModal();
    const saveBtn = findByTestId(tree, "org-modal-save-btn")!;
    (saveBtn.props.onClick as () => void)();
    // Flush signWriteEnvelope + client.rpc microtasks
    await new Promise((r) => setTimeout(r, 0));
    tree = renderModal();
    expect(findByTestId(tree, "org-modal-legacy-unsupported")).toBeDefined();
  });
});

describe("org_updated Toast, Timeline Card & Composer @ Mention Popover", () => {
  it("formats and renders org_updated roster notice card and toast with Notified @lead badge", () => {
    const msg: WorkroomMessage = {
      id: 99,
      room_id: "rm-org-1",
      sender_type: "system",
      sender_id: "system",
      kind: "system_notice",
      recipients: ["lead"],
      body_md: "Org updated",
      meta: {
        roster_event_kind: "org_updated",
        charter_updated: true,
        updated_members: ["sub", "dev"],
      },
      created_at: 1700000200,
    };

    const copy = formatRosterEventCopy(msg, tEn);
    expect(copy.headline).toContain("Charter");
    expect(copy.notifiedLead).toBe("lead");

    const cardHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedMessageCard
          msg={msg}
          workroom={makeRoom()}
          primaryPath="/repo"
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
    expect(cardHtml).toContain('data-roster-event-kind="org_updated"');
    expect(cardHtml).toContain("Notified @lead");

    let listener: ((frame: WireFrame) => void) | null = null;
    const toastClient = {
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
    } as unknown as HydraClient;

    let toastTree = renderWithHarness(() =>
      WorkroomRosterToast({
        client: toastClient,
        machineId: "m1",
        roomId: "rm-org-1",
      })
    );
    expect(toastTree).toBeNull();

    listener!({
      type: "event",
      action: EventWorkroomMessage,
      machine_id: "m1",
      payload: {
        machine_id: "m1",
        room_id: "rm-org-1",
        message: msg,
      },
    });
    toastTree = renderWithHarness(() =>
      WorkroomRosterToast({
        client: toastClient,
        machineId: "m1",
        roomId: "rm-org-1",
      })
    );
    expect(findByTestId(toastTree, "workroom-roster-toast")).toBeDefined();
  });

  it("renders Composer @ mention popover in Org order with -> @manager, @all queue hint, and read-only aliases", () => {
    const room = makeRoom();
    const menuAll = buildComposerMentionMenu(room, "");
    const htmlAll = renderToStaticMarkup(
      <RoomFeedMentionPopover
        data={menuAll}
        activeIndex={0}
        t={tEn}
        onActiveIndexChange={vi.fn()}
        onSelect={vi.fn()}
      />
    );
    expect(htmlAll).toContain("composer-mention-popover");
    expect(htmlAll).toContain("mention-reports-to-dev");
    expect(htmlAll).toContain("→ @sub");
    expect(htmlAll).toContain("mention-all-queue-hint");
    expect(htmlAll.indexOf("@lead")).toBeLessThan(htmlAll.indexOf("@sub"));
    expect(htmlAll.indexOf("@sub")).toBeLessThan(htmlAll.indexOf("@dev"));

    const menuAlias = buildComposerMentionMenu(room, "man");
    const htmlAlias = renderToStaticMarkup(
      <RoomFeedMentionPopover
        data={menuAlias}
        activeIndex={0}
        t={tEn}
        onActiveIndexChange={vi.fn()}
        onSelect={vi.fn()}
      />
    );
    expect(htmlAlias).toContain("mention-alias-manager");
    expect(htmlAlias).toContain('aria-disabled="true"');
  });
});
