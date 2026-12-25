import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  computeBubbleLayout,
  type BubbleLayoutResult,
  type TourPlacement,
  type TourRect,
} from "./tourPosition";

export interface SpotlightTourStepAction {
  label: string;
  variant?: "primary" | "secondary";
  testId?: string;
  onClick: () => void | Promise<void>;
}

export interface SpotlightTourStep {
  id: string;
  /** CSS selector(s) tried in priority order, or null/undefined for a centered card. */
  target?: string | string[] | null;
  placement?: TourPlacement;
  padding?: number;
  radius?: number;
  title: string;
  body: string;
  bullets?: string[];
  note?: string;
  /** Optional async/sync hook invoked before measuring the step's target element. */
  beforeEnter?: () => void | Promise<void>;
  /** Optional safe Quick Action CTA rendered inside the bubble. */
  quickAction?: SpotlightTourStepAction;
}

export interface SpotlightTourLabels {
  stepCounterPrefix: string;
  skipBtn: string;
  prevBtn: string;
  nextBtn: string;
  finishBtn: string;
  closeAria: string;
  stepDotsAria: string;
}

export interface SpotlightTourProps {
  open: boolean;
  steps: SpotlightTourStep[];
  labels: SpotlightTourLabels;
  initialStep?: number;
  allowTargetClick?: boolean;
  mobileBreakpoint?: number;
  bubbleMaxWidth?: number;
  /** Invoked when the user exits via Skip, Close button, or Escape. */
  onSkip: () => void;
  /** Invoked when the user completes the final step via Finish. */
  onFinish: () => void;
  /** Optional active step change callback (useful for testing/telemetry). */
  onStepChange?: (stepIndex: number, stepId: string) => void;
}

export type TourKeyboardAction = "next" | "prev" | "close" | null;

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function resolveTourKeyboardAction(
  key: string,
  target: EventTarget | null,
  currentStep: number,
  totalSteps: number
): TourKeyboardAction {
  if (key === "Escape") return "close";
  if (isEditableKeyboardTarget(target)) return null;
  if (key === "ArrowRight") {
    return currentStep < totalSteps - 1 ? "next" : null;
  }
  if (key === "ArrowLeft") {
    return currentStep > 0 ? "prev" : null;
  }
  return null;
}

export function normalizeTargetSelectors(target?: string | string[] | null): string[] {
  if (!target) return [];
  const raw = Array.isArray(target) ? target : [target];
  return raw.map((s) => s.trim()).filter((s) => s.length > 0);
}

export function findVisibleTourTarget(
  selectors: string[],
  root: ParentNode | null = typeof document !== "undefined" ? document : null
): { element: HTMLElement; rect: TourRect } | null {
  if (!root || selectors.length === 0) return null;
  for (const selector of selectors) {
    try {
      const node = root.querySelector(selector);
      if (!node || typeof (node as HTMLElement).getBoundingClientRect !== "function") {
        continue;
      }
      const el = node as HTMLElement;
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        return {
          element: el,
          rect: {
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          },
        };
      }
    } catch {
      // Ignore malformed selector and try next fallback.
    }
  }
  return null;
}

const DEFAULT_VIEWPORT = { width: 780, height: 660 };
const DEFAULT_BUBBLE_SIZE = { width: 380, height: 230 };
const TARGET_PROBE_TIMEOUT_MS = 300;

function readViewport(): { width: number; height: number } {
  if (typeof window === "undefined") return DEFAULT_VIEWPORT;
  return {
    width: window.innerWidth || DEFAULT_VIEWPORT.width,
    height: window.innerHeight || DEFAULT_VIEWPORT.height,
  };
}

