import React, { useState } from "react";
import type { DesktopMessages } from "../../i18n/en";
import { getBinaryCheck } from "../../utils/companionHelpers";
import {
  isForbiddenWorkspaceRoot,
  parseEnrollCommand,
  redactPairingToken,
} from "../../utils/enrollParser";
import {
  installAgentService,
  pickWorkspaceDirectory,
  type EnvironmentSnapshot,
} from "../../utils/tauriApi";
import { runOneClickWorkerEnroll, type WizardBranch } from "../../utils/wizardOrchestration";
import { WorkerPasteVerifyCard } from "./WorkerPasteVerifyCard";

export interface WizardWorkerBranchProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  isManaged: boolean;
  initialWorkerPaste?: string;
  installingBins: boolean;
  onInstallBinaries: (components: Array<"agent" | "hub">) => Promise<void>;
  renderNetworkOptions: () => React.ReactNode;
  onSelectBranch: (next: WizardBranch) => void;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WizardWorkerBranch({
  snapshot,
  t,
  isManaged,
  initialWorkerPaste = "",
  installingBins,
  onInstallBinaries,
  renderNetworkOptions,
  onSelectBranch,
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WizardWorkerBranchProps) {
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
    isManaged || snapshot.platform === "macos" || snapshot.platform === "linux"
  );
  const [enrolling, setEnrolling] = useState(false);
  const [installingSvc, setInstallingSvc] = useState(false);

  const agentBin = getBinaryCheck(snapshot, "agent-server");
  const hydraBin = getBinaryCheck(snapshot, "hydra");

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
        autoStartService: isManaged || autoStartService,
        managedMode: isManaged,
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

  const missingAgentBins = !isManaged && (!agentBin.installed || !hydraBin.installed);
  const hasParsedPreview = Boolean(workerHubUrl.trim() || ownerFp.trim() || pairingToken.trim());
  const tokenPreview = redactPairingToken(pairingToken);
  const isUnixHost = !isManaged && (snapshot.platform === "macos" || snapshot.platform === "linux");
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
          onClick={() => onSelectBranch("choose")}
        >
          {t.back}
        </button>
      </div>

      <div className="step-block">
        <h3>{t.wizard.workerStep1Title}</h3>
        <ul className="check-list">
          <li>
            <span>{t.status.tailscale}</span>
            <span className={`pill ${snapshot.tailscale.logged_in ? "pill-ok" : "pill-warn"}`}>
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
              {agentBin.installed
                ? isManaged
                  ? t.wizard.embeddedReadyBadge
                  : t.status.installed
                : t.status.missing}
            </span>
          </li>
          {!isManaged && (
            <li>
              <code>hydra</code>
              <span className={`pill ${hydraBin.installed ? "pill-ok" : "pill-warn"}`}>
                {hydraBin.installed ? t.status.installed : t.status.missing}
              </span>
            </li>
          )}
        </ul>
        {missingAgentBins && (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={installingBins}
              onClick={() => void onInstallBinaries(["agent"])}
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

          {hasParsedPreview && (
            <WorkerPasteVerifyCard
              t={t}
              workerHubUrl={workerHubUrl}
              ownerFp={ownerFp}
              pairingToken={pairingToken}
              tokenFromPaste={tokenFromPaste}
              manualTokenInput={manualTokenInput}
              fingerprintConfirmed={fingerprintConfirmed}
              onManualTokenChange={(val) => {
                setManualTokenInput(val);
                setPairingToken(val);
              }}
              onFingerprintConfirmedChange={setFingerprintConfirmed}
            />
          )}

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
