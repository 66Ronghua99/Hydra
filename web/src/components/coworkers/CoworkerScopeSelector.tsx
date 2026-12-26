import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  FolderGit2,
  FolderOpen,
  FolderSearch,
  Globe,
} from "lucide-react";
import type {
  CoworkerScopeSummary,
  HydraClient,
  VaultKeyManager,
} from "@hydra/protocol";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import { shortenPathLabel } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export type CoworkerScopeMode = "global" | "project";

export interface CoworkerScopeSelection {
  scopeMode: CoworkerScopeMode;
  scopeRoot: string;
}

export interface CoworkerScopeSelectorProps {
  client: HydraClient;
  machineId: string;
  scopeMode: CoworkerScopeMode;
  scopeRoot: string;
  knownScopes: ReadonlyArray<CoworkerScopeSummary>;
  /** Optional coworker ID slug shown in the real-time disk path preview. */
  coworkerIdPreview?: string;
  disabled?: boolean;
  testIdPrefix?: string;
  vault?: VaultKeyManager;
  onRequestUnlock?: () => void;
  machineReadOnly?: boolean;
  onChange: (next: CoworkerScopeSelection) => void;
}

export function buildScopeDiskPathPreview(
  scopeMode: CoworkerScopeMode,
  scopeRoot: string,
  coworkerIdPreview?: string
): string {
  const idPart = coworkerIdPreview?.trim() || "<id>";
  if (scopeMode === "global") {
    return `~/.hydra/coworkers/${idPart}`;
  }
  const cleaned = normalizeDirPath(scopeRoot);
  if (!cleaned) {
    return `<project>/.hydra/coworkers/${idPart}`;
  }
  const sep = cleaned.includes("\\") && !cleaned.includes("/") ? "\\" : "/";
  return `${cleaned}${sep}.hydra${sep}coworkers${sep}${idPart}`;
}

export function isScopeSelectionValid(
  scopeMode: CoworkerScopeMode,
  scopeRoot: string
): boolean {
  if (scopeMode === "global") return true;
  return normalizeDirPath(scopeRoot).length > 0;
}

