import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPeerPairingURI,
  type DiscoveredPeer,
  type DiscoverPeersResponse,
  type HydraClient,
  type KnownPeerRecord,
  type MachineInfo,
} from "@hydra/protocol";
import { AddDeviceModal } from "./AddDeviceModal.js";
import { MobileAppShell } from "../MobileAppShell.js";
import {
  MobileZeroMachineOnboarding,
  type MobileZeroMachineOnboardingProps,
} from "../mobile/MobileZeroMachineOnboarding.js";
import { useAuthVaultStore } from "../../stores/authVaultStore.js";
import { useUiModalStore } from "../../stores/uiModalStore.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("zustand", async () => {
  const { createStore } = await import("zustand/vanilla");
  return {
    create: <T,>(initializer: import("zustand/vanilla").StateCreator<T>) => {
      const api = createStore<T>(initializer);
      const useBoundStore = (selector?: (state: T) => unknown) =>
        selector ? selector(api.getState()) : api.getState();
      return Object.assign(useBoundStore, api);
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const depsChanged = (a?: unknown[], b?: unknown[]) => {
    if (!a || !b || a.length !== b.length) return true;
    return a.some((v, i) => !Object.is(v, b[i]));
  };
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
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
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useContext = ((ctx: { _currentValue: unknown }) =>
    ctx._currentValue) as unknown as typeof actual.useContext;
  return {
    ...actual,
    default: { ...actual, useState, useRef, useCallback, useEffect, useContext },
    useState,
    useRef,
    useCallback,
    useEffect,
    useContext,
  };
});

function unmountHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

function renderWithHooks<T>(fn: () => T): T {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const tree = fn();
  hookHarness.effects.forEach((eff, idx) => {
    const prev = hookHarness.prevDeps[idx];
    const changed =
      !prev ||
      !eff.deps ||
      prev.length !== eff.deps.length ||
      prev.some((v, i) => !Object.is(v, eff.deps![i]));
    if (changed) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return tree;
}

type ReactEl = React.ReactElement<Record<string, unknown>>;

function findElement(
  node: React.ReactNode,
  predicate: (el: ReactEl) => boolean
): ReactEl | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as ReactEl;
    if (predicate(el)) return el;
    return findElement(el.props.children as React.ReactNode, predicate);
  }
  return null;
}

function collectText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (React.isValidElement(node)) {
    return collectText((node as ReactEl).props.children as React.ReactNode);
  }
  return "";
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

function findByTestId(tree: React.ReactNode, testId: string): ReactEl | null {
  return findElement(tree, (el) => el.props["data-testid"] === testId);
}

const emptyDiscover: DiscoverPeersResponse = {
  peers: [],
  tailscale_available: true,
  lan_available: true,
  scanned_at: 1735500000,
};

const samplePairedPeer: KnownPeerRecord = {
  machine_id: "m_pro6000",
  name: "pro6000-frp",
  machine_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  os: "linux",
  addresses: ["100.117.73.118:7331"],
  paired_at: 1735500000,
  is_local: false,
};

const sampleProbedPeer: DiscoveredPeer = {
  machine_id: "m_pro6000",
  name: "pro6000-frp",
  os: "linux",
  arch: "amd64",
  version: "v0.1.0",
  machine_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  addresses: ["100.117.73.118:7331"],
  sources: ["manual"],
  pairable: true,
  already_paired: false,
  is_self: false,
};

