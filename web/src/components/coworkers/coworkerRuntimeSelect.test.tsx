import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionAIDraftCoworker,
  type CLICatalog,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { EN_COWORKERS } from "../../i18n/locales/en/coworkers.js";
import { ZH_CN_COWORKERS } from "../../i18n/locales/zh-CN/coworkers.js";
import {
  buildEffortSelectOptions,
  buildModelSelectOptions,
  getAvailableEffortsForModel,
  isEffortSelectDisabled,
  isModelSelectDisabled,
  reconcileEffortOnModelChange,
  resolveDefaultEffortForModel,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "./useCoworkerCliCatalog.js";
import { CoworkerRuntimeFields } from "./CoworkerRuntimeFields.js";
import {
  RecruitCoworkerModal,
  createBlankRecruitForm,
} from "./RecruitCoworkerModal.js";
import { CoworkerProfileDrawer } from "./CoworkerProfileDrawer.js";
import { CoworkerProfileEditorForm } from "./CoworkerProfileEditorForm.js";
import { TeamRosterPanel } from "./TeamRosterPanel.js";
import { DEFAULT_STARTER_TEMPLATES } from "./coworkerUtils.js";
import { CoworkersView } from "../../views/CoworkersView.js";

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

  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!useHarness) return actual.useCallback(fn as never, deps as never);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.slots[idx] = { fn, deps };
    }
    return (hookState.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!useHarness) return actual.useMemo(fn, deps as never);
    return fn();
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!useHarness) return actual.useEffect(fn, deps);
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useContext = ((ctx: React.Context<unknown>) => {
    if (!useHarness) return actual.useContext(ctx);
    return (ctx as unknown as { _currentValue: unknown })._currentValue;
  }) as unknown as typeof actual.useContext;

  return {
    ...actual,
    __setHarnessEnabled: setHarnessEnabled,
    default: {
      ...actual,
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
      useContext,
    },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
    useContext,
  };
});

async function enableHarness() {
  const mod = (await import("react")) as unknown as {
    __setHarnessEnabled: (v: boolean) => void;
  };
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.effects = [];
  hookState.effectCursor = 0;
  mod.__setHarnessEnabled(true);
}

async function disableHarness() {
  for (const entry of hookState.effects) {
    entry.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.effects = [];
  hookState.effectCursor = 0;
  const mod = (await import("react")) as unknown as {
    __setHarnessEnabled: (v: boolean) => void;
  };
  mod.__setHarnessEnabled(false);
}

function flushEffects() {
  for (const entry of hookState.effects) {
    if (entry.fn) {
      entry.cleanup?.();
      const cleanup = entry.fn();
      entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      entry.fn = undefined;
    }
  }
}

function renderHarness<T>(fn: () => T): T {
  let out!: T;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    out = fn();
    flushEffects();
    if (!hookState.dirty) {
      break;
    }
  }
  return out;
}

const STATELESS_DRAWER_SUBPANELS = new Set<unknown>([
  CoworkerProfileEditorForm,
]);

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item);
      return;
    }
    const el = n as React.ReactElement<Record<string, unknown>>;
    if (el.props) {
      if (predicate(el)) out.push(el);
      if (typeof el.type === "function" && STATELESS_DRAWER_SUBPANELS.has(el.type)) {
        walk((el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props));
        return;
      }
      walk(el.props.children);
    }
  };
  walk(node);
  return out;
}

const agyCatalog: CLICatalog = {
  agent_type: "agy",
  native_supported: true,
  allow_full_access: false,
  default_permission: "default",
  default_model: "gemini-2.5-pro",
  default_effort: "medium",
  models: [
    {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      supported_efforts: ["low", "medium", "high"],
      default_effort: "high",
    },
    {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      supported_efforts: [],
    },
  ],
  efforts: [],
};

const codexCatalog: CLICatalog = {
  agent_type: "codex",
  native_supported: true,
  allow_full_access: true,
  default_permission: "default",
  default_model: "gpt-5.4",
  default_effort: "medium",
  models: [
    {
      id: "gpt-5.4",
      name: "GPT-5.4",
      supported_efforts: ["none", "minimal", "low", "medium", "high", "max"],
      default_effort: "medium",
    },
    {
      id: "gpt-5.4-mini",
      name: "GPT-5.4 Mini",
      supported_efforts: ["low", "medium"],
      default_effort: "low",
    },
  ],
  efforts: ["low", "medium", "high"],
};

