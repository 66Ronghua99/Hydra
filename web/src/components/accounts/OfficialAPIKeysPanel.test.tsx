import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionDeleteMachineAPIKey,
  ActionListMachineAPIKeys,
  ActionSetMachineAPIKey,
  type HydraClient,
  type MachineAPIKeyItem,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  OfficialAPIKeysPanel,
  validateAPIKeyDraft,
  type OfficialAPIKeysPanelProps,
} from "./OfficialAPIKeysPanel.js";
import { AccountsSettingsSection } from "./AccountsSettingsSection.js";
import { MachineCLIAuthHintRow } from "../MachineCLIInstallControls.js";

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
    if (!hookHarness.active) return actual.useState(init as never);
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
    if (!hookHarness.active) return actual.useRef(init as never);
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.active) return actual.useCallback(fn as never, deps as never);
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.active) return actual.useMemo(fn, deps as never);
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.active) return actual.useEffect(fn, deps as never);
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
  };
});

function renderWithHarness<T>(fn: () => T): T {
  hookHarness.active = true;
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = fn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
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

function findByTestId(
  node: React.ReactNode,
  testId: string
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const c of node) {
      const found = findByTestId(c, testId);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (props["data-testid"] === testId) {
    return node as React.ReactElement<Record<string, unknown>>;
  }
  return findByTestId(props.children as React.ReactNode, testId);
}

const machineA: MachineInfo = {
  machine_id: "m-a",
  name: "Mac Studio A",
  os: "darwin",
  mode: "control",
  online: true,
  last_seen_at: 1700000000,
};

const machineB: MachineInfo = {
  machine_id: "m-b",
  name: "Linux Server B",
  os: "linux",
  mode: "control",
  online: true,
  last_seen_at: 1700000000,
};

const sampleKeys: MachineAPIKeyItem[] = [
  {
    env_key: "OPENAI_API_KEY",
    provider_id: "openai",
    display_name: "OpenAI",
    source: "hydra_secret",
    masked_hint: "••••a9f2",
    consumers: ["codex", "omp"],
    updated_at: 1700000100,
  },
  {
    env_key: "MOONSHOT_API_KEY",
    provider_id: "moonshot",
    display_name: "Moonshot (Kimi)",
    source: "host_env",
    masked_hint: "••••77cd",
    consumers: ["omp", "kimi-code"],
  },
  {
    env_key: "DASHSCOPE_API_KEY",
    provider_id: "dashscope",
    display_name: "Alibaba DashScope (Qwen)",
    source: "unset",
    consumers: [],
  },
];

function makeVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (machineId: string, action: string, payload: unknown) => ({
        req_id: "req-1",
        machine_id: machineId,
        action,
        issued_at: 1700000000,
        nonce: "n1",
        payload,
        owner_sig: "sig",
      })
    ),
  } as unknown as VaultKeyManager;
}

