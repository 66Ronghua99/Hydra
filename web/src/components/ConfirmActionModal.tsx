import React, { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "./mobile/MobileBackStackContext.js";

export type ConfirmActionTone = "default" | "warning" | "danger";

export interface ConfirmActionModalProps {
  open: boolean;
  title: string;
  description: string;
  extraContent?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: ConfirmActionTone;
  busy?: boolean;
  mobileBackLayerId?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmActionModal({
  open,
  title,
  description,
  extraContent,
  confirmLabel,
  cancelLabel,
  tone = "default",
  busy = false,
  mobileBackLayerId,
  onConfirm,
  onCancel,
}: ConfirmActionModalProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const titleId = useId();
  const descId = useId();
  const confirmingRef = useRef(false);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  useEffect(() => {
    if (!open || !busy) {
      confirmingRef.current = false;
    }
  }, [open, busy]);

  useEffect(() => {
    if (!open || !isTabVisible || busy) return;
    if (typeof window === "undefined") return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      onCancelRef.current();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, isTabVisible, busy]);

  useMobileBackLayer({
    id: mobileBackLayerId ?? `confirm-action-modal:${titleId}`,
    active: open && isTabVisible,
    priority: MOBILE_BACK_PRIORITY.confirm,
    onBack: () => {
      if (!busy) {
        onCancelRef.current();
      }
    },
  });

  if (!open || !isTabVisible) return null;

  const handleConfirmClick = () => {
    if (busy || confirmingRef.current) return;
    confirmingRef.current = true;
    onConfirmRef.current();
  };

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation?.();
    if (e.target !== e.currentTarget || busy) return;
    onCancelRef.current();
  };

  const confirmButtonClass =
    tone === "danger"
      ? "border border-danger-line bg-danger-subtle text-danger font-semibold hover:opacity-90"
      : tone === "warning"
        ? "border border-warning-line bg-warning-subtle text-warning font-semibold hover:opacity-90"
        : "border border-transparent bg-accent hover:bg-accent-hover text-accent-fg font-medium";

  const iconBadgeClass =
    tone === "danger"
      ? "border-danger-line bg-danger-subtle text-danger"
      : "border-warning-line bg-warning-subtle text-warning";

  const dialogNode = (
    <div
      data-testid="confirm-action-backdrop"
      onClick={handleBackdropClick}
      className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="confirm-action-dialog"
        data-tone={tone}
        className="w-full max-w-md rounded-2xl border border-line bg-surface shadow-2xl p-5 flex flex-col gap-4"
      >
        <div className="flex items-start gap-3">
          {tone !== "default" && (
            <div
              aria-hidden="true"
              className={`h-8 w-8 rounded-lg border shrink-0 flex items-center justify-center ${iconBadgeClass}`}
            >
              <AlertTriangle className="h-4 w-4" />
            </div>
          )}
          <div className="min-w-0 flex-1 space-y-1.5">
            <h2
              id={titleId}
              className="text-sm font-semibold text-fg leading-snug break-words"
            >
              {title}
            </h2>
            <p
              id={descId}
              className="text-xs text-fg-secondary leading-relaxed break-words"
            >
              {description}
            </p>
          </div>
        </div>

        {extraContent}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="confirm-action-cancel-btn"
            disabled={busy}
            onClick={() => {
              if (!busy) onCancelRef.current();
            }}
            className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            {cancelLabel ?? t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="confirm-action-confirm-btn"
            disabled={busy}
            onClick={handleConfirmClick}
            className={`h-8 inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs disabled:opacity-40 transition ${confirmButtonClass}`}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            ) : tone !== "default" ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(dialogNode, document.body);
  }
  return dialogNode;
}