function makeVault(): VaultKeyManager {
  return {
    isUnlocked: vi.fn().mockReturnValue(true),
    signWriteEnvelope: vi
      .fn()
      .mockImplementation(async (_m: string, action: string, payload: unknown) => ({
        action,
        payload,
        nonce: "n1",
        issued_at: 1700000000,
        owner_sig: "sig",
      })),
  } as unknown as VaultKeyManager;
}

function makeCoworker(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "staff-eng",
    scope_root: "",
    name: "Staff Engineer",
    title: "Architecture & Builder",
    avatar: "🛠️",
    color: "info",
    description: "Builds modular features.",
    runtime: { cli: "agy", model: "legacy-removed-model", effort: "ultra" },
    permissions: { cli_permission: "full-access" },
    skills: ["go"],
    trust_status: "trusted",
    config_hash: "hash-1",
    updated_at: 1700000000,
    ...overrides,
  };
}

afterEach(async () => {
  await disableHarness();
});

describe("coworker native runtime selector pure helpers", () => {
  it("resolves initial model & effort only when present in catalog lists", () => {
    expect(resolveInitialRuntimeFromCatalog(agyCatalog)).toEqual({
      model: "gemini-2.5-pro",
      effort: "high",
    });

    const filteredDefaultCatalog: CLICatalog = {
      ...codexCatalog,
      default_model: "disallowed-default",
      default_effort: "medium",
    };
    expect(resolveInitialRuntimeFromCatalog(filteredDefaultCatalog)).toEqual({
      model: "",
      effort: "medium",
    });

    const noEffortsCatalog: CLICatalog = {
      ...agyCatalog,
      default_model: "gemini-2.5-flash",
      efforts: [],
    };
    expect(resolveInitialRuntimeFromCatalog(noEffortsCatalog)).toEqual({
      model: "gemini-2.5-flash",
      effort: "",
    });
  });

  it("reconciles effort on model switch: retains valid, falls back to model default, or clears when unsupported", () => {
    // Switching GPT-5.4 (effort=max) -> GPT-5.4 Mini (only low/medium, default=low) falls back to low
    expect(reconcileEffortOnModelChange(codexCatalog, "gpt-5.4-mini", "max")).toBe(
      "low"
    );
    // Switching GPT-5.4 (effort=medium) -> GPT-5.4 Mini retains medium
    expect(
      reconcileEffortOnModelChange(codexCatalog, "gpt-5.4-mini", "medium")
    ).toBe("medium");
    // Switching Gemini Pro -> Gemini Flash (no supported efforts, catalog.efforts empty) clears effort
    expect(
      reconcileEffortOnModelChange(agyCatalog, "gemini-2.5-flash", "high")
    ).toBe("");
    // Catalog fallback when model has no supported_efforts AND no model in catalog declares per-model efforts (e.g. agy)
    const fallbackCat: CLICatalog = {
      ...codexCatalog,
      models: [{ id: "m-generic", name: "Generic" }],
    };
    expect(getAvailableEffortsForModel(fallbackCat, "m-generic")).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(resolveDefaultEffortForModel(fallbackCat, "m-generic")).toBe("medium");

    // Per-model effort catalog (Codex-style) with non-empty top-level catalog.efforts:
    // non-reasoning models with supported_efforts=undefined (Go omitempty) OR [] MUST return []
    const codexMixedCatalog: CLICatalog = {
      agent_type: "codex",
      native_supported: true,
      allow_full_access: true,
      default_permission: "default",
      default_model: "gpt-5.4",
      default_effort: "medium",
      efforts: ["low", "medium", "high"],
      models: [
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          supported_efforts: ["low", "medium", "high"],
          default_effort: "medium",
        },
        {
          id: "gpt-4.1-non-reasoning",
          name: "GPT-4.1 (omitempty)",
          // supported_efforts omitted by Go json omitempty
        },
        {
          id: "gpt-4.1-explicit-empty",
          name: "GPT-4.1 (empty array)",
          supported_efforts: [],
        },
      ],
    };
    for (const nonReasoningId of [
      "gpt-4.1-non-reasoning",
      "gpt-4.1-explicit-empty",
    ]) {
      expect(getAvailableEffortsForModel(codexMixedCatalog, nonReasoningId)).toEqual(
        []
      );
      expect(
        reconcileEffortOnModelChange(codexMixedCatalog, nonReasoningId, "high")
      ).toBe("");
      expect(
        isEffortSelectDisabled(codexMixedCatalog, false, nonReasoningId, "")
      ).toBe(true);

      const nonReasoningHtml = renderToStaticMarkup(
        <CoworkerRuntimeFields
          cli="codex"
          model={nonReasoningId}
          effort=""
          mode="create"
          catalog={codexMixedCatalog}
          catalogLoading={false}
          catalogError=""
          catalogReadyForCli={true}
          onCliChange={vi.fn()}
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
        />
      );
      expect(nonReasoningHtml).toMatch(
        /data-testid="runtime-effort-select"[^>]*disabled=""/
      );
      expect(nonReasoningHtml).toContain('data-testid="runtime-no-efforts-hint"');
    }
  });

  it("injects preserved options for unknown/deprecated values and distinguishes loaded vs loading/offline labels", () => {
    const labels = {
      cliDefault: "CLI Default",
      defaultLabel: "Default",
      formatCurrent: (v: string) => `${v} (Current)`,
    };

    // Loading state: raw value without (Current) suffix
    const loadingOpts = buildModelSelectOptions(
      null,
      true,
      "legacy-model",
      labels
    );
    expect(loadingOpts.map((o) => [o.value, o.label])).toEqual([
      ["", "CLI Default"],
      ["legacy-model", "legacy-model"],
    ]);

    // Loaded catalog confirming missing model: adds (Current) suffix
    const loadedOpts = buildModelSelectOptions(
      agyCatalog,
      false,
      "legacy-model",
      labels
    );
    expect(loadedOpts[0]).toEqual({ value: "", label: "CLI Default" });
    expect(loadedOpts[1]).toEqual({
      value: "legacy-model",
      label: "legacy-model (Current)",
      isPreserved: true,
    });
    expect(loadedOpts[2]).toEqual({
      value: "gemini-2.5-pro",
      label: "Gemini 2.5 Pro",
    });

    // Preserved unknown effort when loaded
    const effortOpts = buildEffortSelectOptions(
      agyCatalog,
      false,
      "gemini-2.5-pro",
      "ultra",
      labels
    );
    expect(effortOpts[1]).toEqual({
      value: "ultra",
      label: "ultra (Current)",
      isPreserved: true,
    });

    // Offline/empty catalog: disabled if no stored value, enabled if stored value exists
    expect(isModelSelectDisabled(null, false, "")).toBe(true);
    expect(isModelSelectDisabled(null, false, "legacy-model")).toBe(false);
    expect(isEffortSelectDisabled(null, false, "", "")).toBe(true);
    expect(isEffortSelectDisabled(null, false, "", "high")).toBe(false);
  });
});