beforeEach(() => {
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

afterEach(() => {
  unmountHarness();
  useUiModalStore.getState().resetModals();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AddDeviceModal manual one-step address + 6-digit code pairing", () => {
  it("pairs in one step via client.pairPeer when address and 6-digit code are both filled", async () => {
    const pairPeer = vi.fn().mockResolvedValue({ peer: samplePairedPeer });
    const probePeer = vi.fn();
    const client = { pairPeer, probePeer } as unknown as HydraClient;
    const onPaired = vi.fn();
    const onClose = vi.fn();

    const renderModal = () =>
      renderWithHooks(() =>
        AddDeviceModal({
          client,
          onPaired,
          onClose,
          initialDiscoverData: emptyDiscover,
          initialTab: "manual",
        })
      );

    let tree = renderModal();
    const addrInput = findByTestId(tree, "manual-address-input")!;
    const codeInput = findByTestId(tree, "manual-code-input")!;
    expect(addrInput).not.toBeNull();
    expect(codeInput).not.toBeNull();
    expect(collectText(findByTestId(tree, "manual-probe-btn"))).toContain("Find Device");

    (addrInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "100.117.73.118:7331" },
    });
    (codeInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "482 917" },
    });

    tree = renderModal();
    expect(collectText(findByTestId(tree, "manual-probe-btn"))).toContain("Pair Device");

    const form = findElement(tree, (el) => el.type === "form")!;
    (form.props.onSubmit as (ev: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(probePeer).not.toHaveBeenCalled();
    expect(pairPeer).toHaveBeenCalledTimes(1);
    expect(pairPeer).toHaveBeenCalledWith({
      address: "100.117.73.118:7331",
      addresses: ["100.117.73.118:7331"],
      code: "482917",
    });
    expect(onPaired).toHaveBeenCalledWith(samplePairedPeer);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("enforces synchronous single-flight lock on same-tick double submit and skips onPaired if unmounted mid-flight", async () => {
    let resolvePair!: (val: { peer: KnownPeerRecord }) => void;
    const pairPeer = vi.fn().mockImplementation(
      () =>
        new Promise<{ peer: KnownPeerRecord }>((resolve) => {
          resolvePair = resolve;
        })
    );
    const client = { pairPeer, probePeer: vi.fn() } as unknown as HydraClient;
    const onPaired = vi.fn();
    const onClose = vi.fn();

    const renderModal = () =>
      renderWithHooks(() =>
        AddDeviceModal({
          client,
          onPaired,
          onClose,
          initialDiscoverData: emptyDiscover,
          initialTab: "manual",
        })
      );

    let tree = renderModal();
    (findByTestId(tree, "manual-address-input")!.props.onChange as (ev: {
      target: { value: string };
    }) => void)({ target: { value: "100.117.73.118:7331" } });
    (findByTestId(tree, "manual-code-input")!.props.onChange as (ev: {
      target: { value: string };
    }) => void)({ target: { value: "482917" } });

    tree = renderModal();
    const form = findElement(tree, (el) => el.type === "form")!;
    const submit = form.props.onSubmit as (ev: { preventDefault: () => void }) => void;

    // Fire two submits synchronously in the exact same tick before React can re-render pairing=true.
    submit({ preventDefault: () => {} });
    submit({ preventDefault: () => {} });
    expect(pairPeer).toHaveBeenCalledTimes(1);

    // Unmount while pairPeer is still in flight; resolution must NOT call onPaired or onClose.
    unmountHarness();
    resolvePair({ peer: samplePairedPeer });
    await flushMicrotasks();

    expect(onPaired).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps two-step probe flow when 6-digit code is left blank", async () => {
    const pairPeer = vi.fn();
    const probePeer = vi.fn().mockResolvedValue({ peer: sampleProbedPeer });
    const client = { pairPeer, probePeer } as unknown as HydraClient;

    const renderModal = () =>
      renderWithHooks(() =>
        AddDeviceModal({
          client,
          onPaired: () => {},
          onClose: () => {},
          initialDiscoverData: emptyDiscover,
          initialTab: "manual",
        })
      );

    let tree = renderModal();
    const addrInput = findByTestId(tree, "manual-address-input")!;
    (addrInput.props.onChange as (ev: { target: { value: string } }) => void)({
      target: { value: "100.117.73.118:7331" },
    });

    tree = renderModal();
    const form = findElement(tree, (el) => el.type === "form")!;
    (form.props.onSubmit as (ev: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(probePeer).toHaveBeenCalledTimes(1);
    expect(probePeer.mock.calls[0]?.[0]).toBe("100.117.73.118:7331");
    expect(pairPeer).not.toHaveBeenCalled();

    tree = renderModal();
    expect(findByTestId(tree, "selected-peer-summary")).not.toBeNull();
    expect(findByTestId(tree, "pairing-code-input")).not.toBeNull();
  });

  it("rejects partial pairing codes with inline error before calling probe or pair", async () => {
    const pairPeer = vi.fn();
    const probePeer = vi.fn();
    const client = { pairPeer, probePeer } as unknown as HydraClient;

    const renderModal = () =>
      renderWithHooks(() =>
        AddDeviceModal({
          client,
          onPaired: () => {},
          onClose: () => {},
          initialDiscoverData: emptyDiscover,
          initialTab: "manual",
        })
      );

    let tree = renderModal();
    (findByTestId(tree, "manual-address-input")!.props.onChange as (ev: {
      target: { value: string };
    }) => void)({ target: { value: "100.117.73.118:7331" } });
    (findByTestId(tree, "manual-code-input")!.props.onChange as (ev: {
      target: { value: string };
    }) => void)({ target: { value: "482" } });

    tree = renderModal();
    const form = findElement(tree, (el) => el.type === "form")!;
    (form.props.onSubmit as (ev: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(probePeer).not.toHaveBeenCalled();
    expect(pairPeer).not.toHaveBeenCalled();

    tree = renderModal();
    const alert = findByTestId(tree, "manual-probe-error");
    expect(alert).not.toBeNull();
    expect(collectText(alert)).toContain("6 digits");
  });

  it("hides optional code input and pairs directly when pasting a hydra://pair URI", async () => {
    const pairPeer = vi.fn().mockResolvedValue({ peer: samplePairedPeer });
    const probePeer = vi.fn();
    const client = { pairPeer, probePeer } as unknown as HydraClient;
    const onPaired = vi.fn();
    const onClose = vi.fn();

    const uri = buildPeerPairingURI({
      version: 1,
      code: "482917",
      machine_id: "m_pro6000",
      machine_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      name: "pro6000-frp",
      addresses: ["100.117.73.118:7331"],
    });

    const renderModal = () =>
      renderWithHooks(() =>
        AddDeviceModal({
          client,
          onPaired,
          onClose,
          initialDiscoverData: emptyDiscover,
          initialTab: "manual",
        })
      );

    let tree = renderModal();
    (findByTestId(tree, "manual-address-input")!.props.onChange as (ev: {
      target: { value: string };
    }) => void)({ target: { value: uri } });

    tree = renderModal();
    expect(findByTestId(tree, "manual-code-input")).toBeNull();
    expect(collectText(findByTestId(tree, "manual-probe-btn"))).toContain("Pair Device");

    const form = findElement(tree, (el) => el.type === "form")!;
    (form.props.onSubmit as (ev: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await flushMicrotasks();

    expect(probePeer).not.toHaveBeenCalled();
    expect(pairPeer).toHaveBeenCalledWith({
      address: "100.117.73.118:7331",
      addresses: ["100.117.73.118:7331"],
      code: "482917",
      expected_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    });
    expect(onPaired).toHaveBeenCalledWith(samplePairedPeer);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("MobileAppShell zero-machine onboarding opens AddDeviceModal directly on the manual tab", () => {
    const onOpenAddMachine = vi.fn();
    const scrollRef = React.createRef<HTMLDivElement>();
    const shellTree = renderWithHooks(() =>
      MobileAppShell({
        client: useAuthVaultStore.getState().client,
        vault: useAuthVaultStore.getState().vault,
        machines: [] as MachineInfo[],
        activeMachine: null,
        activeMachineId: null,
        focusedMachine: null,
        allSessions: [],
        machineSessions: [],
        pinnedSessions: [],
        unreadByMachine: {},
        actionableCount: 0,
        activeTasksNeedsYouCount: 0,
        activeCoworkersNeedsBossCount: 0,
        activeMachineSharedWorkrooms: undefined,
        activeMachineSharedWorkroomsSyncGen: undefined,
        fetchWorkroomsShared: async () => null,
        syncedActiveSession: null,
        mainScrollRef: scrollRef,
        unlocked: true,
        isDesktopLocal: true,
        skillsNeedsUpdate: false,
        onSelectMachine: () => {},
        onToggleMode: () => {},
        onOpenAddMachine,
        onOpenSettings: () => {},
        onToggleUnlock: () => {},
        onRequestUnlock: () => {},
        onLogout: () => {},
        onSelectSection: () => {},
        onToggleExpandProject: () => {},
        onOpenProjectHistory: () => {},
        onCloseProject: () => {},
        onChangeAgentFilter: () => {},
        onToggleShowAutomated: () => {},
        onSelectSession: () => {},
        onBackFromSession: () => {},
        onTogglePin: () => {},
        onDismissError: async () => null,
        onOpenNewSession: () => {},
        onSessionChanged: () => {},
        onSessionRebound: () => {},
        onSessionRenamed: () => {},
        onActiveTasksNeedsYouCountChange: () => {},
        onCoworkersNeedsBossCountChange: () => {},
      })
    );

    const onboardingEl = findElement(
      shellTree,
      (el) => el.type === MobileZeroMachineOnboarding
    )!;
    expect(onboardingEl).not.toBeNull();
    unmountHarness();

    const onboardingTree = renderWithHooks(() =>
      MobileZeroMachineOnboarding(onboardingEl.props as unknown as MobileZeroMachineOnboardingProps)
    );
    const manualBtn = findByTestId(onboardingTree, "mobile-onboarding-manual-btn")!;
    expect(manualBtn).not.toBeNull();
    (manualBtn.props.onClick as () => void)();

    expect(onOpenAddMachine).toHaveBeenCalledTimes(1);
    expect(useUiModalStore.getState().addDeviceInitialTab).toBe("manual");

    unmountHarness();

    // Opening AddDeviceModal without explicit initialTab picks up the store's "manual" tab.
    const modalTree = renderWithHooks(() =>
      AddDeviceModal({
        client: useAuthVaultStore.getState().client,
        onPaired: () => {},
        onClose: () => {},
        initialDiscoverData: emptyDiscover,
      })
    );
    expect(findByTestId(modalTree, "add-device-tab-manual")?.props["aria-selected"]).toBe(true);
    expect(findByTestId(modalTree, "manual-address-input")).not.toBeNull();
    expect(findByTestId(modalTree, "manual-code-input")).not.toBeNull();

    // Closing the modal via uiModalStore resets initialTab back to "discover".
    useUiModalStore.getState().setAddDeviceModalOpen(true);
    expect(useUiModalStore.getState().addDeviceInitialTab).toBe("manual");
    useUiModalStore.getState().setAddDeviceModalOpen(false);
    expect(useUiModalStore.getState().addDeviceInitialTab).toBe("discover");
  });
});
