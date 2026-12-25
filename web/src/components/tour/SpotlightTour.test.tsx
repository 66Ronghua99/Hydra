import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  clampTourStepIndex,
  SpotlightTour,
  type SpotlightTourLabels,
  type SpotlightTourStep,
} from "./SpotlightTour.js";

const LABELS: SpotlightTourLabels = {
  stepProgress: (current, total) => `Step ${current} / ${total}`,
  skip: "Skip",
  prev: "Back",
  next: "Next",
  finish: "Finish",
  closeAria: "Close tour",
  dotsAria: "Tour steps",
  keyboardHint: "Esc to exit · ← → to step",
};

const STEPS: SpotlightTourStep[] = [
  {
    id: "step-1",
    target: null,
    preferredPlacement: "center",
    title: "Welcome",
    body: "Intro body",
  },
  {
    id: "step-2",
    target: "demo-anchor",
    preferredPlacement: "bottom",
    title: "Anchored Step",
    body: "Details about the anchor",
    bullets: [{ label: "Item A", detail: "Explanation A" }],
    footnote: "Footnote hint",
    quickCta: {
      label: "Open Action",
      onClick: vi.fn(),
    },
  },
];

describe("SpotlightTour", () => {
  it("clamps step index safely within bounds", () => {
    expect(clampTourStepIndex(-5, 8)).toBe(0);
    expect(clampTourStepIndex(99, 8)).toBe(7);
    expect(clampTourStepIndex(Number.NaN, 8)).toBe(0);
    expect(clampTourStepIndex(2.9, 8)).toBe(2);
    expect(clampTourStepIndex(0, 0)).toBe(0);
  });

  it("renders centered fallback card cleanly on step 1 with Next/Skip and hides Back", () => {
    const html = renderToStaticMarkup(
      <SpotlightTour
        steps={STEPS}
        initialStep={0}
        labels={LABELS}
        onComplete={() => {}}
        onSkip={() => {}}
      />
    );

    expect(html).toContain('data-testid="spotlight-tour-overlay"');
    expect(html).toContain('data-testid="spotlight-tour-bubble"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Step 1 / 2");
    expect(html).toContain("Welcome");
    expect(html).toContain('data-testid="tour-skip-btn"');
    expect(html).toContain('data-testid="tour-next-btn"');
    expect(html).not.toContain('data-testid="tour-prev-btn"');
    expect(html).not.toContain('data-testid="tour-finish-btn"');
    // Step 1 has null target -> no spotlight ring or arrow
    expect(html).not.toContain('data-testid="tour-spotlight-ring"');
    expect(html).not.toContain('data-testid="tour-bubble-arrow"');
  });

  it("renders last step with Back, Finish, bullets, footnote, and Quick CTA", () => {
    const html = renderToStaticMarkup(
      <SpotlightTour
        steps={STEPS}
        initialStep={1}
        labels={LABELS}
        onComplete={() => {}}
        onSkip={() => {}}
      />
    );

    expect(html).toContain("Step 2 / 2");
    expect(html).toContain("Anchored Step");
    expect(html).toContain("Item A");
    expect(html).toContain("Explanation A");
    expect(html).toContain("Footnote hint");
    expect(html).toContain('data-testid="tour-quick-cta"');
    expect(html).toContain('data-testid="tour-prev-btn"');
    expect(html).toContain('data-testid="tour-finish-btn"');
    expect(html).not.toContain('data-testid="tour-next-btn"');
  });
});
