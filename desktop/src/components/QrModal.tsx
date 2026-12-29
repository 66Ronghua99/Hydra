import React, { useEffect } from "react";
import type { DesktopMessages } from "../i18n/en";
import { HubQrCard } from "./HubQrCard";

export interface QrModalProps {
  open: boolean;
  hubUrl: string;
  t: DesktopMessages;
  onClose: () => void;
  onSwitchToRemote?: () => void;
}

export function QrModal({ open, hubUrl, t, onClose, onSwitchToRemote }: QrModalProps) {
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t.mobile.title}
      data-testid="mobile-qr-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-sheet">
        <div className="modal-header">
          <strong>{t.mobile.title}</strong>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            data-testid="close-qr-modal-btn"
          >
            {t.close}
          </button>
        </div>
        <HubQrCard
          hubUrl={hubUrl}
          t={t}
          hideTitle
          onSwitchToRemote={
            onSwitchToRemote
              ? () => {
                  onClose();
                  onSwitchToRemote();
                }
              : undefined
          }
        />
      </div>
    </div>
  );
}
