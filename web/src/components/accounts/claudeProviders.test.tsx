import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionActivateClaudeProfile,
  ActionDeleteClaudeProfile,
  ActionListClaudeProfiles,
  ActionUpsertClaudeProfile,
  type ClaudeProviderProfileView,
  type HydraClient,
  type ListCLIAccountsResponse,
  type ListClaudeProfilesResponse,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { AccountsSettingsSection } from "./AccountsSettingsSection.js";
import {
  ClaudeProvidersPanel,
  DEFAULT_CLAUDE_PROVIDER_PRESETS,
  getActiveClaudeProviderDisplayName,
  isUnsupportedClaudeProfilesError,
  sortClaudeProfiles,
  validateClaudeBaseURL,
  validateClaudeModelOverride,
  validateClaudeProfileName,
} from "./ClaudeProvidersPanel.js";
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
      return actual.useMemo(fn, deps ?? []);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { value: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = fn();
      hookHarness.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown) => {
    if (!hookHarness.active) {
      return fn;
    }
    return fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useEffect(fn, deps);
    }
    hookHarness.effects.push({ fn, deps });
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

function renderWithHarness<T>(fn: () => T): T {
  hookHarness.active = true;
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = fn();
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
  name: "Linux GPU",
  os: "linux",
  arch: "amd64",
  mode: "control",
  online: true,
  last_seen_at: 1700000200,
};

const sampleOfficial: ClaudeProviderProfileView = {
  id: "official",
  name: "Official Claude Login",
  built_in: true,
  active: true,
};

const sampleMiniMax: ClaudeProviderProfileView = {
  id: "minimax",
  name: "MiniMax",
  preset_id: "minimax",
  built_in: false,
  active: false,
  base_url: "https://api.minimaxi.com/anthropic",
  auth_mode: "auth_token",
  has_token: true,
  token_masked: "••••9f4a",
  model: "MiniMax-M2.5",
  disable_nonessential_traffic: true,
};

const sampleData: ListClaudeProfilesResponse = {
  machine_id: "m-1",
  active_profile_id: "official",
  profiles: [sampleOfficial, sampleMiniMax],
  presets: [...DEFAULT_CLAUDE_PROVIDER_PRESETS],
};

function makeStubVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: vi.fn().mockReturnValue(unlocked),
    signWriteEnvelope: vi
      .fn()
      .mockImplementation(async (_m: string, _a: string, payload: unknown) => ({
        signed_payload: payload,
      })),
  } as unknown as VaultKeyManager;
}

