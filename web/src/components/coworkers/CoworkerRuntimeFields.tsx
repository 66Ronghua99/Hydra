import React, { useMemo } from "react";
import { Info, Loader2 } from "lucide-react";
import type { CLICatalog } from "@hydra/protocol";
import {
  COWORKER_CLI_OPTIONS,
  COWORKER_PERMISSION_OPTIONS,
} from "./coworkerUtils.js";
import {
  buildEffortSelectOptions,
  buildModelSelectOptions,
  getAvailableEffortsForModel,
  isEffortSelectDisabled,
  isModelSelectDisabled,
} from "./useCoworkerCliCatalog.js";
import { useTranslation } from "../../i18n/index.js";
import {
  normalizePermissionMode,
  permissionModeDescriptionKey,
} from "../../utils/permissionModes.js";

export interface CoworkerRuntimeFieldsProps {
  cli: string;
  model: string;
  effort: string;
  cliPermission?: string;
  showPermission?: boolean;
  mode: "create" | "edit";
  layout?: "two-col" | "three-col";
  catalog: CLICatalog | null;
  catalogLoading: boolean;
  catalogError: string;
  catalogReadyForCli: boolean;
  disabled?: boolean;
  cliAriaLabel?: string;
  modelAriaLabel?: string;
  effortAriaLabel?: string;
  permissionAriaLabel?: string;
  onCliChange: (nextCli: string) => void;
  onModelChange: (nextModel: string) => void;
  onEffortChange: (nextEffort: string) => void;
  onPermissionChange?: (nextPermission: string) => void;
}

