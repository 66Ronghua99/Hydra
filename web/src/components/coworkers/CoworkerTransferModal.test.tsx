import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateCoworker,
  ActionUpdateCoworker,
  type CoworkerDetail,
  type CoworkerSummary,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { EN_COWORKERS } from "../../i18n/locales/en/coworkers.js";
import { ZH_CN_COWORKERS } from "../../i18n/locales/zh-CN/coworkers.js";
import {
  buildPortableCoworkerBundle,
  parsePortableBundleText,
} from "./coworkerTransfer.js";
import {
  CoworkerTransferModal,
  executeCoworkerTransfer,
  type TransferExecutionItemPlan,
} from "./CoworkerTransferModal.js";
import { TeamRosterPanel } from "./TeamRosterPanel.js";
import { CoworkerProfileDrawer } from "./CoworkerProfileDrawer.js";
import { CoworkerProfileTransferMenu } from "./CoworkerProfileTransferMenu.js";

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
  let useHarness = false;

  const setHarnessEnabled = (v: boolean) => {
    useHarness = v;
  };

  const useState = ((init: unknown) => {
    if (!useHarness) return actual.useState(init as never);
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

  const useRef = ((init: unknown) => {
    if (!useHarness) return actual.useRef(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!useHarness) return actual.useMemo(fn, deps ?? []);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { value: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = fn();
      hookState.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!useHarness) return actual.useEffect(fn, deps);
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useCallback = ((fn: unknown) => {
    if (!useHarness) return actual.useCallback(fn as never, []);
    return fn;
  }) as unknown as typeof actual.useCallback;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useEffect,
      useCallback,
    },
    useState,
    useRef,
    useMemo,
    useEffect,
    useCallback,
    __setHarnessEnabled: setHarnessEnabled,
  };
});

async function resetHookHarness() {
  for (const eff of hookState.effects) {
    try {
      eff.cleanup?.();
    } catch {
      // ignore
    }
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
  const mod = (await import("react")) as unknown as {
    __setHarnessEnabled: (v: boolean) => void;
  };
  mod.__setHarnessEnabled(false);
}

async function renderComponentWithHooks<P>(
  Component: (props: P) => React.ReactElement | null,
  props: P
): Promise<React.ReactElement | null> {
  const mod = (await import("react")) as unknown as {
    __setHarnessEnabled: (v: boolean) => void;
  };
  mod.__setHarnessEnabled(true);
  let tree: React.ReactElement | null = null;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    tree = Component(props);
    for (const eff of hookState.effects) {
      if (eff.fn) {
        const fn = eff.fn;
        eff.fn = undefined;
        eff.cleanup?.();
        const cleanup = fn();
        if (typeof cleanup === "function") eff.cleanup = cleanup;
      }
    }
    if (!hookState.dirty) break;
  }
  return tree;
}

const STATELESS_DRAWER_SUBPANELS = new Set<unknown>([
  CoworkerProfileTransferMenu,
]);

function findElement(
  node: unknown,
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
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (el.props && predicate(el)) return el;
  if (typeof el.type === "function" && STATELESS_DRAWER_SUBPANELS.has(el.type)) {
    return findElement(
      (el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props),
      predicate
    );
  }
  if (el.props?.children) {
    return findElement(el.props.children, predicate);
  }
  return null;
}

afterEach(async () => {
  await resetHookHarness();
});

const MAC_MACHINE: MachineInfo = {
  machine_id: "m-mac",
  name: "Mac Studio",
  online: true,
  mode: "control",
} as MachineInfo;

const LINUX_MACHINE: MachineInfo = {
  machine_id: "m-linux",
  name: "Linux GPU",
  online: true,
  mode: "control",
} as MachineInfo;

function makeSummary(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "swarm",
    scope_root: "",
    name: "Swarm",
    title: "Lead Full-Stack",
    runtime: { cli: "agy", model: "gemini-3-pro", effort: "high" },
    permissions: { cli_permission: "workspace-write" },
    trust_status: "trusted",
    config_hash: "abc123",
    updated_at: 1700000000,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<CoworkerSummary> = {}, soul = "# Soul\n", mem = "- Mem\n"): CoworkerDetail {
  return {
    summary: makeSummary(overrides),
    soul_md: soul,
    memory_md: mem,
  };
}

