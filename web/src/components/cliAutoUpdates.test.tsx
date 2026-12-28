import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCancelMachineCLIInstall,
  ActionGetMachineCLIStatus,
  ActionInstallMachineCLI,
  EventMachineCLIInstallUpdated,
  type CLIInstallJobSnapshot,
  type GetMachineCLIStatusResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineCLIItemStatus,
  type MachineInfo,
  type VaultKeyManager,
  type WireFrame,
} from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import {
  clearAllRuntimeMemoryCaches,
  clearMachineRuntimeMemoryCaches,
} from "../cache/cacheLifecycle.js";
import { useCliInstallStore } from "../stores/cliInstallStore.js";
import {
  applyCLIInstallJobEventToStatus,
  computeRelativeUpdateCheckPart,
  countSafeUpdateAllCLIs,
  countSkippedMajorUpdates,
  countUpdateAvailableCLIs,
  getCLIInstallOriginI18nKey,
  selectSafeUpdateAllCLIs,
  shouldShowCLIOriginBadge,
  type ExtendedMachineCLIItemStatus,
} from "./machineCliHelpers.js";
import { useMachineCLIInstall } from "./useMachineCLIInstall.js";
import { MachineSkillsSection } from "./MachineSkillsSection.js";
import {
  BatchCLIUpdateBanner,
  MajorCLIUpdateConfirmDialog,
  type BatchCLIUpdateBannerProps,
  type MajorCLIUpdateConfirmDialogProps,
} from "./MachineCLIInstallControls.js";
import { CodingCLIsUpdateCard } from "./system-updates/CodingCLIsUpdateCard.js";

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
  vi.useRealTimers();
  resetHarness();
  clearAllRuntimeMemoryCaches();
  useCliInstallStore.getState().resetAll();
});