export function CoworkerRuntimeFields({
  cli,
  model,
  effort,
  cliPermission = "default",
  showPermission = false,
  mode,
  layout = "two-col",
  catalog,
  catalogLoading,
  catalogError,
  catalogReadyForCli,
  disabled = false,
  cliAriaLabel,
  modelAriaLabel,
  effortAriaLabel,
  permissionAriaLabel,
  onCliChange,
  onModelChange,
  onEffortChange,
  onPermissionChange,
}: CoworkerRuntimeFieldsProps) {
  const { t } = useTranslation();

  const cliOptions = useMemo(() => {
    const base: string[] = [...COWORKER_CLI_OPTIONS];
    const trimmed = cli.trim();
    if (trimmed && !base.includes(trimmed)) {
      return [trimmed, ...base];
    }
    return base;
  }, [cli]);

  const modelOptions = useMemo(
    () =>
      buildModelSelectOptions(catalog, catalogLoading, model, {
        cliDefault: t("runtime.cliDefault"),
        formatCurrent: (value) => t("runtime.currentConfigOption", { value }),
      }),
    [catalog, catalogLoading, model, t]
  );

  const effortOptions = useMemo(
    () =>
      buildEffortSelectOptions(catalog, catalogLoading, model, effort, {
        defaultLabel: t("runtime.effortDefault"),
        formatCurrent: (value) => t("runtime.currentConfigOption", { value }),
      }),
    [catalog, catalogLoading, model, effort, t]
  );

  const modelDisabled =
    disabled || isModelSelectDisabled(catalog, catalogLoading, model);
  const effortDisabled =
    disabled || isEffortSelectDisabled(catalog, catalogLoading, model, effort);

  const availableEfforts = useMemo(
    () => getAvailableEffortsForModel(catalog, model),
    [catalog, model]
  );

  const fullAccessDisallowed =
    catalogReadyForCli && catalog !== null && catalog.allow_full_access === false;

  const showCatalogUnavailableHint =
    catalogReadyForCli &&
    !catalogLoading &&
    (catalog === null || Boolean(catalogError) || catalog.native_supported === false);

  const showCatalogEmptyHint =
    catalogReadyForCli &&
    !catalogLoading &&
    !showCatalogUnavailableHint &&
    catalog !== null &&
    catalog.models.length === 0;

  const showNoEffortsHint =
    catalogReadyForCli &&
    !catalogLoading &&
    !showCatalogUnavailableHint &&
    catalog !== null &&
    catalog.models.length > 0 &&
    availableEfforts.length === 0 &&
    effort.trim() === "";

  const showFullAccessDowngradeHint =
    showPermission &&
    mode === "edit" &&
    fullAccessDisallowed &&
    cliPermission === "full-access";

  const gridClass =
    layout === "three-col"
      ? "grid grid-cols-1 sm:grid-cols-3 gap-3"
      : "grid grid-cols-1 sm:grid-cols-2 gap-3";

  const selectClass =
    "w-full min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-60 disabled:cursor-not-allowed";

  return (
    <div className="flex flex-col gap-2.5">
      <div className={gridClass}>
        {/* Runtime CLI */}
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("profile.fieldCli")}
          </span>
          <select
            aria-label={cliAriaLabel}
            data-testid="runtime-cli-select"
            value={cli}
            disabled={disabled}
            onChange={(e) => onCliChange(e.target.value)}
            className={selectClass}
          >
            {cliOptions.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>

        {/* Model */}
        <label className="flex flex-col gap-1 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary">
            <span>{t("runtime.fieldModel")}</span>
            {catalogLoading && (
              <Loader2
                aria-hidden="true"
                className="h-3 w-3 animate-spin text-fg-muted"
              />
            )}
          </span>
          <select
            aria-label={modelAriaLabel}
            data-testid="runtime-model-select"
            value={model}
            disabled={modelDisabled}
            onChange={(e) => onModelChange(e.target.value)}
            className={selectClass}
          >
            {modelOptions.map((opt) => (
              <option key={opt.value || "__cli_default__"} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        {/* Reasoning Effort */}
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("profile.fieldEffort")}
          </span>
          <select
            aria-label={effortAriaLabel}
            data-testid="runtime-effort-select"
            value={effort}
            disabled={effortDisabled}
            onChange={(e) => onEffortChange(e.target.value)}
            className={selectClass}
          >
            {effortOptions.map((opt) => (
              <option key={opt.value || "__effort_default__"} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        {/* Optional CLI Permission */}
        {showPermission && onPermissionChange && (
          <label className="flex flex-col gap-1 min-w-0">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldPermission")}
            </span>
            <select
              aria-label={permissionAriaLabel}
              data-testid="runtime-permission-select"
              value={cliPermission}
              disabled={disabled}
              onChange={(e) => onPermissionChange(e.target.value)}
              className={selectClass}
            >
              {COWORKER_PERMISSION_OPTIONS.map((perm) => {
                const isDisabledFullAccess =
                  perm === "full-access" && fullAccessDisallowed;
                return (
                  <option
                    key={perm}
                    value={perm}
                    disabled={isDisabledFullAccess}
                  >
                    {isDisabledFullAccess
                      ? t("runtime.fullAccessDisabledOption")
                      : perm}
                  </option>
                );
              })}
            </select>
          </label>
        )}
      </div>

      {showPermission && (
        <p
          data-testid="runtime-permission-desc"
          className="text-[11px] text-fg-muted leading-snug"
        >
          {t(permissionModeDescriptionKey(normalizePermissionMode(cliPermission), cli))}
        </p>
      )}

      {/* Subtle status & degradation hints */}
      {showCatalogUnavailableHint && (
        <p
          data-testid="runtime-catalog-unavailable-hint"
          className="inline-flex items-start gap-1.5 text-[11px] text-fg-muted leading-snug"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-fg-faint" />
          <span>{t("runtime.catalogUnavailableHint")}</span>
        </p>
      )}

      {showCatalogEmptyHint && (
        <p
          data-testid="runtime-catalog-empty-hint"
          className="inline-flex items-start gap-1.5 text-[11px] text-fg-muted leading-snug"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-fg-faint" />
          <span>{t("runtime.catalogEmptyHint")}</span>
        </p>
      )}

      {showNoEffortsHint && (
        <p
          data-testid="runtime-no-efforts-hint"
          className="inline-flex items-start gap-1.5 text-[11px] text-fg-muted leading-snug"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-fg-faint" />
          <span>{t("runtime.noEffortsHint")}</span>
        </p>
      )}

      {showFullAccessDowngradeHint && (
        <p
          data-testid="runtime-full-access-downgrade-hint"
          className="inline-flex items-start gap-1.5 text-[11px] text-fg-muted leading-snug"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-fg-faint" />
          <span>{t("runtime.fullAccessDowngradeHint")}</span>
        </p>
      )}
    </div>
  );
}
