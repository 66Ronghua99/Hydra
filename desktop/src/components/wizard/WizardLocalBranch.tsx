import React, { useEffect, useState } from "react";
import type { DesktopMessages } from "../../i18n/en";
import {
  DEFAULT_LOCAL_HUB_PORT,
  extractLoopbackAddrPort,
  getBinaryCheck,
} from "../../utils/companionHelpers";
import { isForbiddenWorkspaceRoot } from "../../utils/enrollParser";
import {
  pickWorkspaceDirectory,
  stageBundledBinaries,
  type EnvironmentSnapshot,
  type SetupLocalStandaloneResult,
} from "../../utils/tauriApi";
import { runLocalStandaloneSetup, type WizardBranch } from "../../utils/wizardOrchestration";
import { HubInitModal } from "../HubInitModal";

export interface WizardLocalBranchProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  isManaged: boolean;
  initialLocalResult?: SetupLocalStandaloneResult | null;
  installingBins: boolean;
  onInstallBinaries: (components: Array<"agent" | "hub">) => Promise<void>;
  renderNetworkOptions: () => React.ReactNode;
  onSelectBranch: (next: WizardBranch) => void;
  onNotifyBranchLock?: (branch: WizardBranch) => void;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WizardLocalBranch({
  snapshot,
  t,
  isManaged,
  initialLocalResult = null,
  installingBins,
  onInstallBinaries,
  renderNetworkOptions,
  onSelectBranch,
  onNotifyBranchLock,
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WizardLocalBranchProps) {
  const defaultLocalPort =
    extractLoopbackAddrPort(snapshot.companion_prefs?.embedded_hub_addr) ??
    DEFAULT_LOCAL_HUB_PORT;
  const [localRoots, setLocalRoots] = useState<string[]>(() =>
    (snapshot.config.allowed_roots || []).filter(
      (r) => !isForbiddenWorkspaceRoot(r, snapshot.platform)
    )
  );
  const [localPortRaw, setLocalPortRaw] = useState(
    initialLocalResult?.status === "port_conflict" && initialLocalResult.suggested_port
      ? String(initialLocalResult.suggested_port)
      : String(defaultLocalPort)
  );
  const [localMachineName, setLocalMachineName] = useState(
    snapshot.config.machine_name || snapshot.hostname || ""
  );
  const [localAdvancedOpen, setLocalAdvancedOpen] = useState(
    initialLocalResult?.status === "port_conflict"
  );
  const [localStagingBins, setLocalStagingBins] = useState(false);
  const [localStageError, setLocalStageError] = useState<string | null>(null);
  const [localStagedOk, setLocalStagedOk] = useState(false);
  const [localLaunching, setLocalLaunching] = useState(false);
  const [hubInitModalOpen, setHubInitModalOpen] = useState(false);
  const [localPortConflict, setLocalPortConflict] = useState<{
    message: string;
    suggestedPort: number | null;
  } | null>(
    initialLocalResult?.status === "port_conflict"
      ? {
          message: initialLocalResult.message,
          suggestedPort: initialLocalResult.suggested_port,
        }
      : null
  );
  const [localWorkerConflict, setLocalWorkerConflict] = useState<{
    existingHubUrl: string;
    existingMachineName: string;
  } | null>(
    initialLocalResult?.status === "worker_conflict"
      ? {
          existingHubUrl: initialLocalResult.existing_worker_hub_url || "",
          existingMachineName: initialLocalResult.existing_worker_machine_name || "",
        }
      : null
  );

  const agentBin = getBinaryCheck(snapshot, "agent-server");
  const hubBin = getBinaryCheck(snapshot, "hub");
  const localBinsReady = Boolean(
    !localStageError &&
      (localStagedOk || (hubBin.installed && agentBin.installed) || snapshot.bundled_binaries_available)
  );

  // Auto-stage bundled binaries on macOS/Linux when entering the Local Standalone wizard (`[L-WIZ-2]`).
  useEffect(() => {
    if (
      isManaged ||
      localStagedOk ||
      (hubBin.installed && agentBin.installed) ||
      !snapshot.bundled_binaries_available
    ) {
      setLocalStagingBins(false);
      return;
    }
    let active = true;
    setLocalStagingBins(true);
    setLocalStageError(null);
    void stageBundledBinaries({ force_sync: false })
      .then(async (res) => {
        if (!active) return;
        if (res.bundled_available) {
          setLocalStagedOk(true);
          setLocalStagingBins(false);
          await onRefresh();
        } else {
          setLocalStagingBins(false);
        }
      })
      .catch((err) => {
        if (active) {
          setLocalStageError(String(err));
          setLocalStagingBins(false);
        }
      });
    return () => {
      active = false;
      setLocalStagingBins(false);
    };
  }, [
    isManaged,
    localStagedOk,
    hubBin.installed,
    agentBin.installed,
    snapshot.bundled_binaries_available,
    onRefresh,
  ]);

  const handleAddLocalFolder = async () => {
    try {
      const picked = await pickWorkspaceDirectory();
      if (!picked) return;
      if (isForbiddenWorkspaceRoot(picked, snapshot.platform)) {
        onBanner("error", t.config.rootSlashWarning);
        return;
      }
      if (!localRoots.includes(picked)) {
        setLocalRoots([...localRoots, picked]);
      }
    } catch (err) {
      onBanner("error", String(err));
    }
  };

  const handleLaunchLocalStandalone = async (confirmReplaceExistingWorker: boolean) => {
    setLocalLaunching(true);
    setLocalPortConflict(null);
    if (!confirmReplaceExistingWorker) {
      setLocalWorkerConflict(null);
    }
    try {
      const outcome = await runLocalStandaloneSetup({
        allowedRoots: localRoots,
        portRaw: localPortRaw,
        machineName: localMachineName,
        confirmReplaceExistingWorker,
        platform: snapshot.platform,
        t,
      });

      if (outcome.result?.status === "port_conflict") {
        setLocalPortConflict({
          message: outcome.result.message,
          suggestedPort: outcome.result.suggested_port,
        });
        if (outcome.result.suggested_port) {
          setLocalPortRaw(String(outcome.result.suggested_port));
        }
        setLocalAdvancedOpen(true);
        return;
      }

      if (outcome.result?.status === "worker_conflict") {
        setLocalWorkerConflict({
          existingHubUrl: outcome.result.existing_worker_hub_url || "",
          existingMachineName: outcome.result.existing_worker_machine_name || "",
        });
        return;
      }

      if (!outcome.ok) {
        onBanner("error", outcome.error || "Local standalone launch failed");
        return;
      }

      setLocalWorkerConflict(null);
      setLocalPortConflict(null);
      await onRefresh();
      onBanner(
        "ok",
        `${t.wizard.localLaunchSuccessBanner} (${outcome.result?.hub_url || `http://127.0.0.1:${localPortRaw}`})`
      );
      onReturnToDashboard();
    } catch (err) {
      onBanner("error", String(err));
    } finally {
      setLocalLaunching(false);
    }
  };

  const canLaunchLocal =
    !localLaunching &&
    !localStagingBins &&
    localBinsReady &&
    snapshot.hub_db.initialized &&
    localRoots.length > 0;
  const missingLocalBinsFallback = !isManaged && !localBinsReady && !localStagingBins;

  return (
    <section className="card" data-testid="wizard-local-flow">
      <div className="update-row">
        <h2>{t.wizard.localTitle}</h2>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={localLaunching}
          onClick={() => onSelectBranch("choose")}
        >
          {t.back}
        </button>
      </div>

      <div className="alert alert-info" data-testid="local-security-banner">
        {t.wizard.localSecurityBanner}
      </div>

      {/* Step 1: Runtime Components */}
      <div className="step-block" data-testid="local-step-1">
        <div className="update-row">
          <h3 style={{ margin: 0 }}>{t.wizard.localStep1Title}</h3>
          {localStagingBins ? (
            <span className="pill pill-neutral">{t.wizard.localStep1Staging}</span>
          ) : localBinsReady ? (
            <span className="pill pill-ok" data-testid="local-bins-ready-pill">
              {isManaged ? t.wizard.localStep1BundledReady : t.wizard.localStep1Ready}
            </span>
          ) : (
            <span className="pill pill-warn">{t.status.missing}</span>
          )}
        </div>
        {localStageError && (
          <div className="alert alert-danger" style={{ marginTop: 8 }}>
            {localStageError}
          </div>
        )}
        {missingLocalBinsFallback && (
          <div style={{ marginTop: 8 }}>
            <p className="muted">{t.wizard.localStep1NeedDownload}</p>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={installingBins}
              onClick={() => void onInstallBinaries(["hub", "agent"])}
              data-testid="local-fallback-install-bins-btn"
            >
              {installingBins ? t.wizard.installingBinaries : t.wizard.installHubBinaries}
            </button>
            {renderNetworkOptions()}
          </div>
        )}
      </div>

      {/* Step 2: Owner Credentials (3-platform unified Plan A HubInitModal) */}
      <div className="step-block" data-testid="local-step-2">
        <div className="update-row">
          <h3 style={{ margin: 0 }}>{t.wizard.localStep2Title}</h3>
          <span className={`pill ${snapshot.hub_db.initialized ? "pill-ok" : "pill-warn"}`}>
            {snapshot.hub_db.initialized ? t.status.initialized : t.status.uninitialized}
          </span>
        </div>
        {snapshot.hub_db.initialized ? (
          <div className="alert alert-ok" style={{ marginTop: 8 }} data-testid="local-hub-db-skipped">
            <span>
              {t.wizard.localStep2SkippedReady} (<code>{snapshot.hub_db.path}</code>)
            </span>
          </div>
        ) : (
          <div style={{ marginTop: 8 }}>
            <p className="muted">{t.wizard.hubStep3DescManaged}</p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!localBinsReady}
              onClick={() => setHubInitModalOpen(true)}
              data-testid="local-open-hub-init-btn"
            >
              {t.wizard.localStep2InitBtn}
            </button>
          </div>
        )}
      </div>

      {/* Step 3: Workspace Directories & One-Click Launch */}
      <div className="step-block" data-testid="local-step-3">
        <h3>{t.wizard.localStep3Title}</h3>
        <p className="muted">{t.config.rootsDesc}</p>

        <ul className="root-list" style={{ marginTop: 6, marginBottom: 8 }}>
          {localRoots.length === 0 ? (
            <li className="muted">{t.config.noRoots}</li>
          ) : (
            localRoots.map((r) => (
              <li key={r} className="root-item">
                <code>{r}</code>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={localLaunching}
                  onClick={() => setLocalRoots(localRoots.filter((x) => x !== r))}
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
          disabled={localLaunching}
          onClick={() => void handleAddLocalFolder()}
          data-testid="local-add-folder-btn"
        >
          {t.config.addFolder}
        </button>

        <details
          className="advanced-details"
          style={{ marginTop: 10 }}
          open={localAdvancedOpen}
          onToggle={(e) => setLocalAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
          data-testid="local-advanced-options"
        >
          <summary>{t.wizard.localAdvancedToggle}</summary>
          <div className="form-grid" style={{ marginTop: 8 }}>
            <label>
              {t.wizard.localPortLabel}
              <input
                type="text"
                value={localPortRaw}
                onChange={(e) => setLocalPortRaw(e.target.value)}
                data-testid="local-port-input"
              />
              <span className="muted">{t.wizard.localPortHint}</span>
            </label>
            <label>
              {t.setup.machineNameLabel}
              <input
                type="text"
                placeholder={snapshot.hostname || "hydra-local"}
                value={localMachineName}
                onChange={(e) => setLocalMachineName(e.target.value)}
                data-testid="local-machine-name-input"
              />
            </label>
          </div>
        </details>

        {localPortConflict && (
          <div
            className="alert alert-danger"
            role="alert"
            style={{ marginTop: 10 }}
            data-testid="local-port-conflict-alert"
          >
            <div>
              <strong>{t.wizard.localPortConflictTitle}:</strong> {localPortConflict.message}
              {localPortConflict.suggestedPort && (
                <div style={{ marginTop: 4 }}>{t.wizard.localPortConflictRetryHint}</div>
              )}
            </div>
          </div>
        )}

        {localWorkerConflict && (
          <div
            className="verify-card"
            style={{ marginTop: 10 }}
            data-testid="local-worker-conflict-panel"
          >
            <strong>{t.wizard.localWorkerConflictTitle}</strong>
            <p className="muted" style={{ margin: 0 }}>
              {t.wizard.localWorkerConflictDesc}
            </p>
            <div>
              <span className="label">{t.wizard.localWorkerConflictExistingHub}</span>
              <div>
                <code data-testid="local-worker-conflict-url">
                  {localWorkerConflict.existingHubUrl}
                </code>
              </div>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={localLaunching}
                onClick={() => void handleLaunchLocalStandalone(true)}
                data-testid="local-worker-conflict-confirm-btn"
              >
                {t.wizard.localWorkerConflictConfirmBtn}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={localLaunching}
                onClick={() => setLocalWorkerConflict(null)}
              >
                {t.wizard.localWorkerConflictCancelBtn}
              </button>
            </div>
          </div>
        )}

        <div className="row-actions" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn btn-primary btn-hero"
            disabled={!canLaunchLocal}
            onClick={() => void handleLaunchLocalStandalone(false)}
            data-testid="local-launch-btn"
          >
            {localLaunching ? t.wizard.localLaunchingStageHub : t.wizard.localLaunchBtn}
          </button>
        </div>
      </div>

      {hubInitModalOpen && (
        <HubInitModal
          open={hubInitModalOpen}
          t={t}
          onClose={() => setHubInitModalOpen(false)}
          onInitialized={async () => {
            onNotifyBranchLock?.("local");
            setHubInitModalOpen(false);
            await onRefresh();
          }}
        />
      )}
    </section>
  );
}
