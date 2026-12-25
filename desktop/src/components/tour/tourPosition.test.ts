import { describe, expect, it } from "vitest";
import { computeBubbleLayout } from "./tourPosition";

describe("computeBubbleLayout", () => {
  it("falls back cleanly to centered card when targetRect is null, zero-sized, or invalid", () => {
    const cases = [
      null,
      { left: 0, top: 0, width: 0, height: 0 },
      { left: 100, top: 100, width: 0, height: 40 },
      { left: 100, top: 100, width: 80, height: -5 },
      { left: Number.NaN, top: 20, width: 100, height: 40 },
    ];
    for (const targetRect of cases) {
      const res = computeBubbleLayout({
        targetRect,
        bubbleSize: { width: 360, height: 220 },
        viewport: { width: 780, height: 660 },
        preferredPlacement: "bottom",
      });
      expect(res.mode).toBe("center");
      expect(res.placement).toBe("center");
      expect(res.spotlight).toBeNull();
      expect(res.arrow).toBeNull();
      expect(res.left).toBe(210);
      expect(res.top).toBe(220);
    }
  });

  it("places bubble below target when space permits and aligns arrow with target center (1440x900)", () => {
    const res = computeBubbleLayout({
      targetRect: { left: 520, top: 120, width: 200, height: 48 },
      bubbleSize: { width: 360, height: 200 },
      viewport: { width: 1440, height: 900 },
      preferredPlacement: "bottom",
    });
    expect(res.mode).toBe("desktop");
    expect(res.placement).toBe("bottom");
    expect(res.spotlight).toEqual({ left: 512, top: 112, width: 216, height: 64, radius: 10 });
    expect(res.top).toBe(188);
    expect(res.left).toBe(440);
    expect(res.arrow).toEqual({ side: "top", offsetPx: 180 });
  });

  it("flips to opposite side (bottom -> top) when target is near viewport bottom without clipping", () => {
    const res = computeBubbleLayout({
      targetRect: { left: 200, top: 610, width: 220, height: 40 },
      bubbleSize: { width: 360, height: 200 },
      viewport: { width: 780, height: 680 },
      preferredPlacement: "bottom",
    });
    expect(res.mode).toBe("desktop");
    expect(res.placement).toBe("top");
    expect(res.top).toBeGreaterThanOrEqual(12);
    expect(res.top + 200).toBeLessThanOrEqual(680 - 12);
    expect(res.arrow?.side).toBe("bottom");
  });

  it("clamps bubble inside narrow Companion desktop window (620x720) and keeps arrow aimed at target edge", () => {
    // Target near top-right corner (e.g. topbar Guide button at x=540)
    const res = computeBubbleLayout({
      targetRect: { left: 530, top: 16, width: 74, height: 32 },
      bubbleSize: { width: 380, height: 220 },
      viewport: { width: 620, height: 720 },
      preferredPlacement: "bottom",
      mobileBreakpoint: 520,
    });
    expect(res.mode).toBe("desktop");
    expect(res.placement).toBe("bottom");
    expect(res.left).toBeGreaterThanOrEqual(12);
    expect(res.left + res.width).toBeLessThanOrEqual(620 - 12);
    expect(res.top).toBeGreaterThanOrEqual(12);
    expect(res.top + 220).toBeLessThanOrEqual(720 - 12);
    // Target center X is 567; bubble right edge is 608 -> arrow sits near right side of bubble, clamped inside [20, width-20].
    expect(res.arrow?.side).toBe("top");
    expect(res.arrow!.offsetPx).toBeGreaterThanOrEqual(20);
    expect(res.arrow!.offsetPx).toBeLessThanOrEqual(res.width - 20);
    expect(Math.abs(res.left + res.arrow!.offsetPx - 567)).toBeLessThanOrEqual(2);
  });

  it("uses full-width safe docking on narrow/mobile viewports (390x844) with zero horizontal overflow", () => {
    const topTarget = computeBubbleLayout({
      targetRect: { left: 280, top: 18, width: 88, height: 36 },
      bubbleSize: { width: 380, height: 210 },
      viewport: { width: 390, height: 844 },
      preferredPlacement: "right",
    });
    expect(topTarget.mode).toBe("mobile");
    expect(topTarget.placement).toBe("bottom");
    expect(topTarget.left).toBe(12);
    expect(topTarget.width).toBe(366);
    expect(topTarget.left + topTarget.width).toBeLessThanOrEqual(390 - 12);
    expect(topTarget.arrow?.side).toBe("top");

    const bottomTarget = computeBubbleLayout({
      targetRect: { left: 20, top: 760, width: 350, height: 54 },
      bubbleSize: { width: 380, height: 210 },
      viewport: { width: 390, height: 844 },
      preferredPlacement: "bottom",
    });
    expect(bottomTarget.mode).toBe("mobile");
    expect(bottomTarget.placement).toBe("top");
    expect(bottomTarget.left).toBe(12);
    expect(bottomTarget.top).toBeGreaterThanOrEqual(12);
    expect(bottomTarget.arrow?.side).toBe("bottom");
  });

  it("clamps right/left vertical arrow offset cleanly on 1024x768 desktop", () => {
    const res = computeBubbleLayout({
      targetRect: { left: 20, top: 20, width: 160, height: 36 },
      bubbleSize: { width: 340, height: 220 },
      viewport: { width: 1024, height: 768 },
      preferredPlacement: "right",
    });
    expect(res.mode).toBe("desktop");
    expect(res.placement).toBe("right");
    expect(res.top).toBe(12);
    expect(res.arrow?.side).toBe("left");
    expect(res.arrow!.offsetPx).toBeGreaterThanOrEqual(20);
    expect(res.arrow!.offsetPx).toBeLessThanOrEqual(220 - 20);
  });

  it("clamps spotlight rectangle strictly within [0, viewport] when a tall card overflows screen edges", () => {
    const res = computeBubbleLayout({
      targetRect: { left: -10, top: -20, width: 650, height: 760 },
      bubbleSize: { width: 360, height: 200 },
      viewport: { width: 620, height: 720 },
      preferredPlacement: "bottom",
      padding: 8,
    });
    expect(res.spotlight).not.toBeNull();
    expect(res.spotlight!.left).toBe(0);
    expect(res.spotlight!.top).toBe(0);
    expect(res.spotlight!.left + res.spotlight!.width).toBeLessThanOrEqual(620);
    expect(res.spotlight!.top + res.spotlight!.height).toBeLessThanOrEqual(720);
  });
});
