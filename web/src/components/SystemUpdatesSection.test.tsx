import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionHubSelfUpdate,
  ActionSelfUpdate,
  type FleetUpdateRequest,
  type FleetUpdateSnapshot,
  type HydraClient,
  type MachineInfo,
  type SelfUpdateRequest,
  type SignedWriteEnvelope,
  type SystemUpdatesResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { SystemUpdatesSection, type SystemUpdatesSectionProps } from "./SystemUpdatesSection.js";
import { FleetTargetsChecklist } from "./system-updates/FleetTargetsChecklist.js";
import { UpdateChannelDetails } from "./system-updates/UpdateChannelDetails.js";

const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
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
  const useContext = ((ctx: unknown) => {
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
      useContext,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect: useEffect,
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
}

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (React.isValidElement(n)) {
      const el = n as React.ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      walk(el.props.children as React.ReactNode);
    }
  };
  walk(node);
  return out;
}

function extractText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>;
    return extractText(el.props.children as React.ReactNode);
  }
  return "";
}

function findUpdateButton(tree: React.ReactNode): React.ReactElement<Record<string, unknown>> {
  const btns = findElements(
    tree,
    (el) => el.type === "button" && extractText(el).includes("Update Selected")
  );
  if (btns.length === 0) {
    throw new Error("Update Selected button not found");
  }
  return btns[0]!;
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

const mockMachine: MachineInfo = {
  machine_id: "m-mac",
  name: "MacBook Pro",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  version: "dev-20261223-0000000",
  channel: "dev",
  online: true,
  last_seen_at: 1700000000,
};

function makeDevResponse(opts: {
  version: string;
  commit: string;
  hubSha: string;
  agentSha: string;
  hubUpdateAvailable?: boolean;
  hubEligible?: boolean;
  agentUpdateAvailable?: boolean;
  agentEligible?: boolean;
  agentOnline?: boolean;
  available?: boolean;
}): SystemUpdatesResponse {
  const hubUrl = `https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-hub-linux-amd64.tar.gz`;
  const agentUrl = `https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-agent-darwin-arm64.tar.gz`;
  return {
    channel: "dev",
    available: opts.available ?? true,
    checked_at: 1796220100,
    manifest:
      opts.available === false
        ? undefined
        : {
            schema_version: 1,
            channel: "dev",
            version: opts.version,
            tag: "dev-latest",
            commit: opts.commit,
            short_commit: opts.commit.slice(0, 7),
            built_at: "2026-12-23T15:30:00Z",
            release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest",
            artifacts: {
              "hub-linux-amd64": {
                filename: "hydra-hub-linux-amd64.tar.gz",
                url: hubUrl,
                sha256: opts.hubSha,
                size: 18000000,
              },
              "agent-darwin-arm64": {
                filename: "hydra-agent-darwin-arm64.tar.gz",
                url: agentUrl,
                sha256: opts.agentSha,
                size: 21000000,
              },
            },
          },
    hub: {
      role: "hub",
      name: "Hub",
      online: true,
      version: "dev-20261223-0000000",
      channel: "dev",
      commit: "0000000000000000000000000000000000000000",
      os: "linux",
      arch: "amd64",
      update_available: opts.hubUpdateAvailable ?? true,
      eligible: opts.hubEligible ?? true,
      artifact: {
        filename: "hydra-hub-linux-amd64.tar.gz",
        url: hubUrl,
        sha256: opts.hubSha,
        size: 18000000,
      },
    },
    machines: [
      {
        role: "agent",
        machine_id: "m-mac",
        name: "MacBook Pro",
        online: opts.agentOnline ?? true,
        mode: "control",
        version: "dev-20261223-0000000",
        channel: "dev",
        os: "darwin",
        arch: "arm64",
        update_available: opts.agentUpdateAvailable ?? true,
        eligible: opts.agentEligible ?? true,
        artifact:
          opts.agentEligible === false
            ? undefined
            : {
                filename: "hydra-agent-darwin-arm64.tar.gz",
                url: agentUrl,
                sha256: opts.agentSha,
                size: 21000000,
              },
      },
    ],
  };
}

function makeReleaseResponse(): SystemUpdatesResponse {
  const hubSha = "1111111111111111111111111111111111111111111111111111111111111111";
  const agentSha = "2222222222222222222222222222222222222222222222222222222222222222";
  const hubUrl = "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-hub-linux-amd64.tar.gz";
  const agentUrl = "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-darwin-arm64.tar.gz";
  return {
    channel: "release",
    available: true,
    checked_at: 1796220000,
    manifest: {
      schema_version: 1,
      channel: "release",
      version: "v0.2.0",
      tag: "v0.2.0",
      commit: "5026a8b91234567890abcdef1234567890abcdef",
      short_commit: "5026a8b",
      built_at: "2026-12-14T12:00:00Z",
      release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0",
      artifacts: {
        "hub-linux-amd64": {
          filename: "hydra-hub-linux-amd64.tar.gz",
          url: hubUrl,
          sha256: hubSha,
          size: 18000000,
        },
        "agent-darwin-arm64": {
          filename: "hydra-agent-darwin-arm64.tar.gz",
          url: agentUrl,
          sha256: agentSha,
          size: 21000000,
        },
      },
    },
    hub: {
      role: "hub",
      name: "Hub",
      online: true,
      version: "v0.1.0",
      channel: "release",
      os: "linux",
      arch: "amd64",
      update_available: true,
      eligible: true,
      artifact: {
        filename: "hydra-hub-linux-amd64.tar.gz",
        url: hubUrl,
        sha256: hubSha,
        size: 18000000,
      },
    },
    machines: [
      {
        role: "agent",
        machine_id: "m-mac",
        name: "MacBook Pro",
        online: true,
        mode: "control",
        version: "v0.1.0",
        channel: "release",
        os: "darwin",
        arch: "arm64",
        update_available: true,
        eligible: true,
        artifact: {
          filename: "hydra-agent-darwin-arm64.tar.gz",
          url: agentUrl,
          sha256: agentSha,
          size: 21000000,
        },
      },
    ],
  };
}

function makeRolloutSnap(req: FleetUpdateRequest): FleetUpdateSnapshot {
  return {
    rollout_id: "rollout-1",
    channel: req.channel,
    version: req.version,
    commit: req.commit,
    status: "running",
    continue_on_agent_error: req.continue_on_agent_error ?? true,
    started_at: 1796220200,
    updated_at: 1796220200,
    machines: [],
  };
}

function makeStubClient(overrides?: {
  getSystemUpdates?: ReturnType<typeof vi.fn>;
  startFleetUpdate?: ReturnType<typeof vi.fn>;
}) {
  const getSystemUpdates = overrides?.getSystemUpdates ?? vi.fn();
  const startFleetUpdate =
    overrides?.startFleetUpdate ??
    vi.fn().mockImplementation(async (req: FleetUpdateRequest) => makeRolloutSnap(req));
  return {
    getSystemUpdates,
    startFleetUpdate,
    getFleetUpdateStatus: vi.fn().mockResolvedValue(null),
    subscribeEvent: vi.fn(() => () => {}),
    checkHealthz: vi.fn().mockResolvedValue(true),
    getSystemVersion: vi.fn().mockResolvedValue({ version: "v0.2.0" }),
  } as unknown as HydraClient & {
    getSystemUpdates: ReturnType<typeof vi.fn>;
    startFleetUpdate: ReturnType<typeof vi.fn>;
  };
}

function makeStubVault() {
  const signWriteEnvelope = vi.fn().mockImplementation(
    async (
      machineId: string,
      action: string,
      payload: SelfUpdateRequest
    ): Promise<SignedWriteEnvelope> => ({
      req_id: `req-${machineId}-${action}`,
      machine_id: machineId,
      action,
      issued_at: 1796220200,
      nonce: `nonce-${machineId}-${action}`,
      payload,
      owner_sig: "sig-test",
    })
  );
  return {
    isUnlocked: vi.fn(() => true),
    signWriteEnvelope,
  } as unknown as VaultKeyManager & {
    isUnlocked: ReturnType<typeof vi.fn>;
    signWriteEnvelope: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => {
  resetHarness();
});

describe("SystemUpdatesSection — fresh dev manifest before signing", () => {
  it("fetches fresh dev-latest manifest before signing, uses v2 version/sha256, updates UI, never expands user selection, and ignores stale concurrent dev refresh", async () => {
    const devV1 = makeDevResponse({
      version: "dev-20261223-30df922",
      commit: "30df922000000000000000000000000000000000",
      hubSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      agentSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    });
    const devV2 = makeDevResponse({
      version: "dev-20261223-a47c36c",
      commit: "a47c36c000000000000000000000000000000000",
      hubSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      agentSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    });

    // Simulate a stale background dev fetch resolving AFTER the fresh pre-update fetch.
    let resolveStaleLoad!: (resp: SystemUpdatesResponse) => void;
    const staleLoadPromise = new Promise<SystemUpdatesResponse>((resolve) => {
      resolveStaleLoad = resolve;
    });
    let callCount = 0;
    const getSystemUpdates = vi.fn().mockImplementation(async (ch: string, refresh?: boolean) => {
      expect(ch).toBe("dev");
      expect(refresh).toBe(true);
      callCount += 1;
      return callCount === 1 ? staleLoadPromise : devV2;
    });

    const client = makeStubClient({ getSystemUpdates });
    const vault = makeStubVault();
    const baseProps: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      initialTab: "dev",
      initialDevData: devV1,
    };

    let tree = renderHarness(() => SystemUpdatesSection(baseProps));

    // User unchecks Hub so only m-mac is selected. Fresh v2 must NOT re-add Hub!
    const checklist0 = findElements(tree, (el) => el.type === FleetTargetsChecklist)[0]!;
    (checklist0.props.onToggleHub as () => void)();
    tree = renderHarness(() => SystemUpdatesSection(baseProps));

    // Trigger an earlier dev refresh (e.g. Check Again) that stays in flight while Update runs.
    const details0 = findElements(tree, (el) => el.type === UpdateChannelDetails)[0]!;
    (details0.props.onCheckDevUpdates as () => void)();

    // Click Update Selected while stale v1 is currently displayed in state.
    const updateBtn = findUpdateButton(tree);
    (updateBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(getSystemUpdates).toHaveBeenCalledWith("dev", true);
    expect(client.startFleetUpdate).toHaveBeenCalledTimes(1);

    const submitted = client.startFleetUpdate.mock.calls[0]![0] as FleetUpdateRequest;
    expect(submitted.channel).toBe("dev");
    expect(submitted.version).toBe("dev-20261223-a47c36c");
    expect(submitted.commit).toBe("a47c36c000000000000000000000000000000000");
    // Hub was unchecked by user -> must NOT be expanded into request even though fresh v2 has hub.update_available=true.
    expect(submitted.hub_command).toBeUndefined();
    expect(submitted.machine_commands).toHaveLength(1);
    const agentPayload = submitted.machine_commands![0]!.command.payload as SelfUpdateRequest;
    expect(agentPayload.version).toBe("dev-20261223-a47c36c");
    expect(agentPayload.sha256).toBe(
      "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222"
    );
    expect(agentPayload.sha256).not.toContain("aaaa");

    // Verify vault signed only ActionSelfUpdate for m-mac with v2 digest (never ActionHubSelfUpdate).
    expect(vault.signWriteEnvelope).toHaveBeenCalledTimes(1);
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-mac",
      ActionSelfUpdate,
      expect.objectContaining({
        version: "dev-20261223-a47c36c",
        sha256: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      })
    );

    // Late resolution of the older in-flight loadChannelUpdates("dev", true) must NOT overwrite v2 with v1!
    resolveStaleLoad(devV1);
    await Promise.resolve();
    await Promise.resolve();

    tree = renderHarness(() => SystemUpdatesSection(baseProps));
    const detailsAfter = findElements(tree, (el) => el.type === UpdateChannelDetails)[0]!;
    const checklistAfter = findElements(tree, (el) => el.type === FleetTargetsChecklist)[0]!;
    expect((detailsAfter.props.devData as SystemUpdatesResponse).manifest?.version).toBe(
      "dev-20261223-a47c36c"
    );
    expect(checklistAfter.props.manifestVersion).toBe("dev-20261223-a47c36c");
  });

  it("signs BOTH Hub and Agent commands with fresh v2 version and sha256 when both are selected", async () => {
    const devV1 = makeDevResponse({
      version: "dev-20261223-30df922",
      commit: "30df922000000000000000000000000000000000",
      hubSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      agentSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    });
    const devV2 = makeDevResponse({
      version: "dev-20261223-a47c36c",
      commit: "a47c36c000000000000000000000000000000000",
      hubSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      agentSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    });

    const client = makeStubClient({
      getSystemUpdates: vi.fn().mockResolvedValue(devV2),
    });
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      initialTab: "dev",
      initialDevData: devV1,
    };

    const tree = renderHarness(() => SystemUpdatesSection(props));
    (findUpdateButton(tree).props.onClick as () => void)();
    await flushMicrotasks();

    expect(client.getSystemUpdates).toHaveBeenCalledWith("dev", true);
    expect(client.startFleetUpdate).toHaveBeenCalledTimes(1);
    const submitted = client.startFleetUpdate.mock.calls[0]![0] as FleetUpdateRequest;
    expect(submitted.version).toBe("dev-20261223-a47c36c");
    const hubPayload = submitted.hub_command?.payload as SelfUpdateRequest;
    const agentPayload = submitted.machine_commands?.[0]?.command.payload as SelfUpdateRequest;
    expect(hubPayload.version).toBe("dev-20261223-a47c36c");
    expect(hubPayload.sha256).toBe(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    );
    expect(agentPayload.version).toBe("dev-20261223-a47c36c");
    expect(agentPayload.sha256).toBe(
      "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222"
    );
  });

  it("aborts without signing when refreshed dev targets are all up-to-date or offline, or when manifest becomes unavailable", async () => {
    const devV1 = makeDevResponse({
      version: "dev-20261223-30df922",
      commit: "30df922000000000000000000000000000000000",
      hubSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      agentSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    });
    const devFreshNoTargets = makeDevResponse({
      version: "dev-20261223-a47c36c",
      commit: "a47c36c000000000000000000000000000000000",
      hubSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      agentSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      hubUpdateAvailable: false, // Hub already upgraded
      hubEligible: true,
      agentOnline: false, // Agent went offline
      agentEligible: false,
      agentUpdateAvailable: false,
    });

    const client = makeStubClient({
      getSystemUpdates: vi.fn().mockResolvedValue(devFreshNoTargets),
    });
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      initialTab: "dev",
      initialDevData: devV1,
    };

    let tree = renderHarness(() => SystemUpdatesSection(props));
    (findUpdateButton(tree).props.onClick as () => void)();
    await flushMicrotasks();

    expect(client.getSystemUpdates).toHaveBeenCalledWith("dev", true);
    expect(vault.signWriteEnvelope).not.toHaveBeenCalled();
    expect(client.startFleetUpdate).not.toHaveBeenCalled();

    tree = renderHarness(() => SystemUpdatesSection(props));
    const alerts = findElements(tree, (el) => el.props.role === "alert").map(extractText);
    expect(alerts.some((msg) => msg.includes("No selected targets remain eligible"))).toBe(true);
    const checklist = findElements(tree, (el) => el.type === FleetTargetsChecklist)[0]!;
    expect(checklist.props.selection).toEqual({ selectHub: false, selectedMachineIds: [] });

    // Also test manifest becoming unavailable on refresh.
    resetHarness();
    const unavailableClient = makeStubClient({
      getSystemUpdates: vi.fn().mockResolvedValue(
        makeDevResponse({
          version: "dev-20261223-a47c36c",
          commit: "a47c36c000000000000000000000000000000000",
          hubSha: "b".repeat(64),
          agentSha: "b".repeat(64),
          available: false,
        })
      ),
    });
    const vault2 = makeStubVault();
    const props2: SystemUpdatesSectionProps = {
      ...props,
      client: unavailableClient,
      vault: vault2,
    };
    let tree2 = renderHarness(() => SystemUpdatesSection(props2));
    (findUpdateButton(tree2).props.onClick as () => void)();
    await flushMicrotasks();
    expect(vault2.signWriteEnvelope).not.toHaveBeenCalled();
    expect(unavailableClient.startFleetUpdate).not.toHaveBeenCalled();
    tree2 = renderHarness(() => SystemUpdatesSection(props2));
    const alerts2 = findElements(tree2, (el) => el.props.role === "alert").map(extractText);
    expect(alerts2.some((msg) => msg.includes("Latest dev build manifest is currently unavailable"))).toBe(
      true
    );
  });

  it("never falls back to stale dev manifest when pre-update refresh fails with network error", async () => {
    const devV1 = makeDevResponse({
      version: "dev-20261223-30df922",
      commit: "30df922000000000000000000000000000000000",
      hubSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      agentSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    });
    const client = makeStubClient({
      getSystemUpdates: vi.fn().mockRejectedValue(new Error("GitHub API timeout")),
    });
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      initialTab: "dev",
      initialDevData: devV1,
    };

    let tree = renderHarness(() => SystemUpdatesSection(props));
    (findUpdateButton(tree).props.onClick as () => void)();
    await flushMicrotasks();

    expect(client.getSystemUpdates).toHaveBeenCalledWith("dev", true);
    expect(vault.signWriteEnvelope).not.toHaveBeenCalled();
    expect(client.startFleetUpdate).not.toHaveBeenCalled();

    tree = renderHarness(() => SystemUpdatesSection(props));
    const alerts = findElements(tree, (el) => el.props.role === "alert").map(extractText);
    expect(alerts.some((msg) => msg.includes("GitHub API timeout"))).toBe(true);
  });

  it("does not trigger an extra getSystemUpdates refresh on immutable release channel updates", async () => {
    const rel = makeReleaseResponse();
    const client = makeStubClient();
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      initialTab: "release",
      initialReleaseData: rel,
    };

    const tree = renderHarness(() => SystemUpdatesSection(props));
    (findUpdateButton(tree).props.onClick as () => void)();
    await flushMicrotasks();

    expect(client.getSystemUpdates).not.toHaveBeenCalled();
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "hub",
      ActionHubSelfUpdate,
      expect.objectContaining({
        version: "v0.2.0",
        sha256: "1111111111111111111111111111111111111111111111111111111111111111",
      })
    );
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-mac",
      ActionSelfUpdate,
      expect.objectContaining({
        version: "v0.2.0",
        sha256: "2222222222222222222222222222222222222222222222222222222222222222",
      })
    );
    expect(client.startFleetUpdate).toHaveBeenCalledTimes(1);
    const submitted = client.startFleetUpdate.mock.calls[0]![0] as FleetUpdateRequest;
    expect(submitted.channel).toBe("release");
    expect(submitted.version).toBe("v0.2.0");
  });

  it("reports onReleaseStatusChange(false) and omits Release tab dot when only ineligible Windows node is behind", async () => {
    const baseRelease = makeReleaseResponse();
    const windowsOnlyBehind: SystemUpdatesResponse = {
      ...baseRelease,
      hub: { ...baseRelease.hub, version: "v0.2.0", update_available: false },
      machines: [
        { ...baseRelease.machines[0]!, version: "v0.2.0", update_available: false },
        {
          role: "agent",
          machine_id: "m-win",
          name: "Windows Box",
          online: true,
          mode: "control",
          version: "v0.1.0",
          channel: "release",
          os: "windows",
          arch: "amd64",
          update_available: true,
          eligible: false,
          ineligible_reason: "self-update on Windows is managed by Hydra Desktop",
          artifact: undefined,
        },
      ],
    };

    const onReleaseStatusChange = vi.fn();
    const client = makeStubClient({
      getSystemUpdates: vi.fn().mockResolvedValue(windowsOnlyBehind),
    });
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      onReleaseStatusChange,
      initialTab: "release",
    };

    renderHarness(() => SystemUpdatesSection(props));
    await flushMicrotasks();

    expect(client.getSystemUpdates).toHaveBeenCalledWith("release", false);
    expect(onReleaseStatusChange).toHaveBeenCalledWith(false, windowsOnlyBehind);

    const tree = renderHarness(() => SystemUpdatesSection(props));
    const releaseTab = findElements(
      tree,
      (el) => el.type === "button" && el.props.role === "tab" && extractText(el).includes("Release")
    )[0]!;
    const tabDots = findElements(
      releaseTab,
      (el) =>
        el.type === "span" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("bg-warning-solid")
    );
    expect(tabDots).toHaveLength(0);

    const details = findElements(tree, (el) => el.type === UpdateChannelDetails)[0]!;
    expect(details.props.releaseUpdateAvailable).toBe(false);

    const checklist = findElements(tree, (el) => el.type === FleetTargetsChecklist)[0]!;
    expect(checklist.props.selection).toEqual({ selectHub: false, selectedMachineIds: [] });
    expect((checklist.props.machines as SystemUpdatesResponse["machines"]).map((m) => m.machine_id)).toContain(
      "m-win"
    );
  });

  it("reports onReleaseStatusChange(true) and renders Release tab dot when an eligible node has an update", async () => {
    const eligibleBehind = makeReleaseResponse();
    eligibleBehind.hub = { ...eligibleBehind.hub, version: "v0.2.0", update_available: false };

    const onReleaseStatusChange = vi.fn();
    const client = makeStubClient({
      getSystemUpdates: vi.fn().mockResolvedValue(eligibleBehind),
    });
    const vault = makeStubVault();
    const props: SystemUpdatesSectionProps = {
      client,
      vault,
      machines: [mockMachine],
      sessions: [],
      onRequestUnlock: vi.fn(),
      onReleaseStatusChange,
      initialTab: "release",
    };

    renderHarness(() => SystemUpdatesSection(props));
    await flushMicrotasks();

    expect(onReleaseStatusChange).toHaveBeenCalledWith(true, eligibleBehind);

    const tree = renderHarness(() => SystemUpdatesSection(props));
    const releaseTab = findElements(
      tree,
      (el) => el.type === "button" && el.props.role === "tab" && extractText(el).includes("Release")
    )[0]!;
    const tabDots = findElements(
      releaseTab,
      (el) =>
        el.type === "span" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("bg-warning-solid")
    );
    expect(tabDots).toHaveLength(1);

    const details = findElements(tree, (el) => el.type === UpdateChannelDetails)[0]!;
    expect(details.props.releaseUpdateAvailable).toBe(true);
  });
});