describe("useCoworkerCliCatalog race cancellation & request contract", () => {
  it("calls get_cli_catalog with { agent } only (never project_path) and discards stale slow CLI responses", async () => {
    await enableHarness();

    let resolveAgy!: (v: unknown) => void;
    let resolveCodex!: (v: unknown) => void;
    const rpc = vi.fn().mockImplementation((_m: string, _action: string, params: { agent: string }) => {
      if (params.agent === "agy") {
        return new Promise((r) => {
          resolveAgy = r;
        });
      }
      return new Promise((r) => {
        resolveCodex = r;
      });
    });
    const client = { rpc } as unknown as HydraClient;

    let currentCli = "agy";
    renderHarness(() => useCoworkerCliCatalog(client, "m1", currentCli, true));

    // Rapidly switch CLI to codex before agy responds
    currentCli = "codex";
    renderHarness(() => useCoworkerCliCatalog(client, "m1", currentCli, true));

    expect(rpc).toHaveBeenNthCalledWith(1, "m1", "get_cli_catalog", {
      agent: "agy",
    });
    expect(rpc).toHaveBeenNthCalledWith(2, "m1", "get_cli_catalog", {
      agent: "codex",
    });
    // Ensure project_path was never sent
    for (const call of rpc.mock.calls) {
      expect(Object.keys(call[2] as Record<string, unknown>)).toEqual(["agent"]);
    }

    // Codex responds first
    resolveCodex({ payload: codexCatalog });
    await Promise.resolve();
    await Promise.resolve();

    // Stale Agy response arrives AFTER codex
    resolveAgy({ payload: agyCatalog });
    await Promise.resolve();
    await Promise.resolve();

    const finalState = renderHarness(() =>
      useCoworkerCliCatalog(client, "m1", currentCli, true)
    );
    expect(finalState.loading).toBe(false);
    expect(finalState.fetchedForCli).toBe("codex");
    expect(finalState.catalog?.agent_type).toBe("codex");
    expect(finalState.catalog?.default_model).toBe("gpt-5.4");
  });
});

