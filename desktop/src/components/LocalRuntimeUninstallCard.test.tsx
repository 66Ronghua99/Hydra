import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";
import type {
  LocalUninstallInspection,
  LocalUninstallResult,
} from "../utils/tauriApi";
import {
  LocalRuntimeUninstallCard,
  UNINSTALL_CONFIRM_PHRASE,
  buildLocalUninstallPayload,
  canExecuteLocalUninstall,
  resolveLocalizedNextSteps,
  runSingleFlightUninstall,
} from "./LocalRuntimeUninstallCard";

const sampleInspection: LocalUninstallInspection = {
  platform: "macos",
  sandboxed: false,
  services: [
    {
      name: "com.hydra.agent",
      manager: "launchd",
      path: "/Users/alice/Library/LaunchAgents/com.hydra.agent.plist",
      exists: true,
      running: true,
    },
  ],
  cli_binaries: [
    {
      name: "hydra",
      path: "/Users/alice/.hydra/bin/hydra",
      source: "hydra_bin",
      is_symlink: false,
    },
  ],
  data_dir: {
    path: "/Users/alice/.hydra",
    exists: true,
    item_count: 5,
    preserved_by_default: true,
    notable_entries: ["config.yaml", "coworkers", "machine.key"],
  },
  next_steps: [
    "Quit Hydra from the menu bar icon.",
    "Drag /Applications/Hydra.app to Trash to remove the desktop app bundle.",
  ],
};

const sampleResult: LocalUninstallResult = {
  platform: "macos",
  sandboxed: false,
  removed: [
    {
      kind: "service",
      target: "com.hydra.agent",
      detail: "Unloaded macOS LaunchAgent 'com.hydra.agent'",
    },
  ],
  preserved: [
    {
      kind: "data_dir",
      target: "/Users/alice/.hydra",
      detail: "Preserved by default (config, keys, Coworker SOUL/MEMORY)",
    },
  ],
  skipped: [],
  errors: [],
  next_steps: sampleInspection.next_steps,
};

