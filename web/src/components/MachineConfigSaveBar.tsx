import React from "react";
import { AlertTriangle, CheckCircle2, Loader2, RotateCcw, Save } from "lucide-react";
import { useTranslation } from "../i18n/index.js";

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
            <span>{saving ? t("machineConfig.savingBtn") : t("machineConfig.saveBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