describe("RecruitCoworkerModal native catalog flows & layout", () => {
  it("initializes AI Draft from catalog, switches CLI/model cleanly, and submits effort in ActionAIDraftCoworker", async () => {
    await enableHarness();

    const rpc = vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
      if (action === "get_cli_catalog") {
        const agent = (payload as { agent: string }).agent;
        return { payload: agent === "codex" ? codexCatalog : agyCatalog };
      }
      if (action === ActionAIDraftCoworker) {
        return {
          payload: {
            ok: true,
            job: {
              job_id: "draft-1",
              machine_id: "m1",
              status: "running",
              prompt: "Build auditor",
              cli: "codex",
              model: "gpt-5.4-mini",
              effort: "low",
              started_at: 1700000000,
              updated_at: 1700000000,
            },
          },
        };
      }
      return { payload: { ok: true } };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = makeVault();
    const onDraftStarted = vi.fn();
    const onClose = vi.fn();

    const renderModal = () =>
      renderHarness(() =>
        RecruitCoworkerModal({
          client,
          vault,
          machineId: "m1",
          onClose,
          onCreated: vi.fn(),
          onDraftStarted,
          onRequestUnlock: vi.fn(),
        })
      );

    // 1. Mount AI Draft tab -> fetches agy catalog & initializes default model + effort
    renderModal();
    await Promise.resolve();
    await Promise.resolve();
    let tree = renderModal();

    const runtimeEl1 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl1.props.cli).toBe("agy");
    expect(runtimeEl1.props.model).toBe("gemini-2.5-pro");
    expect(runtimeEl1.props.effort).toBe("high");

    // 2. Actively switch CLI to codex -> clears & fetches codex catalog -> initializes gpt-5.4 / medium
    (runtimeEl1.props.onCliChange as (c: string) => void)("codex");
    renderModal();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderModal();

    const runtimeEl2 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl2.props.cli).toBe("codex");
    expect(runtimeEl2.props.model).toBe("gpt-5.4");
    expect(runtimeEl2.props.effort).toBe("medium");

    // 3. Switch effort to "max", then switch model to gpt-5.4-mini (only low/medium, default low) -> reconciles effort to "low"
    (runtimeEl2.props.onEffortChange as (e: string) => void)("max");
    tree = renderModal();
    const runtimeEl3 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl3.props.effort).toBe("max");

    (runtimeEl3.props.onModelChange as (m: string) => void)("gpt-5.4-mini");
    const textarea = findElements(tree, (el) => el.type === "textarea")[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Build auditor" },
    });
    tree = renderModal();

    const runtimeEl4 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl4.props.model).toBe("gpt-5.4-mini");
    expect(runtimeEl4.props.effort).toBe("low");

    // 4. Submit AI Draft -> forwards effort="low" in signed ActionAIDraftCoworker payload
    const submitBtn = findElements(
      tree,
      (el) =>
        el.type === "button" &&
        JSON.stringify(el.props.children).includes("Generate in Background")
    )[0]!;
    (submitBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionAIDraftCoworker,
      {
        prompt: "Build auditor",
        cli: "codex",
        model: "gpt-5.4-mini",
        effort: "low",
        scope_root: undefined,
      }
    );
    expect(onDraftStarted).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders native select controls with zero text model inputs, zero gemini-4-neon, and footer CTA", () => {
    const client = {
      rpc: vi.fn().mockResolvedValue({ payload: agyCatalog }),
    } as unknown as HydraClient;

    const aiHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={client}
        vault={makeVault()}
        machineId="m1"
        initialTab="ai_draft"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(aiHtml).toContain('data-testid="ai-draft-runtime-section"');
    expect(aiHtml).toContain('data-testid="runtime-cli-select"');
    expect(aiHtml).toContain('data-testid="runtime-model-select"');
    expect(aiHtml).toContain('data-testid="runtime-effort-select"');
    expect(aiHtml).toContain('rows="4"');
    expect(aiHtml).toContain("grid-cols-1 sm:grid-cols-3");
    expect(aiHtml).not.toContain("gemini-4-neon");
    expect(aiHtml).not.toContain('placeholder="Optional model"');
    // Generate in Background lives in footer
    const footerIdx = aiHtml.indexOf('data-testid="recruit-modal-footer"');
    const generateIdx = aiHtml.indexOf("Generate in Background");
    expect(footerIdx).toBeGreaterThan(-1);
    expect(generateIdx).toBeGreaterThan(footerIdx);

    const customHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={client}
        vault={makeVault()}
        machineId="m1"
        initialTab="custom"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(customHtml).toContain("Identity");
    expect(customHtml).toContain("Runtime Configuration");
    expect(customHtml).toContain("Skills &amp; Instructions");
    expect(customHtml).toContain("Reasoning Effort");
    expect(customHtml).not.toContain("gemini-4-neon");
    expect(createBlankRecruitForm().effort).toBe("");
    for (const tpl of DEFAULT_STARTER_TEMPLATES) {
      expect(tpl.runtime.model).toBeUndefined();
    }
  });

  it("preserves Starter Template runtime on Custom Form backfill and falls back full-access on create/CLI switch when disallowed", async () => {
    await enableHarness();

    const rpc = vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
      if (action === "get_cli_catalog") {
        const agent = (payload as { agent: string }).agent;
        return { payload: agent === "codex" ? codexCatalog : agyCatalog };
      }
      return { payload: { ok: true } };
    });
    const client = { rpc } as unknown as HydraClient;

    const customTemplates = [
      {
        id: "tpl-custom",
        category: "Engineering",
        name: "Custom Template",
        title: "Architect",
        description: "Template with explicit runtime",
        runtime: { cli: "agy", model: "pinned-tpl-model", effort: "minimal" },
        permissions: { cli_permission: "workspace-write" },
        skills: ["go"],
        soul_md: "# Architect",
      },
    ];

    const renderModal = () =>
      renderHarness(() =>
        RecruitCoworkerModal({
          client,
          vault: makeVault(),
          machineId: "m1",
          templates: customTemplates,
          initialTab: "templates",
          onClose: vi.fn(),
          onCreated: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    // 1. Select Starter Template -> switches to Custom tab with template runtime intact
    let tree = renderModal();
    const tplBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "starter-template-tpl-custom"
    )[0]!;
    (tplBtn.props.onClick as () => void)();
    renderModal();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderModal();

    const runtimeEl1 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl1.props.cli).toBe("agy");
    expect(runtimeEl1.props.model).toBe("pinned-tpl-model");
    expect(runtimeEl1.props.effort).toBe("minimal");
    expect(runtimeEl1.props.cliPermission).toBe("workspace-write");

    // 2. Switch CLI to codex (allow_full_access=true), select full-access, then switch back to agy (allow_full_access=false) -> auto-falls back to default
    (runtimeEl1.props.onCliChange as (c: string) => void)("codex");
    renderModal();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderModal();
    const runtimeEl2 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl2.props.model).toBe("gpt-5.4");
    expect(runtimeEl2.props.effort).toBe("medium");
    (runtimeEl2.props.onPermissionChange as (p: string) => void)("full-access");
    tree = renderModal();
    const runtimeEl3 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl3.props.cliPermission).toBe("full-access");

    (runtimeEl3.props.onCliChange as (c: string) => void)("agy");
    renderModal();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderModal();
    const runtimeEl4 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl4.props.cli).toBe("agy");
    expect(runtimeEl4.props.model).toBe("gemini-2.5-pro");
    expect(runtimeEl4.props.effort).toBe("high");
    expect(runtimeEl4.props.cliPermission).toBe("default");
  });
});

