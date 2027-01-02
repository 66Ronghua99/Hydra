import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionDeleteWorkroom,
  ActionUnarchiveWorkroom,
  ActionUpdateWorkroom,
  ActionUpdateWorkroomMemberAccess,
  EventWorkroomDeleted,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { I18nProvider, translate, type TranslateFn } from "../../i18n/index.js";
import { workroomCache } from "../../cache/workroomCache.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import {
  applyCoworkerWireFrameToAttentionState,
  isCoworkerBadgeEvent,
} from "../../hooks/useCoworkerNotifications.js";
import { isCoworkerOrWorkroomEvent } from "../../hooks/fleetSyncReducers.js";
import { useUiModalStore } from "../../stores/uiModalStore.js";
import { groupWorkroomsByAttention, shouldRefreshCoworkersOnEvent } from "./coworkerUtils.js";
import { formatRosterEventCopy, isRosterSystemNoticeMessage } from "./workGroupHelpers.js";
import {
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  buildNextMemberWorkspaceAccess,
  buildUpdatedWorkspaceMounts,
  getRemovedManagedWorktrees,
  hasWorkspaceDraftChanges,
  isAbsoluteWorkspacePath,
  parseAndValidateTurnFuse,
  resolveEffectiveMaxAutonomousTurns,
  resolveEffectiveMemberMountAccess,
  workroomMountsToDrafts,
} from "./workroomSettingsHelpers.js";
import { WorkroomsListRail } from "./WorkroomsListRail.js";
import { WorkroomSettingsModal } from "./WorkroomSettingsModal.js";
import { WorkroomRightRail } from "./WorkroomRightRail.js";
import { WorkroomRightRailMemberList } from "./WorkroomRightRailMemberList.js";
import { RoomFeedBanners } from "./RoomFeedBanners.js";
import { WorkroomDeleteConfirmModal } from "./WorkroomDeleteConfirmModal.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";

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
  const useEffect = ((fn: () => unknown, deps?: ReadonlyArray<unknown>) => {
    const idx = hookState.cursor++;
    const prevDeps = hookState.slots[idx] as ReadonlyArray<unknown> | undefined;
    const changed =
      !deps ||
      !prevDeps ||
      prevDeps.length !== deps.length ||
      deps.some((d, i) => !Object.is(d, prevDeps[i]));
    hookState.slots[idx] = deps;
    if (changed) {
      fn();
    }
  }) as unknown as typeof actual.useEffect;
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
    return findElement(el.props.children as React.ReactNode, predicate);
  }
  return null;
}

function makeMember(over: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-life-1",
    coworker_id: "swarm",
    scope_root: "",
    display_name: "Swarm",
    title: "Engineer",
    status: "idle",
    workspace_access: { "ws-rw": "rw", "ws-ro": "ro" },
    last_read_msg_id: 0,
    unread_count: 0,
    joined_at: 1700000000,
    ...over,
  };
}

function makeRoom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-life-1",
    title: "Lifecycle Room",
    goal: "Ship settings modal",
    charter: "Keep diffs clean.",
    status: "active",
    lead_coworker_id: "swarm",
    workspaces: [
      {
        id: "ws-rw",
        path: "/repo/hydra",
        label: "hydra",
        access: "rw",
        is_primary: true,
        git_worktree: {
          enabled: true,
          base_ref: "dev",
          branch: "coworker/rm-life-1/ws-rw",
          worktree_path: "/tmp/managed/rm-life-1/ws-rw",
        },
      },
      {
        id: "ws-ro",
        path: "/repo/docs",
        label: "docs",
        access: "ro",
        is_primary: false,
      },
    ],
    max_autonomous_turns: 40,
    soft_escalate_turns: 10,
    turn_stall_warn_sec: 600,
    turn_stall_hard_sec: 3600,
    allow_lead_staffing: true,
    max_concurrent_turns: 6,
    autonomous_turns_since_owner: 2,
    needs_owner_attention: false,
    members: [makeMember()],
    message_count: 3,
    created_at: 1700000000,
    updated_at: 1700000500,
    ...over,
  };
}

