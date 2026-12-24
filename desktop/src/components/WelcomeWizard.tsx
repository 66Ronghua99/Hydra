import React, { useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  getBinaryCheck,
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
} from "../utils/companionHelpers";
import {
  formatFingerprintSegments,
  isForbiddenWorkspaceRoot,
  parseEnrollCommand,
  redactPairingToken,
} from "../utils/enrollParser";
import {
  configureTailscaleServe,
  enrollDesktopWorker,
  installAgentService,
  installHubService,
  installHydraBinaries,
  openHydraWorkbench,
  pickWorkspaceDirectory,
  setPinnedHubUrl,
  type CommandOutputSummary,
  type CompanionUpdateChannel,
  type EnvironmentSnapshot,
  type ServiceInstallResult,
  type WorkerEnrollRequest,
} from "../utils/tauriApi";

export type WizardBranch = "choose" | "launcher" | "worker" | "hub";

export interface OneClickEnrollParams {
  hubUrl: string;
  ownerPubkey: string;
  fingerprintConfirmed: boolean;
  pairingToken: string;
  machineName: string;
  allowedRoots: string[];
  hubTransport?: string;
  hubProxy?: string;
  tailscaleSocket?: string;
  pasteErrors?: string[];
  autoStartService: boolean;
  platform: string;
  t: DesktopMessages;
  clearSecretState: () => void;
  enrollFn?: (req: WorkerEnrollRequest) => Promise<CommandOutputSummary>;
  installServiceFn?: () => Promise<ServiceInstallResult>;
}

export interface OneClickEnrollOutcome {
  ok: boolean;
  enrolled: boolean;
  serviceStarted: boolean;
  message: string;
  bannerKind: "ok" | "error";
}

/**
 * Pure, testable end-to-end orchestration for One-Click Worker Enrollment (`[W-ENROLL-1]`):
 * validates required fields, anti-MITM confirmation, and cross-platform workspace roots,
 * wipes secret token state before awaiting IPC, pipes token via `enrollDesktopWorker`,
 * and optionally registers/starts the local background Agent service in one step.
 */
export async function runOneClickWorkerEnroll(
  params: OneClickEnrollParams
): Promise<OneClickEnrollOutcome> {
  const { t } = params;
  if (params.pasteErrors && params.pasteErrors.length > 0) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: params.pasteErrors[0],
      bannerKind: "error",
    };
  }
  const hubUrl = params.hubUrl.trim();
  const ownerPubkey = params.ownerPubkey.trim();
  const pairingToken = params.pairingToken.trim();
  const machineName = params.machineName.trim();

  if (!hubUrl) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingHubError,
      bannerKind: "error",
    };
  }
  if (!ownerPubkey) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingFpError,
      bannerKind: "error",
    };
  }
  if (!params.fingerprintConfirmed) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.confirmRequiredError,
      bannerKind: "error",
    };
  }
  if (!pairingToken) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingTokenError,
      bannerKind: "error",
    };
  }
  if (params.allowedRoots.length === 0) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingRootsError,
      bannerKind: "error",
    };
  }
  if (params.allowedRoots.some((r) => isForbiddenWorkspaceRoot(r, params.platform))) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.config.rootSlashWarning,
      bannerKind: "error",
    };
  }

  const transport = params.hubTransport?.trim().toLowerCase() || "";
  const proxy = params.hubProxy?.trim() || "";
  const sock = params.tailscaleSocket?.trim() || "";

  if (transport === "tailscale_uds" && params.platform !== "linux") {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: "tailscale_uds transport is only supported on rootless Linux.",
      bannerKind: "error",
    };
  }
  if (proxy && transport !== "proxy") {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: "hub_proxy is only permitted when hub_transport is set to 'proxy'.",
      bannerKind: "error",
    };
  }
  if (sock && (params.platform !== "linux" || transport !== "tailscale_uds")) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message:
        "tailscale_socket is only permitted on Linux when hub_transport is set to 'tailscale_uds'.",
      bannerKind: "error",
    };
  }

  // Clear secret token from UI state immediately before dispatching IPC.
  params.clearSecretState();

  const enrollFn = params.enrollFn ?? enrollDesktopWorker;
  const installServiceFn = params.installServiceFn ?? installAgentService;

  const enrollRes = await enrollFn({
    hub_url: hubUrl,
    owner_pubkey: ownerPubkey,
    confirmed_owner_pubkey: ownerPubkey,
    pairing_token: pairingToken,
    machine_name: machineName,
    allowed_roots: params.allowedRoots,
    ...(transport ? { hub_transport: transport } : {}),
    ...(transport === "proxy" && proxy ? { hub_proxy: proxy } : {}),
    ...(params.platform === "linux" && transport === "tailscale_uds" && sock
      ? { tailscale_socket: sock }
      : {}),
  });

  if (params.autoStartService && (params.platform === "macos" || params.platform === "linux")) {
    try {
      const svcRes = await installServiceFn();
      return {
        ok: true,
        enrolled: true,
        serviceStarted: svcRes.started || svcRes.installed,
        message: `${enrollRes.message} ${svcRes.detail}`.trim(),
        bannerKind: "ok",
      };
    } catch (svcErr) {
      return {
        ok: true,
        enrolled: true,
        serviceStarted: false,
        message: `${t.setup.serviceStartPartialError} ${String(svcErr)}`,
        bannerKind: "error",
      };
    }
  }

  return {
    ok: true,
    enrolled: true,
    serviceStarted: false,
    message: enrollRes.message,
    bannerKind: "ok",
  };
}

