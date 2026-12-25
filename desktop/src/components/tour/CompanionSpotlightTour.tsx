import React, { useCallback, useEffect, useMemo, useRef } from "react";
import type { DesktopMessages } from "../../i18n/en";
import { COMPANION_ONBOARDING_GUIDE_VERSION } from "../../utils/companionHelpers";
import {
  saveCompanionPreferences,
  type CompanionPreferences,
  type CompanionPreferencesPatch,
  type EffectiveCompanionMode,
} from "../../utils/tauriApi";
import {
  SpotlightTour,
  type SpotlightTourLabels,
  type SpotlightTourStep,
} from "./SpotlightTour";

export interface PersistCompanionGuideSeenParams {
  savePrefsFn?: (patch: CompanionPreferencesPatch) => Promise<CompanionPreferences>;
  onLocalSeen?: (version: string) => void;
}

/**
 * Records `onboarding_guide_seen_version: "v2"` in local session state immediately and
 * persists it to `~/.hydra/companion.json`. Never throws in browser preview mode.
 */
export async function persistCompanionGuideSeen(
  params: PersistCompanionGuideSeenParams = {}
): Promise<boolean> {
  params.onLocalSeen?.(COMPANION_ONBOARDING_GUIDE_VERSION);
  const saveFn = params.savePrefsFn ?? saveCompanionPreferences;
  try {
    await saveFn({
      onboarding_guide_seen_version: COMPANION_ONBOARDING_GUIDE_VERSION,
    });
    return true;
  } catch {
    return false;
  }
}

export interface BuildCompanionTourStepsParams {
  effectiveMode: EffectiveCompanionMode;
  showWizard: boolean;
  hasHubUrl: boolean;
  t: DesktopMessages;
  setSettingsDrawerOpen: (open: boolean) => void;
  restoreSettingsDrawer: () => void;
  scrollToTop: () => void;
  onStartLocalSetup: () => void | Promise<void>;
  onOpenHubAndStartTour: () => void | Promise<void>;
}

/**
 * Builds the state-aware interactive Spotlight Tour script for Companion:
 * - Script B (4 steps) when `effectiveMode === "unconfigured"` or the WelcomeWizard is open.
 * - Script A (6 steps) when viewing the configured RoleDashboard (`local` / `hub` / `worker` / `launcher`).
 */
export function buildCompanionTourSteps({
  effectiveMode,
  showWizard,
  hasHubUrl,
  t,
  setSettingsDrawerOpen,
  restoreSettingsDrawer,
  scrollToTop,
  onStartLocalSetup,
  onOpenHubAndStartTour,
}: BuildCompanionTourStepsParams): SpotlightTourStep[] {
  if (effectiveMode === "unconfigured" || showWizard) {
    return [
      {
        id: "wizard-welcome",
        target: null,
        placement: "center",
        title: t.guide.wizStep1Title,
        body: t.guide.wizStep1Body,
      },
      {
        id: "wizard-local",
        target: ['[data-tour="wizard-card-local"]', '[data-testid="wizard-card-local"]'],
        placement: "bottom",
        title: t.guide.wizStep2Title,
        body: t.guide.wizStep2Body,
      },
      {
        id: "wizard-remote-roles",
        target: ['[data-tour="wizard-card-worker"]', '[data-testid="wizard-card-worker"]'],
        placement: "bottom",
        title: t.guide.wizStep3Title,
        body: t.guide.wizStep3Body,
      },
      {
        id: "wizard-guide-btn",
        target: ['[data-tour="companion-guide-btn"]', '[data-testid="companion-guide-btn"]'],
        placement: "bottom",
        title: t.guide.wizStep4Title,
        body: t.guide.wizStep4Body,
        quickAction: {
          label: t.guide.startLocalSetupCta,
          variant: "primary",
          testId: "tour-start-local-setup-btn",
          onClick: onStartLocalSetup,
        },
      },
    ];
  }

  return [
    {
      id: "companion-welcome",
      target: null,
      placement: "center",
      title: t.guide.dashStep1Title,
      body: t.guide.dashStep1Body,
      note: t.guide.dashStep1Note,
    },
    {
      id: "companion-access-mode",
      target: [
        '[data-tour="companion-network-mode"]',
        '[data-testid="network-mode-card"]',
        '[data-tour="dashboard-hero-card"]',
        '[data-testid="dashboard-hero-card"]',
      ],
      placement: "bottom",
      beforeEnter: () => {
        setSettingsDrawerOpen(false);
        scrollToTop();
      },
      title: t.guide.dashStep2Title,
      body: t.guide.dashStep2Body,
    },
    {
      id: "companion-services",
      target: [
        '[data-tour="companion-services"]',
        '[data-testid="local-role-card"]',
        '[data-testid="hub-role-card"]',
        '[data-testid="worker-role-card"]',
        '[data-testid="launcher-status-card"]',
      ],
      placement: "top",
      title: t.guide.dashStep3Title,
      body: t.guide.dashStep3Body,
    },
    {
      id: "companion-allowed-roots",
      target: [
        '[data-tour="companion-allowed-roots"]',
        '[data-testid="allowed-roots-section"]',
        '[data-testid="settings-drawer-toggle"]',
      ],
      placement: "top",
      beforeEnter: () => {
        setSettingsDrawerOpen(true);
      },
      title: t.guide.dashStep4Title,
      body: t.guide.dashStep4Body,
    },
    {
      id: "companion-clis-settings",
      target: [
        '[data-tour="companion-clis-section"]',
        '[data-testid="companion-clis-section"]',
        '[data-testid="coding-clis-list"]',
        '[data-testid="settings-drawer"]',
      ],
      placement: "top",
      beforeEnter: () => {
        setSettingsDrawerOpen(true);
      },
      title: t.guide.dashStep5Title,
      body: t.guide.dashStep5Body,
    },
    {
      id: "companion-open-hub",
      target: [
        '[data-tour="companion-open-workbench"]',
        '[data-testid="open-workbench-btn"]',
        '[data-tour="dashboard-hero-card"]',
      ],
      placement: "bottom",
      beforeEnter: () => {
        restoreSettingsDrawer();
        scrollToTop();
      },
      title: t.guide.dashStep6Title,
      body: t.guide.dashStep6Body,
      quickAction: hasHubUrl
        ? {
            label: t.guide.openHubAndStartTourCta,
            variant: "primary",
            testId: "tour-open-hub-and-tour-btn",
            onClick: onOpenHubAndStartTour,
          }
        : undefined,
    },
  ];
}

