import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, VaultKeyManager, WorkroomMember, WorkroomSummary } from "@hydra/protocol";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import { ConfirmActionModal, type ConfirmActionModalProps } from "./ConfirmActionModal.js";
import { WorkroomStageHeader } from "./coworkers/WorkroomStageHeader.js";
import { WorkroomRightRail } from "./coworkers/WorkroomRightRail.js";
import { WorkroomRightRailInvitePanel } from "./coworkers/WorkroomRightRailInvitePanel.js";
import { WorkroomRightRailOrgTree } from "./coworkers/WorkroomRightRailOrgTree.js";
import { WorkroomRightRailMemberList } from "./coworkers/WorkroomRightRailMemberList.js";
import { WorkroomRightRailLinkedGroups } from "./coworkers/WorkroomRightRailLinkedGroups.js";
import { WorkroomRightRailWorkspaces } from "./coworkers/WorkroomRightRailWorkspaces.js";
import { WorkroomMemberView } from "./coworkers/WorkroomMemberView.js";

const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
  tabVisible: true,
  idSeq: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = harness.cursor++;
    if (idx >= harness.slots.length) {
      harness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      harness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(harness.slots[idx])
          : next;
    };
    return [harness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    const idx = harness.cursor++;
    if (idx >= harness.slots.length) {
      harness.slots.push({ current: init });
    }
    return harness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = harness.cursor++;
    const prev = harness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      harness.slots[idx] = { val: fn(), deps };
    }
    return (harness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = harness.cursor++;
    const prev = harness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      harness.slots[idx] = { fn, deps };
    }
    return (harness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    harness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useId = (() => {
    const idx = harness.cursor++;
    if (idx >= harness.slots.length) {
      harness.slots.push(`:r${++harness.idSeq}:`);
    }
    return harness.slots[idx] as string;
  }) as unknown as typeof actual.useId;
  const useContext = ((ctx: unknown) => {
    if (ctx === TabVisibilityContext) {
      return harness.tabVisible;
    }
    return (ctx as { _currentValue?: unknown })?._currentValue;
  }) as unknown as typeof actual.useContext;
  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useCallback,
      useEffect,
      useLayoutEffect: useEffect,
      useId,
      useContext,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
    useId,
    useContext,
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHarness<T>(fn: () => T): T {
  harness.cursor = 0;
  harness.effects = [];
  const res = fn();
  harness.effects.forEach((eff, idx) => {
    if (depsChanged(harness.prevDeps[idx], eff.deps)) {
      harness.cleanups[idx]?.();
      const cleanup = eff.fn();
      harness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      harness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function resetHarness() {
  for (const cleanup of harness.cleanups) {
    cleanup?.();
  }
  harness.slots = [];
  harness.cursor = 0;
  harness.effects = [];
  harness.prevDeps = [];
  harness.cleanups = [];
  harness.tabVisible = true;
}

const STATELESS_RIGHT_RAIL_SUBPANELS = new Set<unknown>([
  WorkroomRightRailInvitePanel,
  WorkroomRightRailOrgTree,
  WorkroomRightRailMemberList,
  WorkroomRightRailLinkedGroups,
  WorkroomRightRailWorkspaces,
]);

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
    if (typeof el.type === "function" && STATELESS_RIGHT_RAIL_SUBPANELS.has(el.type)) {
      return findElement(
        (el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props),
        predicate
      );
    }
    return findElement(el.props.children as React.ReactNode, predicate);
  }
  return null;
}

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
    joined_at: 1000,
    last_active_at: 1000,
    ...over,
  };
}

function makeWorkroom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Release Room",
    status: "active",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [
      makeMember({ coworker_id: "swarm", display_name: "Swarm", status: "running" }),
      makeMember({ coworker_id: "aegis", display_name: "Aegis", status: "idle" }),
    ],
    message_count: 1,
    created_at: 1000,
    updated_at: 1000,
    ...over,
  };
}

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConfirmActionModal", () => {
  it("renders null when closed and exposes accessible dialog + tone + testids when open", () => {
    const baseProps: ConfirmActionModalProps = {
      open: false,
      title: "Archive?",
      description: "Will become read-only.",
      confirmLabel: "Archive",
      tone: "danger",
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    };
    expect(renderHarness(() => ConfirmActionModal(baseProps))).toBeNull();

    const tree = renderHarness(() => ConfirmActionModal({ ...baseProps, open: true }));
    const dialog = findElement(
      tree,
      (el) => el.props["data-testid"] === "confirm-action-dialog"
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.props.role).toBe("dialog");
    expect(dialog?.props["aria-modal"]).toBe("true");
    expect(dialog?.props["data-tone"]).toBe("danger");
    expect(typeof dialog?.props["aria-labelledby"]).toBe("string");
    expect(typeof dialog?.props["aria-describedby"]).toBe("string");
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "confirm-action-cancel-btn")
    ).not.toBeNull();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "confirm-action-confirm-btn")
    ).not.toBeNull();
  });

  it("handles Cancel, backdrop click, Escape (only when tab visible), and double-click guard", () => {
    const keyListeners: Array<(ev: KeyboardEvent) => void> = [];
    vi.stubGlobal("window", {
      addEventListener: vi.fn((type: string, cb: (ev: KeyboardEvent) => void) => {
        if (type === "keydown") keyListeners.push(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: (ev: KeyboardEvent) => void) => {
        if (type === "keydown") {
          const i = keyListeners.indexOf(cb);
          if (i >= 0) keyListeners.splice(i, 1);
        }
      }),
    });

    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const props: ConfirmActionModalProps = {
      open: true,
      title: "Force reset?",
      description: "Immediate kill.",
      confirmLabel: "Force Reset",
      tone: "danger",
      onConfirm,
      onCancel,
    };

    const tree = renderHarness(() => ConfirmActionModal(props));
    // Cancel click -> onCancel once, 0 onConfirm
    const cancelBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "confirm-action-cancel-btn"
    )!;
    (cancelBtn.props.onClick as () => void)();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    // Backdrop click -> onCancel
    const backdrop = findElement(
      tree,
      (el) => el.props["data-testid"] === "confirm-action-backdrop"
    )!;
    const sameNode = {};
    (backdrop.props.onClick as (e: unknown) => void)({ target: sameNode, currentTarget: sameNode });
    expect(onCancel).toHaveBeenCalledTimes(2);

    // Escape when visible -> calls stopPropagation() and onCancel
    const stopPropagation = vi.fn();
    const preventDefault = vi.fn();
    expect(keyListeners).toHaveLength(1);
    keyListeners[0]!({
      key: "Escape",
      stopPropagation,
      preventDefault,
    } as unknown as KeyboardEvent);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(3);

    // Confirm double-click -> synchronously guarded to strictly 1 invocation!
    const confirmBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "confirm-action-confirm-btn"
    )!;
    (confirmBtn.props.onClick as () => void)();
    (confirmBtn.props.onClick as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Hidden keep-alive tab MUST NOT handle Escape
    harness.tabVisible = false;
    renderHarness(() => ConfirmActionModal(props));
    expect(keyListeners).toHaveLength(0);
  });
});