describe("CoworkerProfileDrawer backfill preservation & allow_full_access=false", () => {
  it("preserves stored model/effort/full-access on open and only resets + falls back on active CLI switch", async () => {
    await enableHarness();

    const rpc = vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
      if (action === "get_cli_catalog") {
        const agent = (payload as { agent: string }).agent;
        return { payload: agent === "codex" ? codexCatalog : agyCatalog };
      }
      return { payload: { ok: true } };
    });
    const client = {
      rpc,
      getCoworker: vi.fn(),
      listMemoryCandidates: vi.fn().mockResolvedValue({ payload: { candidates: [] } }),
    } as unknown as HydraClient;

    const existing = makeCoworker({
      runtime: { cli: "agy", model: "legacy-removed-model", effort: "ultra" },
      permissions: { cli_permission: "full-access" },
    });
    const detail: CoworkerDetail = {
      summary: existing,
      soul_md: "# Staff Engineer",
      memory_md: "",
    };

    const renderDrawer = () =>
      renderHarness(() =>
        CoworkerProfileDrawer({
          client,
          vault: makeVault(),
          machineId: "m1",
          coworker: existing,
          initialDetail: detail,
          onClose: vi.fn(),
          onUpdated: vi.fn(),
          onDeleted: vi.fn(),
          onRequestUnlock: vi.fn(),
        })
      );

    // 1. Open drawer -> loads agy catalog (allow_full_access=false), MUST NOT overwrite existing values!
    renderDrawer();
    await Promise.resolve();
    await Promise.resolve();
    let tree = renderDrawer();

    const runtimeEl1 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl1.props.cli).toBe("agy");
    expect(runtimeEl1.props.model).toBe("legacy-removed-model");
    expect(runtimeEl1.props.effort).toBe("ultra");
    expect(runtimeEl1.props.cliPermission).toBe("full-access");

    // 2. Actively switch CLI to codex (allow_full_access=true) -> initializes codex defaults, keeps full-access
    (runtimeEl1.props.onCliChange as (c: string) => void)("codex");
    renderDrawer();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderDrawer();

    const runtimeEl2 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl2.props.cli).toBe("codex");
    expect(runtimeEl2.props.model).toBe("gpt-5.4");
    expect(runtimeEl2.props.effort).toBe("medium");
    expect(runtimeEl2.props.cliPermission).toBe("full-access");

    // 3. Actively switch CLI back to agy (allow_full_access=false) -> auto-falls back full-access -> default
    (runtimeEl2.props.onCliChange as (c: string) => void)("agy");
    renderDrawer();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderDrawer();

    const runtimeEl3 = findElements(
      tree,
      (el) => el.type === CoworkerRuntimeFields
    )[0]!;
    expect(runtimeEl3.props.cli).toBe("agy");
    expect(runtimeEl3.props.model).toBe("gemini-2.5-pro");
    expect(runtimeEl3.props.effort).toBe("high");
    expect(runtimeEl3.props.cliPermission).toBe("default");
  });

  it("renders disabled full-access option and gentle downgrade hint in edit mode (en & zh-CN), plus offline hint", () => {
    const editHtmlEn = renderToStaticMarkup(
      <CoworkerRuntimeFields
        cli="agy"
        model="legacy-removed-model"
        effort="ultra"
        cliPermission="full-access"
        showPermission={true}
        mode="edit"
        catalog={agyCatalog}
        catalogLoading={false}
        catalogError=""
        catalogReadyForCli={true}
        onCliChange={vi.fn()}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
        onPermissionChange={vi.fn()}
      />
    );
    expect(editHtmlEn).toContain("legacy-removed-model (Current)");
    expect(editHtmlEn).toContain("ultra (Current)");
    expect(editHtmlEn).toContain("full-access (Disabled on host)");
    expect(editHtmlEn).toContain('data-testid="runtime-full-access-downgrade-hint"');

    const editHtmlZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <CoworkerRuntimeFields
          cli="agy"
          model="legacy-removed-model"
          effort="ultra"
          cliPermission="full-access"
          showPermission={true}
          mode="edit"
          catalog={agyCatalog}
          catalogLoading={false}
          catalogError=""
          catalogReadyForCli={true}
          onCliChange={vi.fn()}
          onModelChange={vi.fn()}
          onEffortChange={vi.fn()}
          onPermissionChange={vi.fn()}
        />
      </I18nProvider>
    );
    expect(editHtmlZh).toContain("legacy-removed-model（当前配置）");
    expect(editHtmlZh).toContain("ultra（当前配置）");
    expect(editHtmlZh).toContain("full-access（主机未开启）");
    expect(editHtmlZh).toContain('data-testid="runtime-full-access-downgrade-hint"');

    // Offline / unavailable catalog with no stored value disables selects and shows subtle hint
    const offlineEmptyHtml = renderToStaticMarkup(
      <CoworkerRuntimeFields
        cli="agy"
        model=""
        effort=""
        mode="create"
        catalog={null}
        catalogLoading={false}
        catalogError="machine offline"
        catalogReadyForCli={true}
        onCliChange={vi.fn()}
        onModelChange={vi.fn()}
        onEffortChange={vi.fn()}
      />
    );
    expect(offlineEmptyHtml).toContain('data-testid="runtime-catalog-unavailable-hint"');
    expect(offlineEmptyHtml).toMatch(
      /data-testid="runtime-model-select"[^>]*disabled=""/
    );
    expect(offlineEmptyHtml).toMatch(
      /data-testid="runtime-effort-select"[^>]*disabled=""/
    );
  });
});

