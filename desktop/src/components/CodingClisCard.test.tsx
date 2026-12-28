import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";
import type {
  CodingCliInstallProgressEvent,
  CodingCliInstallResult,
  CodingCliUpdateItem,
  CodingCliUpdatesSnapshot,
  EnvironmentSnapshot,
} from "../utils/tauriApi";

const tauriMocks = vi.hoisted(() => ({
  checkCodingCliUpdates: vi.fn(),
  installOrUpdateCodingCli: vi.fn(),
  cancelCodingCliInstall: vi.fn(),
  listenCodingCliInstallProgress: vi.fn(),
  progressHandler: null as ((ev: CodingCliInstallProgressEvent) => void) | null,
  unlistenMock: vi.fn(),
}));

vi.mock("../utils/tauriApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/tauriApi")>();
  return {
    ...actual,
    checkCodingCliUpdates: tauriMocks.checkCodingCliUpdates,
    installOrUpdateCodingCli: tauriMocks.installOrUpdateCodingCli,
    cancelCodingCliInstall: tauriMocks.cancelCodingCliInstall,
    listenCodingCliInstallProgress: tauriMocks.listenCodingCliInstallProgress,
  };
});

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
  const useCallback = ((fn: unknown) => fn) as unknown as typeof actual.useCallback;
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

import {
  CodingClisCard,
  buildFallbackCodingClisSnapshot,
  countCompanionSkippedMajor,
  formatCliVersionBadge,
  formatCompanionRelativeChecked,
  sanitizeSafeHttpsUrl,
  selectSafeCompanionUpdateAll,
} from "./CodingClisCard";
import {
  getCompanionCliOriginLabel,
  shouldShowCompanionCLIOriginBadge,
} from "./codingClisHelpers";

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
  vi.clearAllMocks();
  tauriMocks.progressHandler = null;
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
    if (typeof el.type === "function") {
      walk((el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props));
      return;
    }
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

const baseEnvSnapshot: EnvironmentSnapshot = {
  platform: "macos",
  companion_version: "0.2.0",
  effective_mode: "local",
  effective_hub_url: "http://127.0.0.1:8080",
  pinned_workbench_url: "",
  tailscale: {
    installed: false,
    binary_path: "",
    backend_state: "",
    running: false,
    logged_in: false,
    magic_dns_enabled: false,
    magic_dns_suffix: "",
    https_enabled: false,
    self_node: null,
    peers: [],
    funnel_enabled: false,
    serve_targets: {},
    error: null,
  },
  hydra_binaries: [
    { id: "agent-server", installed: true, path: "/Users/alice/.local/bin/agent-server" },
  ],
  coding_clis: [
    { id: "codex", installed: true, path: "/usr/local/bin/codex" },
    { id: "omp", installed: true, path: "/usr/local/bin/omp" },
    { id: "claude", installed: true, path: "/usr/local/bin/claude" },
    { id: "agy", installed: true, path: "/usr/local/bin/agy" },
    { id: "qwen-code", installed: false, path: "" },
  ],
  hub_db: { path: "", initialized: true, is_laptop: false, laptop_detail: "" },
  config: {
    config_exists: true,
    config_path: "/Users/alice/.hydra/config.yaml",
    hub_url: "http://127.0.0.1:8080",
    machine_id: "m-1",
    machine_name: "Mac Studio",
    owner_pubkey: "ed25519:abc",
    mode: "control",
    allowed_roots: ["/Users/alice/codes"],
    enabled_clis: ["codex", "omp", "claude", "agy"],
    hub_transport_mode: "direct",
    has_unrestricted_root: false,
  },
  hub_service: { manager: "launchd", installed: true, running: true, detail: "" },
  service: { manager: "launchd", installed: true, running: true, detail: "" },
  companion_prefs: {
    locale: "en",
    update_channel: "auto",
    update_proxy_url: "http://user:secret@127.0.0.1:7890",
  },
};

