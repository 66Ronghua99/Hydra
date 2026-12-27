import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionAbortWorkroomMember,
  ActionImportGroupToWorkroom,
  ActionInviteWorkroomMember,
  ActionPauseWorkroom,
  ActionRefreshWorkroomAll,
  ActionRefreshWorkroomMember,
  ActionRemoveWorkroomMember,
  ActionUpdateWorkroomGroupLink,
  type CoworkerGroup,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomSummary,
} from "@hydra/protocol";
import { translate, type TranslateFn } from "../../i18n/index.js";
import {
  resolveRightRailConfirmSpec,
  useWorkroomRightRailActions,
  type UseWorkroomRightRailActionsParams,
} from "./useWorkroomRightRailActions.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useEffect,
    },
    useState,
    useEffect,
  };
});

function renderHook(params: UseWorkroomRightRailActionsParams) {
  let result!: ReturnType<typeof useWorkroomRightRailActions>;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    result = useWorkroomRightRailActions(params);
    for (const eff of hookState.effects) {
      if (eff.fn) {
        eff.cleanup?.();
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === "function" ? cleanup : undefined;
        eff.fn = undefined;
      }
    }
    if (!hookState.dirty) break;
  }
  return result;
}

function resetHookState() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

afterEach(() => {
  resetHookState();
});

const tEn: TranslateFn = (key, params) => translate("en", key, params);

function makeMember(over: Partial<WorkroomMember> = {}): WorkroomMember {
  return {
    room_id: "rm-1",
    coworker_id: "swarm",
    scope_root: "",
    display_name: "Swarm",
    workspace_access: {},
    session_agent_type: "agy",
    session_id: "sess-1",
    status: "running",
    consecutive_failures: 0,
    last_read_msg_id: 0,
    unread_count: 0,
    joined_at: 1700000000,
    last_active_at: 1700000000,
    ...over,
  };
}

function makeWorkroom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Release Room",
    status: "active",
    lead_coworker_id: "swarm",
    workspaces: [
      {
        id: "ws-1",
        label: "repo",
        path: "/repo",
        access: "rw",
        is_primary: true,
      },
    ],
    members: [
      makeMember({ coworker_id: "swarm", display_name: "Swarm", status: "running" }),
      makeMember({ coworker_id: "aegis", display_name: "Aegis", status: "idle" }),
    ],
    linked_groups: [
      {
        group_id: "grp-1",
        group_name: "Core Team",
        sync_mode: "manual",
        last_synced_rev: 1,
        current_rev: 1,
        out_of_sync: false,
        linked_at: 1700000000,
        updated_at: 1700000000,
      },
    ],
    max_autonomous_turns: 8,
    soft_escalate_turns: 4,
    autonomous_turns_since_owner: 1,
    needs_owner_attention: false,
    message_count: 0,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...over,
  };
}

function makeCoworker(id: string, name: string): CoworkerSummary {
  return {
    id,
    name,
    title: "Engineer",
    runtime: { cli: "agy" },
    permissions: { cli_permission: "default" },
    scope_root: "",
    trust_status: "trusted",
    config_hash: `hash-${id}`,
    updated_at: 1700000000,
  };
}

function makeGroup(id: string, name: string): CoworkerGroup {
  return {
    id,
    name,
    default_lead_id: "swarm",
    revision: 1,
    members: [{ coworker_id: "swarm", default_access: "rw", sort_order: 0 }],
    created_at: 1700000000,
    updated_at: 1700000000,
  };
}

function makeVault(unlocked: boolean): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(async (_machineId: string, _action: string, payload: unknown) => ({
      nonce: "n-1",
      timestamp: 1700000000,
      signature: "sig-1",
      payload,
    })),
  } as unknown as VaultKeyManager;
}

