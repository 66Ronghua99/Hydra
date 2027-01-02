import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionGetCLICatalog, type CLICatalog, type HydraClient } from "@hydra/protocol";
import {
  useNewSessionCatalog,
  type UseNewSessionCatalogParams,
} from "./useNewSessionCatalog.js";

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
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function" ? (next as (prev: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { value: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = fn();
      hookState.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useCallback = ((fn: unknown) => fn) as unknown as typeof actual.useCallback;

  return {
    ...actual,
    useState,
    useRef,
    useMemo,
    useEffect,
    useCallback,
  };
});

function renderCatalogHook(params: UseNewSessionCatalogParams) {
  let result!: ReturnType<typeof useNewSessionCatalog>;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    result = useNewSessionCatalog(params);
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
  return result;
}

afterEach(() => {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
  vi.useRealTimers();
});

describe("useNewSessionCatalog", () => {
  it("loads base catalog, filters codex compact command, and calls onDisallowFullAccess when disallowed", async () => {
    const onDisallowFullAccess = vi.fn();
    const catalogPayload: CLICatalog = {
      agent_type: "codex",
      native_supported: true,
      default_permission: "default",
      allow_full_access: false,
      default_model: "gpt-5",
      default_effort: "medium",
      efforts: ["low", "medium", "high"],
      models: [{ id: "gpt-5", name: "GPT-5" }],
      modes: [],
      commands: [
        { name: "compact", kind: "control", description: "Compact thread" },
        { name: "review", kind: "command", description: "Review diff" },
      ],
    };
    const rpc = vi.fn(async () => ({ payload: catalogPayload }));
    const client = { rpc } as unknown as HydraClient;
    const params: UseNewSessionCatalogParams = {
      client,
      machineId: "m-1",
      agent: "codex",
      projectPath: "",
      refreshNonce: 0,
      onDisallowFullAccess,
    };

    renderCatalogHook(params);
    await Promise.resolve();
    await Promise.resolve();
    const state = renderCatalogHook(params);

    expect(rpc).toHaveBeenCalledWith("m-1", ActionGetCLICatalog, { agent: "codex" });
    expect(onDisallowFullAccess).toHaveBeenCalledTimes(1);
    expect(state.model).toBe("gpt-5");
    expect(state.effort).toBe("medium");
    expect(state.allowFullAccess).toBe(false);
    expect(state.allowDollarSkill).toBe(true);
    expect(state.availableCommands.map((c) => c.name)).toEqual(["review"]);
    expect(state.supportsSlashCommands).toBe(true);
  });

  it("preserves project-scoped commands when base catalog resolves after project catalog for the same machineId:agent", async () => {
    vi.useFakeTimers();

    let resolveBase!: (v: { payload: CLICatalog }) => void;
    const basePromise = new Promise<{ payload: CLICatalog }>((resolve) => {
      resolveBase = resolve;
    });

    const projectCatalog: CLICatalog = {
      agent_type: "codex",
      native_supported: true,
      default_permission: "default",
      allow_full_access: true,
      default_model: "gpt-5",
      models: [{ id: "gpt-5", name: "GPT-5" }],
      modes: [],
      commands: [{ name: "repo-skill", kind: "skill", description: "Repo skill" }],
    };

    const baseCatalog: CLICatalog = {
      agent_type: "codex",
      native_supported: true,
      default_permission: "default",
      allow_full_access: true,
      default_model: "gpt-5",
      models: [{ id: "gpt-5", name: "GPT-5" }],
      modes: [],
      commands: [{ name: "global-cmd", kind: "command", description: "Global cmd" }],
    };

    const rpc = vi.fn((_m: string, _a: string, payload: { project_path?: string }) => {
      if (payload.project_path) {
        return Promise.resolve({ payload: projectCatalog });
      }
      return basePromise;
    });

    const params: UseNewSessionCatalogParams = {
      client: { rpc } as unknown as HydraClient,
      machineId: "m-1",
      agent: "codex",
      projectPath: "/srv/repo",
      refreshNonce: 0,
    };

    renderCatalogHook(params);
    // Fire the 250ms project-scoped catalog refresh before the base RPC resolves.
    await vi.advanceTimersByTimeAsync(250);
    renderCatalogHook(params);

    // Now resolve the slower base catalog RPC.
    resolveBase({ payload: baseCatalog });
    await Promise.resolve();
    await Promise.resolve();
    const state = renderCatalogHook(params);

    expect(state.availableCommands.map((c) => c.name)).toEqual(["repo-skill"]);
    expect(state.model).toBe("gpt-5");
  });
});