describe("Draft job badge, retry effort forwarding & i18n cleanup", () => {
  it("renders effort in TeamRosterPanel draft job badge and forwards effort in CoworkersView retry", async () => {
    const failedJob: CoworkerDraftJob = {
      job_id: "draft-err-99",
      machine_id: "m1",
      status: "failed",
      prompt: "Create strict auditor",
      cli: "codex",
      model: "gpt-5.4",
      effort: "max",
      started_at: 1700000000,
      updated_at: 1700000010,
      error: "timeout",
    };

    const rosterHtml = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[]}
        draftJobs={[failedJob]}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
        onRetryDraftJob={vi.fn()}
      />
    );
    expect(rosterHtml).toContain("codex/gpt-5.4 · max");
    expect(rosterHtml).toContain("whitespace-nowrap");
    expect(rosterHtml).toContain("min-w-0 max-w-full");

    // Verify CoworkersView handleRetryDraftJob forwards effort: "max"
    await enableHarness();
    const rpc = vi.fn().mockResolvedValue({
      payload: { ok: true, job: { ...failedJob, job_id: "draft-retry-1", status: "running" } },
    });
    const client = {
      rpc,
      listCoworkers: vi.fn().mockResolvedValue({
        payload: { machine_id: "m1", coworkers: [], draft_jobs: [failedJob] },
      }),
      listWorkrooms: vi.fn().mockResolvedValue({
        payload: { machine_id: "m1", workrooms: [], needs_boss_count: 0 },
      }),
      getWorkroom: vi.fn().mockResolvedValue({ payload: {} }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;
    const vault = makeVault();
    const machine: MachineInfo = {
      machine_id: "m1",
      name: "Mac",
      os: "darwin",
      online: true,
      mode: "control",
      last_seen_at: 1700000000,
    };

    const renderCoworkersView =
      typeof CoworkersView === "function"
        ? CoworkersView
        : (
            CoworkersView as unknown as {
              type: (p: Parameters<typeof CoworkersView>[0]) => React.ReactNode;
            }
          ).type;
    const tree = renderHarness(() =>
      renderCoworkersView({
        client,
        vault,
        machines: [machine],
        selectedMachineId: "m1",
        onRequestUnlock: vi.fn(),
        initialSubView: "roster",
        initialCoworkers: [],
        initialWorkrooms: [],
      })
    );
    const panelEl = findElements(tree, (el) => el.type === TeamRosterPanel)[0]!;
    await (panelEl.props.onRetryDraftJob as (j: CoworkerDraftJob) => Promise<void>)(
      failedJob
    );

    expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
      "m1",
      ActionAIDraftCoworker,
      {
        prompt: "Create strict auditor",
        cli: "codex",
        model: "gpt-5.4",
        effort: "max",
        scope_root: undefined,
      }
    );
  });

  it("removes deprecated coworker i18n keys and maintains en/zh-CN parity", () => {
    const enKeys = Object.keys(EN_COWORKERS).sort();
    const zhKeys = Object.keys(ZH_CN_COWORKERS).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys).not.toContain("recruit.optionalModelPlaceholder");
    expect(enKeys).not.toContain("recruit.fieldEffort");
    expect(enKeys).not.toContain("profile.fieldModel");
  });
});
