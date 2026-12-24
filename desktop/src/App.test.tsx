import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { HubInitModal, validateHubInitForm } from "./components/HubInitModal";
import { runOneClickWorkerEnroll } from "./components/WelcomeWizard";
import { en } from "./i18n/en";
import {
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
  resolveEffectiveHubUrl,
  resolveEffectiveMode,
} from "./utils/companionHelpers";
import { parseEnrollCommand } from "./utils/enrollParser";
import type {
  ApplyUpdateResult,
  EnvironmentSnapshot,
  UpdateCheckResult,
  WorkerEnrollRequest,
} from "./utils/tauriApi";

function makeSnapshot(overrides: Partial<EnvironmentSnapshot> = {}): EnvironmentSnapshot {
  return {
    platform: "macos",
    hostname: "Cory-MacBook",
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
      serve_targets: {},
      error: null,
    },
    hub_db: {
      path: "/Users/alice/.hydra/hub.db",
      initialized: false,
      is_laptop: true,
      laptop_detail: "macOS InternalBattery",
    },
    config: {
      config_exists: false,
      config_path: "/Users/alice/.hydra/config.yaml",
      hub_url: "",
      machine_id: "",
      machine_name: "",
      owner_pubkey: "",
      mode: "readonly",
      allowed_roots: [],
      enabled_clis: [],
      hub_transport_mode: "direct",
      has_unrestricted_root: false,
    },
    service: {
      manager: "launchd (user)",
      installed: false,
      running: false,
      detail: "LaunchAgent not installed",
    },
    hub_service: {
      manager: "launchd (user)",
      installed: false,
      running: false,
      detail: "Hub LaunchAgent not installed",
    },
    hydra_binaries: [
      { id: "hydra", installed: false, path: "" },
      { id: "agent-server", installed: false, path: "" },
      { id: "hub", installed: false, path: "" },
    ],
    coding_clis: [
      { id: "agy", installed: true, path: "/usr/local/bin/agy" },
      { id: "codex", installed: false, path: "" },
      { id: "omp", installed: false, path: "" },
      { id: "kimi-code", installed: false, path: "" },
    ],
    pinned_workbench_url: "",
    effective_mode: "unconfigured",
    effective_hub_url: "",
    companion_prefs: {
      locale: "en",
      update_channel: "auto",
    },
    companion_version: "0.1.0",
    ...overrides,
  };
}

