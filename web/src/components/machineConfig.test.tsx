import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionDiscoverCLIBinaries,
  ActionGetMachineConfig,
  ActionUpdateMachineConfig,
  type CLIBinaryDiscoveryItem,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import { MachineSkillsSection } from "./MachineSkillsSection.js";
import { MachineCLIEnginesPanel } from "./MachineConfigPanels.js";
import {
  buildUpdateMachineConfigPayload,
  classifyRootBadge,
  createMachineConfigDraft,
  hasNewlyAddedBroadRoot,
  isBroadRootPath,
  isLegacyUnsupportedError,
  isMachineConfigDirty,
} from "./machineConfigHelpers.js";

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
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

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
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

const sampleMachine: MachineInfo = {
  machine_id: "m-1",
  name: "Mac Studio",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  online: true,
  last_seen_at: 1700000100,
};

const sampleConfig: GetMachineConfigResponse = {
  machine_id: "m-1",
  machine_name: "Mac Studio",
  mode: "control",
  os: "darwin",
  home_dir: "/Users/dev",
  config_path: "/Users/dev/.hydra/config.yaml",
  allowed_roots: ["/Users/dev/codes"],
  unrestricted_root_warning: false,
  enabled_clis: ["codex", "agy"],
  supported_clis: ["codex", "omp", "kimi-code", "agy"],
  cli_policies: {
    codex: {
      binary_path: "",
      default_permission: "full-access",
      allow_full_access: true,
      allowed_models: ["o3", "o4-mini"],
      disable_native_runtime: false,
    },
    omp: {
      binary_path: "/opt/custom/omp-wrapper",
      default_permission: "default",
      allow_full_access: false,
      allowed_models: [],
      disable_native_runtime: false,
    },
    "kimi-code": {
      binary_path: "",
      default_permission: "workspace-write",
      allow_full_access: true,
      allowed_models: [],
      disable_native_runtime: false,
    },
    agy: {
      binary_path: "/opt/homebrew/bin/agy",
      default_permission: "default",
      allow_full_access: true,
      allowed_models: [],
      disable_native_runtime: false,
    },
  },
};

const sampleDiscovery: CLIBinaryDiscoveryItem[] = [
  {
    cli: "codex",
    default_binary_name: "codex",
    configured_binary_path: "",
    configured_valid: true,
    auto_resolved_path: "/opt/homebrew/bin/codex",
    candidates: [
      { path: "/opt/homebrew/bin/codex", source: "homebrew", is_auto_default: true },
      { path: "/usr/local/bin/codex", source: "usr_local" },
    ],
  },
  {
    cli: "omp",
    default_binary_name: "omp",
    configured_binary_path: "/opt/custom/omp-wrapper",
    configured_valid: true,
    candidates: [],
  },
  {
    cli: "kimi-code",
    default_binary_name: "kimi",
    configured_binary_path: "",
    configured_valid: true,
    candidates: [],
  },
  {
    cli: "agy",
    default_binary_name: "agy",
    configured_binary_path: "/opt/homebrew/bin/agy",
    configured_valid: true,
    auto_resolved_path: "/opt/homebrew/bin/agy",
    candidates: [
      { path: "/opt/homebrew/bin/agy", source: "homebrew", is_auto_default: true },
    ],
  },
];

function makeStubClient() {
  const rpc = vi.fn(async (_m: string, action: string) => {
    if (action === ActionGetMachineConfig) {
      return { type: "rpc_response", payload: sampleConfig };
    }
    if (action === ActionDiscoverCLIBinaries) {
      return { type: "rpc_response", payload: { os: "darwin", clis: sampleDiscovery } };
    }
    return { type: "rpc_response", payload: {} };
  });
  return {
    client: { rpc } as unknown as HydraClient,
    rpc,
  };
}

function makeStubVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (_machineId: string, _action: string, payload: unknown) => ({
        payload,
        signature: "sig-test",
        timestamp: 1700000100,
        nonce: "nonce-1",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("machineConfigHelpers", () => {
  it("classifies broad roots and only flags newly added broad roots", () => {
    expect(isBroadRootPath("/", "/Users/dev")).toBe(true);
    expect(isBroadRootPath("C:\\", "C:\\Users\\dev")).toBe(true);
    expect(isBroadRootPath("/Users/dev/", "/Users/dev")).toBe(true);
    expect(isBroadRootPath("/Users/dev/codes", "/Users/dev")).toBe(false);

    expect(classifyRootBadge("/", "/Users/dev")).toBe("fs_root");
    expect(classifyRootBadge("/Users/dev", "/Users/dev")).toBe("home");
    expect(classifyRootBadge("/Users/dev/codes", "/Users/dev")).toBe("workspace");

    // Newly added `/` or `$HOME` is flagged
    expect(
      hasNewlyAddedBroadRoot(["/Users/dev/codes"], ["/Users/dev/codes", "/"], "/Users/dev")
    ).toEqual(["/"]);
    expect(
      hasNewlyAddedBroadRoot(
        ["/Users/dev/codes"],
        ["/Users/dev/codes", "/Users/dev"],
        "/Users/dev"
      )
    ).toEqual(["/Users/dev"]);

    // Already-present `/` is NOT re-flagged when adding a normal child directory
    expect(
      hasNewlyAddedBroadRoot(["/"], ["/", "/Users/dev/codes"], "/Users/dev")
    ).toEqual([]);
  });

  it("builds minimal dirty patches and sends explicit empty array when clearing allowed_models", () => {
    const draft = createMachineConfigDraft(sampleConfig);
    expect(isMachineConfigDirty(sampleConfig, draft)).toBe(false);
    expect(buildUpdateMachineConfigPayload(sampleConfig, draft, false)).toBeNull();

    const edited = {
      ...draft,
      machineName: "Mac Studio M4",
      allowedRoots: ["/Users/dev/codes", "/"],
      cliPolicies: {
        ...draft.cliPolicies,
        codex: {
          ...draft.cliPolicies.codex!,
          binary_path: "/usr/local/bin/codex",
          allowed_models_text: "",
        },
      },
    };
    expect(isMachineConfigDirty(sampleConfig, edited)).toBe(true);
    expect(buildUpdateMachineConfigPayload(sampleConfig, edited, true)).toEqual({
      machine_name: "Mac Studio M4",
      allowed_roots: ["/Users/dev/codes", "/"],
      confirm_broad_root: true,
      cli_policies: {
        codex: {
          binary_path: "/usr/local/bin/codex",
          allowed_models: [],
        },
      },
    });

    expect(isLegacyUnsupportedError("ERR_NOT_SUPPORTED", "")).toBe(true);
    expect(isLegacyUnsupportedError("ERR_BAD_REQUEST", "unknown action: get_machine_config")).toBe(
      true
    );
    expect(isLegacyUnsupportedError("ERR_BAD_REQUEST", "machine_name cannot be empty")).toBe(
      false
    );
  });
});

describe("MachineSkillsSection — General & Paths, CLI Engines, Skills, and legacy fallback", () => {
  it("keeps General & Paths as default tab with NetworkAccelCard, Machine Configuration, and Registered Fleet visible", () => {
    const { client } = makeStubClient();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={sampleMachine}
          machines={[sampleMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialMachineConfig={sampleConfig}
          initialBinaryDiscovery={sampleDiscovery}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="machine-subtab-general"');
    expect(html).toContain('data-testid="machine-subtab-clis"');
    expect(html).toContain('data-testid="machine-subtab-skills"');
    expect(html).toContain('data-testid="machine-config-general-card"');
    expect(html).toContain('data-testid="machine-config-name-input"');
    expect(html).toContain("/Users/dev/codes");
    // Only 1 root left -> remove button disabled
    expect(html).toMatch(/data-testid="machine-config-remove-root-0"[^>]*disabled=""/);
    // E2E compatibility: NetworkAccelCard & registered machines immediately rendered
    expect(html).toContain("Network &amp; Proxy Acceleration");
    expect(html).toContain('data-testid="registered-machine-row-m-1"');
  });

  it("renders CLI Engines with controlled Binary Path <select> only (zero free text input) and read-only custom local option", () => {
    const { client } = makeStubClient();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={sampleMachine}
          machines={[sampleMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={sampleConfig}
          initialBinaryDiscovery={sampleDiscovery}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="machine-cli-engines-panel"');
    expect(html).toContain('data-testid="cli-engines-rescan-btn"');
    expect(html).toContain('data-testid="cli-engine-card-codex"');
    expect(html).toContain('data-testid="cli-engine-card-omp"');
    expect(html).toContain('data-testid="cli-engine-card-kimi-code"');
    expect(html).toContain('data-testid="cli-engine-card-agy"');
    // Binary path MUST be a <select>, never an <input>
    expect(html).toMatch(/<select[^>]*data-testid="cli-engine-binary-codex"/);
    expect(html).toContain("/opt/homebrew/bin/codex (Homebrew)");
    expect(html).toContain("/usr/local/bin/codex (/usr/local)");
    // Non-candidate custom path shown only as read-only current option
    expect(html).toContain("/opt/custom/omp-wrapper (Custom local config)");
  });

  it("shows yellow update dot on Skills subtab when status.needs_update is true and disables saving in readonly mode", () => {
    const { client } = makeStubClient();
    const roMachine: MachineInfo = { ...sampleMachine, mode: "readonly" };
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={roMachine}
          machines={[roMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialMachineConfig={sampleConfig}
          initialStatus={{
            managed_dir: "/Users/dev/.hydra/skills",
            bundle_hash: "abcdef1234",
            needs_update: true,
            actrl_cli_available: true,
            actrl_cli_path: "/usr/local/bin/hydra",
            skills: [],
            targets: [],
          }}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="machine-subtab-skills-dot"');
    expect(html).toContain('data-testid="machine-config-readonly-hint"');
    expect(html).toMatch(/data-testid="machine-config-save-btn"[^>]*disabled=""/);
  });

  it("gracefully degrades on legacy agents returning ERR_NOT_SUPPORTED / unknown action without breaking other sections", () => {
    const { client } = makeStubClient();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={sampleMachine}
          machines={[sampleMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialLegacyUnsupported={true}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="machine-config-legacy-fallback"');
    expect(html).toContain("当前 Agent 暂不支持远程热配置");
    expect(html).toContain('data-testid="registered-machine-row-m-1"');
  });

  it("requires confirmation alertdialog for allow_full_access false->true but applies true->false immediately without dialog", () => {
    let draft = createMachineConfigDraft(sampleConfig);
    const setDraft: React.Dispatch<React.SetStateAction<typeof draft | null>> = (next) => {
      draft = (typeof next === "function" ? next(draft) : next) ?? draft;
    };

    const makeProps = () => ({
      machine: sampleMachine,
      config: sampleConfig,
      draft,
      discovery: sampleDiscovery,
      loadingConfig: false,
      rescanning: false,
      legacyUnsupported: false,
      loadError: "",
      isReadOnly: false,
      saving: false,
      onRescan: vi.fn(),
      onChangeDraft: setDraft,
    });

    // 1. codex starts allow_full_access=true, default_permission="full-access".
    //    Switching true -> false updates immediately with NO confirmation dialog and downgrades permission to "default".
    let tree = renderWithHarness(() => MachineCLIEnginesPanel(makeProps()));
    const codexToggle = findElements(
      tree,
      (el) => el.props["data-testid"] === "cli-engine-full-access-codex"
    )[0]!;
    (codexToggle.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    tree = renderWithHarness(() => MachineCLIEnginesPanel(makeProps()));
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "cli-full-access-confirm-dialog")
    ).toHaveLength(0);
    expect(draft.cliPolicies.codex?.allow_full_access).toBe(false);
    expect(draft.cliPolicies.codex?.default_permission).toBe("default");

    // 2. omp starts allow_full_access=false.
    //    Switching false -> true opens role="alertdialog" and does NOT enable until confirmed!
    const ompToggle = findElements(
      tree,
      (el) => el.props["data-testid"] === "cli-engine-full-access-omp"
    )[0]!;
    (ompToggle.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    tree = renderWithHarness(() => MachineCLIEnginesPanel(makeProps()));
    const dialogs = findElements(
      tree,
      (el) => el.props["data-testid"] === "cli-full-access-confirm-dialog"
    );
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.props.role).toBe("alertdialog");
    expect(draft.cliPolicies.omp?.allow_full_access).toBe(false);

    const confirmBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "cli-full-access-confirm-btn"
    )[0]!;
    (confirmBtn.props.onClick as () => void)();
    expect(draft.cliPolicies.omp?.allow_full_access).toBe(true);
  });

  it("prompts role='alertdialog' confirmation when adding '/' or home_dir and submits confirm_broad_root=true only after confirming", async () => {
    const { client, rpc } = makeStubClient();
    const updatedCfg: GetMachineConfigResponse = {
      ...sampleConfig,
      allowed_roots: ["/Users/dev/codes", "/"],
      unrestricted_root_warning: true,
    };
    rpc.mockImplementation(async (_m: string, action: string) => {
      if (action === ActionUpdateMachineConfig) {
        return {
          type: "rpc_response",
          payload: {
            config: updatedCfg,
            hot_reloaded: true,
            backup_created: true,
            warnings: ["Active codex turn continues with previous binary"],
          },
        };
      }
      if (action === ActionDiscoverCLIBinaries) {
        return { type: "rpc_response", payload: { os: "darwin", clis: sampleDiscovery } };
      }
      return { type: "rpc_response", payload: {} };
    });

    const props = {
      client,
      vault: makeStubVault(true),
      machine: sampleMachine,
      machines: [sampleMachine],
      onToggleMode: vi.fn(),
      onRequestUnlock: vi.fn(),
      initialMachineConfig: sampleConfig,
      initialBinaryDiscovery: sampleDiscovery,
    };

    let tree = renderWithHarness(() => MachineSkillsSection(props));

    // Mutate draft via MachineGeneralConfigCard's onChangeDraft to add broad root "/"
    const generalCardEl = findElements(
      tree,
      (el) => typeof el.props.onChangeDraft === "function" && "config" in el.props
    )[0]!;
    const onChangeDraft = generalCardEl.props.onChangeDraft as (
      updater: (prev: ReturnType<typeof createMachineConfigDraft> | null) => ReturnType<typeof createMachineConfigDraft> | null
    ) => void;
    onChangeDraft((prev) =>
      prev ? { ...prev, allowedRoots: [...prev.allowedRoots, "/"] } : prev
    );

    tree = renderWithHarness(() => MachineSkillsSection(props));
    const saveBarEl = findElements(
      tree,
      (el) => typeof el.props.onSave === "function" && "dirty" in el.props
    )[0]!;
    expect(saveBarEl.props.dirty).toBe(true);

    // Clicking Save opens broad-root alertdialog WITHOUT dispatching update_machine_config yet
    (saveBarEl.props.onSave as () => void)();
    expect(rpc).not.toHaveBeenCalledWith("m-1", ActionUpdateMachineConfig, expect.anything());

    tree = renderWithHarness(() => MachineSkillsSection(props));
    const broadDialog = findElements(
      tree,
      (el) => el.props["data-testid"] === "machine-broad-root-confirm-dialog"
    );
    expect(broadDialog).toHaveLength(1);
    expect(broadDialog[0]!.props.role).toBe("alertdialog");

    const confirmBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "machine-broad-root-confirm-btn"
    )[0]!;
    (confirmBtn.props.onClick as () => void)();
    await flushMicrotasks();

    expect(rpc).toHaveBeenCalledWith(
      "m-1",
      ActionUpdateMachineConfig,
      expect.objectContaining({
        payload: {
          allowed_roots: ["/Users/dev/codes", "/"],
          confirm_broad_root: true,
        },
      })
    );
  });

  it("discards late update_machine_config response from Machine A after switching to Machine B without leaving Saving stuck (MF-2)", async () => {
    const machineA: MachineInfo = {
      ...sampleMachine,
      machine_id: "m-a",
      name: "Machine A",
    };
    const machineB: MachineInfo = {
      ...sampleMachine,
      machine_id: "m-b",
      name: "Machine B",
    };
    const configA: GetMachineConfigResponse = {
      ...sampleConfig,
      machine_id: "m-a",
      machine_name: "Machine A",
      allowed_roots: ["/Users/dev/a"],
    };
    const configB: GetMachineConfigResponse = {
      ...sampleConfig,
      machine_id: "m-b",
      machine_name: "Machine B",
      allowed_roots: ["/Users/dev/b"],
    };

    const deferredSaveA: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    const rpc = vi.fn(async (targetMachineId: string, action: string) => {
      if (action === ActionGetMachineConfig) {
        return {
          type: "rpc_response",
          payload: targetMachineId === "m-a" ? configA : configB,
        };
      }
      if (action === ActionDiscoverCLIBinaries) {
        return { type: "rpc_response", payload: { os: "darwin", clis: sampleDiscovery } };
      }
      if (action === ActionUpdateMachineConfig && targetMachineId === "m-a") {
        return await new Promise((resolve) => {
          deferredSaveA.resolve = resolve;
        });
      }
      if (action === "get_machine_skills_status") {
        return {
          type: "rpc_response",
          payload: {
            managed_dir: "/Users/dev/.hydra/skills",
            bundle_hash: "abcdef12",
            needs_update: false,
            actrl_cli_available: true,
            actrl_cli_path: "/usr/local/bin/hydra",
            skills: [],
            targets: [],
          },
        };
      }
      return { type: "rpc_response", payload: {} };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeStubVault(true);

    const makeProps = (m: MachineInfo) => ({
      client,
      vault,
      machine: m,
      machines: [machineA, machineB],
      onToggleMode: vi.fn(),
      onRequestUnlock: vi.fn(),
    });

    // 1. Mount on Machine A and load Machine A's config
    let tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineA)));
    await flushMicrotasks();
    tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineA)));

    // Edit Machine A's name and click Save -> RPC stays pending
    const generalA = findElements(
      tree,
      (el) => typeof el.props.onChangeDraft === "function" && "config" in el.props
    )[0]!;
    (
      generalA.props.onChangeDraft as (
        fn: (prev: ReturnType<typeof createMachineConfigDraft> | null) => ReturnType<typeof createMachineConfigDraft> | null
      ) => void
    )((prev) => (prev ? { ...prev, machineName: "Machine A Renamed" } : prev));

    tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineA)));
    const saveBarA = findElements(
      tree,
      (el) => typeof el.props.onSave === "function" && "dirty" in el.props
    )[0]!;
    (saveBarA.props.onSave as () => void)();
    await flushMicrotasks(2);

    // Confirm Machine A is actively saving and RPC is in flight
    tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineA)));
    const savingBarA = findElements(
      tree,
      (el) => typeof el.props.onSave === "function" && "saving" in el.props
    )[0]!;
    expect(savingBarA.props.saving).toBe(true);
    expect(deferredSaveA.resolve).not.toBeNull();

    // 2. Switch to Machine B BEFORE Machine A's Save resolves
    renderWithHarness(() => MachineSkillsSection(makeProps(machineB)));
    await flushMicrotasks();
    tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineB)));

    const generalB = findElements(
      tree,
      (el) => typeof el.props.onChangeDraft === "function" && "config" in el.props
    )[0]!;
    expect((generalB.props.config as GetMachineConfigResponse).machine_id).toBe("m-b");
    expect((generalB.props.draft as ReturnType<typeof createMachineConfigDraft>).machineName).toBe(
      "Machine B"
    );

    const saveBarBBefore = findElements(
      tree,
      (el) => typeof el.props.onSave === "function" && "saving" in el.props
    )[0]!;
    expect(saveBarBBefore.props.saving).toBe(false);

    // 3. Now resolve Machine A's late Save response
    deferredSaveA.resolve?.({
      type: "rpc_response",
      payload: {
        config: { ...configA, machine_name: "Machine A Renamed" },
        hot_reloaded: true,
        backup_created: true,
        warnings: ["stale warning from A"],
      },
    });
    await flushMicrotasks();

    // Machine B's config, draft, saving state, and notices must remain 100% untouched
    tree = renderWithHarness(() => MachineSkillsSection(makeProps(machineB)));
    const generalBAfter = findElements(
      tree,
      (el) => typeof el.props.onChangeDraft === "function" && "config" in el.props
    )[0]!;
    expect((generalBAfter.props.config as GetMachineConfigResponse).machine_id).toBe("m-b");
    expect((generalBAfter.props.config as GetMachineConfigResponse).machine_name).toBe(
      "Machine B"
    );
    expect(
      (generalBAfter.props.draft as ReturnType<typeof createMachineConfigDraft>).allowedRoots
    ).toEqual(["/Users/dev/b"]);

    const saveBarBAfter = findElements(
      tree,
      (el) => typeof el.props.onSave === "function" && "saving" in el.props
    )[0]!;
    expect(saveBarBAfter.props.saving).toBe(false);
    expect(saveBarBAfter.props.saveNotice).toBe("");
    expect(saveBarBAfter.props.saveWarnings).toEqual([]);
  });
});
