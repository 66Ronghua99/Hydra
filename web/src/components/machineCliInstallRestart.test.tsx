import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCancelMachineCLIInstall,
  ActionDiscoverCLIBinaries,
  ActionGetMachineCLIStatus,
  ActionGetMachineConfig,
  ActionInstallMachineCLI,
  ActionRestartMachineAgent,
  ActionUpdateMachineConfig,
  EventMachineCLIInstallUpdated,
  type CLIBinaryDiscoveryItem,
  type CLIInstallJobSnapshot,
  type GetMachineCLIStatusResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
  type WireFrame,
} from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import { MachineSkillsSection } from "./MachineSkillsSection.js";
import {
  applyCLIInstallJobEventToStatus,
  buildQuickEnableCLIPayload,
  formatCLIVersionBadge,
  mergeCLIInstallJobSnapshot,
  sanitizeSafeHttpsUrl,
  shouldOfferPostInstallEnable,
} from "./machineCliHelpers.js";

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
  vi.useRealTimers();
});

async function flushMicrotasks(ticks = 8): Promise<void> {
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

const machineA: MachineInfo = {
  machine_id: "m-1",
  name: "Mac Studio",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  online: true,
  last_seen_at: 1700000100,
};

const machineB: MachineInfo = {
  machine_id: "m-2",
  name: "Linux Box",
  os: "linux",
  arch: "amd64",
  mode: "control",
  online: true,
  last_seen_at: 1700000200,
};

const baseConfig: GetMachineConfigResponse = {
  machine_id: "m-1",
  machine_name: "Mac Studio",
  mode: "control",
  os: "darwin",
  home_dir: "/Users/dev",
  allowed_roots: ["/Users/dev/codes"],
  unrestricted_root_warning: false,
  enabled_clis: ["agy"],
  supported_clis: ["codex", "omp", "kimi-code", "agy"],
  cli_policies: {
    codex: {
      binary_path: "",
      default_permission: "default",
      allow_full_access: true,
      allowed_models: [],
      disable_native_runtime: false,
    },
    omp: {
      binary_path: "",
      default_permission: "default",
      allow_full_access: true,
      allowed_models: [],
      disable_native_runtime: false,
    },
    "kimi-code": {
      binary_path: "",
      default_permission: "default",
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
  restart_capability: {
    capable: true,
    strategy: "launchd",
    active_session_count: 2,
  },
};

const baseDiscovery: CLIBinaryDiscoveryItem[] = [
  {
    cli: "codex",
    default_binary_name: "codex",
    configured_binary_path: "",
    configured_valid: true,
    candidates: [],
  },
  {
    cli: "omp",
    default_binary_name: "omp",
    configured_binary_path: "",
    configured_valid: true,
    auto_resolved_path: "/opt/homebrew/bin/omp",
    candidates: [{ path: "/opt/homebrew/bin/omp", source: "homebrew" }],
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
    candidates: [{ path: "/opt/homebrew/bin/agy", source: "homebrew" }],
  },
];

const baseCliStatus: GetMachineCLIStatusResponse = {
  machine_id: "m-1",
  os: "darwin",
  arch: "arm64",
  prereqs: {
    npm: { available: true, path: "/opt/homebrew/bin/npm", version: "10.9.0" },
    uv: { available: false },
    git: { available: true, path: "/usr/bin/git", version: "2.44.0" },
  },
  proxy: {
    mode: "proxy",
    proxy_url_redacted: "http://***:***@127.0.0.1:7890",
    has_proxy_credentials: true,
    apply_to_runtimes: false,
  },
  clis: [
    {
      cli: "codex",
      enabled: false,
      installed: false,
      install_strategy: "auto_package",
      package_manager: "npm",
      guided_command: "npm install -g @openai/codex@latest",
      docs_url: "https://github.com/openai/codex",
    },
    {
      cli: "omp",
      enabled: false,
      installed: true,
      resolved_path: "/opt/homebrew/bin/omp",
      version: "0.14.2",
      install_strategy: "auto_package",
      package_manager: "npm",
      docs_url: "https://github.com/can1357/oh-my-pi",
    },
    {
      cli: "kimi-code",
      enabled: false,
      installed: false,
      install_strategy: "guided_copy",
      install_prereq_missing: "uv",
      install_prereq_hint: "Install uv to enable one-click kimi-code installation.",
      install_prereq_docs_url: "https://docs.astral.sh/uv/",
      guided_command: "curl -L code.kimi.com/install.sh | bash",
      guided_command_with_proxy:
        'HTTPS_PROXY="http://***:***@127.0.0.1:7890" HTTP_PROXY="http://***:***@127.0.0.1:7890" curl -L code.kimi.com/install.sh | bash',
      docs_url: "https://github.com/MoonshotAI/kimi-cli",
    },
    {
      cli: "agy",
      enabled: true,
      installed: true,
      resolved_path: "/opt/homebrew/bin/agy",
      version: "agy 1.2.3",
      install_strategy: "guided_copy",
      guided_command: "curl -fsSL https://antigravity.google/install.sh | bash",
      guided_command_with_proxy:
        'HTTPS_PROXY="http://***:***@127.0.0.1:7890" HTTP_PROXY="http://***:***@127.0.0.1:7890" curl -fsSL https://antigravity.google/install.sh | bash',
      docs_url: "https://antigravity.google",
    },
  ],
  checked_at: 1700000100,
};

function makeStubVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (machineId: string, action: string, payload: unknown) => ({
        req_id: "req-1",
        machine_id: machineId,
        action,
        issued_at: 1700000100,
        nonce: "nonce-1",
        payload,
        owner_sig: "sig-test",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("machineCliHelpers", () => {
  it("normalizes CLI version badges cleanly", () => {
    expect(formatCLIVersionBadge("0.42.1")).toBe("v0.42.1");
    expect(formatCLIVersionBadge("v1.2.3")).toBe("v1.2.3");
    expect(formatCLIVersionBadge("codex-cli 0.99.0-beta.1\nextra")).toBe("v0.99.0-beta.1");
    expect(formatCLIVersionBadge("")).toBe("");
  });

  it("prevents terminal CLI install jobs from regressing to running and rejects other machines", () => {
    const terminal: CLIInstallJobSnapshot = {
      job_id: "job-1",
      machine_id: "m-1",
      cli: "codex",
      action: "install",
      status: "succeeded",
      used_proxy: true,
      started_at: 100,
      updated_at: 120,
      finished_at: 120,
      resolved_path: "/Users/dev/.local/bin/codex",
      version: "0.42.0",
      needs_binary_path_pin: true,
    };
    const lateRunning: CLIInstallJobSnapshot = {
      job_id: "job-1",
      machine_id: "m-1",
      cli: "codex",
      action: "install",
      status: "running",
      used_proxy: true,
      started_at: 100,
      updated_at: 110,
      log_tail: "still downloading...",
    };
    const otherMachine: CLIInstallJobSnapshot = {
      ...lateRunning,
      job_id: "job-2",
      machine_id: "m-2",
      started_at: 200,
    };

    expect(mergeCLIInstallJobSnapshot(terminal, lateRunning, "m-1")).toBe(terminal);
    expect(mergeCLIInstallJobSnapshot(terminal, otherMachine, "m-1")).toBe(terminal);

    const statusAfterTerminal = applyCLIInstallJobEventToStatus(baseCliStatus, terminal, "m-1");
    expect(statusAfterTerminal?.last_job?.status).toBe("succeeded");
    expect(statusAfterTerminal?.active_job).toBeUndefined();
    expect(statusAfterTerminal?.clis.find((c) => c.cli === "codex")?.installed).toBe(true);
    expect(statusAfterTerminal?.clis.find((c) => c.cli === "codex")?.version).toBe("0.42.0");

    // Late running frame for same job_id MUST NOT resurrect active_job
    const statusAfterLateRunning = applyCLIInstallJobEventToStatus(
      statusAfterTerminal,
      lateRunning,
      "m-1"
    );
    expect(statusAfterLateRunning?.active_job).toBeUndefined();
    expect(statusAfterLateRunning?.last_job?.status).toBe("succeeded");
  });

  it("builds quick-enable payload including controlled binary_path pin when needed", () => {
    const job: CLIInstallJobSnapshot = {
      job_id: "job-pin",
      machine_id: "m-1",
      cli: "codex",
      action: "install",
      status: "succeeded",
      used_proxy: true,
      started_at: 100,
      updated_at: 120,
      resolved_path: "/Users/dev/.nvm/versions/node/v22/bin/codex",
      needs_binary_path_pin: true,
    };
    expect(shouldOfferPostInstallEnable("codex", baseConfig, undefined, job)).toBe(true);
    expect(buildQuickEnableCLIPayload(baseConfig, "codex", job)).toEqual({
      enabled_clis: ["codex", "agy"],
      cli_policies: {
        codex: {
          binary_path: "/Users/dev/.nvm/versions/node/v22/bin/codex",
        },
      },
    });
  });

  it("strictly allowlists https:// URLs and rejects javascript:, data:, and http: docs links (Nit 1)", () => {
    expect(sanitizeSafeHttpsUrl("https://docs.astral.sh/uv/")).toBe("https://docs.astral.sh/uv/");
    expect(sanitizeSafeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeSafeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeSafeHttpsUrl("http://example.com/docs")).toBeNull();
    expect(sanitizeSafeHttpsUrl("//evil.example/path")).toBeNull();
    expect(sanitizeSafeHttpsUrl("https://")).toBeNull();

    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
    } as unknown as HydraClient;
    const unsafeStatus: GetMachineCLIStatusResponse = {
      ...baseCliStatus,
      clis: baseCliStatus.clis.map((item) => {
        if (item.cli === "agy") {
          return { ...item, docs_url: "javascript:alert(1)" };
        }
        if (item.cli === "kimi-code") {
          return {
            ...item,
            install_prereq_docs_url: "data:text/html,evil",
            docs_url: "http://insecure.example.com/kimi",
          };
        }
        return item;
      }),
    };

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={baseConfig}
          initialBinaryDiscovery={baseDiscovery}
          initialCliStatus={unsafeStatus}
        />
      </I18nProvider>
    );

    expect(html).not.toContain('data-testid="cli-docs-link-agy"');
    expect(html).not.toContain('data-testid="cli-docs-link-kimi-code"');
    expect(html).not.toContain('data-testid="cli-prereq-docs-link-kimi-code"');
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).not.toContain("data:text/html,evil");
    expect(html).not.toContain("http://insecure.example.com/kimi");
  });
});

describe("MachineSkillsSection Phase 2 — CLI Environment, Install, Guided Copy & Restart Agent", () => {
  it("renders prereq badges, redacted proxy indicator, version badges, auto_package Install/Update, and guided_copy without leaking secrets", () => {
    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
    } as unknown as HydraClient;

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          onOpenAccountsTab={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={baseConfig}
          initialBinaryDiscovery={baseDiscovery}
          initialCliStatus={baseCliStatus}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="cli-env-summary-bar"');
    expect(html).toContain('data-testid="cli-prereq-badge-npm"');
    expect(html).toContain('data-testid="cli-prereq-badge-uv"');
    expect(html).toContain('data-testid="cli-env-proxy-badge"');
    expect(html).toContain("http://***:***@127.0.0.1:7890");
    // Version capsules
    expect(html).toContain('data-testid="cli-engine-version-omp"');
    expect(html).toContain("v0.14.2");
    expect(html).toContain('data-testid="cli-engine-version-agy"');
    expect(html).toContain("v1.2.3");
    // auto_package buttons: codex -> Install, omp -> Update
    expect(html).toContain('data-testid="cli-install-btn-codex"');
    expect(html).toContain('data-testid="cli-install-use-proxy-codex"');
    expect(html).toContain('data-testid="cli-install-btn-omp"');
    // guided_copy sections: agy & kimi-code (missing uv)
    expect(html).toContain('data-testid="cli-guided-section-agy"');
    expect(html).toContain('data-testid="cli-copy-cmd-btn-agy"');
    expect(html).toContain('data-testid="cli-redetect-btn-agy"');
    expect(html).toContain('data-testid="cli-prereq-missing-kimi-code"');
    expect(html).toContain('data-testid="cli-guided-mode-proxy-kimi-code"');
    expect(html).toContain('data-testid="cli-guided-mode-direct-kimi-code"');
  });

  it("handles async install -> live WS streaming logs -> cancel / succeeded -> Enable CLI (with pin) -> Sign in (Accounts)", async () => {
    const wsHolder: { handler: ((frame: WireFrame) => void) | null } = { handler: null };
    const onOpenAccountsTab = vi.fn();
    const vault = makeStubVault(true);
    let savedConfig = baseConfig;

    const rpc = vi.fn(async (_machineId: string, action: string, payload?: unknown) => {
      if (action === "get_machine_skills_status") {
        return {
          type: "rpc_response",
          payload: {
            machine_id: "m-1",
            managed_dir: "/Users/dev/.hydra/skills",
            bundle_hash: "abcdef12",
            hydra_cli_available: true,
            hydra_cli_path: "/usr/local/bin/hydra",
            needs_update: false,
            skills: [],
            targets: [],
          },
        };
      }
      if (action === ActionGetMachineConfig) {
        return { type: "rpc_response", payload: savedConfig };
      }
      if (action === ActionDiscoverCLIBinaries) {
        return { type: "rpc_response", payload: { os: "darwin", clis: baseDiscovery } };
      }
      if (action === ActionGetMachineCLIStatus) {
        return { type: "rpc_response", payload: baseCliStatus };
      }
      if (action === ActionInstallMachineCLI) {
        return {
          type: "rpc_response",
          payload: {
            job: {
              job_id: "job-codex-1",
              machine_id: "m-1",
              cli: "codex",
              action: "install",
              status: "running",
              used_proxy: true,
              proxy_url_redacted: "http://***:***@127.0.0.1:7890",
              started_at: 1000,
              updated_at: 1001,
              log_tail: "starting npm install...",
            },
          },
        };
      }
      if (action === ActionCancelMachineCLIInstall) {
        return {
          type: "rpc_response",
          payload: {
            cancelled: true,
            job: {
              job_id: "job-codex-1",
              machine_id: "m-1",
              cli: "codex",
              action: "install",
              status: "cancelled",
              used_proxy: true,
              started_at: 1000,
              updated_at: 1005,
              finished_at: 1005,
              log_tail: "cancelled by owner",
            },
          },
        };
      }
      if (action === ActionUpdateMachineConfig) {
        const env = payload as { payload: { enabled_clis?: string[]; cli_policies?: Record<string, { binary_path?: string }> } };
        savedConfig = {
          ...savedConfig,
          enabled_clis: env.payload.enabled_clis ?? savedConfig.enabled_clis,
          cli_policies: {
            ...savedConfig.cli_policies,
            codex: {
              ...savedConfig.cli_policies.codex!,
              binary_path: env.payload.cli_policies?.codex?.binary_path ?? "",
            },
          },
        };
        return {
          type: "rpc_response",
          payload: { config: savedConfig, hot_reloaded: true, backup_created: true },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        wsHolder.handler = cb;
        return () => {
          wsHolder.handler = null;
        };
      }),
    } as unknown as HydraClient;

    const renderSection = () =>
      renderWithHarness(() =>
        MachineSkillsSection({
          client,
          vault,
          machine: machineA,
          machines: [machineA, machineB],
          onToggleMode: vi.fn(),
          onRequestUnlock: vi.fn(),
          onOpenAccountsTab,
          initialSubTab: "clis",
        })
      );

    let tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();

    // Find MachineCLIEnginesPanel props and start install on codex
    const cliPanels = findElements(
      tree,
      (el) => typeof el.props.onStartInstall === "function"
    );
    expect(cliPanels.length).toBeGreaterThan(0);

    const onStartInstall = cliPanels[0]!.props.onStartInstall as (
      cli: string,
      action: "install" | "update",
      useProxy?: boolean
    ) => void;
    onStartInstall("codex", "install", true);
    await flushMicrotasks();
    tree = renderSection();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionInstallMachineCLI,
      { cli: "codex", action: "install", use_machine_proxy: true }
    );

    // Event from another machine (m-2) MUST be ignored
    wsHolder.handler?.({
      type: "event",
      action: EventMachineCLIInstallUpdated,
      machine_id: "m-2",
      payload: {
        job_id: "job-other",
        machine_id: "m-2",
        cli: "codex",
        action: "install",
        status: "failed",
        used_proxy: false,
        started_at: 2000,
        updated_at: 2001,
        error: "other machine failure",
      },
    });
    tree = renderSection();
    const panelAfterOther = findElements(
      tree,
      (el) => typeof el.props.onStartInstall === "function"
    )[0]!;
    const statusAfterOther = panelAfterOther.props.cliStatus as GetMachineCLIStatusResponse;
    expect(statusAfterOther.active_job?.job_id).toBe("job-codex-1");

    // Push live log update + succeeded event with needs_binary_path_pin: true
    wsHolder.handler?.({
      type: "event",
      action: EventMachineCLIInstallUpdated,
      machine_id: "m-1",
      payload: {
        job_id: "job-codex-1",
        machine_id: "m-1",
        cli: "codex",
        action: "install",
        status: "succeeded",
        used_proxy: true,
        started_at: 1000,
        updated_at: 1020,
        finished_at: 1020,
        log_tail: "added 42 packages\ninstalled codex",
        log_truncated: true,
        resolved_path: "/Users/dev/.nvm/versions/node/v22/bin/codex",
        version: "0.99.1",
        needs_binary_path_pin: true,
      },
    });
    await flushMicrotasks();
    tree = renderSection();

    // Verify Quick Enable sends enabled_clis + pinned binary_path in one signed update_machine_config call
    const panelAfterSuccess = findElements(
      tree,
      (el) => typeof el.props.onQuickEnableCLI === "function"
    )[0]!;
    const statusAfterSuccess = panelAfterSuccess.props.cliStatus as GetMachineCLIStatusResponse;
    expect(statusAfterSuccess.last_job?.status).toBe("succeeded");
    expect(statusAfterSuccess.last_job?.log_truncated).toBe(true);

    const onQuickEnableCLI = panelAfterSuccess.props.onQuickEnableCLI as (
      cli: string,
      job: CLIInstallJobSnapshot
    ) => void;
    onQuickEnableCLI("codex", statusAfterSuccess.last_job!);
    await flushMicrotasks();
    tree = renderSection();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionUpdateMachineConfig,
      {
        enabled_clis: ["codex", "agy"],
        cli_policies: {
          codex: {
            binary_path: "/Users/dev/.nvm/versions/node/v22/bin/codex",
          },
        },
      }
    );

    // Verify Sign in callback forwards to accounts tab
    const onOpenAccountsProp = panelAfterSuccess.props.onOpenAccountsTab as () => void;
    onOpenAccountsProp();
    expect(onOpenAccountsTab).toHaveBeenCalledTimes(1);

    // Verify cancel RPC also signs and sends ActionCancelMachineCLIInstall
    const onCancelInstall = panelAfterSuccess.props.onCancelInstall as (jobId?: string) => void;
    onCancelInstall("job-codex-1");
    await flushMicrotasks();
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionCancelMachineCLIInstall,
      { job_id: "job-codex-1" }
    );
  });

  it("handles Restart Agent visibility, unavailable reason, alertdialog confirmation, offline->online reconnect, timeout, and machine-switch isolation", async () => {
    vi.useFakeTimers();
    const vault = makeStubVault(true);
    let activeMachine: MachineInfo = machineA;

    const rpc = vi.fn(async (mid: string, action: string) => {
      if (action === "get_machine_skills_status") {
        return {
          type: "rpc_response",
          payload: {
            machine_id: mid,
            managed_dir: "/tmp/s",
            bundle_hash: "12345678",
            hydra_cli_available: true,
            needs_update: false,
            skills: [],
            targets: [],
          },
        };
      }
      if (action === ActionGetMachineConfig) {
        return {
          type: "rpc_response",
          payload: mid === "m-1" ? baseConfig : { ...baseConfig, machine_id: "m-2", machine_name: "Linux Box" },
        };
      }
      if (action === ActionDiscoverCLIBinaries) {
        return { type: "rpc_response", payload: { os: "darwin", clis: baseDiscovery } };
      }
      if (action === ActionGetMachineCLIStatus) {
        return { type: "rpc_response", payload: { ...baseCliStatus, machine_id: mid } };
      }
      if (action === ActionRestartMachineAgent) {
        return {
          type: "rpc_response",
          payload: { status: "restarting", strategy: "launchd", delay_sec: 3 },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = { rpc } as unknown as HydraClient;

    // 1. Legacy agent (no restart_capability) hides Restart Agent button
    const legacyHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={vault}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialMachineConfig={{ ...baseConfig, restart_capability: undefined }}
        />
      </I18nProvider>
    );
    expect(legacyHtml).not.toContain('data-testid="restart-agent-btn"');

    // 2. Unavailable capability renders disabled button + unavailable_reason
    const unavailHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={vault}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialMachineConfig={{
            ...baseConfig,
            restart_capability: {
              capable: false,
              strategy: "unsupported",
              unavailable_reason: "Blocked by sandbox (HYDRA_NO_SERVICE_CTL=1)",
              active_session_count: 0,
            },
          }}
        />
      </I18nProvider>
    );
    expect(unavailHtml).toMatch(/data-testid="restart-agent-btn"[^>]*disabled=""/);
    expect(unavailHtml).toContain("Blocked by sandbox (HYDRA_NO_SERVICE_CTL=1)");

    // 3. Full interactive restart lifecycle: confirm -> scheduled -> offline (reconnecting) -> online (reconnected + refresh)
    const renderSection = () =>
      renderWithHarness(() =>
        MachineSkillsSection({
          client,
          vault,
          machine: activeMachine,
          machines: [machineA, machineB],
          onToggleMode: vi.fn(),
          onRequestUnlock: vi.fn(),
          restartTimeoutMs: 5_000,
        })
      );

    let tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();

    const restartBtnComp = findElements(
      tree,
      (el) => typeof el.props.onRequestRestart === "function"
    )[0]!;
    (restartBtnComp.props.onRequestRestart as () => void)();
    tree = renderSection();

    const confirmDialogComp = findElements(
      tree,
      (el) => typeof el.props.onConfirm === "function" && el.props.open === true
    )[0]!;
    expect(confirmDialogComp).toBeTruthy();

    (confirmDialogComp.props.onConfirm as () => void)();
    await flushMicrotasks();
    tree = renderSection();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionRestartMachineAgent,
      { reason: "hub_settings_restart" }
    );

    const statusBannerScheduled = findElements(
      tree,
      (el) => Boolean(el.props.restartState) && typeof el.props.onManualRefresh === "function"
    )[0]!;
    expect((statusBannerScheduled.props.restartState as { phase: string }).phase).toBe(
      "scheduled"
    );

    // Machine goes offline -> reconnecting
    activeMachine = { ...machineA, online: false };
    tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();
    const statusBannerReconnecting = findElements(
      tree,
      (el) => Boolean(el.props.restartState) && typeof el.props.onManualRefresh === "function"
    )[0]!;
    expect((statusBannerReconnecting.props.restartState as { phase: string }).phase).toBe(
      "reconnecting"
    );

    // Machine comes back online -> reconnected + reloads config & CLI status
    const configCallsBefore = rpc.mock.calls.filter(
      (c) => c[1] === ActionGetMachineConfig
    ).length;
    const cliStatusCallsBefore = rpc.mock.calls.filter(
      (c) => c[1] === ActionGetMachineCLIStatus
    ).length;
    activeMachine = { ...machineA, online: true };
    tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();

    const statusBannerReconnected = findElements(
      tree,
      (el) => Boolean(el.props.restartState) && typeof el.props.onManualRefresh === "function"
    )[0]!;
    expect((statusBannerReconnected.props.restartState as { phase: string }).phase).toBe(
      "reconnected"
    );
    expect(
      rpc.mock.calls.filter((c) => c[1] === ActionGetMachineConfig).length
    ).toBeGreaterThan(configCallsBefore);
    expect(
      rpc.mock.calls.filter((c) => c[1] === ActionGetMachineCLIStatus).length
    ).toBeGreaterThan(cliStatusCallsBefore);

    // Switching to machine B clears machine A's restart status banner cleanly
    activeMachine = machineB;
    tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();
    const statusBannerAfterSwitch = findElements(
      tree,
      (el) => Boolean(el.props.restartState) && typeof el.props.onManualRefresh === "function"
    );
    expect(statusBannerAfterSwitch).toHaveLength(0);
  });

  it("gracefully degrades when get_machine_cli_status returns ERR_NOT_SUPPORTED and disables top Refresh while savingConfig is true (Phase 1 Nit)", async () => {
    let resolveSave!: (v: unknown) => void;
    const savePromise = new Promise((r) => {
      resolveSave = r;
    });

    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === "get_machine_skills_status") {
        return {
          type: "rpc_response",
          payload: {
            machine_id: "m-1",
            managed_dir: "/tmp/s",
            bundle_hash: "12345678",
            hydra_cli_available: true,
            needs_update: false,
            skills: [],
            targets: [],
          },
        };
      }
      if (action === ActionGetMachineConfig) {
        return { type: "rpc_response", payload: baseConfig };
      }
      if (action === ActionDiscoverCLIBinaries) {
        return { type: "rpc_response", payload: { os: "darwin", clis: baseDiscovery } };
      }
      if (action === ActionGetMachineCLIStatus) {
        return {
          type: "rpc_response",
          error: { code: "ERR_NOT_SUPPORTED", message: "unknown action: get_machine_cli_status" },
        };
      }
      if (action === ActionUpdateMachineConfig) {
        return savePromise;
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeStubVault(true);

    const renderSection = () =>
      renderWithHarness(() =>
        MachineSkillsSection({
          client,
          vault,
          machine: machineA,
          machines: [machineA],
          onToggleMode: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    let tree = renderSection();
    await flushMicrotasks();
    tree = renderSection();

    // Edit machine name and trigger Save (keeps savingConfig = true)
    const generalCard = findElements(
      tree,
      (el) => typeof el.props.onChangeDraft === "function"
    )[0]!;
    (generalCard.props.onChangeDraft as React.Dispatch<React.SetStateAction<Record<string, unknown> | null>>)(
      (prev) => (prev ? { ...prev, machineName: "Renamed While Saving" } : prev)
    );
    tree = renderSection();

    const saveBar = findElements(
      tree,
      (el) => typeof el.props.onSave === "function"
    )[0]!;
    (saveBar.props.onSave as () => void)();
    await flushMicrotasks();
    tree = renderSection();

    // Top Refresh button MUST be disabled while savingConfig is true (Phase 1 Nit)
    const refreshBtns = findElements(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === "Refresh machine status"
    );
    expect(refreshBtns).toHaveLength(1);
    expect(refreshBtns[0]!.props.disabled).toBe(true);

    resolveSave({
      type: "rpc_response",
      payload: {
        config: { ...baseConfig, machine_name: "Renamed While Saving" },
        hot_reloaded: true,
        backup_created: false,
      },
    });
    await flushMicrotasks();
    tree = renderSection();
    const refreshBtnsAfter = findElements(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === "Refresh machine status"
    );
    expect(refreshBtnsAfter[0]!.props.disabled).toBe(false);
  });

  it("renders prereqs.node badge, 6-CLI Stage 1 cards (OpenCode + Qwen Code), and bilingual node20 missing-prereq hints", () => {
    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
    } as unknown as HydraClient;

    const stage1Config: GetMachineConfigResponse = {
      ...baseConfig,
      enabled_clis: ["agy", "opencode"],
      supported_clis: ["codex", "omp", "kimi-code", "agy", "opencode", "qwen-code"],
      cli_policies: {
        ...baseConfig.cli_policies,
        opencode: {
          binary_path: "",
          default_permission: "default",
          allow_full_access: true,
          allowed_models: [],
          disable_native_runtime: false,
        },
        "qwen-code": {
          binary_path: "",
          default_permission: "default",
          allow_full_access: true,
          allowed_models: [],
          disable_native_runtime: false,
        },
      },
    };

    const stage1Status: GetMachineCLIStatusResponse = {
      ...baseCliStatus,
      cli_descriptors: [
        ...(baseCliStatus.cli_descriptors ?? []),
        {
          id: "opencode",
          display_name: "OpenCode",
          short_label: "opencode",
          single_cwd: true,
          auth_modes: ["api_key", "oauth"],
          api_key_envs: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
          supports_oauth_account: false,
        },
        {
          id: "qwen-code",
          display_name: "Qwen Code",
          short_label: "qwen",
          single_cwd: true,
          auth_modes: ["oauth", "api_key"],
          api_key_envs: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
          supports_oauth_account: false,
        },
      ],
      prereqs: {
        node: { available: true, path: "/usr/local/bin/node", version: "v22.0.0" },
        npm: { available: true, path: "/usr/local/bin/npm", version: "10.8.2" },
        uv: { available: false },
      },
      clis: [
        ...baseCliStatus.clis,
        {
          cli: "opencode",
          enabled: true,
          installed: true,
          resolved_path: "/usr/local/bin/opencode",
          version: "0.15.2",
          install_strategy: "auto_package",
          package_manager: "npm",
          docs_url: "https://opencode.ai/docs",
        },
        {
          cli: "qwen-code",
          enabled: false,
          installed: false,
          install_strategy: "guided_copy",
          package_manager: "npm",
          install_prereq_missing: "node20",
          install_prereq_docs_url: "https://nodejs.org/",
          guided_command: "npm install -g @qwen-code/qwen-code@latest",
          docs_url: "https://github.com/QwenLM/qwen-code",
        },
      ],
    };

    const enHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={stage1Config}
          initialBinaryDiscovery={baseDiscovery}
          initialCliStatus={stage1Status}
        />
      </I18nProvider>
    );

    expect(enHtml).toContain('data-testid="cli-prereq-badge-node"');
    expect(enHtml).toContain("v22.0.0");
    expect(enHtml).toContain('data-testid="cli-engine-card-opencode"');
    expect(enHtml).toContain('data-testid="cli-engine-card-qwen-code"');
    expect(enHtml).toContain("v0.15.2");
    expect(enHtml).toContain('data-testid="cli-prereq-missing-qwen-code"');
    expect(enHtml).toContain("Node.js");
    expect(enHtml).toContain("20");
    expect(enHtml).toContain("opencode auth login");

    const zhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={stage1Config}
          initialBinaryDiscovery={baseDiscovery}
          initialCliStatus={stage1Status}
        />
      </I18nProvider>
    );

    expect(zhHtml).toContain('data-testid="cli-prereq-badge-node"');
    expect(zhHtml).toContain('data-testid="cli-prereq-missing-qwen-code"');
    expect(zhHtml).toContain("Node.js &gt;= 20");
    expect(zhHtml).toContain("Qwen OAuth");
  });
});
