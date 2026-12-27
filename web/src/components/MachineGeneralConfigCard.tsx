import React, { useState } from "react";
import {
  FolderOpen,
  FolderSearch,
  Info,
  Loader2,
  Plus,
  Sliders,
  Trash2,
} from "lucide-react";
import type { GetMachineConfigResponse, HydraClient, MachineInfo } from "@hydra/protocol";
import { DirectoryPicker } from "./DirectoryPicker.js";
import {
  classifyRootBadge,
  isValidAbsoluteRootInput,
  normalizeRootForCompare,
  type MachineConfigDraft,
} from "./machineConfigHelpers.js";
import { useTranslation } from "../i18n/index.js";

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
        <p className="text-[11px] text-fg-muted mt-0.5">{t("machineConfig.cardDesc")}</p>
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
              <p className="text-[10.5px] text-fg-muted mt-0.5">{t("machineConfig.rootsHint")}</p>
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
                      <span className="font-mono text-xs text-fg truncate" title={root}>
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
                  {browseOpen ? t("machineConfig.hideBrowseBtn") : t("machineConfig.browseBtn")}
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