describe("ClaudeProvidersPanel pure validators and helpers", () => {
  it("strictly validates HTTPS Base URLs and blocks SSRF/metadata/credential/query/http URLs", () => {
    expect(validateClaudeBaseURL("")).toBe("empty");
    expect(validateClaudeBaseURL("http://api.minimaxi.com/anthropic")).toBe("invalid_https");
    expect(validateClaudeBaseURL("file:///etc/passwd")).toBe("invalid_https");
    expect(validateClaudeBaseURL("https://user:pass@api.example.com")).toBe("invalid_https");
    expect(validateClaudeBaseURL("https://api.example.com/anthropic?x=1")).toBe("invalid_https");
    expect(validateClaudeBaseURL("https://api.example.com/anthropic#frag")).toBe("invalid_https");
    expect(validateClaudeBaseURL("https://169.254.169.254/latest")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://0.0.0.0/anthropic")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://metadata.google.internal/v1")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://metadata.google.internal./v1")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://metadata/v1")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://instance-data./latest")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://[::ffff:169.254.169.254]/latest")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://[fe80::1]/anthropic")).toBe("blocked_host");
    expect(validateClaudeBaseURL("https://api.minimaxi.com/anthropic")).toBeNull();
    expect(validateClaudeBaseURL("https://gateway.tail1234.ts.net/anthropic")).toBeNull();
  });

  it("validates profile names, model overrides, sorting, active display name, and legacy errors", () => {
    expect(validateClaudeProfileName("")).toBe(false);
    expect(validateClaudeProfileName("a".repeat(65))).toBe(false);
    expect(validateClaudeProfileName("Bad\nName")).toBe(false);
    expect(validateClaudeProfileName("MiniMax Coding Plan")).toBe(true);

    expect(validateClaudeModelOverride("")).toBe(true);
    expect(validateClaudeModelOverride("MiniMax-M2.5")).toBe(true);
    expect(validateClaudeModelOverride("anthropic/claude-sonnet-4:latest")).toBe(true);
    expect(validateClaudeModelOverride("-bad-leading")).toBe(false);
    expect(validateClaudeModelOverride("bad model space")).toBe(false);

    const sorted = sortClaudeProfiles([sampleMiniMax, sampleOfficial]);
    expect(sorted[0]?.id).toBe("official");
    expect(sorted[1]?.id).toBe("minimax");

    expect(getActiveClaudeProviderDisplayName(sampleData, "Official")).toBe("Official");
    expect(
      getActiveClaudeProviderDisplayName(
        {
          ...sampleData,
          active_profile_id: "minimax",
          profiles: [
            { ...sampleOfficial, active: false },
            { ...sampleMiniMax, active: true },
          ],
        },
        "Official"
      )
    ).toBe("MiniMax");

    expect(isUnsupportedClaudeProfilesError("ERR_NOT_SUPPORTED", "")).toBe(true);
    expect(isUnsupportedClaudeProfilesError("ERR_BAD_REQUEST", "unknown action: list_claude_profiles")).toBe(true);
    expect(isUnsupportedClaudeProfilesError("ERR_BAD_REQUEST", "invalid base_url")).toBe(false);
  });
});

describe("AccountsSettingsSection 3-subtab & ClaudeProvidersPanel rendering", () => {
  it("keeps OAuth Accounts selected by default for zero regression and renders Claude Providers even when OAuth is disabled", () => {
    const client = {
      listCLIAccounts: vi.fn(),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: sampleData }),
    } as unknown as HydraClient;
    const disabledOAuth: ListCLIAccountsResponse = {
      machine_id: "m-1",
      enabled: false,
      allow_remote_login: false,
      keepalive_interval_sec: 0,
      clis: [],
    };

    const defaultHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <AccountsSettingsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          initialData={disabledOAuth}
        />
      </I18nProvider>
    );
    expect(defaultHtml).toContain('data-testid="accounts-tab-oauth"');
    expect(defaultHtml).toContain('data-testid="accounts-tab-api-keys"');
    expect(defaultHtml).toContain('data-testid="accounts-tab-claude-providers"');
    expect(defaultHtml).toMatch(/aria-selected="true"[^>]*data-testid="accounts-tab-oauth"/);

    // Claude Providers subtab works seamlessly even when OAuth manager is disabled
    const claudeHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <AccountsSettingsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          initialData={disabledOAuth}
          initialSubtab="claude_providers"
          initialClaudeProfiles={sampleData}
        />
      </I18nProvider>
    );
    expect(claudeHtml).toContain('data-testid="claude-providers-panel"');
    expect(claudeHtml).toContain('data-testid="claude-providers-security-banner"');
    expect(claudeHtml).toContain("~/.claude/settings.json");
    expect(claudeHtml).toContain('data-testid="claude-profile-card-official"');
    expect(claudeHtml).toContain('data-testid="claude-profile-builtin-official"');
    expect(claudeHtml).not.toContain('data-testid="claude-profile-edit-official"');
    expect(claudeHtml).not.toContain('data-testid="claude-profile-delete-official"');
    expect(claudeHtml).toContain('data-testid="claude-profile-card-minimax"');
    expect(claudeHtml).toContain("••••9f4a");
    expect(claudeHtml).toContain('data-testid="claude-profile-use-minimax"');
    expect(claudeHtml).toContain('data-testid="claude-profile-edit-minimax"');
    expect(claudeHtml).toContain('data-testid="claude-profile-delete-minimax"');
  });

  it("renders read-only banner, offline card, and zh-CN localized strings with zero raw keys", () => {
    const client = { rpc: vi.fn() } as unknown as HydraClient;
    const roMachine: MachineInfo = { ...machineA, mode: "readonly" };
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <ClaudeProvidersPanel
          client={client}
          vault={makeStubVault()}
          machine={roMachine}
          onRequestUnlock={vi.fn()}
          initialData={sampleData}
        />
      </I18nProvider>
    );
    expect(roHtml).toContain('data-testid="claude-providers-ro-banner"');
    expect(roHtml).toContain("非侵入式本地 Claude Provider 配置");
    expect(roHtml).toContain("只读模式");
    expect(roHtml).not.toContain("accounts.claudeProviders.");

    const offlineHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <ClaudeProvidersPanel
          client={client}
          vault={makeStubVault()}
          machine={{ ...machineA, online: false }}
          onRequestUnlock={vi.fn()}
        />
      </I18nProvider>
    );
    expect(offlineHtml).toContain('data-testid="claude-providers-offline-card"');
  });

  it("renders Claude Code active provider badge and direct jump to Claude Providers in CLI Engines auth row", () => {
    const onOpenAccountsTab = vi.fn();
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineCLIAuthHintRow
          cli="claude"
          activeClaudeProviderName="MiniMax"
          onOpenAccountsTab={onOpenAccountsTab}
        />
      </I18nProvider>
    );
    expect(html).toContain('data-testid="cli-auth-claude-provider"');
    expect(html).toContain("Provider: MiniMax");
    expect(html).toContain('data-testid="cli-auth-open-claude-providers"');

    const tree = renderWithHarness(() =>
      MachineCLIAuthHintRow({
        cli: "claude",
        activeClaudeProviderName: "MiniMax",
        onOpenAccountsTab,
      })
    );
    const jumpBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "cli-auth-open-claude-providers"
    )[0]!;
    (jumpBtn.props.onClick as () => void)();
    expect(onOpenAccountsTab).toHaveBeenCalledWith("claude_providers");
  });
});

