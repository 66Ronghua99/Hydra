import React, { useState } from "react";
import type { DesktopMessages } from "../../i18n/en";
import { getBinaryCheck } from "../../utils/companionHelpers";
import {
  configureTailscaleServe,
  installHubService,
  openTailscaleGuideUrl,
  startEmbeddedHub,
  type EnvironmentSnapshot,
} from "../../utils/tauriApi";
import type { WizardBranch } from "../../utils/wizardOrchestration";
import { HubInitModal } from "../HubInitModal";

export interface WizardHubBranchProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  isManaged: boolean;
  installingBins: boolean;
  onInstallBinaries: (components: Array<"agent" | "hub">) => Promise<void>;
  renderNetworkOptions: () => React.ReactNode;
  onSelectBranch: (next: WizardBranch) => void;
  onNotifyBranchLock?: (branch: WizardBranch) => void;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WizardHubBranch({
  snapshot,
  t,
  isManaged,
  installingBins,
  onInstallBinaries,
  renderNetworkOptions,
  onSelectBranch,
  onNotifyBranchLock,
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WizardHubBranchProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hubInitModalOpen, setHubInitModalOpen] = useState(false);
  const [serveAuthUrl, setServeAuthUrl] = useState(snapshot.tailscale.serve_auth_url || "");
  const [hubStartedPromptWorker, setHubStartedPromptWorker] = useState(false);
  const [servePort, setServePort] = useState("443");
  const [serveTarget, setServeTarget] = useState("http://127.0.0.1:8080");
  const [hubPublicUrl, setHubPublicUrl] = useState(() => {
    const selfDns = snapshot.tailscale.self_node?.dns_name;
    return selfDns ? `https://${selfDns}` : "";
  });
  const [hubAddr, setHubAddr] = useState("127.0.0.1:8080");
  const [hubAllowedUsers, setHubAllowedUsers] = useState("");
  const [installingSvc, setInstallingSvc] = useState(false);

  const hubBin = getBinaryCheck(snapshot, "hub");
  const hydraBin = getBinaryCheck(snapshot, "hydra");

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard may be unavailable in headless tests
    }
  };

  const handleOpenGuideUrl = async (url: string) => {
    try {
      await openTailscaleGuideUrl(url);
    } catch (err) {
      onBanner("error", String(err));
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
      const tsRes = await configureTailscaleServe(portNum, serveTarget);
      if (tsRes.serve_auth_url) {
        setServeAuthUrl(tsRes.serve_auth_url);
        onBanner("error", t.wizard.serveAuthRequired);
        return;
      }
      setServeAuthUrl("");
      if (isManaged) {
        await startEmbeddedHub({
          publicUrl: hubPublicUrl,
          addr: hubAddr,
          allowedUsers: hubAllowedUsers.trim() || undefined,
        });
        await onRefresh();
        onBanner("ok", `${t.dashboard.hubActionDone} start`);
        if (!snapshot.config.config_exists) {
          setHubStartedPromptWorker(true);
          return;
        }
        onReturnToDashboard();
        return;
      }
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

  const missingHubBins = !isManaged && (!hubBin.installed || !hydraBin.installed);
  const tsDownloadUrl = isManaged
    ? t.wizard.tailscaleWindowsDownloadUrl
    : t.wizard.tailscaleDownloadUrl;
  const effectiveServeAuthUrl = serveAuthUrl || snapshot.tailscale.serve_auth_url || "";
  const showAlsoWorkerCta =
    isManaged &&
    snapshot.hub_db.initialized &&
    !snapshot.config.config_exists &&
    (hubStartedPromptWorker || snapshot.hub_managed?.state === "running");

  return (
    <section className="card" data-testid="hub-setup-card">
      <div className="update-row">
        <h2>{t.wizard.hubTitle}</h2>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onSelectBranch("choose")}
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
            <code>{tsDownloadUrl}</code>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleOpenGuideUrl(tsDownloadUrl)}
              >
                {t.wizard.openLink}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void copyText("ts-dl", tsDownloadUrl)}
              >
                {copiedKey === "ts-dl" ? t.copied : t.copy}
              </button>
            </div>
          </div>
          <div className="cmd-row">
            <code>{t.wizard.tailscaleDnsUrl}</code>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleOpenGuideUrl(t.wizard.tailscaleDnsUrl)}
              >
                {t.wizard.openLink}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void copyText("ts-dns", t.wizard.tailscaleDnsUrl)}
              >
                {copiedKey === "ts-dns" ? t.copied : t.copy}
              </button>
            </div>
          </div>
        </div>
        {effectiveServeAuthUrl && (
          <div className="alert alert-warn" data-testid="tailscale-serve-auth-banner">
            <div>
              <div>{t.wizard.serveAuthRequired}</div>
              <div className="cmd-row" style={{ marginTop: 6 }}>
                <code>{effectiveServeAuthUrl}</code>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleOpenGuideUrl(effectiveServeAuthUrl)}
                    data-testid="open-serve-auth-url-btn"
                  >
                    {t.wizard.openLink}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void copyText("ts-serve-auth", effectiveServeAuthUrl)}
                  >
                    {copiedKey === "ts-serve-auth" ? t.copied : t.copy}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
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

      {!isManaged && (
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
                onClick={() => void onInstallBinaries(["hub", "agent"])}
                data-testid="install-hub-bins-btn"
              >
                {installingBins ? t.wizard.installingBinaries : t.wizard.installHubBinaries}
              </button>
              {renderNetworkOptions()}
            </div>
          )}
        </div>
      )}

      <div className="step-block">
        <h3>
          {isManaged || hubBin.installed || snapshot.bundled_binaries_available
            ? t.wizard.hubStep3TitleManaged
            : t.wizard.hubStep3Title}
        </h3>
        <p className="muted">
          {isManaged || hubBin.installed || snapshot.bundled_binaries_available
            ? t.wizard.hubStep3DescManaged
            : t.wizard.hubStep3Desc}
        </p>
        {snapshot.hub_db.initialized ? (
          <div className="alert alert-ok">
            {t.setup.hubDbReady} <code>{snapshot.hub_db.path}</code>
          </div>
        ) : isManaged || hubBin.installed || snapshot.bundled_binaries_available ? (
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setHubInitModalOpen(true)}
              data-testid="open-hub-init-modal-btn"
            >
              {t.wizard.hubInitOpenBtn}
            </button>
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
        <h3>{isManaged ? t.wizard.hubStep4TitleManaged : t.wizard.hubStep4Title}</h3>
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
              data-testid={isManaged ? "start-embedded-hub-btn" : "install-hub-service-btn"}
            >
              {isManaged ? t.wizard.startEmbeddedHubBtn : t.wizard.installHubServiceBtn}
            </button>
          </div>
        </form>
      </div>

      {showAlsoWorkerCta && (
        <div className="verify-card" style={{ marginTop: 12 }} data-testid="hub-also-add-worker-card">
          <strong>{t.wizard.embeddedHubAlsoWorkerTitle}</strong>
          <p className="muted" style={{ margin: 0 }}>
            {t.wizard.embeddedHubAlsoWorkerDesc}
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onSelectBranch("worker")}
              data-testid="hub-also-add-worker-btn"
            >
              {t.wizard.embeddedHubAlsoWorkerBtn}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onReturnToDashboard}
            >
              {t.backToDashboard}
            </button>
          </div>
        </div>
      )}

      {hubInitModalOpen && (
        <HubInitModal
          open={hubInitModalOpen}
          t={t}
          onClose={() => setHubInitModalOpen(false)}
          onInitialized={async () => {
            onNotifyBranchLock?.("hub");
            setHubInitModalOpen(false);
            await onRefresh();
          }}
        />
      )}
    </section>
  );
}