afterEach(() => {
  resetHooks();
  workroomCache.clearAll();
  vi.restoreAllMocks();
});

describe("workroomSettingsHelpers pure logic", () => {
  it("defaults omitted max_autonomous_turns to 40, preserves 0 (unlimited/off), and enforces soft <= max when max > 0", () => {
    expect(DEFAULT_MAX_AUTONOMOUS_TURNS).toBe(40);
    expect(resolveEffectiveMaxAutonomousTurns(undefined)).toBe(40);
    expect(resolveEffectiveMaxAutonomousTurns(-1)).toBe(40);
    expect(resolveEffectiveMaxAutonomousTurns(0)).toBe(0);
    expect(resolveEffectiveMaxAutonomousTurns(25)).toBe(25);

    expect(parseAndValidateTurnFuse("10", "40")).toEqual({
      ok: true,
      softTurns: 10,
      maxTurns: 40,
    });
    expect(parseAndValidateTurnFuse("40", "40")).toEqual({
      ok: true,
      softTurns: 40,
      maxTurns: 40,
    });
    // [H3] 0 is valid (unlimited max or disabled soft escalation)
    expect(parseAndValidateTurnFuse("0", "40")).toEqual({
      ok: true,
      softTurns: 0,
      maxTurns: 40,
    });
    expect(parseAndValidateTurnFuse("10", "0")).toEqual({
      ok: true,
      softTurns: 10,
      maxTurns: 0,
    });
    expect(parseAndValidateTurnFuse("0", "0")).toEqual({
      ok: true,
      softTurns: 0,
      maxTurns: 0,
    });
    expect(parseAndValidateTurnFuse("41", "40")).toEqual({
      ok: false,
      errorKey: "workroom.settings.errSoftExceedsMax",
    });
    expect(parseAndValidateTurnFuse("-1", "40")).toEqual({
      ok: false,
      errorKey: "workroom.settings.errSoftTurnsRange",
    });
    expect(parseAndValidateTurnFuse("10", "-5")).toEqual({
      ok: false,
      errorKey: "workroom.settings.errMaxTurnsRange",
    });
    expect(parseAndValidateTurnFuse("5.5", "40")).toEqual({
      ok: false,
      errorKey: "workroom.settings.errSoftTurnsRange",
    });
  });

  it("tracks workspace draft changes, never sends client worktree_path, clears mount ID on path change [C2/C3], and clamps room RO ceiling", () => {
    const room = makeRoom();
    const drafts = workroomMountsToDrafts(room.workspaces);
    expect(hasWorkspaceDraftChanges(room.workspaces, drafts)).toBe(false);

    // [C2/C3] Outgoing mounts must NEVER echo client-side worktree_path or branch.
    const normalized = buildUpdatedWorkspaceMounts(drafts, room.workspaces);
    expect(normalized[0]?.id).toBe("ws-rw");
    expect(normalized[0]?.git_worktree).toEqual({ enabled: true, base_ref: "dev" });
    expect(normalized[0]?.git_worktree?.worktree_path).toBeUndefined();

    // [C2/C3] If a draft's path changes while carrying an old ID, ID is cleared ("") for remove-old + add-new.
    const repathedDrafts = drafts.map((d, idx) =>
      idx === 0 ? { ...d, path: "/repo/other-project" } : d
    );
    const repathed = buildUpdatedWorkspaceMounts(repathedDrafts, room.workspaces);
    expect(repathed[0]?.id).toBe("");
    expect(repathed[0]?.path).toBe("/repo/other-project");

    const withoutFirst = drafts.slice(1);
    expect(hasWorkspaceDraftChanges(room.workspaces, withoutFirst)).toBe(true);
    expect(getRemovedManagedWorktrees(room.workspaces, withoutFirst).map((w) => w.id)).toEqual([
      "ws-rw",
    ]);

    expect(isAbsoluteWorkspacePath("/Users/cory/repo")).toBe(true);
    expect(isAbsoluteWorkspacePath("C:\\repo\\hydra")).toBe(true);
    expect(isAbsoluteWorkspacePath("relative/path")).toBe(false);

    expect(resolveEffectiveMemberMountAccess({ id: "ws-ro", access: "ro" }, { "ws-ro": "rw" })).toBe(
      "ro"
    );
    expect(
      buildNextMemberWorkspaceAccess(room.workspaces, { "ws-rw": "rw", "ws-ro": "rw" }, "ws-rw", "ro")
    ).toEqual({
      "ws-rw": "ro",
      "ws-ro": "ro",
    });
  });
});

