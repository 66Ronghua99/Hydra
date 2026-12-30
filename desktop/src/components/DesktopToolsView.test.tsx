import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";
import type {
  CompanionPreferences,
  DesktopRuntimeState,
} from "../utils/tauriApi";
import {
  DesktopToolsView,
  buildNetworkPreferencesPatch,
  copyRedactedDiagnosticsAction,
  formatLocalAgentLabel,
  formatRuntimePhaseLabel,
  normalizeUpdateChannel,
} from "./DesktopToolsView";

const sampleRuntime: DesktopRuntimeState = {
  phase: "ready",
  ready: true,
  gateway_port: 18443,
  gateway_url: "http://127.0.0.1:18443",
  managed_agent: true,
  external_agent_reused: false,
  managed_gateway: true,
  last_error: "",
  logs_dir: "/Users/alice/.hydra/logs",
  platform: "macos",
  app_version: "0.2.0",
};

const samplePrefs: CompanionPreferences = {
  locale: "en",
  update_channel: "dev",
  update_mirror_url: "https://mirror.example.com",
  update_proxy_url: "http://alice:supersecret@127.0.0.1:7890",
};

describe("DesktopToolsView helpers", () => {
  it("normalizes update channels and formats runtime/agent labels cleanly", () => {
    expect(normalizeUpdateChannel("release")).toBe("release");
    expect(normalizeUpdateChannel("dev")).toBe("dev");
    expect(normalizeUpdateChannel("auto")).toBe("auto");
    expect(normalizeUpdateChannel("unknown")).toBe("auto");

    expect(formatRuntimePhaseLabel("ready", en)).toBe(en.tools.phaseReady);
    expect(formatRuntimePhaseLabel("starting_gateway", en)).toBe(en.tools.phaseStarting);
    expect(formatRuntimePhaseLabel("error", en)).toBe(en.tools.phaseError);
    expect(formatRuntimePhaseLabel("idle", en)).toBe(en.tools.phaseIdle);

    expect(formatLocalAgentLabel(sampleRuntime, en)).toBe(en.tools.agentManaged);
    expect(
      formatLocalAgentLabel({ ...sampleRuntime, managed_agent: false, external_agent_reused: true }, en)
    ).toBe(en.tools.agentExternalReused);
    expect(formatLocalAgentLabel(null, en)).toBe(en.tools.agentNotRunning);

    expect(
      buildNetworkPreferencesPatch({
        channel: "dev",
        mirrorUrl: "  https://mirror.example.com  ",
        proxyUrl: "  http://127.0.0.1:7890  ",
      })
    ).toEqual({
      update_channel: "dev",
      update_mirror_url: "https://mirror.example.com",
      update_proxy_url: "http://127.0.0.1:7890",
    });
  });

  it("copies redacted diagnostics through clipboard and surfaces errors", async () => {
    const fetchDiagnostics = vi.fn().mockResolvedValue("Hydra Desktop Diagnostics\n- platform: macos");
    const writeClipboard = vi.fn().mockResolvedValue(undefined);

    const out = await copyRedactedDiagnosticsAction({
      fetchDiagnostics,
      writeClipboard,
    });
    expect(out).toContain("platform: macos");
    expect(fetchDiagnostics).toHaveBeenCalledTimes(1);
    expect(writeClipboard).toHaveBeenCalledWith(out);

    await expect(
      copyRedactedDiagnosticsAction({
        fetchDiagnostics: vi.fn().mockRejectedValue(new Error("diag error")),
        writeClipboard,
      })
    ).rejects.toThrow("diag error");
  });
});

describe("DesktopToolsView rendering (EN & zh-CN)", () => {
  it("renders Desktop App Updates, Coding CLIs, and Logs & Diagnostics while redacting proxy credentials", () => {
    const htmlEn = renderToStaticMarkup(
      <DesktopToolsView
        initialLocale="en"
        initialRuntime={sampleRuntime}
        initialPrefs={samplePrefs}
        skipAutoLoad
      />
    );
    expect(htmlEn).toContain('data-testid="desktop-tools-view"');
    expect(htmlEn).toContain("Hydra — Updates &amp; System Tools");
    expect(htmlEn).toContain('data-testid="companion-update-card"');
    expect(htmlEn).toContain('data-testid="coding-clis-card"');
    expect(htmlEn).toContain('data-testid="tools-diagnostics-card"');
    expect(htmlEn).toContain('data-testid="local-uninstall-card"');
    expect(htmlEn).toContain("v0.2.0 · macos");
    expect(htmlEn).toContain("http://127.0.0.1:18443");
    expect(htmlEn).toContain(en.tools.openLogsBtn);
    expect(htmlEn).toContain(en.tools.copyDiagnosticsBtn);
    // Proxy password MUST NEVER leak into rendered HTML
    expect(htmlEn).toContain("http://***:***@127.0.0.1:7890/");
    expect(htmlEn).not.toContain("supersecret");

    const htmlZh = renderToStaticMarkup(
      <DesktopToolsView
        initialLocale="zh-CN"
        initialRuntime={{ ...sampleRuntime, phase: "error", last_error: "port busy" }}
        initialPrefs={{ ...samplePrefs, locale: "zh-CN" }}
        skipAutoLoad
      />
    );
    expect(htmlZh).toContain(zhCN.tools.title);
    expect(htmlZh).toContain(zhCN.update.title);
    expect(htmlZh).toContain(zhCN.codingClis.title);
    expect(htmlZh).toContain(zhCN.tools.diagnosticsTitle);
    expect(htmlZh).toContain("port busy");
    expect(htmlZh).not.toContain("supersecret");
  });
});