export function CoworkerScopeSelector({
  client,
  machineId,
  scopeMode,
  scopeRoot,
  knownScopes,
  coworkerIdPreview,
  disabled = false,
  testIdPrefix = "coworker-scope",
  vault,
  onRequestUnlock,
  machineReadOnly = false,
  onChange,
}: CoworkerScopeSelectorProps) {
  const { t } = useTranslation();
  const [pickerOpen, setPickerOpen] = useState(false);

  const normalizedRoot = normalizeDirPath(scopeRoot);

  const scopeOptions = useMemo(() => {
    const map = new Map<string, CoworkerScopeSummary>();
    for (const s of knownScopes) {
      const norm = normalizeDirPath(s.scope_root);
      if (!norm) continue;
      map.set(norm, { ...s, scope_root: norm });
    }
    if (normalizedRoot && !map.has(normalizedRoot)) {
      map.set(normalizedRoot, {
        scope_root: normalizedRoot,
        name: pathBaseName(normalizedRoot, normalizedRoot) || normalizedRoot,
        is_git_repo: false,
        coworker_count: 0,
      });
    }
    return Array.from(map.values());
  }, [knownScopes, normalizedRoot]);

  const recentPaths = useMemo(
    () => scopeOptions.map((s) => s.scope_root),
    [scopeOptions]
  );

  const pathPreview = buildScopeDiskPathPreview(
    scopeMode,
    normalizedRoot,
    coworkerIdPreview
  );
  const missingProjectPath = scopeMode === "project" && !normalizedRoot;

  const handleSelectMode = (nextMode: CoworkerScopeMode) => {
    if (disabled) return;
    if (nextMode === "global") {
      setPickerOpen(false);
      onChange({ scopeMode: "global", scopeRoot: "" });
      return;
    }
    const fallbackRoot = normalizedRoot || scopeOptions[0]?.scope_root || "";
    onChange({ scopeMode: "project", scopeRoot: fallbackRoot });
  };

  const handleSelectKnownScope = (nextRoot: string) => {
    if (disabled) return;
    onChange({
      scopeMode: "project",
      scopeRoot: normalizeDirPath(nextRoot),
    });
  };

  return (
    <div
      data-testid={`${testIdPrefix}-selector`}
      className="rounded-xl border border-line bg-canvas p-3 flex flex-col gap-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold text-fg">
            {t("scope.selectorTitle")}
          </div>
          <p className="text-[11px] text-fg-muted">
            {scopeMode === "global"
              ? t("scope.globalHint")
              : t("scope.projectHint")}
          </p>
        </div>

        {/* Two-segment Global vs Project-Local switcher */}
        <div
          role="radiogroup"
          aria-label={t("scope.selectorTitle")}
          className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5 shrink-0"
        >
          <button
            type="button"
            role="radio"
            aria-checked={scopeMode === "global"}
            disabled={disabled}
            data-testid={`${testIdPrefix}-global-btn`}
            onClick={() => handleSelectMode("global")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
              scopeMode === "global"
                ? "bg-surface text-fg shadow-xs border border-line-subtle"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            <Globe className="h-3 w-3 shrink-0" />
            <span>{t("roster.scopeGlobal")}</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={scopeMode === "project"}
            disabled={disabled}
            data-testid={`${testIdPrefix}-project-btn`}
            onClick={() => handleSelectMode("project")}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
              scopeMode === "project"
                ? "bg-surface text-fg shadow-xs border border-line-subtle"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            <FolderGit2 className="h-3 w-3 shrink-0" />
            <span>{t("roster.scopeRepo")}</span>
          </button>
        </div>
      </div>

      {/* Project-Local directory quick-select + DirectoryPicker browse */}
      {scopeMode === "project" && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
            <select
              aria-label={t("scope.selectProjectAria")}
              data-testid={`${testIdPrefix}-project-select`}
              disabled={disabled}
              value={normalizedRoot}
              onChange={(e) => handleSelectKnownScope(e.target.value)}
              className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
            >
              <option value="">{t("scope.selectProjectPlaceholder")}</option>
              {scopeOptions.map((s) => {
                const gitTag = s.is_git_repo ? " [Git]" : "";
                const countTag =
                  s.coworker_count > 0 ? ` (${s.coworker_count})` : "";
                return (
                  <option key={s.scope_root} value={s.scope_root}>
                    {s.name}
                    {gitTag} — {shortenPathLabel(s.scope_root)}
                    {countTag}
                  </option>
                );
              })}
            </select>

            <button
              type="button"
              disabled={disabled || !machineId}
              data-testid={`${testIdPrefix}-browse-btn`}
              onClick={() => setPickerOpen((o) => !o)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
            >
              <FolderSearch className="h-3.5 w-3.5 shrink-0" />
              <span>{t("scope.browseBtn")}</span>
            </button>
          </div>

          {pickerOpen && machineId && (
            <div data-testid={`${testIdPrefix}-dir-picker`}>
              <DirectoryPicker
                client={client}
                machineId={machineId}
                selectedPath={normalizedRoot}
                recentPaths={recentPaths}
                vault={vault}
                onRequestUnlock={onRequestUnlock}
                machineReadOnly={machineReadOnly || disabled}
                allowCreateProject={Boolean(vault)}
                onSelectPath={(picked) => {
                  const norm = normalizeDirPath(picked);
                  setPickerOpen(false);
                  if (norm) {
                    onChange({ scopeMode: "project", scopeRoot: norm });
                  }
                }}
                onClose={() => setPickerOpen(false)}
              />
            </div>
          )}

          {missingProjectPath && (
            <div
              role="status"
              data-testid={`${testIdPrefix}-missing-path`}
              className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-1.5 text-[11px] text-warning flex items-center gap-1.5"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{t("scope.missingProjectPathHint")}</span>
            </div>
          )}
        </div>
      )}

      {/* Real-time exact disk path preview */}
      <div
        data-testid={`${testIdPrefix}-path-preview`}
        title={pathPreview}
        className="flex items-center gap-1.5 rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 text-[11px] text-fg-muted min-w-0"
      >
        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-fg-faint" />
        <span className="shrink-0">{t("scope.diskPathLabel")}</span>
        <code className="font-mono text-[10.5px] text-fg-secondary truncate">
          {pathPreview}
        </code>
      </div>
    </div>
  );
}