describe("WorkroomsListRail Paused vs default-collapsed Archived grouping", () => {
  it("splits Paused (visible) and Archived (collapsed by default) and auto-expands Archived when selected", () => {
    const rooms = [
      makeRoom({ id: "rm-act", title: "Active Room", status: "active" }),
      makeRoom({ id: "rm-paused", title: "Paused Room", status: "paused" }),
      makeRoom({ id: "rm-arch", title: "Archived Room", status: "archived" }),
    ];
    const grouped = groupWorkroomsByAttention(rooms);
    expect(grouped.paused.map((r) => r.id)).toEqual(["rm-paused"]);
    expect(grouped.archived.map((r) => r.id)).toEqual(["rm-arch"]);

    const collapsedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomsListRail
          workrooms={rooms}
          groupedWorkrooms={grouped}
          selectedWorkroomId="rm-act"
          writesDisabled={false}
          onSelectWorkroom={vi.fn()}
          onNewWorkroom={vi.fn()}
        />
      </I18nProvider>
    );
    expect(collapsedHtml).toContain('data-testid="workroom-group-paused"');
    expect(collapsedHtml).toContain("Paused Room");
    expect(collapsedHtml).toContain('data-testid="workroom-group-archived"');
    expect(collapsedHtml).toContain('data-testid="workroom-group-archived-toggle"');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).not.toContain("Archived Room");

    resetHooks();
    const selectedArchivedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomsListRail
          workrooms={rooms}
          groupedWorkrooms={grouped}
          selectedWorkroomId="rm-arch"
          writesDisabled={false}
          onSelectWorkroom={vi.fn()}
          onNewWorkroom={vi.fn()}
        />
      </I18nProvider>
    );
    expect(selectedArchivedHtml).toContain('aria-expanded="true"');
    expect(selectedArchivedHtml).toContain("Archived Room");
  });
});

