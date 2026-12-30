import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  RefreshCw,
  Server,
  Shield,
  ShieldAlert,
  ShieldOff,
  Sliders,
  Sparkles,
  Terminal,
} from "lucide-react";
import {
  ActionListClaudeProfiles,
  ActionListMachineAPIKeys,
  type CLIBinaryDiscoveryItem,
  type GetMachineCLIStatusResponse,
  type GetMachineConfigResponse,
  type HydraClient,
  type ListClaudeProfilesResponse,
  type ListMachineAPIKeysResponse,
  type MachineAPIKeyItem,
  type MachineInfo,
  type MachineSkillsStatusResponse,
  type NetworkAccelConfigView,
  type WriteSigner,
} from "@hydra/protocol";
import type { AccountsSubTab } from "./accounts/AccountsSettingsSection.js";
import { getActiveClaudeProviderDisplayName } from "./accounts/ClaudeProvidersPanel.js";
import { NetworkAccelCard } from "./NetworkAccelCard.js";
import {
  MachineCLIEnginesPanel,
  MachineConfigSaveBar,
  MachineGeneralConfigCard,
} from "./MachineConfigPanels.js";
import {
  RestartAgentButton,
  RestartAgentConfirmDialog,
  RestartAgentStatusBanner,
} from "./AgentRestartControls.js";
import {
  RegisteredMachinesCard,
  executeMachineRevoke,
} from "./RegisteredMachinesCard.js";
import {
  MachineSkillsFooter,
  MachineSkillsTabPanel,
} from "./MachineSkillsTabPanel.js";
import {
  defaultSelectedAgents,
  useMachineSkillsState,
} from "./useMachineSkillsState.js";
import { useMachineConfigState } from "./useMachineConfigState.js";
import { useMachineCLIInstall } from "./useMachineCLIInstall.js";
import { useAgentRestartFlow } from "./useAgentRestartFlow.js";
import { useTranslation } from "../i18n/index.js";

export { defaultSelectedAgents, executeMachineRevoke };

export type MachineSkillsSubTab = "general" | "clis" | "skills";

export interface MachineSkillsSectionProps {
  client: HydraClient;
  vault: WriteSigner;
  machine: MachineInfo | null;
  machines?: MachineInfo[];
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onRequestUnlock: () => void;
  onStatusUpdated?: (machineId: string, status: MachineSkillsStatusResponse) => void;
  onMachineRevoked?: (machineId: string) => void;
  onOpenAccountsTab?: (subtab?: AccountsSubTab) => void;
  onSubTabChange?: (tab: MachineSkillsSubTab) => void;
  initialSubTab?: MachineSkillsSubTab;
  initialApiKeys?: MachineAPIKeyItem[] | null;
  initialClaudeProfiles?: ListClaudeProfilesResponse | null;
  initialStatus?: MachineSkillsStatusResponse | null;
  initialNetworkConfig?: NetworkAccelConfigView | null;
  initialMachineConfig?: GetMachineConfigResponse | null;
  initialBinaryDiscovery?: CLIBinaryDiscoveryItem[] | null;
  initialCliStatus?: GetMachineCLIStatusResponse | null;
  initialLegacyUnsupported?: boolean;
  initialConfirmRevokeId?: string | null;
  initialRevokeError?: string;
  restartTimeoutMs?: number;
  compactMobileHeader?: boolean;
}

