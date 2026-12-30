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
import {
  isValidDesktopBootstrapUrl,
  type DesktopBootstrapResult,
} from "../utils/tauriApi";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";

function makeBootstrapResult(
  overrides: Partial<DesktopBootstrapResult> = {}
): DesktopBootstrapResult {
  return {
    bootstrap_url: "http://127.0.0.1:18443/api/desktop/bootstrap?token=abcDEF123_-xyz",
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
  it("routes default window to launcher and ?view=companion to companion tools", () => {
    expect(resolveDesktopEntryView("")).toBe("launcher");
    expect(resolveDesktopEntryView("?foo=bar")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=other")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=companion")).toBe("companion");
    expect(resolveDesktopEntryView("?foo=1&view=companion")).toBe("companion");

    const launcherHtml = renderToStaticMarkup(<DesktopEntry search="" />);
    expect(launcherHtml).toContain("desktop-launcher-view");
    expect(launcherHtml).toContain(en.launcher.title);

    const companionHtml = renderToStaticMarkup(<DesktopEntry search="?view=companion" />);
    expect(companionHtml).not.toContain("desktop-launcher-view");
    expect(companionHtml).toContain(en.appTitle);
  });
});

describe("isValidDesktopBootstrapUrl", () => {
  it("accepts strictly loopback 127.0.0.1 bootstrap URLs with safe tokens", () => {
    expect(
      isValidDesktopBootstrapUrl(
        "http://127.0.0.1:18443/api/desktop/bootstrap?token=Abc_123-XYZ"
      )
    ).toBe(true);
    expect(
      isValidDesktopBootstrapUrl(
        "http://127.0.0.1:18499/api/desktop/bootstrap?token=tokenvalue99"
      )
    ).toBe(true);
  });

  it("rejects non-loopback hosts, https, localhost, bad paths, extra params, or control chars", () => {
    const badUrls = [
      "",
      "https://127.0.0.1:18443/api/desktop/bootstrap?token=abc123",
      "http://localhost:18443/api/desktop/bootstrap?token=abc123",
      "http://192.168.1.10:18443/api/desktop/bootstrap?token=abc123",
      "http://127.0.0.1:80/api/desktop/bootstrap?token=abc123",
      "http://127.0.0.1:18443/other?token=abc123",
      "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc123&next=https://evil.example",
      "http://127.0.0.1:18443/api/desktop/bootstrap?token=bad%20token",
      "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc\r\nX-Injected:1",
      "http://user:pass@127.0.0.1:18443/api/desktop/bootstrap?token=abc123",
      "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc123#frag",
      "javascript:alert(1)",
    ];
    for (const candidate of badUrls) {
      expect(isValidDesktopBootstrapUrl(candidate), `should reject ${candidate}`).toBe(false);
    }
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
        initialError="Local desktop gateway failed to bind 127.0.0.1:18443"
        initialLocale="en"
        autoStart={false}
      />
    );
    expect(html).toContain(en.launcher.errorTitle);
    expect(html).toContain("Local desktop gateway failed to bind 127.0.0.1:18443");
    expect(html).toContain(en.launcher.retryBtn);
    expect(html).toContain(en.launcher.openLogsBtn);
    expect(html).toContain(en.launcher.openAdvancedBtn);
  });
});

describe("executeDesktopBootstrap orchestration", () => {
  it("coalesces overlapping React StrictMode mount calls into one backend invocation", async () => {
    const tracker: DesktopBootstrapTracker = { current: null };
    let resolveCall!: (res: DesktopBootstrapResult) => void;
    const bootstrapFn = vi.fn(
      () =>
        new Promise<DesktopBootstrapResult>((resolve) => {
          resolveCall = resolve;
        })
    );
    const nav1 = vi.fn();
    const nav2 = vi.fn();

    const p1 = executeDesktopBootstrap({
      retry: false,
      bootstrapFn,
      navigate: nav1,
      invalidUrlError: en.launcher.invalidBootstrapUrlError,
      tracker,
      isCancelled: () => true, // simulates StrictMode first mount cleanup
    });
    const p2 = executeDesktopBootstrap({
      retry: false,
      bootstrapFn,
      navigate: nav2,
      invalidUrlError: en.launcher.invalidBootstrapUrlError,
      tracker,
      isCancelled: () => false, // active second mount
    });

    expect(bootstrapFn).toHaveBeenCalledTimes(1);
    const result = makeBootstrapResult();
    resolveCall(result);
    await Promise.all([p1, p2]);

    expect(nav1).not.toHaveBeenCalled();
    expect(nav2).toHaveBeenCalledTimes(1);
    expect(nav2).toHaveBeenCalledWith(result.bootstrap_url);
    expect(tracker.current).toBeNull();
  });

  it("blocks navigation on invalid bootstrap URLs and recovers via retryDesktopWorkbench", async () => {
    const tracker: DesktopBootstrapTracker = { current: null };
    const navigate = vi.fn();

    await expect(
      executeDesktopBootstrap({
        retry: false,
        bootstrapFn: vi.fn().mockResolvedValue(
          makeBootstrapResult({
            bootstrap_url: "https://evil.example/api/desktop/bootstrap?token=abc",
          })
        ),
        navigate,
        invalidUrlError: en.launcher.invalidBootstrapUrlError,
        tracker,
      })
    ).rejects.toThrow(en.launcher.invalidBootstrapUrlError);
    expect(navigate).not.toHaveBeenCalled();

    const valid = makeBootstrapResult({
      bootstrap_url: "http://127.0.0.1:18444/api/desktop/bootstrap?token=fresh_token_123",
      gateway_port: 18444,
    });
    const retryFn = vi.fn().mockResolvedValue(valid);
    await executeDesktopBootstrap({
      retry: true,
      retryFn,
      navigate,
      invalidUrlError: en.launcher.invalidBootstrapUrlError,
      tracker,
    });

    expect(retryFn).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(valid.bootstrap_url);
  });
});
