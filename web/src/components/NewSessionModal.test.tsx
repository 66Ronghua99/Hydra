import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CLICatalog,
  HydraClient,
  MachineInfo,
  VaultKeyManager,
} from "@hydra/protocol";
import { NewSessionModal } from "./NewSessionModal.js";
import { NewSessionPromptSection } from "./new-session/NewSessionPromptSection.js";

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

  const useId = (() => {
    if (!useHarness) return actual.useId();
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(`:r${idx}:`);
    }
    return hookState.slots[idx] as string;
  }) as unknown as typeof actual.useId;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useEffect,
      useCallback,
      useId,
    },
    useState,
    useRef,
    useMemo,
    useEffect,
    useCallback,
    useId,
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

function findAllElements(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<React.ReactElement<Record<string, unknown>>> = []
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) {
      findAllElements(child, predicate, acc);
    }
    return acc;
  }
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (el.props && predicate(el)) acc.push(el);
  if (el.type === NewSessionPromptSection) {
    findAllElements(
      NewSessionPromptSection(
        el.props as unknown as React.ComponentProps<typeof NewSessionPromptSection>
      ),
      predicate,
      acc
    );
  }
  if (el.props?.children) {
    findAllElements(el.props.children, predicate, acc);
  }
  return acc;
}

function getSelectOptionValues(
  selectEl: React.ReactElement<Record<string, unknown>>
): string[] {
  const options = findAllElements(selectEl.props.children, (el) => el.type === "option");
  return options.map((o) => String(o.props.value ?? ""));
}

afterEach(async () => {
  await resetHookHarness();
  vi.unstubAllGlobals();
});

const AGY_NORMALIZED_CATALOG: CLICatalog = {
  agent_type: "agy",
  native_supported: true,
  default_permission: "default",
  allow_full_access: true,
  default_model: "gemini-4-neon",
  default_effort: "high",
  efforts: ["low", "medium", "high", "xhigh"],
  models: [
    {
      id: "gemini-4-neon",
      name: "Gemini Neon",
      supported_efforts: ["low", "medium", "high", "xhigh"],
      default_effort: "high",
    },
    {
      id: "gemini-4-carbon",
      name: "Gemini Carbon",
      supported_efforts: ["low", "medium", "high"],
      default_effort: "medium",
    },
    {
      id: "gemini-pro-orchestrator-neon",
      name: "Orchestrator (Neon)",
      // Omitted by Go `omitempty` when a model has no configurable thought_level
    },
  ],
  modes: [],
};

