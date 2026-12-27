import React, { useEffect, useRef } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

const ITEM_HEIGHT_PX = 32;
const WHEEL_HEIGHT_PX = ITEM_HEIGHT_PX * 5; // 160px: 2 above + 1 center + 2 below
const SPACER_HEIGHT_PX = ITEM_HEIGHT_PX * 2; // 64px top & bottom padding
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

interface WheelColumnProps {
  values: ReadonlyArray<number>;
  value: number;
  label: string;
  testIdPrefix: "wheel-hour" | "wheel-minute";
  disabled?: boolean;
  pageStep?: number;
  onChange: (next: number) => void;
}

function WheelColumn({
  values,
  value,
  label,
  testIdPrefix,
  disabled = false,
  pageStep = 5,
  onChange,
}: WheelColumnProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ignoreScrollUntilRef = useRef<number>(0);
  const maxVal = values.length - 1;

  // Keep scroll position aligned whenever `value` changes externally or via click/steppers.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const targetTop = value * ITEM_HEIGHT_PX;
    if (Math.abs(el.scrollTop - targetTop) < 1) return;
    ignoreScrollUntilRef.current = Date.now() + 140;
    if (typeof el.scrollTo === "function") {
      try {
        el.scrollTo({ top: targetTop, behavior: "smooth" });
      } catch {
        el.scrollTop = targetTop;
      }
    } else {
      el.scrollTop = targetTop;
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
      }
    };
  }, []);

  const stepValue = (delta: number) => {
    if (disabled) return;
    const len = values.length;
    const next = ((value + delta) % len + len) % len;
    onChange(next);
  };

  const handleScroll = () => {
    if (disabled) return;
    if (Date.now() < ignoreScrollUntilRef.current) return;
    if (scrollTimerRef.current !== null) {
      clearTimeout(scrollTimerRef.current);
    }
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      const el = listRef.current;
      if (!el) return;
      const idx = Math.min(maxVal, Math.max(0, Math.round(el.scrollTop / ITEM_HEIGHT_PX)));
      if (idx !== value) {
        onChange(idx);
      }
    }, 85);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    switch (e.key) {
      case "ArrowUp":
        e.preventDefault();
        stepValue(-1);
        break;
      case "ArrowDown":
        e.preventDefault();
        stepValue(1);
        break;
      case "PageUp":
        e.preventDefault();
        stepValue(-pageStep);
        break;
      case "PageDown":
        e.preventDefault();
        stepValue(pageStep);
        break;
      case "Home":
        e.preventDefault();
        onChange(0);
        break;
      case "End":
        e.preventDefault();
        onChange(maxVal);
        break;
    }
  };

  return (
    <div className="flex flex-col items-center gap-1 min-w-0 flex-1 max-w-[116px]">
      <span className="text-[10px] font-medium uppercase tracking-wider text-fg-muted select-none">
        {label}
      </span>

      <button
        type="button"
        data-testid={`${testIdPrefix}-dec`}
        aria-label={`${label} -1`}
        disabled={disabled}
        onClick={() => stepValue(-1)}
        className="h-6 w-full inline-flex items-center justify-center rounded-md text-fg-muted hover:text-fg hover:bg-hover disabled:opacity-40 transition"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>

      <div className="relative w-full" style={{ height: `${WHEEL_HEIGHT_PX}px` }}>
        {/* Center selection highlight band */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0.5 top-1/2 -translate-y-1/2 h-8 rounded-lg border border-accent-line/70 bg-accent-subtle/55"
        />

        {/* Soft top & bottom fade edges */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-11 z-10 rounded-t-lg bg-gradient-to-b from-canvas via-canvas/75 to-transparent"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-11 z-10 rounded-b-lg bg-gradient-to-t from-canvas via-canvas/75 to-transparent"
        />

        <div
          ref={listRef}
          role="listbox"
          tabIndex={disabled ? -1 : 0}
          aria-label={label}
          aria-activedescendant={`${testIdPrefix}-opt-${pad2(value)}`}
          data-testid={`${testIdPrefix}-list`}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          style={{
            height: `${WHEEL_HEIGHT_PX}px`,
            scrollbarWidth: "none",
          }}
          className="relative z-0 w-full overflow-y-auto snap-y snap-mandatory focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-line rounded-lg [&::-webkit-scrollbar]:hidden"
        >
          <div style={{ height: `${SPACER_HEIGHT_PX}px` }} aria-hidden="true" />
          {values.map((v) => {
            const isSelected = v === value;
            const dist = Math.abs(v - value);
            const textTone = isSelected
              ? "text-base font-semibold text-fg"
              : dist === 1
                ? "text-sm font-medium text-fg-secondary"
                : "text-xs text-fg-faint";
            const formatted = pad2(v);
            return (
              <button
                key={v}
                id={`${testIdPrefix}-opt-${formatted}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`${testIdPrefix}-${formatted}`}
                disabled={disabled}
                onClick={() => onChange(v)}
                style={{ height: `${ITEM_HEIGHT_PX}px` }}
                className={`w-full snap-center flex items-center justify-center font-mono tabular-nums transition-colors select-none cursor-pointer hover:text-fg disabled:cursor-not-allowed ${textTone}`}
              >
                {formatted}
              </button>
            );
          })}
          <div style={{ height: `${SPACER_HEIGHT_PX}px` }} aria-hidden="true" />
        </div>
      </div>

      <button
        type="button"
        data-testid={`${testIdPrefix}-inc`}
        aria-label={`${label} +1`}
        disabled={disabled}
        onClick={() => stepValue(1)}
        className="h-6 w-full inline-flex items-center justify-center rounded-md text-fg-muted hover:text-fg hover:bg-hover disabled:opacity-40 transition"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export interface ScrollWheelTimePickerProps {
  hour: number;
  minute: number;
  hourLabel: string;
  minuteLabel: string;
  timeHeading?: string;
  disabled?: boolean;
  onChange: (next: { hour: number; minute: number }) => void;
}

export function ScrollWheelTimePicker({
  hour,
  minute,
  hourLabel,
  minuteLabel,
  timeHeading,
  disabled = false,
  onChange,
}: ScrollWheelTimePickerProps) {
  return (
    <div
      data-testid="schedule-time-wheel"
      className="rounded-xl border border-line bg-canvas px-3 py-2.5"
    >
      {timeHeading && (
        <div className="flex items-center justify-between gap-2 pb-1.5 mb-1 border-b border-line-subtle">
          <span className="text-[11px] font-medium text-fg-secondary">{timeHeading}</span>
          <span
            data-testid="schedule-time-readout"
            className="font-mono text-xs font-semibold text-accent-text tabular-nums"
          >
            {pad2(hour)}:{pad2(minute)}
          </span>
        </div>
      )}

      <div className="flex items-center justify-center gap-2 sm:gap-3">
        <WheelColumn
          values={HOURS}
          value={hour}
          label={hourLabel}
          testIdPrefix="wheel-hour"
          disabled={disabled}
          pageStep={3}
          onChange={(nextHour) => onChange({ hour: nextHour, minute })}
        />

        <span
          aria-hidden="true"
          className="font-mono text-lg font-bold text-fg-muted select-none pt-4"
        >
          :
        </span>

        <WheelColumn
          values={MINUTES}
          value={minute}
          label={minuteLabel}
          testIdPrefix="wheel-minute"
          disabled={disabled}
          pageStep={5}
          onChange={(nextMinute) => onChange({ hour, minute: nextMinute })}
        />
      </div>
    </div>
  );
}
