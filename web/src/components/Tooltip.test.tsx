import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOOLTIP_VIEWPORT_MARGIN,
  Tooltip,
  attachTooltipGlobalDismissListeners,
  computeTooltipPosition,
  isFocusVisibleTarget,
  shouldOpenTooltipOnPointerEnter,
} from "./Tooltip.js";

function createFakeEventTarget() {
  const listeners = new Map<
    string,
    Array<{ fn: EventListener; options?: boolean | AddEventListenerOptions }>
  >();

  return {
    listeners,
    addEventListener(
      type: string,
      fn: EventListener,
      options?: boolean | AddEventListenerOptions
    ) {
      const list = listeners.get(type) ?? [];
      list.push({ fn, options });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListener) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      );
    },
    dispatch(type: string, event: unknown) {
      const list = listeners.get(type) ?? [];
      for (const entry of list) {
        entry.fn(event as Event);
      }
    },
  };
}

describe("Tooltip positioning & viewport collision detection", () => {
  it("positions centered above trigger on side=top when space is available", () => {
    const pos = computeTooltipPosition(
      { top: 200, bottom: 228, left: 400, right: 440, width: 40, height: 28 },
      { width: 120, height: 32 },
      { width: 1280, height: 860 },
      { side: "top" }
    );
    expect(pos).toEqual({ top: 160, left: 360, placedSide: "top" });
  });

  it("flips from top to bottom near top edge and clamps horizontally with 8px margin", () => {
    const pos = computeTooltipPosition(
      { top: 4, bottom: 32, left: 4, right: 36, width: 32, height: 28 },
      { width: 220, height: 48 },
      { width: 1280, height: 860 },
      { side: "top" }
    );
    expect(pos.placedSide).toBe("bottom");
    expect(pos.top).toBe(40); // 32 + 8 gap
    expect(pos.left).toBe(TOOLTIP_VIEWPORT_MARGIN);
    expect(pos.left + 220).toBeLessThanOrEqual(1280 - TOOLTIP_VIEWPORT_MARGIN);
  });

  it("flips from bottom to top near bottom edge and clamps right edge inside viewport", () => {
    const pos = computeTooltipPosition(
      { top: 820, bottom: 852, left: 1240, right: 1272, width: 32, height: 32 },
      { width: 200, height: 40 },
      { width: 1280, height: 860 },
      { side: "bottom" }
    );
    expect(pos.placedSide).toBe("top");
    expect(pos.top).toBe(772); // 820 - 8 - 40
    expect(pos.left).toBe(1280 - TOOLTIP_VIEWPORT_MARGIN - 200);
    expect(pos.left + 200).toBeLessThanOrEqual(1280 - TOOLTIP_VIEWPORT_MARGIN);
  });

  it("flips left <-> right when insufficient horizontal space", () => {
    const flippedRight = computeTooltipPosition(
      { top: 300, bottom: 332, left: 12, right: 44, width: 32, height: 32 },
      { width: 140, height: 32 },
      { width: 1280, height: 860 },
      { side: "left" }
    );
    expect(flippedRight.placedSide).toBe("right");
    expect(flippedRight.left).toBe(52); // 44 + 8

    const flippedLeft = computeTooltipPosition(
      { top: 300, bottom: 332, left: 1236, right: 1268, width: 32, height: 32 },
      { width: 140, height: 32 },
      { width: 1280, height: 860 },
      { side: "right" }
    );
    expect(flippedLeft.placedSide).toBe("left");
    expect(flippedLeft.left).toBe(1088); // 1236 - 8 - 140
  });

  it("returns safe fallback margin position on invalid viewport or missing rects", () => {
    expect(computeTooltipPosition(null, null, null, { side: "bottom" })).toEqual({
      top: TOOLTIP_VIEWPORT_MARGIN,
      left: TOOLTIP_VIEWPORT_MARGIN,
      placedSide: "bottom",
    });
  });
});

