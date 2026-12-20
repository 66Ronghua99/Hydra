import React, { useCallback, useEffect, useState } from "react";
import { HubQrCard } from "./components/HubQrCard";
import { detectDefaultLocale, getMessages, type Locale } from "./i18n";
import {
  configureTailscaleServe,
  enrollDesktopWorker,
  getEnvironmentSnapshot,
  getSkillsStatus,
  listenCompanionEvent,
  manageUserService,
  openHydraWorkbench,
  openLogsFolder,
  pickWorkspaceDirectory,
  syncSkills,
  toggleMachineMode,
  updateAgentConfig,
  type EnvironmentSnapshot,
} from "./utils/tauriApi";

export type CompanionTab = "overview" | "setup" | "config" | "mobile";

const ALL_CLIS = ["agy", "codex", "omp", "kimi-code"] as const;

export interface CompanionAppProps {
  initialSnapshot?: EnvironmentSnapshot | null;
  initialLocale?: Locale;
  initialTab?: CompanionTab;
}

export function App({
  initialSnapshot = null,
  initialLocale,
  initialTab = "overview",
}: CompanionAppProps) {
  const [locale, setLocale] = useState<Locale>(initialLocale ?? detectDefaultLocale());
  const [activeTab, setActiveTab] = useState<CompanionTab>(initialTab);
  const [snapshot, setSnapshot] = useState<EnvironmentSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [banner, setBanner] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [copiedHubCmd, setCopiedHubCmd] = useState(false);

  // Tailscale serve form state
  const [servePort, setServePort] = useState("443");
  const [serveTarget, setServeTarget] = useState("http://127.0.0.1:8080");

  // Worker pairing form state (token cleared immediately after IPC)
  const [workerHubUrl, setWorkerHubUrl] = useState("");
  const [ownerFp, setOwnerFp] = useState("");
  const [confirmOwnerFp, setConfirmOwnerFp] = useState("");
  const [pairingToken, setPairingToken] = useState("");
  const [machineName, setMachineName] = useState("");

  // Editable config state
  const [allowedRoots, setAllowedRoots] = useState<string[]>(
    initialSnapshot?.config.allowed_roots ?? []
  );
  const [enabledClis, setEnabledClis] = useState<string[]>(
    initialSnapshot?.config.enabled_clis ?? []
  );
  const [mode, setMode] = useState<"control" | "readonly">(
    initialSnapshot?.config.mode === "control" ? "control" : "readonly"
  );
  const [skillsOutput, setSkillsOutput] = useState("");

  const t = getMessages(locale);

  const syncFromSnapshot = useCallback((snap: EnvironmentSnapshot) => {
    setSnapshot(snap);
    setAllowedRoots(snap.config.allowed_roots);
    setEnabledClis(snap.config.enabled_clis);
    setMode(snap.config.mode === "control" ? "control" : "readonly");
    if (snap.config.machine_name) {
      setMachineName((prev) => prev || snap.config.machine_name);
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const snap = await getEnvironmentSnapshot();
      syncFromSnapshot(snap);
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    } finally {
      setLoading(false);
    }
  }, [syncFromSnapshot]);

  useEffect(() => {
    if (initialSnapshot !== null) return;
    void refresh();
  }, [initialSnapshot, refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    void listenCompanionEvent<string>("hydra://navigate", (tab) => {
      if (!active) return;
      if (tab === "overview" || tab === "setup" || tab === "config" || tab === "mobile") {
        setActiveTab(tab);
      }
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    }).catch(() => {});

    void listenCompanionEvent<void>("hydra://refresh", () => {
      if (active) void refresh();
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    }).catch(() => {});

    return () => {
      active = false;
      for (const fn of unlisteners) fn();
    };
  }, [refresh]);

  const handleOpenWorkbench = async () => {
    const pinned = snapshot?.pinned_workbench_url ?? "";
    if (!pinned) {
      setBanner({ kind: "error", text: t.status.noPinnedHub });
      setActiveTab("setup");
      return;
    }
    try {
      await openHydraWorkbench(pinned);
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleToggleMode = async () => {
    try {
      const updated = await toggleMachineMode();
      setMode(updated.mode === "control" ? "control" : "readonly");
      await refresh();
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleServiceAction = async (action: "start" | "stop" | "restart") => {
    try {
      await manageUserService(action);
      await refresh();
      setBanner({ kind: "ok", text: `Service ${action} completed.` });
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleCopyHubInit = async () => {
    try {
      await navigator.clipboard.writeText(t.setup.hubInitCommand);
      setCopiedHubCmd(true);
      setTimeout(() => setCopiedHubCmd(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleConfigureServe = async (e: React.FormEvent) => {
    e.preventDefault();
    const portNum = Number.parseInt(servePort, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setBanner({ kind: "error", text: "Invalid HTTPS port (1..65535)." });
      return;
    }
    try {
      await configureTailscaleServe(portNum, serveTarget);
      await refresh();
      setBanner({ kind: "ok", text: "tailscale serve configured (Funnel disabled)." });
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleEnrollWorker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (ownerFp.trim().toLowerCase() !== confirmOwnerFp.trim().toLowerCase()) {
      setBanner({ kind: "error", text: t.setup.fpMismatchError });
      return;
    }
    if (allowedRoots.length === 0) {
      setBanner({ kind: "error", text: t.setup.missingRootsError });
      setActiveTab("config");
      return;
    }
    const tokenToSend = pairingToken;
    setPairingToken("");
    try {
      const res = await enrollDesktopWorker({
        hub_url: workerHubUrl,
        owner_pubkey: ownerFp,
        confirmed_owner_pubkey: confirmOwnerFp,
        pairing_token: tokenToSend,
        machine_name: machineName,
        allowed_roots: allowedRoots,
      });
      setBanner({ kind: "ok", text: res.message });
      await refresh();
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleAddFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (picked.trim() === "/") {
        setBanner({ kind: "error", text: t.config.rootSlashWarning });
        return;
      }
      if (!allowedRoots.includes(picked)) {
        setAllowedRoots([...allowedRoots, picked]);
      }
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleToggleCli = (cliId: string) => {
    setEnabledClis((prev) =>
      prev.includes(cliId) ? prev.filter((id) => id !== cliId) : [...prev, cliId]
    );
  };

  const handleSaveConfig = async () => {
    try {
      const updated = await updateAgentConfig({
        mode,
        allowed_roots: allowedRoots,
        enabled_clis: enabledClis,
      });
      setAllowedRoots(updated.allowed_roots);
      setEnabledClis(updated.enabled_clis);
      setMode(updated.mode === "control" ? "control" : "readonly");
      setBanner({ kind: "ok", text: t.config.savedNotice });
      await refresh();
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleSkills = async (sync: boolean) => {
    try {
      const res = sync ? await syncSkills() : await getSkillsStatus();
      setSkillsOutput(res.message);
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const handleOpenLogs = async () => {
    try {
      await openLogsFolder();
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
    }
  };

  const pinnedUrl = snapshot?.pinned_workbench_url ?? "";

  return (
    <div className="shell">
      <header className="topbar">
        <div>
          <h1>{t.appTitle}</h1>
          <p className="subtitle">{t.appSubtitle}</p>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleOpenWorkbench}
            data-testid="open-workbench-btn"
          >
            {t.openWorkbench}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setLocale((l) => (l === "en" ? "zh-CN" : "en"))}
          >
            {t.langToggle}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => void refresh()}>
            {t.refresh}
          </button>
        </div>
      </header>

      {snapshot?.tailscale.funnel_enabled && (
        <div className="alert alert-danger" role="alert">
          {t.status.funnelWarning}
        </div>
      )}

      {banner && (
        <div
          className={`alert ${banner.kind === "error" ? "alert-danger" : "alert-ok"}`}
          role="status"
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="btn-dismiss"
            onClick={() => setBanner(null)}
            aria-label="dismiss"
          >
            ×
          </button>
        </div>
      )}

      <nav className="tabs" role="tablist">
        {(["overview", "setup", "config", "mobile"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            className={`tab ${activeTab === tab ? "tab-active" : ""}`}
            onClick={() => setActiveTab(tab)}
          >
            {t.tabs[tab]}
          </button>
        ))}
      </nav>

      <main className="content">
        {loading && !snapshot ? (
          <section className="card">
            <p className="muted">Loading local status...</p>
          </section>
        ) : activeTab === "overview" && snapshot ? (
          <>
            <section className="grid-cards">
              <div className="stat-card">
                <span className="label">{t.status.tailscale}</span>
                <strong>
                  {snapshot.tailscale.logged_in
                    ? t.status.loggedIn
                    : snapshot.tailscale.installed
                      ? t.status.loggedOut
                      : t.status.missing}
                </strong>
                <span className="muted">
                  {t.status.magicDns}:{" "}
                  {snapshot.tailscale.magic_dns_enabled ? t.status.enabled : t.status.disabled} ·{" "}
                  {t.status.httpsCert}:{" "}
                  {snapshot.tailscale.https_enabled ? t.status.enabled : t.status.disabled}
                </span>
              </div>

              <div className="stat-card">
                <span className="label">{t.status.hubDb}</span>
                <strong>
                  {snapshot.hub_db.initialized ? t.status.initialized : t.status.uninitialized}
                </strong>
                <span className="muted">{snapshot.hub_db.path}</span>
              </div>

              <div className="stat-card">
                <span className="label">{t.status.agentService}</span>
                <strong>
                  {snapshot.service.running ? t.status.running : t.status.stopped}
                </strong>
                <span className="muted">{snapshot.service.detail}</span>
              </div>

              <div className="stat-card">
                <span className="label">{t.status.machineMode}</span>
                <strong>
                  {snapshot.config.mode === "control" ? t.status.control : t.status.readonly}
                </strong>
                <span className="muted">
                  {pinnedUrl || t.status.noPinnedHub}
                </span>
              </div>
            </section>

            <section className="card">
              <h2>{t.overview.quickActions}</h2>
              <div className="row-actions">
                <button type="button" className="btn btn-secondary" onClick={handleToggleMode}>
                  {t.overview.toggleMode}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleServiceAction("start")}
                >
                  {t.overview.startService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleServiceAction("restart")}
                >
                  {t.overview.restartService}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleServiceAction("stop")}
                >
                  {t.overview.stopService}
                </button>
                <button type="button" className="btn btn-secondary" onClick={handleOpenLogs}>
                  {t.openLogs}
                </button>
              </div>
            </section>

            <section className="card">
              <h2>{t.overview.envHealth}</h2>
              <div className="health-grid">
                <div>
                  <h3>{t.overview.hydraBinaries}</h3>
                  <ul className="check-list">
                    {snapshot.hydra_binaries.map((b) => (
                      <li key={b.id}>
                        <span className={`pill ${b.installed ? "pill-ok" : "pill-warn"}`}>
                          {b.installed ? t.status.installed : t.status.missing}
                        </span>
                        <code>{b.id}</code>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <h3>{t.overview.codingClis}</h3>
                  <ul className="check-list">
                    {snapshot.coding_clis.map((b) => (
                      <li key={b.id}>
                        <span className={`pill ${b.installed ? "pill-ok" : "pill-warn"}`}>
                          {b.installed ? t.status.installed : t.status.missing}
                        </span>
                        <code>{b.id}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>
          </>
        ) : activeTab === "setup" && snapshot ? (
          <>
            <section className="card" data-testid="hub-setup-card">
              <h2>{t.setup.hubTitle}</h2>
              <p className="muted">{t.setup.hubDesc}</p>
              {snapshot.hub_db.is_laptop && (
                <div className="alert alert-warn">{t.setup.laptopWarning}</div>
              )}
              {snapshot.hub_db.initialized ? (
                <p className="muted">
                  {t.setup.hubDbReady} <code>{snapshot.hub_db.path}</code>
                </p>
              ) : (
                <div className="cmd-box">
                  <p>{t.setup.hubDbNotReady}</p>
                  <div className="cmd-row">
                    <code data-testid="hub-init-terminal-cmd">{t.setup.hubInitCommand}</code>
                    <button type="button" className="btn btn-secondary" onClick={handleCopyHubInit}>
                      {copiedHubCmd ? t.copied : t.copy}
                    </button>
                  </div>
                </div>
              )}

              <form className="form-grid" onSubmit={handleConfigureServe}>
                <h3>{t.setup.serveTitle}</h3>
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
                    {t.setup.serveTargetLabel}
                    <input
                      type="text"
                      value={serveTarget}
                      onChange={(e) => setServeTarget(e.target.value)}
                    />
                  </label>
                </div>
                <button type="submit" className="btn btn-secondary">
                  {t.setup.configureServe}
                </button>
              </form>
            </section>

            <section className="card" data-testid="worker-enroll-card">
              <h2>{t.setup.workerTitle}</h2>
              <p className="muted">{t.setup.workerDesc}</p>

              <h3>{t.setup.peersTitle}</h3>
              {snapshot.tailscale.peers.length === 0 ? (
                <p className="muted">{t.setup.noPeers}</p>
              ) : (
                <ul className="peer-list">
                  {snapshot.tailscale.peers.map((peer) => (
                    <li key={peer.id || peer.dns_name} className="peer-item">
                      <div>
                        <strong>{peer.host_name}</strong>{" "}
                        <code>{peer.dns_name}</code>{" "}
                        <span className={`pill ${peer.online ? "pill-ok" : "pill-warn"}`}>
                          {peer.online ? "online" : "offline"}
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
                <button type="submit" className="btn btn-primary">
                  {t.setup.enrollButton}
                </button>
              </form>
            </section>
          </>
        ) : activeTab === "config" && snapshot ? (
          <>
            <section className="card">
              <h2>{t.config.rootsTitle}</h2>
              <p className="muted">{t.config.rootsDesc}</p>
              {snapshot.config.has_unrestricted_root && (
                <div className="alert alert-danger">{t.config.rootSlashWarning}</div>
              )}
              <ul className="root-list">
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
              <div className="row-actions">
                <button type="button" className="btn btn-secondary" onClick={handleAddFolder}>
                  {t.config.addFolder}
                </button>
              </div>
            </section>

            <section className="card">
              <h2>{t.config.clisTitle}</h2>
              <p className="muted">{t.config.clisDesc}</p>
              <div className="cli-checks">
                {ALL_CLIS.map((cli) => (
                  <label key={cli} className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={enabledClis.includes(cli)}
                      onChange={() => handleToggleCli(cli)}
                    />
                    <code>{cli}</code>
                  </label>
                ))}
              </div>

              <h3>{t.config.modeTitle}</h3>
              <p className="muted">{t.config.modeDesc}</p>
              <div className="row-actions">
                <button
                  type="button"
                  className={`btn ${mode === "control" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setMode("control")}
                >
                  {t.status.control}
                </button>
                <button
                  type="button"
                  className={`btn ${mode === "readonly" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setMode("readonly")}
                >
                  {t.status.readonly}
                </button>
              </div>

              <div className="row-actions save-bar">
                <button type="button" className="btn btn-primary" onClick={handleSaveConfig}>
                  {t.config.saveConfig}
                </button>
              </div>
            </section>

            <section className="card">
              <h2>{t.config.skillsTitle}</h2>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleSkills(false)}
                >
                  {t.config.skillsCheck}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handleSkills(true)}
                >
                  {t.config.skillsSync}
                </button>
              </div>
              {skillsOutput && <pre className="output-pre">{skillsOutput}</pre>}
            </section>
          </>
        ) : (
          <HubQrCard hubUrl={pinnedUrl} t={t} />
        )}
      </main>
    </div>
  );
}