describe("NewSessionModal — normalized agy per-model supported_efforts", () => {
  it("disables reasoning effort for Orchestrator (Neon) and limits Gemini Carbon to low/medium/high", async () => {
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const machine: MachineInfo = {
      machine_id: "m-1",
      name: "Dev Mac",
      os: "darwin",
      online: true,
      mode: "control",
      last_seen_at: 1700000000,
    };

    const client = {
      rpc: vi.fn(async () => ({ payload: AGY_NORMALIZED_CATALOG })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      client,
      vault,
      machines: [machine],
      sessions: [],
      defaultMachineId: "m-1",
      defaultAgent: "agy",
      onClose: vi.fn(),
      onCreated: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = await renderComponentWithHooks(NewSessionModal, props);
    await Promise.resolve();
    await Promise.resolve();
    tree = await renderComponentWithHooks(NewSessionModal, props);

    // Locate Model & Reasoning Effort <select> elements (last two selects in the form).
    const getModelAndEffortSelects = (root: React.ReactElement | null) => {
      const selects = findAllElements(root, (el) => el.type === "select");
      const modelSelect = selects.find((s) =>
        getSelectOptionValues(s).includes("gemini-4-neon")
      );
      const effortSelect = selects[selects.indexOf(modelSelect!) + 1];
      return { modelSelect: modelSelect!, effortSelect: effortSelect! };
    };

    // 1. Initial load: preselects gemini-4-neon + high, offers low/medium/high/xhigh.
    let { modelSelect, effortSelect } = getModelAndEffortSelects(tree);
    expect(modelSelect.props.value).toBe("gemini-4-neon");
    expect(effortSelect.props.value).toBe("high");
    expect(effortSelect.props.disabled).toBe(false);
    expect(getSelectOptionValues(effortSelect)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    // Select xhigh on Neon first, then switch to Carbon -> Carbon only has low/medium/high and reconciles to medium.
    (effortSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "xhigh" },
    });
    tree = await renderComponentWithHooks(NewSessionModal, props);
    ({ modelSelect, effortSelect } = getModelAndEffortSelects(tree));
    expect(effortSelect.props.value).toBe("xhigh");

    (modelSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "gemini-4-carbon" },
    });
    tree = await renderComponentWithHooks(NewSessionModal, props);
    ({ modelSelect, effortSelect } = getModelAndEffortSelects(tree));
    expect(modelSelect.props.value).toBe("gemini-4-carbon");
    expect(effortSelect.props.disabled).toBe(false);
    expect(effortSelect.props.value).toBe("medium");
    expect(getSelectOptionValues(effortSelect)).toEqual([
      "",
      "low",
      "medium",
      "high",
    ]);

    // 3. Switch to Orchestrator (Neon) (omitted supported_efforts) -> clears effort to "" and disables select!
    (modelSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "gemini-pro-orchestrator-neon" },
    });
    tree = await renderComponentWithHooks(NewSessionModal, props);
    ({ modelSelect, effortSelect } = getModelAndEffortSelects(tree));
    expect(modelSelect.props.value).toBe("gemini-pro-orchestrator-neon");
    expect(effortSelect.props.value).toBe("");
    expect(effortSelect.props.disabled).toBe(true);
    expect(getSelectOptionValues(effortSelect)).toEqual([""]);
  });

  it("accepts Windows absolute project path C:\\Users\\alice\\codes\\proj and enables file attachments", async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    try {
      const winMachine: MachineInfo = {
        machine_id: "m-win",
        name: "WinPC",
        os: "windows",
        arch: "amd64",
        mode: "control",
        online: true,
        last_seen_at: 1700000000,
      };
      const rpc = vi.fn(async (_machineId: string, method: string, payload: unknown) => {
        if (method === "get_cli_catalog") {
          return {
            type: "rpc_response",
            payload: {
              agent_type: "codex",
              native_supported: true,
              default_permission: "default",
              allow_full_access: false,
              default_model: "gpt-5",
              models: [{ id: "gpt-5", name: "GPT-5" }],
            } satisfies CLICatalog,
          };
        }
        if (method === "create_session") {
          return {
            type: "rpc_response",
            payload: {
              machine_id: "m-win",
              agent_type: "codex",
              session_id: "s-win-1",
              project_id: "p-win",
              project_name: "proj",
              project_path: "C:\\Users\\alice\\codes\\proj",
              status: "running",
              control_mode: "native",
              last_content_seq: 0,
              last_read_seq: 0,
              has_unread: false,
              watched: false,
            },
          };
        }
        return { type: "rpc_response", payload };
      });
      const client = { rpc } as unknown as HydraClient;
      const vault = {
        isUnlocked: () => true,
        signWriteEnvelope: vi.fn(async (_m: string, _a: string, p: unknown) => ({ signed: p })),
      } as unknown as VaultKeyManager;
      const onCreated = vi.fn();

      const props = {
        client,
        vault,
        machines: [winMachine],
        sessions: [],
        defaultMachineId: "m-win",
        defaultAgent: "codex",
        defaultProjectPath: "C:\\Users\\alice\\codes\\proj",
        onClose: vi.fn(),
        onCreated,
        onRequestUnlock: vi.fn(),
      };

      let tree = await renderComponentWithHooks(NewSessionModal, props);
      await Promise.resolve();
      await Promise.resolve();
      tree = await renderComponentWithHooks(NewSessionModal, props);

      // File attach button must NOT be disabled when projectPath is a Windows drive path.
      const fileBtn = findAllElements(
        tree,
        (el) =>
          el.type === "button" &&
          typeof el.props.title === "string" &&
          el.props.title.includes("Attach project file")
      )[0];
      expect(fileBtn).toBeDefined();
      expect(fileBtn?.props.disabled).toBe(false);

      // Enter a prompt and submit the form with Windows path.
      const textarea = findAllElements(tree, (el) => el.type === "textarea")[0];
      expect(textarea).toBeDefined();
      (textarea!.props.onChange as (e: { target: { value: string; selectionStart: number } }) => void)({
        target: { value: "run unit tests", selectionStart: 14 },
      });
      tree = await renderComponentWithHooks(NewSessionModal, props);

      const form = findAllElements(tree, (el) => el.type === "form")[0];
      expect(form).toBeDefined();
      await (form!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
        preventDefault: () => {},
      });

      expect(vault.signWriteEnvelope).toHaveBeenCalledWith(
        "m-win",
        "create_session",
        expect.objectContaining({
          project_path: "C:\\Users\\alice\\codes\\proj",
          text: "run unit tests",
        })
      );
      expect(onCreated).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
});