describe("WorkroomSettingsModal unified behavior", () => {
  it("defaults max turns to 40, blocks soft > max, and submits Charter + Workspaces + remove_removed_worktrees with reset_members notice", async () => {
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string) => {
      if (action === ActionUpdateWorkroom) {
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            workroom: makeRoom({ charter: "Updated Charter", workspaces: [] }),
            reset_members: ["swarm"],
            removed_worktrees: ["/tmp/managed/rm-life-1/ws-rw"],
          },
        };
      }
      return { type: "rpc_response", payload: { entries: [] } };
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, action, payload) => ({
      req_id: "r-1",
      machine_id: "m1",
      action,
      issued_at: 1,
      nonce: "n1",
      payload,
      owner_sig: "sig",
    }));
    const onWorkroomUpdated = vi.fn();
    const onClose = vi.fn();

    const roomWithUndefinedMax = makeRoom({
      max_autonomous_turns: undefined as unknown as number,
      soft_escalate_turns: 10,
    });
    const renderModal = () => {
      hookState.cursor = 0;
      return WorkroomSettingsModal({
        open: true,
        initialSection: "guardrails",
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        workroom: roomWithUndefinedMax,
        writesDisabled: false,
        onClose,
        onWorkroomUpdated,
        onWorkroomDeleted: vi.fn(),
        onRequestUnlock: vi.fn(),
      });
    };

    let tree = renderModal();
    const maxInput = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-max-turns"
    );
    const softInput = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-soft-turns"
    );
    expect(maxInput?.props.value).toBe("40");
    expect(softInput?.props.value).toBe("10");

    // Set soft = 50 > max = 40 -> inline error and 0 RPC calls.
    (softInput?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "50" },
    });
    tree = renderModal();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-turn-fuse-error")
    ).not.toBeNull();
    const formBad = findElement(tree, (el) => el.type === "form");
    await (formBad?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: vi.fn(),
    });
    expect(signWriteEnvelope).not.toHaveBeenCalled();

    // Fix soft = 15, switch to General to edit Charter, switch to Workspaces to remove managed worktree mount & check cleanup.
    (
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-soft-turns")?.props
        .onChange as (e: { target: { value: string } }) => void
    )({ target: { value: "15" } });
    (
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-tab-general")?.props
        .onClick as () => void
    )();
    tree = renderModal();
    (
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-charter")?.props
        .onChange as (e: { target: { value: string } }) => void
    )({ target: { value: "Updated Charter" } });

    (
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-tab-workspaces")
        ?.props.onClick as () => void
    )();
    tree = renderModal();
    const removeWsBtn = findElement(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === "Remove workspace hydra"
    );
    (removeWsBtn?.props.onClick as () => void)();
    tree = renderModal();
    const removeWtCheckbox = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-remove-worktrees"
    );
    expect(removeWtCheckbox).not.toBeNull();
    (removeWtCheckbox?.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });

    tree = renderModal();
    const formOk = findElement(tree, (el) => el.type === "form");
    await (formOk?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(signWriteEnvelope).toHaveBeenCalledTimes(1);
    const payload = signWriteEnvelope.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(payload.charter).toBe("Updated Charter");
    expect(payload.soft_escalate_turns).toBe(15);
    expect(payload.max_autonomous_turns).toBe(40);
    expect(payload.remove_removed_worktrees).toBe(true);
    expect(Array.isArray(payload.workspaces)).toBe(true);
    expect((payload.workspaces as Array<{ id: string }>).map((w) => w.id)).toEqual(["ws-ro"]);
    expect(onWorkroomUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ charter: "Updated Charter" }),
      expect.stringContaining("@swarm")
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps archived rooms read-only in General while enabling Unarchive and Permanent Delete in Danger Zone", async () => {
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string) => {
      if (action === ActionUnarchiveWorkroom) {
        return { type: "rpc_response", payload: { ok: true, workroom: makeRoom({ status: "paused" }) } };
      }
      if (action === ActionDeleteWorkroom) {
        return { type: "rpc_response", payload: { ok: true, room_id: "rm-life-1", removed_worktrees: [] } };
      }
      return { type: "rpc_response", payload: { ok: true } };
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, action, payload) => ({
      req_id: "r-arch",
      machine_id: "m1",
      action,
      issued_at: 2,
      nonce: "n2",
      payload,
      owner_sig: "sig",
    }));
    const onWorkroomUpdated = vi.fn();
    const onWorkroomDeleted = vi.fn();

    const archivedRoom = makeRoom({ status: "archived" });
    const renderModal = () => {
      hookState.cursor = 0;
      return WorkroomSettingsModal({
        open: true,
        initialSection: "general",
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        workroom: archivedRoom,
        writesDisabled: false,
        onClose: vi.fn(),
        onWorkroomUpdated,
        onWorkroomDeleted,
        onRequestUnlock: vi.fn(),
      });
    };

    let tree = renderModal();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-archived-notice")
    ).not.toBeNull();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-title")?.props
        .disabled
    ).toBe(true);

    // Switch to Danger Zone -> both Unarchive and Delete Permanently are enabled.
    (
      findElement(tree, (el) => el.props["data-testid"] === "workroom-settings-tab-danger")?.props
        .onClick as () => void
    )();
    tree = renderModal();
    const unarchiveBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-unarchive-btn"
    );
    const deleteBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-delete-btn"
    );
    expect(unarchiveBtn?.props.disabled).toBe(false);
    expect(deleteBtn?.props.disabled).toBe(false);

    await (unarchiveBtn?.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));
    expect(signWriteEnvelope).toHaveBeenCalledWith("m1", ActionUnarchiveWorkroom, {
      room_id: "rm-life-1",
    });
    expect(onWorkroomUpdated).toHaveBeenCalledTimes(1);

    // Test WorkroomDeleteConfirmModal dispatches signed ActionDeleteWorkroom with remove_worktrees=true.
    resetHooks();
    const renderDeleteModal = () => {
      hookState.cursor = 0;
      return WorkroomDeleteConfirmModal({
        open: true,
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        workroom: archivedRoom,
        onCancel: vi.fn(),
        onDeleted: onWorkroomDeleted,
        onError: vi.fn(),
        onRequestUnlock: vi.fn(),
      });
    };
    let delTree = renderDeleteModal();
    const confirmModalEl = findElement(delTree, (el) => el.type === ConfirmActionModal);
    expect(confirmModalEl).not.toBeNull();
    const extraContent = confirmModalEl?.props.extraContent as React.ReactNode;
    const wtCheckbox = findElement(
      extraContent,
      (el) => el.props["data-testid"] === "confirm-delete-remove-worktrees"
    );
    expect(wtCheckbox).not.toBeNull();
    (wtCheckbox?.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    delTree = renderDeleteModal();
    const confirmModalEl2 = findElement(delTree, (el) => el.type === ConfirmActionModal);
    await (confirmModalEl2?.props.onConfirm as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));

    expect(signWriteEnvelope).toHaveBeenCalledWith("m1", ActionDeleteWorkroom, {
      room_id: "rm-life-1",
      remove_worktrees: true,
    });
    expect(onWorkroomDeleted).toHaveBeenCalledWith("rm-life-1");
  });
});

