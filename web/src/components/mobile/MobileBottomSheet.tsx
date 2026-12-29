import React, { useEffect, useId } from "react";
import { X } from "lucide-react";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "./MobileBackStackContext.js";

export interface MobileBottomSheetProps {
  open: boolean;
  title: string;
  closeAriaLabel?: string;
  testId?: string;
  onClose: () => void;
  headerExtra?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Native-feeling mobile bottom sheet:
 * drag handle pill, backdrop dismiss, Escape dismiss, `role="dialog" aria-modal="true"`,
 * internal scrolling (`max-h-[75dvh]`), and safe-area bottom padding.
 */
export function MobileBottomSheet({
  open,
  title,
  closeAriaLabel = "Close",
  testId = "mobile-bottom-sheet",
  onClose,
  headerExtra,
  children,
}: MobileBottomSheetProps) {
  const titleId = useId();
  const isTabVisible = useTabVisibility();

  useMobileBackLayer({
    id: `mobile-bottom-sheet:${testId}:${titleId}`,
    active: open && isTabVisible,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: onClose,
  });

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      data-testid={`${testId}-backdrop`}
      className="fixed inset-0 z-50 flex items-end justify-center bg-overlay/55"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        className="w-full max-w-lg rounded-t-2xl border-t border-x border-line bg-surface shadow-2xl flex flex-col max-h-[75dvh] overflow-hidden safe-pb"
      >
        {/* Drag Handle */}
        <div className="shrink-0 flex justify-center pt-2 pb-1">
          <div className="h-1 w-9 rounded-full bg-line-strong" aria-hidden="true" />
        </div>

        {/* Sheet Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 pb-2.5 border-b border-line-subtle">
          <h2 id={titleId} className="text-sm font-semibold text-fg truncate">
            {title}
          </h2>
          <div className="flex items-center gap-1.5 shrink-0">
            {headerExtra}
            <button
              type="button"
              onClick={onClose}
              aria-label={closeAriaLabel}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">{children}</div>
      </div>
    </div>
  );
}