describe("Hydra Desktop Companion v2 — State-Aware UI & Security Invariants", () => {
  it("renders 3-way Welcome Wizard when unconfigured (EN & zh-CN)", () => {
    const unconfigured = makeSnapshot({ effective_mode: "unconfigured" });
    const htmlEn = renderToStaticMarkup(<App initialSnapshot={unconfigured} initialLocale="en" />);
    expect(htmlEn).toContain('data-testid="welcome-wizard-choose"');
    expect(htmlEn).toContain("Connect to Existing Hub");
    expect(htmlEn).toContain("Add This Machine as a Worker");
    expect(htmlEn).toContain("Set Up as Personal Central Hub");

    const htmlZh = renderToStaticMarkup(
      <App initialSnapshot={unconfigured} initialLocale="zh-CN" />
    );
    expect(htmlZh).toContain("仅连接已有 Hub");
    expect(htmlZh).toContain("将本机作为受控机器接入");
    expect(htmlZh).toContain("将本机设为个人中心 Hub");
  });

  it("renders Launcher wizard with non-Tailscale custom domain trust warning", () => {
    const snap = makeSnapshot({
      effective_mode: "unconfigured",
      companion_prefs: {
        locale: "en",
        update_channel: "auto",
        pinned_hub_url: "https://hydra.example.com",
      },
    });
    const html = renderToStaticMarkup(
      <App
        initialSnapshot={snap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="launcher"
      />
    );
    expect(html).toContain('data-testid="wizard-launcher-flow"');
    expect(html).toContain('data-testid="launcher-tailnet-peers"');
    expect(html).toContain("linux-dev.tail1234.ts.net");
    expect(html).toContain('data-testid="launcher-fill-peer-linux-dev"');
    expect(html).toContain('data-testid="non-tailscale-warning"');
    expect(html).toContain("not a Tailscale MagicDNS (*.ts.net)");
  });

  it("renders Worker wizard with single-box one-click paste UX, hostname prefill, verification card, token redaction, and collapsible manual fields", () => {
    const snap = makeSnapshot({ effective_mode: "unconfigured" });
    const htmlEmpty = renderToStaticMarkup(
      <App
        initialSnapshot={snap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="worker"
      />
    );
    expect(htmlEmpty).toContain('data-testid="wizard-worker-flow"');
    expect(htmlEmpty).toContain('data-testid="install-agent-bins-btn"');
    expect(htmlEmpty).toContain('data-testid="worker-paste-input"');
    expect(htmlEmpty).toContain('data-testid="worker-paste-clipboard-btn"');
    expect(htmlEmpty).toContain('data-testid="worker-one-click-enroll-btn"');
    expect(htmlEmpty).toContain('data-testid="worker-manual-advanced"');
    expect(htmlEmpty).toContain("Cory-MacBook");
    expect(htmlEmpty).toContain("linux-dev.tail1234.ts.net");
    // Manual double-typing fingerprint field is gone from the default UI.
    expect(htmlEmpty).not.toContain("Re-enter Owner Public Key Fingerprint to Confirm");

    // Simulate pasting a full Hub enroll command (non-Tailscale HTTPS to verify phishing alert too).
    const secretToken = "actrl_pair_super_secret_token_987654321";
    const pastedCmd = `agent-server enroll --hub https://hub.example.com --token ${secretToken} --owner-pubkey ed25519:deadbeef01234567`;
    const htmlPasted = renderToStaticMarkup(
      <App
        initialSnapshot={snap}
        initialLocale="zh-CN"
        initialWizardOpen
        initialWizardBranch="worker"
        initialWorkerPaste={pastedCmd}
      />
    );
    expect(htmlPasted).toContain('data-testid="worker-enroll-preview-card"');
    expect(htmlPasted).toContain('data-testid="worker-preview-hub"');
    expect(htmlPasted).toContain("https://hub.example.com");
    expect(htmlPasted).toContain('data-testid="worker-non-tailscale-warning"');
    expect(htmlPasted).toContain('data-testid="worker-preview-fingerprint"');
    expect(htmlPasted).toContain("dead");
    expect(htmlPasted).toContain("beef");
    expect(htmlPasted).toContain('data-testid="worker-confirm-fp-checkbox"');
    expect(htmlPasted).toContain("我已核对上方 Hub 地址与 Owner 公钥指纹与 Hub 页面一致");
    expect(htmlPasted).toContain("actrl_pair_••••••••");
    // Raw secret token must NEVER appear in rendered paste textarea or preview HTML!
    expect(htmlPasted).not.toContain(secretToken);
    // Primary submit button MUST remain disabled until anti-MITM confirmation checkbox is checked ([P1-2]).
    expect(htmlPasted).toMatch(/disabled=""[^>]*data-testid="worker-one-click-enroll-btn"/);

    // Rootless Linux paste without `--token` renders inline token input cleanly ([P1-1]).
    const linuxSnap = makeSnapshot({ platform: "linux", effective_mode: "unconfigured" });
    const htmlRootless = renderToStaticMarkup(
      <App
        initialSnapshot={linuxSnap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="worker"
        initialWorkerPaste="agent-server enroll --hub 'https://mac.tail1234.ts.net' --owner-pubkey 'ed25519:abcd1234' --hub-transport tailscale_uds --tailscale-socket '/home/alice/.hydra/ts/tailscaled.sock' --token-file -"
      />
    );
    expect(htmlRootless).toContain('data-testid="worker-inline-token-input"');
    expect(htmlRootless).toContain("Missing — paste token below");
    expect(htmlRootless).toMatch(/disabled=""[^>]*data-testid="worker-one-click-enroll-btn"/);

    // Invalid paste (non-loopback HTTP + secret token) must redact token in textarea, show error,
    // NOT pollute preview card, and disable the submit button ([MF-2]).
    const badPasteToken = "actrl_pair_must_never_leak_555";
    const htmlBadPaste = renderToStaticMarkup(
      <App
        initialSnapshot={snap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="worker"
        initialWorkerPaste={`agent-server enroll --hub http://100.64.0.1:8080 --token ${badPasteToken} --owner-pubkey ed25519:bad`}
      />
    );
    expect(htmlBadPaste).toContain('data-testid="worker-paste-errors"');
    expect(htmlBadPaste).not.toContain(badPasteToken);
    expect(htmlBadPaste).not.toContain('data-testid="worker-enroll-preview-card"');
    expect(htmlBadPaste).toMatch(/disabled=""[^>]*data-testid="worker-one-click-enroll-btn"/);
  });

  it("enforces one-click worker enrollment security gates, wipes secret before IPC, and auto-starts service", async () => {
    const rawToken = "actrl_pair_abcdef0123456789abcdef";
    const parsed = parseEnrollCommand(
      `agent-server enroll --hub https://hydra-mac.tail1234.ts.net --token ${rawToken} --owner-pubkey ed25519:11223344aabbccdd`
    );
    expect(parsed.errors).toEqual([]);

    // 1. Must block when anti-MITM fingerprint confirmation checkbox is NOT checked.
    const unconfirmed = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: false,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-WinPC",
      allowedRoots: ["C:\\Users\\alice\\projects"],
      autoStartService: true,
      platform: "macos",
      t: en,
      clearSecretState: () => {},
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.message).toContain("Confirm that the Target Hub URL");

    // 2. Must block forbidden roots (`/`, `/./`, `C:\`, `C:\.\`, UNC, Windows driveless `/foo`) & pasteErrors ([MF-1]/[MF-2]).
    for (const badRoot of ["/", "/./", "C:\\", "C:\\.\\", "\\\\server\\share", "/Windows"]) {
      const blocked = await runOneClickWorkerEnroll({
        hubUrl: parsed.hubUrl,
        ownerPubkey: parsed.ownerPubkey,
        fingerprintConfirmed: true,
        pairingToken: parsed.pairingToken,
        machineName: "Cory-WinPC",
        allowedRoots: [badRoot],
        autoStartService: true,
        platform: "windows",
        t: en,
        clearSecretState: () => {},
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.enrolled).toBe(false);
    }

    const blockedOnPasteErr = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: true,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-MacBook",
      allowedRoots: ["/Users/alice/projects"],
      pasteErrors: ["Unsupported flag '--evil'"],
      autoStartService: true,
      platform: "macos",
      t: en,
      clearSecretState: () => {},
    });
    expect(blockedOnPasteErr.ok).toBe(false);
    expect(blockedOnPasteErr.message).toContain("--evil");

    // Mode-unbound hub_proxy or non-Linux tailscale_socket must be rejected fail-closed ([MF-3]).
    const blockedUnboundProxy = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: true,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-MacBook",
      allowedRoots: ["/Users/alice/projects"],
      hubTransport: "direct",
      hubProxy: "http://127.0.0.1:7890",
      autoStartService: true,
      platform: "macos",
      t: en,
      clearSecretState: () => {},
    });
    expect(blockedUnboundProxy.ok).toBe(false);

    const blockedMacUds = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: true,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-MacBook",
      allowedRoots: ["/Users/alice/projects"],
      hubTransport: "tailscale_uds",
      tailscaleSocket: "/tmp/ts.sock",
      autoStartService: true,
      platform: "macos",
      t: en,
      clearSecretState: () => {},
    });
    expect(blockedMacUds.ok).toBe(false);

    // 3. Happy path: clears secret state BEFORE awaiting enrollFn, passes matched fingerprint, and starts service.
    const events: string[] = [];
    let capturedReq: WorkerEnrollRequest | null = null;
    const enrollFn = vi.fn(async (req: WorkerEnrollRequest) => {
      events.push("enroll");
      capturedReq = req;
      return { ok: true, message: "Enrolled as machine_id=m-42" };
    });
    const installServiceFn = vi.fn(async () => {
      events.push("install_service");
      return {
        service_name: "com.hydra.agent",
        manager: "launchd (user)",
        unit_path: "/tmp/com.hydra.agent.plist",
        installed: true,
        started: true,
        skipped_live_control: false,
        detail: "Installed and started com.hydra.agent",
      };
    });

    const outcome = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: true,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-MacBook",
      allowedRoots: ["/Users/alice/projects"],
      autoStartService: true,
      platform: "macos",
      t: en,
      clearSecretState: () => events.push("clear_secret"),
      enrollFn,
      installServiceFn,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.enrolled).toBe(true);
    expect(outcome.serviceStarted).toBe(true);
    expect(events).toEqual(["clear_secret", "enroll", "install_service"]);
    expect(capturedReq).toEqual({
      hub_url: "https://hydra-mac.tail1234.ts.net",
      owner_pubkey: "ed25519:11223344aabbccdd",
      confirmed_owner_pubkey: "ed25519:11223344aabbccdd",
      pairing_token: rawToken,
      machine_name: "Cory-MacBook",
      allowed_roots: ["/Users/alice/projects"],
    });

    // 4. Partial failure: enrollment succeeds even if service registration fails.
    const partial = await runOneClickWorkerEnroll({
      hubUrl: parsed.hubUrl,
      ownerPubkey: parsed.ownerPubkey,
      fingerprintConfirmed: true,
      pairingToken: parsed.pairingToken,
      machineName: "Cory-MacBook",
      allowedRoots: ["/Users/alice/projects"],
      autoStartService: true,
      platform: "linux",
      t: en,
      clearSecretState: () => {},
      enrollFn,
      installServiceFn: async () => {
        throw new Error("systemd unavailable");
      },
    });
    expect(partial.ok).toBe(true);
    expect(partial.enrolled).toBe(true);
    expect(partial.serviceStarted).toBe(false);
    expect(partial.bannerKind).toBe("error");
    expect(partial.message).toContain("systemd unavailable");
  });

  it("renders Hub wizard with terminal `hydra setup --role hub`, laptop warning, and ZERO Hub credential inputs", () => {
    const snap = makeSnapshot({ effective_mode: "unconfigured" });
    const html = renderToStaticMarkup(
      <App initialSnapshot={snap} initialLocale="en" initialWizardOpen initialWizardBranch="hub" />
    );
    expect(html).toContain('data-testid="hub-setup-card"');
    expect(html).toContain("hydra setup --role hub");
    expect(html).toContain("Battery/laptop detected");
    expect(html).toContain("https://tailscale.com/download");
    expect(html).toContain("https://login.tailscale.com/admin/dns");
    expect(html).toContain('data-testid="install-hub-bins-btn"');
    // Hard security invariant: zero password/TOTP/Vault inputs inside Hub setup card.
    expect(html).not.toContain('type="password"');
    expect(html).not.toMatch(/<input[^>]*vault/i);
    expect(html).not.toMatch(/<input[^>]*totp/i);
    expect(html).not.toMatch(/<input[^>]*password/i);
  });

  it("renders Launcher Dashboard hiding hub, agent-server, hydra, and Coding CLIs", () => {
    const launcherSnap = makeSnapshot({
      effective_mode: "launcher",
      effective_hub_url: "https://mac-mini.tail1234.ts.net",
      pinned_workbench_url: "https://mac-mini.tail1234.ts.net",
      companion_prefs: {
        role_mode: "launcher",
        pinned_hub_url: "https://mac-mini.tail1234.ts.net",
        locale: "en",
        update_channel: "auto",
        update_proxy_url: "http://u:secret@proxy.local:8080",
      },
    });
    const html = renderToStaticMarkup(
      <App initialSnapshot={launcherSnap} initialLocale="en" initialSettingsOpen />
    );
    expect(html).toContain('data-testid="dashboard-mode-launcher"');
    expect(html).toContain('data-testid="open-workbench-btn"');
    expect(html).toContain('data-testid="open-qr-btn"');
    expect(html).toContain("https://mac-mini.tail1234.ts.net");
    expect(html).toContain('data-testid="companion-update-card"');
    // Unregistered host shows "Add This Machine as Worker" (not "Re-pair Worker") and Clear Saved Proxy.
    expect(html).toContain("Add This Machine as Worker");
    expect(html).not.toContain("Re-pair Worker");
    expect(html).toContain('data-testid="clear-proxy-btn"');
    expect(html).not.toContain("secret");
    // Must completely hide Hub, Agent Service, binaries, and Coding CLIs!
    expect(html).not.toContain('data-testid="hub-role-card"');
    expect(html).not.toContain('data-testid="worker-role-card"');
    expect(html).not.toContain('data-testid="coding-clis-list"');
    expect(html).not.toContain("<code>hub</code>");
    expect(html).not.toContain("<code>agent-server</code>");
  });

  it("renders Worker Dashboard hiding `hub`, showing neutral-gray uninstalled Coding CLIs, and redacting proxy credentials", () => {
    const workerSnap = makeSnapshot({
      effective_mode: "worker",
      effective_hub_url: "https://mac-mini.tail1234.ts.net",
      pinned_workbench_url: "https://mac-mini.tail1234.ts.net",
      config: {
        config_exists: true,
        config_path: "/Users/alice/.hydra/config.yaml",
        hub_url: "https://mac-mini.tail1234.ts.net",
        machine_id: "m-1",
        machine_name: "Cory-MacBook",
        owner_pubkey: "ed25519:abcd1234",
        mode: "control",
        allowed_roots: ["/Users/alice/projects"],
        enabled_clis: ["agy"],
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
        { id: "hydra", installed: true, path: "/Users/alice/.local/bin/hydra" },
        { id: "agent-server", installed: false, path: "" },
        { id: "hub", installed: false, path: "" },
      ],
      companion_prefs: {
        locale: "en",
        update_channel: "release",
        update_proxy_url: "http://alice:supersecret@proxy.internal:8080",
      },
    });

    const html = renderToStaticMarkup(
      <App initialSnapshot={workerSnap} initialLocale="en" initialSettingsOpen />
    );
    expect(html).toContain('data-testid="dashboard-mode-worker"');
    expect(html).toContain("Cory-MacBook");
    expect(html).toContain('data-testid="worker-install-bins-btn"');
    // Must completely hide `hub` binary and Hub role card!
    expect(html).not.toContain('data-testid="hub-role-card"');
    expect(html).not.toContain("<code>hub</code>");
    // Uninstalled Coding CLI must use neutral pill (`pill-neutral`), NEVER yellow `pill-warn`!
    expect(html).toContain('class="pill pill-ok" data-testid="cli-pill-agy"');
    expect(html).toContain('class="pill pill-neutral" data-testid="cli-pill-codex"');
    expect(html).not.toContain('class="pill pill-warn" data-testid="cli-pill-codex"');
    // Settings drawer must redact proxy credentials cleanly!
    expect(html).toContain('data-testid="redacted-proxy-display"');
    expect(html).not.toContain("supersecret");
    expect(html).toContain("proxy.internal:8080");

    // When ALL 4 coding CLIs are missing, show gentle info hint.
    const noClisSnap = makeSnapshot({
      ...workerSnap,
      coding_clis: [
        { id: "agy", installed: false, path: "" },
        { id: "codex", installed: false, path: "" },
        { id: "omp", installed: false, path: "" },
        { id: "kimi-code", installed: false, path: "" },
      ],
    });
    const noClisHtml = renderToStaticMarkup(<App initialSnapshot={noClisSnap} initialLocale="en" />);
    expect(noClisHtml).toContain("No supported coding CLIs detected yet");
  });

  it("renders Hub Dashboard with global Funnel red security alert and offline Mobile QR modal in zh-CN", () => {
    const hubSnap = makeSnapshot({
      effective_mode: "hub",
      effective_hub_url: "https://hydra-mac.tail1234.ts.net",
      pinned_workbench_url: "https://hydra-mac.tail1234.ts.net",
      tailscale: {
        ...makeSnapshot().tailscale,
        funnel_enabled: true,
        serve_targets: { "hydra-mac.tail1234.ts.net:443/": "http://127.0.0.1:8080" },
      },
      hub_db: {
        path: "/Users/alice/.hydra/hub.db",
        initialized: true,
        is_laptop: false,
        laptop_detail: "",
      },
      hub_service: {
        manager: "launchd (user)",
        installed: true,
        running: true,
        detail: "com.hydra.hub running",
      },
    });
    const html = renderToStaticMarkup(
      <App initialSnapshot={hubSnap} initialLocale="zh-CN" initialQrOpen />
    );
    expect(html).toContain('data-testid="dashboard-mode-hub"');
    expect(html).toContain('data-testid="hub-role-card"');
    expect(html).toContain('data-testid="funnel-security-alert"');
    expect(html).toContain("安全告警：当前节点开启了 Tailscale Funnel");
    expect(html).toContain('data-testid="mobile-qr-modal"');
    expect(html).toContain("<svg");
    expect(html).toContain("https://hydra-mac.tail1234.ts.net");
    expect(html).toContain("iOS Safari");
    // QrModal must render the visible title once in modal header (no duplicate inner <h2>).
    expect(html).toContain("<strong>手机端扫码与 PWA 访问</strong>");
    expect(html).not.toContain("<h2>手机端扫码与 PWA 访问</h2>");
  });

  it("renders Companion self-update actions for all 3 platform strategies (macOS self-replace, macOS DMG, Linux .deb)", () => {
    const baseSnap = makeSnapshot({
      effective_mode: "launcher",
      effective_hub_url: "https://mac-mini.tail1234.ts.net",
      pinned_workbench_url: "https://mac-mini.tail1234.ts.net",
    });

    const macReplaceCheck: UpdateCheckResult = {
      current_version: "0.1.0",
      latest_version: "0.2.0",
      release_tag: "v0.2.0",
      channel: "release",
      update_available: true,
      asset_name: "hydra-companion-darwin-arm64.app.tar.gz",
      expected_sha256: "a".repeat(64),
      release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0",
      strategy: "macos_self_replace",
      app_bundle_path: "/Applications/Hydra Companion.app",
      app_bundle_writable: true,
    };
    const htmlMacReplace = renderToStaticMarkup(
      <App initialSnapshot={baseSnap} initialLocale="en" initialUpdateCheck={macReplaceCheck} />
    );
    expect(htmlMacReplace).toContain("Update &amp; Restart");
    expect(htmlMacReplace).toContain("aaaaaaaaaaaaaaaa");

    const macDmgCheck: UpdateCheckResult = {
      ...macReplaceCheck,
      asset_name: "hydra-companion-darwin-arm64.dmg",
      strategy: "macos_dmg_download",
      app_bundle_writable: false,
    };
    const htmlMacDmg = renderToStaticMarkup(
      <App initialSnapshot={baseSnap} initialLocale="en" initialUpdateCheck={macDmgCheck} />
    );
    expect(htmlMacDmg).toContain("Download Verified DMG");

    const linuxDebCheck: UpdateCheckResult = {
      ...macReplaceCheck,
      asset_name: "hydra-companion-linux-amd64.deb",
      strategy: "linux_deb_download",
      app_bundle_path: null,
      app_bundle_writable: false,
    };
    const linuxDebApplied: ApplyUpdateResult = {
      strategy: "linux_deb_download",
      release_tag: "v0.2.0",
      asset_name: "hydra-companion-linux-amd64.deb",
      sha256: "b".repeat(64),
      target_path: "/home/alice/Downloads/hydra-companion-linux-amd64.deb",
      restarted: false,
      install_command: "sudo dpkg -i '/home/alice/Downloads/hydra-companion-linux-amd64.deb'",
      message: "Verified .deb package saved.",
    };
    const htmlLinuxDeb = renderToStaticMarkup(
      <App
        initialSnapshot={baseSnap}
        initialLocale="en"
        initialUpdateCheck={linuxDebCheck}
        initialApplyResult={linuxDebApplied}
      />
    );
    expect(htmlLinuxDeb).toContain("Download Verified .deb");
    expect(htmlLinuxDeb).toContain('data-testid="linux-deb-install-cmd"');
    expect(htmlLinuxDeb).toContain(
      "sudo dpkg -i &#x27;/home/alice/Downloads/hydra-companion-linux-amd64.deb&#x27;"
    );
  });

  it("validates companion helper edge cases cleanly", () => {
    expect(isNonTailscaleRemoteUrl("https://hydra.example.com")).toBe(true);
    expect(isNonTailscaleRemoteUrl("https://mac.tail1234.ts.net")).toBe(false);
    expect(isNonTailscaleRemoteUrl("http://127.0.0.1:8080")).toBe(false);
    expect(redactProxyUrlForDisplay("http://u:secret@proxy.local:8080")).not.toContain("secret");
    expect(resolveEffectiveMode(makeSnapshot())).toBe("unconfigured");
    expect(
      resolveEffectiveHubUrl(
        makeSnapshot({ effective_hub_url: "https://a.tail1234.ts.net" })
      )
    ).toBe("https://a.tail1234.ts.net");
  });

  it("enforces Hub Plan-A initialization form bounds, offline SVG QR, 8 recovery codes, and one-time saved confirmation ([H-INIT-1..6])", () => {
    // Credential boundary checks matching Go + Rust contract (8..=1024 bytes, non-blank, no NUL).
    expect(validateHubInitForm("short", "short", "validvaultpass", "validvaultpass", en)).toContain(
      "between 8 and 1024 bytes"
    );
    expect(
      validateHubInitForm("        ", "        ", "validvaultpass", "validvaultpass", en)
    ).toContain("must not be blank");
    expect(
      validateHubInitForm("valid\0pass", "valid\0pass", "validvaultpass", "validvaultpass", en)
    ).toContain("NUL");
    expect(
      validateHubInitForm("a".repeat(1025), "a".repeat(1025), "validvaultpass", "validvaultpass", en)
    ).toContain("between 8 and 1024 bytes");
    expect(
      validateHubInitForm("validpass1", "validpass2", "validvaultpass", "validvaultpass", en)
    ).toContain("do not match");
    expect(
      validateHubInitForm("validpass1", "validpass1", "validvault1", "validvault2", en)
    ).toContain("do not match");
    expect(
      validateHubInitForm("validpass1", "validpass1", "validvaultpass", "validvaultpass", en)
    ).toBeNull();

    // Form view renders password + vault inputs with autoComplete="new-password".
    const formHtml = renderToStaticMarkup(
      <HubInitModal open t={en} onClose={() => {}} onInitialized={() => {}} />
    );
    expect(formHtml).toContain('data-testid="hub-init-modal"');
    expect(formHtml).toContain('data-testid="hub-init-form"');
    expect(formHtml).toContain('data-testid="hub-init-password-input"');
    expect(formHtml).toContain('data-testid="hub-init-vault-input"');

    // One-time result view renders offline SVG QR, TOTP secret, fingerprint, 8 recovery codes,
    // and keeps Done button disabled until saved checkbox is checked.
    const resultHtml = renderToStaticMarkup(
      <HubInitModal
        open
        t={en}
        onClose={() => {}}
        onInitialized={() => {}}
        initialResult={{
          totp_secret: "JBSWY3DPEHPK3PXP",
          otpauth_uri: "otpauth://totp/Hydra:owner?secret=JBSWY3DPEHPK3PXP&issuer=Hydra",
          owner_fingerprint: "ed25519:deadbeef01234567",
          recovery_codes: [
            "CODE-1111",
            "CODE-2222",
            "CODE-3333",
            "CODE-4444",
            "CODE-5555",
            "CODE-6666",
            "CODE-7777",
            "CODE-8888",
          ],
        }}
      />
    );
    expect(resultHtml).toContain('data-testid="hub-init-secrets-panel"');
    expect(resultHtml).toContain('data-testid="hub-init-totp-qr"');
    expect(resultHtml).toContain("<svg");
    expect(resultHtml).toContain("JBSWY3DPEHPK3PXP");
    expect(resultHtml).toContain("ed25519:deadbeef01234567");
    expect(resultHtml).toContain("CODE-1111");
    expect(resultHtml).toContain("CODE-8888");
    expect(resultHtml).toContain('data-testid="hub-init-saved-checkbox"');
    expect(resultHtml).toMatch(/disabled=""[^>]*data-testid="hub-init-done-btn"/);
  });

  it("renders Windows managed mode Worker & Hub wizards (hides binary downloads/OS services, shows Plan A & serve auth URL) and starts embedded agent on enroll", async () => {
    const winSnap = makeSnapshot({
      platform: "windows",
      hostname: "DESKTOP-WIN11",
      managed_mode: true,
      tailscale: {
        ...makeSnapshot().tailscale,
        serve_auth_url: "https://login.tailscale.com/f/serve?node=n12345",
      },
      hub_db: {
        path: "C:\\Users\\alice\\.hydra\\hub.db",
        initialized: false,
        is_laptop: false,
        laptop_detail: "",
      },
      hydra_binaries: [
        { id: "agent-server", installed: true, path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe" },
        { id: "hub", installed: true, path: "C:\\Program Files\\Hydra\\hydra-hub.exe" },
      ],
    });

    // Worker wizard on Windows hides binary downloads, `hydra` CLI, and OS service checkboxes.
    const winWorkerHtml = renderToStaticMarkup(
      <App
        initialSnapshot={winSnap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="worker"
      />
    );
    expect(winWorkerHtml).toContain("Bundled &amp; In-App Managed");
    expect(winWorkerHtml).not.toContain('data-testid="install-agent-bins-btn"');
    expect(winWorkerHtml).not.toContain('data-testid="worker-autostart-service-checkbox"');
    expect(winWorkerHtml).not.toContain("<code>hydra</code>");

    // Hub wizard on Windows hides binary download & terminal command, shows Plan A button,
    // Windows Tailscale download URL, and Tailscale Serve one-time approval banner.
    const winHubHtml = renderToStaticMarkup(
      <App
        initialSnapshot={winSnap}
        initialLocale="zh-CN"
        initialWizardOpen
        initialWizardBranch="hub"
      />
    );
    expect(winHubHtml).toContain("https://tailscale.com/download/windows");
    expect(winHubHtml).toContain('data-testid="tailscale-serve-auth-banner"');
    expect(winHubHtml).toContain("https://login.tailscale.com/f/serve?node=n12345");
    expect(winHubHtml).toContain('data-testid="open-hub-init-modal-btn"');
    expect(winHubHtml).toContain('data-testid="start-embedded-hub-btn"');
    expect(winHubHtml).not.toContain('data-testid="install-hub-bins-btn"');
    expect(winHubHtml).not.toContain('data-testid="hub-init-terminal-cmd"');

    // When Hub is initialized & running on Windows without local worker config, show optional Worker CTA.
    const winHubRunningHtml = renderToStaticMarkup(
      <App
        initialSnapshot={{
          ...winSnap,
          hub_db: { ...winSnap.hub_db, initialized: true },
          hub_managed: {
            role: "hub",
            state: "running",
            pid: 4321,
            restart_count: 0,
            last_error: "",
            log_path: "C:\\Users\\alice\\.hydra\\logs\\hub.log",
            binary_path: "C:\\Program Files\\Hydra\\hydra-hub.exe",
          },
        }}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="hub"
      />
    );
    expect(winHubRunningHtml).toContain('data-testid="hub-also-add-worker-card"');
    expect(winHubRunningHtml).toContain('data-testid="hub-also-add-worker-btn"');

    // One-click enroll on Windows calls startEmbeddedAgentFn instead of OS service installer.
    const startEmbeddedAgentFn = vi.fn(async () => ({
      role: "agent",
      state: "running",
      pid: 9999,
      restart_count: 0,
      last_error: "",
      log_path: "C:\\Users\\alice\\.hydra\\logs\\agent-server.log",
      binary_path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe",
    }));
    const installServiceFn = vi.fn();
    const outcome = await runOneClickWorkerEnroll({
      hubUrl: "https://win.tail1234.ts.net",
      ownerPubkey: "ed25519:11223344aabbccdd",
      fingerprintConfirmed: true,
      pairingToken: "actrl_pair_win_token_1234567890",
      machineName: "DESKTOP-WIN11",
      allowedRoots: ["C:\\Users\\alice\\projects"],
      autoStartService: true,
      managedMode: true,
      platform: "windows",
      t: en,
      clearSecretState: () => {},
      enrollFn: async () => ({ ok: true, message: "Enrolled Windows worker" }),
      installServiceFn,
      startEmbeddedAgentFn,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.serviceStarted).toBe(true);
    expect(startEmbeddedAgentFn).toHaveBeenCalledTimes(1);
    expect(installServiceFn).not.toHaveBeenCalled();
  });

  it("renders Windows managed Dashboard (crashed circuit-breaker banner, CLI PowerShell guides with kimi Git Bash note, diagnostics button, and NSIS SmartScreen notice)", () => {
    const winDashSnap = makeSnapshot({
      platform: "windows",
      hostname: "DESKTOP-WIN11",
      managed_mode: true,
      effective_mode: "hub",
      effective_hub_url: "https://win.tail1234.ts.net",
      pinned_workbench_url: "https://win.tail1234.ts.net",
      hub_db: {
        path: "C:\\Users\\alice\\.hydra\\hub.db",
        initialized: true,
        is_laptop: false,
        laptop_detail: "",
      },
      config: {
        config_exists: true,
        config_path: "C:\\Users\\alice\\.hydra\\config.yaml",
        hub_url: "https://win.tail1234.ts.net",
        machine_id: "m-win",
        machine_name: "DESKTOP-WIN11",
        owner_pubkey: "ed25519:abcd1234",
        mode: "control",
        allowed_roots: ["C:\\Users\\alice\\projects"],
        enabled_clis: ["codex"],
        hub_transport_mode: "direct",
        has_unrestricted_root: false,
      },
      hub_managed: {
        role: "hub",
        state: "crashed",
        pid: null,
        restart_count: 5,
        last_error: "listen tcp 127.0.0.1:8080: bind: address already in use",
        log_path: "C:\\Users\\alice\\.hydra\\logs\\hub.log",
        binary_path: "C:\\Program Files\\Hydra\\hydra-hub.exe",
      },
      agent_managed: {
        role: "agent",
        state: "running",
        pid: 8888,
        restart_count: 0,
        last_error: "",
        log_path: "C:\\Users\\alice\\.hydra\\logs\\agent-server.log",
        binary_path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe",
      },
      hydra_binaries: [
        { id: "agent-server", installed: true, path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe" },
        { id: "hub", installed: true, path: "C:\\Program Files\\Hydra\\hydra-hub.exe" },
      ],
    });

    const winUpdateCheck: UpdateCheckResult = {
      current_version: "0.1.0",
      latest_version: "0.2.0",
      release_tag: "v0.2.0",
      channel: "release",
      update_available: true,
      asset_name: "hydra-windows-amd64-setup.exe",
      expected_sha256: "f".repeat(64),
      release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0",
      strategy: "windows_nsis_installer",
      app_bundle_path: null,
      app_bundle_writable: false,
    };

    const html = renderToStaticMarkup(
      <App
        initialSnapshot={winDashSnap}
        initialLocale="zh-CN"
        initialSettingsOpen
        initialUpdateCheck={winUpdateCheck}
      />
    );
    expect(html).toContain('data-testid="hub-managed-crashed-alert"');
    // P2-1: crashed alert must wrap label + message in a single <span> so 390px flex layout never breaks `Crashed:`.
    expect(html).toContain(
      'data-testid="hub-managed-crashed-alert"><span><strong>异常熔断:</strong> listen tcp 127.0.0.1:8080: bind: address already in use</span></div>'
    );
    expect(html).toContain("address already in use");
    expect(html).toContain('data-testid="hub-start-btn"');
    expect(html).toContain('data-testid="hub-restart-btn"');
    expect(html).toContain('data-testid="hub-stop-btn"');
    expect(html).toContain('data-testid="agent-start-btn"');
    expect(html).toContain('data-testid="windows-cli-install-guides"');
    expect(html).toContain("Git Bash");
    expect(html).toContain("npm install -g @openai/codex");
    expect(html).toContain('data-testid="copy-diagnostics-btn"');
    expect(html).toContain('data-testid="windows-smartscreen-note"');
    expect(html).toContain("下载校验并启动安装程序");
    expect(html).not.toContain('data-testid="worker-install-bins-btn"');
    expect(html).not.toContain("<code>hydra</code>");
  });

  it("keeps Hub wizard mounted after Plan A init changes effectiveMode from unconfigured to hub ([P1-1])", () => {
    // Regression check for P1-1: when wizardOverride is locked to "hub" (via WelcomeWizard onSelectBranch),
    // refreshing snapshot to hub_db.initialized=true / effective_mode="hub" MUST keep WelcomeWizard
    // mounted on the Hub flow (showing Hub DB ready + Start Embedded Hub) instead of kicking to Dashboard.
    const postInitSnap = makeSnapshot({
      platform: "windows",
      hostname: "DESKTOP-WIN11",
      managed_mode: true,
      effective_mode: "hub",
      hub_db: {
        path: "C:\\Users\\alice\\.hydra\\hub.db",
        initialized: true,
        is_laptop: false,
        laptop_detail: "",
      },
      hydra_binaries: [
        { id: "agent-server", installed: true, path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe" },
        { id: "hub", installed: true, path: "C:\\Program Files\\Hydra\\hydra-hub.exe" },
      ],
    });
    const html = renderToStaticMarkup(
      <App
        initialSnapshot={postInitSnap}
        initialLocale="zh-CN"
        initialWizardOpen
        initialWizardBranch="hub"
      />
    );
    expect(html).toContain('data-testid="hub-setup-card"');
    expect(html).toContain('data-testid="start-embedded-hub-btn"');
    expect(html).not.toContain('data-testid="dashboard-mode-hub"');
  });
});
