import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  findVisibleTourTarget,
  normalizeTargetSelectors,
  resolveTourKeyboardAction,
  SpotlightTour,
  type SpotlightTourLabels,
  type SpotlightTourStep,
} from "./SpotlightTour";

const TEST_LABELS: SpotlightTourLabels = {
  stepCounterPrefix: "Step",
  skipBtn: "Skip",
  prevBtn: "Back",
  nextBtn: "Next",
  finishBtn: "Done",
  closeAria: "Close guide",
  stepDotsAria: "Tour progress",
};

const SAMPLE_STEPS: SpotlightTourStep[] = [
  {
    id: "step-welcome",
    target: null,
    placement: "center",
    title: "Welcome",
    body: "Quick tour intro",
    note: "Press arrow keys to navigate.",
  },
  {
    id: "step-middle",
    target: '[data-tour="mid"]',
    placement: "bottom",
    title: "Middle Step",
    body: "Middle details",
    bullets: ["Point A", "Point B"],
  },
  {
    id: "step-end",
    target: '[data-tour="end"]',
    placement: "top",
    title: "All Set",
    body: "Ready to go",
    quickAction: {
      label: "Launch Action",
      variant: "primary",
      testId: "tour-sample-cta",
      onClick: () => {},
    },
  },
];

describe("SpotlightTour engine", () => {
  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      <SpotlightTour
        open={false}
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(html).toBe("");
  });

  it("renders SVG mask scrim, step counter, dots, and proper first/middle/last controls", () => {
    const htmlStep0 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={0}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep0).toContain('data-testid="spotlight-tour-overlay"');
    expect(htmlStep0).toContain('data-testid="tour-scrim-svg"');
    expect(htmlStep0).toContain('role="dialog"');
    expect(htmlStep0).toContain('aria-modal="true"');
    expect(htmlStep0).toContain('data-step-id="step-welcome"');
    expect(htmlStep0).toContain("Step 1 / 3");
    expect(htmlStep0).toContain('data-testid="tour-step-dot-0"');
    expect(htmlStep0).toContain('data-testid="tour-step-dot-2"');
    expect(htmlStep0).toContain('data-testid="tour-skip-btn"');
    expect(htmlStep0).toContain('data-testid="tour-next-btn"');
    expect(htmlStep0).not.toContain('data-testid="tour-prev-btn"');
    expect(htmlStep0).not.toContain('data-testid="tour-finish-btn"');

    const htmlStep1 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={1}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep1).toContain("Step 2 / 3");
    expect(htmlStep1).toContain('data-testid="tour-prev-btn"');
    expect(htmlStep1).toContain('data-testid="tour-next-btn"');
    expect(htmlStep1).toContain('data-testid="tour-step-bullets"');
    expect(htmlStep1).toContain("Point A");

    const htmlStep2 = renderToStaticMarkup(
      <SpotlightTour
        open
        steps={SAMPLE_STEPS}
        labels={TEST_LABELS}
        initialStep={2}
        onSkip={() => {}}
        onFinish={() => {}}
      />
    );
    expect(htmlStep2).toContain("Step 3 / 3");
    expect(htmlStep2).toContain('data-testid="tour-prev-btn"');
    expect(htmlStep2).toContain('data-testid="tour-finish-btn"');
    expect(htmlStep2).not.toContain('data-testid="tour-next-btn"');
    expect(htmlStep2).toContain('data-testid="tour-sample-cta"');
    expect(htmlStep2).toContain("Launch Action");
  });

  it("resolves keyboard shortcuts safely and ignores arrows inside editable controls", () => {
    expect(resolveTourKeyboardAction("Escape", null, 0, 3)).toBe("close");
    expect(resolveTourKeyboardAction("ArrowRight", null, 0, 3)).toBe("next");
    expect(resolveTourKeyboardAction("ArrowRight", null, 2, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", null, 0, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", null, 1, 3)).toBe("prev");

    // Editable fields ignore ArrowLeft / ArrowRight, while Escape still closes.
    const fakeInput = { tagName: "INPUT" } as unknown as EventTarget;
    const fakeTextarea = { tagName: "TEXTAREA" } as unknown as EventTarget;
    const fakeEditable = { tagName: "DIV", isContentEditable: true } as unknown as EventTarget;
    expect(resolveTourKeyboardAction("ArrowRight", fakeInput, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowLeft", fakeTextarea, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("ArrowRight", fakeEditable, 1, 3)).toBeNull();
    expect(resolveTourKeyboardAction("Escape", fakeInput, 1, 3)).toBe("close");
  });

  it("normalizes selectors and skips hidden 0x0 elements when probing targets", () => {
    expect(normalizeTargetSelectors(null)).toEqual([]);
    expect(normalizeTargetSelectors(["  [data-tour='a'] ", "", "[data-tour='b']"])).toEqual([
      "[data-tour='a']",
      "[data-tour='b']",
    ]);

    const hiddenEl = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    };
    const visibleEl = {
      getBoundingClientRect: () => ({ left: 40, top: 80, width: 120, height: 36 }),
    };
    const fakeRoot = {
      querySelector: (sel: string) => {
        if (sel === "[data-tour='hidden']") return hiddenEl;
        if (sel === "[data-tour='visible']") return visibleEl;
        return null;
      },
    } as unknown as ParentNode;

    const match = findVisibleTourTarget(
      ["[data-tour='missing']", "[data-tour='hidden']", "[data-tour='visible']"],
      fakeRoot
    );
    expect(match).not.toBeNull();
    expect(match?.rect).toEqual({ left: 40, top: 80, width: 120, height: 36 });

    expect(findVisibleTourTarget(["[data-tour='missing']", "[data-tour='hidden']"], fakeRoot)).toBeNull();
  });
});