async function flushMicrotasks(ticks = 10): Promise<void> {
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

const sampleClis: MachineCLIItemStatus[] = [
  {
    cli: "codex",
    enabled: true,
    installed: true,
    version: "codex-cli 0.42.0",
    latest_version: "0.42.2",
    update_available: true,
    update_bump_kind: "patch",
    update_check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
  },
  {
    cli: "omp",
    enabled: true,
    installed: true,
    version: "0.8.0",
    latest_version: "0.9.0",
    update_available: true,
    update_bump_kind: "minor",
    update_check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
  },
  {
    cli: "claude",
    enabled: true,
    installed: true,
    version: "1.9.0 (Claude Code)",
    latest_version: "2.0.0",
    update_available: true,
    update_bump_kind: "major",
    update_check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
  },
  {
    cli: "agy",
    enabled: true,
    installed: true,
    version: "1.1.0",
    update_available: false,
    update_bump_kind: "none",
    update_check_status: "unsupported",
    install_strategy: "guided_copy",
    guided_command: "curl -fsSL https://antigravity.google/install.sh | bash",
  },
  {
    cli: "qwen-code",
    enabled: false,
    installed: true,
    version: "0.4.0",
    latest_version: "0.4.5",
    update_available: true,
    update_bump_kind: "patch",
    update_check_status: "ok",
    install_strategy: "guided_copy",
    install_prereq_missing: "node20",
  },
];

const sampleCliStatus: GetMachineCLIStatusResponse = {
  machine_id: "m-1",
  os: "darwin",
  arch: "arm64",
  prereqs: {
    node: { available: true, version: "v22.0.0" },
    npm: { available: true, version: "10.8.2" },
    uv: { available: true, version: "0.6.0" },
  },
  proxy: { mode: "direct" },
  clis: sampleClis,
  checked_at: Math.floor(Date.now() / 1000) - 60,
  updates_checked_at: Math.floor(Date.now() / 1000) - 300,
  update_available_count: 4,
  safe_update_available_count: 2,
};

const sampleConfig: GetMachineConfigResponse = {
  machine_id: "m-1",
  machine_name: "Mac Studio",
  mode: "control",
  os: "darwin",
  allowed_roots: ["/Users/dev/codes"],
  unrestricted_root_warning: false,
  enabled_clis: ["codex", "omp", "claude", "agy"],
  supported_clis: ["codex", "omp", "claude", "agy", "qwen-code"],
  cli_policies: {
    codex: { binary_path: "", default_permission: "default", allow_full_access: true, allowed_models: [], disable_native_runtime: false },
    omp: { binary_path: "", default_permission: "default", allow_full_access: true, allowed_models: [], disable_native_runtime: false },
    claude: { binary_path: "", default_permission: "default", allow_full_access: true, allowed_models: [], disable_native_runtime: false },
    agy: { binary_path: "", default_permission: "default", allow_full_access: true, allowed_models: [], disable_native_runtime: false },
    "qwen-code": { binary_path: "", default_permission: "default", allow_full_access: true, allowed_models: [], disable_native_runtime: false },
  },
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

describe("machineCliHelpers — safe Update All filtering & status recomputation", () => {
  it("selects strictly installed patch/minor auto_package CLIs and skips major, agy, unknown, and missing-prereq items", () => {
    const safe = selectSafeUpdateAllCLIs(sampleClis);
    expect(safe.map((c) => c.cli)).toEqual(["codex", "omp"]);
    expect(countSkippedMajorUpdates(sampleClis)).toBe(1);
    expect(countSafeUpdateAllCLIs(sampleCliStatus)).toBe(2);
    expect(countUpdateAvailableCLIs(sampleCliStatus)).toBe(4);

    // Relative time formatting buckets
    const now = 1_700_000_000_000;
    expect(computeRelativeUpdateCheckPart(undefined, now)).toEqual({ kind: "none" });
    expect(computeRelativeUpdateCheckPart(1_699_999_970, now)).toEqual({ kind: "just_now" });
    expect(computeRelativeUpdateCheckPart(1_699_999_700, now)).toEqual({ kind: "minutes", count: 5 });
    expect(computeRelativeUpdateCheckPart(1_699_992_800, now)).toEqual({ kind: "hours", count: 2 });
    expect(computeRelativeUpdateCheckPart(1_699_800_000, now)).toEqual({ kind: "days", count: 2 });
  });

  it("clears update_available and recomputes counts when a succeeded job reaches latest_version", () => {
    const doneJob: CLIInstallJobSnapshot = {
      job_id: "job-codex-1",
      machine_id: "m-1",
      cli: "codex",
      action: "update",
      status: "succeeded",
      used_proxy: false,
      started_at: 100,
      updated_at: 110,
      version: "0.42.2",
    };
    const next = applyCLIInstallJobEventToStatus(sampleCliStatus, doneJob, "m-1")!;
    const codex = next.clis.find((c) => c.cli === "codex")!;
    expect(codex.update_available).toBe(false);
    expect(codex.update_bump_kind).toBe("none");
    expect(next.safe_update_available_count).toBe(1);
    expect(next.update_available_count).toBe(3);
  });
});

describe("PR 2 UI Rendering — CLI Engines & System Updates CodingCLIsUpdateCard", () => {
  it("renders vCurrent -> vLatest badges, Major badge, Managed by Antigravity, Update All, skipped major hint, and bilingual zh-CN", () => {
    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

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
          initialMachineConfig={sampleConfig}
          initialBinaryDiscovery={[]}
          initialCliStatus={sampleCliStatus}
        />
      </I18nProvider>
    );

    expect(enHtml).toContain('data-testid="cli-check-updates-btn"');
    expect(enHtml).toContain('data-testid="cli-update-all-btn"');
    expect(enHtml).toContain("Update All (2)");
    expect(enHtml).toContain('data-testid="cli-skipped-major-hint"');
    expect(enHtml).toContain("1 major skipped");
    expect(enHtml).toContain('data-testid="cli-update-badge-codex"');
    expect(enHtml).toContain("v0.42.0");
    expect(enHtml).toContain("v0.42.2");
    expect(enHtml).toContain('data-testid="cli-update-badge-claude"');
    expect(enHtml).toContain('data-testid="cli-major-badge-claude"');
    expect(enHtml).toContain('data-testid="cli-managed-externally-agy"');
    expect(enHtml).toContain("Managed by Antigravity");

    // Read-only disables Update All but keeps Check Updates enabled
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={{ ...machineA, mode: "readonly" }}
          machines={[{ ...machineA, mode: "readonly" }]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={{ ...sampleConfig, mode: "readonly" }}
          initialBinaryDiscovery={[]}
          initialCliStatus={sampleCliStatus}
        />
      </I18nProvider>
    );
    expect(roHtml).toContain("检查更新");
    expect(roHtml).toContain("已跳过 1 个大版本");
    expect(roHtml).toContain("大版本");
    expect(roHtml).toContain("由 Antigravity 自行管理");
    expect(roHtml).not.toContain("machineConfig.");
    expect(roHtml).toMatch(/data-testid="cli-update-all-btn"[^>]*disabled=""/);
    expect(roHtml).not.toMatch(/data-testid="cli-check-updates-btn"[^>]*disabled=""/);
  });

  it("renders System Updates CodingCLIsUpdateCard in updatable, up-to-date, and zh-CN states", () => {
    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const updatableHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CodingCLIsUpdateCard
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          onOpenCLIEngines={vi.fn()}
          initialCliStatus={sampleCliStatus}
        />
      </I18nProvider>
    );
    expect(updatableHtml).toContain('data-testid="system-updates-coding-clis-card"');
    expect(updatableHtml).toContain('data-testid="sys-updates-cli-row-codex"');
    expect(updatableHtml).toContain('data-testid="sys-updates-cli-row-claude"');
    expect(updatableHtml).toContain('data-testid="sys-updates-cli-major-claude"');
    expect(updatableHtml).toContain('data-testid="sys-updates-cli-update-all-btn"');
    expect(updatableHtml).toContain('data-testid="sys-updates-open-cli-engines-btn"');

    const upToDateStatus: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      clis: sampleClis.map((c) => ({ ...c, update_available: false, update_bump_kind: "none" })),
      update_available_count: 0,
      safe_update_available_count: 0,
    };
    const upToDateHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <CodingCLIsUpdateCard
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          onOpenCLIEngines={vi.fn()}
          initialCliStatus={upToDateStatus}
        />
      </I18nProvider>
    );
    expect(upToDateHtml).toContain('data-testid="sys-updates-cli-up-to-date"');
    expect(upToDateHtml).toContain("当前已安装的 Coding CLI 均为最新版本");
    expect(upToDateHtml).not.toContain("updates.codingClis.");
  });
});

