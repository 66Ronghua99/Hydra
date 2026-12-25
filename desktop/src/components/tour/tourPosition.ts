export type TourPlacement = "top" | "bottom" | "left" | "right" | "center";
export type TourSide = "top" | "bottom" | "left" | "right";

export interface TourRect {
  left: number;
  top: number;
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
  radius?: number;
  mobileBreakpoint?: number;
}

export interface SpotlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  radius: number;
}

export interface BubbleArrowLayout {
  side: TourSide;
  offsetPx: number;
}

export interface BubbleLayoutResult {
  placement: TourPlacement;
  mode: "desktop" | "mobile" | "center";
  left: number;
  top: number;
  width: number;
  maxWidth: number;
  spotlight: SpotlightRect | null;
  arrow: BubbleArrowLayout | null;
}

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

function oppositeSide(side: TourSide): TourSide {
  switch (side) {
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

function buildPlacementOrder(preferred: TourPlacement): TourSide[] {
  const base: TourSide[] = ["bottom", "top", "right", "left"];
  if (preferred === "center") {
    return base;
  }
  const opp = oppositeSide(preferred);
  const rest = base.filter((p) => p !== preferred && p !== opp);
  return [preferred, opp, ...rest];
}

function arrowSideForPlacement(placement: TourSide): TourSide {
  return oppositeSide(placement);
}

function isValidTargetRect(rect: TourRect | null): rect is TourRect {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function computeOverflow(
  left: number,
  top: number,
  width: number,
  height: number,
  viewport: TourViewport,
  edgeMargin: number
): { overflow: number; visibleArea: number } {
  const minX = edgeMargin;
  const minY = edgeMargin;
  const maxX = viewport.width - edgeMargin;
  const maxY = viewport.height - edgeMargin;

  const overLeft = Math.max(0, minX - left);
  const overRight = Math.max(0, left + width - maxX);
  const overTop = Math.max(0, minY - top);
  const overBottom = Math.max(0, top + height - maxY);

  const visLeft = Math.max(minX, left);
  const visRight = Math.min(maxX, left + width);
  const visTop = Math.max(minY, top);
  const visBottom = Math.min(maxY, top + height);
  const visibleArea = Math.max(0, visRight - visLeft) * Math.max(0, visBottom - visTop);

  return {
    overflow: overLeft + overRight + overTop + overBottom,
    visibleArea,
  };
}

/**
 * Deterministic, viewport-safe Spotlight / Coachmark bubble layout calculator.
 * - Falls back to centered card whenever `targetRect` is null or 0-sized (never points to (0,0)).
 * - Uses full-width top/bottom safe-docked card below `mobileBreakpoint`.
 * - Uses 4-way auto-flip placement with strict viewport edge clamping and dynamic arrow alignment
 *   on desktop / narrow-desktop viewports.
 */
export function computeBubbleLayout(input: BubbleLayoutInput): BubbleLayoutResult {
  const padding = input.padding ?? 8;
  const gap = input.gap ?? 12;
  const edgeMargin = input.edgeMargin ?? 12;
  const radius = input.radius ?? 10;
  const mobileBreakpoint = input.mobileBreakpoint ?? 640;

  const vw = Math.max(240, Number.isFinite(input.viewport.width) ? input.viewport.width : 780);
  const vh = Math.max(240, Number.isFinite(input.viewport.height) ? input.viewport.height : 660);
  const viewport: TourViewport = { width: vw, height: vh };

  const maxBubbleWidth = Math.max(200, vw - edgeMargin * 2);
  const rawBubbleWidth =
    Number.isFinite(input.bubbleSize.width) && input.bubbleSize.width > 0
      ? input.bubbleSize.width
      : 360;
  const rawBubbleHeight =
    Number.isFinite(input.bubbleSize.height) && input.bubbleSize.height > 0
      ? input.bubbleSize.height
      : 210;

  const preferred = input.preferredPlacement ?? "bottom";

  // Center fallback when target is explicitly absent, missing, or 0-sized.
  if (preferred === "center" || !isValidTargetRect(input.targetRect)) {
    const width = Math.min(rawBubbleWidth, maxBubbleWidth);
    const height = Math.min(rawBubbleHeight, Math.max(120, vh - edgeMargin * 2));
    return {
      placement: "center",
      mode: "center",
      left: Math.round(clamp((vw - width) / 2, edgeMargin, vw - width - edgeMargin)),
      top: Math.round(clamp((vh - height) / 2, edgeMargin, vh - height - edgeMargin)),
      width: Math.round(width),
      maxWidth: Math.round(maxBubbleWidth),
      spotlight: null,
      arrow: null,
    };
  }

  const target = input.targetRect;
  const spotLeft = clamp(target.left - padding, 0, vw);
  const spotTop = clamp(target.top - padding, 0, vh);
  const spotRight = clamp(target.left + target.width + padding, spotLeft, vw);
  const spotBottom = clamp(target.top + target.height + padding, spotTop, vh);
  const spotlight: SpotlightRect = {
    left: Math.round(spotLeft),
    top: Math.round(spotTop),
    width: Math.max(0, Math.round(spotRight - spotLeft)),
    height: Math.max(0, Math.round(spotBottom - spotTop)),
    radius,
  };
  const targetCenterX = spotlight.left + spotlight.width / 2;
  const targetCenterY = spotlight.top + spotlight.height / 2;

  // Mobile / ultra-narrow safe-docking mode.
  if (vw < mobileBreakpoint) {
    const width = maxBubbleWidth;
    const height = Math.min(rawBubbleHeight, Math.max(120, vh - edgeMargin * 2));
    const left = edgeMargin;
    const targetInTopHalf = targetCenterY < vh / 2;

    const belowTop = spotlight.top + spotlight.height + gap;
    const aboveTop = spotlight.top - gap - height;

    let placement: TourSide;
    let top: number;
    if (targetInTopHalf) {
      placement = "bottom";
      // Prefer placing just below spotlight, docked safely inside viewport bottom.
      const fitsBelow = belowTop + height <= vh - edgeMargin;
      top = fitsBelow ? belowTop : vh - edgeMargin - height;
    } else {
      placement = "top";
      const fitsAbove = aboveTop >= edgeMargin;
      top = fitsAbove ? aboveTop : edgeMargin;
    }
    top = clamp(top, edgeMargin, vh - height - edgeMargin);

    const arrowInset = Math.min(20, Math.floor(width / 4));
    const arrowOffset = clamp(targetCenterX - left, arrowInset, width - arrowInset);

    return {
      placement,
      mode: "mobile",
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxWidth: Math.round(maxBubbleWidth),
      spotlight,
      arrow: {
        side: arrowSideForPlacement(placement),
        offsetPx: Math.round(arrowOffset),
      },
    };
  }

  // Desktop / wide & narrow-desktop 4-way auto-flip mode.
  const width = Math.min(rawBubbleWidth, maxBubbleWidth);
  const height = Math.min(rawBubbleHeight, Math.max(120, vh - edgeMargin * 2));
  const candidates = buildPlacementOrder(preferred);

  interface CandidateEval {
    side: TourSide;
    rawLeft: number;
    rawTop: number;
    overflow: number;
    visibleArea: number;
  }

  let chosen: CandidateEval | null = null;
  for (const side of candidates) {
    let rawLeft = 0;
    let rawTop = 0;
    switch (side) {
      case "bottom":
        rawLeft = clamp(targetCenterX - width / 2, edgeMargin, vw - width - edgeMargin);
        rawTop = spotlight.top + spotlight.height + gap;
        break;
      case "top":
        rawLeft = clamp(targetCenterX - width / 2, edgeMargin, vw - width - edgeMargin);
        rawTop = spotlight.top - gap - height;
        break;
      case "right":
        rawLeft = spotlight.left + spotlight.width + gap;
        rawTop = clamp(targetCenterY - height / 2, edgeMargin, vh - height - edgeMargin);
        break;
      case "left":
        rawLeft = spotlight.left - gap - width;
        rawTop = clamp(targetCenterY - height / 2, edgeMargin, vh - height - edgeMargin);
        break;
    }
    const { overflow, visibleArea } = computeOverflow(
      rawLeft,
      rawTop,
      width,
      height,
      viewport,
      edgeMargin
    );
    const evalItem: CandidateEval = { side, rawLeft, rawTop, overflow, visibleArea };
    if (overflow === 0) {
      chosen = evalItem;
      break;
    }
    if (
      chosen === null ||
      evalItem.visibleArea > chosen.visibleArea ||
      (evalItem.visibleArea === chosen.visibleArea && evalItem.overflow < chosen.overflow)
    ) {
      chosen = evalItem;
    }
  }

  const best = chosen!;
  const clampedLeft = clamp(best.rawLeft, edgeMargin, vw - width - edgeMargin);
  const clampedTop = clamp(best.rawTop, edgeMargin, vh - height - edgeMargin);
  const arrowSide = arrowSideForPlacement(best.side);

  let arrowOffset: number;
  if (arrowSide === "top" || arrowSide === "bottom") {
    const inset = Math.min(20, Math.floor(width / 4));
    arrowOffset = clamp(targetCenterX - clampedLeft, inset, width - inset);
  } else {
    const inset = Math.min(20, Math.floor(height / 4));
    arrowOffset = clamp(targetCenterY - clampedTop, inset, height - inset);
  }

  return {
    placement: best.side,
    mode: "desktop",
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    width: Math.round(width),
    maxWidth: Math.round(maxBubbleWidth),
    spotlight,
    arrow: {
      side: arrowSide,
      offsetPx: Math.round(arrowOffset),
    },
  };
}
