import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import {
  CompanionSpotlightTour,
  persistCompanionGuideSeen,
} from "./components/tour/CompanionSpotlightTour";
import { HubInitModal, validateHubInitForm } from "./components/HubInitModal";
import {
  evaluateTailscaleSwitchReadiness,
  runNetworkModeSwitch,
} from "./components/NetworkModeSwitchModal";
import {
  computeWorkerConfigDiff,
  reconcileDraftOnSnapshotRefresh,
  runAgentRestartWithDirtyGuard,
  runSaveWorkerConfig,
  type WorkerConfigDraft,
} from "./utils/workerConfigHelpers";
import { runLocalStandaloneSetup, runOneClickWorkerEnroll } from "./utils/wizardOrchestration";
import { en } from "./i18n/en";
import {
  COMPANION_ONBOARDING_GUIDE_VERSION,
  isLoopbackOrigin,
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
  resolveEffectiveHubUrl,
  resolveEffectiveMode,
  shouldAutoOpenCompanionGuide,
} from "./utils/companionHelpers";
import { parseEnrollCommand } from "./utils/enrollParser";
import type {
  ApplyUpdateResult,
  EnvironmentSnapshot,
  SetupLocalStandaloneRequest,
  SwitchHubNetworkModeRequest,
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
  it("renders 4-way Welcome Wizard with Local Standalone (Recommended) first (EN & zh-CN)", () => {
    const unconfigured = makeSnapshot({ effective_mode: "unconfigured" });
    const htmlEn = renderToStaticMarkup(<App initialSnapshot={unconfigured} initialLocale="en" />);
    expect(htmlEn).toContain('data-testid="welcome-wizard-choose"');
    expect(htmlEn).toContain('data-testid="wizard-card-local"');
    expect(htmlEn).toContain('data-testid="wizard-local-recommended-badge"');
    expect(htmlEn).toContain("Local Standalone");
    expect(htmlEn).toContain("Recommended");
    expect(htmlEn).toContain("Connect to Existing Hub");
    expect(htmlEn).toContain("Add This Machine as a Worker");
    expect(htmlEn).toContain("Set Up as Personal Central Hub");
    // Local Standalone card appears BEFORE Worker, Hub, and Launcher cards, and is the primary CTA.
    expect(htmlEn.indexOf('data-testid="wizard-card-local"')).toBeLessThan(
      htmlEn.indexOf('data-testid="wizard-card-worker"')
    );
    expect(htmlEn).toContain('class="btn btn-primary" data-testid="choose-local-btn"');

    const htmlZh = renderToStaticMarkup(
      <App initialSnapshot={unconfigured} initialLocale="zh-CN" />
    );
    expect(htmlZh).toContain("本地单机模式");
    expect(htmlZh).toContain("推荐");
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
    const macReplaceApplied: ApplyUpdateResult = {
      strategy: "macos_self_replace",
      release_tag: "v0.2.0",
      asset_name: "hydra-companion-darwin-arm64.app.tar.gz",
      sha256: "a".repeat(64),
      target_path: "/Applications/Hydra Companion.app",
      restarted: true,
      install_command: null,
      message: "Updated Hydra Companion. Closing this version and launching the new version...",
    };
    const htmlMacReplace = renderToStaticMarkup(
      <App
        initialSnapshot={baseSnap}
        initialLocale="en"
        initialUpdateCheck={macReplaceCheck}
        initialApplyResult={macReplaceApplied}
      />
    );
    expect(htmlMacReplace).toContain("Update &amp; Restart");
    expect(htmlMacReplace).toContain("aaaaaaaaaaaaaaaa");
    expect(htmlMacReplace).toContain('data-testid="update-restarting-note"');
    expect(htmlMacReplace).toContain("Closing this version and launching the new version");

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

  it("renders Local Standalone wizard: skips initialized hub.db, handles port_conflict with suggested port, handles worker_conflict confirmation, and enforces root/port guards ([L-WIZ-1..5])", async () => {
    // 1. Fresh uninitialized macOS with bundled binaries -> shows Ready pill & Plan A HubInit button.
    const bundledSnap = makeSnapshot({
      platform: "macos",
      effective_mode: "unconfigured",
      bundled_binaries_available: true,
      hub_db: {
        path: "/Users/alice/.hydra/hub.db",
        initialized: false,
        is_laptop: true,
        laptop_detail: "Battery",
      },
      hydra_binaries: [
        { id: "hydra", installed: true, path: "/Users/alice/.hydra/bin/hydra" },
        { id: "agent-server", installed: true, path: "/Users/alice/.hydra/bin/agent-server" },
        { id: "hub", installed: true, path: "/Users/alice/.hydra/bin/hub" },
      ],
    });
    const htmlFresh = renderToStaticMarkup(
      <App
        initialSnapshot={bundledSnap}
        initialLocale="zh-CN"
        initialWizardOpen
        initialWizardBranch="local"
      />
    );
    expect(htmlFresh).toContain('data-testid="wizard-local-flow"');
    expect(htmlFresh).toContain('data-testid="local-bins-ready-pill"');
    expect(htmlFresh).toContain('data-testid="local-open-hub-init-btn"');
    expect(htmlFresh).not.toContain('data-testid="local-hub-db-skipped"');
    expect(htmlFresh).toMatch(/disabled=""[^>]*data-testid="local-launch-btn"/);

    // 2. Existing hub.db -> automatically skips Step 2 (green collapsed alert) + pre-fills valid allowed_roots.
    const resumeSnap = makeSnapshot({
      ...bundledSnap,
      hub_db: { ...bundledSnap.hub_db, initialized: true },
      config: {
        ...bundledSnap.config,
        config_exists: true,
        allowed_roots: ["/Users/alice/codes"],
      },
    });
    const htmlResume = renderToStaticMarkup(
      <App
        initialSnapshot={resumeSnap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="local"
      />
    );
    expect(htmlResume).toContain('data-testid="local-hub-db-skipped"');
    expect(htmlResume).not.toContain('data-testid="local-open-hub-init-btn"');
    expect(htmlResume).toContain("/Users/alice/codes");

    // 3. Port conflict state -> shows alert, auto-expands Advanced Options, pre-fills suggested_port.
    const htmlPortConflict = renderToStaticMarkup(
      <App
        initialSnapshot={resumeSnap}
        initialLocale="zh-CN"
        initialWizardOpen
        initialWizardBranch="local"
        initialLocalResult={{
          status: "port_conflict",
          hub_url: "http://127.0.0.1:8080",
          addr: "127.0.0.1:8080",
          port: 8080,
          suggested_port: 8081,
          existing_worker_hub_url: null,
          existing_worker_machine_name: null,
          agent_action: "skipped_conflict",
          skipped_live_control: false,
          message: "Port 127.0.0.1:8080 is already occupied by another process. Try port 8081.",
        }}
      />
    );
    expect(htmlPortConflict).toContain('data-testid="local-port-conflict-alert"');
    expect(htmlPortConflict).toContain("8081");
    expect(htmlPortConflict).toContain('open=""');

    // 4. Worker conflict state -> shows explicit confirmation panel with existing remote Hub URL.
    const htmlWorkerConflict = renderToStaticMarkup(
      <App
        initialSnapshot={resumeSnap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="local"
        initialLocalResult={{
          status: "worker_conflict",
          hub_url: "http://127.0.0.1:8080",
          addr: "127.0.0.1:8080",
          port: 8080,
          suggested_port: null,
          existing_worker_hub_url: "https://other-hub.tail9999.ts.net",
          existing_worker_machine_name: "remote-box",
          agent_action: "skipped_conflict",
          skipped_live_control: false,
          message: "Different Hub conflict",
        }}
      />
    );
    expect(htmlWorkerConflict).toContain('data-testid="local-worker-conflict-panel"');
    expect(htmlWorkerConflict).toContain("https://other-hub.tail9999.ts.net");
    expect(htmlWorkerConflict).toContain('data-testid="local-worker-conflict-confirm-btn"');

    // 5. Pure orchestration validation: rejects forbidden roots & invalid ports, dispatches confirm flag.
    for (const badRoot of ["/", "C:\\", "\\\\server\\share"]) {
      const bad = await runLocalStandaloneSetup({
        allowedRoots: [badRoot],
        portRaw: "8080",
        machineName: "macbook",
        confirmReplaceExistingWorker: false,
        platform: badRoot.startsWith("C:") ? "windows" : "macos",
        t: en,
      });
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain("forbidden");
    }
    const badPort = await runLocalStandaloneSetup({
      allowedRoots: ["/Users/alice/codes"],
      portRaw: "80",
      machineName: "macbook",
      confirmReplaceExistingWorker: false,
      platform: "macos",
      t: en,
    });
    expect(badPort.ok).toBe(false);
    expect(badPort.error).toContain("1024");

    // Trailing non-numeric port characters must be rejected strictly (`[NIT-1]`).
    const badAlphaPort = await runLocalStandaloneSetup({
      allowedRoots: ["/Users/alice/codes"],
      portRaw: "8080abc",
      machineName: "macbook",
      confirmReplaceExistingWorker: false,
      platform: "macos",
      t: en,
    });
    expect(badAlphaPort.ok).toBe(false);
    expect(badAlphaPort.error).toContain("1024");

    let capturedReq: SetupLocalStandaloneRequest | null = null;
    const okOutcome = await runLocalStandaloneSetup({
      allowedRoots: ["/Users/alice/codes"],
      portRaw: "8085",
      machineName: "Cory-MacBook",
      confirmReplaceExistingWorker: true,
      platform: "macos",
      t: en,
      setupFn: async (req) => {
        capturedReq = req;
        return {
          status: "ready",
          hub_url: "http://127.0.0.1:8085",
          addr: "127.0.0.1:8085",
          port: 8085,
          suggested_port: null,
          existing_worker_hub_url: null,
          existing_worker_machine_name: null,
          agent_action: "replaced_existing",
          skipped_live_control: false,
          message: "Ready",
        };
      },
    });
    expect(okOutcome.ok).toBe(true);
    expect(capturedReq).toEqual({
      allowed_roots: ["/Users/alice/codes"],
      port: 8085,
      machine_name: "Cory-MacBook",
      confirm_replace_existing_worker: true,
    });

    // 6. macOS Hub wizard also exposes Plan A HubInitModal button when hub binary / bundle is present.
    const macHubBundledHtml = renderToStaticMarkup(
      <App
        initialSnapshot={bundledSnap}
        initialLocale="en"
        initialWizardOpen
        initialWizardBranch="hub"
      />
    );
    expect(macHubBundledHtml).toContain('data-testid="open-hub-init-modal-btn"');
    expect(macHubBundledHtml).not.toContain('type="password"');
  });

  it("renders Local Dashboard hiding laptop & non-Tailscale warnings, showing macOS/Linux Hub controls, bundled binary sync, and zero-waste loopback QrModal ([L-SW-1,2,5])", () => {
    const localSnap = makeSnapshot({
      platform: "macos",
      effective_mode: "local",
      effective_hub_url: "http://127.0.0.1:8080",
      hub_network_mode: "local",
      bundled_binaries_available: true,
      bundled_binaries_status: [
        {
          name: "hub",
          action: "staged",
          dest_path: "/Users/alice/.hydra/bin/hub",
          bundled_version: "",
          installed_version: "",
          sha256: "",
          reason: "",
        },
      ],
      hub_db: {
        path: "/Users/alice/.hydra/hub.db",
        initialized: true,
        is_laptop: true,
        laptop_detail: "macOS InternalBattery",
      },
      hub_service: {
        manager: "launchd (user)",
        installed: true,
        running: true,
        detail: "com.hydra.hub running",
      },
      service: {
        manager: "launchd (user)",
        installed: true,
        running: true,
        detail: "com.hydra.agent running",
      },
      config: {
        config_exists: true,
        config_path: "/Users/alice/.hydra/config.yaml",
        hub_url: "http://127.0.0.1:8080",
        machine_id: "m-local",
        machine_name: "Cory-MacBook",
        owner_pubkey: "ed25519:abcd1234",
        mode: "control",
        allowed_roots: ["/Users/alice/codes"],
        enabled_clis: ["agy"],
        hub_transport_mode: "direct",
        has_unrestricted_root: false,
      },
      companion_prefs: {
        role_mode: "local",
        hub_network_mode: "local",
        embedded_hub_addr: "127.0.0.1:8080",
        locale: "zh-CN",
        update_channel: "auto",
      },
    });

    const htmlLocal = renderToStaticMarkup(
      <App initialSnapshot={localSnap} initialLocale="zh-CN" initialSettingsOpen initialQrOpen />
    );
    expect(htmlLocal).toContain('data-testid="dashboard-mode-local"');
    expect(htmlLocal).toContain("本地单机");
    expect(htmlLocal).toContain("http://127.0.0.1:8080");
    // Must HIDE laptop warning and non-Tailscale warning in Local Standalone mode!
    expect(htmlLocal).not.toContain("检测到电池/笔记本设备");
    expect(htmlLocal).not.toContain("非 Tailscale MagicDNS");
    // Hero replaces Mobile QR button with "Enable Remote & Mobile Access".
    expect(htmlLocal).toContain('data-testid="enable-remote-access-btn"');
    expect(htmlLocal).not.toContain('data-testid="open-qr-btn"');
    // macOS/Linux Hub service start/restart/stop controls + bundled binary manual force-sync button.
    expect(htmlLocal).toContain('data-testid="hub-start-btn"');
    expect(htmlLocal).toContain('data-testid="hub-restart-btn"');
    expect(htmlLocal).toContain('data-testid="hub-stop-btn"');
    expect(htmlLocal).toContain('data-testid="switch-to-tailscale-btn"');
    expect(htmlLocal).toContain('data-testid="bundled-binaries-drawer-section"');
    expect(htmlLocal).toContain('data-testid="force-sync-bundled-btn"');
    // QrModal triggered on loopback URL MUST NEVER render an <svg> QR code (`[L-SW-2]`)!
    expect(htmlLocal).toContain('data-testid="mobile-qr-loopback-guide"');
    expect(htmlLocal).toContain('data-testid="mobile-qr-switch-remote-btn"');
    expect(htmlLocal).not.toContain("<svg");
  });

  it("validates Local <-> Tailscale NetworkModeSwitchModal prereqs, Funnel block, serve_auth_url, Origin notice, and pure-Hub workspace picker ([L-SW-3..4])", async () => {
    const baseLocalSnap = makeSnapshot({
      effective_mode: "local",
      effective_hub_url: "http://127.0.0.1:8080",
      hub_network_mode: "local",
      hub_db: { path: "/Users/alice/.hydra/hub.db", initialized: true, is_laptop: false, laptop_detail: "" },
    });

    // 1. Local -> Tailscale blocked when Funnel is enabled (red security block, disabled submit).
    const funnelSnap = makeSnapshot({
      ...baseLocalSnap,
      tailscale: { ...baseLocalSnap.tailscale, funnel_enabled: true },
    });
    const htmlFunnel = renderToStaticMarkup(
      <App
        initialSnapshot={funnelSnap}
        initialLocale="en"
        initialNetworkSwitchTarget="tailscale"
      />
    );
    expect(htmlFunnel).toContain('data-testid="network-switch-modal-tailscale"');
    expect(htmlFunnel).toContain('data-testid="network-switch-funnel-block"');
    expect(htmlFunnel).toContain("tailscale funnel off");
    expect(htmlFunnel).toContain('data-testid="network-switch-origin-notice"');
    expect(htmlFunnel).toMatch(/disabled=""[^>]*data-testid="network-switch-submit-btn"/);

    // 2. Local -> Tailscale prereq checks (uninstalled, logged out, MagicDNS off, HTTPS off, ready).
    const baseTs = baseLocalSnap.tailscale;
    expect(
      evaluateTailscaleSwitchReadiness({ ...baseTs, installed: false }, en).blockingReason
    ).toContain("not installed");
    expect(
      evaluateTailscaleSwitchReadiness({ ...baseTs, logged_in: false }, en).blockingReason
    ).toContain("not running or signed in");
    expect(
      evaluateTailscaleSwitchReadiness({ ...baseTs, magic_dns_enabled: false }, en).blockingReason
    ).toContain("MagicDNS");
    expect(
      evaluateTailscaleSwitchReadiness({ ...baseTs, https_enabled: false }, en).blockingReason
    ).toContain("HTTPS");
    expect(evaluateTailscaleSwitchReadiness(baseTs, en)).toEqual({
      ready: true,
      funnelBlocked: false,
      blockingReason: null,
      targetOrigin: "https://hydra-mac.tail1234.ts.net",
    });

    // 3. Local -> Tailscale ready renders prefilled https://<self_dns>, Origin notice, and serve_auth_url banner when needed.
    const htmlReady = renderToStaticMarkup(
      <App
        initialSnapshot={baseLocalSnap}
        initialLocale="zh-CN"
        initialNetworkSwitchTarget="tailscale"
        initialServeAuthUrl="https://login.tailscale.com/f/serve?node=n999"
      />
    );
    expect(htmlReady).toContain("https://hydra-mac.tail1234.ts.net");
    expect(htmlReady).toContain('data-testid="network-switch-serve-auth-banner"');
    expect(htmlReady).not.toContain('data-testid="network-switch-error"');
    expect(htmlReady).toContain("https://login.tailscale.com/f/serve?node=n999");
    expect(htmlReady).toContain("Vault Passphrase");

    // 4. Hub -> Local modal renders 3 risk bullets, pure-Hub optional workspace picker, and disables submit until confirmed.
    const pureHubSnap = makeSnapshot({
      effective_mode: "hub",
      effective_hub_url: "https://hydra-mac.tail1234.ts.net",
      hub_network_mode: "tailscale",
      hub_db: { path: "/Users/alice/.hydra/hub.db", initialized: true, is_laptop: false, laptop_detail: "" },
      hub_service: { manager: "launchd (user)", installed: true, running: true, detail: "running" },
      config: { ...makeSnapshot().config, config_exists: false },
    });
    const htmlToLocal = renderToStaticMarkup(
      <App
        initialSnapshot={pureHubSnap}
        initialLocale="zh-CN"
        initialNetworkSwitchTarget="local"
      />
    );
    expect(htmlToLocal).toContain('data-testid="network-switch-modal-local"');
    expect(htmlToLocal).toContain('data-testid="switch-local-risk-list"');
    expect(htmlToLocal).toContain("远程设备将离线");
    expect(htmlToLocal).toContain("数据零丢失");
    expect(htmlToLocal).toContain('data-testid="switch-local-pure-hub-workspace"');
    expect(htmlToLocal).toContain('data-testid="switch-local-confirm-checkbox"');
    expect(htmlToLocal).toMatch(/disabled=""[^>]*data-testid="network-switch-submit-btn"/);
    // Hub Dashboard on macOS also renders Hub start/restart/stop + Switch Back to Local Mode button.
    expect(htmlToLocal).toContain('data-testid="hub-start-btn"');
    expect(htmlToLocal).toContain('data-testid="switch-to-local-btn"');

    // 5. runNetworkModeSwitch enforces confirm_disconnect_remote_workers, strictly omits https_port
    //    when switching to Local (`[MF-1]`), rejects non-numeric port strings (`[NIT-1]`), and handles serve_auth_required.
    const unconfirmed = await runNetworkModeSwitch({
      targetMode: "local",
      localPortRaw: "8080",
      confirmDisconnectRemoteWorkers: false,
      allowedRootsForLocalAgent: [],
      platform: "macos",
      tailscale: baseTs,
      t: en,
    });
    expect(unconfirmed.ok).toBe(false);

    const badLocalPortSwitch = await runNetworkModeSwitch({
      targetMode: "local",
      localPortRaw: "8080abc",
      confirmDisconnectRemoteWorkers: true,
      allowedRootsForLocalAgent: [],
      platform: "macos",
      tailscale: baseTs,
      t: en,
    });
    expect(badLocalPortSwitch.ok).toBe(false);

    const badHttpsPortSwitch = await runNetworkModeSwitch({
      targetMode: "tailscale",
      localPortRaw: "8080",
      httpsPortRaw: "8443xyz",
      confirmDisconnectRemoteWorkers: false,
      allowedRootsForLocalAgent: [],
      platform: "macos",
      tailscale: baseTs,
      t: en,
    });
    expect(badHttpsPortSwitch.ok).toBe(false);

    let capturedSwitchReq: SwitchHubNetworkModeRequest | null = null;
    const confirmedLocal = await runNetworkModeSwitch({
      targetMode: "local",
      localPortRaw: "8088",
      httpsPortRaw: "443",
      confirmDisconnectRemoteWorkers: true,
      allowedRootsForLocalAgent: ["/Users/alice/projects"],
      machineName: "Cory-MacBook",
      platform: "macos",
      tailscale: baseTs,
      t: en,
      switchFn: async (req) => {
        capturedSwitchReq = req;
        return {
          status: "switched",
          target_mode: "local",
          effective_mode: "local",
          effective_hub_url: "http://127.0.0.1:8088",
          addr: "127.0.0.1:8088",
          serve_auth_url: null,
          tailscale_serve_disabled: true,
          agent_updated: false,
          agent_enrolled: true,
          agent_skipped_reason: null,
          skipped_live_control: false,
          message: "Switched",
        };
      },
    });
    expect(confirmedLocal.ok).toBe(true);
    expect(capturedSwitchReq).toEqual({
      target_mode: "local",
      local_port: 8088,
      confirm_disconnect_remote_workers: true,
      allowed_roots_for_local_agent: ["/Users/alice/projects"],
      machine_name: "Cory-MacBook",
    });
    expect(capturedSwitchReq).not.toHaveProperty("https_port");

    const authRequired = await runNetworkModeSwitch({
      targetMode: "tailscale",
      localPortRaw: "8080",
      httpsPortRaw: "443",
      confirmDisconnectRemoteWorkers: false,
      allowedRootsForLocalAgent: [],
      platform: "macos",
      tailscale: baseTs,
      t: en,
      switchFn: async () => ({
        status: "serve_auth_required",
        target_mode: "tailscale",
        effective_mode: "local",
        effective_hub_url: "http://127.0.0.1:8080",
        addr: "127.0.0.1:8080",
        serve_auth_url: "https://login.tailscale.com/f/serve?node=abc",
        tailscale_serve_disabled: false,
        agent_updated: false,
        agent_enrolled: false,
        agent_skipped_reason: null,
        skipped_live_control: false,
        message: "Authorize Serve",
      }),
    });
    expect(authRequired.ok).toBe(false);
    expect(authRequired.serveAuthUrl).toBe("https://login.tailscale.com/f/serve?node=abc");
  });

  it("aligns resolveEffectiveMode, resolveEffectiveHubUrl, and isLoopbackOrigin with Rust 5-state anti-hijack logic ([L-MODE-2..3])", () => {
    expect(isLoopbackOrigin("http://127.0.0.1:8080")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:8080/chat")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:8080")).toBe(true);
    expect(isLoopbackOrigin("https://hydra-mac.tail1234.ts.net")).toBe(false);

    // Local mode URL MUST NOT be hijacked by residual tailscale_serve_origin / pinned_workbench_url!
    const localWithResidualTs = makeSnapshot({
      effective_mode: undefined,
      effective_hub_url: "",
      pinned_workbench_url: "https://hydra-mac.tail1234.ts.net",
      hub_db: { path: "/Users/alice/.hydra/hub.db", initialized: true, is_laptop: false, laptop_detail: "" },
      tailscale: {
        ...makeSnapshot().tailscale,
        serve_targets: { "hydra-mac.tail1234.ts.net:443/": "http://127.0.0.1:8080" },
      },
      companion_prefs: {
        role_mode: "local",
        hub_network_mode: "local",
        embedded_hub_addr: "127.0.0.1:8089",
        locale: "en",
        update_channel: "auto",
      },
    });
    expect(resolveEffectiveMode(localWithResidualTs)).toBe("local");
    expect(resolveEffectiveHubUrl(localWithResidualTs)).toBe("http://127.0.0.1:8089");

    // Legacy companion.json without hub_network_mode + Tailscale Serve -> "hub".
    const legacyHub = makeSnapshot({
      effective_mode: undefined,
      effective_hub_url: "",
      hub_db: { path: "/Users/alice/.hydra/hub.db", initialized: true, is_laptop: false, laptop_detail: "" },
      tailscale: {
        ...makeSnapshot().tailscale,
        serve_targets: { "hydra-mac.tail1234.ts.net:443/": "http://127.0.0.1:8080" },
      },
      companion_prefs: {
        locale: "en",
        update_channel: "auto",
      },
    });
    expect(resolveEffectiveMode(legacyHub)).toBe("hub");
  });

  it("evaluates shouldAutoOpenCompanionGuide across v2 trigger states without interrupting configured users (#1419)", () => {
    expect(COMPANION_ONBOARDING_GUIDE_VERSION).toBe("v2");

    const unconfiguredUnseen = makeSnapshot({
      effective_mode: "unconfigured",
      companion_prefs: { locale: "en", update_channel: "auto" },
    });
    expect(shouldAutoOpenCompanionGuide(unconfiguredUnseen)).toBe(true);

    // Unconfigured user who only saw old v1 guide still gets upgraded v2 tour once.
    const unconfiguredV1 = makeSnapshot({
      effective_mode: "unconfigured",
      companion_prefs: {
        locale: "en",
        update_channel: "auto",
        onboarding_guide_seen_version: "v1",
      },
    });
    expect(shouldAutoOpenCompanionGuide(unconfiguredV1)).toBe(true);

    const unconfiguredSeenV2 = makeSnapshot({
      effective_mode: "unconfigured",
      companion_prefs: {
        locale: "en",
        update_channel: "auto",
        onboarding_guide_seen_version: COMPANION_ONBOARDING_GUIDE_VERSION,
      },
    });
    expect(shouldAutoOpenCompanionGuide(unconfiguredSeenV2)).toBe(false);

    // Configured users are NEVER auto-ambushed, even if onboarding_guide_seen_version is empty or v1.
    for (const mode of ["local", "hub", "worker", "launcher"] as const) {
      const configuredUnseen = makeSnapshot({
        effective_mode: mode,
        companion_prefs: { locale: "zh-CN", update_channel: "auto" },
      });
      expect(shouldAutoOpenCompanionGuide(configuredUnseen)).toBe(false);

      const configuredV1 = makeSnapshot({
        effective_mode: mode,
        companion_prefs: {
          locale: "zh-CN",
          update_channel: "auto",
          onboarding_guide_seen_version: "v1",
        },
      });
      expect(shouldAutoOpenCompanionGuide(configuredV1)).toBe(false);
    }
  });

  it("renders permanent topbar Guide button, dual-script Spotlight Tour, data-tour anchors, post-setup prompt, and v2 persistence (#1418)", async () => {
    // 1. Topbar Guide button sits to the left of Language Toggle; static render does not auto-open tour.
    const unconfigured = makeSnapshot({ effective_mode: "unconfigured", platform: "macos" });
    const htmlClosedEn = renderToStaticMarkup(<App initialSnapshot={unconfigured} initialLocale="en" />);
    expect(htmlClosedEn).toContain('data-testid="companion-guide-btn"');
    expect(htmlClosedEn).toContain('data-tour="companion-guide-btn"');
    expect(htmlClosedEn).toContain('data-tour="wizard-card-local"');
    expect(htmlClosedEn).toContain('data-tour="wizard-card-worker"');
    expect(htmlClosedEn).toContain(">Guide<");
    expect(htmlClosedEn.indexOf('data-testid="companion-guide-btn"')).toBeLessThan(
      htmlClosedEn.indexOf('data-testid="lang-toggle-btn"')
    );
    expect(htmlClosedEn).not.toContain('data-testid="spotlight-tour-overlay"');

    // 2. Unconfigured mode renders 4-step WelcomeWizard Spotlight Tour with Start Local Setup CTA.
    const htmlWizStep0 = renderToStaticMarkup(
      <App
        initialSnapshot={unconfigured}
        initialLocale="zh-CN"
        initialGuideOpen
        initialGuideStep={0}
      />
    );
    expect(htmlWizStep0).toContain('data-testid="spotlight-tour-overlay"');
    expect(htmlWizStep0).toContain('data-testid="tour-scrim-svg"');
    expect(htmlWizStep0).toContain('data-step-id="wizard-welcome"');
    expect(htmlWizStep0).toContain("步骤 1 / 4");
    expect(htmlWizStep0).toContain('data-testid="tour-next-btn"');
    expect(htmlWizStep0).toContain('data-testid="tour-skip-btn"');

    const htmlWizStep3 = renderToStaticMarkup(
      <App
        initialSnapshot={unconfigured}
        initialLocale="zh-CN"
        initialGuideOpen
        initialGuideStep={3}
      />
    );
    expect(htmlWizStep3).toContain('data-step-id="wizard-guide-btn"');
    expect(htmlWizStep3).toContain('data-testid="tour-start-local-setup-btn"');
    expect(htmlWizStep3).toContain('data-testid="tour-finish-btn"');

    // 3. Configured mode renders data-tour anchors across Hero, Services, Network Mode, and open Settings drawer.
    const configuredLocal = makeSnapshot({
      effective_mode: "local",
      effective_hub_url: "http://127.0.0.1:8080",
      config: {
        config_exists: true,
        config_path: "/Users/alice/.hydra/config.yaml",
        hub_url: "http://127.0.0.1:8080",
        machine_id: "m-local",
        machine_name: "Local-Mac",
        owner_pubkey: "ed25519:abcd1234",
        mode: "control",
        allowed_roots: ["/Users/alice/projects"],
        enabled_clis: ["agy"],
        hub_transport_mode: "direct",
        has_unrestricted_root: false,
      },
    });
    const htmlConfiguredAnchors = renderToStaticMarkup(
      <App
        initialSnapshot={configuredLocal}
        initialLocale="en"
        initialSettingsOpen
        initialPostSetupTourPrompt
      />
    );
    expect(htmlConfiguredAnchors).toContain('data-tour="dashboard-hero-card"');
    expect(htmlConfiguredAnchors).toContain('data-tour="companion-open-workbench"');
    expect(htmlConfiguredAnchors).toContain('data-tour="companion-services"');
    expect(htmlConfiguredAnchors).toContain('data-tour="companion-network-mode"');
    expect(htmlConfiguredAnchors).toContain('data-tour="companion-allowed-roots"');
    expect(htmlConfiguredAnchors).toContain('data-tour="companion-clis-section"');
    expect(htmlConfiguredAnchors).toContain('data-testid="post-setup-tour-banner"');
    expect(htmlConfiguredAnchors).toContain('data-testid="post-setup-tour-dashboard-btn"');

    // 4. Configured Dashboard Spotlight Tour step 5 (final step 6/6) shows Open Hub & Start Hub Tour CTA.
    const htmlDashStep5 = renderToStaticMarkup(
      <App
        initialSnapshot={configuredLocal}
        initialLocale="zh-CN"
        initialGuideOpen
        initialGuideStep={5}
      />
    );
    expect(htmlDashStep5).toContain('data-step-id="companion-open-hub"');
    expect(htmlDashStep5).toContain("步骤 6 / 6");
    expect(htmlDashStep5).toContain('data-testid="tour-open-hub-and-tour-btn"');
    expect(htmlDashStep5).toContain('data-testid="tour-finish-btn"');

    // Closed SpotlightTour renders empty markup.
    const htmlNotOpen = renderToStaticMarkup(
      <CompanionSpotlightTour
        open={false}
        effectiveMode="unconfigured"
        showWizard
        hasHubUrl={false}
        settingsDrawerOpen={false}
        onSettingsDrawerOpenChange={() => {}}
        t={en}
        onClose={() => {}}
        onStartLocalSetup={() => {}}
        onOpenHubAndStartTour={() => {}}
      />
    );
    expect(htmlNotOpen).toBe("");

    // 5. Seen-version persistence writes "v2" locally first and persists via savePrefsFn.
    const events: string[] = [];
    const saveOk = vi.fn(async (patch) => {
      events.push(`save:${patch.onboarding_guide_seen_version}`);
      return { locale: "en", update_channel: "auto", onboarding_guide_seen_version: "v2" };
    });
    const persisted = await persistCompanionGuideSeen({
      onLocalSeen: (v) => events.push(`local:${v}`),
      savePrefsFn: saveOk,
    });
    expect(persisted).toBe(true);
    expect(events).toEqual(["local:v2", "save:v2"]);
  });

  it("tracks dirty state, renders in-card allowed_roots Save/Discard bar, guards Refresh/Restart against silent loss, and guides post-save Agent restart (Issue #181)", async () => {
    const workerSnap = makeSnapshot({
      platform: "macos",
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
    });

    // 1. Clean state hides dirty badges/bars and restart-required notice.
    const cleanHtml = renderToStaticMarkup(
      <App initialSnapshot={workerSnap} initialLocale="en" initialSettingsOpen />
    );
    expect(cleanHtml).not.toContain('data-testid="worker-config-dirty-banner"');
    expect(cleanHtml).not.toContain('data-testid="allowed-roots-dirty-badge"');
    expect(cleanHtml).not.toContain('data-testid="allowed-roots-dirty-bar"');
    expect(cleanHtml).not.toContain('data-testid="agent-restart-required-banner"');
    expect(cleanHtml).not.toContain('data-testid="unsaved-restart-confirm-modal"');

    // 2. Adding a folder triggers dirty badges, per-root unsaved tag, in-card Save/Discard bar, and top worker banner.
    const dirtyHtmlEn = renderToStaticMarkup(
      <App
        initialSnapshot={workerSnap}
        initialLocale="en"
        initialSettingsOpen
        initialDraftAllowedRoots={["/Users/alice/projects", "/Users/alice/new-repo"]}
      />
    );
    expect(dirtyHtmlEn).toContain('data-testid="worker-config-dirty-banner"');
    expect(dirtyHtmlEn).toContain('data-testid="worker-dirty-banner-save-btn"');
    expect(dirtyHtmlEn).toContain('data-testid="worker-dirty-banner-discard-btn"');
    expect(dirtyHtmlEn).toContain('data-testid="settings-drawer-dirty-pill"');
    expect(dirtyHtmlEn).toContain('data-testid="allowed-roots-dirty-badge"');
    expect(dirtyHtmlEn).toContain('data-testid="allowed-root-unsaved-tag"');
    expect(dirtyHtmlEn).toContain('data-testid="allowed-roots-dirty-bar"');
    expect(dirtyHtmlEn).toContain('data-testid="allowed-roots-save-btn"');
    expect(dirtyHtmlEn).toContain('data-testid="allowed-roots-discard-btn"');
    expect(dirtyHtmlEn).toContain('data-testid="discard-worker-config-btn"');

    // 3. Removing a folder also triggers dirty state cleanly in zh-CN.
    const removedHtmlZh = renderToStaticMarkup(
      <App
        initialSnapshot={workerSnap}
        initialLocale="zh-CN"
        initialSettingsOpen
        initialDraftAllowedRoots={[]}
      />
    );
    expect(removedHtmlZh).toContain('data-testid="allowed-roots-dirty-bar"');
    expect(removedHtmlZh).toContain("有未保存更改");
    expect(removedHtmlZh).toContain("保存更改");
    expect(removedHtmlZh).toContain("放弃改动");

    // 4. Unsaved restart confirmation modal renders all 3 explicit choices (Save & Restart, Discard & Restart, Cancel).
    const restartGuardHtml = renderToStaticMarkup(
      <App
        initialSnapshot={workerSnap}
        initialLocale="zh-CN"
        initialDraftAllowedRoots={["/Users/alice/projects", "/Users/alice/new-repo"]}
        initialUnsavedRestartConfirmOpen
      />
    );
    expect(restartGuardHtml).toContain('data-testid="unsaved-restart-confirm-modal"');
    expect(restartGuardHtml).toContain('data-testid="unsaved-restart-save-btn"');
    expect(restartGuardHtml).toContain("保存并重启 Agent");
    expect(restartGuardHtml).toContain('data-testid="unsaved-restart-discard-btn"');
    expect(restartGuardHtml).toContain("放弃改动并重启");
    expect(restartGuardHtml).toContain('data-testid="unsaved-restart-cancel-btn"');

    // 5. Post-save restart-required banner renders explicit guidance + one-click Restart Agent Now button.
    const restartRequiredHtml = renderToStaticMarkup(
      <App
        initialSnapshot={workerSnap}
        initialLocale="zh-CN"
        initialSettingsOpen
        initialRestartRequired
      />
    );
    expect(restartRequiredHtml).toContain('data-testid="agent-restart-required-banner"');
    expect(restartRequiredHtml).toContain('data-testid="restart-agent-now-btn"');
    expect(restartRequiredHtml).toContain('data-testid="roots-restart-required-bar"');
    expect(restartRequiredHtml).toContain('data-testid="roots-restart-agent-now-btn"');
    expect(restartRequiredHtml).toContain("立即重启 Agent 服务");

    // 6. Pure diff & refresh reconciliation logic: preserves dirty fields on snapshot refresh while syncing clean fields.
    const baseline: WorkerConfigDraft = {
      allowedRoots: ["/Users/alice/projects"],
      enabledClis: ["agy"],
      machineMode: "control",
    };
    const draftAdded: WorkerConfigDraft = {
      allowedRoots: ["/Users/alice/projects", "/Users/alice/new-repo"],
      enabledClis: ["agy"],
      machineMode: "control",
    };
    const diffAdded = computeWorkerConfigDiff(draftAdded, baseline);
    expect(diffAdded.rootsDirty).toBe(true);
    expect(diffAdded.clisDirty).toBe(false);
    expect(diffAdded.hasUnsavedChanges).toBe(true);
    expect(diffAdded.needsAgentRestart).toBe(true);
    expect(diffAdded.addedRoots).toEqual(["/Users/alice/new-repo"]);
    expect(diffAdded.removedRoots).toEqual([]);

    // Refresh arrives with stale allowed_roots + externally updated machineMode -> keeps dirty allowedRoots, syncs clean machineMode!
    const refreshed = reconcileDraftOnSnapshotRefresh({
      draft: draftAdded,
      baseline,
      incoming: {
        allowedRoots: ["/Users/alice/projects"],
        enabledClis: ["agy", "codex"],
        machineMode: "readonly",
      },
    });
    expect(refreshed.preservedDirtyFields).toBe(true);
    expect(refreshed.nextDraft.allowedRoots).toEqual([
      "/Users/alice/projects",
      "/Users/alice/new-repo",
    ]);
    expect(refreshed.nextDraft.enabledClis).toEqual(["agy", "codex"]);
    expect(refreshed.nextDraft.machineMode).toBe("readonly");

    // 7. Pure save helper: blocks forbidden root (`/` / `C:\`), and flags `needsRestart` when allowed_roots or enabled_clis change.
    const blockedSave = await runSaveWorkerConfig({
      draft: { ...baseline, allowedRoots: ["/"] },
      baseline,
      platform: "macos",
      t: en,
    });
    expect(blockedSave.ok).toBe(false);
    expect(blockedSave.error).toContain("forbidden");

    const okSave = await runSaveWorkerConfig({
      draft: draftAdded,
      baseline,
      platform: "macos",
      t: en,
      updateFn: async (patch) => ({
        ...workerSnap.config,
        allowed_roots: patch.allowed_roots ?? [],
        enabled_clis: patch.enabled_clis ?? [],
        mode: patch.mode ?? "control",
      }),
    });
    expect(okSave.ok).toBe(true);
    expect(okSave.needsRestart).toBe(true);
    expect(okSave.notice).toContain("Restart agent-server");

    // 8. Pure guarded restart helper:
    //    - macOS/Linux Save & Restart saves FIRST, then restarts user service.
    const order: string[] = [];
    const macSaveRestart = await runAgentRestartWithDirtyGuard({
      decision: "save_and_restart",
      draft: draftAdded,
      baseline,
      isManaged: false,
      platform: "macos",
      t: en,
      updateFn: async (patch) => {
        order.push("save");
        return {
          ...workerSnap.config,
          allowed_roots: patch.allowed_roots ?? [],
          enabled_clis: patch.enabled_clis ?? [],
          mode: patch.mode ?? "control",
        };
      },
      restartUserServiceFn: async (action) => {
        order.push(`user_svc:${action}`);
        return { manager: "launchd", installed: true, running: true, detail: "restarted" };
      },
    });
    expect(macSaveRestart.ok).toBe(true);
    expect(macSaveRestart.restarted).toBe(true);
    expect(macSaveRestart.needsRestartAfter).toBe(false);
    expect(order).toEqual(["save", "user_svc:restart"]);

    //    - Windows managed Discard & Restart skips save, calls manageManagedProcess("agent", "restart").
    const winUpdateSpy = vi.fn();
    const winRestartSpy = vi.fn(async () => ({
      role: "agent",
      state: "running",
      pid: 7777,
      restart_count: 1,
      last_error: "",
      log_path: "C:\\Users\\alice\\.hydra\\logs\\agent-server.log",
      binary_path: "C:\\Program Files\\Hydra\\hydra-agent-server.exe",
    }));
    const winDiscardRestart = await runAgentRestartWithDirtyGuard({
      decision: "discard_and_restart",
      draft: draftAdded,
      baseline,
      isManaged: true,
      platform: "windows",
      t: en,
      updateFn: winUpdateSpy,
      restartManagedFn: winRestartSpy,
    });
    expect(winDiscardRestart.ok).toBe(true);
    expect(winDiscardRestart.discarded).toBe(true);
    expect(winDiscardRestart.restarted).toBe(true);
    expect(winUpdateSpy).not.toHaveBeenCalled();
    expect(winRestartSpy).toHaveBeenCalledWith("agent", "restart");

    //    - Save & Restart fails closed if forbidden root is present (never restarts!).
    const blockedRestartSpy = vi.fn();
    const blockedSaveRestart = await runAgentRestartWithDirtyGuard({
      decision: "save_and_restart",
      draft: { ...baseline, allowedRoots: ["C:\\"] },
      baseline,
      isManaged: true,
      platform: "windows",
      t: en,
      restartManagedFn: blockedRestartSpy,
    });
    expect(blockedSaveRestart.ok).toBe(false);
    expect(blockedSaveRestart.restarted).toBe(false);
    expect(blockedRestartSpy).not.toHaveBeenCalled();
  });

  it("renders dynamic snapshot.cli_specs in RoleDashboard and falls back cleanly when omitted (Stage 0)", () => {
    const customCliSnap = makeSnapshot({
      platform: "windows",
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
        enabled_clis: ["codex", "opencode"],
        hub_transport_mode: "direct",
        has_unrestricted_root: false,
      },
      cli_specs: [
        {
          id: "codex",
          display_name: "Codex",
          windows_install_command: "npm install -g @openai/codex",
          requires_git_bash_on_windows: false,
        },
        {
          id: "opencode",
          display_name: "OpenCode",
          windows_install_command: "npm install -g opencode-ai",
          requires_git_bash_on_windows: false,
        },
      ],
    });

    const dynamicHtml = renderToStaticMarkup(
      <App initialSnapshot={customCliSnap} initialLocale="en" initialSettingsOpen />
    );
    expect(dynamicHtml).toContain("<code>opencode</code>");
    expect(dynamicHtml).toContain("npm install -g opencode-ai");
    expect(dynamicHtml).toContain(
      '<div class="cli-checks"><label class="checkbox-row"><input type="checkbox" checked=""/><code>codex</code></label><label class="checkbox-row"><input type="checkbox" checked=""/><code>opencode</code></label></div>'
    );

    // When cli_specs is omitted (legacy backend), RoleDashboard falls back to built-in 7 CLIs
    const fallbackSnap = { ...customCliSnap, cli_specs: undefined };
    const fallbackHtml = renderToStaticMarkup(
      <App initialSnapshot={fallbackSnap} initialLocale="en" initialSettingsOpen />
    );
    expect(fallbackHtml).toContain("<code>agy</code>");
    expect(fallbackHtml).toContain("<code>codex</code>");
    expect(fallbackHtml).toContain("<code>omp</code>");
    expect(fallbackHtml).toContain("<code>kimi-code</code>");
    expect(fallbackHtml).toContain("<code>opencode</code>");
    expect(fallbackHtml).toContain("<code>qwen-code</code>");
    expect(fallbackHtml).toContain("<code>claude</code>");
    expect(fallbackHtml).toContain("npm install -g @opencode/cli@latest");
    expect(fallbackHtml).toContain("npm install -g @qwen-code/qwen-code@latest");
    expect(fallbackHtml).toContain("npm install -g @anthropic-ai/claude-code@latest");
    expect(fallbackHtml).not.toContain("opencode-ai");
  });
});