describe("Workroom confirmation wiring, stale-target cleanup & Vault unlock ordering", () => {
  it("opens ConfirmActionModal with 0 RPC/Vault calls, executes on confirm, and auto-closes on room/visibility/readonly/archived change", () => {
    const onRunLifecycleAction = vi.fn(async () => true);
    const onRequestUnlock = vi.fn();
    const mockClient = { rpc: vi.fn() } as unknown as HydraClient;
    const lockedVault = { isUnlocked: () => false } as unknown as VaultKeyManager;

    const baseProps = {
      client: mockClient,
      vault: lockedVault,
      machineId: "m1",
      workroom: makeWorkroom(),
      perspective: "feed" as const,
      inspectedMember: null,
      writesDisabled: false,
      roomActionBusy: null,
      roomActionErr: "",
      onSelectFeed: vi.fn(),
      onSelectMemberView: vi.fn(),
      onOpenMobileRightRail: vi.fn(),
      onRunLifecycleAction,
      onWorkroomUpdated: vi.fn(),
      onRoomActionErr: vi.fn(),
      onRequestUnlock,
    };

    // 1. Click Refresh All -> opens ConfirmActionModal with 0 RPC & 0 Vault unlock calls
    let tree = renderHarness(() => WorkroomStageHeader(baseProps));
    const refreshBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-refresh-all-btn"
    )!;
    (refreshBtn.props.onClick as () => void)();

    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    let modal = findElement(tree, (el) => el.type === ConfirmActionModal);
    expect(modal).not.toBeNull();
    expect(modal?.props.open).toBe(true);
    expect(modal?.props.tone).toBe("warning");
    expect(onRunLifecycleAction).not.toHaveBeenCalled();
    expect(onRequestUnlock).not.toHaveBeenCalled();

    // 2. Switching workroom.id auto-closes pending confirm without triggering action!
    renderHarness(() =>
      WorkroomStageHeader({ ...baseProps, workroom: makeWorkroom({ id: "rm-2", title: "Room 2" }) })
    );
    tree = renderHarness(() =>
      WorkroomStageHeader({ ...baseProps, workroom: makeWorkroom({ id: "rm-2", title: "Room 2" }) })
    );
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();
    expect(onRunLifecycleAction).not.toHaveBeenCalled();

    // 3. Re-open Archive -> hidden tab (isTabVisible=false) auto-closes it!
    const archiveBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-header-archive-btn"
    )!;
    (archiveBtn.props.onClick as () => void)();
    tree = renderHarness(() =>
      WorkroomStageHeader({ ...baseProps, workroom: makeWorkroom({ id: "rm-2", title: "Room 2" }) })
    );
    modal = findElement(tree, (el) => el.type === ConfirmActionModal);
    expect(modal?.props.tone).toBe("danger");

    harness.tabVisible = false;
    renderHarness(() =>
      WorkroomStageHeader({ ...baseProps, workroom: makeWorkroom({ id: "rm-2", title: "Room 2" }) })
    );
    tree = renderHarness(() =>
      WorkroomStageHeader({ ...baseProps, workroom: makeWorkroom({ id: "rm-2", title: "Room 2" }) })
    );
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();

    // 4. Restore visibility -> click Pause -> writesDisabled=true auto-closes; restore -> Confirm closes modal & fires action once!
    harness.tabVisible = true;
    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    const pauseBtn = findElement(tree, (el) => el.props["data-testid"] === "workroom-pause-btn")!;
    (pauseBtn.props.onClick as () => void)();
    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).not.toBeNull();

    renderHarness(() => WorkroomStageHeader({ ...baseProps, writesDisabled: true }));
    tree = renderHarness(() => WorkroomStageHeader({ ...baseProps, writesDisabled: true }));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();

    // Confirm triggers action once and synchronously closes ConfirmActionModal first
    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    (findElement(tree, (el) => el.props["data-testid"] === "workroom-pause-btn")!.props
      .onClick as () => void)();
    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    modal = findElement(tree, (el) => el.type === ConfirmActionModal)!;
    (modal.props.onConfirm as () => void)();
    tree = renderHarness(() => WorkroomStageHeader(baseProps));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();
    expect(onRunLifecycleAction).toHaveBeenCalledTimes(1);
    expect(onRunLifecycleAction).toHaveBeenCalledWith("pause", "pause_workroom", {
      room_id: "rm-1",
    });
  });

  it("defers VaultUnlockModal until after ConfirmActionModal is confirmed in WorkroomRightRail and clears Abort confirm when member stops running", async () => {
    const rpc = vi.fn();
    const onRequestUnlock = vi.fn();
    const mockClient = { rpc } as unknown as HydraClient;
    const lockedVault = { isUnlocked: () => false } as unknown as VaultKeyManager;

    const RightRailFn = (WorkroomRightRail as unknown as { type: Function }).type;
    const baseProps = {
      client: mockClient,
      vault: lockedVault,
      machineId: "m1",
      workroom: makeWorkroom(),
      availableCoworkers: [],
      onInspectMember: vi.fn(),
      writesDisabled: false,
      onRequestUnlock,
    };

    // 1. Click Force Reset while Vault is locked -> shows ConfirmActionModal first (0 unlock, 0 rpc)
    let tree = renderHarness(() => RightRailFn(baseProps));
    const forceBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "right-rail-force-reset-swarm"
    )!;
    (forceBtn.props.onClick as () => void)();

    tree = renderHarness(() => RightRailFn(baseProps));
    let modal = findElement(tree, (el) => el.type === ConfirmActionModal);
    expect(modal).not.toBeNull();
    expect(modal?.props.tone).toBe("danger");
    expect(onRequestUnlock).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();

    // 2. Confirm -> ConfirmActionModal closes synchronously AND ONLY THEN VaultUnlockModal triggers!
    (modal!.props.onConfirm as () => void)();
    await Promise.resolve();
    tree = renderHarness(() => RightRailFn(baseProps));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();

    // 3. Open Abort confirm on running @swarm -> member transitions to idle -> confirm auto-closes!
    const abortBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "right-rail-abort-swarm"
    )!;
    (abortBtn.props.onClick as () => void)();
    tree = renderHarness(() => RightRailFn(baseProps));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)?.props.tone).toBe("danger");

    const idleRoom = makeWorkroom({
      members: [
        makeMember({ coworker_id: "swarm", display_name: "Swarm", status: "idle" }),
        makeMember({ coworker_id: "aegis", display_name: "Aegis", status: "idle" }),
      ],
    });
    renderHarness(() => RightRailFn({ ...baseProps, workroom: idleRoom }));
    tree = renderHarness(() => RightRailFn({ ...baseProps, workroom: idleRoom }));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();
  });

  it("auto-closes WorkroomMemberView pending confirm when room becomes archived", () => {
    const onRunLifecycleAction = vi.fn(async () => true);
    const room = makeWorkroom();
    const baseProps = {
      client: { rpc: vi.fn() } as unknown as HydraClient,
      vault: { isUnlocked: () => true } as unknown as VaultKeyManager,
      activeMachine: null,
      activeMachineId: "m1",
      isOnline: true,
      isReadOnly: false,
      writesDisabled: false,
      workroom: room,
      inspectedMember: room.members[0]!,
      roomActionBusy: null,
      syncGeneration: 0,
      onBackToFeed: vi.fn(),
      onSelectMemberId: vi.fn(),
      onRunLifecycleAction,
      onMessagePosted: vi.fn(),
      onReloadWorkroom: vi.fn(),
      onRoomActionErr: vi.fn(),
      onOpenFileLink: vi.fn(),
      onBrowseWorkspaceMount: vi.fn(),
      onOpenWorkspaceMountDiff: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = renderHarness(() => WorkroomMemberView(baseProps));
    const abortBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "member-view-abort-btn"
    )!;
    (abortBtn.props.onClick as () => void)();
    tree = renderHarness(() => WorkroomMemberView(baseProps));
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)?.props.tone).toBe("danger");

    renderHarness(() =>
      WorkroomMemberView({ ...baseProps, workroom: makeWorkroom({ status: "archived" }) })
    );
    tree = renderHarness(() =>
      WorkroomMemberView({ ...baseProps, workroom: makeWorkroom({ status: "archived" }) })
    );
    expect(findElement(tree, (el) => el.type === ConfirmActionModal)).toBeNull();
    expect(onRunLifecycleAction).not.toHaveBeenCalled();
  });
});
