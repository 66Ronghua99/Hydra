import React, { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderOpen,
  FolderSearch,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Sliders,
  Trash2,
} from "lucide-react";
import type {
  CLIBinaryDiscoveryItem,
  CLIDescriptorView,
  CLIInstallJobSnapshot,
  GetMachineCLIStatusResponse,
  GetMachineConfigResponse,
  HydraClient,
  MachineAPIKeyItem,
  MachineCLIItemStatus,
  MachineInfo,
} from "@hydra/protocol";
import type { AccountsSubTab } from "./accounts/AccountsSettingsSection.js";
import { getCLIVisualMeta } from "../cli/registry.js";
import { DirectoryPicker } from "./DirectoryPicker.js";
import {
  MachineCLIAuthHintRow,
  MachineCLIEnvSummaryBar,
  MachineCLIInstallCardSection,
  MajorCLIUpdateConfirmDialog,
} from "./MachineCLIInstallControls.js";
import {
  findCLIStatusItem,
  formatCLIVersionBadge,
  getJobForCLI,
  shouldOfferPostInstallEnable,
  type BatchCLIUpdateState,
} from "./machineCliHelpers.js";
import {
  MACHINE_CLI_LABELS,
  classifyRootBadge,
  findDiscoveryItemForCLI,
  isValidAbsoluteRootInput,
  normalizeRootForCompare,
  orderedCLIsForConfig,
  type MachineCLIPolicyDraft,
  type MachineConfigDraft,
} from "./machineConfigHelpers.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

const CLI_SOURCE_KEYS: Record<string, MessageKey> = {
  path: "machineConfig.cliSource.path",
  homebrew: "machineConfig.cliSource.homebrew",
  usr_local: "machineConfig.cliSource.usr_local",
  local_bin: "machineConfig.cliSource.local_bin",
  npm_global: "machineConfig.cliSource.npm_global",
  nvm: "machineConfig.cliSource.nvm",
  fnm: "machineConfig.cliSource.fnm",
  volta: "machineConfig.cliSource.volta",
  asdf: "machineConfig.cliSource.asdf",
  mise: "machineConfig.cliSource.mise",
  cargo: "machineConfig.cliSource.cargo",
  windows_appdata: "machineConfig.cliSource.windows_appdata",
  program_files: "machineConfig.cliSource.program_files",
  configured: "machineConfig.cliSource.configured",
};

export function MachineConfigLegacyFallbackCard() {
  const { t } = useTranslation();
  return (
    <div
      data-testid="machine-config-legacy-fallback"
      className="rounded-xl border border-info-line bg-info-subtle/40 px-4 py-3 flex items-start gap-2.5 text-xs"
    >
      <Info className="h-4 w-4 text-info shrink-0 mt-0.5" />
      <div className="min-w-0 space-y-0.5">
        <div className="font-semibold text-fg">{t("machineConfig.legacyTitle")}</div>
        <p className="text-[11px] text-fg-secondary leading-relaxed">
          {t("machineConfig.legacyDesc")}
        </p>
      </div>
    </div>
  );
}

interface MachineGeneralConfigCardProps {
  client: HydraClient;
  machine: MachineInfo;
  config: GetMachineConfigResponse | null;
  draft: MachineConfigDraft | null;
  loading: boolean;
  legacyUnsupported: boolean;
  loadError: string;
  isReadOnly: boolean;
  saving: boolean;
  onChangeDraft: React.Dispatch<React.SetStateAction<MachineConfigDraft | null>>;
}

