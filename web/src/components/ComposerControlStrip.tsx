import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Compass,
  Cpu,
  Gauge,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { PermissionMode, SessionConfigState } from "@hydra/protocol";
import { Tooltip } from "./Tooltip.js";
import { MobileBottomSheet } from "./mobile/MobileBottomSheet.js";
import { useIsCompactMobile } from "./mobile/useIsMobile.js";
import { translate, useTranslation, type Locale, type MessageKey } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import {
  PERMISSION_MODE_ORDER,
  findPlanModeOption,
  isPlanAgentMode,
  normalizePermissionMode,
  permissionModeDescriptionKey,
  permissionModeLabelKey,
  permissionModePillClass,
} from "../utils/permissionModes.js";

export interface ConfigUpdatePatch {
  permission_mode?: PermissionMode;
  model?: string;
  effort?: string;
  agent_mode?: string;
}

export interface ComposerControlStripProps {
  controlMode: "native" | "managed" | "local_tmux" | "local_readonly";
  agentType?: string;
  paneId?: string;
  sessionKey?: string;
  machineId?: string;
  config: SessionConfigState | null;
  busy?: boolean;
  writesDisabled?: boolean;
  takeoverBusy?: boolean;
  forceMobile?: boolean;
  initialMobileSheetOpen?: boolean;
  onUpdateConfig: (patch: ConfigUpdatePatch) => void;
  onTakeoverNative?: () => void;
}

type PickerKind = "permission" | "model" | "effort" | null;

const EFFORT_LABEL_KEYS: Record<string, MessageKey> = {
  none: "chat.controls.effort.none",
  minimal: "chat.controls.effort.minimal",
  low: "chat.controls.effort.low",
  medium: "chat.controls.effort.medium",
  high: "chat.controls.effort.high",
  xhigh: "chat.controls.effort.xhigh",
  max: "chat.controls.effort.max",
  ultra: "chat.controls.effort.ultra",
  auto: "chat.controls.effort.auto",
};

function formatEffortLabel(effort: string, locale: Locale = "en"): string {
  const key = effort.toLowerCase();
  if (Object.hasOwn(EFFORT_LABEL_KEYS, key)) {
    return translate(locale, EFFORT_LABEL_KEYS[key]);
  }
  return effort;
}

function PermissionModeIcon({
  mode,
  className = "h-3.5 w-3.5 shrink-0",
}: {
  mode: PermissionMode;
  className?: string;
}) {
  switch (mode) {
    case "read-only":
      return <Lock className={`${className} text-fg-muted`} />;
    case "workspace-write":
      return <ShieldCheck className={`${className} text-info`} />;
    case "full-access":
      return <ShieldAlert className={`${className} text-warning`} />;
    case "default":
    default:
      return <Shield className={`${className} text-fg-muted`} />;
  }
}

