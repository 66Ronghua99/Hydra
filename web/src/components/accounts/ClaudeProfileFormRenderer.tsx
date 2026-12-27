import React from "react";
import { ChevronDown, ChevronRight, Loader2, Sparkles, X } from "lucide-react";
import type {
  ClaudeProviderAuthMode,
  ClaudeProviderPreset,
  ClaudeProviderProfileView,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";

export function renderClaudeProfileForm(opts: {
  t: TranslateFn;
  editingProfile: ClaudeProviderProfileView | null;
  presets: ReadonlyArray<ClaudeProviderPreset>;
  presetId: string;
  name: string;
  baseUrl: string;
  authMode: ClaudeProviderAuthMode;
  authToken: string;
  modelHint: string;
  model: string;
  sonnetModel: string;
  opusModel: string;
  haikuModel: string;
  disableTraffic: boolean;
  activateNow: boolean;
  advancedOpen: boolean;
  isRO: boolean;
  busyKey: string | null;
  onApplyPreset: (preset: ClaudeProviderPreset) => void;
  onNameChange: (val: string) => void;
  onAuthModeChange: (val: ClaudeProviderAuthMode) => void;
  onBaseUrlChange: (val: string) => void;
  onAuthTokenChange: (val: string) => void;
  onToggleAdvanced: () => void;
  onModelChange: (val: string) => void;
  onSonnetModelChange: (val: string) => void;
  onOpusModelChange: (val: string) => void;
  onHaikuModelChange: (val: string) => void;
  onDisableTrafficChange: (val: boolean) => void;
  onActivateNowChange: (val: boolean) => void;
  onCancel: () => void;
  onSubmit: (e: React.FormEvent) => void;
}) {
  const {
    t,
    editingProfile,
    presets,
    presetId,
    name,
    baseUrl,
    authMode,
    authToken,
    modelHint,
    model,
    sonnetModel,
    opusModel,
    haikuModel,
    disableTraffic,
    activateNow,
    advancedOpen,
    isRO,
    busyKey,
    onApplyPreset,
    onNameChange,
    onAuthModeChange,
    onBaseUrlChange,
    onAuthTokenChange,
    onToggleAdvanced,
    onModelChange,
    onSonnetModelChange,
    onOpusModelChange,
    onHaikuModelChange,
    onDisableTrafficChange,
    onActivateNowChange,
    onCancel,
    onSubmit,
  } = opts;

  return (
    <form
      data-testid="claude-profile-form"
      onSubmit={onSubmit}
      className="rounded-xl border border-accent-line/60 bg-surface-subtle p-4 space-y-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
          <Sparkles className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
          <span className="truncate">
            {editingProfile
              ? t("accounts.claudeProviders.formEditTitle", { name: editingProfile.name })
              : t("accounts.claudeProviders.formCreateTitle")}
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label={t("common.close")}
          className="h-6 w-6 inline-flex items-center justify-center rounded-md text-fg-muted hover:text-fg hover:bg-hover transition shrink-0"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 6 Quick Preset Chips */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-fg-muted">
          {t("accounts.claudeProviders.presetsLabel")}
        </div>
        <div className="flex flex-wrap gap-1.5" data-testid="claude-preset-chips">
          {presets.map((preset) => {
            const selected = presetId === preset.preset_id;
            return (
              <button
                key={preset.preset_id}
                type="button"
                data-testid={`claude-preset-btn-${preset.preset_id}`}
                onClick={() => onApplyPreset(preset)}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  selected
                    ? "border-accent-line bg-accent/15 text-accent-text"
                    : "border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg"
                }`}
              >
                {preset.name}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block space-y-1">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("accounts.claudeProviders.nameLabel")}
          </span>
          <input
            type="text"
            data-testid="claude-profile-name-input"
            maxLength={64}
            disabled={busyKey === "save"}
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t("accounts.claudeProviders.namePlaceholder")}
            className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("accounts.claudeProviders.authModeLabel")}
          </span>
          <select
            data-testid="claude-profile-authmode-select"
            disabled={busyKey === "save"}
            value={authMode}
            onChange={(e) => onAuthModeChange(e.target.value as ClaudeProviderAuthMode)}
            className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:border-accent-line focus:outline-none disabled:opacity-50"
          >
            <option value="auth_token">
              {t("accounts.claudeProviders.authModeTokenOption")}
            </option>
            <option value="api_key">
              {t("accounts.claudeProviders.authModeApiKeyOption")}
            </option>
          </select>
        </label>
      </div>

      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-fg-secondary">
          {t("accounts.claudeProviders.baseUrlLabel")}
        </span>
        <input
          type="url"
          data-testid="claude-profile-baseurl-input"
          maxLength={256}
          disabled={busyKey === "save"}
          value={baseUrl}
          onChange={(e) => onBaseUrlChange(e.target.value)}
          placeholder={t("accounts.claudeProviders.baseUrlPlaceholder")}
          className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
        />
        <span className="block text-[10.5px] text-fg-muted leading-snug">
          {t("accounts.claudeProviders.baseUrlHint")}
        </span>
      </label>

      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-fg-secondary">
          {t("accounts.claudeProviders.tokenInputLabel")}
        </span>
        <input
          type="password"
          autoComplete="new-password"
          data-testid="claude-profile-token-input"
          disabled={busyKey === "save"}
          value={authToken}
          onChange={(e) => onAuthTokenChange(e.target.value)}
          placeholder={
            editingProfile
              ? t("accounts.claudeProviders.tokenPlaceholderEdit", {
                  mask: editingProfile.token_masked || "••••",
                })
              : t("accounts.claudeProviders.tokenPlaceholderNew")
          }
          className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
        />
        {editingProfile && (
          <span className="block text-[10.5px] text-fg-muted leading-snug">
            {t("accounts.claudeProviders.tokenEditHint", {
              mask: editingProfile.token_masked || "••••",
            })}
          </span>
        )}
      </label>

      {/* Collapsible Advanced Model Overrides */}
      <div className="border-t border-line-subtle pt-2.5 space-y-2.5">
        <button
          type="button"
          data-testid="claude-profile-advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={onToggleAdvanced}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
        >
          {advancedOpen ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
          <span>{t("accounts.claudeProviders.advancedToggle")}</span>
        </button>

        {advancedOpen && (
          <div
            data-testid="claude-profile-advanced-section"
            className="space-y-2.5 rounded-lg border border-line-subtle bg-canvas p-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="block space-y-1">
                <span className="text-[10.5px] font-medium text-fg-muted">
                  {t("accounts.claudeProviders.modelLabel")}
                </span>
                <input
                  type="text"
                  data-testid="claude-profile-model-input"
                  disabled={busyKey === "save"}
                  value={model}
                  onChange={(e) => onModelChange(e.target.value)}
                  placeholder={modelHint || "e.g. MiniMax-M2.5"}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[10.5px] font-medium text-fg-muted">
                  {t("accounts.claudeProviders.sonnetLabel")}
                </span>
                <input
                  type="text"
                  data-testid="claude-profile-sonnet-input"
                  disabled={busyKey === "save"}
                  value={sonnetModel}
                  onChange={(e) => onSonnetModelChange(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[10.5px] font-medium text-fg-muted">
                  {t("accounts.claudeProviders.opusLabel")}
                </span>
                <input
                  type="text"
                  data-testid="claude-profile-opus-input"
                  disabled={busyKey === "save"}
                  value={opusModel}
                  onChange={(e) => onOpusModelChange(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[10.5px] font-medium text-fg-muted">
                  {t("accounts.claudeProviders.haikuLabel")}
                </span>
                <input
                  type="text"
                  data-testid="claude-profile-haiku-input"
                  disabled={busyKey === "save"}
                  value={haikuModel}
                  onChange={(e) => onHaikuModelChange(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                />
              </label>
            </div>

            <label className="flex items-start gap-2 cursor-pointer pt-1">
              <input
                type="checkbox"
                data-testid="claude-profile-disable-traffic"
                disabled={busyKey === "save"}
                checked={disableTraffic}
                onChange={(e) => onDisableTrafficChange(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
              />
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-fg">
                  {t("accounts.claudeProviders.disableTrafficLabel")}
                </div>
                <p className="text-[10.5px] text-fg-muted leading-snug">
                  {t("accounts.claudeProviders.disableTrafficHint")}
                </p>
              </div>
            </label>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-subtle">
        <label className="inline-flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
          <input
            type="checkbox"
            data-testid="claude-profile-activate-checkbox"
            disabled={busyKey === "save"}
            checked={activateNow}
            onChange={(e) => onActivateNowChange(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
          />
          <span>{t("accounts.claudeProviders.activateNowLabel")}</span>
        </label>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="claude-profile-cancel-btn"
            disabled={busyKey === "save"}
            onClick={onCancel}
            className="h-7 px-3 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-xs font-medium text-fg-secondary transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            data-testid="claude-profile-save-btn"
            disabled={isRO || busyKey !== null}
            className="h-7 px-3 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-xs font-semibold text-accent-fg transition"
          >
            {busyKey === "save" && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>
              {busyKey === "save"
                ? t("accounts.claudeProviders.savingBtn")
                : t("accounts.claudeProviders.saveBtn")}
            </span>
          </button>
        </div>
      </div>
    </form>
  );
}