export function MachineGeneralConfigCard({
  client,
  machine,
  config,
  draft,
  loading,
  legacyUnsupported,
  loadError,
  isReadOnly,
  saving,
  onChangeDraft,
}: MachineGeneralConfigCardProps) {
  const { t } = useTranslation();
  const [newRootInput, setNewRootInput] = useState("");
  const [rootInputErr, setRootInputErr] = useState("");
  const [browseOpen, setBrowseOpen] = useState(false);

  if (!machine.online) {
    return (
      <section
        data-testid="machine-config-general-card"
        className="rounded-xl border border-line-subtle bg-surface-subtle p-4 space-y-2"
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Sliders className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span>{t("machineConfig.cardHeading")}</span>
        </div>
        <p className="text-[11.5px] text-fg-muted">{t("machineConfig.offlineHint")}</p>
      </section>
    );
  }

  if (legacyUnsupported) {
    return <MachineConfigLegacyFallbackCard />;
  }

  const nameChanged =
    Boolean(config && draft) &&
    draft!.machineName.trim() !== (config!.machine_name ?? "").trim();

  const handleAddRoot = (rawCandidate?: string) => {
    const candidate = (rawCandidate ?? newRootInput).trim();
    if (!draft) return;
    if (!isValidAbsoluteRootInput(candidate)) {
      setRootInputErr(t("machineConfig.errRootAbsolute"));
      return;
    }
    const norm = normalizeRootForCompare(candidate);
    if (draft.allowedRoots.some((r) => normalizeRootForCompare(r) === norm)) {
      setRootInputErr(t("machineConfig.errRootDuplicate"));
      return;
    }
    setRootInputErr("");
    setNewRootInput("");
    setBrowseOpen(false);
    onChangeDraft((prev) =>
      prev ? { ...prev, allowedRoots: [...prev.allowedRoots, candidate] } : prev
    );
  };

  const handleRemoveRoot = (idx: number) => {
    onChangeDraft((prev) => {
      if (!prev || prev.allowedRoots.length <= 1) return prev;
      return {
        ...prev,
        allowedRoots: prev.allowedRoots.filter((_, i) => i !== idx),
      };
    });
  };

  return (
    <section
      data-testid="machine-config-general-card"
      className="rounded-xl border border-line-subtle bg-surface-subtle p-4 space-y-3.5"
    >
      <div>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Sliders className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span>{t("machineConfig.cardHeading")}</span>
        </div>
        <p className="text-[11px] text-fg-muted mt-0.5">
          {t("machineConfig.cardDesc")}
        </p>
      </div>

      {loadError && (
        <div
          role="alert"
          data-testid="machine-config-load-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {loadError}
        </div>
      )}

      {loading && !draft ? (
        <div className="flex items-center gap-2 py-4 text-xs text-fg-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{t("machineConfig.loading")}</span>
        </div>
      ) : draft && config ? (
        <div className="space-y-4">
          {/* Machine Name */}
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <label
                htmlFor="hydra-machine-config-name"
                className="text-[11px] font-medium text-fg-secondary"
              >
                {t("machineConfig.nameLabel")}
              </label>
              {nameChanged && (
                <span
                  data-testid="machine-config-name-unsaved"
                  className="rounded-full border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-medium text-warning"
                >
                  {t("machineConfig.unsavedBadge")}
                </span>
              )}
            </div>
            <input
              id="hydra-machine-config-name"
              type="text"
              data-testid="machine-config-name-input"
              maxLength={64}
              disabled={isReadOnly || saving}
              value={draft.machineName}
              onChange={(e) =>
                onChangeDraft((prev) =>
                  prev ? { ...prev, machineName: e.target.value } : prev
                )
              }
              placeholder={t("machineConfig.namePlaceholder")}
              className="w-full rounded-lg border border-line bg-input px-3 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
            />
          </div>

          {/* Allowed Workspace Roots */}
          <div className="space-y-2">
            <div>
              <div className="text-[11px] font-medium text-fg-secondary">
                {t("machineConfig.rootsLabel")}
              </div>
              <p className="text-[10.5px] text-fg-muted mt-0.5">
                {t("machineConfig.rootsHint")}
              </p>
            </div>

            <div
              data-testid="machine-config-roots-list"
              className="rounded-lg border border-line bg-canvas divide-y divide-line-subtle"
            >
              {draft.allowedRoots.map((root, idx) => {
                const badge = classifyRootBadge(root, config.home_dir);
                const onlyOneLeft = draft.allowedRoots.length <= 1;
                const badgeClass =
                  badge === "fs_root"
                    ? "border-danger-line bg-danger-subtle text-danger"
                    : badge === "home"
                      ? "border-warning-line bg-warning-subtle text-warning"
                      : "border-line-subtle bg-surface-subtle text-fg-secondary";
                const badgeLabel =
                  badge === "fs_root"
                    ? t("machineConfig.rootBadgeFsRoot")
                    : badge === "home"
                      ? t("machineConfig.rootBadgeHome")
                      : t("machineConfig.rootBadgeWorkspace");

                return (
                  <div
                    key={`${root}-${idx}`}
                    data-testid="machine-config-root-row"
                    className="px-2.5 py-2 flex items-center justify-between gap-2 min-w-0"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <FolderOpen className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                      <span
                        className="font-mono text-xs text-fg truncate"
                        title={root}
                      >
                        {root}
                      </span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.25 text-[10px] font-medium ${badgeClass}`}
                      >
                        {badgeLabel}
                      </span>
                    </div>

                    <button
                      type="button"
                      data-testid={`machine-config-remove-root-${idx}`}
                      disabled={isReadOnly || saving || onlyOneLeft}
                      title={
                        onlyOneLeft
                          ? t("machineConfig.removeRootDisabledTitle")
                          : t("machineConfig.removeRootAria", { path: root })
                      }
                      aria-label={t("machineConfig.removeRootAria", { path: root })}
                      onClick={() => handleRemoveRoot(idx)}
                      className="h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md border border-transparent hover:border-danger-line hover:bg-danger-subtle text-fg-muted hover:text-danger disabled:opacity-35 transition"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Add root manual input + Browse */}
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
              <input
                type="text"
                data-testid="machine-config-add-root-input"
                aria-label={t("machineConfig.addRootAria")}
                disabled={isReadOnly || saving}
                value={newRootInput}
                onChange={(e) => {
                  setNewRootInput(e.target.value);
                  if (rootInputErr) setRootInputErr("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddRoot();
                  }
                }}
                placeholder={t("machineConfig.addRootPlaceholder")}
                className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
              />
              <button
                type="button"
                data-testid="machine-config-add-root-btn"
                disabled={isReadOnly || saving || !newRootInput.trim()}
                onClick={() => handleAddRoot()}
                className="h-8 shrink-0 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 text-xs font-medium text-fg transition"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("machineConfig.addRootBtn")}</span>
              </button>
              <button
                type="button"
                data-testid="machine-config-browse-root-btn"
                disabled={isReadOnly || saving}
                onClick={() => setBrowseOpen((o) => !o)}
                className="h-8 shrink-0 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 text-xs font-medium text-fg-secondary hover:text-fg transition"
              >
                <FolderSearch className="h-3.5 w-3.5" />
                <span>
                  {browseOpen
                    ? t("machineConfig.hideBrowseBtn")
                    : t("machineConfig.browseBtn")}
                </span>
              </button>
            </div>

            {rootInputErr && (
              <div
                role="alert"
                data-testid="machine-config-root-input-err"
                className="text-[11px] text-danger"
              >
                {rootInputErr}
              </div>
            )}

            {browseOpen && (
              <div data-testid="machine-config-root-picker">
                <DirectoryPicker
                  client={client}
                  machineId={machine.machine_id}
                  selectedPath={draft.allowedRoots[0] ?? ""}
                  recentPaths={draft.allowedRoots}
                  allowCreateProject={false}
                  onSelectPath={(picked) => handleAddRoot(picked)}
                  onClose={() => setBrowseOpen(false)}
                />
              </div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

interface MachineCLIEnginesPanelProps {
  machine: MachineInfo;
  config: GetMachineConfigResponse | null;
  draft: MachineConfigDraft | null;
  discovery: ReadonlyArray<CLIBinaryDiscoveryItem>;
  cliStatus?: GetMachineCLIStatusResponse | null;
  apiKeys?: ReadonlyArray<MachineAPIKeyItem> | null;
  activeClaudeProviderName?: string | null;
  cliActionError?: string;
  checkingUpdates?: boolean;
  batchUpdate?: BatchCLIUpdateState | null;
  startingInstall?: boolean;
  cancellingJob?: boolean;
  quickEnablingCli?: string | null;
  loadingConfig: boolean;
  rescanning: boolean;
  legacyUnsupported: boolean;
  loadError: string;
  isReadOnly: boolean;
  saving: boolean;
  onRescan: () => void;
  onCheckUpdates?: () => void;
  onStartBatchUpdateAll?: () => void;
  onCancelBatchUpdate?: () => void;
  onDismissBatchUpdate?: () => void;
  onChangeDraft: React.Dispatch<React.SetStateAction<MachineConfigDraft | null>>;
  onStartInstall?: (cli: string, action: "install" | "update", useProxy?: boolean) => void;
  onCancelInstall?: (jobId?: string) => void;
  onQuickEnableCLI?: (cli: string, job: CLIInstallJobSnapshot) => void;
  onOpenGeneralTab?: () => void;
  onOpenAccountsTab?: (subtab?: AccountsSubTab) => void;
}

export function MachineCLIEnginesPanel({
  machine,
  config,
  draft,
  discovery,
  cliStatus = null,
  apiKeys = null,
  activeClaudeProviderName = null,
  cliActionError = "",
  checkingUpdates = false,
  batchUpdate = null,
  startingInstall = false,
  cancellingJob = false,
  quickEnablingCli = null,
  loadingConfig,
  rescanning,
  legacyUnsupported,
  loadError,
  isReadOnly,
  saving,
  onRescan,
  onCheckUpdates,
  onStartBatchUpdateAll,
  onCancelBatchUpdate,
  onDismissBatchUpdate,
  onChangeDraft,
  onStartInstall,
  onCancelInstall,
  onQuickEnableCLI,
  onOpenGeneralTab,
  onOpenAccountsTab,
}: MachineCLIEnginesPanelProps) {
  const { t } = useTranslation();
  const [expandedAdvanced, setExpandedAdvanced] = useState<Record<string, boolean>>({});
  const [confirmFullAccessCli, setConfirmFullAccessCli] = useState<string | null>(null);
  const [confirmMajorUpdate, setConfirmMajorUpdate] = useState<{
    item: MachineCLIItemStatus;
    useProxy?: boolean;
  } | null>(null);

  if (!machine.online) {
    return (
      <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted">
        {t("machineConfig.offlineHint")}
      </div>
    );
  }

  if (legacyUnsupported) {
    return <MachineConfigLegacyFallbackCard />;
  }

  const updatePolicy = (
    cli: string,
    updater: (prev: MachineCLIPolicyDraft) => MachineCLIPolicyDraft
  ) => {
    onChangeDraft((prev) => {
      if (!prev) return prev;
      const cur = prev.cliPolicies[cli] ?? {
        binary_path: "",
        default_permission: "default",
        allow_full_access: true,
        allowed_models_text: "",
        disable_native_runtime: false,
      };
      return {
        ...prev,
        cliPolicies: {
          ...prev.cliPolicies,
          [cli]: updater(cur),
        },
      };
    });
  };

  const toggleCliEnabled = (cli: string) => {
    onChangeDraft((prev) => {
      if (!prev) return prev;
      const exists = prev.enabledClis.includes(cli);
      const next = exists
        ? prev.enabledClis.filter((c) => c !== cli)
        : [...prev.enabledClis, cli];
      return { ...prev, enabledClis: next };
    });
  };

  const handleAllowFullAccessChange = (cli: string, nextVal: boolean) => {
    if (nextVal) {
      // false -> true requires explicit high-risk confirmation
      setConfirmFullAccessCli(cli);
      return;
    }
    // true -> false applies immediately without confirmation, downgrading full-access default permission
    updatePolicy(cli, (cur) => ({
      ...cur,
      allow_full_access: false,
      default_permission:
        cur.default_permission === "full-access" ? "default" : cur.default_permission,
    }));
  };

  const formatSourceLabel = (source: string): string => {
    if (Object.hasOwn(CLI_SOURCE_KEYS, source)) {
      return t(CLI_SOURCE_KEYS[source]!);
    }
    return source;
  };

  const clis = config ? orderedCLIsForConfig(config) : [];
  const descriptorMap = new Map<string, CLIDescriptorView>();
  for (const d of cliStatus?.cli_descriptors ?? []) {
    descriptorMap.set(d.id, d);
  }
  for (const d of config?.cli_descriptors ?? []) {
    descriptorMap.set(d.id, d);
  }

  return (
    <div data-testid="machine-cli-engines-panel" className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Cpu className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("machineConfig.clisHeading")}</span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            {t("machineConfig.clisDesc")}
          </p>
        </div>

        <button
          type="button"
          data-testid="cli-engines-rescan-btn"
          disabled={rescanning || loadingConfig}
          onClick={onRescan}
          className="h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
        >
          <RefreshCw className={`h-3 w-3 ${rescanning ? "animate-spin" : ""}`} />
          <span>
            {rescanning
              ? t("machineConfig.rescanningBtn")
              : cliStatus
                ? t("machineConfig.redetectAllBtn")
                : t("machineConfig.rescanBtn")}
          </span>
        </button>
      </div>

      {cliStatus && (
        <MachineCLIEnvSummaryBar
          cliStatus={cliStatus}
          isReadOnly={isReadOnly}
          checkingUpdates={checkingUpdates}
          startingInstall={startingInstall}
          cancellingJob={cancellingJob}
          batchUpdate={batchUpdate}
          onCheckUpdates={onCheckUpdates}
          onStartBatchUpdateAll={onStartBatchUpdateAll}
          onCancelBatchUpdate={onCancelBatchUpdate}
          onDismissBatchUpdate={onDismissBatchUpdate}
          onOpenGeneralTab={onOpenGeneralTab}
        />
      )}

      {cliActionError && (
        <div
          role="alert"
          data-testid="cli-install-action-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {cliActionError}
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {loadError}
        </div>
      )}

      {draft && draft.enabledClis.length === 0 && (
        <div
          role="status"
          data-testid="cli-engines-empty-warning"
          className="rounded-xl border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning flex items-start gap-2"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{t("machineConfig.noEnabledClisWarning")}</span>
        </div>
      )}

      {loadingConfig && !draft ? (
        <div className="flex items-center gap-2 py-6 text-xs text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("machineConfig.loading")}</span>
        </div>
      ) : draft && config ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {clis.map((cli) => {
            const descriptor = descriptorMap.get(cli);
            const label = getCLIVisualMeta(cli, descriptor).displayName;
            const enabled = draft.enabledClis.includes(cli);
            const policy = draft.cliPolicies[cli] ?? {
              binary_path: "",
              default_permission: "default",
              allow_full_access: true,
              allowed_models_text: "",
              disable_native_runtime: false,
            };
            const disc = findDiscoveryItemForCLI(discovery, cli);
            const cliStatusItem = findCLIStatusItem(cliStatus, cli);
            const cliJob = getJobForCLI(cliStatus, cli);
            const otherJobRunning = Boolean(
              cliStatus?.active_job &&
                cliStatus.active_job.status === "running" &&
                cliStatus.active_job.cli !== cli
            );
            const versionBadge = formatCLIVersionBadge(
              cliStatusItem?.version ||
                (cliJob?.status === "succeeded" ? cliJob.version : undefined)
            );
            const latestVersionBadge = formatCLIVersionBadge(cliStatusItem?.latest_version);
            const hasUpdateBadge = Boolean(
              cliStatusItem?.installed &&
                cliStatusItem.update_available &&
                latestVersionBadge
            );
            const isMajorUpdate =
              hasUpdateBadge && cliStatusItem?.update_bump_kind === "major";
            const isManagedExternally =
              cli === "agy" &&
              cliStatusItem?.install_strategy === "guided_copy" &&
              !cliStatusItem.install_prereq_missing &&
              cliStatusItem.update_check_status === "unsupported";
            const candidates = disc?.candidates ?? [];
            const origConfiguredPath =
              config.cli_policies?.[cli]?.binary_path ||
              disc?.configured_binary_path ||
              "";
            const hasCustomNonCandidateConfigured =
              Boolean(origConfiguredPath) &&
              !candidates.some((c) => c.path === origConfiguredPath);
            const isDetected = Boolean(
              cliStatusItem?.installed ||
                disc?.auto_resolved_path ||
                candidates.length > 0 ||
                (origConfiguredPath && disc?.configured_valid)
            );
            const advOpen = Boolean(expandedAdvanced[cli]);

            const statusBadge = !enabled
              ? {
                  label: t("machineConfig.cliStatusDisabled"),
                  className: "border-line bg-hover text-fg-muted",
                }
              : isDetected
                ? {
                    label: t("machineConfig.cliStatusReady"),
                    className: "border-success-line bg-success-subtle text-success",
                  }
                : {
                    label: t("machineConfig.cliStatusNotFound"),
                    className: "border-line bg-hover text-fg-muted",
                  };

            return (
              <div
                key={cli}
                data-testid={`cli-engine-card-${cli}`}
                className={`rounded-xl border p-3.5 flex flex-col gap-3 min-w-0 transition ${
                  enabled
                    ? "border-line bg-surface-subtle"
                    : "border-line-subtle bg-canvas opacity-80"
                }`}
              >
                {/* Header: CLI Name + Status Badge + Version Capsule + Enable Toggle */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className="text-xs font-semibold text-fg truncate">
                      {label}
                    </span>
                    <span
                      data-testid={`cli-engine-status-${cli}`}
                      className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${statusBadge.className}`}
                    >
                      {statusBadge.label}
                    </span>
                    {hasUpdateBadge ? (
                      <span
                        data-testid={`cli-update-badge-${cli}`}
                        title={`${cliStatusItem?.version || ""} → ${cliStatusItem?.latest_version || ""}`}
                        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-mono shrink-0 ${
                          isMajorUpdate
                            ? "border-warning-line bg-warning-subtle text-warning"
                            : "border-info-line bg-info-subtle text-info"
                        }`}
                      >
                        <span data-testid={`cli-engine-version-${cli}`}>
                          {versionBadge || cliStatusItem?.version}
                        </span>
                        <span aria-hidden="true">→</span>
                        <span>{latestVersionBadge}</span>
                      </span>
                    ) : versionBadge ? (
                      <span
                        data-testid={`cli-engine-version-${cli}`}
                        title={cliStatusItem?.version || cliJob?.version}
                        className="rounded-md border border-line-subtle bg-canvas px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary shrink-0"
                      >
                        {versionBadge}
                      </span>
                    ) : null}
                    {isMajorUpdate && (
                      <span
                        data-testid={`cli-major-badge-${cli}`}
                        className="rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-semibold text-warning shrink-0"
                      >
                        {t("machineConfig.cliMajorBadge")}
                      </span>
                    )}
                    {isManagedExternally && (
                      <span
                        data-testid={`cli-managed-externally-${cli}`}
                        className="rounded-md border border-line-subtle bg-canvas px-1.5 py-0.5 text-[10px] text-fg-muted shrink-0"
                      >
                        {t("machineConfig.cliManagedExternally")}
                      </span>
                    )}
                  </div>

                  <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary cursor-pointer shrink-0">
                    <input
                      type="checkbox"
                      data-testid={`cli-engine-enable-${cli}`}
                      checked={enabled}
                      disabled={isReadOnly || saving}
                      onChange={() => toggleCliEnabled(cli)}
                      className="h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent"
                    />
                    <span>{t("machineConfig.cliEnableLabel")}</span>
                  </label>
                </div>

                {/* Controlled Binary Path Select (ZERO free text input) */}
                <div className="space-y-1">
                  <label
                    htmlFor={`hydra-cli-binary-${cli}`}
                    className="block text-[11px] font-medium text-fg-secondary"
                  >
                    {t("machineConfig.cliBinaryLabel")}
                  </label>
                  <select
                    id={`hydra-cli-binary-${cli}`}
                    data-testid={`cli-engine-binary-${cli}`}
                    disabled={isReadOnly || saving}
                    value={policy.binary_path}
                    onChange={(e) =>
                      updatePolicy(cli, (cur) => ({
                        ...cur,
                        binary_path: e.target.value,
                      }))
                    }
                    className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg focus:border-accent-line focus:outline-none disabled:opacity-50"
                  >
                    <option value="">
                      {disc?.auto_resolved_path
                        ? t("machineConfig.cliBinaryAuto", {
                            path: disc.auto_resolved_path,
                          })
                        : t("machineConfig.cliBinaryAutoNotFound")}
                    </option>
                    {candidates.map((cand) => (
                      <option key={cand.path} value={cand.path}>
                        {cand.path} ({formatSourceLabel(cand.source)})
                      </option>
                    ))}
                    {hasCustomNonCandidateConfigured && (
                      <option value={origConfiguredPath}>
                        {t("machineConfig.cliBinaryCustomReadonly", {
                          path: origConfiguredPath,
                        })}
                      </option>
                    )}
                  </select>
                  <p className="text-[10px] text-fg-muted leading-snug">
                    {t("machineConfig.cliBinaryHint")}
                  </p>
                </div>

                {/* Default Permission Select */}
                <div className="space-y-1">
                  <label
                    htmlFor={`hydra-cli-perm-${cli}`}
                    className="block text-[11px] font-medium text-fg-secondary"
                  >
                    {t("machineConfig.cliDefaultPermLabel")}
                  </label>
                  <select
                    id={`hydra-cli-perm-${cli}`}
                    data-testid={`cli-engine-permission-${cli}`}
                    disabled={isReadOnly || saving}
                    value={policy.default_permission}
                    onChange={(e) =>
                      updatePolicy(cli, (cur) => ({
                        ...cur,
                        default_permission: e.target.value,
                      }))
                    }
                    className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:border-accent-line focus:outline-none disabled:opacity-50"
                  >
                    <option value="read-only">{t("machineConfig.cliPerm.readOnly")}</option>
                    <option value="default">{t("machineConfig.cliPerm.default")}</option>
                    <option value="workspace-write">
                      {t("machineConfig.cliPerm.workspaceWrite")}
                    </option>
                    <option value="full-access" disabled={!policy.allow_full_access}>
                      {t("machineConfig.cliPerm.fullAccess")}
                    </option>
                  </select>
                </div>

                {/* Allow Full Access Toggle */}
                <label className="flex items-start gap-2 rounded-lg border border-line-subtle bg-canvas px-2.5 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid={`cli-engine-full-access-${cli}`}
                    checked={policy.allow_full_access}
                    disabled={isReadOnly || saving}
                    onChange={(e) =>
                      handleAllowFullAccessChange(cli, e.target.checked)
                    }
                    className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-fg">
                      {t("machineConfig.cliAllowFullAccessLabel")}
                    </div>
                    <p className="text-[10px] text-fg-muted leading-snug">
                      {t("machineConfig.cliAllowFullAccessHint")}
                    </p>
                  </div>
                </label>

                {/* Collapsible Advanced */}
                <div className="border-t border-line-subtle pt-2">
                  <button
                    type="button"
                    data-testid={`cli-engine-advanced-toggle-${cli}`}
                    aria-expanded={advOpen}
                    onClick={() =>
                      setExpandedAdvanced((prev) => ({ ...prev, [cli]: !prev[cli] }))
                    }
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
                  >
                    {advOpen ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    <span>{t("machineConfig.cliAdvancedToggle")}</span>
                  </button>

                  {advOpen && (
                    <div
                      data-testid={`cli-engine-advanced-${cli}`}
                      className="mt-2 space-y-2.5"
                    >
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          data-testid={`cli-engine-disable-native-${cli}`}
                          checked={policy.disable_native_runtime}
                          disabled={isReadOnly || saving}
                          onChange={(e) =>
                            updatePolicy(cli, (cur) => ({
                              ...cur,
                              disable_native_runtime: e.target.checked,
                            }))
                          }
                          className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-fg-secondary">
                            {t("machineConfig.cliDisableNativeLabel")}
                          </div>
                          <p className="text-[10px] text-fg-muted leading-snug">
                            {t("machineConfig.cliDisableNativeHint")}
                          </p>
                        </div>
                      </label>

                      <div className="space-y-1">
                        <label
                          htmlFor={`hydra-cli-models-${cli}`}
                          className="block text-[11px] font-medium text-fg-secondary"
                        >
                          {t("machineConfig.cliAllowedModelsLabel")}
                        </label>
                        <input
                          id={`hydra-cli-models-${cli}`}
                          type="text"
                          data-testid={`cli-engine-allowed-models-${cli}`}
                          disabled={isReadOnly || saving}
                          value={policy.allowed_models_text}
                          onChange={(e) =>
                            updatePolicy(cli, (cur) => ({
                              ...cur,
                              allowed_models_text: e.target.value,
                            }))
                          }
                          placeholder={t("machineConfig.cliAllowedModelsPlaceholder")}
                          className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Stage 0/2: Compact Auth Readiness / Active Claude Provider & Direct Jump to CLI Accounts */}
                <MachineCLIAuthHintRow
                  cli={cli}
                  descriptor={descriptor}
                  apiKeys={apiKeys}
                  activeClaudeProviderName={activeClaudeProviderName}
                  onOpenAccountsTab={onOpenAccountsTab}
                />

                {/* Phase 2: One-Click Install / Guided Copy / Streaming Logs / Post-Install Guide */}
                {(cliStatusItem || cliJob) && onStartInstall && onCancelInstall && onQuickEnableCLI && (
                  <MachineCLIInstallCardSection
                    cli={cli}
                    descriptor={descriptor}
                    cliItem={cliStatusItem}
                    proxy={cliStatus?.proxy}
                    job={cliJob}
                    otherJobRunning={
                      otherJobRunning ||
                      (Boolean(batchUpdate?.running) && batchUpdate?.currentCli !== cli)
                    }
                    isReadOnly={isReadOnly}
                    savingConfig={saving}
                    startingInstall={startingInstall}
                    cancellingJob={cancellingJob}
                    quickEnabling={quickEnablingCli === cli}
                    showEnableCta={shouldOfferPostInstallEnable(
                      cli,
                      config,
                      cliStatusItem,
                      cliJob
                    )}
                    onStartInstall={onStartInstall}
                    onRequestMajorUpdate={(item, useProxy) =>
                      setConfirmMajorUpdate({ item, useProxy })
                    }
                    onCancelInstall={onCancelInstall}
                    onRedetect={onRescan}
                    onQuickEnable={onQuickEnableCLI}
                    onOpenAccountsTab={onOpenAccountsTab}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Major CLI update confirmation dialog */}
      <MajorCLIUpdateConfirmDialog
        open={confirmMajorUpdate !== null}
        cliItem={confirmMajorUpdate?.item ?? null}
        cliDisplayName={
          confirmMajorUpdate
            ? getCLIVisualMeta(
                confirmMajorUpdate.item.cli,
                descriptorMap.get(confirmMajorUpdate.item.cli)
              ).displayName
            : undefined
        }
        submitting={startingInstall}
        onCancel={() => setConfirmMajorUpdate(null)}
        onConfirm={() => {
          if (!confirmMajorUpdate) return;
          const { item, useProxy } = confirmMajorUpdate;
          setConfirmMajorUpdate(null);
          onStartInstall?.(item.cli, "update", useProxy);
        }}
      />

      {/* High-risk confirmation dialog for enabling Allow Full Access (false -> true) */}
      {confirmFullAccessCli && (
        <div
          data-testid="cli-full-access-confirm-backdrop"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
          onClick={() => setConfirmFullAccessCli(null)}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            data-testid="cli-full-access-confirm-dialog"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-warning-line bg-surface shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="h-8 w-8 rounded-lg border border-warning-line bg-warning-subtle text-warning shrink-0 flex items-center justify-center">
                <ShieldAlert className="h-4 w-4" />
              </div>
              <div className="min-w-0 space-y-1">
                <h3 className="text-sm font-semibold text-fg">
                  {t("machineConfig.cliFullAccessConfirmTitle", {
                    cli: MACHINE_CLI_LABELS[confirmFullAccessCli] ?? confirmFullAccessCli,
                  })}
                </h3>
                <p className="text-xs text-fg-secondary leading-relaxed">
                  {t("machineConfig.cliFullAccessConfirmDesc", {
                    cli: MACHINE_CLI_LABELS[confirmFullAccessCli] ?? confirmFullAccessCli,
                  })}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="cli-full-access-cancel-btn"
                onClick={() => setConfirmFullAccessCli(null)}
                className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="cli-full-access-confirm-btn"
                onClick={() => {
                  const cli = confirmFullAccessCli;
                  setConfirmFullAccessCli(null);
                  updatePolicy(cli, (cur) => ({ ...cur, allow_full_access: true }));
                }}
                className="h-8 rounded-lg border border-warning-line bg-warning-subtle hover:opacity-90 px-3.5 text-xs font-semibold text-warning transition"
              >
                {t("machineConfig.cliFullAccessConfirmBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface MachineConfigSaveBarProps {
  dirty: boolean;
  saving: boolean;
  isReadOnly: boolean;
  saveError: string;
  saveNotice: string;
  saveWarnings: ReadonlyArray<string>;
  onReset: () => void;
  onSave: () => void;
}

export function MachineConfigSaveBar({
  dirty,
  saving,
  isReadOnly,
  saveError,
  saveNotice,
  saveWarnings,
  onReset,
  onSave,
}: MachineConfigSaveBarProps) {
  const { t } = useTranslation();

  return (
    <div data-testid="machine-config-save-bar" className="space-y-2">
      {isReadOnly && (
        <div
          data-testid="machine-config-readonly-hint"
          className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-[11px] text-warning flex items-center gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>{t("machineConfig.readOnlyHint")}</span>
        </div>
      )}

      {saveError && (
        <div
          role="alert"
          data-testid="machine-config-save-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-words"
        >
          {saveError}
        </div>
      )}

      {saveNotice && (
        <div
          role="status"
          data-testid="machine-config-saved-notice"
          className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center gap-2"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{saveNotice}</span>
        </div>
      )}

      {saveWarnings.length > 0 && (
        <div
          role="status"
          data-testid="machine-config-warnings"
          className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-[11px] text-warning space-y-1"
        >
          {saveWarnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{w}</span>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-line-subtle bg-surface-subtle px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-fg-muted">
          {dirty ? t("machineConfig.unsavedChangesCount") : t("machineConfig.allSavedHint")}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="machine-config-reset-btn"
            disabled={!dirty || saving}
            onClick={onReset}
            className="h-8 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-3 text-xs font-medium text-fg-secondary transition"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t("machineConfig.resetBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="machine-config-save-btn"
            disabled={!dirty || saving || isReadOnly}
            onClick={onSave}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 text-xs font-semibold text-accent-fg transition"
          >
            {saving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            <span>
              {saving ? t("machineConfig.savingBtn") : t("machineConfig.saveBtn")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