describe("executeCoworkerTransfer — serial live signing & partial failure resilience", () => {
  it("signs each write live right before sending and continues on per-item failure", async () => {
    const parsed = parsePortableBundleText(
      JSON.stringify({
        format: "hydra-coworker-bundle",
        schema_version: 1,
        coworkers: [
          {
            id: "bot-create",
            name: "Bot Create",
            title: "Builder",
            runtime: { cli: "agy" },
            permissions: { cli_permission: "default" },
            soul_md: "# Create",
            memory_md: "<!-- HYDRA:PINNED:START -->\n- Secret Pinned\n<!-- HYDRA:PINNED:END -->\n\n- Keep",
          },
          {
            id: "bot-fail",
            name: "Bot Fail",
            title: "Fails",
            runtime: { cli: "codex" },
            permissions: { cli_permission: "default" },
            soul_md: "# Fail",
          },
          {
            id: "bot-update",
            name: "Bot Update",
            title: "Updater",
            runtime: { cli: "codex" },
            permissions: { cli_permission: "workspace-write" },
            soul_md: "# Update",
          },
          {
            id: "bot-skip",
            name: "Bot Skip",
            title: "Skipped",
            runtime: { cli: "agy" },
            permissions: { cli_permission: "default" },
            soul_md: "# Skip",
          },
        ],
      })
    );

    const events: string[] = [];
    const signedPayloads: Array<{ action: string; payload: Record<string, unknown> }> = [];
    let nonceSeq = 0;

    const vault = {
      isUnlocked: () => true,
      signWriteEnvelope: vi.fn(async (machineId: string, action: string, payload: Record<string, unknown>) => {
        const id = String(payload.id ?? "");
        events.push(`sign:${id}`);
        signedPayloads.push({ action, payload });
        return { nonce: `n-${++nonceSeq}`, machineId, action, payload };
      }),
    } as unknown as VaultKeyManager;

    const client = {
      rpc: vi.fn(async (_machineId: string, _action: string, env: { payload: Record<string, unknown> }) => {
        const id = String(env.payload.id ?? "");
        events.push(`rpc:${id}`);
        if (id === "bot-fail") {
          return { error: { code: "ERR_INVALID_INPUT", message: "simulated backend failure" } };
        }
        return { payload: { ok: true } };
      }),
    } as unknown as HydraClient;

    const plan: TransferExecutionItemPlan[] = [
      { entry: parsed.entries[0]!, action: "create" },
      { entry: parsed.entries[1]!, action: "create" },
      { entry: parsed.entries[2]!, action: "update" },
      { entry: parsed.entries[3]!, action: "skip" },
    ];

    const summary = await executeCoworkerTransfer({
      client,
      vault,
      targetMachineId: "m-linux",
      plan,
      includeMemory: true,
      stripPinned: true,
      onRequestUnlock: vi.fn(),
    });

    // Strict serial live-signing order: sign -> rpc -> sign -> rpc -> sign -> rpc
    expect(events).toEqual([
      "sign:bot-create",
      "rpc:bot-create",
      "sign:bot-fail",
      "rpc:bot-fail",
      "sign:bot-update",
      "rpc:bot-update",
    ]);

    // Pinned block was stripped before signing bot-create
    expect(signedPayloads[0]?.action).toBe(ActionCreateCoworker);
    expect(signedPayloads[0]?.payload.memory_md).toBe("- Keep");
    expect(signedPayloads[0]?.payload.scope_root).toBeUndefined();

    // Omitted memory_md in bot-update did NOT send empty string
    expect(signedPayloads[2]?.action).toBe(ActionUpdateCoworker);
    expect("memory_md" in (signedPayloads[2]?.payload ?? {})).toBe(false);

    expect(summary.created).toBe(1);
    expect(summary.updated).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.results.find((r) => r.id === "bot-fail")?.error).toContain(
      "simulated backend failure"
    );
  });

  it("aborts immediately and requests unlock when vault is locked", async () => {
    const onRequestUnlock = vi.fn();
    const rpc = vi.fn();
    const res = await executeCoworkerTransfer({
      client: { rpc } as unknown as HydraClient,
      vault: { isUnlocked: () => false } as unknown as VaultKeyManager,
      targetMachineId: "m-mac",
      plan: [],
      includeMemory: true,
      stripPinned: false,
      onRequestUnlock,
    });
    expect(res.locked).toBe(true);
    expect(onRequestUnlock).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("CoworkerTransferModal — UI gates, overwrite single lock & push_machine", () => {
  it("enforces single-ID lock in overwrite_single mode and blocks mismatched ID", async () => {
    const client = {
      listCoworkers: vi.fn(async () => ({ payload: { coworkers: [makeSummary({ id: "swarm" })] } })),
      getCoworker: vi.fn(async () => ({ payload: { coworker: makeDetail({ id: "swarm" }) } })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      mode: "overwrite_single" as const,
      client,
      vault,
      targetMachine: MAC_MACHINE,
      initialTargetCoworkers: [makeSummary({ id: "swarm" })],
      expectedCoworkerId: "swarm",
      onClose: vi.fn(),
      onCompleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    const textarea = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-json-textarea"
    );
    expect(textarea).toBeTruthy();

    // Paste a bundle with wrong ID -> must show lock error & disable confirm button
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({
      target: {
        value: JSON.stringify({
          id: "wrong-id",
          name: "Wrong",
          runtime: { cli: "agy" },
          soul_md: "# Wrong",
        }),
      },
    });
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    const errEl = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-parse-error"
    );
    expect(errEl).toBeTruthy();
    const confirmBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-confirm-btn"
    );
    expect(confirmBtn?.props.disabled).toBe(true);
  });

  it("blocks submit when HYDRA:PINNED is detected until Owner strips or explicitly approves", async () => {
    const bundle = buildPortableCoworkerBundle([
      makeDetail(
        { id: "pinned-bot", permissions: { cli_permission: "full-access" } },
        "# Soul",
        "<!-- HYDRA:PINNED:START -->\n- Rule\n<!-- HYDRA:PINNED:END -->\n"
      ),
    ]);

    const client = {
      listCoworkers: vi.fn(async () => ({ payload: { coworkers: [] } })),
      getCoworker: vi.fn(async () => ({ payload: {} })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      mode: "push_machine" as const,
      client,
      vault,
      targetMachine: LINUX_MACHINE,
      initialTargetCoworkers: [],
      initialBundle: bundle,
      sourceMachineName: "Mac Studio",
      onClose: vi.fn(),
      onCompleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    await Promise.resolve();
    await Promise.resolve();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    // Paste textarea must be hidden in push_machine mode
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-json-textarea")
    ).toBeNull();
    // Both full-access badge and pinned warning gate must be rendered
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-badge-full-access")
    ).toBeTruthy();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-pinned-warning")
    ).toBeTruthy();
    // Submit button must be disabled before explicit pinned decision
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-confirm-btn")?.props
        .disabled
    ).toBe(true);

    // Clicking "Strip HYDRA:PINNED Blocks" unlocks submit
    const stripBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-strip-pinned-btn"
    );
    (stripBtn!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-confirm-btn")?.props
        .disabled
    ).toBe(false);
  });

  it("fails closed when target listCoworkers returns WireFrame error (shows alert, disables submit)", async () => {
    const bundle = buildPortableCoworkerBundle([makeDetail({ id: "swarm" })]);
    const client = {
      listCoworkers: vi.fn(async () => ({
        error: { code: "ERR_OFFLINE", message: "target daemon unreachable" },
      })),
      getCoworker: vi.fn(async () => ({ payload: {} })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      mode: "push_machine" as const,
      client,
      vault,
      targetMachine: LINUX_MACHINE,
      initialBundle: bundle,
      sourceMachineName: "Mac Studio",
      onClose: vi.fn(),
      onCompleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    await Promise.resolve();
    await Promise.resolve();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);

    expect(
      findElement(
        tree,
        (el) => el.props["data-testid"] === "transfer-target-roster-error"
      )
    ).toBeTruthy();
    // Preview list must stay hidden so existing coworkers are never misclassified as New
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-preview-list")
    ).toBeNull();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "transfer-confirm-btn")?.props
        .disabled
    ).toBe(true);
  });

  it("caps overwrite diff get_coworker RPC concurrency strictly <= 4", async () => {
    const existingList = Array.from({ length: 10 }, (_, i) =>
      makeSummary({ id: `bot-${i}` })
    );
    const bundle = buildPortableCoworkerBundle(
      existingList.map((s) => makeDetail({ id: s.id }, "# Updated Soul\n"))
    );

    let inFlight = 0;
    let peak = 0;
    const client = {
      listCoworkers: vi.fn(async () => ({ payload: { coworkers: existingList } })),
      getCoworker: vi.fn(async (_machineId: string, req: { id: string }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 3));
        inFlight -= 1;
        return { payload: { coworker: makeDetail({ id: req.id }, "# Old Soul\n") } };
      }),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      mode: "push_machine" as const,
      client,
      vault,
      targetMachine: LINUX_MACHINE,
      initialBundle: bundle,
      sourceMachineName: "Mac Studio",
      onClose: vi.fn(),
      onCompleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    await renderComponentWithHooks(CoworkerTransferModal, props);
    await Promise.resolve();
    await Promise.resolve();
    await renderComponentWithHooks(CoworkerTransferModal, props);
    await new Promise((r) => setTimeout(r, 40));

    expect(client.getCoworker).toHaveBeenCalledTimes(10);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(0);
  });

  it("guards Retry Failed button and handler against needsPinnedDecision and readonly target", async () => {
    const bundle = buildPortableCoworkerBundle([
      makeDetail(
        { id: "pinned-retry" },
        "# Soul",
        "<!-- HYDRA:PINNED:START -->\n- Rule\n<!-- HYDRA:PINNED:END -->\n"
      ),
    ]);

    const rpc = vi.fn(async () => ({
      error: { code: "ERR_INTERNAL", message: "transient failure" },
    }));
    const client = {
      listCoworkers: vi.fn(async () => ({ payload: { coworkers: [] } })),
      getCoworker: vi.fn(async () => ({ payload: {} })),
      rpc,
    } as unknown as HydraClient;
    const vault = {
      isUnlocked: () => true,
      signWriteEnvelope: vi.fn(async (m: string, a: string, p: unknown) => ({ m, a, p })),
    } as unknown as VaultKeyManager;

    const props = {
      mode: "push_machine" as const,
      client,
      vault,
      targetMachine: LINUX_MACHINE,
      initialBundle: bundle,
      sourceMachineName: "Mac Studio",
      onClose: vi.fn(),
      onCompleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(CoworkerTransferModal, props);
    await Promise.resolve();
    await Promise.resolve();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);

    // Enable stripPinned -> submit -> fails -> Retry Failed button appears
    const stripBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-strip-pinned-btn"
    );
    (stripBtn!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);

    const confirmBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-confirm-btn"
    );
    await (confirmBtn!.props.onClick as () => Promise<void>)();
    await Promise.resolve();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);

    expect(rpc).toHaveBeenCalledTimes(1);
    let retryBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-retry-failed-btn"
    );
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.props.disabled).toBe(false);

    // Toggle stripPinned OFF again -> needsPinnedDecision becomes true -> Retry Failed disabled & blocked
    const stripBtnAgain = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-strip-pinned-btn"
    );
    (stripBtnAgain!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(CoworkerTransferModal, props);

    retryBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-retry-failed-btn"
    );
    expect(retryBtn?.props.disabled).toBe(true);
    await (retryBtn!.props.onClick as () => Promise<void>)();
    expect(rpc).toHaveBeenCalledTimes(1);

    // Re-enable stripPinned, switch targetMachine to readonly -> Retry Failed stays disabled & blocked
    const stripBtnThird = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-strip-pinned-btn"
    );
    (stripBtnThird!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(CoworkerTransferModal, {
      ...props,
      targetMachine: { ...LINUX_MACHINE, mode: "readonly" } as MachineInfo,
    });
    retryBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "transfer-retry-failed-btn"
    );
    expect(retryBtn?.props.disabled).toBe(true);
    await (retryBtn!.props.onClick as () => Promise<void>)();
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe("TeamRosterPanel & CoworkerProfileDrawer — conditional multi-machine entries & i18n", () => {
  it("shows Sync to Machine in TeamRosterPanel ONLY when writableOtherMachines is non-empty", async () => {
    const baseProps = {
      coworkers: [makeSummary()],
      onSelectCoworker: vi.fn(),
      onRecruitClick: vi.fn(),
      onOpenImport: vi.fn(),
      onExportCoworkers: vi.fn(async () => {}),
    };

    // 1. Single machine (no other writable machines) -> button hidden in select mode
    let tree = await renderComponentWithHooks(TeamRosterPanel, {
      ...baseProps,
      writableOtherMachines: [],
    });
    const exportBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "roster-export-sync-btn"
    );
    expect(exportBtn).toBeTruthy();
    (exportBtn!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(TeamRosterPanel, {
      ...baseProps,
      writableOtherMachines: [],
    });
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "roster-export-bar")
    ).toBeTruthy();
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "roster-push-machine-btn")
    ).toBeNull();

    // 2. Multi-machine -> Sync to Machine button visible
    tree = await renderComponentWithHooks(TeamRosterPanel, {
      ...baseProps,
      writableOtherMachines: [LINUX_MACHINE],
    });
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "roster-push-machine-btn")
    ).toBeTruthy();
  });

  it("invokes onSelectCoworker with { initialDoc: 'memory' } when clicking pending memory badge in TeamRosterPanel", async () => {
    const flagged = makeSummary({
      id: "mem-review-bot",
      name: "Memory Bot",
      pending_memory_candidates: 2,
    });
    const onSelectCoworker = vi.fn();
    const tree = await renderComponentWithHooks(TeamRosterPanel, {
      coworkers: [flagged],
      onSelectCoworker,
      onRecruitClick: vi.fn(),
    });
    const badgeBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "coworker-pending-memory-badge-mem-review-bot"
    );
    expect(badgeBtn).toBeTruthy();
    const stopPropagation = vi.fn();
    (badgeBtn!.props.onClick as (e: { stopPropagation: () => void }) => void)({
      stopPropagation,
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onSelectCoworker).toHaveBeenCalledWith(flagged, { initialDoc: "memory" });
  });

  it("renders CoworkerProfileDrawer Transfer menu with conditional Push and global-only Overwrite", async () => {
    const client = {
      rpc: vi.fn(async () => ({ payload: { models: [] } })),
      getCoworker: vi.fn(async () => ({ payload: { coworker: makeDetail() } })),
      listMemoryCandidates: vi.fn(async () => ({ payload: { candidates: [] } })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const drawerProps = {
      client,
      vault,
      machineId: "m-mac",
      coworker: makeSummary({ scope_root: "" }),
      initialDetail: makeDetail({ scope_root: "" }),
      writableOtherMachines: [LINUX_MACHINE],
      onClose: vi.fn(),
      onUpdated: vi.fn(),
      onDeleted: vi.fn(),
      onOverwriteFromBundle: vi.fn(),
      onPushToMachine: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(CoworkerProfileDrawer, drawerProps);
    const menuBtn = findElement(
      tree,
      (el) => el.props["data-testid"] === "profile-transfer-menu-btn"
    );
    expect(menuBtn).toBeTruthy();
    (menuBtn!.props.onClick as () => void)();
    tree = await renderComponentWithHooks(CoworkerProfileDrawer, drawerProps);
    expect(
      findElement(tree, (el) => el.props["data-testid"] === "profile-transfer-overwrite")
    ).toBeTruthy();
    expect(
      findElement(
        tree,
        (el) => el.props["data-testid"] === "profile-transfer-push-m-linux"
      )
    ).toBeTruthy();

    // Repo-local coworker hides "Overwrite from Bundle..." (imports target Global only)
    // and hides Push when no other writable machines exist
    await resetHookHarness();
    const repoProps = {
      ...drawerProps,
      coworker: makeSummary({ scope_root: "/repo/a" }),
      initialDetail: makeDetail({ scope_root: "/repo/a" }),
      writableOtherMachines: [],
    };
    let repoTree = await renderComponentWithHooks(CoworkerProfileDrawer, repoProps);
    const repoMenuBtn = findElement(
      repoTree,
      (el) => el.props["data-testid"] === "profile-transfer-menu-btn"
    );
    (repoMenuBtn!.props.onClick as () => void)();
    repoTree = await renderComponentWithHooks(CoworkerProfileDrawer, repoProps);
    expect(
      findElement(
        repoTree,
        (el) => el.props["data-testid"] === "profile-transfer-overwrite"
      )
    ).toBeNull();
    expect(
      findElement(
        repoTree,
        (el) => el.props["data-testid"] === "profile-transfer-push-m-linux"
      )
    ).toBeNull();
  });

  it("renders CoworkerTransferModal cleanly in EN and zh-CN with full i18n parity", () => {
    const enTransferKeys = Object.keys(EN_COWORKERS)
      .filter((k) => k.startsWith("transfer."))
      .sort();
    const zhTransferKeys = Object.keys(ZH_CN_COWORKERS)
      .filter((k) => k.startsWith("transfer."))
      .sort();
    expect(enTransferKeys).toEqual(zhTransferKeys);
    expect(enTransferKeys.length).toBeGreaterThan(40);

    const client = {
      listCoworkers: vi.fn(async () => ({ payload: { coworkers: [] } })),
      getCoworker: vi.fn(async () => ({ payload: {} })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    for (const locale of ["en", "zh-CN"] as const) {
      const html = renderToStaticMarkup(
        <I18nProvider initialLocale={locale}>
          <CoworkerTransferModal
            mode="import"
            client={client}
            vault={vault}
            targetMachine={MAC_MACHINE}
            initialTargetCoworkers={[]}
            onClose={() => {}}
            onCompleted={() => {}}
            onRequestUnlock={() => {}}
          />
        </I18nProvider>
      );
      expect(html).toContain("Mac Studio");
      expect(html).toContain("~/.hydra/coworkers");
    }
  });
});