describe("LocalRuntimeUninstallCard helpers", () => {
  it("requires at least one target and exact UNINSTALL phrase when removing ~/.hydra", () => {
    expect(
      canExecuteLocalUninstall({
        removeServices: false,
        removeCliBinaries: false,
        removeDataDir: false,
        confirmPhrase: "",
      })
    ).toBe(false);

    expect(
      canExecuteLocalUninstall({
        removeServices: true,
        removeCliBinaries: false,
        removeDataDir: false,
        confirmPhrase: "",
      })
    ).toBe(true);

    // Deleting ~/.hydra MUST stay locked until exact UNINSTALL phrase is entered.
    for (const bad of ["", "uninstall", "DELETE", "UNINSTALL!"]) {
      expect(
        canExecuteLocalUninstall({
          removeServices: true,
          removeCliBinaries: true,
          removeDataDir: true,
          confirmPhrase: bad,
        })
      ).toBe(false);
    }

    expect(
      canExecuteLocalUninstall({
        removeServices: false,
        removeCliBinaries: false,
        removeDataDir: true,
        confirmPhrase: `  ${UNINSTALL_CONFIRM_PHRASE}  `,
      })
    ).toBe(true);
  });

  it("omits confirm_phrase unless removeDataDir is enabled", () => {
    expect(
      buildLocalUninstallPayload({
        removeServices: true,
        removeCliBinaries: true,
        removeDataDir: false,
        confirmPhrase: "UNINSTALL",
      })
    ).toEqual({
      remove_services: true,
      remove_cli_binaries: true,
      remove_data_dir: false,
      confirm_phrase: undefined,
    });

    expect(
      buildLocalUninstallPayload({
        removeServices: false,
        removeCliBinaries: false,
        removeDataDir: true,
        confirmPhrase: " UNINSTALL ",
      })
    ).toEqual({
      remove_services: false,
      remove_cli_binaries: false,
      remove_data_dir: true,
      confirm_phrase: "UNINSTALL",
    });
  });

  it("enforces single-flight execution on rapid double clicks and resets after completion", async () => {
    const inFlightRef = { current: false };
    let resolveRun: ((res: LocalUninstallResult) => void) | null = null;
    const executeFn = vi.fn(
      () =>
        new Promise<LocalUninstallResult>((resolve) => {
          resolveRun = resolve;
        })
    );
    const onStart = vi.fn();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onFinally = vi.fn();
    const payload = buildLocalUninstallPayload({
      removeServices: true,
      removeCliBinaries: false,
      removeDataDir: false,
      confirmPhrase: "",
    });

    const first = runSingleFlightUninstall({
      inFlightRef,
      canExecute: true,
      payload,
      executeFn,
      onStart,
      onSuccess,
      onError,
      onFinally,
    });
    const second = runSingleFlightUninstall({
      inFlightRef,
      canExecute: true,
      payload,
      executeFn,
      onStart,
      onSuccess,
      onError,
      onFinally,
    });

    expect(await second).toBe(false);
    expect(executeFn).toHaveBeenCalledTimes(1);
    expect(inFlightRef.current).toBe(true);

    resolveRun!(sampleResult);
    expect(await first).toBe(true);
    expect(inFlightRef.current).toBe(false);
    expect(onSuccess).toHaveBeenCalledWith(sampleResult);
    expect(onError).not.toHaveBeenCalled();
    expect(onFinally).toHaveBeenCalledTimes(1);
  });

  it("localizes platform next steps for macOS, Windows, Linux, and falls back for unknown OS", () => {
    expect(resolveLocalizedNextSteps("macos", [], zhCN)).toEqual([
      zhCN.uninstall.nextStepMacosQuit,
      zhCN.uninstall.nextStepMacosApp,
    ]);
    expect(resolveLocalizedNextSteps("windows", [], zhCN)).toEqual([
      zhCN.uninstall.nextStepWindowsQuit,
      zhCN.uninstall.nextStepWindowsApps,
    ]);
    expect(resolveLocalizedNextSteps("linux", [], en)).toEqual([
      en.uninstall.nextStepLinuxQuit,
      en.uninstall.nextStepLinuxPkg,
    ]);
    expect(resolveLocalizedNextSteps("freebsd", ["Custom step"], en)).toEqual(["Custom step"]);
    expect(resolveLocalizedNextSteps("freebsd", [], en)).toEqual([en.uninstall.nextStepGeneric]);
  });
});

describe("LocalRuntimeUninstallCard rendering (EN & zh-CN)", () => {
  it("renders managed services, binaries, default-preserved ~/.hydra badge, and next steps", () => {
    const htmlEn = renderToStaticMarkup(
      <LocalRuntimeUninstallCard
        t={en}
        onBanner={vi.fn()}
        initialInspection={sampleInspection}
        skipAutoLoad
      />
    );
    expect(htmlEn).toContain('data-testid="local-uninstall-card"');
    expect(htmlEn).toContain("com.hydra.agent");
    expect(htmlEn).toContain("/Users/alice/.hydra/bin/hydra");
    expect(htmlEn).toContain(en.uninstall.preservedByDefaultBadge);
    expect(htmlEn).toContain("coworkers");
    expect(htmlEn).toContain("Hydra.app");

    const htmlZhDanger = renderToStaticMarkup(
      <LocalRuntimeUninstallCard
        t={zhCN}
        onBanner={vi.fn()}
        initialInspection={sampleInspection}
        initialConfirming
        initialRemoveDataDir
        initialResult={sampleResult}
        skipAutoLoad
      />
    );
    expect(htmlZhDanger).toContain(zhCN.uninstall.title);
    expect(htmlZhDanger).toContain('class="uninstall-options"');
    expect(htmlZhDanger).toContain('data-testid="uninstall-danger-warning"');
    expect(htmlZhDanger).toContain('data-testid="uninstall-confirm-phrase-input"');
    expect(htmlZhDanger).toContain('data-testid="uninstall-result-removed"');
    expect(htmlZhDanger).toContain('data-testid="uninstall-result-preserved"');
    expect(htmlZhDanger).toContain("废纸篓");
    expect(htmlZhDanger).not.toContain("Quit Hydra from the menu bar icon.");
    // Execute button must be disabled when confirmPhrase is empty and removeDataDir is true
    expect(htmlZhDanger).toContain('disabled="" data-testid="uninstall-execute-btn"');
  });
});
