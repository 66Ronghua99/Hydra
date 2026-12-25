export type TourPlacement = "bottom" | "top" | "right" | "left" | "center";
export type AnchoredPlacement = Exclude<TourPlacement, "center">;
export type ArrowSide = "top" | "bottom" | "left" | "right";

export interface TourRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface TourSize {
  width: number;
  height: number;
}

export interface TourViewport {
  width: number;
  height: number;
}

export interface BubbleLayoutInput {
  targetRect: TourRect | null;
  bubbleSize: TourSize;
  viewport: TourViewport;
  preferredPlacement?: TourPlacement;
  padding?: number;
  gap?: number;
  edgeMargin?: number;
  arrowSize?: number;
  mobileBreakpoint?: number;
}

export interface BubbleLayoutResult {
  mode: "anchored" | "mobile-edge" | "center";
  placement: TourPlacement;
  x: number;
  y: number;
  width: number;
  spotlightRect: TourRect | null;
  arrowSide: ArrowSide | null;
  arrowOffsetPx: number;
}

const DEFAULT_PADDING = 8;
const DEFAULT_GAP = 12;
const DEFAULT_EDGE_MARGIN = 12;
const DEFAULT_ARROW_MARGIN = 20;
const DEFAULT_MOBILE_BREAKPOINT = 640;

const ALL_ANCHORED_PLACEMENTS: readonly AnchoredPlacement[] = [
  "bottom",
  "top",
  "right",
  "left",
];

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

function oppositePlacement(p: AnchoredPlacement): AnchoredPlacement {
  switch (p) {
    case "bottom":
      return "top";
    case "top":
      return "bottom";
    case "right":
      return "left";
    case "left":
      return "right";
  }
}

function candidateOrder(preferred: AnchoredPlacement): AnchoredPlacement[] {
  const opp = oppositePlacement(preferred);
  const rest = ALL_ANCHORED_PLACEMENTS.filter((p) => p !== preferred && p !== opp);
  return [preferred, opp, ...rest];
}

function computeVisibleArea(
  x: number,
  y: number,
  w: number,
  h: number,
  viewport: TourViewport,
  edgeMargin: number
): number {
  const left = Math.max(edgeMargin, x);
  const right = Math.min(viewport.width - edgeMargin, x + w);
  const top = Math.max(edgeMargin, y);
  const bottom = Math.min(viewport.height - edgeMargin, y + h);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function clampSpotlightRect(
  targetRect: TourRect,
  padding: number,
  viewport: TourViewport
): TourRect {
  const left = clamp(targetRect.left - padding, 0, viewport.width);
  const top = clamp(targetRect.top - padding, 0, viewport.height);
  const right = clamp(targetRect.left + targetRect.width + padding, left, viewport.width);
  const bottom = clamp(targetRect.top + targetRect.height + padding, top, viewport.height);
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.max(0, Math.round(right - left)),
    height: Math.max(0, Math.round(bottom - top)),
  };
}

/**
 * Deterministic viewport-safe spotlight & coachmark bubble geometry calculator.
 *
 * Guarantees:
 * - Zero horizontal overflow and zero viewport clipping across Desktop (1440px, 1024px)
 *   and Mobile (< 640px, e.g. 390x844 PWA).
 * - Dynamic arrowOffsetPx always tracks the target center even when the bubble is clamped
 *   against a viewport edge.
 * - Missing or zero-size targets fall back cleanly to a centered card (never pointing at (0,0)).
 */
