import React from "react";
import { ArrowLeft } from "lucide-react";

export interface MobileTopBarProps {
  title: string;
  subtitle?: React.ReactNode;
  onBack?: () => void;
  backAriaLabel?: string;
  backTestId?: string;
  rightActions?: React.ReactNode;
  testId?: string;
}

/**
 * Native-style single-row mobile top bar (h-11 = 44px, strictly <= 48px):
 * [← Back] | [Truncated Title + optional 1-line status] | [Up to 2 compact icon actions]
 */
export function MobileTopBar({
  title,
  subtitle,
  onBack,
  backAriaLabel = "Back",
  backTestId,
  rightActions,
  testId = "mobile-top-bar",
}: MobileTopBarProps) {
  return (
    <header
      data-testid={testId}
      className="h-11 max-h-12 shrink-0 border-b border-line-subtle bg-surface px-1.5 flex items-center justify-between gap-1.5 min-w-0 overflow-hidden"
    >
      <div className="flex items-center gap-1 min-w-0 flex-1">
        {onBack && (
          <button
            type="button"
            data-testid={backTestId}
            onClick={onBack}
            aria-label={backAriaLabel}
            className="h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-lg text-fg-secondary hover:bg-hover hover:text-fg active:bg-active transition"
          >
            <ArrowLeft className="h-4.5 w-4.5" />
          </button>
        )}
        <div className="min-w-0 flex-1 leading-tight">
          <h1 className="text-[13.5px] font-semibold text-fg truncate">{title}</h1>
          {subtitle && (
            <div className="text-[10.5px] text-fg-muted truncate leading-tight">
              {subtitle}
            </div>
          )}
        </div>
      </div>

      {rightActions && (
        <div className="flex items-center gap-1 shrink-0">{rightActions}</div>
      )}
    </header>
  );
}
