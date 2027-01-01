import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, WriteSigner } from "@hydra/protocol";
import {
  MobileAppUpdateCard,
  type MobileAppUpdateStatus,
} from "./MobileAppUpdateCard.js";
import { SystemUpdatesSection } from "../SystemUpdatesSection.js";

const hookHarness = vi.hoisted(() => ({
  enabled: false,
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const depsChanged = (a?: unknown[], b?: unknown[]) => {
    if (!a || !b || a.length !== b.length) return true;
    return a.some((v, i) => !Object.is(v, b[i]));
  };
  const useState = ((init: unknown) => {
    if (!hookHarness.enabled) return actual.useState(init as never);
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
    if (!hookHarness.enabled) return actual.useRef(init);
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.enabled) return actual.useCallback(fn as never, deps as never);
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.enabled) return actual.useEffect(fn, deps);
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  const useContext = ((ctx: { _currentValue: unknown }) => {
    if (!hookHarness.enabled) return actual.useContext(ctx as never);
    return ctx._currentValue;
  }) as unknown as typeof actual.useContext;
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

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.enabled = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

function renderWithHooks<T>(fn: () => T): T {
  hookHarness.enabled = true;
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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

const VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const availableUpdateStatus: MobileAppUpdateStatus = {
  available: true,
  channel: "dev",
  current_version: "dev-20261231-1111111",
  current_commit: "1111111",
  current_channel: "dev",
  target_version: "dev-20270101-abc9999",
  target_commit: "abc9999",
  built_at: "2027-01-01T02:00:00Z",
  update_available: true,
  download_url: "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk",
  sha256: VALID_SHA,
  size_bytes: 47_500_000,
  release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest",
  signing_mode: "release_keystore",
};

const mockClient = {
  getSystemUpdates: vi.fn().mockResolvedValue({ available: false, machines: [] }),
  getFleetUpdateStatus: vi.fn().mockResolvedValue(null),
  getHubNetworkConfig: vi.fn().mockResolvedValue({ mode: "direct", effective_source: "default" }),
  subscribeEvent: vi.fn(() => () => {}),
} as unknown as HydraClient;

const mockVault = {
  isUnlocked: () => true,
  signWriteEnvelope: vi.fn(),
} as unknown as WriteSigner;

afterEach(() => {
  resetHarness();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MobileAppUpdateCard isolation & rendering", () => {
  it("renders strictly only in native mobile shell (never in Desktop or Remote Web)", () => {
    // 1. Remote Web / Desktop browser (no __HYDRA_MOBILE_BRIDGE__.isNativeMobile)
    const nonMobileHtml = renderToStaticMarkup(
      <MobileAppUpdateCard activeTab="dev" initialStatus={availableUpdateStatus} />
    );
    expect(nonMobileHtml).toBe("");

    const desktopSectionHtml = renderToStaticMarkup(
      <SystemUpdatesSection
        client={mockClient}
        vault={mockVault}
        machines={[]}
        sessions={[]}
        onRequestUnlock={() => {}}
        isDesktopLocal={true}
      />
    );
    expect(desktopSectionHtml).toContain('data-testid="desktop-app-update-card"');
    expect(desktopSectionHtml).not.toContain('data-testid="mobile-app-update-card"');

    const remoteSectionHtml = renderToStaticMarkup(
      <SystemUpdatesSection
        client={mockClient}
        vault={mockVault}
        machines={[]}
        sessions={[]}
        onRequestUnlock={() => {}}
        isDesktopLocal={false}
      />
    );
    expect(remoteSectionHtml).not.toContain('data-testid="desktop-app-update-card"');
    expect(remoteSectionHtml).not.toContain('data-testid="mobile-app-update-card"');

    // 2. Native Android Mobile shell: renders MobileAppUpdateCard and NOT DesktopAppUpdateCard.
    vi.stubGlobal("window", {
      __HYDRA_MOBILE_BRIDGE__: { isNativeMobile: true },
    });
    const mobileSectionHtml = renderToStaticMarkup(
      <SystemUpdatesSection
        client={mockClient}
        vault={mockVault}
        machines={[]}
        sessions={[]}
        onRequestUnlock={() => {}}
        isDesktopLocal={true}
      />
    );
    expect(mobileSectionHtml).toContain('data-testid="mobile-app-update-card"');
    expect(mobileSectionHtml).not.toContain('data-testid="desktop-app-update-card"');
  });

  it("renders update available, up-to-date, unavailable, installer_launched, permission_required, and rejects unsafe release_url", () => {
    vi.stubGlobal("window", {
      __HYDRA_MOBILE_BRIDGE__: { isNativeMobile: true },
    });

    const availHtml = renderToStaticMarkup(
      <MobileAppUpdateCard activeTab="dev" initialStatus={availableUpdateStatus} />
    );
    expect(availHtml).toContain("Hydra Android App (This Device)");
    expect(availHtml).toContain("dev-20261231-1111111");
    expect(availHtml).toContain("dev-20270101-abc9999");
    expect(availHtml).toContain("45.3 MB");
    expect(availHtml).toContain("Download &amp; Install Update");
    expect(availHtml).toContain('data-testid="mobile-app-release-link"');

    const launchedHtml = renderToStaticMarkup(
      <MobileAppUpdateCard
        activeTab="dev"
        initialStatus={availableUpdateStatus}
        initialInstallResult={{ status: "installer_launched", sha256: VALID_SHA }}
      />
    );
    expect(launchedHtml).toContain('data-testid="mobile-app-installer-launched-banner"');

    const permHtml = renderToStaticMarkup(
      <MobileAppUpdateCard
        activeTab="dev"
        initialStatus={availableUpdateStatus}
        initialInstallResult={{ status: "permission_required", sha256: VALID_SHA }}
      />
    );
    expect(permHtml).toContain('data-testid="mobile-app-permission-required-banner"');

    const unavailHtml = renderToStaticMarkup(
      <MobileAppUpdateCard
        activeTab="release"
        initialStatus={{
          available: false,
          channel: "release",
          current_version: "dev-20261231-1111111",
          current_channel: "dev",
          update_available: false,
        }}
      />
    );
    expect(unavailHtml).toContain('data-testid="mobile-app-unavailable-notice"');
    expect(unavailHtml).not.toContain('data-testid="mobile-app-install-btn"');

    // Unsafe non-GitHub release_url must never render an anchor link.
    const unsafeHtml = renderToStaticMarkup(
      <MobileAppUpdateCard
        activeTab="dev"
        initialStatus={{
          ...availableUpdateStatus,
          release_url: "javascript:alert(1)",
        }}
      />
    );
    expect(unsafeHtml).not.toContain('data-testid="mobile-app-release-link"');
    expect(unsafeHtml).not.toContain("javascript:");
  });

  it("enforces synchronous single-flight lock on double-tap and shows Release Page fallback on install error", async () => {
    let rejectInstall!: (err: Error) => void;
    const installApkUpdate = vi.fn().mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectInstall = reject;
        })
    );
    vi.stubGlobal("window", {
      __HYDRA_MOBILE_BRIDGE__: {
        isNativeMobile: true,
        installApkUpdate,
      },
    });

    const renderCard = () =>
      renderWithHooks(() =>
        MobileAppUpdateCard({
          activeTab: "dev",
          initialStatus: availableUpdateStatus,
        })
      );

    let tree = renderCard();
    const btn = findByTestId(tree, "mobile-app-install-btn")!;
    expect(btn).not.toBeNull();

    // Same-tick double tap invokes native installApkUpdate strictly once.
    const onClick = btn.props.onClick as () => void;
    onClick();
    onClick();
    expect(installApkUpdate).toHaveBeenCalledTimes(1);
    expect(installApkUpdate).toHaveBeenCalledWith(
      availableUpdateStatus.download_url,
      VALID_SHA,
      "dev-20270101-abc9999"
    );

    rejectInstall(new Error("APK SHA-256 checksum mismatch"));
    await flushMicrotasks();

    tree = renderCard();
    expect(findByTestId(tree, "mobile-app-install-error")).not.toBeNull();
    expect(findByTestId(tree, "mobile-app-error-release-fallback")).not.toBeNull();
  });
});