describe("EventWorkroomDeleted real-time cleanup, RightRail parity, member access editor, and workspaces_updated notice", () => {
  it("clears workroomCache filter slots, lastSelectedWorkroom, list state, and attention badge on workroom.deleted", () => {
    const room = makeRoom({ id: "rm-del", needs_owner_attention: true });
    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "rm-del",
      filter: "owner",
      workroom: room,
      messages: [],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    workroomCache.setRoomFeedFilter("m1", "rm-del", "to_owner");
    workroomCache.setLastSelectedWorkroom("m1", "rm-del");

    const seen = new Map<string, Set<number>>([["rm-del", new Set([1, 2])]]);
    const onWorkroomDeleted = vi.fn();
    const handled = dispatchCoworkersEventFrame(
      {
        type: "event",
        action: EventWorkroomDeleted,
        machine_id: "m1",
        payload: {
          machine_id: "m1",
          room_id: "rm-del",
          needs_boss_count: 0,
        },
      },
      "m1",
      {
        getSelectedWorkroomId: () => "rm-del",
        seenMessageIdsByRoom: seen,
        markWorkroomsInitialized: vi.fn(),
        setCoworkers: vi.fn(),
        setWorkrooms: vi.fn(),
        setSelectedWorkroomDetail: vi.fn(),
        setMessages: vi.fn(),
        onWorkroomDeleted,
      }
    );

    expect(handled).toBe(true);
    expect(onWorkroomDeleted).toHaveBeenCalledWith("rm-del", 0);
    expect(workroomCache.getWorkroom("m1", "rm-del", "owner")).toBeUndefined();
    expect(workroomCache.getRoomFeedFilter("m1", "rm-del")).toBe("owner");
    expect(workroomCache.getLastSelectedWorkroom("m1")).toBeNull();
    expect(seen.has("rm-del")).toBe(false);

    expect(isCoworkerBadgeEvent(EventWorkroomDeleted)).toBe(true);
    expect(isCoworkerOrWorkroomEvent(EventWorkroomDeleted)).toBe(true);
    expect(shouldRefreshCoworkersOnEvent(EventWorkroomDeleted)).toBe(true);
    useUiModalStore.getState().requestOpenWorkroom("m1", "rm-del");
    expect(useUiModalStore.getState().pendingWorkroomTarget?.roomId).toBe("rm-del");
    useUiModalStore.getState().clearPendingWorkroomTargetIfRoom("m1", "rm-del");
    expect(useUiModalStore.getState().pendingWorkroomTarget).toBeNull();
    const attnRes = applyCoworkerWireFrameToAttentionState(
      { m1: { "rm-del": true, "rm-other": true } },
      {
        type: "event",
        action: EventWorkroomDeleted,
        machine_id: "m1",
        payload: { machine_id: "m1", room_id: "rm-del", needs_boss_count: 1 },
      }
    );
    expect(attnRes.changed).toBe(true);
    expect(attnRes.nextCount).toBe(1);
    expect(attnRes.nextByMachine.m1).toEqual({ "rm-other": true });
  });

  it("renders RightRail Manage/+Bind, Settings/Archive/Unarchive/Delete controls, Archived Banner Delete button, and member access toggle", async () => {
    const tEn: TranslateFn = (key, params) => translate("en", key, params);
    const tZh: TranslateFn = (key, params) => translate("zh-CN", key, params);
    const emptyWsRoom = makeRoom({ workspaces: [] });
    const archivedRoom = makeRoom({ status: "archived" });

    const activeHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomRightRail
          client={{ rpc: vi.fn(), subscribeEvent: vi.fn() } as unknown as HydraClient}
          vault={{ isUnlocked: () => true, signWriteEnvelope: vi.fn() } as unknown as VaultKeyManager}
          machineId="m1"
          workroom={emptyWsRoom}
          availableCoworkers={[]}
          onInspectMember={vi.fn()}
          onOpenSettings={vi.fn()}
          onRequestDeleteWorkroom={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(activeHtml).toContain('data-testid="right-rail-manage-workspaces-btn"');
    expect(activeHtml).toContain("+ Bind");
    expect(activeHtml).toContain('data-testid="right-rail-settings-btn"');
    expect(activeHtml).toContain('data-testid="right-rail-archive-btn"');

    resetHooks();
    const archivedRailHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <WorkroomRightRail
          client={{ rpc: vi.fn(), subscribeEvent: vi.fn() } as unknown as HydraClient}
          vault={{ isUnlocked: () => true, signWriteEnvelope: vi.fn() } as unknown as VaultKeyManager}
          machineId="m1"
          workroom={archivedRoom}
          availableCoworkers={[]}
          onInspectMember={vi.fn()}
          onOpenSettings={vi.fn()}
          onRequestDeleteWorkroom={vi.fn()}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(archivedRailHtml).not.toContain('data-testid="right-rail-manage-workspaces-btn"');
    expect(archivedRailHtml).toContain('data-testid="right-rail-unarchive-btn"');
    expect(archivedRailHtml).toContain('data-testid="right-rail-delete-btn"');

    resetHooks();
    const bannerHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <RoomFeedBanners
          workroom={archivedRoom}
          showActionBanner={false}
          isArchived={true}
          writesDisabled={false}
          bannerBusy={null}
          bannerError=""
          t={tEn}
          onBannerAction={vi.fn()}
          onDismissBannerError={vi.fn()}
        />
      </I18nProvider>
    );
    expect(bannerHtml).toContain('data-testid="workroom-unarchive-btn"');
    expect(bannerHtml).toContain('data-testid="workroom-delete-btn"');

    // Interactive member access panel disables RW on room-RO mount and dispatches update on RW->RO.
    resetHooks();
    const room = makeRoom();
    const onUpdateMemberAccess = vi.fn().mockResolvedValue({ ok: true, sessionReset: true });
    const renderMembers = () => {
      hookState.cursor = 0;
      return WorkroomRightRailMemberList({
        workroom: room,
        unreadCountsByMember: new Map(),
        isArchived: false,
        writesDisabled: false,
        busyKey: null,
        onInspectMember: vi.fn(),
        onRequestConfirm: vi.fn(),
        onSetLead: vi.fn(),
        onUpdateMemberAccess,
        locale: "en",
        t: tEn,
      });
    };

    let mTree = renderMembers();
    const toggleBtn = findElement(
      mTree,
      (el) => el.props["data-testid"] === "member-access-toggle-swarm"
    );
    expect(toggleBtn).not.toBeNull();
    (toggleBtn?.props.onClick as () => void)();
    mTree = renderMembers();

    const roRoomRwBtn = findElement(
      mTree,
      (el) => el.props["data-testid"] === "member-access-swarm-ws-ro-rw"
    );
    expect(roRoomRwBtn?.props.disabled).toBe(true);

    const rwRoomRoBtn = findElement(
      mTree,
      (el) => el.props["data-testid"] === "member-access-swarm-ws-rw-ro"
    );
    (rwRoomRoBtn?.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));

    expect(onUpdateMemberAccess).toHaveBeenCalledWith("swarm", {
      "ws-rw": "ro",
      "ws-ro": "ro",
    });
    expect(ActionUpdateWorkroomMemberAccess).toBe("update_workroom_member_access");

    // Verify reset notice shows for room 1, then switching workroom.id clears both expanded panel and reset notice [M1].
    mTree = renderMembers();
    expect(
      findElement(mTree, (el) => el.props["data-testid"] === "member-access-panel-swarm")
    ).not.toBeNull();
    expect(
      findElement(mTree, (el) => el.props["data-testid"] === "member-access-reset-notice-swarm")
    ).not.toBeNull();

    const room2 = makeRoom({
      id: "rm-life-2",
      members: [makeMember({ room_id: "rm-life-2", coworker_id: "swarm" })],
    });
    hookState.cursor = 0;
    WorkroomRightRailMemberList({
      workroom: room2,
      unreadCountsByMember: new Map(),
      isArchived: false,
      writesDisabled: false,
      busyKey: null,
      onInspectMember: vi.fn(),
      onRequestConfirm: vi.fn(),
      onSetLead: vi.fn(),
      onUpdateMemberAccess,
      locale: "en",
      t: tEn,
    });
    hookState.cursor = 0;
    const room2Tree = WorkroomRightRailMemberList({
      workroom: room2,
      unreadCountsByMember: new Map(),
      isArchived: false,
      writesDisabled: false,
      busyKey: null,
      onInspectMember: vi.fn(),
      onRequestConfirm: vi.fn(),
      onSetLead: vi.fn(),
      onUpdateMemberAccess,
      locale: "en",
      t: tEn,
    });
    expect(
      findElement(room2Tree, (el) => el.props["data-testid"] === "member-access-panel-swarm")
    ).toBeNull();
    expect(
      findElement(room2Tree, (el) => el.props["data-testid"] === "member-access-reset-notice-swarm")
    ).toBeNull();

    const wsNoticeMsg: WorkroomMessage = {
      id: 77,
      room_id: "rm-life-1",
      sender_type: "system",
      sender_id: "system",
      recipients: [],
      kind: "system_notice",
      body_md: "",
      meta: { roster_event_kind: "workspaces_updated" },
      created_at: 1700000555,
    };
    expect(isRosterSystemNoticeMessage(wsNoticeMsg)).toBe(true);
    expect(formatRosterEventCopy(wsNoticeMsg, tEn).headline).toBe("Updated mounted workspaces");
    expect(formatRosterEventCopy(wsNoticeMsg, tZh).headline).toBe("已更新挂载工作区");
  });
});