describe("PR 2 Interactive Orchestration — Major Confirm, Serial Update All, Cancel, Failure Isolation & Race Guards", () => {
  it("opens Major confirmation alertdialog before updating claude, and runs serial Update All skipping major + isolating item failures", async () => {
    const subscribers: Array<(frame: WireFrame) => void> = [];
    const startedClis: string[] = [];
    let jobSeq = 0;
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
      if (action === ActionGetMachineCLIStatus) {
        return { type: "rpc_response", payload: sampleCliStatus };
      }
      if (action === ActionInstallMachineCLI) {
        const inner = (payload as { signed_payload: { cli: string; action: string } }).signed_payload;
        startedClis.push(inner.cli);
        if (inner.cli === "omp") {
          return {
            type: "rpc_response",
            error: { code: "ERR_INSTALL_FAILED", message: "npm ETIMEDOUT" },
          };
        }
        const jobId = `job-${++jobSeq}`;
        return {
          type: "rpc_response",
          payload: {
            job: {
              job_id: jobId,
              machine_id: "m-1",
              cli: inner.cli,
              action: inner.action,
              status: "running",
              used_proxy: false,
              started_at: 100 + jobSeq,
              updated_at: 100 + jobSeq,
            },
          },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
        subscribers.push(cb);
        return () => {};
      }),
    } as unknown as HydraClient;
    const vault = makeStubVault(true);
    const onOpenCLIEngines = vi.fn();

    const renderCard = () =>
      renderWithHarness(() =>
        CodingCLIsUpdateCard({
          client,
          vault,
          machine: machineA,
          onRequestUnlock: vi.fn(),
          onOpenCLIEngines,
          initialCliStatus: sampleCliStatus,
          batchPollIntervalMs: 60_000,
        })
      );

    let tree = renderCard();

    // 1. Clicking Check Updates triggers read-only get_machine_cli_status({ check_updates: true })
    const checkBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-check-btn"
    )[0]!;
    (checkBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith("m-1", ActionGetMachineCLIStatus, { check_updates: true });

    // 2. Clicking Update on major CLI (claude) opens Major confirmation dialog WITHOUT firing RPC
    const claudeBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-update-btn-claude"
    )[0]!;
    (claudeBtn.props.onClick as () => void)();
    tree = renderCard();

    expect(startedClis).toEqual([]);
    const majorDialogEl = findElements(
      tree,
      (el) => el.type === MajorCLIUpdateConfirmDialog
    )[0]!;
    expect(majorDialogEl.props.open).toBe(true);
    expect((majorDialogEl.props.cliItem as MachineCLIItemStatus).cli).toBe("claude");

    // Verify rendered Major dialog markup has role="alertdialog" and expected testid
    hookHarness.active = false;
    const majorDialogHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MajorCLIUpdateConfirmDialog
          {...(majorDialogEl.props as unknown as MajorCLIUpdateConfirmDialogProps)}
        />
      </I18nProvider>
    );
    expect(majorDialogHtml).toContain('role="alertdialog"');
    expect(majorDialogHtml).toContain('data-testid="cli-major-update-confirm"');
    expect(majorDialogHtml).toContain("v1.9.0");
    expect(majorDialogHtml).toContain("v2.0.0");

    // Cancel major dialog first -> still zero install RPCs
    (majorDialogEl.props.onCancel as () => void)();
    tree = renderCard();
    const majorAfterCancel = findElements(
      tree,
      (el) => el.type === MajorCLIUpdateConfirmDialog
    )[0]!;
    expect(majorAfterCancel.props.open).toBe(false);
    expect(startedClis).toEqual([]);

    // 3. Click Update All -> serially runs ONLY [codex, omp], strictly skipping claude/agy/qwen-code
    const updateAllBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-update-all-btn"
    )[0]!;
    const batchPromise = (updateAllBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderCard();

    // First item (codex) is running; omp has NOT started yet
    expect(startedClis).toEqual(["codex"]);

    // Push WS terminal event for codex -> orchestrator advances to omp (which fails) -> finishes with mixed summary
    subscribers.forEach((cb) =>
      cb({
        type: "event",
        action: EventMachineCLIInstallUpdated,
        machine_id: "m-1",
        payload: {
          job_id: "job-1",
          machine_id: "m-1",
          cli: "codex",
          action: "update",
          status: "succeeded",
          used_proxy: false,
          started_at: 101,
          updated_at: 110,
          version: "0.42.2",
        },
      })
    );
    await batchPromise;
    await flushMicrotasks();
    tree = renderCard();

    expect(startedClis).toEqual(["codex", "omp"]);
    expect(startedClis).not.toContain("claude");
    expect(startedClis).not.toContain("agy");
    expect(startedClis).not.toContain("qwen-code");

    const batchBannerEl = findElements(
      tree,
      (el) => el.type === BatchCLIUpdateBanner
    );
    expect(batchBannerEl).toHaveLength(1);
    hookHarness.active = false;
    const batchBannerHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <BatchCLIUpdateBanner
          {...(batchBannerEl[0]!.props as unknown as BatchCLIUpdateBannerProps)}
        />
      </I18nProvider>
    );
    expect(batchBannerHtml).toContain('data-testid="sys-updates-cli-batch-update-bar"');
    expect(batchBannerHtml).toContain("1 updated · 1 failed");
    expect(batchBannerHtml).toContain("npm ETIMEDOUT");
  });

  it("cancels active batch job and clears remaining queue on Cancel, prompts unlock when locked, and hides on legacy ERR_NOT_SUPPORTED", async () => {
    const startedClis: string[] = [];
    const cancelledJobIds: string[] = [];
    const rpc = vi.fn().mockImplementation(async (machineId: string, action: string, payload: unknown) => {
      if (action === ActionGetMachineCLIStatus && machineId === "m-2") {
        return {
          type: "rpc_response",
          error: { code: "ERR_NOT_SUPPORTED", message: "unknown action: get_machine_cli_status" },
        };
      }
      if (action === ActionInstallMachineCLI) {
        const inner = (payload as { signed_payload: { cli: string } }).signed_payload;
        startedClis.push(inner.cli);
        return {
          type: "rpc_response",
          payload: {
            job: {
              job_id: `job-cancel-${startedClis.length}`,
              machine_id: "m-1",
              cli: inner.cli,
              action: "update",
              status: "running",
              used_proxy: false,
              started_at: 200,
              updated_at: 200,
            },
          },
        };
      }
      if (action === ActionCancelMachineCLIInstall) {
        const inner = (payload as { signed_payload: { job_id?: string } }).signed_payload;
        cancelledJobIds.push(inner.job_id ?? "");
        return { type: "rpc_response", payload: { cancelled: true } };
      }
      return { type: "rpc_response", payload: sampleCliStatus };
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    // Vault locked -> triggers onRequestUnlock without running batch
    const lockedUnlock = vi.fn();
    let tree = renderWithHarness(() =>
      CodingCLIsUpdateCard({
        client,
        vault: makeStubVault(false),
        machine: machineA,
        onRequestUnlock: lockedUnlock,
        initialCliStatus: sampleCliStatus,
        batchPollIntervalMs: 60_000,
      })
    );
    const lockedUpdateAll = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-update-all-btn"
    )[0]!;
    (lockedUpdateAll.props.onClick as () => void)();
    await flushMicrotasks();
    expect(lockedUnlock).toHaveBeenCalledTimes(1);
    expect(startedClis).toEqual([]);

    // Unlocked -> start batch, then Cancel while codex is running -> cancels job & never starts omp
    resetHarness();
    const unlockedVault = makeStubVault(true);
    let currentMachine = machineA;
    const renderUnlocked = () =>
      renderWithHarness(() =>
        CodingCLIsUpdateCard({
          client,
          vault: unlockedVault,
          machine: currentMachine,
          onRequestUnlock: vi.fn(),
          initialCliStatus: currentMachine.machine_id === "m-1" ? sampleCliStatus : null,
          batchPollIntervalMs: 60_000,
        })
      );

    tree = renderUnlocked();
    const updateAllBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-update-all-btn"
    )[0]!;
    const runPromise = (updateAllBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderUnlocked();
    expect(startedClis).toEqual(["codex"]);

    const batchBannerRunning = findElements(
      tree,
      (el) => el.type === BatchCLIUpdateBanner
    )[0]!;
    await (batchBannerRunning.props.onCancel as () => Promise<void>)();
    await runPromise;
    await flushMicrotasks();

    expect(cancelledJobIds).toEqual(["job-cancel-1"]);
    expect(startedClis).toEqual(["codex"]);

    // Switch to legacy machine B -> hides card gracefully (returns null)
    currentMachine = machineB;
    tree = renderUnlocked();
    await flushMicrotasks();
    tree = renderUnlocked();
    expect(tree).toBeNull();
  });

  it("renders last_job async failure with explicit error alert and tail log, and supports active_job cancel in CodingCLIsUpdateCard", async () => {
    const cancelledIds: string[] = [];
    const client = {
      rpc: vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
        if (action === ActionCancelMachineCLIInstall) {
          const inner = (payload as { signed_payload: { job_id?: string } }).signed_payload;
          cancelledIds.push(inner.job_id ?? "");
          return {
            type: "rpc_response",
            payload: {
              job: {
                job_id: inner.job_id ?? "job-running-1",
                machine_id: "m-1",
                cli: "claude",
                action: "update",
                status: "cancelled",
                used_proxy: false,
                started_at: 200,
                updated_at: 210,
              },
            },
          };
        }
        return { type: "rpc_response", payload: {} };
      }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    // 1. Failed last_job must stay visible even when no updates are listed (never masked by Up to Date)
    const failedStatus: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      clis: sampleClis.map((c) => ({ ...c, update_available: false, update_bump_kind: "none" })),
      update_available_count: 0,
      safe_update_available_count: 0,
      last_job: {
        job_id: "job-fail-42",
        machine_id: "m-1",
        cli: "codex",
        action: "update",
        status: "failed",
        used_proxy: false,
        started_at: 100,
        updated_at: 115,
        error: "EACCES: permission denied, mkdir '/usr/local/lib/node_modules'",
        log_tail: "npm ERR! code EACCES\nnpm ERR! syscall mkdir",
      },
    };

    const failedHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <CodingCLIsUpdateCard
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          initialCliStatus={failedStatus}
        />
      </I18nProvider>
    );
    expect(failedHtml).toContain('data-testid="sys-updates-cli-job-panel"');
    expect(failedHtml).toContain('data-testid="sys-updates-cli-job-status"');
    expect(failedHtml).toContain('data-testid="sys-updates-cli-job-error"');
    expect(failedHtml).toContain("EACCES: permission denied");
    expect(failedHtml).toContain('data-testid="sys-updates-cli-job-log"');
    expect(failedHtml).toContain("npm ERR! code EACCES");
    expect(failedHtml).not.toContain('data-testid="sys-updates-cli-up-to-date"');

    // 2. Running active_job renders Cancel button and dispatches signed cancel RPC
    const runningStatus: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      active_job: {
        job_id: "job-running-1",
        machine_id: "m-1",
        cli: "claude",
        action: "update",
        status: "running",
        used_proxy: false,
        started_at: 200,
        updated_at: 205,
        log_tail: "Downloading native updater...",
      },
    };
    const tree = renderWithHarness(() =>
      CodingCLIsUpdateCard({
        client,
        vault: makeStubVault(true),
        machine: machineA,
        onRequestUnlock: vi.fn(),
        initialCliStatus: runningStatus,
        singlePollIntervalMs: 60_000,
      })
    );
    const cancelBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "sys-updates-cli-job-cancel-btn"
    )[0]!;
    await (cancelBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    expect(cancelledIds).toEqual(["job-running-1"]);
  });

  it("supports auto_native in Update All and enforces CLI-Fix-1 install_origin enum + badge dedup in EN and zh-CN", () => {
    // Exact 7 CLI-Fix-1 origin values + dedup matrix
    expect(getCLIInstallOriginI18nKey("npm_global")).toBe("machineConfig.cliOrigin.npm_global");
    expect(getCLIInstallOriginI18nKey("uv_tool")).toBe("machineConfig.cliOrigin.uv_tool");
    expect(getCLIInstallOriginI18nKey("native_self_update")).toBe(
      "machineConfig.cliOrigin.native_self_update"
    );
    expect(getCLIInstallOriginI18nKey("native_installer")).toBe(
      "machineConfig.cliOrigin.native_installer"
    );
    expect(getCLIInstallOriginI18nKey("homebrew")).toBe("machineConfig.cliOrigin.homebrew");
    expect(getCLIInstallOriginI18nKey("pinned_custom")).toBe(
      "machineConfig.cliOrigin.pinned_custom"
    );
    expect(getCLIInstallOriginI18nKey("unknown")).toBeNull();

    // Dedup hides only exact duplicates; preserves pinned_custom alongside auto_native
    expect(shouldShowCLIOriginBadge("auto_native", undefined, "native_self_update")).toBe(false);
    expect(shouldShowCLIOriginBadge("auto_native", undefined, "pinned_custom")).toBe(true);
    expect(shouldShowCLIOriginBadge("auto_package", "npm", "npm_global")).toBe(false);
    expect(shouldShowCLIOriginBadge("auto_package", "uv", "uv_tool")).toBe(false);
    expect(shouldShowCLIOriginBadge("guided_copy", undefined, "homebrew")).toBe(true);
    expect(shouldShowCLIOriginBadge("guided_copy", undefined, "native_installer")).toBe(true);
    expect(shouldShowCLIOriginBadge("guided_copy", undefined, "unknown")).toBe(false);

    const extendedClis: ExtendedMachineCLIItemStatus[] = [
      {
        cli: "claude",
        enabled: true,
        installed: true,
        version: "2.1.0",
        latest_version: "2.1.4",
        update_available: true,
        update_bump_kind: "patch",
        update_check_status: "ok",
        install_strategy: "auto_native",
        install_origin: "native_self_update",
        shadowed_warning: "Another claude binary in /opt/homebrew/bin/claude shadows ~/.local/bin/claude",
      },
      {
        cli: "omp",
        enabled: true,
        installed: true,
        version: "0.8.0",
        latest_version: "0.9.0",
        update_available: true,
        update_bump_kind: "minor",
        update_check_status: "ok",
        install_strategy: "auto_native",
        install_origin: "pinned_custom",
      },
      {
        cli: "codex",
        enabled: true,
        installed: true,
        version: "0.42.0",
        latest_version: "0.43.0",
        update_available: true,
        update_bump_kind: "minor",
        update_check_status: "ok",
        install_strategy: "guided_copy",
        install_origin: "homebrew",
        guided_command: "brew upgrade codex",
      },
    ];
    const safe = selectSafeUpdateAllCLIs(extendedClis as MachineCLIItemStatus[]);
    expect(safe.map((c) => c.cli)).toEqual(["claude", "omp"]);

    const extStatus: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      clis: extendedClis as MachineCLIItemStatus[],
      update_available_count: 3,
      safe_update_available_count: 2,
    };
    const client = {
      rpc: vi.fn().mockResolvedValue({ type: "rpc_response", payload: {} }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const cardZhHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <CodingCLIsUpdateCard
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          onRequestUnlock={vi.fn()}
          initialCliStatus={extStatus}
        />
      </I18nProvider>
    );
    expect(cardZhHtml).toContain('data-testid="sys-updates-cli-update-btn-claude"');
    expect(cardZhHtml).toContain('data-testid="sys-updates-cli-source-claude"');
    expect(cardZhHtml).toContain("通过内置更新器");
    // auto_native + native_self_update suppresses duplicate origin pill
    expect(cardZhHtml).not.toContain('data-testid="sys-updates-cli-origin-claude"');
    // auto_native + pinned_custom preserves Pinned path pill
    expect(cardZhHtml).toContain('data-testid="sys-updates-cli-origin-omp"');
    expect(cardZhHtml).toContain("自定义路径");
    expect(cardZhHtml).toContain('data-testid="sys-updates-cli-shadowed-claude"');
    expect(cardZhHtml).toContain("PATH 冲突提示：");
    expect(cardZhHtml).toContain('data-testid="sys-updates-cli-origin-codex"');
    expect(cardZhHtml).toContain("Homebrew");
    expect(cardZhHtml).not.toContain("machineConfig.");
    expect(cardZhHtml).not.toContain("updates.codingClis.");

    const skillsEnHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={client}
          vault={makeStubVault()}
          machine={machineA}
          machines={[machineA]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialSubTab="clis"
          initialMachineConfig={sampleConfig}
          initialBinaryDiscovery={[]}
          initialCliStatus={extStatus}
        />
      </I18nProvider>
    );
    expect(skillsEnHtml).toContain('data-testid="cli-install-btn-claude"');
    expect(skillsEnHtml).toContain('data-testid="cli-install-source-claude"');
    expect(skillsEnHtml).toContain("via native updater");
    expect(skillsEnHtml).not.toContain('data-testid="cli-install-origin-claude"');
    expect(skillsEnHtml).toContain('data-testid="cli-install-origin-omp"');
    expect(skillsEnHtml).toContain("Pinned path");
    expect(skillsEnHtml).toContain('data-testid="cli-shadowed-warning-claude"');
    expect(skillsEnHtml).toContain("PATH warning:");
    expect(skillsEnHtml).toContain('data-testid="cli-install-origin-codex"');
    expect(skillsEnHtml).toContain("Homebrew");
    expect(skillsEnHtml).not.toContain("machineConfig.");
  });

  it("polls single-CLI install status when WS events are dropped, converges to terminal failed state, and clears timer", async () => {
    vi.useFakeTimers();
    let pollCalls = 0;
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string) => {
      if (action === ActionInstallMachineCLI) {
        return {
          type: "rpc_response",
          payload: {
            job: {
              job_id: "job-single-poll-1",
              machine_id: "m-1",
              cli: "codex",
              action: "update",
              status: "running",
              used_proxy: false,
              started_at: 500,
              updated_at: 500,
              log_tail: "Starting update...",
            },
          },
        };
      }
      if (action === ActionGetMachineCLIStatus) {
        pollCalls += 1;
        if (pollCalls === 1) {
          return {
            type: "rpc_response",
            payload: {
              ...sampleCliStatus,
              active_job: {
                job_id: "job-single-poll-1",
                machine_id: "m-1",
                cli: "codex",
                action: "update",
                status: "running",
                used_proxy: false,
                started_at: 500,
                updated_at: 505,
                log_tail: "Starting update...\nFetching tarball...",
              },
            },
          };
        }
        return {
          type: "rpc_response",
          payload: {
            ...sampleCliStatus,
            active_job: undefined,
            last_job: {
              job_id: "job-single-poll-1",
              machine_id: "m-1",
              cli: "codex",
              action: "update",
              status: "failed",
              used_proxy: false,
              started_at: 500,
              updated_at: 510,
              error: "exit status 1: network unreachable",
              log_tail: "Starting update...\nFetching tarball...\nERR network unreachable",
            },
          },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = {
      rpc,
      // Intentionally emits zero WS events
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const renderHook = () =>
      renderWithHarness(() =>
        useMachineCLIInstall({
          client,
          vault: makeStubVault(true),
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialCliStatus: sampleCliStatus,
          skipInitialFetch: true,
          singlePollIntervalMs: 1500,
        })
      );

    let hook = renderHook();
    await hook.handleStartCLIInstall("codex", "update");
    await flushMicrotasks();
    hook = renderHook();
    expect(hook.cliStatus?.active_job?.job_id).toBe("job-single-poll-1");
    expect(pollCalls).toBe(0);

    // Tick 1: still running with appended log
    vi.advanceTimersByTime(1500);
    await flushMicrotasks();
    hook = renderHook();
    expect(pollCalls).toBe(1);
    expect(hook.cliStatus?.active_job?.log_tail).toContain("Fetching tarball...");

    // Tick 2: converges to terminal failed state and stops polling
    vi.advanceTimersByTime(1500);
    await flushMicrotasks();
    hook = renderHook();
    expect(pollCalls).toBe(2);
    expect(hook.cliStatus?.active_job).toBeUndefined();
    expect(hook.cliStatus?.last_job?.status).toBe("failed");
    expect(hook.cliStatus?.last_job?.error).toContain("network unreachable");

    // Further timer ticks must NOT fire extra RPC polls
    vi.advanceTimersByTime(6000);
    await flushMicrotasks();
    expect(pollCalls).toBe(2);
  });

  it("synchronizes CLI status and active/last jobs across Settings views via shared Zustand cliInstallStore", async () => {
    const client = {
      rpc: vi.fn().mockImplementation(async (_m: string, action: string) => {
        if (action === ActionInstallMachineCLI) {
          return {
            type: "rpc_response",
            payload: {
              job: {
                job_id: "job-shared-1",
                machine_id: "m-1",
                cli: "codex",
                action: "update",
                status: "running",
                used_proxy: false,
                started_at: 700,
                updated_at: 700,
                log_tail: "Shared install started",
              },
            },
          };
        }
        return { type: "rpc_response", payload: sampleCliStatus };
      }),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    // Mount two independent views/hooks for the same machine m-1 (simulating Machine & Skills + System Updates)
    const renderBoth = () =>
      renderWithHarness(() => {
        const machineSkillsHook = useMachineCLIInstall({
          client,
          vault: makeStubVault(true),
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialCliStatus: sampleCliStatus,
          skipInitialFetch: true,
          singlePollIntervalMs: 60_000,
        });
        const systemUpdatesHook = useMachineCLIInstall({
          client,
          vault: makeStubVault(true),
          machine: machineA,
          onRequestUnlock: vi.fn(),
          skipInitialFetch: true,
          singlePollIntervalMs: 60_000,
        });
        const otherMachineHook = useMachineCLIInstall({
          client,
          vault: makeStubVault(true),
          machine: machineB,
          onRequestUnlock: vi.fn(),
          skipInitialFetch: true,
          singlePollIntervalMs: 60_000,
        });
        return { machineSkillsHook, systemUpdatesHook, otherMachineHook };
      });

    // Mount effects write initialCliStatus into cliInstallStore; commit next render so sibling hook reflects it
    let views = renderBoth();
    views = renderBoth();
    expect(views.systemUpdatesHook.cliStatus?.machine_id).toBe("m-1");
    expect(views.otherMachineHook.cliStatus).toBeNull();

    // Start update in Machine & Skills -> System Updates immediately reflects active_job, while m-2 remains isolated
    await views.machineSkillsHook.handleStartCLIInstall("codex", "update");
    await flushMicrotasks();
    views = renderBoth();
    expect(views.machineSkillsHook.cliStatus?.active_job?.job_id).toBe("job-shared-1");
    expect(views.systemUpdatesHook.cliStatus?.active_job?.job_id).toBe("job-shared-1");
    expect(views.otherMachineHook.cliStatus).toBeNull();
  });

  it("keeps headless batch Update All running across tab unmount without orphaning running=true, and fences in-flight RPCs against logout/revocation ([C2-1])", async () => {
    vi.useFakeTimers();
    let pollStage = 0;
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string, payload: unknown) => {
      if (action === ActionInstallMachineCLI) {
        const inner = (payload as { signed_payload: { cli: string } }).signed_payload;
        return {
          type: "rpc_response",
          payload: {
            job: {
              job_id: `job-bg-${inner.cli}`,
              machine_id: "m-1",
              cli: inner.cli,
              action: "update",
              status: "running",
              used_proxy: false,
              started_at: 800,
              updated_at: 800,
            },
          },
        };
      }
      if (action === ActionGetMachineCLIStatus) {
        pollStage += 1;
        if (pollStage === 1) {
          return {
            type: "rpc_response",
            payload: {
              ...sampleCliStatus,
              active_job: undefined,
              last_job: {
                job_id: "job-bg-codex",
                machine_id: "m-1",
                cli: "codex",
                action: "update",
                status: "succeeded",
                used_proxy: false,
                started_at: 800,
                updated_at: 810,
                version: "0.42.2",
              },
            },
          };
        }
        return {
          type: "rpc_response",
          payload: {
            ...sampleCliStatus,
            active_job: undefined,
            last_job: {
              job_id: "job-bg-omp",
              machine_id: "m-1",
              cli: "omp",
              action: "update",
              status: "succeeded",
              used_proxy: false,
              started_at: 811,
              updated_at: 820,
              version: "0.9.0",
            },
          },
        };
      }
      return { type: "rpc_response", payload: sampleCliStatus };
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const hook = renderWithHarness(() =>
      useMachineCLIInstall({
        client,
        vault: makeStubVault(true),
        machine: machineA,
        onRequestUnlock: vi.fn(),
        initialCliStatus: sampleCliStatus,
        skipInitialFetch: true,
        batchPollIntervalMs: 500,
      })
    );

    const batchPromise = hook.handleStartBatchUpdateAll();
    await flushMicrotasks();
    expect(useCliInstallStore.getState().byMachine["m-1"]?.batchUpdate?.running).toBe(true);

    // Unmount Settings tab mid-batch -> runner continues headlessly and settles cleanly (never stuck running: true)
    resetHarness();

    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    await batchPromise;

    const settled = useCliInstallStore.getState().byMachine["m-1"]?.batchUpdate;
    expect(settled?.running).toBe(false);
    expect(settled?.finished).toBe(true);
    expect(settled?.succeeded).toEqual(["codex", "omp"]);

    // [C2-1] Cache-epoch fence: in-flight loadCliStatus resolving after machine revocation/logout must NOT resurrect cache
    let resolveLateLoad!: (val: unknown) => void;
    const lateClient = {
      rpc: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveLateLoad = resolve;
          })
      ),
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const hook2 = renderWithHarness(() =>
      useMachineCLIInstall({
        client: lateClient,
        vault: makeStubVault(true),
        machine: machineA,
        onRequestUnlock: vi.fn(),
        skipInitialFetch: true,
      })
    );
    const loadPromise = hook2.loadCliStatus(false);
    await flushMicrotasks(2);

    // Revoke machine / logout before RPC resolves
    clearMachineRuntimeMemoryCaches("m-1");
    expect(useCliInstallStore.getState().byMachine["m-1"]).toBeUndefined();

    resolveLateLoad({ type: "rpc_response", payload: sampleCliStatus });
    await loadPromise;
    await flushMicrotasks();
    expect(useCliInstallStore.getState().byMachine["m-1"]).toBeUndefined();
  });

  it("handles replaced active_job, auth error stop, stale terminal last_job guard, and machine-switch modal reset", async () => {
    vi.useFakeTimers();

    // LOW #7: stale older terminal job must never overwrite newer last_job
    const statusWithNewerLast: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      last_job: {
        job_id: "job-newer",
        machine_id: "m-1",
        cli: "codex",
        action: "update",
        status: "succeeded",
        used_proxy: false,
        started_at: 200,
        updated_at: 210,
      },
    };
    const merged = applyCLIInstallJobEventToStatus(
      statusWithNewerLast,
      {
        job_id: "job-older",
        machine_id: "m-1",
        cli: "codex",
        action: "update",
        status: "failed",
        used_proxy: false,
        started_at: 100,
        updated_at: 110,
        error: "stale failure",
      },
      "m-1"
    );
    expect(merged?.last_job?.job_id).toBe("job-newer");

    // MEDIUM #4: single-task polling syncs replaced active_job and stops immediately on ERR_UNAUTHORIZED
    let pollCount = 0;
    const rpc = vi.fn().mockImplementation(async (_m: string, action: string) => {
      if (action === ActionGetMachineCLIStatus) {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            type: "rpc_response",
            payload: {
              ...sampleCliStatus,
              active_job: {
                job_id: "job-replaced-2",
                machine_id: "m-1",
                cli: "omp",
                action: "update",
                status: "running",
                used_proxy: false,
                started_at: 910,
                updated_at: 910,
              },
            },
          };
        }
        return {
          type: "rpc_response",
          error: { code: "ERR_UNAUTHORIZED", message: "session expired" },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const client = {
      rpc,
      subscribeEvent: vi.fn().mockReturnValue(() => {}),
    } as unknown as HydraClient;

    const initialRunning: GetMachineCLIStatusResponse = {
      ...sampleCliStatus,
      active_job: {
        job_id: "job-old-1",
        machine_id: "m-1",
        cli: "codex",
        action: "update",
        status: "running",
        used_proxy: false,
        started_at: 900,
        updated_at: 900,
      },
    };
    const renderPollHook = () =>
      renderWithHarness(() =>
        useMachineCLIInstall({
          client,
          vault: makeStubVault(true),
          machine: machineA,
          onRequestUnlock: vi.fn(),
          initialCliStatus: initialRunning,
          skipInitialFetch: true,
          singlePollIntervalMs: 1000,
        })
      );

    let h = renderPollHook();
    expect(h.cliStatus?.active_job?.job_id).toBe("job-old-1");

    // Tick 1: server reports replaced active_job -> store adopts job-replaced-2
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    h = renderPollHook();
    expect(h.cliStatus?.active_job?.job_id).toBe("job-replaced-2");

    // Tick 2: ERR_UNAUTHORIZED stops polling permanently
    vi.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(pollCount).toBe(2);

    vi.advanceTimersByTime(30_000);
    await flushMicrotasks();
    expect(pollCount).toBe(2);

    // LOW #6: switching machine in CodingCLIsUpdateCard clears open Major confirmation modal
    resetHarness();
    let activeMachine = machineA;
    const renderCard = () =>
      renderWithHarness(() =>
        CodingCLIsUpdateCard({
          client,
          vault: makeStubVault(true),
          machine: activeMachine,
          onRequestUnlock: vi.fn(),
          initialCliStatus: activeMachine.machine_id === "m-1" ? sampleCliStatus : null,
          singlePollIntervalMs: 60_000,
        })
      );
    let cardTree = renderCard();
    const claudeBtn = findElements(
      cardTree,
      (el) => el.props["data-testid"] === "sys-updates-cli-update-btn-claude"
    )[0]!;
    (claudeBtn.props.onClick as () => void)();
    cardTree = renderCard();
    expect(
      findElements(cardTree, (el) => el.type === MajorCLIUpdateConfirmDialog)[0]!.props.open
    ).toBe(true);

    activeMachine = machineB;
    cardTree = renderCard();
    cardTree = renderCard();
    expect(
      findElements(cardTree, (el) => el.type === MajorCLIUpdateConfirmDialog)[0]!.props.open
    ).toBe(false);
  });
});