describe("resolveRightRailConfirmSpec", () => {
  it("resolves localized title, description, confirmLabel, and severity tone for every confirm kind", () => {
    const refreshAll = resolveRightRailConfirmSpec(
      { kind: "refresh_all" },
      "Release Room",
      tEn
    );
    expect(refreshAll.tone).toBe("warning");
    expect(refreshAll.title).toContain("Release Room");

    const pause = resolveRightRailConfirmSpec(
      { kind: "pause" },
      "Release Room",
      tEn
    );
    expect(pause.tone).toBe("warning");
    expect(pause.title).toContain("Release Room");

    const refreshMember = resolveRightRailConfirmSpec(
      { kind: "refresh_member", memberId: "swarm", memberName: "Swarm" },
      "Release Room",
      tEn
    );
    expect(refreshMember.tone).toBe("warning");
    expect(refreshMember.title).toContain("Swarm");

    const forceReset = resolveRightRailConfirmSpec(
      { kind: "force_reset", memberId: "swarm", memberName: "Swarm" },
      "Release Room",
      tEn
    );
    expect(forceReset.tone).toBe("danger");

    const abortMember = resolveRightRailConfirmSpec(
      { kind: "abort_member", memberId: "swarm", memberName: "Swarm" },
      "Release Room",
      tEn
    );
    expect(abortMember.tone).toBe("danger");

    const removeMember = resolveRightRailConfirmSpec(
      { kind: "remove_member", memberId: "aegis", memberName: "Aegis" },
      "Release Room",
      tEn
    );
    expect(removeMember.tone).toBe("danger");
    expect(removeMember.title).toContain("Aegis");

    const unbindGroup = resolveRightRailConfirmSpec(
      { kind: "unbind_group", groupId: "grp-1", groupName: "Core Team" },
      "Release Room",
      tEn
    );
    expect(unbindGroup.tone).toBe("warning");
    expect(unbindGroup.title).toContain("Core Team");
  });
});

