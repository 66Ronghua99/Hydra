import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import type { EnvironmentSnapshot } from "./utils/tauriApi";

const mockSnapshot: EnvironmentSnapshot = {
  platform: "macos",
  tailscale: {
    installed: true,
    binary_path: "/usr/local/bin/tailscale",
    backend_state: "Running",
    running: true,
    logged_in: true,
    magic_dns_enabled: true,
    magic_dns_suffix: "tail1234.ts.net",
    https_enabled: true,
    self_node: {
      id: "self1",
      host_name: "hydra-mac",
      dns_name: "hydra-mac.tail1234.ts.net",
      tailscale_ips: ["100.64.0.1"],
      os: "macOS",
      online: true,
      tags: [],
    },
    peers: [
      {
        id: "p1",
        host_name: "linux-dev",
        dns_name: "linux-dev.tail1234.ts.net",
        tailscale_ips: ["100.64.0.2"],
        os: "linux",
        online: true,
        tags: ["tag:hydra-worker"],
      },
    ],
    funnel_enabled: false,
    serve_targets: { "hydra-mac.tail1234.ts.net:443/": "http://127.0.0.1:8080" },
    error: null,
  },
  hub_db: {
    path: "/Users/alice/.hydra/hub.db",
    initialized: false,
    is_laptop: true,
    laptop_detail: "macOS InternalBattery",
  },
  config: {
    config_exists: true,
    config_path: "/Users/alice/.hydra/config.yaml",
    hub_url: "https://hydra-mac.tail1234.ts.net",
    machine_id: "m-1",
    machine_name: "hydra-mac",
    owner_pubkey: "ed25519:abcd1234",
    mode: "readonly",
    allowed_roots: ["/Users/alice/projects"],
    enabled_clis: ["codex", "agy"],
    hub_transport_mode: "direct",
    has_unrestricted_root: false,
  },
  service: {
    manager: "launchd (user)",
    installed: true,
    running: true,
    detail: "com.hydra.agent running",
  },
  hydra_binaries: [
    { id: "hydra", installed: true, path: "/usr/local/bin/hydra" },
    { id: "agent-server", installed: true, path: "/usr/local/bin/agent-server" },
    { id: "hub", installed: true, path: "/usr/local/bin/hub" },
  ],
  coding_clis: [
    { id: "agy", installed: true, path: "/usr/local/bin/agy" },
    { id: "codex", installed: true, path: "/usr/local/bin/codex" },
    { id: "omp", installed: false, path: "" },
    { id: "kimi-code", installed: false, path: "" },
  ],
  pinned_workbench_url: "https://hydra-mac.tail1234.ts.net",
};

describe("Hydra Desktop Companion App", () => {
  it("guides uninitialized Hub to terminal `hydra setup --role hub` with ZERO Hub credential inputs in WebView", () => {
    const html = renderToStaticMarkup(
      <App initialSnapshot={mockSnapshot} initialLocale="en" initialTab="setup" />
    );
    expect(html).toContain("hydra setup --role hub");
    expect(html).toContain("Battery/laptop detected");
    // Hub setup card must never render any password/secret input (only HTTPS Port + Loopback Target).
    const hubSection = html.match(/data-testid="hub-setup-card"[\s\S]*?<\/section>/)?.[0] ?? "";
    expect(hubSection).not.toContain('type="password"');
    expect(hubSection).not.toMatch(/<input[^>]*vault/i);
    expect(hubSection).not.toMatch(/<input[^>]*totp/i);
    expect(hubSection).not.toMatch(/<input[^>]*password/i);
    // Read-only peer display + mandatory fingerprint confirmation input.
    expect(html).toContain("linux-dev.tail1234.ts.net");
    expect(html).toContain("Re-enter Owner Public Key Fingerprint to Confirm");
  });

  it("renders offline SVG QR card encoding ONLY pinned Hub origin in zh-CN", () => {
    const html = renderToStaticMarkup(
      <App initialSnapshot={mockSnapshot} initialLocale="zh-CN" initialTab="mobile" />
    );
    expect(html).toContain("Hydra 桌面伴侣");
    expect(html).toContain("https://hydra-mac.tail1234.ts.net");
    expect(html).toContain("<svg");
    expect(html).toContain("iOS Safari");
  });

  it("renders Funnel security alert prominently when funnel_enabled is true", () => {
    const funnelSnap: EnvironmentSnapshot = {
      ...mockSnapshot,
      tailscale: { ...mockSnapshot.tailscale, funnel_enabled: true },
    };
    const html = renderToStaticMarkup(
      <App initialSnapshot={funnelSnap} initialLocale="en" initialTab="overview" />
    );
    expect(html).toContain("SECURITY WARNING: Tailscale Funnel is enabled");
  });
});
