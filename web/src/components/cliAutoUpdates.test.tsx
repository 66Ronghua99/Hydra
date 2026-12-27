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
  applyCLIInstallJobEventToStatus,
  computeRelativeUpdateCheckPart,
  countSafeUpdateAllCLIs,
  countSkippedMajorUpdates,
  countUpdateAvailableCLIs,
  selectSafeUpdateAllCLIs,
} from "./machineCliHelpers.js";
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
  resetHarness();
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
});
