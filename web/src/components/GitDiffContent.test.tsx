import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Virtualizer, elementScroll } from "@tanstack/react-virtual";
import { computeDiffScrollMargin } from "./GitDiffContent.js";

describe("GitDiffContent scrollMargin virtualization regression", () => {
  it("computes constant relative scrollMargin regardless of current scrollTop", () => {
    const scrollElAtTop = {
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 100 } as DOMRect),
    };
    const listElAtTop = {
      getBoundingClientRect: () => ({ top: 1500 } as DOMRect),
    };
    expect(computeDiffScrollMargin(scrollElAtTop, listElAtTop)).toBe(1400);

    // After scrolling down 1100px, listEl rect moves up by 1100px while scrollTop increases by 1100px.
    const scrollElScrolled = {
      scrollTop: 1100,
      getBoundingClientRect: () => ({ top: 100 } as DOMRect),
    };
    const listElScrolled = {
      getBoundingClientRect: () => ({ top: 400 } as DOMRect),
    };
    expect(computeDiffScrollMargin(scrollElScrolled, listElScrolled)).toBe(1400);

    expect(computeDiffScrollMargin(null, listElAtTop)).toBe(0);
    expect(computeDiffScrollMargin(scrollElAtTop, null)).toBe(0);
  });

  it("mounts top diff rows at translateY(0px) when scrolled past a tall status/stat header", () => {
    const scrollMargin = 1400;
    const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>({
      count: 200,
      getScrollElement: () => null,
      estimateSize: () => 20,
      overscan: 5,
      scrollMargin,
      initialRect: { width: 900, height: 700 },
      initialOffset: scrollMargin,
      observeElementRect: () => () => {},
      observeElementOffset: () => () => {},
      scrollToFn: elementScroll,
    });
    virtualizer._willUpdate();

    const items = virtualizer.getVirtualItems();
    expect(items.length).toBeGreaterThan(0);
    // Row 0 (the first line of `git diff`) MUST be mounted when scrolled to scrollMargin.
    const firstRow = items[0]!;
    expect(firstRow.index).toBe(0);
    expect(firstRow.start).toBe(scrollMargin);
    // Subtracting scrollMargin positions row 0 cleanly at the top of the diff container (0px).
    expect(firstRow.start - virtualizer.options.scrollMargin).toBe(0);
    // Row 10 sits cleanly at 200px relative to the diff container.
    const row10 = items.find((item) => item.index === 10);
    expect(row10).toBeDefined();
    expect(row10!.start - virtualizer.options.scrollMargin).toBe(200);
  });

  it("applies scrollMargin subtraction and full-width horizontal highlight styles in GitDiffContent", () => {
    const src = readFileSync(new URL("./GitDiffContent.tsx", import.meta.url), "utf8");
    expect(src).toContain("scrollMargin,");
    expect(src).toContain("vRow.start - diffVirtualizer.options.scrollMargin");
    expect(src).toContain('minWidth: "100%"');
    expect(src).toContain('width: "max-content"');
  });
});