const sampleClis: CodingCliUpdateItem[] = [
  {
    cli: "codex",
    display_name: "Codex",
    installed: true,
    binary_path: "/usr/local/bin/codex",
    version: "codex-cli 0.42.0",
    latest_version: "0.42.2",
    update_available: true,
    bump_kind: "patch",
    check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
    docs_url: "https://github.com/openai/codex",
  },
  {
    cli: "omp",
    display_name: "OMP",
    installed: true,
    binary_path: "/usr/local/bin/omp",
    version: "0.8.0",
    latest_version: "0.9.0",
    update_available: true,
    bump_kind: "minor",
    check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
  },
  {
    cli: "claude",
    display_name: "Claude Code",
    installed: true,
    binary_path: "/usr/local/bin/claude",
    version: "1.9.0 (Claude Code)",
    latest_version: "2.0.0",
    update_available: true,
    bump_kind: "major",
    check_status: "ok",
    install_strategy: "auto_package",
    package_manager: "npm",
    docs_url: "javascript:alert(1)",
  },
  {
    cli: "agy",
    display_name: "AGY",
    installed: true,
    binary_path: "/usr/local/bin/agy",
    version: "1.2.0",
    update_available: false,
    bump_kind: "none",
    check_status: "unsupported",
    install_strategy: "guided_copy",
    guided_command: "curl -fsSL https://antigravity.google/install.sh | bash",
  },
  {
    cli: "qwen-code",
    display_name: "Qwen Code",
    installed: true,
    version: "0.4.0",
    latest_version: "0.4.2",
    update_available: true,
    bump_kind: "patch",
    check_status: "ok",
    install_strategy: "guided_copy",
    prereq_missing: "node20",
    prereq_docs_url: "https://nodejs.org/",
    guided_command: "npm install -g @qwen-code/qwen-code@latest",
  },
];

const sampleUpdatesSnap: CodingCliUpdatesSnapshot = {
  platform: "macos",
  checked_at: Math.floor(Date.now() / 1000) - 180,
  update_available_count: 4,
  safe_update_available_count: 2,
  proxy_active: true,
  proxy_summary: "http://***:***@127.0.0.1:7890",
  prereqs: {
    node: { available: true, version: "v22.0.0" },
    npm: { available: true, version: "10.8.2" },
    uv: { available: false },
  },
  clis: sampleClis,
};

describe("CodingClisCard pure helpers & security guards", () => {
  it("filters safe Update All strictly to installed patch/minor auto_package CLIs and sanitizes docs URLs", () => {
    expect(selectSafeCompanionUpdateAll(sampleClis).map((c) => c.cli)).toEqual(["codex", "omp"]);
    expect(countCompanionSkippedMajor(sampleClis)).toBe(1);
    expect(formatCliVersionBadge("1.9.0 (Claude Code)")).toBe("v1.9.0");

    expect(sanitizeSafeHttpsUrl("https://nodejs.org/")).toBe("https://nodejs.org/");
    expect(sanitizeSafeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeSafeHttpsUrl("data:text/html,evil")).toBeNull();
    expect(sanitizeSafeHttpsUrl("http://insecure.example.com")).toBeNull();

    const now = 1_700_000_000_000;
    expect(formatCompanionRelativeChecked(1_699_999_970, en, now)).toBe("just now");
    expect(formatCompanionRelativeChecked(1_699_999_700, en, now)).toBe("5m ago");
    expect(formatCompanionRelativeChecked(1_699_999_700, zhCN, now)).toBe("5分钟前");

    // Legacy fallback redacts proxy credentials and never leaks password
    const fallback = buildFallbackCodingClisSnapshot(baseEnvSnapshot);
    expect(fallback.proxy_active).toBe(true);
    expect(fallback.proxy_summary).not.toContain("secret");
    expect(fallback.clis.map((c) => c.cli)).toEqual(["codex", "omp", "claude", "agy", "qwen-code"]);
  });
});

