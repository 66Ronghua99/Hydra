import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, CheckCircle2, ChevronLeft, ChevronRight, X } from "lucide-react";
import {
  computeBubbleLayout,
  type BubbleLayoutResult,
  type TourPlacement,
  type TourRect,
} from "./tourPosition.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface SpotlightTourBullet {
  label: string;
  detail: string;
}

export interface SpotlightTourQuickCta {
  label: string;
  disabled?: boolean;
  disabledHint?: string;
  onClick: () => void;
}

export interface SpotlightTourStep {
  id: string;
  /** `data-tour` anchor value(s) in priority order, or `null` for a centered card. */
  target: string | ReadonlyArray<string> | null;
  preferredPlacement?: TourPlacement;
  padding?: number;
  radius?: number;
  title: string;
  body: string;
  bullets?: ReadonlyArray<SpotlightTourBullet>;
  footnote?: string;
  beforeEnter?: () => void | Promise<void>;
  quickCta?: SpotlightTourQuickCta;
}

export interface SpotlightTourLabels {
  stepProgress: (current: number, total: number) => string;
  skip: string;
  prev: string;
  next: string;
  finish: string;
  closeAria: string;
  dotsAria: string;
  keyboardHint?: string;
}

export interface SpotlightTourProps {
  steps: ReadonlyArray<SpotlightTourStep>;
  initialStep?: number;
  labels: SpotlightTourLabels;
  onComplete: () => void;
  onSkip: () => void;
  onStepChange?: (stepIndex: number, step: SpotlightTourStep) => void;
}

const DEFAULT_BUBBLE_WIDTH = 368;
const DEFAULT_BUBBLE_HEIGHT = 240;
const TARGET_PROBE_TIMEOUT_MS = 300;
const TARGET_PROBE_INTERVAL_MS = 40;

export function clampTourStepIndex(step: number, total: number): number {
  if (total <= 0) return 0;
  if (!Number.isFinite(step)) return 0;
  return Math.max(0, Math.min(total - 1, Math.trunc(step)));
}

export function resolveTourTargetElement(
  target: string | ReadonlyArray<string> | null
): HTMLElement | null {
  if (!target || typeof document === "undefined") return null;
  const keys = Array.isArray(target) ? target : [target];
  for (const key of keys) {
    if (!key) continue;
    const escaped = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const nodes = document.querySelectorAll<HTMLElement>(`[data-tour="${escaped}"]`);
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return el;
      }
    }
  }
  return null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined") return false;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function readViewport(): { width: number; height: number } {
  if (typeof window === "undefined") {
    return { width: 1280, height: 800 };
  }
  return {
    width: window.innerWidth || document.documentElement?.clientWidth || 1280,
    height: window.innerHeight || document.documentElement?.clientHeight || 800,
  };
}

function toTourRect(el: HTMLElement | null): TourRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return {
    top: r.top,
    left: r.left,
    width: r.width,
    height: r.height,
  };
}

