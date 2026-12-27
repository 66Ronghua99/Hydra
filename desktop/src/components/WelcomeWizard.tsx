import React, { useEffect, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { redactProxyUrlForDisplay } from "../utils/companionHelpers";
import {
  installHydraBinaries,
  type CompanionUpdateChannel,
  type EnvironmentSnapshot,
  type SetupLocalStandaloneResult,
} from "../utils/tauriApi";
import type { WizardBranch } from "../utils/wizardOrchestration";
import { WizardChooseBranch } from "./wizard/WizardChooseBranch";
import { WizardHubBranch } from "./wizard/WizardHubBranch";
import { WizardLauncherBranch } from "./wizard/WizardLauncherBranch";
import { WizardLocalBranch } from "./wizard/WizardLocalBranch";
import { WizardNetworkOptions } from "./wizard/WizardNetworkOptions";
import { WizardWorkerBranch } from "./wizard/WizardWorkerBranch";

export type { WizardBranch };

export interface WelcomeWizardProps {
  snapshot: EnvironmentSnapshot;
  t: DesktopMessages;
  canReturnToDashboard: boolean;
  initialBranch?: WizardBranch;
  initialWorkerPaste?: string;
  initialLocalResult?: SetupLocalStandaloneResult | null;
  onSelectBranch?: (branch: WizardBranch) => void;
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
  initialLocalResult = null,
  onSelectBranch,
  onReturnToDashboard,
  onRefresh,
  onBanner,
}: WelcomeWizardProps) {
  const [branch, setBranch] = useState<WizardBranch>(initialBranch);
  useEffect(() => {
    setBranch(initialBranch);
  }, [initialBranch]);
  const selectBranch = (next: WizardBranch) => {
    setBranch(next);
    // Lock wizardOverride in App.tsx so mid-wizard refreshes (e.g. Hub Plan A init changing
    // effectiveMode from "unconfigured" -> "hub") never kick the user out before finishing setup.
    onSelectBranch?.(next);
  };

  const [showNetAdvanced, setShowNetAdvanced] = useState(false);
  const [channel, setChannel] = useState<CompanionUpdateChannel>(
    (snapshot.companion_prefs?.update_channel as CompanionUpdateChannel) || "auto"
  );
  const [mirrorUrl, setMirrorUrl] = useState(snapshot.companion_prefs?.update_mirror_url ?? "");
  const [proxyUrl, setProxyUrl] = useState("");
  const [installingBins, setInstallingBins] = useState(false);

  const isManaged = Boolean(snapshot.managed_mode || snapshot.platform === "windows");
  const savedRedactedProxy = redactProxyUrlForDisplay(snapshot.companion_prefs?.update_proxy_url);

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

  const renderNetworkOptions = () => (
    <WizardNetworkOptions
      t={t}
      showNetAdvanced={showNetAdvanced}
      onToggleNetAdvanced={() => setShowNetAdvanced((v) => !v)}
      channel={channel}
      onChannelChange={setChannel}
      mirrorUrl={mirrorUrl}
      onMirrorUrlChange={setMirrorUrl}
      proxyUrl={proxyUrl}
      onProxyUrlChange={setProxyUrl}
      savedRedactedProxy={savedRedactedProxy}
    />
  );

  if (branch === "choose") {
    return (
      <WizardChooseBranch
        t={t}
        canReturnToDashboard={canReturnToDashboard}
        onSelectBranch={selectBranch}
        onReturnToDashboard={onReturnToDashboard}
      />
    );
  }

  if (branch === "local") {
    return (
      <WizardLocalBranch
        snapshot={snapshot}
        t={t}
        isManaged={isManaged}
        initialLocalResult={initialLocalResult}
        installingBins={installingBins}
        onInstallBinaries={handleInstallBinaries}
        renderNetworkOptions={renderNetworkOptions}
        onSelectBranch={selectBranch}
        onNotifyBranchLock={onSelectBranch}
        onReturnToDashboard={onReturnToDashboard}
        onRefresh={onRefresh}
        onBanner={onBanner}
      />
    );
  }

  if (branch === "launcher") {
    return (
      <WizardLauncherBranch
        snapshot={snapshot}
        t={t}
        onSelectBranch={selectBranch}
        onReturnToDashboard={onReturnToDashboard}
        onRefresh={onRefresh}
        onBanner={onBanner}
      />
    );
  }

  if (branch === "worker") {
    return (
      <WizardWorkerBranch
        snapshot={snapshot}
        t={t}
        isManaged={isManaged}
        initialWorkerPaste={initialWorkerPaste}
        installingBins={installingBins}
        onInstallBinaries={handleInstallBinaries}
        renderNetworkOptions={renderNetworkOptions}
        onSelectBranch={selectBranch}
        onReturnToDashboard={onReturnToDashboard}
        onRefresh={onRefresh}
        onBanner={onBanner}
      />
    );
  }

  return (
    <WizardHubBranch
      snapshot={snapshot}
      t={t}
      isManaged={isManaged}
      installingBins={installingBins}
      onInstallBinaries={handleInstallBinaries}
      renderNetworkOptions={renderNetworkOptions}
      onSelectBranch={selectBranch}
      onNotifyBranchLock={onSelectBranch}
      onReturnToDashboard={onReturnToDashboard}
      onRefresh={onRefresh}
      onBanner={onBanner}
    />
  );
}