export interface WelcomeWizardProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  canReturnToDashboard: boolean;
  initialBranch?: WizardBranch;
  initialWorkerPaste?: string;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WelcomeWizard({
  snapshot,
  t,
  canReturnToDashboard,
  initialBranch = "choose",
  initialWorkerPaste = "",
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WelcomeWizardProps) {
  const [branch, setBranch] = useState<WizardBranch>(initialBranch);

  // Launcher form state
  const [launcherUrl, setLauncherUrl] = useState(
    snapshot.companion_prefs?.pinned_hub_url ?? snapshot.effective_hub_url ?? ""
  );
  const [savingLauncher, setSavingLauncher] = useState(false);

  // Shared download network options
  const [showNetAdvanced, setShowNetAdvanced] = useState(false);
  const [channel, setChannel] = useState<CompanionUpdateChannel>(
    (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
  );
  const [mirrorUrl, setMirrorUrl] = useState(snapshot.companion_prefs?.update_mirror_url ?? "");
  const [proxyUrl, setProxyUrl] = useState("");
  const [installingBins, setInstallingBins] = useState(false);

  // Worker setup state (initialized from optional initialWorkerPaste for deterministic preview/tests)
  const initialParsed = initialWorkerPaste
    ? parseEnrollCommand(initialWorkerPaste, snapshot.platform)
    : null;
  const initialOk = initialParsed && initialParsed.errors.length === 0 ? initialParsed : null;
  const [pasteInput, setPasteInput] = useState(
    initialParsed ? initialParsed.sanitizedText : initialWorkerPaste
  );
  const [pasteErrors, setPasteErrors] = useState<string[]>(initialParsed?.errors ?? []);
  const [pasteWarnings, setPasteWarnings] = useState<string[]>(initialParsed?.warnings ?? []);
  const [workerHubUrl, setWorkerHubUrl] = useState(
    initialOk?.hubUrl || snapshot.config.hub_url || ""
  );
  const [ownerFp, setOwnerFp] = useState(
    initialOk?.ownerPubkey || snapshot.config.owner_pubkey || ""
  );
  const [fingerprintConfirmed, setFingerprintConfirmed] = useState(false);
  const [pairingToken, setPairingToken] = useState(initialOk?.pairingToken || "");
  const [tokenFromPaste, setTokenFromPaste] = useState(Boolean(initialOk?.pairingToken));
  const [manualTokenInput, setManualTokenInput] = useState("");
  const [machineName, setMachineName] = useState(
    initialOk?.machineName || snapshot.config.machine_name || snapshot.hostname || ""
  );
  const [allowedRoots, setAllowedRoots] = useState<string[]>(
    initialOk && initialOk.allowedRoots.length > 0
      ? initialOk.allowedRoots
      : snapshot.config.allowed_roots || []
  );
  const [hubTransport, setHubTransport] = useState(initialOk?.hubTransport || "");
  const [hubProxy, setHubProxy] = useState(initialOk?.hubProxy || "");
  const [tailscaleSocket, setTailscaleSocket] = useState(initialOk?.tailscaleSocket || "");
  const [autoStartService, setAutoStartService] = useState(
    snapshot.platform === "macos" || snapshot.platform === "linux"
  );
  const [enrolling, setEnrolling] = useState(false);
  const [installingSvc, setInstallingSvc] = useState(false);

  // Hub setup state
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [servePort, setServePort] = useState("443");
  const [serveTarget, setServeTarget] = useState("http://127.0.0.1:8080");
  const [hubPublicUrl, setHubPublicUrl] = useState(() => {
    const selfDns = snapshot.tailscale.self_node?.dns_name;
    return selfDns ? `https://${selfDns}` : "";
  });
  const [hubAddr, setHubAddr] = useState("127.0.0.1:8080");
  const [hubAllowedUsers, setHubAllowedUsers] = useState("");

  const savedRedactedProxy = redactProxyUrlForDisplay(snapshot.companion_prefs?.update_proxy_url);
  const agentBin = getBinaryCheck(snapshot, "agent-server");
  const hydraBin = getBinaryCheck(snapshot, "hydra");
  const hubBin = getBinaryCheck(snapshot, "hub");

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  const handleSaveLauncher = async (openAfter: boolean) => {
    setSavingLauncher(true);
    try {
      const res = await setPinnedHubUrl(launcherUrl);
      await onRefresh();
      if (res.worker_hub_url_conflict) {
        onBanner("ok", `${t.status.workerConflictWarning} (${res.pinned_hub_url})`);
      } else if (res.is_non_tailscale_warning) {
        onBanner("ok", `${t.status.nonTailscaleWarning} (${res.pinned_hub_url})`);
      } else {
        onBanner("ok", `${t.dashboard.heroConnectedTo} ${res.pinned_hub_url}`);
      }
      if (openAfter) {
        await openHydraWorkbench(res.pinned_hub_url);
      }
      onReturnToDashboard();
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setSavingLauncher(false);
    }
  };

  const handleInstallBinaries = async (components: Array<"agent" | "hub">) => {
    setInstallingBins(true);
    try {
      const res = await installHydraBinaries(components, {
        channel,
        mirrorUrl: mirrorUrl.trim() || undefined,
        proxyUrl: proxyUrl.trim() || snapshot.companion_prefs?.update_proxy_url || undefined,
      });
      await onRefresh();
      onBanner(
        "ok",
        `${t.wizard.installedBinariesToDir} ${res.installed.map((i) => i.name).join(", ")} (${res.version_tag}) -> ${res.install_dir}`
      );
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setInstallingBins(false);
    }
  };

  const applyPastedCommand = (raw: string) => {
    if (!raw.trim()) {
      setPasteInput("");
      setPasteErrors([]);
      setPasteWarnings([]);
      return;
    }
    const parsed = parseEnrollCommand(raw, snapshot.platform);
    // Always display sanitizedText (redacted on EVERY path, including errors & duplicate tokens).
    setPasteInput(parsed.sanitizedText);
    setPasteErrors(parsed.errors);
    setPasteWarnings(parsed.warnings);

    // Atomic reject on errors: clear token & confirmation without partially mutating form state ([MF-2]/[P1-3]).
    if (parsed.errors.length > 0) {
      setPairingToken("");
      setTokenFromPaste(false);
      setManualTokenInput("");
      setFingerprintConfirmed(false);
      return;
    }

    if (parsed.hubUrl !== workerHubUrl) {
      setWorkerHubUrl(parsed.hubUrl);
      setFingerprintConfirmed(false);
    }
    if (parsed.ownerPubkey !== ownerFp) {
      setOwnerFp(parsed.ownerPubkey);
      setFingerprintConfirmed(false);
    }
    if (parsed.pairingToken) {
      setPairingToken(parsed.pairingToken);
      setTokenFromPaste(true);
      setManualTokenInput("");
    } else {
      setPairingToken("");
      setTokenFromPaste(false);
      setManualTokenInput("");
    }
    if (parsed.machineName) {
      setMachineName(parsed.machineName);
    } else if (!machineName && snapshot.hostname) {
      setMachineName(snapshot.hostname);
    }
    if (parsed.allowedRoots.length > 0) {
      const merged = [...allowedRoots];
      for (const r of parsed.allowedRoots) {
        if (!isForbiddenWorkspaceRoot(r, snapshot.platform) && !merged.includes(r)) {
          merged.push(r);
        }
      }
      setAllowedRoots(merged);
    }
    setHubTransport(parsed.hubTransport);
    setHubProxy(parsed.hubTransport === "proxy" ? parsed.hubProxy : "");
    setTailscaleSocket(
      snapshot.platform === "linux" && parsed.hubTransport === "tailscale_uds"
        ? parsed.tailscaleSocket
        : ""
    );
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        applyPastedCommand(text);
      }
    } catch {
      onBanner("error", t.setup.clipboardReadError);
    }
  };

  const handleClearPaste = () => {
    setPasteInput("");
    setPasteErrors([]);
    setPasteWarnings([]);
    setWorkerHubUrl(snapshot.config.hub_url || "");
    setOwnerFp(snapshot.config.owner_pubkey || "");
    setPairingToken("");
    setTokenFromPaste(false);
    setManualTokenInput("");
    setMachineName(snapshot.config.machine_name || snapshot.hostname || "");
    setAllowedRoots(snapshot.config.allowed_roots || []);
    setHubTransport("");
    setHubProxy("");
    setTailscaleSocket("");
    setFingerprintConfirmed(false);
  };

  const handleAddFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (isForbiddenWorkspaceRoot(picked, snapshot.platform)) {
        onBanner("error", t.config.rootSlashWarning);
        return;
      }
      if (!allowedRoots.includes(picked)) {
        setAllowedRoots([...allowedRoots, picked]);
      }
    } catch (err) {
      onBanner("error", String(err));
    }
  };

  const handleEnrollWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    setEnrolling(true);
    try {
      const outcome = await runOneClickWorkerEnroll({
        hubUrl: workerHubUrl,
        ownerPubkey: ownerFp,
        fingerprintConfirmed,
        pairingToken,
        machineName,
        allowedRoots,
        hubTransport,
        hubProxy,
        tailscaleSocket,
        pasteErrors,
        autoStartService,
        platform: snapshot.platform,
        t,
        clearSecretState: () => {
          setPairingToken("");
          setTokenFromPaste(false);
          setManualTokenInput("");
          setPasteInput((prev) => (pairingToken ? prev.split(pairingToken).join("••••••••") : prev));
        },
      });
      onBanner(outcome.bannerKind, outcome.message);
      if (outcome.enrolled) {
        await onRefresh();
        if (outcome.serviceStarted) {
          onReturnToDashboard();
        }
      }
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setEnrolling(false);
    }
  };

  const handleInstallAgentService = async () => {
    setInstallingSvc(true);
    try {
      const res = await installAgentService();
      await onRefresh();
      onBanner("ok", res.detail);
      onReturnToDashboard();
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setInstallingSvc(false);
    }
  };

  const handleConfigureServeAndHubService = async (e: React.FormEvent) => {
    e.preventDefault();
    const portNum = Number.parseInt(servePort, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      onBanner("error", t.setup.invalidPortError);
      return;
    }
    setInstallingSvc(true);
    try {
      await configureTailscaleServe(portNum, serveTarget);
      const res = await installHubService({
        publicUrl: hubPublicUrl,
        addr: hubAddr,
        allowedUsers: hubAllowedUsers.trim() || undefined,
      });
      await onRefresh();
      onBanner("ok", res.detail);
      onReturnToDashboard();
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setInstallingSvc(false);
    }
  };

  const renderNetworkOptions = () => (
    <div style={{ marginTop: 8 }}>
      <button
        type="button"
        className="btn-link"
        onClick={() => setShowNetAdvanced((v) => !v)}
      >
        {showNetAdvanced ? "▾ " : "▸ "}
        {t.wizard.networkAdvancedToggle}
      </button>
      {showNetAdvanced && (
        <div className="form-grid" data-testid="wizard-network-options">
          <label>
            {t.wizard.channelLabel}
            <select
              value={channel}
              onChange={(e) => setChannel(e.target.value as CompanionUpdateChannel)}
            >
              <option value="auto">auto</option>
              <option value="release">release</option>
              <option value="dev">dev</option>
            </select>
          </label>
          <label>
            {t.wizard.mirrorLabel}
            <input
              type="url"
              placeholder="https://mirror.example.com"
              value={mirrorUrl}
              onChange={(e) => setMirrorUrl(e.target.value)}
            />
          </label>
          <label>
            {t.wizard.proxyLabel}
            <input
              type="text"
              placeholder={savedRedactedProxy || "http://127.0.0.1:7890"}
              value={proxyUrl}
              onChange={(e) => setProxyUrl(e.target.value)}
            />
          </label>
        </div>
      )}
    </div>
  );

  if (branch === "choose") {
    return (
      <section data-testid="welcome-wizard-choose">
        <div className="card">
          <div className="update-row">
            <div>
              <h2>{t.wizard.title}</h2>
              <p className="muted">{t.wizard.subtitle}</p>
            </div>
            {canReturnToDashboard && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onReturnToDashboard}
              >
                {t.backToDashboard}
              </button>
            )}
          </div>

          <div className="role-grid">
            <div className="role-card" data-testid="wizard-card-launcher">
              <div>
                <h3>{t.wizard.launcherCardTitle}</h3>
                <p className="muted">{t.wizard.launcherCardDesc}</p>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setBranch("launcher")}
                data-testid="choose-launcher-btn"
              >
                {t.wizard.launcherCardAction}
              </button>
            </div>

            <div className="role-card" data-testid="wizard-card-worker">
              <div>
                <h3>{t.wizard.workerCardTitle}</h3>
                <p className="muted">{t.wizard.workerCardDesc}</p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setBranch("worker")}
                data-testid="choose-worker-btn"
              >
                {t.wizard.workerCardAction}
              </button>
            </div>

            <div className="role-card" data-testid="wizard-card-hub">
              <div>
                <h3>{t.wizard.hubCardTitle}</h3>
                <p className="muted">{t.wizard.hubCardDesc}</p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setBranch("hub")}
                data-testid="choose-hub-btn"
              >
                {t.wizard.hubCardAction}
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (branch === "launcher") {
    const showNonTsWarning = isNonTailscaleRemoteUrl(launcherUrl);
    return (
      <section className="card" data-testid="wizard-launcher-flow">
        <div className="update-row">
          <h2>{t.wizard.launcherTitle}</h2>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setBranch("choose")}
          >
            {t.back}
          </button>
        </div>
        <p className="muted">{t.wizard.launcherDesc}</p>

        {snapshot.tailscale.peers.length > 0 && (
          <div style={{ marginTop: 8, marginBottom: 10 }} data-testid="launcher-tailnet-peers">
            <div className="label">{t.setup.peersTitle}</div>
            <ul className="peer-list" style={{ marginTop: 6 }}>
              {snapshot.tailscale.peers.map((peer) => (
                <li key={peer.id || peer.dns_name} className="peer-item">
                  <div>
                    <strong>{peer.host_name}</strong> <code>{peer.dns_name}</code>{" "}
                    <span className={`pill ${peer.online ? "pill-ok" : "pill-neutral"}`}>
                      {peer.online ? t.status.online : t.status.offline}
                    </span>
                  </div>
                  {peer.dns_name && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setLauncherUrl(`https://${peer.dns_name}`)}
                      data-testid={`launcher-fill-peer-${peer.host_name}`}
                    >
                      {t.setup.usePeerAsHub}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSaveLauncher(true);
          }}
        >
          <label>
            {t.wizard.launcherHubUrlLabel}
            <input
              type="url"
              required
              placeholder="https://mac-mini.tail1234.ts.net"
              value={launcherUrl}
              onChange={(e) => setLauncherUrl(e.target.value)}
              data-testid="launcher-hub-url-input"
            />
          </label>

          {showNonTsWarning && (
            <div className="alert alert-warn" data-testid="non-tailscale-warning">
              {t.status.nonTailscaleWarning}
            </div>
          )}

          <div className="row-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={savingLauncher}
              data-testid="launcher-save-open-btn"
            >
              {t.wizard.launcherSaveAndOpen}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={savingLauncher}
              onClick={() => void handleSaveLauncher(false)}
              data-testid="launcher-save-only-btn"
            >
              {t.wizard.launcherSaveOnly}
            </button>
          </div>
        </form>
      </section>
    );
  }

  if (branch === "worker") {
    const missingAgentBins = !agentBin.installed || !hydraBin.installed;
    const hasParsedPreview = Boolean(workerHubUrl.trim() || ownerFp.trim() || pairingToken.trim());
    const fpSegments = formatFingerprintSegments(ownerFp);
    const showWorkerNonTsWarning = isNonTailscaleRemoteUrl(workerHubUrl);
    const tokenPreview = redactPairingToken(pairingToken);
    const isUnixHost = snapshot.platform === "macos" || snapshot.platform === "linux";
    const canSubmitWorkerEnroll =
      !enrolling &&
      pasteErrors.length === 0 &&
      Boolean(workerHubUrl.trim()) &&
      Boolean(ownerFp.trim()) &&
      Boolean(pairingToken.trim()) &&
      fingerprintConfirmed &&
      allowedRoots.length > 0;

    return (
      <section className="card" data-testid="wizard-worker-flow">
        <div className="update-row">
          <h2>{t.wizard.workerTitle}</h2>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setBranch("choose")}
          >
            {t.back}
          </button>
        </div>

        <div className="step-block">
          <h3>{t.wizard.workerStep1Title}</h3>
          <ul className="check-list">
            <li>
              <span>{t.status.tailscale}</span>
              <span
                className={`pill ${snapshot.tailscale.logged_in ? "pill-ok" : "pill-warn"}`}
              >
                {snapshot.tailscale.logged_in
                  ? t.status.loggedIn
                  : snapshot.tailscale.installed
                    ? t.status.loggedOut
                    : t.status.missing}
              </span>
            </li>
            <li>
              <code>agent-server</code>
              <span className={`pill ${agentBin.installed ? "pill-ok" : "pill-warn"}`}>
                {agentBin.installed ? t.status.installed : t.status.missing}
              </span>
            </li>
            <li>
              <code>hydra</code>
              <span className={`pill ${hydraBin.installed ? "pill-ok" : "pill-warn"}`}>
                {hydraBin.installed ? t.status.installed : t.status.missing}
              </span>
            </li>
          </ul>
          {missingAgentBins && (
            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={installingBins}
                onClick={() => void handleInstallBinaries(["agent"])}
                data-testid="install-agent-bins-btn"
              >
                {installingBins ? t.wizard.installingBinaries : t.wizard.installAgentBinaries}
              </button>
              {renderNetworkOptions()}
            </div>
          )}
        </div>

        <div className="step-block">
          <h3>{t.wizard.workerStep2Title}</h3>

          <form className="form-grid" onSubmit={handleEnrollWorker}>
            {/* Primary One-Click Single Paste Box */}
            <div className="paste-panel" data-testid="worker-paste-panel">
              <div className="update-row" style={{ marginBottom: 6 }}>
                <label htmlFor="worker-paste-textarea" className="paste-title">
                  {t.setup.pasteEnrollLabel}
                </label>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handlePasteFromClipboard()}
                    data-testid="worker-paste-clipboard-btn"
                  >
                    {t.setup.pasteFromClipboard}
                  </button>
                  {pasteInput && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleClearPaste}
                      data-testid="worker-clear-paste-btn"
                    >
                      {t.setup.clearPaste}
                    </button>
                  )}
                </div>
              </div>
              <p className="muted" style={{ marginTop: 0 }}>
                {t.setup.pasteEnrollHint}
              </p>
              <textarea
                id="worker-paste-textarea"
                className="paste-textarea"
                rows={3}
                spellCheck={false}
                placeholder={t.setup.pasteEnrollPlaceholder}
                value={pasteInput}
                onChange={(e) => applyPastedCommand(e.target.value)}
                data-testid="worker-paste-input"
              />
            </div>

            {pasteErrors.length > 0 && (
              <div className="alert alert-danger" role="alert" data-testid="worker-paste-errors">
                <div>
                  {pasteErrors.map((err, idx) => (
                    <div key={`${err}-${idx}`}>{err}</div>
                  ))}
                </div>
              </div>
            )}

            {pasteWarnings.length > 0 && (
              <div className="alert alert-warn" data-testid="worker-paste-warnings">
                <div>
                  {pasteWarnings.map((warn, idx) => (
                    <div key={`${warn}-${idx}`}>{warn}</div>
                  ))}
                </div>
              </div>
            )}

            {/* High-Contrast Parsed Verification Card */}
            {hasParsedPreview && (
              <div className="verify-card" data-testid="worker-enroll-preview-card">
                <div className="verify-card-header">
                  <strong>{t.setup.previewCardTitle}</strong>
                </div>

                <div className="verify-row">
                  <span className="label">{t.setup.previewHubLabel}</span>
                  <code className="verify-value" data-testid="worker-preview-hub">
                    {workerHubUrl || "—"}
                  </code>
                </div>

                {showWorkerNonTsWarning && (
                  <div
                    className="alert alert-warn"
                    style={{ marginBottom: 0 }}
                    data-testid="worker-non-tailscale-warning"
                  >
                    {t.status.nonTailscaleWarning}
                  </div>
                )}

                <div className="verify-row">
                  <span className="label">{t.setup.previewFingerprintLabel}</span>
                  <div className="fp-segments" data-testid="worker-preview-fingerprint">
                    {fpSegments.length > 0 ? (
                      fpSegments.map((seg, i) => (
                        <code
                          key={`${seg}-${i}`}
                          className={i === 0 && seg.endsWith(":") ? "fp-prefix" : "fp-chunk"}
                        >
                          {seg}
                        </code>
                      ))
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </div>
                </div>

                <div className="verify-row">
                  <span className="label">{t.setup.previewTokenLabel}</span>
                  {pairingToken ? (
                    <span className="pill pill-ok" data-testid="worker-preview-token-status">
                      {t.setup.previewTokenDetected} · {tokenPreview}
                    </span>
                  ) : (
                    <span className="pill pill-warn" data-testid="worker-preview-token-status">
                      {t.setup.previewTokenMissing}
                    </span>
                  )}
                </div>

                {!tokenFromPaste && (
                  <label>
                    {t.setup.tokenLabel}
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={t.setup.previewTokenInlinePlaceholder}
                      value={manualTokenInput}
                      onChange={(e) => {
                        setManualTokenInput(e.target.value);
                        setPairingToken(e.target.value);
                      }}
                      data-testid="worker-inline-token-input"
                    />
                  </label>
                )}

                <label className="confirm-box" data-testid="worker-confirm-fp-label">
                  <input
                    type="checkbox"
                    checked={fingerprintConfirmed}
                    onChange={(e) => setFingerprintConfirmed(e.target.checked)}
                    data-testid="worker-confirm-fp-checkbox"
                  />
                  <span>{t.setup.confirmMatchCheckbox}</span>
                </label>
              </div>
            )}

            {/* Machine Name (auto-prefilled with local hostname) */}
            <label>
              {t.setup.machineNameLabel}
              <input
                type="text"
                placeholder={snapshot.hostname || "my-workstation"}
                value={machineName}
                onChange={(e) => setMachineName(e.target.value)}
                data-testid="worker-machine-name-input"
              />
            </label>

            {/* Allowed Workspace Roots Picker */}
            <div>
              <div className="label">{t.config.rootsTitle}</div>
              <p className="muted" style={{ marginTop: 2 }}>
                {t.config.rootsDesc}
              </p>
              <ul className="root-list" style={{ marginTop: 6, marginBottom: 6 }}>
                {allowedRoots.length === 0 ? (
                  <li className="muted">{t.config.noRoots}</li>
                ) : (
                  allowedRoots.map((r) => (
                    <li key={r} className="root-item">
                      <code>{r}</code>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setAllowedRoots(allowedRoots.filter((x) => x !== r))}
                      >
                        {t.config.remove}
                      </button>
                    </li>
                  ))
                )}
              </ul>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleAddFolder}
                data-testid="worker-add-folder-btn"
              >
                {t.config.addFolder}
              </button>
            </div>

            {isUnixHost && (
              <label className="checkbox-row" style={{ flexDirection: "row" }}>
                <input
                  type="checkbox"
                  checked={autoStartService}
                  onChange={(e) => setAutoStartService(e.target.checked)}
                  data-testid="worker-autostart-service-checkbox"
                />
                <span>{t.setup.autoStartServiceCheckbox}</span>
              </label>
            )}

            <div className="row-actions" style={{ marginTop: 4 }}>
              <button
                type="submit"
                className="btn btn-primary btn-hero"
                disabled={!canSubmitWorkerEnroll}
                data-testid="worker-one-click-enroll-btn"
              >
                {enrolling ? t.setup.enrollingBtn : t.setup.oneClickEnrollBtn}
              </button>
              {isUnixHost && snapshot.config.config_exists && !snapshot.service.installed && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={installingSvc}
                  onClick={() => void handleInstallAgentService()}
                  data-testid="install-agent-service-btn"
                >
                  {t.wizard.installAgentServiceBtn}
                </button>
              )}
            </div>

            {/* Collapsible Advanced / Manual Individual Fields (two-way synced) */}
            <details className="advanced-details" data-testid="worker-manual-advanced">
              <summary>{t.setup.manualAdvancedSummary}</summary>
              <div className="form-grid" style={{ marginTop: 10 }}>
                {snapshot.tailscale.peers.length > 0 && (
                  <div style={{ marginBottom: 4 }}>
                    <div className="label">{t.setup.peersTitle}</div>
                    <ul className="peer-list" style={{ marginTop: 6 }}>
                      {snapshot.tailscale.peers.map((peer) => (
                        <li key={peer.id || peer.dns_name} className="peer-item">
                          <div>
                            <strong>{peer.host_name}</strong> <code>{peer.dns_name}</code>{" "}
                            <span className={`pill ${peer.online ? "pill-ok" : "pill-neutral"}`}>
                              {peer.online ? t.status.online : t.status.offline}
                            </span>
                          </div>
                          {peer.dns_name && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => {
                                setWorkerHubUrl(`https://${peer.dns_name}`);
                                setFingerprintConfirmed(false);
                              }}
                            >
                              {t.setup.usePeerAsHub}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <label>
                  {t.setup.hubUrlLabel}
                  <input
                    type="url"
                    placeholder="https://hydra-mac.tail1234.ts.net"
                    value={workerHubUrl}
                    onChange={(e) => {
                      setWorkerHubUrl(e.target.value);
                      setFingerprintConfirmed(false);
                    }}
                    data-testid="worker-manual-hub-input"
                  />
                </label>
                <label>
                  {t.setup.ownerFpLabel}
                  <input
                    type="text"
                    placeholder="ed25519:..."
                    value={ownerFp}
                    onChange={(e) => {
                      setOwnerFp(e.target.value);
                      setFingerprintConfirmed(false);
                    }}
                    data-testid="worker-manual-fp-input"
                  />
                </label>
                <label>
                  {t.setup.tokenLabel}
                  <input
                    type="password"
                    autoComplete="off"
                    placeholder={pairingToken ? `${tokenPreview} (${t.setup.previewTokenDetected})` : ""}
                    value={manualTokenInput}
                    onChange={(e) => {
                      setManualTokenInput(e.target.value);
                      setPairingToken(e.target.value);
                      setTokenFromPaste(false);
                    }}
                    data-testid="worker-manual-token-input"
                  />
                </label>
                <label>
                  {t.setup.hubTransportLabel}
                  <select
                    value={hubTransport}
                    onChange={(e) => {
                      const next = e.target.value;
                      setHubTransport(next);
                      if (next !== "proxy") setHubProxy("");
                      if (next !== "tailscale_uds") setTailscaleSocket("");
                    }}
                    data-testid="worker-manual-transport-select"
                  >
                    <option value="">direct (default)</option>
                    <option value="direct">direct</option>
                    <option value="proxy">proxy</option>
                    {snapshot.platform === "linux" && (
                      <option value="tailscale_uds">tailscale_uds</option>
                    )}
                  </select>
                </label>
                {hubTransport === "proxy" && (
                  <label>
                    {t.setup.hubProxyLabel}
                    <input
                      type="text"
                      placeholder="http://127.0.0.1:7890"
                      value={hubProxy}
                      onChange={(e) => setHubProxy(e.target.value)}
                      data-testid="worker-manual-proxy-input"
                    />
                  </label>
                )}
              </div>
            </details>
          </form>
        </div>
      </section>
    );
  }

  // Hub setup branch (strictly zero Hub credential inputs in WebView!)
  const missingHubBins = !hubBin.installed || !hydraBin.installed;
  return (
    <section className="card" data-testid="hub-setup-card">
      <div className="update-row">
        <h2>{t.wizard.hubTitle}</h2>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setBranch("choose")}
        >
          {t.back}
        </button>
      </div>

      <div className="alert alert-warn">{t.wizard.hubExclusiveNotice}</div>
      {snapshot.hub_db.is_laptop && (
        <div className="alert alert-warn">{t.setup.laptopWarning}</div>
      )}

      <div className="step-block">
        <h3>{t.wizard.hubStep1Title}</h3>
        <p className="muted">{t.wizard.hubStep1Desc}</p>
        <div className="cmd-box">
          <div className="cmd-row" style={{ marginBottom: 6 }}>
            <code>{t.wizard.tailscaleDownloadUrl}</code>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void copyText("ts-dl", t.wizard.tailscaleDownloadUrl)}
            >
              {copiedKey === "ts-dl" ? t.copied : t.copy}
            </button>
          </div>
          <div className="cmd-row">
            <code>{t.wizard.tailscaleDnsUrl}</code>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void copyText("ts-dns", t.wizard.tailscaleDnsUrl)}
            >
              {copiedKey === "ts-dns" ? t.copied : t.copy}
            </button>
          </div>
        </div>
        <ul className="check-list">
          <li>
            <span>{t.status.tailscale}</span>
            <span className={`pill ${snapshot.tailscale.logged_in ? "pill-ok" : "pill-warn"}`}>
              {snapshot.tailscale.logged_in ? t.status.loggedIn : t.status.loggedOut}
            </span>
          </li>
          <li>
            <span>
              {t.status.magicDns} / {t.status.httpsCert}
            </span>
            <span
              className={`pill ${
                snapshot.tailscale.magic_dns_enabled && snapshot.tailscale.https_enabled
                  ? "pill-ok"
                  : "pill-warn"
              }`}
            >
              {snapshot.tailscale.magic_dns_enabled && snapshot.tailscale.https_enabled
                ? t.status.enabled
                : t.status.disabled}
            </span>
          </li>
        </ul>
      </div>

      <div className="step-block">
        <h3>{t.wizard.hubStep2Title}</h3>
        <ul className="check-list">
          <li>
            <code>hub</code>
            <span className={`pill ${hubBin.installed ? "pill-ok" : "pill-warn"}`}>
              {hubBin.installed ? t.status.installed : t.status.missing}
            </span>
          </li>
          <li>
            <code>hydra</code>
            <span className={`pill ${hydraBin.installed ? "pill-ok" : "pill-warn"}`}>
              {hydraBin.installed ? t.status.installed : t.status.missing}
            </span>
          </li>
        </ul>
        {missingHubBins && (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={installingBins}
              onClick={() => void handleInstallBinaries(["hub", "agent"])}
              data-testid="install-hub-bins-btn"
            >
              {installingBins ? t.wizard.installingBinaries : t.wizard.installHubBinaries}
            </button>
            {renderNetworkOptions()}
          </div>
        )}
      </div>

      <div className="step-block">
        <h3>{t.wizard.hubStep3Title}</h3>
        <p className="muted">{t.wizard.hubStep3Desc}</p>
        {snapshot.hub_db.initialized ? (
          <div className="alert alert-ok">
            {t.setup.hubDbReady} <code>{snapshot.hub_db.path}</code>
          </div>
        ) : (
          <div className="cmd-box">
            <p className="muted">{t.setup.hubDbNotReady}</p>
            <div className="cmd-row">
              <code data-testid="hub-init-terminal-cmd">{t.wizard.hubInitCommand}</code>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void copyText("hub-init", t.wizard.hubInitCommand)}
              >
                {copiedKey === "hub-init" ? t.copied : t.copy}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="step-block">
        <h3>{t.wizard.hubStep4Title}</h3>
        <form className="form-grid" onSubmit={handleConfigureServeAndHubService}>
          <label>
            {t.wizard.hubPublicUrlLabel}
            <input
              type="url"
              required
              placeholder="https://mac-mini.tail1234.ts.net"
              value={hubPublicUrl}
              onChange={(e) => setHubPublicUrl(e.target.value)}
            />
          </label>
          <div className="form-row">
            <label>
              {t.setup.servePortLabel}
              <input
                type="text"
                value={servePort}
                onChange={(e) => setServePort(e.target.value)}
              />
            </label>
            <label>
              {t.wizard.hubAddrLabel}
              <input
                type="text"
                value={hubAddr}
                onChange={(e) => {
                  setHubAddr(e.target.value);
                  setServeTarget(`http://${e.target.value}`);
                }}
              />
            </label>
          </div>
          <label>
            {t.wizard.hubAllowedUsersLabel}
            <input
              type="text"
              placeholder="alice@example.com"
              value={hubAllowedUsers}
              onChange={(e) => setHubAllowedUsers(e.target.value)}
            />
          </label>
          <div className="row-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={installingSvc}
              data-testid="install-hub-service-btn"
            >
              {t.wizard.installHubServiceBtn}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
