import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, MachineInfo } from "@hydra/protocol";
import { useFleetStore } from "../../stores/fleetStore.js";
import { useUiModalStore } from "../../stores/uiModalStore.js";
import {
  QrPairingError,
  hasNativeQRScan,
  pairPeerFromQrUri,
  requestNativeQRScan,
  type QrPairProgress,
} from "../../utils/mobileBridge.js";
import {
  MobileZeroMachineOnboarding,
  type MobileZeroMachineOnboardingProps,
} from "./MobileZeroMachineOnboarding.js";

vi.mock("../../utils/mobileBridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/mobileBridge.js")>();
  return {
    ...actual,
    hasNativeQRScan: vi.fn(),
    requestNativeQRScan: vi.fn(),
    pairPeerFromQrUri: vi.fn(),
  };
});

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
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
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useContext = ((ctx: { _currentValue: unknown }) =>
    ctx._currentValue) as unknown as typeof actual.useContext;
  return {
    ...actual,
    default: { ...actual, useState, useRef, useEffect, useContext },
    useState,
    useRef,
    useEffect,
    useContext,
  };
});

type ReactEl = React.ReactElement<Record<string, unknown>>;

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

function findByTestId(node: React.ReactNode, testId: string): ReactEl | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const el = node as ReactEl;
    if (el.props["data-testid"] === testId) return el;
    return findByTestId(el.props.children as React.ReactNode, testId);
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

describe("MobileZeroMachineOnboarding", () => {
  beforeEach(() => {
    unmountHarness();
    vi.clearAllMocks();
    useFleetStore.getState().setMachines([]);
    useUiModalStore.getState().resetModals();
  });

  afterEach(() => {
    unmountHarness();
    vi.clearAllMocks();
  });

  function makeProps(
    overrides: Partial<MobileZeroMachineOnboardingProps> = {}
  ): MobileZeroMachineOnboardingProps {
    return {
      client: {
        listMachines: vi.fn().mockResolvedValue([]),
      } as unknown as HydraClient,
      onSelectMachine: vi.fn(),
      onOpenAddMachine: vi.fn(),
      ...overrides,
    };
  }

  it("opens AddDeviceModal when native QR scan is unavailable", async () => {
    vi.mocked(hasNativeQRScan).mockReturnValue(false);
    const props = makeProps();
    const tree = renderWithHooks(() => MobileZeroMachineOnboarding(props));

    const scanBtn = findByTestId(tree, "mobile-onboarding-scan-qr-btn")!;
    (scanBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(props.onOpenAddMachine).toHaveBeenCalledTimes(1);
    expect(requestNativeQRScan).not.toHaveBeenCalled();
  });

  it("scans QR, pairs peer, selects machine, and refreshes fleet store", async () => {
    vi.mocked(hasNativeQRScan).mockReturnValue(true);
    vi.mocked(requestNativeQRScan).mockResolvedValue("hydra://pair?code=123456");

    const refreshedMachine: MachineInfo = {
      machine_id: "m_paired",
      name: "Workstation",
      os: "darwin",
      online: true,
      last_seen_at: 1735500000,
    };
    const listMachines = vi.fn().mockResolvedValue([refreshedMachine]);
    let observedProgress: QrPairProgress | null = null;
    vi.mocked(pairPeerFromQrUri).mockImplementation(async (_client, _uri, opts) => {
      observedProgress = {
        peerName: "Workstation",
        address: "100.64.0.10:7331",
        index: 1,
        total: 1,
      };
      opts?.onAttempt?.(observedProgress);
      return {
        peer: {
          machine_id: "m_paired",
          machine_pubkey: "pub==",
          name: "Workstation",
          os: "darwin",
          addresses: ["100.64.0.10:7331"],
          is_local: false,
          paired_at: 1735500000,
        },
        payload: {
          version: 1,
          machine_id: "m_paired",
          machine_pubkey: "pub==",
          code: "123456",
          addresses: ["100.64.0.10:7331"],
          name: "Workstation",
        },
        matchedAddress: "100.64.0.10:7331",
      };
    });

    const props = makeProps({
      client: { listMachines } as unknown as HydraClient,
    });
    const tree = renderWithHooks(() => MobileZeroMachineOnboarding(props));
    const scanBtn = findByTestId(tree, "mobile-onboarding-scan-qr-btn")!;
    (scanBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(observedProgress).not.toBeNull();
    expect(props.onSelectMachine).toHaveBeenCalledWith("m_paired");
    expect(listMachines).toHaveBeenCalledTimes(1);
    expect(useFleetStore.getState().machines).toEqual([refreshedMachine]);

    const settledTree = renderWithHooks(() => MobileZeroMachineOnboarding(props));
    expect(findByTestId(settledTree, "mobile-onboarding-qr-error")).toBeNull();
    expect(findByTestId(settledTree, "mobile-onboarding-qr-status")).toBeNull();
  });

  it("displays localized error message on QrPairingError", async () => {
    vi.mocked(hasNativeQRScan).mockReturnValue(true);
    vi.mocked(requestNativeQRScan).mockResolvedValue("hydra://pair?bad");
    vi.mocked(pairPeerFromQrUri).mockRejectedValue(
      new QrPairingError("pubkey_mismatch", "mismatch")
    );

    const props = makeProps();
    const tree = renderWithHooks(() => MobileZeroMachineOnboarding(props));
    const scanBtn = findByTestId(tree, "mobile-onboarding-scan-qr-btn")!;
    (scanBtn.props.onClick as () => void)();
    await flushMicrotasks();

    const errTree = renderWithHooks(() => MobileZeroMachineOnboarding(props));
    const errEl = findByTestId(errTree, "mobile-onboarding-qr-error");
    expect(errEl).not.toBeNull();
    expect(collectText(errEl)).toBeTruthy();
    expect(props.onSelectMachine).not.toHaveBeenCalled();
  });

  it("aborts in-flight QR pairing cleanly on unmount", async () => {
    vi.mocked(hasNativeQRScan).mockReturnValue(true);
    vi.mocked(requestNativeQRScan).mockResolvedValue("hydra://pair?code=123456");

    let capturedSignal: AbortSignal | undefined;
    vi.mocked(pairPeerFromQrUri).mockImplementation(
      (_client, _uri, opts) =>
        new Promise((_resolve, reject) => {
          capturedSignal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        })
    );

    const props = makeProps();
    const tree = renderWithHooks(() => MobileZeroMachineOnboarding(props));
    const scanBtn = findByTestId(tree, "mobile-onboarding-scan-qr-btn")!;
    (scanBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    unmountHarness();
    await flushMicrotasks();

    expect(capturedSignal?.aborted).toBe(true);
    expect(props.onSelectMachine).not.toHaveBeenCalled();
  });

  it("sets addDeviceInitialTab to discover when clicking Discover button", () => {
    vi.mocked(hasNativeQRScan).mockReturnValue(false);
    const props = makeProps();
    const tree = renderWithHooks(() => MobileZeroMachineOnboarding(props));

    const discoverBtn = findByTestId(tree, "mobile-onboarding-discover-btn")!;
    (discoverBtn.props.onClick as () => void)();

    expect(useUiModalStore.getState().addDeviceInitialTab).toBe("discover");
    expect(props.onOpenAddMachine).toHaveBeenCalledTimes(1);
  });
});
