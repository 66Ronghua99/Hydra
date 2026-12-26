import React from "react";
import { AlertTriangle, Loader2, Power } from "lucide-react";
import type { TranslateFn } from "../../i18n/index.js";

export interface CoworkerSetupCloseGuardModalProps {
  open: boolean;
  destroyingOnClose: boolean;
  writesDisabled: boolean;
  onCancel: () => void;
  onKeepRunning: () => void;
  onDestroyAndClose: () => void;
  t: TranslateFn;
}

export function CoworkerSetupCloseGuardModal({
  open,
  destroyingOnClose,
  writesDisabled,
  onCancel,
  onKeepRunning,
  onDestroyAndClose,
  t,
}: CoworkerSetupCloseGuardModalProps) {
  if (!open) return null;

  return (
    <div
      data-testid="setup-close-guard-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (!destroyingOnClose) onCancel();
      }}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid="setup-close-guard-dialog"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-line bg-surface shadow-2xl p-5 flex flex-col gap-4"
      >
        <div className="flex items-start gap-3">
          <div className="h-8 w-8 rounded-lg border border-warning-line bg-warning-subtle text-warning shrink-0 flex items-center justify-center">
            <AlertTriangle className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="text-sm font-semibold text-fg">
              {t("profile.setupCloseGuardTitle")}
            </h3>
            <p className="text-xs text-fg-secondary leading-relaxed">
              {t("profile.setupCloseGuardDesc")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={destroyingOnClose}
            onClick={onCancel}
            className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-muted hover:text-fg disabled:opacity-40 transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="setup-close-keep-running-btn"
            disabled={destroyingOnClose}
            onClick={onKeepRunning}
            className="h-8 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg disabled:opacity-40 transition"
          >
            {t("profile.setupKeepRunningBtn")}
          </button>
          <button
            type="button"
            data-testid="setup-close-destroy-btn"
            disabled={destroyingOnClose || writesDisabled}
            onClick={onDestroyAndClose}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 px-3 text-xs font-semibold text-danger disabled:opacity-40 transition"
          >
            {destroyingOnClose ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Power className="h-3.5 w-3.5" />
            )}
            <span>{t("profile.setupEndAndDestroyBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
