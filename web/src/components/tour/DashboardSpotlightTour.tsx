import React, { useMemo } from "react";
import { useTranslation } from "../../i18n/index.js";
import {
  SpotlightTour,
  type SpotlightTourLabels,
  type SpotlightTourStep,
} from "./SpotlightTour.js";

export const DASHBOARD_TOUR_STEP_COUNT = 8;

export interface DashboardSpotlightTourProps {
  isDesktop: boolean;
  canCreateSession: boolean;
  initialStep?: number;
  onEnsureSidebarExpanded?: () => void;
  onShowView: (view: "workspace" | "inbox" | "coworkers" | "tasks") => void;
  onRestoreView: () => void;
  onComplete: () => void;
  onSkip: () => void;
  onStayInCoworkers: () => void;
  onStayInWorkflow: () => void;
  onOpenSettingsSkills: () => void;
  onOpenNewSession: () => void;
}

export function DashboardSpotlightTour({
  isDesktop,
  canCreateSession,
  initialStep = 0,
  onEnsureSidebarExpanded,
  onShowView,
  onRestoreView,
  onComplete,
  onSkip,
  onStayInCoworkers,
  onStayInWorkflow,
  onOpenSettingsSkills,
  onOpenNewSession,
}: DashboardSpotlightTourProps) {
  const { t } = useTranslation();

  const labels = useMemo<SpotlightTourLabels>(
    () => ({
      stepProgress: (current, total) => t("guide.stepProgress", { current, total }),
      skip: t("guide.skip"),
      prev: t("guide.prev"),
      next: t("guide.next"),
      finish: t("guide.finish"),
      closeAria: t("guide.closeAria"),
      dotsAria: t("guide.dotsAria"),
      keyboardHint: t("guide.keyboardHint"),
    }),
    [t]
  );

  const steps = useMemo<SpotlightTourStep[]>(() => {
    return [
      {
        id: "welcome",
        target: null,
        preferredPlacement: "center",
        title: t("guide.tour.welcome.title"),
        body: t("guide.tour.welcome.body"),
      },
      {
        id: "machine",
        target: "hub-machine-switcher",
        preferredPlacement: "bottom",
        title: t("guide.tour.machine.title"),
        body: t("guide.tour.machine.body"),
      },
      {
        id: "sessions",
        target: isDesktop
          ? ["hub-new-session-btn", "hub-workspace-projects"]
          : "hub-mobile-nav-workspace",
        preferredPlacement: isDesktop ? "bottom" : "top",
        beforeEnter: () => {
          if (isDesktop) {
            onEnsureSidebarExpanded?.();
          } else {
            onShowView("workspace");
          }
        },
        title: t("guide.tour.sessions.title"),
        body: t("guide.tour.sessions.body"),
      },
      {
        id: "inbox",
        target: isDesktop ? "hub-nav-inbox" : "hub-mobile-nav-inbox",
        preferredPlacement: isDesktop ? "right" : "top",
        beforeEnter: () => {
          if (isDesktop) {
            onEnsureSidebarExpanded?.();
          }
          onShowView("inbox");
        },
        title: t("guide.tour.inbox.title"),
        body: t("guide.tour.inbox.body"),
      },
      {
        id: "coworkers",
        target: isDesktop ? "hub-nav-coworkers" : "hub-mobile-nav-coworkers",
        preferredPlacement: isDesktop ? "right" : "top",
        beforeEnter: () => {
          if (isDesktop) {
            onEnsureSidebarExpanded?.();
          }
          onShowView("coworkers");
        },
        title: t("guide.tour.coworkers.title"),
        body: t("guide.tour.coworkers.body"),
        quickCta: {
          label: t("guide.tour.coworkers.cta"),
          onClick: onStayInCoworkers,
        },
      },
      {
        id: "workflow",
        target: isDesktop ? "hub-nav-workflow" : "hub-mobile-nav-tasks",
        preferredPlacement: isDesktop ? "right" : "top",
        beforeEnter: () => {
          if (isDesktop) {
            onEnsureSidebarExpanded?.();
          }
          onShowView("tasks");
        },
        title: t("guide.tour.workflow.title"),
        body: t("guide.tour.workflow.body"),
        quickCta: {
          label: t("guide.tour.workflow.cta"),
          onClick: onStayInWorkflow,
        },
      },
      {
        id: "settings",
        target: "hub-settings-btn",
        preferredPlacement: "bottom",
        title: t("guide.tour.settings.title"),
        body: t("guide.tour.settings.body"),
        bullets: [
          {
            label: t("guide.tour.settings.appearanceLabel"),
            detail: t("guide.tour.settings.appearanceDetail"),
          },
          {
            label: t("guide.tour.settings.mobileLabel"),
            detail: t("guide.tour.settings.mobileDetail"),
          },
          {
            label: t("guide.tour.settings.machineSkillsLabel"),
            detail: t("guide.tour.settings.machineSkillsDetail"),
          },
          {
            label: t("guide.tour.settings.cliAccountsLabel"),
            detail: t("guide.tour.settings.cliAccountsDetail"),
          },
          {
            label: t("guide.tour.settings.systemUpdatesLabel"),
            detail: t("guide.tour.settings.systemUpdatesDetail"),
          },
        ],
        footnote: t("guide.tour.settings.vaultNote"),
        quickCta: {
          label: t("guide.tour.settings.cta"),
          onClick: onOpenSettingsSkills,
        },
      },
      {
        id: "finish",
        target: isDesktop ? "hub-guide-btn" : "hub-mobile-guide-btn",
        preferredPlacement: "bottom",
        beforeEnter: () => {
          onRestoreView();
        },
        title: t("guide.tour.finish.title"),
        body: t("guide.tour.finish.body"),
        quickCta: {
          label: t("guide.tour.finish.cta"),
          disabled: !canCreateSession,
          disabledHint: t("guide.machineOfflineHint"),
          onClick: onOpenNewSession,
        },
      },
    ];
  }, [
    t,
    isDesktop,
    canCreateSession,
    onEnsureSidebarExpanded,
    onShowView,
    onRestoreView,
    onStayInCoworkers,
    onStayInWorkflow,
    onOpenSettingsSkills,
    onOpenNewSession,
  ]);

  return (
    <SpotlightTour
      steps={steps}
      initialStep={initialStep}
      labels={labels}
      onComplete={onComplete}
      onSkip={onSkip}
    />
  );
}
