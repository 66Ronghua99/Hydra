import React, { useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  getBinaryCheck,
  isNonTailscaleRemoteUrl,
  redactProxyUrlForDisplay,
} from "../utils/companionHelpers";
import {
  configureTailscaleServe,
  enrollDesktopWorker,
  installAgentService,
  installHubService,
  installHydraBinaries,
  openHydraWorkbench,
  pickWorkspaceDirectory,
  setPinnedHubUrl,
  type CompanionUpdateChannel,
  type EnvironmentSnapshot,
} from "../utils/tauriApi";

export type WizardBranch = "choose" | "launcher" | "worker" | "hub";

export interface WelcomeWizardProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  canReturnToDashboard: boolean;
  initialBranch?: WizardBranch;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WelcomeWizard({
  snapshot,
  t,
  canReturnToDashboard,
  initialBranch = "choose",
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

  // Worker setup state
  const [workerHubUrl, setWorkerHubUrl] = useState(snapshot.config.hub_url || "");
  const [ownerFp, setOwnerFp] = useState(snapshot.config.owner_pubkey || "");
  const [confirmOwnerFp, setConfirmOwnerFp] = useState("");
  const [pairingToken, setPairingToken] = useState("");
  const [machineName, setMachineName] = useState(snapshot.config.machine_name || "");
  const [allowedRoots, setAllowedRoots] = useState<string[]>(snapshot.config.allowed_roots || []);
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

  const handleAddFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (picked.trim() === "/") {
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
    if (ownerFp.trim().toLowerCase() !== confirmOwnerFp.trim().toLowerCase()) {
      onBanner("error", t.setup.fpMismatchError);
      return;
    }
    if (allowedRoots.length === 0) {
      onBanner("error", t.setup.missingRootsError);
      return;
    }
    const tok = pairingToken;
    setPairingToken("");
    setEnrolling(true);
    try {
      const res = await enrollDesktopWorker({
        hub_url: workerHubUrl,
        owner_pubkey: ownerFp,
        confirmed_owner_pubkey: confirmOwnerFp,
        pairing_token: tok,
        machine_name: machineName,
        allowed_roots: allowedRoots,
      });
      onBanner("ok", res.message);
      await onRefresh();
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
          {snapshot.tailscale.peers.length > 0 && (
            <div style={{ marginBottom: 8 }}>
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
                        onClick={() => setWorkerHubUrl(`https://${peer.dns_name}`)}
                      >
                        {t.setup.usePeerAsHub}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <form className="form-grid" onSubmit={handleEnrollWorker}>
            <label>
              {t.setup.hubUrlLabel}
              <input
                type="url"
                required
                placeholder="https://hydra-mac.tail1234.ts.net"
                value={workerHubUrl}
                onChange={(e) => setWorkerHubUrl(e.target.value)}
              />
            </label>
            <label>
              {t.setup.ownerFpLabel}
              <input
                type="text"
                required
                placeholder="ed25519:..."
                value={ownerFp}
                onChange={(e) => setOwnerFp(e.target.value)}
              />
            </label>
            <label>
              {t.setup.confirmFpLabel}
              <input
                type="text"
                required
                placeholder="ed25519:..."
                value={confirmOwnerFp}
                onChange={(e) => setConfirmOwnerFp(e.target.value)}
              />
            </label>
            <label>
              {t.setup.tokenLabel}
              <input
                type="password"
                required
                autoComplete="off"
                value={pairingToken}
                onChange={(e) => setPairingToken(e.target.value)}
              />
            </label>
            <label>
              {t.setup.machineNameLabel}
              <input
                type="text"
                placeholder="my-macbook"
                value={machineName}
                onChange={(e) => setMachineName(e.target.value)}
              />
            </label>

            <div>
              <div className="label">{t.config.rootsTitle}</div>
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
              <button type="button" className="btn btn-secondary" onClick={handleAddFolder}>
                {t.config.addFolder}
              </button>
            </div>

            <div className="row-actions">
              <button type="submit" className="btn btn-primary" disabled={enrolling}>
                {t.setup.enrollButton}
              </button>
            </div>
          </form>
        </div>

        <div className="step-block">
          <h3>{t.wizard.workerStep3Title}</h3>
          <p className="muted">{t.wizard.workerStep3Desc}</p>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={installingSvc}
            onClick={() => void handleInstallAgentService()}
            data-testid="install-agent-service-btn"
          >
            {t.wizard.installAgentServiceBtn}
          </button>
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