describe("Tooltip pointer, touch, focus-visible, and global dismiss lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores touch pointerenter so mobile taps never leave stuck tooltips", () => {
    expect(shouldOpenTooltipOnPointerEnter("mouse")).toBe(true);
    expect(shouldOpenTooltipOnPointerEnter("pen")).toBe(true);
    expect(shouldOpenTooltipOnPointerEnter(undefined)).toBe(true);
    expect(shouldOpenTooltipOnPointerEnter("touch")).toBe(false);
  });

  it("checks :focus-visible safely without throwing", () => {
    const visibleEl = { matches: (sel: string) => sel === ":focus-visible" } as unknown as Element;
    const mouseEl = { matches: () => false } as unknown as Element;
    const throwingEl = {
      matches: () => {
        throw new Error("unsupported selector");
      },
    } as unknown as Element;

    expect(isFocusVisibleTarget(visibleEl)).toBe(true);
    expect(isFocusVisibleTarget(mouseEl)).toBe(false);
    expect(isFocusVisibleTarget(throwingEl)).toBe(false);
    expect(isFocusVisibleTarget(null)).toBe(false);
  });

  it("dismisses on Escape, pointerdown, dragstart, scroll, blur, repositions on resize, and cleans up all listeners", () => {
    const fakeWin = createFakeEventTarget();
    const fakeDoc = createFakeEventTarget();
    const onDismiss = vi.fn();
    const onReposition = vi.fn();

    const cleanup = attachTooltipGlobalDismissListeners(
      onDismiss,
      onReposition,
      fakeWin as unknown as Window,
      fakeDoc as unknown as Document
    );

    fakeDoc.dispatch("keydown", { key: "Enter" });
    expect(onDismiss).not.toHaveBeenCalled();

    fakeDoc.dispatch("keydown", { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fakeDoc.dispatch("pointerdown", {});
    expect(onDismiss).toHaveBeenCalledTimes(2);

    fakeDoc.dispatch("dragstart", {});
    expect(onDismiss).toHaveBeenCalledTimes(3);

    fakeWin.dispatch("scroll", {});
    expect(onDismiss).toHaveBeenCalledTimes(4);

    fakeWin.dispatch("blur", {});
    expect(onDismiss).toHaveBeenCalledTimes(5);

    fakeWin.dispatch("resize", {});
    expect(onReposition).toHaveBeenCalledTimes(1);

    cleanup();
    expect(fakeDoc.listeners.get("keydown")).toHaveLength(0);
    expect(fakeDoc.listeners.get("pointerdown")).toHaveLength(0);
    expect(fakeDoc.listeners.get("dragstart")).toHaveLength(0);
    expect(fakeWin.listeners.get("scroll")).toHaveLength(0);
    expect(fakeWin.listeners.get("blur")).toHaveLength(0);
    expect(fakeWin.listeners.get("resize")).toHaveLength(0);
  });
});

describe("Tooltip SSR & trigger cloning behavior", () => {
  it("clones enabled trigger directly without extra wrapper and exposes data-tooltip without native title", () => {
    const html = renderToStaticMarkup(
      <Tooltip content="Split pane right" shortcut="⌘\" side="bottom">
        <button type="button" aria-label="Split pane right" className="h-6 w-6">
          Icon
        </button>
      </Tooltip>
    );
    expect(html).toBe(
      '<button type="button" aria-label="Split pane right" class="h-6 w-6" data-tooltip="Split pane right">Icon</button>'
    );
    expect(html).not.toContain('role="tooltip"');
    expect(html).not.toContain('title="');
  });

  it("wraps disabled buttons in inline-flex span preserving h-full so hover tooltips still fire", () => {
    const html = renderToStaticMarkup(
      <Tooltip content="Fork requires native control" side="bottom">
        <button type="button" disabled className="h-full w-6">
          Fork
        </button>
      </Tooltip>
    );
    expect(html).toContain('class="inline-flex shrink-0 h-full"');
    expect(html).toContain('data-tooltip="Fork requires native control"');
    expect(html).toContain("<button type=\"button\" disabled=\"\" class=\"h-full w-6\">Fork</button>");
  });

  it("renders child untouched when disabled or content is empty", () => {
    const htmlDisabled = renderToStaticMarkup(
      <Tooltip content="Hidden" disabled>
        <button type="button">Btn</button>
      </Tooltip>
    );
    expect(htmlDisabled).toBe('<button type="button">Btn</button>');

    const htmlEmpty = renderToStaticMarkup(
      <Tooltip content="">
        <button type="button">Btn</button>
      </Tooltip>
    );
    expect(htmlEmpty).toBe('<button type="button">Btn</button>');
  });
});