describe("OfficialAPIKeysPanel & AccountsSettingsSection subtabs", () => {
  it("validates API key drafts strictly (length 8..512 bytes, no control chars)", () => {
    expect(validateAPIKeyDraft("")).toBe("empty");
    expect(validateAPIKeyDraft("short77")).toBe("too_short");
    expect(validateAPIKeyDraft("a".repeat(513))).toBe("too_long");
    expect(validateAPIKeyDraft("sk-valid\nnewline")).toBe("control_chars");
    expect(validateAPIKeyDraft("sk-proj-valid-1234")).toBeNull();
  });

  it("defaults AccountsSettingsSection to OAuth Accounts (preserving disabled notice) and allows Official API Keys even when OAuth accounts are disabled", () => {
    const client = {
      listCLIAccounts: vi.fn(async () => ({ payload: { enabled: false, clis: [] } })),
      subscribeEvent: vi.fn(() => () => {}),
      rpc: vi.fn(async () => ({ payload: { machine_id: "m-a", keys: sampleKeys } })),
    } as unknown as HydraClient;
    const vault = makeVault(true);

    const oauthDefaultHtml = renderToStaticMarkup(
      <AccountsSettingsSection
        client={client}
        vault={vault}
        machine={machineA}
        onRequestUnlock={vi.fn()}
        initialData={{
          machine_id: "m-a",
          enabled: false,
          allow_remote_login: false,
          keepalive_interval_sec: 1800,
          clis: [],
        }}
      />
    );
    expect(oauthDefaultHtml).toContain('data-testid="accounts-tab-oauth"');
    expect(oauthDefaultHtml).toContain('data-testid="accounts-tab-api-keys"');
    expect(oauthDefaultHtml).toContain("Account Manager Disabled");
    expect(oauthDefaultHtml).not.toContain('data-testid="official-api-keys-panel"');

    // Switching to api_keys works cleanly even when OAuth accounts.enabled === false
    const apiKeysHtml = renderToStaticMarkup(
      <AccountsSettingsSection
        client={client}
        vault={vault}
        machine={machineA}
        onRequestUnlock={vi.fn()}
        initialSubtab="api_keys"
        initialData={{
          machine_id: "m-a",
          enabled: false,
          allow_remote_login: false,
          keepalive_interval_sec: 1800,
          clis: [],
        }}
        initialAPIKeys={sampleKeys}
      />
    );
    expect(apiKeysHtml).toContain('data-testid="official-api-keys-panel"');
    expect(apiKeysHtml).toContain('data-testid="api-key-row-OPENAI_API_KEY"');
    expect(apiKeysHtml).toContain("••••a9f2");
    expect(apiKeysHtml).toContain("Configured (Hydra)");
    expect(apiKeysHtml).toContain("Host Env");
    expect(apiKeysHtml).toContain('data-testid="api-key-reserved-DASHSCOPE_API_KEY"');
    expect(apiKeysHtml).toContain('data-testid="api-key-clear-btn-OPENAI_API_KEY"');
    expect(apiKeysHtml).not.toContain('data-testid="api-key-clear-btn-MOONSHOT_API_KEY"');
  });

  it("handles write-only Set/Clear flows, immediately wipes input memory, and disables writes in readonly mode", async () => {
    const rpc = vi.fn(async (_mid: string, action: string) => {
      if (action === ActionSetMachineAPIKey) {
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            item: {
              env_key: "DASHSCOPE_API_KEY",
              provider_id: "dashscope",
              display_name: "Alibaba DashScope (Qwen)",
              source: "hydra_secret",
              masked_hint: "••••99ff",
              consumers: [],
              updated_at: 1700000500,
            },
          },
        };
      }
      if (action === ActionDeleteMachineAPIKey) {
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            item: {
              env_key: "OPENAI_API_KEY",
              provider_id: "openai",
              display_name: "OpenAI",
              source: "host_env",
              masked_hint: "••••1122",
              consumers: ["codex", "omp"],
            },
          },
        };
      }
      return { type: "rpc_response", payload: { machine_id: "m-a", keys: sampleKeys } };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);

    const props: OfficialAPIKeysPanelProps = {
      client,
      vault,
      machine: machineA,
      onRequestUnlock: vi.fn(),
      initialKeys: sampleKeys,
    };

    let tree = renderWithHarness(() => OfficialAPIKeysPanel(props));

    // Open write-only password editor for DASHSCOPE_API_KEY
    (findByTestId(tree, "api-key-edit-btn-DASHSCOPE_API_KEY")!.props.onClick as () => void)();
    tree = renderWithHarness(() => OfficialAPIKeysPanel(props));

    const inputEl = findByTestId(tree, "api-key-input-DASHSCOPE_API_KEY")!;
    expect(inputEl.props.type).toBe("password");
    (inputEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "sk-dash-super-secret-99ff" },
    });
    tree = renderWithHarness(() => OfficialAPIKeysPanel(props));

    // Click Save -> signs ActionSetMachineAPIKey, wipes draftValue immediately, updates mask
    (findByTestId(tree, "api-key-save-btn-DASHSCOPE_API_KEY")!.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    tree = renderWithHarness(() => OfficialAPIKeysPanel(props));

    expect(rpc).toHaveBeenCalledWith(
      "m-a",
      ActionSetMachineAPIKey,
      expect.objectContaining({
        payload: { env_key: "DASHSCOPE_API_KEY", value: "sk-dash-super-secret-99ff" },
      })
    );
    expect(findByTestId(tree, "api-key-input-DASHSCOPE_API_KEY")).toBeNull();
    expect(findByTestId(tree, "api-key-mask-DASHSCOPE_API_KEY")!.props.children).toBe("••••99ff");

    // Clear OPENAI_API_KEY -> confirmation -> falls back to Host Env
    (findByTestId(tree, "api-key-clear-btn-OPENAI_API_KEY")!.props.onClick as () => void)();
    tree = renderWithHarness(() => OfficialAPIKeysPanel(props));
    (
      findByTestId(tree, "api-key-clear-confirm-OPENAI_API_KEY")!.props.onClick as () => void
    )();
    await new Promise((r) => setTimeout(r, 0));
    tree = renderWithHarness(() => OfficialAPIKeysPanel(props));

    expect(rpc).toHaveBeenCalledWith(
      "m-a",
      ActionDeleteMachineAPIKey,
      expect.objectContaining({ payload: { env_key: "OPENAI_API_KEY" } })
    );
    expect(findByTestId(tree, "api-key-status-OPENAI_API_KEY")!.props.children).toBe("Host Env");

    // Readonly mode disables edit & clear buttons
    const roHtml = renderToStaticMarkup(
      <OfficialAPIKeysPanel
        client={client}
        vault={vault}
        machine={{ ...machineA, mode: "readonly" }}
        onRequestUnlock={vi.fn()}
        initialKeys={sampleKeys}
      />
    );
    expect(roHtml).toContain('data-testid="api-keys-readonly-banner"');
    expect(roHtml).toMatch(/data-testid="api-key-edit-btn-OPENAI_API_KEY"[^>]*disabled=""/);
    expect(roHtml).toMatch(/data-testid="api-key-clear-btn-OPENAI_API_KEY"[^>]*disabled=""/);
  });

  it("isolates machine switches (drops late RPC responses & clears typed secret) and degrades gracefully on legacy ERR_NOT_SUPPORTED", async () => {
    let resolveMachineA!: (v: unknown) => void;
    const rpc = vi.fn((mid: string, action: string) => {
      if (action === ActionListMachineAPIKeys && mid === "m-a") {
        return new Promise((resolve) => {
          resolveMachineA = resolve;
        });
      }
      return Promise.resolve({
        type: "rpc_response",
        error: { code: "ERR_NOT_SUPPORTED", message: "unknown action list_machine_api_keys" },
      });
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault(true);

    // Mount on machine A (slow response pending)
    renderWithHarness(() =>
      OfficialAPIKeysPanel({
        client,
        vault,
        machine: machineA,
        onRequestUnlock: vi.fn(),
      })
    );

    // Switch immediately to machine B (legacy unsupported)
    renderWithHarness(() =>
      OfficialAPIKeysPanel({
        client,
        vault,
        machine: machineB,
        onRequestUnlock: vi.fn(),
      })
    );
    await new Promise((r) => setTimeout(r, 0));

    // Late response from machine A arrives after switch to machine B -> MUST be discarded!
    resolveMachineA({
      type: "rpc_response",
      payload: { machine_id: "m-a", keys: sampleKeys },
    });
    await new Promise((r) => setTimeout(r, 0));

    const treeB = renderWithHarness(() =>
      OfficialAPIKeysPanel({
        client,
        vault,
        machine: machineB,
        onRequestUnlock: vi.fn(),
      })
    );
    expect(findByTestId(treeB, "api-keys-legacy-unsupported")).not.toBeNull();
    expect(findByTestId(treeB, "api-key-row-OPENAI_API_KEY")).toBeNull();
  });

  it("renders MachineCLIAuthHintRow with API Key Ready pill and direct OAuth / API Keys jumps", () => {
    const onOpenAccountsTab = vi.fn();
    const codexHtml = renderToStaticMarkup(
      <MachineCLIAuthHintRow
        cli="codex"
        descriptor={{
          id: "codex",
          display_name: "Codex",
          short_label: "codex",
          single_cwd: false,
          auth_modes: ["oauth", "api_key"],
          api_key_envs: ["OPENAI_API_KEY"],
          supports_oauth_account: true,
        }}
        apiKeys={sampleKeys}
        onOpenAccountsTab={onOpenAccountsTab}
      />
    );
    expect(codexHtml).toContain('data-testid="cli-auth-hint-codex"');
    expect(codexHtml).toContain('data-testid="cli-auth-api-key-ready-codex"');
    expect(codexHtml).toContain('data-testid="cli-auth-open-oauth-codex"');
    expect(codexHtml).toContain('data-testid="cli-auth-open-api-keys-codex"');

    const agyHtml = renderToStaticMarkup(
      <MachineCLIAuthHintRow
        cli="agy"
        descriptor={{
          id: "agy",
          display_name: "AGY",
          short_label: "agy",
          single_cwd: false,
          auth_modes: ["oauth"],
          api_key_envs: [],
          supports_oauth_account: true,
        }}
        apiKeys={sampleKeys}
        onOpenAccountsTab={onOpenAccountsTab}
      />
    );
    expect(agyHtml).toContain('data-testid="cli-auth-open-oauth-agy"');
    expect(agyHtml).not.toContain('data-testid="cli-auth-open-api-keys-agy"');

    // Stage 1: OpenCode & Qwen Code auth hints + DASHSCOPE_API_KEY consumers
    const opencodeHtml = renderToStaticMarkup(
      <MachineCLIAuthHintRow
        cli="opencode"
        descriptor={{
          id: "opencode",
          display_name: "OpenCode",
          short_label: "opencode",
          single_cwd: true,
          auth_modes: ["api_key", "oauth"],
          api_key_envs: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
          supports_oauth_account: false,
        }}
        apiKeys={[]}
        onOpenAccountsTab={onOpenAccountsTab}
      />
    );
    expect(opencodeHtml).toContain("opencode auth login");
    expect(opencodeHtml).toContain('data-testid="cli-auth-open-api-keys-opencode"');

    const qwenHtml = renderToStaticMarkup(
      <MachineCLIAuthHintRow
        cli="qwen-code"
        descriptor={{
          id: "qwen-code",
          display_name: "Qwen Code",
          short_label: "qwen",
          single_cwd: true,
          auth_modes: ["oauth", "api_key"],
          api_key_envs: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
          supports_oauth_account: false,
        }}
        apiKeys={[]}
        onOpenAccountsTab={onOpenAccountsTab}
      />
    );
    expect(qwenHtml).toContain("Qwen OAuth");
    expect(qwenHtml).toContain('data-testid="cli-auth-open-api-keys-qwen-code"');

    const dashscopeWithConsumersHtml = renderToStaticMarkup(
      <OfficialAPIKeysPanel
        client={{ rpc: vi.fn() } as unknown as HydraClient}
        vault={makeVault(true)}
        machine={machineA}
        onRequestUnlock={vi.fn()}
        initialKeys={[
          {
            env_key: "DASHSCOPE_API_KEY",
            provider_id: "dashscope",
            display_name: "Alibaba DashScope (Qwen)",
            source: "unset",
            consumers: ["opencode", "qwen-code"],
          },
        ]}
      />
    );
    expect(dashscopeWithConsumersHtml).toContain('data-agent-icon="opencode"');
    expect(dashscopeWithConsumersHtml).toContain('data-agent-icon="qwen-code"');
    expect(dashscopeWithConsumersHtml).toContain(">opencode<");
    expect(dashscopeWithConsumersHtml).toContain(">qwen<");
  });
});