describe("CodingClisCard SSR rendering & bilingual symmetry", () => {
  it("renders vCurrent -> vLatest, Major badge, Update All, skipped major hint, sanitized docs URLs, and zh-CN labels", () => {
    const enHtml = renderToStaticMarkup(
      <CodingClisCard
        snapshot={baseEnvSnapshot}
        isManaged={false}
        windowsInstallGuides={[]}
        t={en}
        onBanner={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        initialUpdatesSnapshot={sampleUpdatesSnap}
      />
    );
    expect(enHtml).toContain('data-testid="coding-clis-card"');
    expect(enHtml).toContain('data-testid="companion-cli-update-all-btn"');
    expect(enHtml).toContain("Update All (2)");
    expect(enHtml).toContain('data-testid="companion-cli-skipped-major"');
    expect(enHtml).toContain("1 major skipped");
    expect(enHtml).toContain('data-testid="companion-cli-update-badge-codex"');
    expect(enHtml).toContain("v0.42.0 → v0.42.2");
    expect(enHtml).toContain('data-testid="companion-cli-major-badge-claude"');
    expect(enHtml).toContain('data-testid="companion-cli-managed-agy"');
    expect(enHtml).toContain('data-testid="companion-cli-copy-btn-agy"');
    expect(enHtml).toContain('data-testid="companion-cli-prereq-missing-qwen-code"');
    expect(enHtml).toContain('data-testid="companion-cli-docs-codex"');
    // javascript: URL on claude MUST NOT render an <a href>
    expect(enHtml).not.toContain('data-testid="companion-cli-docs-claude"');
    expect(enHtml).not.toContain("javascript:alert(1)");

    const zhHtml = renderToStaticMarkup(
      <CodingClisCard
        snapshot={baseEnvSnapshot}
        isManaged={false}
        windowsInstallGuides={[]}
        t={zhCN}
        onBanner={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        initialUpdatesSnapshot={sampleUpdatesSnap}
      />
    );
    expect(zhHtml).toContain("一键更新全部 (2)");
    expect(zhHtml).toContain("已跳过 1 个大版本");
    expect(zhHtml).toContain("大版本");
    expect(zhHtml).toContain("由 Antigravity 自行管理");
  });
});

describe("CodingClisCard interactive orchestration — Major Confirm, Serial Update All, Live Logs & Cancel", () => {
  it("opens Major confirmation alertdialog before updating claude, runs serial Update All skipping major, streams live logs, and cancels remaining queue", async () => {
    const calledClis: string[] = [];
    tauriMocks.listenCodingCliInstallProgress.mockImplementation(async (cb) => {
      tauriMocks.progressHandler = cb;
      return tauriMocks.unlistenMock;
    });
    tauriMocks.checkCodingCliUpdates.mockResolvedValue(sampleUpdatesSnap);
    tauriMocks.cancelCodingCliInstall.mockResolvedValue(true);

    let resolveOmp!: (res: CodingCliInstallResult) => void;
    tauriMocks.installOrUpdateCodingCli.mockImplementation(({ cli, action }) => {
      calledClis.push(cli);
      if (cli === "codex") {
        return Promise.resolve<CodingCliInstallResult>({
          ok: true,
          cli,
          action,
          status: "succeeded",
          log_tail: "codex updated to 0.42.2",
        });
      }
      if (cli === "omp") {
        return new Promise<CodingCliInstallResult>((r) => {
          resolveOmp = r;
        });
      }
      return Promise.resolve<CodingCliInstallResult>({
        ok: true,
        cli,
        action,
        status: "succeeded",
      });
    });

    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const renderCard = () =>
      renderWithHarness(() =>
        CodingClisCard({
          snapshot: baseEnvSnapshot,
          isManaged: false,
          windowsInstallGuides: [],
          t: en,
          onBanner: vi.fn(),
          onRefresh,
          initialUpdatesSnapshot: sampleUpdatesSnap,
        })
      );

    let tree = renderCard();

    // 1. Clicking Update on major CLI (claude) opens role="alertdialog" without calling IPC
    const claudeBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-action-btn-claude"
    )[0]!;
    (claudeBtn.props.onClick as () => void)();
    tree = renderCard();

    const majorDialog = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-major-confirm"
    );
    expect(majorDialog).toHaveLength(1);
    expect(majorDialog[0]!.props.role).toBe("alertdialog");
    expect(majorDialog[0]!.props.className).toBe("modal-sheet");
    expect(calledClis).toEqual([]);

    // Cancel major confirm modal -> still zero IPC calls
    const majorCancel = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-major-cancel-btn"
    )[0]!;
    (majorCancel.props.onClick as () => void)();
    tree = renderCard();
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "companion-cli-major-confirm")
    ).toHaveLength(0);

    // 2. Click Update All -> serially updates codex then omp (skipping claude/agy/qwen-code)
    const updateAllBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-update-all-btn"
    )[0]!;
    const batchPromise = (updateAllBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderCard();

    // codex completed, omp is now in flight; claude was NEVER called
    expect(calledClis).toEqual(["codex", "omp"]);
    expect(calledClis).not.toContain("claude");
    expect(calledClis).not.toContain("agy");
    expect(calledClis).not.toContain("qwen-code");

    // Click Cancel while omp is in flight -> calls cancel_coding_cli_install and marks batch cancelled
    const cancelBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-batch-cancel-btn"
    )[0]!;
    await (cancelBtn.props.onClick as () => Promise<void>)();
    expect(tauriMocks.cancelCodingCliInstall).toHaveBeenCalledTimes(1);

    resolveOmp({
      ok: false,
      cli: "omp",
      action: "update",
      status: "canceled",
      log_tail: "cancelled by user",
    });
    await batchPromise;
    await flushMicrotasks();
    tree = renderCard();

    const batchBar = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-batch-bar"
    );
    expect(batchBar).toHaveLength(1);
    expect(JSON.stringify(batchBar[0])).toContain("Cancelled");
    expect(onRefresh).toHaveBeenCalled();
  });

  it("surfaces mount check_coding_cli_updates error inline with Retry instead of silently degrading", async () => {
    tauriMocks.listenCodingCliInstallProgress.mockResolvedValue(tauriMocks.unlistenMock);
    tauriMocks.checkCodingCliUpdates
      .mockRejectedValueOnce(new Error("agent-server cli-admin exited with status 1"))
      .mockResolvedValueOnce(sampleUpdatesSnap);

    const onBanner = vi.fn();
    const renderCard = () =>
      renderWithHarness(() =>
        CodingClisCard({
          snapshot: baseEnvSnapshot,
          isManaged: false,
          windowsInstallGuides: [],
          t: en,
          onBanner,
          onRefresh: vi.fn().mockResolvedValue(undefined),
        })
      );

    let tree = renderCard();
    await flushMicrotasks();
    tree = renderCard();

    const loadErr = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-load-error"
    );
    expect(loadErr).toHaveLength(1);
    expect(loadErr[0]!.props.role).toBe("alert");
    expect(JSON.stringify(loadErr[0])).toContain("agent-server cli-admin exited with status 1");
    // Mount probe was silent -> did not spam global banner, but DID surface inline retry bar
    expect(onBanner).not.toHaveBeenCalled();

    // Clicking Retry recovers cleanly and clears inline error bar
    const retryBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "companion-cli-load-retry-btn"
    )[0]!;
    (retryBtn.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderCard();

    expect(
      findElements(tree, (el) => el.props["data-testid"] === "companion-cli-load-error")
    ).toHaveLength(0);
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "companion-cli-update-all-btn")
    ).toHaveLength(1);
  });

  it("supports auto_native in Companion Update All and enforces CLI-Fix-1 install_origin enum + badge dedup in EN and zh-CN", () => {
    // Exact 7 CLI-Fix-1 origin values + dedup matrix
    expect(getCompanionCliOriginLabel("npm_global", en)).toBe(en.codingClis.originNpmGlobal);
    expect(getCompanionCliOriginLabel("uv_tool", en)).toBe(en.codingClis.originUvTool);
    expect(getCompanionCliOriginLabel("native_self_update", en)).toBe(
      en.codingClis.originNativeSelfUpdate
    );
    expect(getCompanionCliOriginLabel("native_installer", en)).toBe(
      en.codingClis.originNativeInstaller
    );
    expect(getCompanionCliOriginLabel("homebrew", en)).toBe(en.codingClis.originHomebrew);
    expect(getCompanionCliOriginLabel("pinned_custom", en)).toBe(en.codingClis.originPinnedCustom);
    expect(getCompanionCliOriginLabel("unknown", en)).toBeNull();

    expect(shouldShowCompanionCLIOriginBadge("auto_native", undefined, "native_self_update", en)).toBe(false);
    expect(shouldShowCompanionCLIOriginBadge("auto_native", undefined, "pinned_custom", en)).toBe(true);
    expect(shouldShowCompanionCLIOriginBadge("auto_package", "npm", "npm_global", en)).toBe(false);
    expect(shouldShowCompanionCLIOriginBadge("auto_package", "uv", "uv_tool", en)).toBe(false);
    expect(shouldShowCompanionCLIOriginBadge("guided_copy", undefined, "homebrew", en)).toBe(true);
    expect(shouldShowCompanionCLIOriginBadge("guided_copy", undefined, "native_installer", en)).toBe(true);

    const extClis: CodingCliUpdateItem[] = [
      {
        cli: "claude",
        display_name: "Claude Code",
        installed: true,
        binary_path: "/Users/alice/.local/bin/claude",
        version: "2.1.0",
        latest_version: "2.1.3",
        update_available: true,
        bump_kind: "patch",
        check_status: "ok",
        install_strategy: "auto_native",
        install_origin: "native_self_update",
        shadowed_warning: "Found another claude in /opt/homebrew/bin/claude",
      },
      {
        cli: "omp",
        display_name: "OMP",
        installed: true,
        binary_path: "/opt/custom/bin/omp",
        version: "0.8.0",
        latest_version: "0.9.0",
        update_available: true,
        bump_kind: "minor",
        check_status: "ok",
        install_strategy: "auto_native",
        install_origin: "pinned_custom",
      },
      {
        cli: "codex",
        display_name: "Codex",
        installed: true,
        binary_path: "/opt/homebrew/bin/codex",
        version: "0.42.0",
        latest_version: "0.43.0",
        update_available: true,
        bump_kind: "minor",
        check_status: "ok",
        install_strategy: "guided_copy",
        install_origin: "homebrew",
        guided_command: "brew upgrade codex",
      },
    ];

    expect(selectSafeCompanionUpdateAll(extClis).map((c) => c.cli)).toEqual(["claude", "omp"]);

    const extSnap: CodingCliUpdatesSnapshot = {
      ...sampleUpdatesSnap,
      clis: extClis,
      update_available_count: 3,
      safe_update_available_count: 2,
    };

    const enHtml = renderToStaticMarkup(
      <CodingClisCard
        snapshot={baseEnvSnapshot}
        isManaged={false}
        windowsInstallGuides={[]}
        t={en}
        onBanner={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        initialUpdatesSnapshot={extSnap}
      />
    );
    expect(enHtml).toContain('data-testid="companion-cli-action-btn-claude"');
    expect(enHtml).toContain('data-testid="companion-cli-source-claude"');
    expect(enHtml).toContain("via native updater");
    expect(enHtml).not.toContain('data-testid="companion-cli-origin-claude"');
    expect(enHtml).toContain('data-testid="companion-cli-origin-omp"');
    expect(enHtml).toContain("Pinned path");
    expect(enHtml).toContain('data-testid="companion-cli-shadowed-claude"');
    expect(enHtml).toContain("PATH warning:");
    expect(enHtml).toContain('data-testid="companion-cli-origin-codex"');
    expect(enHtml).toContain("Homebrew");

    const zhHtml = renderToStaticMarkup(
      <CodingClisCard
        snapshot={baseEnvSnapshot}
        isManaged={false}
        windowsInstallGuides={[]}
        t={zhCN}
        onBanner={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        initialUpdatesSnapshot={extSnap}
      />
    );
    expect(zhHtml).toContain("通过内置更新器");
    expect(zhHtml).toContain("自定义路径");
    expect(zhHtml).toContain("PATH 冲突提示：");
    expect(zhHtml).toContain("Homebrew");
  });
});
