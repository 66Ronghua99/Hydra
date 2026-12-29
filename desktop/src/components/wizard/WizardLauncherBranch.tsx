import React, { useState } from "react";
import type { DesktopMessages } from "../../i18n/en";
import { isNonTailscaleRemoteUrl } from "../../utils/companionHelpers";
import {
  openHydraWorkbench,
  setPinnedHubUrl,
  type EnvironmentSnapshot,
} from "../../utils/tauriApi";
import type { WizardBranch } from "../../utils/wizardOrchestration";

export interface WizardLauncherBranchProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  onSelectBranch: (next: WizardBranch) => void;
  onReturnToDashboard: () => void;
  onRefresh: () => Promise<void>;
  onBanner: (kind: "ok" | "error", text: string) => void;
}

export function WizardLauncherBranch({
  snapshot,
  t,
  onSelectBranch,
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WizardLauncherBranchProps) {
  const [launcherUrl, setLauncherUrl] = useState(
    snapshot.companion_prefs?.pinned_hub_url ?? snapshot.effective_hub_url ?? ""
  );
  const [savingLauncher, setSavingLauncher] = useState(false);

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

  const showNonTsWarning = isNonTailscaleRemoteUrl(launcherUrl);

  return (
    <section className="card" data-testid="wizard-launcher-flow">
      <div className="update-row">
        <h2>{t.wizard.launcherTitle}</h2>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onSelectBranch("choose")}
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
