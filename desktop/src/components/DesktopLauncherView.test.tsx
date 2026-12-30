import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DesktopEntry, resolveDesktopEntryView } from "./DesktopEntry";
import {
  DesktopLauncherView,
  executeDesktopBootstrap,
  getLauncherStageStatus,
  type DesktopBootstrapTracker,
} from "./DesktopLauncherView";
import type { DesktopBootstrapResult } from "../utils/tauriApi";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";

function makeBootstrapResult(
  overrides: Partial<DesktopBootstrapResult> = {}
): DesktopBootstrapResult {
  return {
    navigated: true,
    gateway_url: "http://127.0.0.1:18443",
    gateway_port: 18443,
    managed_agent: true,
    external_agent_reused: false,
    state: {
      phase: "ready",
      ready: true,
      gateway_port: 18443,
      gateway_url: "http://127.0.0.1:18443",
      managed_agent: true,
      external_agent_reused: false,
      managed_gateway: true,
      last_error: "",
      logs_dir: "/tmp/hydra/logs",
    },
    ...overrides,
  };
}

describe("DesktopEntry routing", () => {
  it("routes default window to launcher and ?view=tools to DesktopToolsView", () => {
    expect(resolveDesktopEntryView("")).toBe("launcher");
    expect(resolveDesktopEntryView("?foo=bar")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=other")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=tools")).toBe("tools");
    expect(resolveDesktopEntryView("?foo=1&view=tools")).toBe("tools");

    const launcherHtml = renderToStaticMarkup(<DesktopEntry search="" />);
    expect(launcherHtml).toContain("desktop-launcher-view");
    expect(launcherHtml).toContain(en.launcher.title);

    const toolsHtml = renderToStaticMarkup(<DesktopEntry search="?view=tools" />);
    expect(toolsHtml).not.toContain("desktop-launcher-view");
    expect(toolsHtml).toContain("desktop-tools-view");
    expect(toolsHtml).toContain("Hydra — Updates &amp; System Tools");
  });
});

describe("DesktopLauncherView rendering & phases", () => {
  it("computes sequential stage progression cleanly", () => {
    expect(getLauncherStageStatus("preparing_binaries", "preparing_binaries")).toBe("active");
    expect(getLauncherStageStatus("preparing_binaries", "starting_agent")).toBe("pending");
    expect(getLauncherStageStatus("starting_gateway", "preparing_binaries")).toBe("done");
    expect(getLauncherStageStatus("starting_gateway", "starting_agent")).toBe("done");
    expect(getLauncherStageStatus("starting_gateway", "starting_gateway")).toBe("active");
    expect(getLauncherStageStatus("starting_gateway", "ready")).toBe("pending");
    expect(getLauncherStageStatus("error", "starting_gateway", "starting_gateway")).toBe("pending");
    expect(getLauncherStageStatus("error", "starting_agent", "starting_gateway")).toBe("done");
  });

  it("renders loading stages in English and Chinese", () => {
    const htmlEn = renderToStaticMarkup(
      <DesktopLauncherView
        initialPhase="starting_gateway"
        initialLocale="en"
        autoStart={false}
      />
    );
    expect(htmlEn).toContain(en.launcher.title);
    expect(htmlEn).toContain(en.launcher.stageBinaries);
    expect(htmlEn).toContain(en.launcher.stageAgent);
    expect(htmlEn).toContain(en.launcher.stageGateway);
    expect(htmlEn).toContain(en.launcher.stageReady);
    expect(htmlEn).not.toContain(en.launcher.retryBtn);

    const htmlZh = renderToStaticMarkup(
      <DesktopLauncherView
        initialPhase="starting_agent"
        initialLocale="zh-CN"
        autoStart={false}
      />
    );
    expect(htmlZh).toContain(zhCN.launcher.title);
    expect(htmlZh).toContain(zhCN.launcher.stageAgent);
    expect(htmlZh).toContain(zhCN.launcher.trayKeepAliveHint);
  });

  it("renders error recovery actions (Retry, Open Logs Folder, Open Advanced System Tools)", () => {
    const html = renderToStaticMarkup(
      <DesktopLauncherView
        initialPhase="error"
        initialError="Failed to navigate main window to local desktop gateway"
        initialLocale="en"
        autoStart={false}
      />
    );
    expect(html).toContain(en.launcher.errorTitle);
    expect(html).toContain("Failed to navigate main window to local desktop gateway");
    expect(html).toContain(en.launcher.retryBtn);
    expect(html).toContain(en.launcher.openLogsBtn);
    expect(html).toContain("Updates &amp; System Tools");
  });
});

describe("executeDesktopBootstrap orchestration", () => {
  it("coalesces overlapping React StrictMode mount calls into one native-navigation IPC call without token exposure", async () => {
    const tracker: DesktopBootstrapTracker = { current: null };
    let resolveCall!: (res: DesktopBootstrapResult) => void;
    const bootstrapFn = vi.fn(
      () =>
        new Promise<DesktopBootstrapResult>((resolve) => {
          resolveCall = resolve;
        })
    );

    const p1 = executeDesktopBootstrap({
      retry: false,
      bootstrapFn,
      navigationFailedError: en.launcher.navigationFailedError,
      tracker,
    });
    const p2 = executeDesktopBootstrap({
      retry: false,
      bootstrapFn,
      navigationFailedError: en.launcher.navigationFailedError,
      tracker,
    });

    expect(bootstrapFn).toHaveBeenCalledTimes(1);
    const result = makeBootstrapResult();
    resolveCall(result);
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.navigated).toBe(true);
    expect(r2.navigated).toBe(true);
    expect("bootstrap_url" in r1).toBe(false);
    expect(tracker.current).toBeNull();
  });

  it("surfaces error when native navigation did not complete and recovers via retryDesktopWorkbench", async () => {
    const tracker: DesktopBootstrapTracker = { current: null };

    await expect(
      executeDesktopBootstrap({
        retry: false,
        bootstrapFn: vi.fn().mockResolvedValue(makeBootstrapResult({ navigated: false })),
        navigationFailedError: en.launcher.navigationFailedError,
        tracker,
      })
    ).rejects.toThrow(en.launcher.navigationFailedError);

    await expect(
      executeDesktopBootstrap({
        retry: false,
        bootstrapFn: vi.fn().mockRejectedValue(new Error("native navigate failed")),
        navigationFailedError: en.launcher.navigationFailedError,
        tracker,
      })
    ).rejects.toThrow("native navigate failed");

    const recovered = makeBootstrapResult({ navigated: true, gateway_port: 18444 });
    const retryFn = vi.fn().mockResolvedValue(recovered);
    const out = await executeDesktopBootstrap({
      retry: true,
      retryFn,
      navigationFailedError: en.launcher.navigationFailedError,
      tracker,
    });

    expect(retryFn).toHaveBeenCalledTimes(1);
    expect(out.navigated).toBe(true);
    expect(out.gateway_port).toBe(18444);
  });
});