export interface CompanionSpotlightTourProps {
  open: boolean;
  effectiveMode: EffectiveCompanionMode;
  showWizard: boolean;
  hasHubUrl: boolean;
  settingsDrawerOpen: boolean;
  onSettingsDrawerOpenChange: (open: boolean) => void;
  t: DesktopMessages;
  initialStep?: number;
  onClose: () => void | Promise<void>;
  onStartLocalSetup: () => void | Promise<void>;
  onOpenHubAndStartTour: () => void | Promise<void>;
}

export function CompanionSpotlightTour({
  open,
  effectiveMode,
  showWizard,
  hasHubUrl,
  settingsDrawerOpen,
  onSettingsDrawerOpenChange,
  t,
  initialStep = 0,
  onClose,
  onStartLocalSetup,
  onOpenHubAndStartTour,
}: CompanionSpotlightTourProps) {
  const savedDrawerOpenRef = useRef<boolean>(settingsDrawerOpen);
  const savedScrollYRef = useRef<number>(0);
  const wasOpenRef = useRef<boolean>(false);

  // Snapshot the Settings drawer & scroll position once when the tour transitions open.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      savedDrawerOpenRef.current = settingsDrawerOpen;
      savedScrollYRef.current = typeof window !== "undefined" ? window.scrollY : 0;
    }
    wasOpenRef.current = open;
  }, [open, settingsDrawerOpen]);

  const restoreSettingsDrawer = useCallback(() => {
    onSettingsDrawerOpenChange(savedDrawerOpenRef.current);
  }, [onSettingsDrawerOpenChange]);

  const scrollToTop = useCallback(() => {
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      try {
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch {
        // Ignore in synthetic environments.
      }
    }
  }, []);

  const restoreScroll = useCallback(() => {
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      try {
        window.scrollTo({ top: savedScrollYRef.current, behavior: "smooth" });
      } catch {
        // Ignore in synthetic environments.
      }
    }
  }, []);

  const handleExit = useCallback(() => {
    restoreSettingsDrawer();
    restoreScroll();
    void onClose();
  }, [restoreSettingsDrawer, restoreScroll, onClose]);

  const handleStartLocal = useCallback(() => {
    restoreSettingsDrawer();
    void onStartLocalSetup();
  }, [restoreSettingsDrawer, onStartLocalSetup]);

  const handleOpenHubTour = useCallback(() => {
    restoreSettingsDrawer();
    void onOpenHubAndStartTour();
  }, [restoreSettingsDrawer, onOpenHubAndStartTour]);

  const steps = useMemo(
    () =>
      buildCompanionTourSteps({
        effectiveMode,
        showWizard,
        hasHubUrl,
        t,
        setSettingsDrawerOpen: onSettingsDrawerOpenChange,
        restoreSettingsDrawer,
        scrollToTop,
        onStartLocalSetup: handleStartLocal,
        onOpenHubAndStartTour: handleOpenHubTour,
      }),
    [
      effectiveMode,
      showWizard,
      hasHubUrl,
      t,
      onSettingsDrawerOpenChange,
      restoreSettingsDrawer,
      scrollToTop,
      handleStartLocal,
      handleOpenHubTour,
    ]
  );

  const labels: SpotlightTourLabels = useMemo(
    () => ({
      stepCounterPrefix: t.guide.stepCounterPrefix,
      skipBtn: t.guide.skipBtn,
      prevBtn: t.guide.prevBtn,
      nextBtn: t.guide.nextBtn,
      finishBtn: t.guide.finishBtn,
      closeAria: t.guide.closeAria,
      stepDotsAria: t.guide.stepDotsAria,
    }),
    [t]
  );

  return (
    <SpotlightTour
      open={open}
      steps={steps}
      labels={labels}
      initialStep={initialStep}
      mobileBreakpoint={520}
      bubbleMaxWidth={380}
      onSkip={handleExit}
      onFinish={handleExit}
    />
  );
}