describe("useWorkroomRightRailActions", () => {
  it("auto-closes stale confirms for unbind_group, abort_member, remove_member, pause, and refresh_all", () => {
    const baseParams: UseWorkroomRightRailActionsParams = {
      client: { rpc: vi.fn() } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m1",
      workroom: makeWorkroom(),
      invitable: [],
      importableGroups: [],
      isTabVisible: true,
      writesDisabled: false,
      onRequestUnlock: vi.fn(),
      t: tEn,
    };

    // 1. unbind_group closes when linked_groups no longer contains groupId
    let state = renderHook(baseParams);
    state.setPendingConfirm({
      kind: "unbind_group",
      groupId: "grp-1",
      groupName: "Core Team",
    });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("unbind_group");

    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({ linked_groups: [] }),
    });
    expect(state.pendingConfirm).toBeNull();

    // 2. abort_member closes when target member stops running
    state.setPendingConfirm({
      kind: "abort_member",
      memberId: "swarm",
      memberName: "Swarm",
    });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("abort_member");

    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({
        members: [
          makeMember({ coworker_id: "swarm", status: "idle" }),
          makeMember({ coworker_id: "aegis", status: "idle" }),
        ],
      }),
    });
    expect(state.pendingConfirm).toBeNull();

    // 3. remove_member closes when room drops to <= 1 member
    state.setPendingConfirm({
      kind: "remove_member",
      memberId: "swarm",
      memberName: "Swarm",
    });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("remove_member");

    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({
        members: [makeMember({ coworker_id: "swarm", status: "idle" })],
      }),
    });
    expect(state.pendingConfirm).toBeNull();

    // 4. pause closes when room becomes paused
    state.setPendingConfirm({ kind: "pause" });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("pause");

    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({ status: "paused" }),
    });
    expect(state.pendingConfirm).toBeNull();

    // 5. refresh_all closes when members become empty
    state.setPendingConfirm({ kind: "refresh_all" });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("refresh_all");

    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({ members: [] }),
    });
    expect(state.pendingConfirm).toBeNull();
  });

  it("auto-closes pendingConfirm when tab hides, room archives, or writes become disabled", () => {
    const baseParams: UseWorkroomRightRailActionsParams = {
      client: { rpc: vi.fn() } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m1",
      workroom: makeWorkroom(),
      invitable: [],
      importableGroups: [],
      isTabVisible: true,
      writesDisabled: false,
      onRequestUnlock: vi.fn(),
      t: tEn,
    };

    let state = renderHook(baseParams);
    state.setPendingConfirm({ kind: "pause" });
    state = renderHook(baseParams);
    expect(state.pendingConfirm?.kind).toBe("pause");

    state = renderHook({ ...baseParams, isTabVisible: false });
    expect(state.pendingConfirm).toBeNull();

    state = renderHook(baseParams);
    state.setPendingConfirm({ kind: "pause" });
    state = renderHook(baseParams);
    state = renderHook({ ...baseParams, writesDisabled: true });
    expect(state.pendingConfirm).toBeNull();

    state = renderHook(baseParams);
    state.setPendingConfirm({ kind: "pause" });
    state = renderHook(baseParams);
    state = renderHook({
      ...baseParams,
      workroom: makeWorkroom({ status: "archived" }),
    });
    expect(state.pendingConfirm).toBeNull();
  });

  it("defers Vault unlock until confirmation executes and clears pendingConfirm synchronously", async () => {
    const rpc = vi.fn();
    const onRequestUnlock = vi.fn();
    const params: UseWorkroomRightRailActionsParams = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(false),
      machineId: "m1",
      workroom: makeWorkroom(),
      invitable: [],
      importableGroups: [],
      isTabVisible: true,
      writesDisabled: false,
      onRequestUnlock,
      t: tEn,
    };

    let state = renderHook(params);
    state.setPendingConfirm({
      kind: "force_reset",
      memberId: "swarm",
      memberName: "Swarm",
    });
    state = renderHook(params);
    expect(state.pendingConfirmSpec?.tone).toBe("danger");
    expect(onRequestUnlock).not.toHaveBeenCalled();

    state.handleConfirmPending();
    state = renderHook(params);
    expect(state.pendingConfirm).toBeNull();
    await Promise.resolve();
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("dispatches signed RPC actions on confirmation when Vault is unlocked", async () => {
    const updatedRoom = makeWorkroom({ status: "paused" });
    const rpc = vi.fn(
      async (_machineId: string, _action: string, _payload: unknown) => ({
        ok: true,
        payload: { workroom: updatedRoom },
      })
    );
    const onWorkroomUpdated = vi.fn();
    const params: UseWorkroomRightRailActionsParams = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m1",
      workroom: makeWorkroom(),
      invitable: [],
      importableGroups: [],
      isTabVisible: true,
      writesDisabled: false,
      onWorkroomUpdated,
      onRequestUnlock: vi.fn(),
      t: tEn,
    };

    const cases: Array<{
      confirm: NonNullable<ReturnType<typeof useWorkroomRightRailActions>["pendingConfirm"]>;
      expectedAction: string;
    }> = [
      { confirm: { kind: "refresh_all" }, expectedAction: ActionRefreshWorkroomAll },
      { confirm: { kind: "pause" }, expectedAction: ActionPauseWorkroom },
      {
        confirm: { kind: "refresh_member", memberId: "swarm", memberName: "Swarm" },
        expectedAction: ActionRefreshWorkroomMember,
      },
      {
        confirm: { kind: "force_reset", memberId: "swarm", memberName: "Swarm" },
        expectedAction: ActionRefreshWorkroomMember,
      },
      {
        confirm: { kind: "abort_member", memberId: "swarm", memberName: "Swarm" },
        expectedAction: ActionAbortWorkroomMember,
      },
      {
        confirm: { kind: "remove_member", memberId: "aegis", memberName: "Aegis" },
        expectedAction: ActionRemoveWorkroomMember,
      },
      {
        confirm: { kind: "unbind_group", groupId: "grp-1", groupName: "Core Team" },
        expectedAction: ActionUpdateWorkroomGroupLink,
      },
    ];

    for (const c of cases) {
      rpc.mockClear();
      onWorkroomUpdated.mockClear();
      let state = renderHook(params);
      state.setPendingConfirm(c.confirm);
      state = renderHook(params);
      state.handleConfirmPending();
      await new Promise((r) => setTimeout(r, 0));
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.calls[0]?.[1]).toBe(c.expectedAction);
      expect(onWorkroomUpdated).toHaveBeenCalledWith(updatedRoom);
    }
  });

  it("resets invite/group-import state on workroom or machine change and after successful invite/import", async () => {
    const updatedRoom = makeWorkroom();
    const rpc = vi.fn(
      async (_machineId: string, _action: string, _payload: unknown) => ({
        ok: true,
        payload: { workroom: updatedRoom },
      })
    );
    const invitable = [makeCoworker("nova", "Nova")];
    const importableGroups = [makeGroup("grp-2", "Infra")];

    const params: UseWorkroomRightRailActionsParams = {
      client: { rpc } as unknown as HydraClient,
      vault: makeVault(true),
      machineId: "m1",
      workroom: makeWorkroom(),
      invitable,
      importableGroups,
      isTabVisible: true,
      writesDisabled: false,
      onWorkroomUpdated: vi.fn(),
      onRequestUnlock: vi.fn(),
      t: tEn,
    };

    let state = renderHook(params);
    state.setInviteOpen(true);
    state.setInviteMode("group");
    state.setInviteId("nova");
    state.setInviteGroupId("grp-2");
    state.setInviteGroupSyncMode("auto");
    state.setInviteNotifyLead(false);
    state.setPendingConfirm({ kind: "pause" });
    state = renderHook(params);
    expect(state.inviteOpen).toBe(true);
    expect(state.inviteMode).toBe("group");
    expect(state.inviteGroupSyncMode).toBe("auto");
    expect(state.inviteNotifyLead).toBe(false);

    // Switching workroom resets all form & confirm state
    state = renderHook({
      ...params,
      workroom: makeWorkroom({ id: "rm-2" }),
    });
    expect(state.inviteOpen).toBe(false);
    expect(state.inviteMode).toBe("individual");
    expect(state.inviteId).toBe("");
    expect(state.inviteGroupId).toBe("");
    expect(state.inviteGroupSyncMode).toBe("manual");
    expect(state.inviteNotifyLead).toBe(true);
    expect(state.pendingConfirm).toBeNull();

    // Successful individual invite closes panel and clears inviteId
    state.setInviteOpen(true);
    state.setInviteId("nova");
    state = renderHook({ ...params, workroom: makeWorkroom({ id: "rm-2" }) });
    await state.handleInvite();
    state = renderHook({ ...params, workroom: makeWorkroom({ id: "rm-2" }) });
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionInviteWorkroomMember,
      expect.objectContaining({
        payload: expect.objectContaining({
          room_id: "rm-2",
          coworker_id: "nova",
          workspace_access: { "ws-1": "rw" },
          notify_lead: true,
        }),
      })
    );
    expect(state.inviteOpen).toBe(false);
    expect(state.inviteId).toBe("");

    // Successful group import closes panel and clears inviteGroupId
    rpc.mockClear();
    state.setInviteOpen(true);
    state.setInviteGroupId("grp-2");
    state = renderHook({ ...params, workroom: makeWorkroom({ id: "rm-2" }) });
    await state.handleImportGroup();
    state = renderHook({ ...params, workroom: makeWorkroom({ id: "rm-2" }) });
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionImportGroupToWorkroom,
      expect.objectContaining({
        payload: expect.objectContaining({
          room_id: "rm-2",
          group_id: "grp-2",
          sync_mode: "manual",
          apply_lead: false,
          notify_lead: true,
        }),
      })
    );
    expect(state.inviteOpen).toBe(false);
    expect(state.inviteGroupId).toBe("");
  });
});