describe("ClaudeProvidersPanel interactive flows, secret hygiene & race isolation", () => {
  it("applies preset, creates & activates profile, wipes token from memory before RPC, edits with preserve_token, activates official, and deletes with confirmation", async () => {
    const secretToken = "sk-minimax-write-only-secret-42ab";
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string) => {
      if (action === ActionUpsertClaudeProfile) {
        const updatedMiniMax: ClaudeProviderProfileView = {
          id: "minimax",
          name: "MiniMax",
          preset_id: "minimax",
          built_in: false,
          active: true,
          base_url: "https://api.minimaxi.com/anthropic",
          auth_mode: "auth_token",
          has_token: true,
          token_masked: "••••42ab",
          disable_nonessential_traffic: true,
        };
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            active_profile_id: "minimax",
            profile: updatedMiniMax,
            profiles: [{ ...sampleOfficial, active: false }, updatedMiniMax],
          },
        };
      }
      if (action === ActionActivateClaudeProfile) {
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            active_profile_id: "official",
            profiles: [
              { ...sampleOfficial, active: true },
              { ...sampleMiniMax, active: false, token_masked: "••••42ab" },
            ],
          },
        };
      }
      if (action === ActionDeleteClaudeProfile) {
        return {
          type: "rpc_response",
          payload: {
            ok: true,
            active_profile_id: "official",
            profiles: [{ ...sampleOfficial, active: true }],
          },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = { rpc } as unknown as HydraClient;
    const vault = makeStubVault(true);
    const renderPanel = () =>
      renderWithHarness(() =>
        ClaudeProvidersPanel({
          client,
          vault,
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialData: {
            ...sampleData,
            profiles: [sampleOfficial],
          },
        })
      );

    let tree = renderPanel();

    // 1. Open Create Form & click MiniMax preset chip
    const addBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-add-btn"
    )[0]!;
    (addBtn.props.onClick as () => void)();
    tree = renderPanel();

    const minimaxPreset = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-preset-btn-minimax"
    )[0]!;
    (minimaxPreset.props.onClick as () => void)();
    tree = renderPanel();

    const baseUrlInput = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-baseurl-input"
    )[0]!;
    expect(baseUrlInput.props.value).toBe("https://api.minimaxi.com/anthropic");

    // Enter secret token & check Activate immediately
    const tokenInput = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-token-input"
    )[0]!;
    expect(tokenInput.props.type).toBe("password");
    expect(tokenInput.props.autoComplete).toBe("new-password");
    (tokenInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: secretToken },
    });
    const activateCheckbox = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-activate-checkbox"
    )[0]!;
    (activateCheckbox.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });
    tree = renderPanel();

    // Submit form -> secret MUST be cleared from state immediately
    const formEl = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-form"
    )[0]!;
    const savePromise = (formEl.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    // Render immediately before awaiting -> token input is already wiped to ""
    tree = renderPanel();
    const tokenInputMidFlight = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-token-input"
    )[0]!;
    expect(tokenInputMidFlight.props.value).toBe("");

    await savePromise;
    await flushMicrotasks();
    tree = renderPanel();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m-1",
      ActionUpsertClaudeProfile,
      expect.objectContaining({
        name: "MiniMax",
        preset_id: "minimax",
        base_url: "https://api.minimaxi.com/anthropic",
        auth_mode: "auth_token",
        auth_token: secretToken,
        disable_nonessential_traffic: true,
        activate: true,
      })
    );
    // Secret must NEVER appear anywhere in rendered tree
    expect(JSON.stringify(tree)).not.toContain(secretToken);
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "claude-profile-active-minimax")
    ).toHaveLength(1);

    // 2. Edit MiniMax leaving token blank -> sends preserve_token: true & no auth_token
    const editBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-edit-minimax"
    )[0]!;
    (editBtn.props.onClick as () => void)();
    tree = renderPanel();

    const editForm = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-form"
    )[0]!;
    await (editForm.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    await flushMicrotasks();
    tree = renderPanel();

    const editSignCall = (vault.signWriteEnvelope as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(editSignCall?.[1]).toBe(ActionUpsertClaudeProfile);
    expect(editSignCall?.[2]).toMatchObject({
      id: "minimax",
      preserve_token: true,
    });
    expect(editSignCall?.[2]).not.toHaveProperty("auth_token");

    // 3. Switch back to Official -> then Delete MiniMax via confirm
    const useOfficial = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-use-official"
    )[0]!;
    (useOfficial.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel();
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith("m-1", ActionActivateClaudeProfile, {
      id: "official",
    });

    const delBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-delete-minimax"
    )[0]!;
    (delBtn.props.onClick as () => void)();
    tree = renderPanel();

    const confirmDelBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "claude-profile-delete-confirm-btn-minimax"
    )[0]!;
    (confirmDelBtn.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel();
    expect(vault.signWriteEnvelope).toHaveBeenCalledWith("m-1", ActionDeleteClaudeProfile, {
      id: "minimax",
    });
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "claude-profile-card-minimax")
    ).toHaveLength(0);
  });

  it("degrades gracefully on legacy agent ERR_NOT_SUPPORTED and isolates late responses on machine switch", async () => {
    let resolveMachineA!: (v: unknown) => void;
    const machineAPromise = new Promise((r) => {
      resolveMachineA = r;
    });
    const rpc = vi.fn().mockImplementation((machineId: string, action: string) => {
      if (action === ActionListClaudeProfiles && machineId === "m-1") {
        return machineAPromise;
      }
      if (action === ActionListClaudeProfiles && machineId === "m-2") {
        return Promise.resolve({
          type: "rpc_response",
          error: { code: "ERR_NOT_SUPPORTED", message: "unknown action: list_claude_profiles" },
        });
      }
      return Promise.resolve({ type: "rpc_response", payload: {} });
    });

    const client = { rpc } as unknown as HydraClient;
    let activeMachine = machineA;
    const renderPanel = () =>
      renderWithHarness(() =>
        ClaudeProvidersPanel({
          client,
          vault: makeStubVault(true),
          machine: activeMachine,
          onRequestUnlock: vi.fn(),
        })
      );

    renderPanel();
    // Switch to machine B before machine A resolves
    activeMachine = machineB;
    let tree = renderPanel();
    await flushMicrotasks();
    tree = renderPanel();

    expect(
      findElements(tree, (el) => el.props["data-testid"] === "claude-providers-legacy-unsupported")
    ).toHaveLength(1);

    // Now resolve stale machine A response -> MUST NOT overwrite machine B's legacy state
    resolveMachineA({ type: "rpc_response", payload: sampleData });
    await flushMicrotasks();
    tree = renderPanel();
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "claude-providers-legacy-unsupported")
    ).toHaveLength(1);
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "claude-profile-card-minimax")
    ).toHaveLength(0);
  });
});