export function SpotlightTour({
  steps,
  initialStep = 0,
  labels,
  onComplete,
  onSkip,
  onStepChange,
}: SpotlightTourProps) {
  const maskId = useId();
  const titleId = useId();

  const [stepIndex, setStepIndex] = useState(() =>
    clampTourStepIndex(initialStep, steps.length)
  );
  const [maxVisited, setMaxVisited] = useState(() =>
    clampTourStepIndex(initialStep, steps.length)
  );
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [viewport, setViewport] = useState(readViewport);
  const [bubbleSize, setBubbleSize] = useState({
    width: DEFAULT_BUBBLE_WIDTH,
    height: DEFAULT_BUBBLE_HEIGHT,
  });

  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const targetElRef = useRef<HTMLElement | null>(null);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const onStepChangeRef = useRef(onStepChange);
  onStepChangeRef.current = onStepChange;
  const onSkipRef = useRef(onSkip);
  onSkipRef.current = onSkip;

  const safeIndex = clampTourStepIndex(stepIndex, steps.length);
  const stepIndexRef = useRef(safeIndex);
  stepIndexRef.current = safeIndex;
  const currentStep = steps[safeIndex];
  const isFirst = safeIndex === 0;
  const isLast = safeIndex === steps.length - 1;

  const goToStep = useCallback(
    (next: number) => {
      const clamped = clampTourStepIndex(next, stepsRef.current.length);
      setStepIndex(clamped);
      setMaxVisited((prev) => Math.max(prev, clamped));
    },
    []
  );

  // Measure bubble size cleanly via ResizeObserver / layout effect.
  const measureBubble = useCallback(() => {
    const el = bubbleRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const width = Math.ceil(r.width);
    const height = Math.ceil(r.height);
    setBubbleSize((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height }
    );
  }, []);

  const refreshGeometry = useCallback(() => {
    setViewport(readViewport());
    const step = stepsRef.current[safeIndex];
    if (!step || !step.target) {
      targetElRef.current = null;
      setTargetRect(null);
      measureBubble();
      return;
    }
    const resolved = resolveTourTargetElement(step.target);
    targetElRef.current = resolved;
    setTargetRect(toTourRect(resolved));
    measureBubble();
  }, [safeIndex, measureBubble]);

  // Step transition lifecycle: run beforeEnter and measure synchronously before paint whenever
  // the target already exists in DOM (eliminating 2-frame stale coordinates), falling back to
  // rAF + 300ms probing only for async beforeEnter hooks or lazy-mounted targets.
  useIsomorphicLayoutEffect(() => {
    const step = stepsRef.current[safeIndex];
    if (!step) return;
    onStepChangeRef.current?.(safeIndex, step);

    let cancelled = false;
    let probeTimer: ReturnType<typeof setInterval> | null = null;
    let raf1 = 0;
    let raf2 = 0;
    let targetObserver: ResizeObserver | null = null;

    const cleanupProbe = () => {
      if (probeTimer !== null) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
    };

    const bindTargetElement = (el: HTMLElement | null) => {
      targetElRef.current = el;
      setViewport(readViewport());
      if (!el) {
        setTargetRect(null);
        measureBubble();
        return;
      }
      const rect = el.getBoundingClientRect();
      const vp = readViewport();
      const outOfView =
        rect.top < 12 ||
        rect.bottom > vp.height - 12 ||
        rect.left < 12 ||
        rect.right > vp.width - 12;
      if (outOfView && typeof el.scrollIntoView === "function") {
        try {
          el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
        } catch {
          // ignore smooth scroll failures in headless/older environments
        }
      }
      setTargetRect(toTourRect(el));
      measureBubble();
      if (typeof ResizeObserver !== "undefined") {
        targetObserver?.disconnect();
        targetObserver = new ResizeObserver(() => {
          if (!cancelled) {
            setTargetRect(toTourRect(targetElRef.current));
          }
        });
        targetObserver.observe(el);
      }
    };

    const startProbing = () => {
      if (cancelled) return;
      if (!step.target) {
        bindTargetElement(null);
        return;
      }
      const immediate = resolveTourTargetElement(step.target);
      if (immediate) {
        bindTargetElement(immediate);
        return;
      }
      setTargetRect(null);
      measureBubble();
      const startedAt = Date.now();
      probeTimer = setInterval(() => {
        if (cancelled) {
          cleanupProbe();
          return;
        }
        const found = resolveTourTargetElement(step.target);
        if (found) {
          cleanupProbe();
          bindTargetElement(found);
          return;
        }
        if (Date.now() - startedAt >= TARGET_PROBE_TIMEOUT_MS) {
          cleanupProbe();
          bindTargetElement(null);
        }
      }, TARGET_PROBE_INTERVAL_MS);
    };

    let beforeResult: void | Promise<void>;
    try {
      beforeResult = step.beforeEnter?.();
    } catch {
      beforeResult = undefined;
    }

    const isThenable =
      beforeResult !== null &&
      beforeResult !== undefined &&
      typeof (beforeResult as PromiseLike<void>).then === "function";

    if (isThenable) {
      void Promise.resolve(beforeResult)
        .catch(() => {})
        .then(() => {
          if (cancelled) return;
          if (typeof requestAnimationFrame === "function") {
            raf1 = requestAnimationFrame(() => {
              if (!cancelled) startProbing();
            });
          } else {
            startProbing();
          }
        });
    } else {
      // Synchronous beforeEnter (or none): measure bubble & target immediately before paint!
      startProbing();
      // Re-measure once after next frame in case beforeEnter expanded a sidebar or switched a tab.
      if (typeof requestAnimationFrame === "function") {
        raf1 = requestAnimationFrame(() => {
          if (cancelled) return;
          raf2 = requestAnimationFrame(() => {
            if (!cancelled) {
              if (step.target && !targetElRef.current) {
                const late = resolveTourTargetElement(step.target);
                if (late) bindTargetElement(late);
              } else if (targetElRef.current) {
                setTargetRect(toTourRect(targetElRef.current));
              }
              measureBubble();
            }
          });
        });
      }
    }

    return () => {
      cancelled = true;
      cleanupProbe();
      if (raf1 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf1);
      if (raf2 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf2);
      targetObserver?.disconnect();
    };
  }, [safeIndex, measureBubble]);

  // Keep bubble & spotlight live on window resize, capture-phase scroll, and bubble content resize.
  useIsomorphicLayoutEffect(() => {
    measureBubble();
  }, [
    safeIndex,
    currentStep?.title,
    currentStep?.body,
    currentStep?.bullets?.length,
    currentStep?.footnote,
    currentStep?.quickCta?.label,
    measureBubble,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResizeOrScroll = () => refreshGeometry();
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);

    let bubbleObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && bubbleRef.current) {
      bubbleObserver = new ResizeObserver(() => measureBubble());
      bubbleObserver.observe(bubbleRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      bubbleObserver?.disconnect();
    };
  }, [refreshGeometry, measureBubble]);

  // Keyboard navigation: Esc -> Skip, ArrowRight -> Next, ArrowLeft -> Back.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onSkipRef.current();
        return;
      }
      if (isEditableKeyboardTarget(e.target)) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        goToStep(stepIndexRef.current + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToStep(stepIndexRef.current - 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [goToStep]);

  if (!currentStep) return null;

  const layout: BubbleLayoutResult = computeBubbleLayout({
    targetRect,
    bubbleSize,
    viewport,
    preferredPlacement: currentStep.preferredPlacement,
    padding: currentStep.padding ?? 8,
  });

  const radius = currentStep.radius ?? 10;
  const spot = layout.spotlightRect;

  const arrowStyle: React.CSSProperties | undefined = (() => {
    if (!layout.arrowSide) return undefined;
    switch (layout.arrowSide) {
      case "top":
        return {
          top: -6,
          left: layout.arrowOffsetPx - 6,
          borderTopWidth: 1,
          borderLeftWidth: 1,
        };
      case "bottom":
        return {
          bottom: -6,
          left: layout.arrowOffsetPx - 6,
          borderBottomWidth: 1,
          borderRightWidth: 1,
        };
      case "left":
        return {
          left: -6,
          top: layout.arrowOffsetPx - 6,
          borderBottomWidth: 1,
          borderLeftWidth: 1,
        };
      case "right":
        return {
          right: -6,
          top: layout.arrowOffsetPx - 6,
          borderTopWidth: 1,
          borderRightWidth: 1,
        };
    }
  })();

  return (
    <div
      data-testid="spotlight-tour-overlay"
      data-step-id={currentStep.id}
      data-layout-mode={layout.mode}
      className="fixed inset-0 z-[60] pointer-events-auto select-none"
      onClick={(e) => {
        // Intercept clicks outside the bubble without closing the tour to prevent accidental clicks on background controls.
        e.stopPropagation();
      }}
    >
      {/* Full-viewport SVG spotlight scrim with rounded cutout mask */}
      <svg
        aria-hidden="true"
        className="fixed inset-0 h-full w-full pointer-events-none"
        width={viewport.width}
        height={viewport.height}
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="100%" height="100%" fill="white" />
            {spot && (
              <rect
                x={spot.left}
                y={spot.top}
                width={spot.width}
                height={spot.height}
                rx={radius}
                ry={radius}
                fill="black"
              />
            )}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width="100%"
          height="100%"
          fill="rgba(0, 0, 0, 0.56)"
          mask={`url(#${maskId})`}
        />
      </svg>

      {/* Spotlight highlight ring (strictly frame-synced with SVG mask cutout — zero lagging transition) */}
      {spot && (
        <div
          aria-hidden="true"
          data-testid="tour-spotlight-ring"
          className="fixed pointer-events-none border-2 border-accent"
          style={{
            left: spot.left,
            top: spot.top,
            width: spot.width,
            height: spot.height,
            borderRadius: radius,
            boxShadow:
              "0 0 0 4px color-mix(in srgb, var(--accent, #6366f1) 24%, transparent)",
          }}
        />
      )}

      {/* Floating Coachmark Bubble (zero left/top lag so height changes never overflow viewport bottom) */}
      <div
        ref={bubbleRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="spotlight-tour-bubble"
        data-placement={layout.placement}
        data-step-id={currentStep.id}
        onClick={(e) => e.stopPropagation()}
        style={{
          left: layout.x,
          top: layout.y,
          width: layout.width,
          maxHeight: Math.max(180, viewport.height - 24),
        }}
        className="fixed rounded-2xl border border-line bg-surface text-fg shadow-2xl flex flex-col select-text"
      >
        {/* Directional pointer arrow */}
        {layout.arrowSide && arrowStyle && (
          <div
            aria-hidden="true"
            data-testid="tour-bubble-arrow"
            data-arrow-side={layout.arrowSide}
            style={arrowStyle}
            className="absolute h-3 w-3 rotate-45 bg-surface border-line pointer-events-none"
          />
        )}

        {/* Top Bar: Step counter + clickable progress dots + close */}
        <div className="px-4 pt-3 pb-2 border-b border-line-subtle flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              data-testid="tour-step-counter"
              className="rounded-md bg-accent-subtle border border-accent-line px-1.5 py-0.5 text-[10.5px] font-semibold text-accent-text shrink-0 tabular-nums"
            >
              {labels.stepProgress(safeIndex + 1, steps.length)}
            </span>

            <div
              role="tablist"
              aria-label={labels.dotsAria}
              className="flex items-center gap-1"
            >
              {steps.map((s, idx) => {
                const isCurrent = idx === safeIndex;
                const canJump = idx <= maxVisited;
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={isCurrent}
                    aria-label={labels.stepProgress(idx + 1, steps.length)}
                    data-testid={`tour-dot-${idx}`}
                    disabled={!canJump}
                    onClick={() => canJump && goToStep(idx)}
                    className={`h-2 rounded-full transition-all ${
                      isCurrent
                        ? "w-4 bg-accent"
                        : canJump
                        ? "w-2 bg-fg-muted hover:bg-fg-secondary cursor-pointer"
                        : "w-2 bg-line cursor-default"
                    }`}
                  />
                );
              })}
            </div>
          </div>

          <button
            type="button"
            data-testid="tour-close-btn"
            onClick={onSkip}
            aria-label={labels.closeAria}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="px-4 py-3 space-y-2.5 overflow-y-auto min-h-0 flex-1">
          <h2
            id={titleId}
            data-testid="tour-step-title"
            className="text-sm font-semibold text-fg leading-snug"
          >
            {currentStep.title}
          </h2>
          <p className="text-xs text-fg-secondary leading-relaxed">{currentStep.body}</p>

          {currentStep.bullets && currentStep.bullets.length > 0 && (
            <ul className="space-y-1.5 pt-0.5">
              {currentStep.bullets.map((b) => (
                <li
                  key={b.label}
                  className="rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 text-[11.5px] leading-snug"
                >
                  <span className="font-semibold text-fg">{b.label}</span>
                  <span className="text-fg-muted"> — {b.detail}</span>
                </li>
              ))}
            </ul>
          )}

          {currentStep.footnote && (
            <p className="text-[11px] text-fg-muted leading-snug italic">
              {currentStep.footnote}
            </p>
          )}

          {currentStep.quickCta && (
            <div className="pt-1 space-y-1">
              <button
                type="button"
                data-testid="tour-quick-cta"
                disabled={currentStep.quickCta.disabled}
                onClick={currentStep.quickCta.onClick}
                className="min-h-10 sm:min-h-8 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 px-3 text-xs font-medium text-accent-text transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <span>{currentStep.quickCta.label}</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </button>
              {currentStep.quickCta.disabled && currentStep.quickCta.disabledHint && (
                <p className="text-[11px] text-fg-muted">{currentStep.quickCta.disabledHint}</p>
              )}
            </div>
          )}
        </div>

        {/* Footer Controls */}
        <div className="px-4 py-2.5 border-t border-line-subtle bg-surface-subtle rounded-b-2xl flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              data-testid="tour-skip-btn"
              onClick={onSkip}
              className="min-h-11 sm:min-h-8 rounded-lg px-2.5 text-xs font-medium text-fg-muted hover:text-fg hover:bg-hover transition"
            >
              {labels.skip}
            </button>
            {labels.keyboardHint && (
              <span
                data-testid="tour-keyboard-hint"
                className="hidden sm:inline text-[10.5px] text-fg-faint whitespace-nowrap shrink-0"
              >
                {labels.keyboardHint}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!isFirst && (
              <button
                type="button"
                data-testid="tour-prev-btn"
                onClick={() => goToStep(safeIndex - 1)}
                className="min-h-11 sm:min-h-8 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary transition"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>{labels.prev}</span>
              </button>
            )}

            {isLast ? (
              <button
                type="button"
                data-testid="tour-finish-btn"
                onClick={onComplete}
                className="min-h-11 sm:min-h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 text-xs font-semibold text-accent-fg transition"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{labels.finish}</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="tour-next-btn"
                onClick={() => goToStep(safeIndex + 1)}
                className="min-h-11 sm:min-h-8 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-3.5 text-xs font-semibold text-accent-fg transition"
              >
                <span>{labels.next}</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
