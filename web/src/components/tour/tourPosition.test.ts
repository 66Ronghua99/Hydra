import { describe, expect, it } from "vitest";
import { computeBubbleLayout } from "./tourPosition.js";

describe("computeBubbleLayout (deterministic viewport-safe coachmark positioning)", () => {
  it("falls back to a centered card with null spotlight/arrow when targetRect is null or zero-sized", () => {
    const nullLayout = computeBubbleLayout({
      targetRect: null,
      bubbleSize: { width: 368, height: 240 },
      viewport: { width: 1440, height: 900 },
      preferredPlacement: "bottom",
    });
    expect(nullLayout.mode).toBe("center");
    expect(nullLayout.placement).toBe("center");
    expect(nullLayout.spotlightRect).toBeNull();
    expect(nullLayout.arrowSide).toBeNull();
    expect(nullLayout.x).toBe(Math.round((1440 - 368) / 2));
    expect(nullLayout.y).toBe(Math.round((900 - 240) / 2));

    const zeroLayout = computeBubbleLayout({
      targetRect: { top: 0, left: 0, width: 0, height: 0 },
      bubbleSize: { width: 368, height: 240 },
      viewport: { width: 1440, height: 900 },
      preferredPlacement: "bottom",
    });
    expect(zeroLayout.mode).toBe("center");
    expect(zeroLayout.spotlightRect).toBeNull();
    expect(zeroLayout.x).toBeGreaterThan(0);
    expect(zeroLayout.y).toBeGreaterThan(0);
  });

  it("places bubble below top-bar targets on desktop 1440x900 and aligns arrow to target center even near screen edge", () => {
    const layout = computeBubbleLayout({
      targetRect: { top: 8, left: 1360, width: 32, height: 28 },
      bubbleSize: { width: 368, height: 220 },
      viewport: { width: 1440, height: 900 },
      preferredPlacement: "bottom",
      padding: 8,
      gap: 12,
      edgeMargin: 12,
    });

    expect(layout.mode).toBe("anchored");
    expect(layout.placement).toBe("bottom");
    expect(layout.arrowSide).toBe("top");
    expect(layout.x).toBeGreaterThanOrEqual(12);
    expect(layout.x + layout.width).toBeLessThanOrEqual(1440 - 12);
    expect(layout.y).toBeGreaterThanOrEqual(8 + 28 + 8 + 12);
    // Target center X is 1376 -> arrow offset points accurately toward the right edge without clipping
    expect(layout.arrowOffsetPx).toBeGreaterThanOrEqual(20);
    expect(layout.arrowOffsetPx).toBeLessThanOrEqual(layout.width - 20);
    expect(Math.abs(layout.x + layout.arrowOffsetPx - 1376)).toBeLessThanOrEqual(1);
  });

  it("flips to opposite side when preferred placement would clip off bottom or right edge", () => {
    const flipTop = computeBubbleLayout({
      targetRect: { top: 840, left: 600, width: 120, height: 40 },
      bubbleSize: { width: 368, height: 220 },
      viewport: { width: 1440, height: 900 },
      preferredPlacement: "bottom",
    });
    expect(flipTop.placement).toBe("top");
    expect(flipTop.arrowSide).toBe("bottom");
    expect(flipTop.y).toBeGreaterThanOrEqual(12);
    expect(flipTop.y + 220).toBeLessThan(840);

    const flipLeft = computeBubbleLayout({
      targetRect: { top: 300, left: 950, width: 60, height: 40 },
      bubbleSize: { width: 368, height: 220 },
      viewport: { width: 1024, height: 768 },
      preferredPlacement: "right",
    });
    expect(flipLeft.placement).toBe("left");
    expect(flipLeft.arrowSide).toBe("right");
    expect(flipLeft.x).toBeGreaterThanOrEqual(12);
    expect(flipLeft.x + flipLeft.width).toBeLessThan(950);
  });

  it("uses full-width safe edge layout on mobile 390x844 with zero horizontal overflow", () => {
    const upperTarget = computeBubbleLayout({
      targetRect: { top: 10, left: 260, width: 32, height: 28 },
      bubbleSize: { width: 368, height: 240 },
      viewport: { width: 390, height: 844 },
      preferredPlacement: "bottom",
    });
    expect(upperTarget.mode).toBe("mobile-edge");
    expect(upperTarget.x).toBe(12);
    expect(upperTarget.width).toBe(366);
    expect(upperTarget.x + upperTarget.width).toBeLessThanOrEqual(390 - 12);
    expect(upperTarget.arrowSide).toBe("top");
    expect(upperTarget.y).toBeGreaterThanOrEqual(12);
    expect(upperTarget.y + 240).toBeLessThanOrEqual(844 - 12);

    const lowerTarget = computeBubbleLayout({
      targetRect: { top: 790, left: 290, width: 88, height: 44 },
      bubbleSize: { width: 368, height: 240 },
      viewport: { width: 390, height: 844 },
      preferredPlacement: "top",
    });
    expect(lowerTarget.mode).toBe("mobile-edge");
    expect(lowerTarget.x).toBe(12);
    expect(lowerTarget.width).toBe(366);
    expect(lowerTarget.arrowSide).toBe("bottom");
    expect(lowerTarget.y + 240).toBeLessThan(790);
    expect(lowerTarget.arrowOffsetPx).toBeGreaterThanOrEqual(20);
    expect(lowerTarget.arrowOffsetPx).toBeLessThanOrEqual(366 - 20);
  });
});