export function SpotlightTour({
  open,
  steps,
  labels,
  initialStep = 0,
  allowTargetClick = false,
  mobileBreakpoint = 520,
  bubbleMaxWidth = 380,
  onSkip,
  onFinish,
  onStepChange,
}: SpotlightTourProps) {
  const safeInitial =
    steps.length > 0 ? Math.min(Math.max(0, initialStep), steps.length - 1) : 0;
  const [stepIndex, setStepIndex] = useState(safeInitial);
  const [maxVisited, setMaxVisited] = useState(safeInitial);
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [viewport, setViewport] = useState(readViewport);
  const [bubbleSize, setBubbleSize] = useState({
    width: bubbleMaxWidth,
    height: DEFAULT_BUBBLE_SIZE.height,
  });

  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const activeTargetElRef = useRef<HTMLElement | null>(null);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const onStepChangeRef = useRef(onStepChange);
  onStepChangeRef.current = onStepChange;
  const onSkipRef = useRef(onSkip);
  onSkipRef.current = onSkip;
  const maskId = `hydra-tour-mask-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  // Sync step index when tour opens or initialStep changes.
  useEffect(() => {
    if (!open) return;
    const clamped =
      stepsRef.current.length > 0
        ? Math.min(Math.max(0, initialStep), stepsRef.current.length - 1)
        : 0;
    setStepIndex(clamped);
    setMaxVisited(clamped);
  }, [open, initialStep]);

  const safeIndex =
    steps.length > 0 ? Math.min(Math.max(0, stepIndex), steps.length - 1) : 0;
  const stepIndexRef = useRef(safeIndex);
  stepIndexRef.current = safeIndex;
  const currentStep = steps[safeIndex] ?? null;
  const isFirst = safeIndex <= 0;
  const isLast = safeIndex >= steps.length - 1;

  useEffect(() => {
    const step = stepsRef.current[safeIndex];
    if (open && step) {
      onStepChangeRef.current?.(safeIndex, step.id);
    }
  }, [open, safeIndex]);

  const measureCurrentTarget = useCallback(() => {
    setViewport(readViewport());
    const el = activeTargetElRef.current;
    const step = stepsRef.current[stepIndexRef.current];
    if (el && el.isConnected) {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        setTargetRect({
          left: box.left,
          top: box.top,
          width: box.width,
          height: box.height,
        });
      } else {
        setTargetRect(null);
      }
    } else if (step) {
      const found = findVisibleTourTarget(normalizeTargetSelectors(step.target));
      activeTargetElRef.current = found?.element ?? null;
      setTargetRect(found?.rect ?? null);
    }
    if (bubbleRef.current) {
      const bRect = bubbleRef.current.getBoundingClientRect();
      if (bRect.width > 0 && bRect.height > 0) {
        setBubbleSize({ width: bRect.width, height: bRect.height });
      }
    }
  }, []);

  // Step transition lifecycle: strictly keyed by [open, safeIndex] so parent re-renders
  // (e.g. beforeEnter expanding a settings drawer) never abort DOM probing or re-run beforeEnter.
  useEffect(() => {
    const step = stepsRef.current[safeIndex];
    if (!open || !step || typeof window === "undefined") {
      return;
    }

    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    let probeTimer: number | null = null;
    let rafA: number | null = null;
    let rafB: number | null = null;

    const selectors = normalizeTargetSelectors(step.target);
    activeTargetElRef.current = null;
    setTargetRect(null);

    const bindObservers = (el: HTMLElement | null) => {
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (!cancelled) measureCurrentTarget();
        });
        if (el) resizeObserver.observe(el);
        if (bubbleRef.current) resizeObserver.observe(bubbleRef.current);
      }
    };

    const runStepSetup = async () => {
      try {
        await step.beforeEnter?.();
      } catch {
        // Never allow a beforeEnter hook error to freeze the tour.
      }
      if (cancelled) return;

      if (selectors.length === 0) {
        activeTargetElRef.current = null;
        setTargetRect(null);
        bindObservers(null);
        measureCurrentTarget();
        return;
      }

      const startMs = Date.now();
      const probe = () => {
        if (cancelled) return;
        const found = findVisibleTourTarget(selectors);
        if (found) {
          activeTargetElRef.current = found.element;
          const vp = readViewport();
          const outOfView =
            found.rect.top < 24 ||
            found.rect.top + found.rect.height > vp.height - 24 ||
            found.rect.left < 12 ||
            found.rect.left + found.rect.width > vp.width - 12;
          if (outOfView && typeof found.element.scrollIntoView === "function") {
            try {
              found.element.scrollIntoView({
                behavior: "smooth",
                block: "nearest",
                inline: "nearest",
              });
            } catch {
              // Ignore scrollIntoView errors in synthetic environments.
            }
          }
          setTargetRect(found.rect);
          bindObservers(found.element);
          rafB = window.requestAnimationFrame(() => {
            if (!cancelled) measureCurrentTarget();
          });
          return;
        }
        if (Date.now() - startMs < TARGET_PROBE_TIMEOUT_MS) {
          probeTimer = window.setTimeout(probe, 30);
          return;
        }
        // Target missing after probe window -> graceful center fallback.
        activeTargetElRef.current = null;
        setTargetRect(null);
        bindObservers(null);
        measureCurrentTarget();
      };

      rafA = window.requestAnimationFrame(() => {
        if (cancelled) return;
        rafB = window.requestAnimationFrame(probe);
      });
    };

    void runStepSetup();

    const onViewportChange = () => {
      if (!cancelled) measureCurrentTarget();
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);

    return () => {
      cancelled = true;
      if (rafA !== null) window.cancelAnimationFrame(rafA);
      if (rafB !== null) window.cancelAnimationFrame(rafB);
      if (probeTimer !== null) window.clearTimeout(probeTimer);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, safeIndex, measureCurrentTarget]);

  const goToStep = useCallback((nextIndex: number) => {
    const total = stepsRef.current.length;
    if (total <= 0) return;
    const clamped = Math.min(Math.max(0, nextIndex), total - 1);
    setStepIndex(clamped);
    setMaxVisited((mv) => Math.max(mv, clamped));
  }, []);

  const goNext = useCallback(() => {
    goToStep(stepIndexRef.current + 1);
  }, [goToStep]);

  const goPrev = useCallback(() => {
    goToStep(stepIndexRef.current - 1);
  }, [goToStep]);

  // Keyboard navigation: ArrowRight / ArrowLeft / Escape.
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const action = resolveTourKeyboardAction(
        ev.key,
        ev.target,
        stepIndexRef.current,
        stepsRef.current.length
      );
      if (!action) return;
      ev.preventDefault();
      if (action === "close") {
        onSkipRef.current();
      } else if (action === "next") {
        goNext();
      } else if (action === "prev") {
        goPrev();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, goNext, goPrev]);

  const layout: BubbleLayoutResult = useMemo(
    () =>
      computeBubbleLayout({
        targetRect,
        bubbleSize: {
          width: Math.min(bubbleSize.width, bubbleMaxWidth),
          height: bubbleSize.height,
        },
        viewport,
        preferredPlacement: currentStep?.placement ?? "bottom",
        padding: currentStep?.padding ?? 8,
        radius: currentStep?.radius ?? 10,
        mobileBreakpoint,
      }),
    [targetRect, bubbleSize, bubbleMaxWidth, viewport, currentStep, mobileBreakpoint]
  );

  if (!open || !currentStep) {
    return null;
  }

  const titleId = `hydra-tour-title-${currentStep.id}`;
  const arrowStyle: React.CSSProperties | undefined = layout.arrow
    ? layout.arrow.side === "top" || layout.arrow.side === "bottom"
      ? { left: `${layout.arrow.offsetPx}px` }
      : { top: `${layout.arrow.offsetPx}px` }
    : undefined;

  return (
    <div
      className="tour-overlay"
      data-testid="spotlight-tour-overlay"
      data-allow-target-click={allowTargetClick ? "true" : "false"}
      onClick={(ev) => {
        // Block stray clicks behind the scrim without accidentally dismissing the tour.
        ev.stopPropagation();
      }}
    >
      {/* Full-viewport SVG rounded-cutout scrim */}
      <svg
        className="tour-scrim-svg"
        width={viewport.width}
        height={viewport.height}
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        aria-hidden="true"
        data-testid="tour-scrim-svg"
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width={viewport.width} height={viewport.height} fill="#ffffff" />
            {layout.spotlight && (
              <rect
                x={layout.spotlight.left}
                y={layout.spotlight.top}
                width={layout.spotlight.width}
                height={layout.spotlight.height}
                rx={layout.spotlight.radius}
                ry={layout.spotlight.radius}
                fill="#000000"
              />
            )}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width={viewport.width}
          height={viewport.height}
          fill="rgba(0, 0, 0, 0.56)"
          mask={`url(#${maskId})`}
        />
      </svg>

      {/* Highlight ring around active target */}
      {layout.spotlight && (
        <div
          className="tour-spotlight-ring"
          data-testid="tour-spotlight-ring"
          aria-hidden="true"
          style={{
            left: `${layout.spotlight.left}px`,
            top: `${layout.spotlight.top}px`,
            width: `${layout.spotlight.width}px`,
            height: `${layout.spotlight.height}px`,
            borderRadius: `${layout.spotlight.radius}px`,
          }}
        />
      )}

      {/* Floating Coachmark Bubble */}
      <div
        ref={bubbleRef}
        className={`tour-bubble tour-bubble-${layout.mode}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="spotlight-tour-bubble"
        data-step-id={currentStep.id}
        data-placement={layout.placement}
        style={{
          left: `${layout.left}px`,
          top: `${layout.top}px`,
          width: `${layout.width}px`,
          maxWidth: `${layout.maxWidth}px`,
        }}
        onClick={(ev) => ev.stopPropagation()}
      >
        {layout.arrow && (
          <span
            className={`tour-bubble-arrow tour-bubble-arrow-${layout.arrow.side}`}
            data-testid="tour-bubble-arrow"
            data-arrow-side={layout.arrow.side}
            style={arrowStyle}
            aria-hidden="true"
          />
        )}

        <div className="tour-bubble-header">
          <div className="tour-bubble-meta">
            <span className="pill pill-role" data-testid="tour-step-counter">
              {labels.stepCounterPrefix} {safeIndex + 1} / {steps.length}
            </span>
            <div className="tour-dots" role="group" aria-label={labels.stepDotsAria}>
              {steps.map((s, idx) => {
                const visited = idx <= maxVisited;
                const active = idx === safeIndex;
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`tour-dot ${active ? "tour-dot-active" : visited ? "tour-dot-visited" : ""}`}
                    disabled={!visited}
                    aria-label={`${labels.stepCounterPrefix} ${idx + 1}: ${s.title}`}
                    aria-current={active ? "step" : undefined}
                    data-testid={`tour-step-dot-${idx}`}
                    onClick={() => {
                      if (visited) setStepIndex(idx);
                    }}
                  />
                );
              })}
            </div>
          </div>
          <button
            type="button"
            className="btn-dismiss"
            onClick={onSkip}
            aria-label={labels.closeAria}
            data-testid="tour-close-btn"
          >
            ×
          </button>
        </div>

        <div className="tour-bubble-body">
          <h3 id={titleId} className="tour-bubble-title" data-testid="tour-step-title">
            {currentStep.title}
          </h3>
          <p className="tour-bubble-desc" data-testid="tour-step-body">
            {currentStep.body}
          </p>
          {currentStep.bullets && currentStep.bullets.length > 0 && (
            <ul className="tour-bubble-bullets" data-testid="tour-step-bullets">
              {currentStep.bullets.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          )}
          {currentStep.note && (
            <p className="tour-bubble-note" data-testid="tour-step-note">
              {currentStep.note}
            </p>
          )}
          {currentStep.quickAction && (
            <div className="tour-quick-cta-wrap">
              <button
                type="button"
                className={`btn ${
                  currentStep.quickAction.variant === "secondary"
                    ? "btn-secondary"
                    : "btn-primary"
                }`}
                data-testid={currentStep.quickAction.testId ?? "tour-quick-cta"}
                onClick={() => void currentStep.quickAction?.onClick()}
              >
                {currentStep.quickAction.label}
              </button>
            </div>
          )}
        </div>

        <div className="tour-bubble-footer">
          <button
            type="button"
            className="btn-link"
            onClick={onSkip}
            data-testid="tour-skip-btn"
          >
            {labels.skipBtn}
          </button>
          <div className="tour-footer-actions">
            {!isFirst && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={goPrev}
                data-testid="tour-prev-btn"
              >
                {labels.prevBtn}
              </button>
            )}
            {!isLast ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={goNext}
                data-testid="tour-next-btn"
              >
                {labels.nextBtn}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={onFinish}
                data-testid="tour-finish-btn"
              >
                {labels.finishBtn}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