export function computeBubbleLayout(input: BubbleLayoutInput): BubbleLayoutResult {
  const padding = input.padding ?? DEFAULT_PADDING;
  const gap = input.gap ?? DEFAULT_GAP;
  const edgeMargin = input.edgeMargin ?? DEFAULT_EDGE_MARGIN;
  const mobileBreakpoint = input.mobileBreakpoint ?? DEFAULT_MOBILE_BREAKPOINT;
  const preferred = input.preferredPlacement ?? "bottom";

  const vw = Math.max(240, input.viewport.width);
  const vh = Math.max(240, input.viewport.height);
  const maxWidth = Math.max(200, vw - edgeMargin * 2);
  const maxHeight = Math.max(120, vh - edgeMargin * 2);
  const rawW = Math.max(200, input.bubbleSize.width);
  const rawH = Math.max(80, input.bubbleSize.height);

  const hasValidTarget =
    input.targetRect !== null &&
    Number.isFinite(input.targetRect.width) &&
    Number.isFinite(input.targetRect.height) &&
    input.targetRect.width > 0 &&
    input.targetRect.height > 0;

  if (!hasValidTarget || preferred === "center") {
    const width = Math.min(rawW, maxWidth);
    const height = Math.min(rawH, maxHeight);
    return {
      mode: "center",
      placement: "center",
      x: Math.round(clamp((vw - width) / 2, edgeMargin, vw - edgeMargin - width)),
      y: Math.round(clamp((vh - height) / 2, edgeMargin, vh - edgeMargin - height)),
      width: Math.round(width),
      spotlightRect: null,
      arrowSide: null,
      arrowOffsetPx: 0,
    };
  }

  const spotlightRect = clampSpotlightRect(input.targetRect!, padding, {
    width: vw,
    height: vh,
  });
  const targetCenterX = spotlightRect.left + spotlightRect.width / 2;
  const targetCenterY = spotlightRect.top + spotlightRect.height / 2;

  // Mobile narrow viewport: full-width safe edge card with horizontal arrow tracking target center.
  if (vw < mobileBreakpoint) {
    const width = maxWidth;
    const height = Math.min(rawH, maxHeight);
    const x = edgeMargin;
    const arrowOffsetPx = Math.round(
      clamp(
        targetCenterX - x,
        DEFAULT_ARROW_MARGIN,
        Math.max(DEFAULT_ARROW_MARGIN, width - DEFAULT_ARROW_MARGIN)
      )
    );

    const targetInUpperHalf = targetCenterY <= vh / 2;
    if (targetInUpperHalf) {
      const belowY = spotlightRect.top + spotlightRect.height + gap;
      const fitsBelow = belowY + height <= vh - edgeMargin;
      const y = fitsBelow
        ? belowY
        : Math.max(edgeMargin, vh - edgeMargin - height);
      return {
        mode: "mobile-edge",
        placement: "bottom",
        x: Math.round(x),
        y: Math.round(clamp(y, edgeMargin, Math.max(edgeMargin, vh - edgeMargin - height))),
        width: Math.round(width),
        spotlightRect,
        arrowSide: "top",
        arrowOffsetPx,
      };
    }

    const aboveY = spotlightRect.top - gap - height;
    const fitsAbove = aboveY >= edgeMargin;
    const y = fitsAbove ? aboveY : edgeMargin;
    return {
      mode: "mobile-edge",
      placement: "top",
      x: Math.round(x),
      y: Math.round(clamp(y, edgeMargin, Math.max(edgeMargin, vh - edgeMargin - height))),
      width: Math.round(width),
      spotlightRect,
      arrowSide: "bottom",
      arrowOffsetPx,
    };
  }

  // Desktop / wide viewport: 4-way automatic avoidance with dynamic arrow alignment.
  const width = Math.min(rawW, maxWidth);
  const height = Math.min(rawH, maxHeight);
  const order = candidateOrder(preferred);

  interface CandidateEval {
    placement: AnchoredPlacement;
    rawX: number;
    rawY: number;
    fits: boolean;
    visibleArea: number;
  }

  const evaluations: CandidateEval[] = order.map((placement) => {
    let rawX = 0;
    let rawY = 0;
    let fits = false;
    if (placement === "bottom") {
      rawX = clamp(targetCenterX - width / 2, edgeMargin, vw - edgeMargin - width);
      rawY = spotlightRect.top + spotlightRect.height + gap;
      fits = rawY >= edgeMargin && rawY + height <= vh - edgeMargin;
    } else if (placement === "top") {
      rawX = clamp(targetCenterX - width / 2, edgeMargin, vw - edgeMargin - width);
      rawY = spotlightRect.top - gap - height;
      fits = rawY >= edgeMargin && rawY + height <= vh - edgeMargin;
    } else if (placement === "right") {
      rawX = spotlightRect.left + spotlightRect.width + gap;
      rawY = clamp(targetCenterY - height / 2, edgeMargin, vh - edgeMargin - height);
      fits = rawX >= edgeMargin && rawX + width <= vw - edgeMargin;
    } else {
      rawX = spotlightRect.left - gap - width;
      rawY = clamp(targetCenterY - height / 2, edgeMargin, vh - edgeMargin - height);
      fits = rawX >= edgeMargin && rawX + width <= vw - edgeMargin;
    }
    const visibleArea = computeVisibleArea(rawX, rawY, width, height, { width: vw, height: vh }, edgeMargin);
    return { placement, rawX, rawY, fits, visibleArea };
  });

  const chosen =
    evaluations.find((ev) => ev.fits) ??
    evaluations.reduce((best, cur) => (cur.visibleArea > best.visibleArea ? cur : best), evaluations[0]!);

  const finalX = Math.round(clamp(chosen.rawX, edgeMargin, Math.max(edgeMargin, vw - edgeMargin - width)));
  const finalY = Math.round(clamp(chosen.rawY, edgeMargin, Math.max(edgeMargin, vh - edgeMargin - height)));

  let arrowSide: ArrowSide;
  let arrowOffsetPx: number;
  if (chosen.placement === "bottom") {
    arrowSide = "top";
    arrowOffsetPx = Math.round(
      clamp(
        targetCenterX - finalX,
        DEFAULT_ARROW_MARGIN,
        Math.max(DEFAULT_ARROW_MARGIN, width - DEFAULT_ARROW_MARGIN)
      )
    );
  } else if (chosen.placement === "top") {
    arrowSide = "bottom";
    arrowOffsetPx = Math.round(
      clamp(
        targetCenterX - finalX,
        DEFAULT_ARROW_MARGIN,
        Math.max(DEFAULT_ARROW_MARGIN, width - DEFAULT_ARROW_MARGIN)
      )
    );
  } else if (chosen.placement === "right") {
    arrowSide = "left";
    arrowOffsetPx = Math.round(
      clamp(
        targetCenterY - finalY,
        DEFAULT_ARROW_MARGIN,
        Math.max(DEFAULT_ARROW_MARGIN, height - DEFAULT_ARROW_MARGIN)
      )
    );
  } else {
    arrowSide = "right";
    arrowOffsetPx = Math.round(
      clamp(
        targetCenterY - finalY,
        DEFAULT_ARROW_MARGIN,
        Math.max(DEFAULT_ARROW_MARGIN, height - DEFAULT_ARROW_MARGIN)
      )
    );
  }

  return {
    mode: "anchored",
    placement: chosen.placement,
    x: finalX,
    y: finalY,
    width: Math.round(width),
    spotlightRect,
    arrowSide,
    arrowOffsetPx,
  };
}
