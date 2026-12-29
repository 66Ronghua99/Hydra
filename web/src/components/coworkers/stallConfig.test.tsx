import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateWorkroom,
  ActionUpdateWorkroom,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WorkroomSummary,
} from "@hydra/protocol";
import {
  DEFAULT_STALL_HARD_MIN,
  DEFAULT_STALL_WARN_MIN,
  parseAndValidateStallMinutes,
  secondsToStallMinutes,
} from "./stallConfig.js";
import { NewWorkroomModal } from "./NewWorkroomModal.js";
import { WorkroomStageHeader } from "./WorkroomStageHeader.js";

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
  return {
    ...actual,
    default: { ...actual, useState, useMemo, useEffect },
    useState,
    useMemo,
    useEffect,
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

function makeTrustedCoworker(id = "zerg"): CoworkerSummary {
  return {
    id,
    scope_root: "",
    name: "Zerg",
    title: "Engineer",
    runtime: { cli: "agy" },
    permissions: { cli_permission: "workspace-write" },
    trust_status: "trusted",
    config_hash: "hash-1",
    updated_at: 1700000000,
  };
}

function makeWorkroom(over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-stall-1",
    title: "Stall Settings Room",
    goal: "Test stall limits",
    status: "active",
    lead_coworker_id: "zerg",
    workspaces: [],
    max_autonomous_turns: 40,
    soft_escalate_turns: 10,
    turn_stall_warn_sec: 600,
    turn_stall_hard_sec: 3600,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [],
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

describe("stallConfig pure validation & formatting", () => {
  it("accepts valid integer minutes including warn=0 and enforces 1..60 hard / warn < hard", () => {
    expect(parseAndValidateStallMinutes("10", "60")).toEqual({
      ok: true,
      warnSec: 600,
      hardSec: 3600,
    });
    expect(parseAndValidateStallMinutes("0", "1")).toEqual({
      ok: true,
      warnSec: 0,
      hardSec: 60,
    });
    expect(parseAndValidateStallMinutes("59", "60")).toEqual({
      ok: true,
      warnSec: 3540,
      hardSec: 3600,
    });

    // Reject invalid hard values (including >60, 0, negative, decimal, non-digits)
    for (const badHard of ["61", "0", "-5", "10.5", "", "abc", "1e1"]) {
      expect(parseAndValidateStallMinutes("5", badHard)).toEqual({
        ok: false,
        errorKey: "workroom.settings.errStallHardRange",
      });
    }

    // Reject invalid warn values (warn >= hard, negative, decimal, non-digits)
    for (const [w, h] of [
      ["60", "60"],
      ["30", "30"],
      ["35", "30"],
      ["-1", "60"],
      ["5.5", "60"],
      ["", "60"],
      ["abc", "60"],
    ]) {
      expect(parseAndValidateStallMinutes(w!, h!)).toEqual({
        ok: false,
        errorKey: "workroom.settings.errStallWarnRange",
      });
    }

    expect(secondsToStallMinutes(undefined, DEFAULT_STALL_WARN_MIN)).toBe("10");
    expect(secondsToStallMinutes(undefined, DEFAULT_STALL_HARD_MIN)).toBe("60");
    expect(secondsToStallMinutes(0, DEFAULT_STALL_WARN_MIN)).toBe("0");
    expect(secondsToStallMinutes(1800, DEFAULT_STALL_HARD_MIN)).toBe("30");
  });
});

describe("NewWorkroomModal & WorkroomStageHeader stall inputs", () => {
  it("NewWorkroomModal defaults to 10/60, blocks invalid values (61 or warn>=hard), and emits exact seconds on valid submit", async () => {
    const rpc = vi.fn().mockResolvedValue({
      type: "rpc_response",
      payload: { ok: true, workroom: makeWorkroom({ turn_stall_warn_sec: 0, turn_stall_hard_sec: 1800 }) },
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, _a, payload) => ({
      req_id: "r1",
      machine_id: "m1",
      action: ActionCreateWorkroom,
      issued_at: 1,
      nonce: "n1",
      payload,
      owner_sig: "sig",
    }));
    const client = { rpc } as unknown as HydraClient;
    const vault = {
      isUnlocked: () => true,
      signWriteEnvelope,
    } as unknown as VaultKeyManager;

    const renderModal = () => {
      hookState.cursor = 0;
      return NewWorkroomModal({
        client,
        vault,
        machineId: "m1",
        coworkers: [makeTrustedCoworker("zerg")],
        initialMemberIds: ["zerg"],
        onClose: vi.fn(),
        onCreated: vi.fn(),
        onRequestUnlock: vi.fn(),
      });
    };

    let tree = renderModal();
    const warnInput = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-warn-min");
    const hardInput = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-hard-min");
    expect(warnInput?.props.value).toBe("10");
    expect(hardInput?.props.value).toBe("60");

    // Set title first.
    const titleInput = findElement(
      tree,
      (el) =>
        el.type === "input" &&
        el.props.type === "text" &&
        typeof el.props.placeholder === "string" &&
        el.props.placeholder.includes("Q2 Release Readiness")
    );
    (titleInput?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "My Build Room" },
    });

    // Try hard = 61 -> blocked, 0 RPC calls, inline error displayed.
    tree = renderModal();
    const hardEl1 = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-hard-min");
    (hardEl1?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "61" },
    });
    tree = renderModal();
    const createBtn1 = findElement(
      tree,
      (el) => el.type === "button" && extractText(el).includes("Create Workroom")
    );
    await (createBtn1?.props.onClick as () => Promise<void>)();
    expect(signWriteEnvelope).not.toHaveBeenCalled();
    tree = renderModal();
    expect(extractText(tree)).toContain("1 and 60 minutes");

    // Try warn = 30, hard = 30 -> blocked, 0 RPC calls.
    const warnEl2 = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-warn-min");
    const hardEl2 = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-hard-min");
    (warnEl2?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "30" } });
    (hardEl2?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "30" } });
    tree = renderModal();
    const createBtn2 = findElement(
      tree,
      (el) => el.type === "button" && extractText(el).includes("Create Workroom")
    );
    await (createBtn2?.props.onClick as () => Promise<void>)();
    expect(signWriteEnvelope).not.toHaveBeenCalled();

    // Valid submit: warn = 0 (off), hard = 30 -> signed payload has turn_stall_warn_sec: 0, turn_stall_hard_sec: 1800.
    tree = renderModal();
    const warnEl3 = findElement(tree, (el) => el.props["data-testid"] === "new-workroom-stall-warn-min");
    (warnEl3?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "0" } });
    tree = renderModal();
    const createBtn3 = findElement(
      tree,
      (el) => el.type === "button" && extractText(el).includes("Create Workroom")
    );
    await (createBtn3?.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));
    expect(signWriteEnvelope).toHaveBeenCalledTimes(1);
    const signedPayload = signWriteEnvelope.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(signedPayload.turn_stall_warn_sec).toBe(0);
    expect(signedPayload.turn_stall_hard_sec).toBe(1800);
  });

  it("WorkroomStageHeader echoes stored minutes, blocks invalid inputs, and sends signed update_workroom seconds", async () => {
    resetHooks();
    const rpc = vi.fn().mockResolvedValue({
      type: "rpc_response",
      payload: {
        ok: true,
        workroom: makeWorkroom({ turn_stall_warn_sec: 0, turn_stall_hard_sec: 2700 }),
      },
    });
    const signWriteEnvelope = vi.fn().mockImplementation(async (_m, _a, payload) => ({
      req_id: "r2",
      machine_id: "m1",
      action: ActionUpdateWorkroom,
      issued_at: 2,
      nonce: "n2",
      payload,
      owner_sig: "sig",
    }));
    const onRoomActionErr = vi.fn();
    const onWorkroomUpdated = vi.fn();

    const room = makeWorkroom({ turn_stall_warn_sec: 300, turn_stall_hard_sec: 1800 });
    const renderHeader = () => {
      hookState.cursor = 0;
      return WorkroomStageHeader({
        client: { rpc } as unknown as HydraClient,
        vault: { isUnlocked: () => true, signWriteEnvelope } as unknown as VaultKeyManager,
        machineId: "m1",
        workroom: room,
        perspective: "feed",
        inspectedMember: null,
        writesDisabled: false,
        roomActionBusy: null,
        roomActionErr: "",
        onSelectFeed: vi.fn(),
        onSelectMemberView: vi.fn(),
        onOpenMobileRightRail: vi.fn(),
        onRunLifecycleAction: vi.fn().mockResolvedValue(true),
        onWorkroomUpdated,
        onRoomActionErr,
        onRequestUnlock: vi.fn(),
        initialSettingsOpen: true,
      });
    };

    let tree = renderHeader();
    const warnInput = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-stall-warn-min"
    );
    const hardInput = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-stall-hard-min"
    );
    expect(warnInput?.props.value).toBe("5");
    expect(hardInput?.props.value).toBe("30");

    // Enter invalid decimal 10.5 -> blocked, onRoomActionErr called, 0 signed RPCs.
    (warnInput?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "10.5" },
    });
    tree = renderHeader();
    const form1 = findElement(tree, (el) => el.type === "form");
    await (form1?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: vi.fn(),
    });
    expect(signWriteEnvelope).not.toHaveBeenCalled();
    expect(onRoomActionErr).toHaveBeenCalledWith(expect.stringContaining("Silent warning"));

    // Valid edit: warn = 0, hard = 45 -> sends turn_stall_warn_sec: 0, turn_stall_hard_sec: 2700.
    tree = renderHeader();
    const warnEl = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-stall-warn-min"
    );
    const hardEl = findElement(
      tree,
      (el) => el.props["data-testid"] === "workroom-settings-stall-hard-min"
    );
    (warnEl?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "0" } });
    (hardEl?.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: "45" } });
    tree = renderHeader();
    const form2 = findElement(tree, (el) => el.type === "form");
    await (form2?.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(signWriteEnvelope).toHaveBeenCalledTimes(1);
    const signedPayload = signWriteEnvelope.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(signedPayload.turn_stall_warn_sec).toBe(0);
    expect(signedPayload.turn_stall_hard_sec).toBe(2700);
    expect(onWorkroomUpdated).toHaveBeenCalledTimes(1);
  });
});