export function MachineSkillsSection({
  client,
  vault,
  machine,
  machines,
  onToggleMode,
  onRequestUnlock,
  onStatusUpdated,
  onMachineRevoked,
  onOpenAccountsTab,
  onSubTabChange,
  initialSubTab = "general",
  initialApiKeys = null,
  initialClaudeProfiles = null,
  initialStatus = null,
  initialNetworkConfig = null,
  initialMachineConfig = null,
  initialBinaryDiscovery = null,
  initialCliStatus = null,
  initialLegacyUnsupported = false,
  initialConfirmRevokeId = null,
  initialRevokeError = "",
  restartTimeoutMs = 45_000,
  compactMobileHeader = false,
}: MachineSkillsSectionProps) {
  const { t } = useTranslation();
  const [subTab, setSubTab] = useState<MachineSkillsSubTab>(initialSubTab);
  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);
  const selectSubTab = (next: MachineSkillsSubTab) => {
    setSubTab(next);
    onSubTabChange?.(next);
  };
  const [revokeNotice, setRevokeNotice] = useState("");
  const [apiKeys, setApiKeys] = useState<MachineAPIKeyItem[] | null>(initialApiKeys);
  const [claudeProfiles, setClaudeProfiles] = useState<ListClaudeProfilesResponse | null>(
    initialClaudeProfiles
  );

  useEffect(() => {
    if (initialApiKeys !== null) return;
    const targetMachineId = machine?.machine_id ?? "";
    setApiKeys(null);
    if (!targetMachineId || !machine?.online || subTab !== "clis") {
      return;
    }
    let cancelled = false;
    void client
      .rpc<ListMachineAPIKeysResponse>(targetMachineId, ActionListMachineAPIKeys, {})
      .then((resp) => {
        if (cancelled) return;
        if (!resp.error && Array.isArray(resp.payload?.keys)) {
          setApiKeys(resp.payload.keys);
        }
      })
      .catch(() => {
        // Silently degrade for legacy agents without API keys support
      });
    return () => {
      cancelled = true;
    };
  }, [client, initialApiKeys, machine?.machine_id, machine?.online, subTab]);

  useEffect(() => {
    if (initialClaudeProfiles !== null) return;
    const targetMachineId = machine?.machine_id ?? "";
    setClaudeProfiles(null);
    if (!targetMachineId || !machine?.online || subTab !== "clis") {
      return;
    }
    let cancelled = false;
    void client
      .rpc<ListClaudeProfilesResponse>(targetMachineId, ActionListClaudeProfiles, {})
      .then((resp) => {
        if (cancelled) return;
        if (!resp.error && resp.payload && Array.isArray(resp.payload.profiles)) {
          setClaudeProfiles(resp.payload);
        }
      })
      .catch(() => {
        // Silently degrade for legacy agents without Claude provider profile support
      });
    return () => {
      cancelled = true;
    };
  }, [client, initialClaudeProfiles, machine?.machine_id, machine?.online, subTab]);

  const activeClaudeProviderName = useMemo(
    () =>
      getActiveClaudeProviderDisplayName(
        claudeProfiles,
        t("machineConfig.cliAuthClaudeOfficial")
      ),
    [claudeProfiles, t]
  );

  const hasInitialConfigPreset = Boolean(
    initialMachineConfig ||
      initialLegacyUnsupported ||
      initialBinaryDiscovery ||
      initialCliStatus
  );

  const skills = useMachineSkillsState({
    client,
    vault,
    machine,
    onRequestUnlock,
    onStatusUpdated,
    initialStatus,
  });

  const onAfterConfigSavedRef = useRef<() => void>(() => {});
  const config = useMachineConfigState({
    client,
    vault,
    machine,
    onRequestUnlock,
    onAfterConfigSaved: () => onAfterConfigSavedRef.current(),
    initialMachineConfig,
    initialBinaryDiscovery,
    initialLegacyUnsupported,
    skipInitialFetch: hasInitialConfigPreset,
  });

  const cli = useMachineCLIInstall({
    client,
    vault,
    machine,
    machineConfig: config.machineConfig,
    savingConfig: config.savingConfig,
    commitSignedConfigUpdate: config.commitSignedConfigUpdate,
    onDiscoveryNeeded: config.loadBinaryDiscovery,
    onRequestUnlock,
    initialCliStatus,
    skipInitialFetch: hasInitialConfigPreset,
  });

  onAfterConfigSavedRef.current = () => {
    if (!cli.cliStatusLegacyUnsupported) {
      void cli.loadCliStatus(false);
    }
    void skills.loadStatus();
  };

  const restart = useAgentRestartFlow({
    client,
    vault,
    machine,
    restartTimeoutMs,
    onRequestUnlock,
    onReconnected: () => {
      void config.loadMachineConfig();
      void config.loadBinaryDiscovery();
      void cli.loadCliStatus(true);
      void skills.loadStatus();
    },
  });

  const registeredMachines = useMemo(() => {
    if (machines && machines.length > 0) return machines;
    return machine ? [machine] : [];
  }, [machines, machine]);

  if (!machine) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-6 space-y-4">
          {revokeNotice && registeredMachines.length === 0 && (
            <div
              role="status"
              data-testid="machine-revoke-notice"
              className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{revokeNotice}</span>
            </div>
          )}
          <RegisteredMachinesCard
            client={client}
            activeMachineId={null}
            machines={registeredMachines}
            revokeNotice={revokeNotice}
            onRevokeNoticeChange={setRevokeNotice}
            onMachineRevoked={onMachineRevoked}
            initialConfirmRevokeId={initialConfirmRevokeId}
            initialRevokeError={initialRevokeError}
          />
          <div className="flex items-center justify-center py-4">
            <div className="max-w-sm text-center space-y-2 rounded-xl border border-dashed border-line bg-surface-subtle p-6">
              <Server className="h-6 w-6 text-fg-muted mx-auto" />
              <div className="text-xs font-semibold text-fg">{t("skills.noMachineTitle")}</div>
              <p className="text-[11.5px] text-fg-muted leading-relaxed">
                {t("skills.noMachineDesc")}
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isRO = machine.mode === "readonly";

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Section sub-header (hidden in compact mobile detail mode where MobileTopBar carries machine name) */}
      {!compactMobileHeader && (
      <div className="shrink-0 flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-3 bg-surface-subtle">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className={`h-2 w-2 rounded-full shrink-0 ${
              machine.online ? "bg-success-solid" : "bg-fg-faint"
            }`}
          />
          <Server className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold tracking-tight text-fg truncate">
              {machine.name}
            </h3>
            <p className="text-[11px] text-fg-muted font-mono truncate">
              {machine.machine_id}
              {machine.os ? ` · ${machine.os}` : ""}
              {machine.arch ? `/${machine.arch}` : ""}
              {machine.version ? ` · ${machine.version}` : ""}
            </p>
          </div>
        </div>

        {machine.online && (
          <button
            type="button"
            disabled={
              skills.loading ||
              config.loadingConfig ||
              config.savingConfig ||
              cli.loadingCliStatus ||
              skills.busy !== null
            }
            onClick={() => {
              void skills.loadStatus();
              if (!config.legacyUnsupported) {
                void config.loadMachineConfig();
                void config.loadBinaryDiscovery();
              }
              if (!cli.cliStatusLegacyUnsupported) {
                void cli.loadCliStatus(true);
              }
            }}
            title={t("skills.refreshTitle")}
            aria-label={t("skills.refreshTitle")}
            className="h-7 px-2 inline-flex items-center gap-1.5 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
          >
            <RefreshCw
              className={`h-3 w-3 ${
                skills.loading || config.loadingConfig || cli.loadingCliStatus
                  ? "animate-spin"
                  : ""
              }`}
            />
            <span className="hidden sm:inline">{t("common.refresh")}</span>
          </button>
        )}
      </div>
      )}

      {/* Segmented Sub-Tabs: General & Paths | CLI Engines | Skills */}
      <div
        data-testid="machine-skills-subtabs"
        className={`shrink-0 flex items-center justify-between gap-1 border-b border-line-subtle bg-surface ${
          compactMobileHeader ? "px-3 py-1.5" : "px-5 py-2"
        }`}
      >
        <div
          role="tablist"
          aria-label={t("machineConfig.subtabsAria")}
          className={`flex items-center gap-1 min-w-0 ${
            compactMobileHeader
              ? "flex-1 flex-nowrap overflow-x-auto no-scrollbar"
              : "flex-wrap"
          }`}
        >
          {(
            [
              {
                id: "general" as const,
                label: t("machineConfig.tabGeneral"),
                icon: Sliders,
                dot: false,
              },
              {
                id: "clis" as const,
                label: t("machineConfig.tabCLIs"),
                icon: Cpu,
                dot: false,
              },
              {
                id: "skills" as const,
                label: t("machineConfig.tabSkills"),
                icon: Sparkles,
                dot: Boolean(skills.status?.needs_update),
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`machine-subtab-${tab.id}`}
                onClick={() => selectSubTab(tab.id)}
                className={`h-7 shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition ${
                  active
                    ? "border-line bg-elevated text-fg"
                    : "border-transparent text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{tab.label}</span>
                {tab.dot && (
                  <span
                    data-testid="machine-subtab-skills-dot"
                    aria-hidden="true"
                    className="h-2 w-2 rounded-full bg-warning-solid shrink-0"
                  />
                )}
              </button>
            );
          })}
        </div>

        {compactMobileHeader && machine.online && (
          <button
            type="button"
            data-testid="mobile-machine-refresh-btn"
            disabled={
              skills.loading ||
              config.loadingConfig ||
              config.savingConfig ||
              cli.loadingCliStatus ||
              skills.busy !== null
            }
            onClick={() => {
              void skills.loadStatus();
              if (!config.legacyUnsupported) {
                void config.loadMachineConfig();
                void config.loadBinaryDiscovery();
              }
              if (!cli.cliStatusLegacyUnsupported) {
                void cli.loadCliStatus(true);
              }
            }}
            title={t("skills.refreshTitle")}
            aria-label={t("skills.refreshTitle")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                skills.loading || config.loadingConfig || cli.loadingCliStatus
                  ? "animate-spin"
                  : ""
              }`}
            />
          </button>
        )}
      </div>

      {/* Scrollable Body */}
      <div
        data-testid="machine-skills-body"
        className={`flex-1 min-h-0 overflow-y-auto space-y-4 ${
          compactMobileHeader ? "px-3 py-3" : "px-5 py-4"
        }`}
      >
        {subTab === "general" && (
          <>
            {/* Machine Control & CLI Health */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
                      {t("skills.controlMode")}
                    </div>
                    <div className="text-xs font-medium text-fg mt-0.5">
                      {isRO ? t("skills.modeReadOnlyDesc") : t("skills.modeControlDesc")}
                    </div>
                  </div>
                  {machine.online && (
                    <button
                      type="button"
                      data-testid="machine-control-mode-toggle-btn"
                      onClick={() =>
                        onToggleMode(machine.machine_id, isRO ? "control" : "readonly")
                      }
                      className={`h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition ${
                        isRO
                          ? "border-warning-line bg-warning-subtle text-warning hover:opacity-90"
                          : "border-line bg-surface text-fg-secondary hover:bg-elevated hover:text-fg"
                      }`}
                    >
                      {isRO ? (
                        <ShieldOff className="h-3.5 w-3.5" />
                      ) : (
                        <Shield className="h-3.5 w-3.5" />
                      )}
                      <span>{isRO ? t("skills.enableControl") : t("skills.setReadOnly")}</span>
                    </button>
                  )}
                </div>

                {config.machineConfig?.restart_capability && (
                  <div className="pt-1.5 border-t border-line-subtle">
                    <RestartAgentButton
                      capability={config.machineConfig.restart_capability}
                      machineOnline={machine.online}
                      isReadOnly={isRO}
                      restartingRequest={restart.restartingRequest}
                      restartState={restart.restartState}
                      onRequestRestart={() => restart.setConfirmRestartOpen(true)}
                    />
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 min-w-0">
                <div className="flex items-center gap-1.5 text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
                  <Terminal className="h-3 w-3" />
                  <span>{t("skills.localCli")}</span>
                </div>
                {!machine.online ? (
                  <div className="text-xs text-fg-muted mt-0.5">
                    {t("skills.machineOffline")}
                  </div>
                ) : !skills.status ? (
                  <div className="text-xs text-fg-muted mt-0.5">
                    {skills.loading ? t("skills.checking") : t("skills.unavailable")}
                  </div>
                ) : (skills.status.hydra_cli_available ?? skills.status.actrl_cli_available) ? (
                  <div className="flex items-center gap-1.5 text-xs text-success mt-0.5 truncate">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span
                      className="font-mono truncate"
                      title={skills.status.hydra_cli_path || skills.status.actrl_cli_path}
                    >
                      {skills.status.hydra_cli_path || skills.status.actrl_cli_path}
                    </span>
                  </div>
                ) : machine.os?.toLowerCase() === "windows" ? (
                  <div
                    data-testid="windows-managed-cli-note"
                    className="flex items-center gap-1.5 text-xs text-fg-muted mt-0.5"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-fg-faint" />
                    <span>{t("skills.cliManagedByDesktop")}</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-xs text-warning mt-0.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("skills.cliNotFound")}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Restart Agent Progress / Result Banner */}
            <RestartAgentStatusBanner
              restartState={restart.restartState}
              onDismiss={restart.dismissRestartState}
              onManualRefresh={() => {
                void config.loadMachineConfig();
                void config.loadBinaryDiscovery();
                if (!cli.cliStatusLegacyUnsupported) void cli.loadCliStatus(true);
                void skills.loadStatus();
              }}
            />

            {/* Machine Hot Configuration Card */}
            <MachineGeneralConfigCard
              client={client}
              machine={machine}
              config={config.machineConfig}
              draft={config.configDraft}
              loading={config.loadingConfig}
              legacyUnsupported={config.legacyUnsupported}
              loadError={config.configLoadErr}
              isReadOnly={isRO}
              saving={config.savingConfig}
              onChangeDraft={config.setConfigDraft}
            />

            {machine.online &&
              !config.legacyUnsupported &&
              config.machineConfig &&
              config.configDraft && (
                <MachineConfigSaveBar
                  dirty={config.configDirty}
                  saving={config.savingConfig}
                  isReadOnly={isRO}
                  saveError={config.configSaveErr}
                  saveNotice={config.configSaveNotice}
                  saveWarnings={config.configSaveWarnings}
                  onReset={config.handleResetConfig}
                  onSave={config.handleRequestSaveConfig}
                />
              )}

            {/* Per-Machine Network & Proxy Acceleration */}
            <NetworkAccelCard
              key={machine.machine_id}
              target="machine"
              client={client}
              vault={vault}
              machine={machine}
              onRequestUnlock={onRequestUnlock}
              initialConfig={initialNetworkConfig}
              onConfigSaved={() => {
                if (!cli.cliStatusLegacyUnsupported) {
                  void cli.loadCliStatus(true);
                }
              }}
            />

            {/* Registered Fleet Machines (Remove / Revoke) */}
            <RegisteredMachinesCard
              client={client}
              activeMachineId={machine.machine_id}
              machines={registeredMachines}
              revokeNotice={revokeNotice}
              onRevokeNoticeChange={setRevokeNotice}
              onMachineRevoked={onMachineRevoked}
              initialConfirmRevokeId={initialConfirmRevokeId}
              initialRevokeError={initialRevokeError}
            />
          </>
        )}

        {subTab === "clis" && (
          <>
            <MachineCLIEnginesPanel
              machine={machine}
              config={config.machineConfig}
              draft={config.configDraft}
              discovery={config.binaryDiscovery}
              cliStatus={cli.cliStatusLegacyUnsupported ? null : cli.cliStatus}
              apiKeys={apiKeys}
              activeClaudeProviderName={activeClaudeProviderName}
              cliActionError={cli.cliInstallActionErr}
              checkingUpdates={cli.checkingCliUpdates}
              batchUpdate={cli.batchUpdate}
              startingInstall={cli.startingCliInstall}
              cancellingJob={cli.cancellingCliInstall}
              quickEnablingCli={cli.quickEnablingCli}
              loadingConfig={config.loadingConfig}
              rescanning={config.rescanningBinaries || cli.loadingCliStatus}
              legacyUnsupported={config.legacyUnsupported}
              loadError={config.configLoadErr}
              isReadOnly={isRO}
              saving={config.savingConfig}
              onRescan={() => {
                void config.loadBinaryDiscovery();
                if (!cli.cliStatusLegacyUnsupported) {
                  void cli.loadCliStatus(true);
                }
              }}
              onCheckUpdates={() => void cli.handleCheckCLIUpdates()}
              onStartBatchUpdateAll={() => void cli.handleStartBatchUpdateAll()}
              onCancelBatchUpdate={() => void cli.handleCancelBatchUpdate()}
              onDismissBatchUpdate={cli.dismissBatchUpdate}
              onChangeDraft={config.setConfigDraft}
              onStartInstall={(cliName, action, useProxy) =>
                void cli.handleStartCLIInstall(cliName, action, useProxy)
              }
              onCancelInstall={(jobId) => void cli.handleCancelCLIInstall(jobId)}
              onQuickEnableCLI={(cliName, job) =>
                void cli.handleQuickEnableCLI(cliName, job)
              }
              onOpenGeneralTab={() => selectSubTab("general")}
              onOpenAccountsTab={onOpenAccountsTab}
            />

            {machine.online &&
              !config.legacyUnsupported &&
              config.machineConfig &&
              config.configDraft && (
                <MachineConfigSaveBar
                  dirty={config.configDirty}
                  saving={config.savingConfig}
                  isReadOnly={isRO}
                  saveError={config.configSaveErr}
                  saveNotice={config.configSaveNotice}
                  saveWarnings={config.configSaveWarnings}
                  onReset={config.handleResetConfig}
                  onSave={config.handleRequestSaveConfig}
                />
              )}
          </>
        )}

        {subTab === "skills" && (
          <MachineSkillsTabPanel
            machine={machine}
            status={skills.status}
            selectedAgents={skills.selectedAgents}
            loading={skills.loading}
            err={skills.err}
            notice={skills.notice}
            onToggleAgent={skills.toggleAgent}
          />
        )}
      </div>

      {/* Section Footer (Skills sync/uninstall actions on Skills tab) */}
      {subTab === "skills" && (
        <MachineSkillsFooter
          machineOnline={machine.online}
          isReadOnly={isRO}
          busy={skills.busy}
          selectedAgentsCount={skills.selectedAgents.length}
          initializedSelection={skills.initializedSelection}
          hasInstalledInSelection={skills.hasInstalledInSelection}
          anyUpdateInSelection={skills.anyUpdateInSelection}
          onSync={() => void skills.runSignedAction("sync")}
          onUninstall={() => void skills.runSignedAction("uninstall")}
        />
      )}

      {/* High-risk Detached Agent Restart Confirmation Dialog */}
      <RestartAgentConfirmDialog
        open={restart.confirmRestartOpen}
        machineName={machine.name}
        capability={config.machineConfig?.restart_capability}
        submitting={restart.restartingRequest}
        onCancel={() => restart.setConfirmRestartOpen(false)}
        onConfirm={() => void restart.handleConfirmRestartAgent()}
      />

      {/* High-risk Broad Root Confirmation Dialog (confirm_broad_root: true) */}
      {config.pendingBroadRoots && config.pendingBroadRoots.length > 0 && (
        <div
          data-testid="machine-broad-root-confirm-backdrop"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
          onClick={() => {
            if (!config.savingConfig) config.setPendingBroadRoots(null);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            data-testid="machine-broad-root-confirm-dialog"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-danger-line bg-surface shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="h-8 w-8 rounded-lg border border-danger-line bg-danger-subtle text-danger shrink-0 flex items-center justify-center">
                <ShieldAlert className="h-4 w-4" />
              </div>
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold text-fg">
                  {t("machineConfig.broadRootConfirmTitle")}
                </h3>
                <p className="text-xs text-fg-secondary leading-relaxed break-words">
                  {t("machineConfig.broadRootConfirmDesc", {
                    roots: config.pendingBroadRoots.join(", "),
                  })}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="machine-broad-root-cancel-btn"
                disabled={config.savingConfig}
                onClick={() => config.setPendingBroadRoots(null)}
                className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary disabled:opacity-40 transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="machine-broad-root-confirm-btn"
                disabled={config.savingConfig}
                onClick={() => void config.executeSaveConfig(true)}
                className="h-8 rounded-lg bg-danger-solid hover:opacity-90 disabled:opacity-40 px-3.5 text-xs font-semibold text-white transition"
              >
                {t("machineConfig.broadRootConfirmBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