export function ComposerControlStrip({
  controlMode,
  agentType,
  paneId,
  sessionKey,
  machineId,
  config,
  busy = false,
  writesDisabled = false,
  takeoverBusy = false,
  forceMobile,
  initialMobileSheetOpen = false,
  onUpdateConfig,
  onTakeoverNative,
}: ComposerControlStripProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const detectedCompactMobile = useIsCompactMobile();
  const isMobile = forceMobile ?? detectedCompactMobile;
  const [openPicker, setOpenPicker] = useState<PickerKind>(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(initialMobileSheetOpen);
  const targetKey = `${machineId ?? ""}::${sessionKey ?? ""}`;
  const prevTargetKeyRef = useRef<string>(targetKey);

  useEffect(() => {
    if (!isTabVisible) {
      setOpenPicker(null);
      setMobileSheetOpen(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (prevTargetKeyRef.current !== targetKey) {
      prevTargetKeyRef.current = targetKey;
      setOpenPicker(null);
      setMobileSheetOpen(false);
    }
  }, [targetKey]);

  useEffect(() => {
    if (!openPicker || !isTabVisible) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setOpenPicker(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openPicker, isTabVisible]);

  if (controlMode === "local_tmux") {
    return (
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 text-fg-muted truncate">
          <Terminal className="h-3.5 w-3.5 text-warning shrink-0" />
          <span className="truncate">
            {paneId
              ? t("chat.controls.localTmuxBanner", { pane: paneId })
              : t("chat.controls.localTmuxBannerNoPane")}
          </span>
        </span>
        {onTakeoverNative && (
          <Tooltip content={t("chat.controls.takeoverNativeTooltip")} side="top">
            <button
              type="button"
              disabled={takeoverBusy || busy}
              onClick={onTakeoverNative}
              className="shrink-0 inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle hover:bg-surface disabled:opacity-50 px-2.5 py-1 text-[11px] font-medium text-accent-text transition"
            >
              <Sparkles className="h-3 w-3" />
              <span>
                {takeoverBusy ? t("chat.controls.takingOver") : t("chat.controls.takeoverNative")}
              </span>
            </button>
          </Tooltip>
        )}
      </div>
    );
  }

  const permMode = normalizePermissionMode(config?.permission_mode);
  const permLabel = t(permissionModeLabelKey(permMode));
  const allowFull = config?.allow_full_access ?? false;
  const models = config?.available_models ?? [];
  const efforts = config?.available_efforts ?? [];
  const modes = config?.available_agent_modes ?? [];
  const planOption = findPlanModeOption(modes);
  const planActive = isPlanAgentMode(config?.current_agent_mode);

  const activeModelObj = models.find((m) => m.id === config?.current_model);
  const modelLabel = activeModelObj?.name || config?.current_model || t("chat.controls.defaultModel");
  const effortLabel = config?.current_effort ? formatEffortLabel(config.current_effort, locale) : "";

  if (isMobile) {
    const mutationDisabled = busy || writesDisabled;
    const summaryParts = [
      models.length > 0 || config?.current_model ? modelLabel : "",
      permLabel,
      efforts.length > 0 && effortLabel ? effortLabel : "",
    ].filter(Boolean);
    const summaryText = summaryParts.join(" · ");

    return (
      <div className="w-full min-w-0">
        <button
          type="button"
          data-testid="mobile-session-config-trigger"
          disabled={busy}
          aria-label={t("chat.controls.mobileConfigTriggerAria", { summary: summaryText })}
          aria-expanded={mobileSheetOpen}
          onClick={() => setMobileSheetOpen(true)}
          className={`h-8 w-full min-w-0 max-w-full overflow-hidden flex items-center justify-between gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition ${permissionModePillClass(permMode)} disabled:opacity-50`}
        >
          <span className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
            <PermissionModeIcon mode={permMode} className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{summaryText}</span>
            {planOption && planActive && (
              <span
                data-testid="mobile-session-plan-badge"
                className="shrink-0 inline-flex items-center gap-0.5 rounded-full border border-accent-line bg-accent-subtle px-1.5 py-0.25 text-[10px] font-semibold text-accent-text"
              >
                <Compass className="h-2.5 w-2.5 shrink-0" />
                <span>{t("chat.controls.planLabel")}</span>
              </span>
            )}
          </span>
          <ChevronDown className="h-3.5 w-3.5 opacity-60 shrink-0" />
        </button>

        <MobileBottomSheet
          open={mobileSheetOpen && isTabVisible}
          title={t("chat.controls.mobileSheetTitle")}
          closeAriaLabel={t("common.close")}
          testId="mobile-session-config-sheet"
          onClose={() => setMobileSheetOpen(false)}
          headerExtra={
            <button
              type="button"
              onClick={() => setMobileSheetOpen(false)}
              className="h-7 px-2.5 rounded-lg bg-accent text-accent-fg text-xs font-semibold"
            >
              {t("chat.controls.mobileDone")}
            </button>
          }
        >
          <div className="space-y-4">
            {/* 1. Permission Mode */}
            <section className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                {t("chat.controls.pickerPermissionTitle")}
              </div>
              <div className="space-y-1">
                {PERMISSION_MODE_ORDER.map((mode) => {
                  const selected = mode === permMode;
                  const disabledByPolicy = mode === "full-access" && !allowFull;
                  const optionDisabled = mutationDisabled || disabledByPolicy;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="option"
                      data-testid={`permission-option-${mode}`}
                      aria-selected={selected}
                      aria-disabled={optionDisabled}
                      disabled={optionDisabled}
                      onClick={() => {
                        if (optionDisabled) return;
                        if (mode !== permMode) {
                          onUpdateConfig({ permission_mode: mode });
                        }
                      }}
                      className={`w-full min-h-[44px] flex items-start justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition ${
                        selected
                          ? "border-accent-line bg-active text-fg"
                          : "border-line-subtle bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                      } disabled:opacity-45 disabled:cursor-not-allowed`}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <PermissionModeIcon mode={mode} className="h-4 w-4 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-medium">{t(permissionModeLabelKey(mode))}</span>
                            {disabledByPolicy && (
                              <span className="rounded bg-elevated border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
                                {t("chat.controls.fullAccessDisabledBadge")}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-fg-muted leading-snug mt-0.5">
                            {disabledByPolicy
                              ? t("chat.controls.permDisabledByPolicy")
                              : t(permissionModeDescriptionKey(mode, agentType))}
                          </div>
                        </div>
                      </div>
                      {selected && <Check className="h-4 w-4 text-success shrink-0 mt-0.5" />}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* 2. Plan Mode */}
            {planOption && (
              <section className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                  {t("chat.controls.mobilePlanSectionTitle")}
                </div>
                <button
                  type="button"
                  data-testid="composer-plan-toggle"
                  disabled={mutationDisabled}
                  aria-label={t("chat.controls.planAria")}
                  aria-pressed={planActive}
                  onClick={() => {
                    if (mutationDisabled) return;
                    onUpdateConfig({ agent_mode: planActive ? "" : planOption.id });
                  }}
                  className={`w-full min-h-[44px] flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition ${
                    planActive
                      ? "border-accent-line bg-accent-subtle text-accent-text"
                      : "border-line-subtle bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                  } disabled:opacity-50`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <Compass className="h-4 w-4 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold">{t("chat.controls.planLabel")}</div>
                      <div className="text-[11px] text-fg-muted leading-snug mt-0.5">
                        {planActive
                          ? t("chat.controls.planOnTooltip")
                          : t("chat.controls.planOffTooltip")}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                      planActive
                        ? "border-accent-line bg-accent text-accent-fg"
                        : "border-line bg-surface text-fg-muted"
                    }`}
                  >
                    {planActive
                      ? t("chat.controls.mobilePlanToggleOn")
                      : t("chat.controls.mobilePlanToggleOff")}
                  </span>
                </button>
              </section>
            )}

            {/* 3. Model */}
            {models.length > 0 && (
              <section className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                  {t("chat.controls.pickerModelTitle")}
                </div>
                <div className="space-y-1">
                  {models.map((m) => {
                    const selected = m.id === config?.current_model;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        data-testid={`mobile-model-option-${m.id}`}
                        aria-selected={selected}
                        disabled={mutationDisabled}
                        onClick={() => {
                          if (mutationDisabled) return;
                          onUpdateConfig({ model: m.id });
                        }}
                        className={`w-full min-h-[42px] flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition ${
                          selected
                            ? "border-accent-line bg-active text-fg"
                            : "border-line-subtle bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                        } disabled:opacity-50`}
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">{m.name}</div>
                          {m.name !== m.id && (
                            <div className="text-[10.5px] font-mono text-fg-muted truncate">
                              {m.id}
                            </div>
                          )}
                        </div>
                        {selected && <Check className="h-4 w-4 text-success shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 4. Reasoning Effort */}
            {efforts.length > 0 && (
              <section className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                  {t("chat.controls.pickerEffortTitle")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {efforts.map((eff) => {
                    const selected = eff === config?.current_effort;
                    return (
                      <button
                        key={eff}
                        type="button"
                        data-testid={`mobile-effort-option-${eff}`}
                        aria-pressed={selected}
                        disabled={mutationDisabled}
                        onClick={() => {
                          if (mutationDisabled) return;
                          onUpdateConfig({ effort: eff });
                        }}
                        className={`min-h-[38px] rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                          selected
                            ? "border-accent-line bg-accent-subtle text-accent-text"
                            : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                        } disabled:opacity-50`}
                      >
                        {formatEffortLabel(eff, locale)}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </MobileBottomSheet>
      </div>
    );
  }

  return (
    <div className="relative">
      <div
        role="toolbar"
        aria-label={t("chat.controls.toolbarAria")}
        className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5"
      >
        {/* Unified 4-Tier Permission Selector Pill (always clickable even when allow_full_access=false) */}
        <Tooltip
          content={t("chat.controls.selectPermissionTooltip", { mode: permLabel })}
          side="top"
          disabled={openPicker === "permission"}
        >
          <button
            type="button"
            data-testid="composer-permission-pill"
            disabled={busy}
            onClick={() => setOpenPicker((p) => (p === "permission" ? null : "permission"))}
            aria-label={t("chat.controls.selectPermissionAria")}
            aria-expanded={openPicker === "permission"}
            className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition ${permissionModePillClass(permMode)} disabled:opacity-50`}
          >
            <PermissionModeIcon mode={permMode} />
            <span>{permLabel}</span>
            <ChevronDown className="h-3 w-3 opacity-60 shrink-0" />
          </button>
        </Tooltip>

        {/* Orthogonal Plan Mode Toggle Pill (only rendered when CLI advertises Plan mode) */}
        {planOption && (
          <Tooltip
            content={
              planActive ? t("chat.controls.planOnTooltip") : t("chat.controls.planOffTooltip")
            }
            side="top"
          >
            <button
              type="button"
              data-testid="composer-plan-toggle"
              disabled={busy}
              aria-label={t("chat.controls.planAria")}
              aria-pressed={planActive}
              onClick={() => {
                if (busy) return;
                onUpdateConfig({ agent_mode: planActive ? "" : planOption.id });
              }}
              className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition ${
                planActive
                  ? "border-accent-line bg-accent-subtle text-accent-text hover:bg-surface"
                  : "border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg"
              } disabled:opacity-50`}
            >
              <Compass className="h-3.5 w-3.5 shrink-0" />
              <span>{t("chat.controls.planLabel")}</span>
            </button>
          </Tooltip>
        )}

        {/* Model Selector Pill */}
        {(models.length > 0 || config?.current_model) && (
          <Tooltip
            content={t("chat.controls.selectModelTooltip", { model: modelLabel })}
            side="top"
            disabled={openPicker === "model"}
          >
            <button
              type="button"
              disabled={busy || models.length === 0}
              onClick={() => setOpenPicker((p) => (p === "model" ? null : "model"))}
              aria-label={t("chat.controls.selectModelAria")}
              aria-expanded={openPicker === "model"}
              className="shrink-0 inline-flex items-center gap-1 rounded-full border border-line bg-surface hover:bg-hover disabled:opacity-60 px-2.5 py-1 text-[11.5px] text-fg-secondary hover:text-fg max-w-[190px] transition"
            >
              <Cpu className="h-3 w-3 text-fg-muted shrink-0" />
              <span className="truncate">{modelLabel}</span>
              {models.length > 0 && <ChevronDown className="h-3 w-3 text-fg-faint shrink-0" />}
            </button>
          </Tooltip>
        )}

        {/* Reasoning Effort Pill */}
        {efforts.length > 0 && (
          <Tooltip
            content={t("chat.controls.selectEffortTooltip", {
              effort: effortLabel || t("common.default"),
            })}
            side="top"
            disabled={openPicker === "effort"}
          >
            <button
              type="button"
              disabled={busy}
              onClick={() => setOpenPicker((p) => (p === "effort" ? null : "effort"))}
              aria-label={t("chat.controls.selectEffortAria")}
              aria-expanded={openPicker === "effort"}
              className="shrink-0 inline-flex items-center gap-1 rounded-full border border-line bg-surface hover:bg-hover disabled:opacity-60 px-2.5 py-1 text-[11.5px] text-fg-secondary hover:text-fg transition"
            >
              <Gauge className="h-3 w-3 text-fg-muted shrink-0" />
              <span>{effortLabel || t("chat.controls.effort")}</span>
              <ChevronDown className="h-3 w-3 text-fg-faint shrink-0" />
            </button>
          </Tooltip>
        )}
      </div>

      {/* Picker Popover (Desktop) / Viewport-Anchored Bottom Sheet via Portal */}
      {openPicker && (() => {
        const sheet = (
          <div>
            <div
              className="fixed inset-0 z-40 bg-overlay md:bg-overlay/40"
              onClick={() => setOpenPicker(null)}
              aria-hidden="true"
            />
            <div
              role="listbox"
              aria-label={
                openPicker === "permission"
                  ? t("chat.controls.permissionOptionsAria")
                  : openPicker === "model"
                    ? t("chat.controls.availableModelsAria")
                    : t("chat.controls.effortOptionsAria")
              }
              className="fixed inset-x-0 bottom-0 md:left-1/2 md:right-auto md:bottom-16 md:-translate-x-1/2 z-50 w-full md:w-88 max-h-[60dvh] md:max-h-96 overflow-y-auto rounded-t-2xl md:rounded-xl border border-line bg-surface p-2 shadow-2xl space-y-1 safe-pb"
            >
              <div className="flex items-center justify-between px-2 py-1 border-b border-line-subtle mb-1">
                <span className="text-[11px] font-semibold text-fg-secondary">
                  {openPicker === "permission"
                    ? t("chat.controls.pickerPermissionTitle")
                    : openPicker === "model"
                      ? t("chat.controls.pickerModelTitle")
                      : t("chat.controls.pickerEffortTitle")}
                </span>
                <button
                  type="button"
                  onClick={() => setOpenPicker(null)}
                  aria-label={t("chat.controls.closeSelectorAria")}
                  className="rounded p-0.5 text-fg-muted hover:text-fg transition"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {openPicker === "permission" &&
                PERMISSION_MODE_ORDER.map((mode) => {
                  const selected = mode === permMode;
                  const disabledByPolicy = mode === "full-access" && !allowFull;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="option"
                      data-testid={`permission-option-${mode}`}
                      aria-selected={selected}
                      aria-disabled={disabledByPolicy}
                      disabled={disabledByPolicy}
                      onClick={() => {
                        if (disabledByPolicy) return;
                        setOpenPicker(null);
                        if (mode !== permMode) {
                          onUpdateConfig({ permission_mode: mode });
                        }
                      }}
                      className={`w-full flex items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        selected
                          ? "bg-active text-fg"
                          : "text-fg-secondary hover:bg-hover hover:text-fg"
                      } disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:bg-transparent`}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <PermissionModeIcon mode={mode} className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-medium">{t(permissionModeLabelKey(mode))}</span>
                            {disabledByPolicy && (
                              <span className="rounded bg-elevated border border-line px-1.5 py-0.5 text-[10px] text-fg-muted">
                                {t("chat.controls.fullAccessDisabledBadge")}
                              </span>
                            )}
                          </div>
                          <div className="text-[10.5px] text-fg-muted leading-snug mt-0.5">
                            {disabledByPolicy
                              ? t("chat.controls.permDisabledByPolicy")
                              : t(permissionModeDescriptionKey(mode, agentType))}
                          </div>
                        </div>
                      </div>
                      {selected && <Check className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />}
                    </button>
                  );
                })}

              {openPicker === "model" &&
                models.map((m) => {
                  const selected = m.id === config?.current_model;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        setOpenPicker(null);
                        onUpdateConfig({ model: m.id });
                      }}
                      className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        selected
                          ? "bg-active text-fg"
                          : "text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">{m.name}</div>
                        {m.name !== m.id && (
                          <div className="text-[10.5px] font-mono text-fg-muted truncate">{m.id}</div>
                        )}
                      </div>
                      {selected && <Check className="h-3.5 w-3.5 text-success shrink-0" />}
                    </button>
                  );
                })}

              {openPicker === "effort" &&
                efforts.map((eff) => {
                  const selected = eff === config?.current_effort;
                  return (
                    <button
                      key={eff}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        setOpenPicker(null);
                        onUpdateConfig({ effort: eff });
                      }}
                      className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        selected
                          ? "bg-active text-fg"
                          : "text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      <span className="font-medium">{formatEffortLabel(eff, locale)}</span>
                      {selected && <Check className="h-3.5 w-3.5 text-success shrink-0" />}
                    </button>
                  );
                })}
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(sheet, document.body) : sheet;
      })()}
    </div>
  );
}
