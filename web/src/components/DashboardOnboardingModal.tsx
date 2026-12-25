import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  KeyRound,
  Layers,
  MessageSquarePlus,
  Settings,
  Sparkles,
  Users,
  Workflow,
  X,
} from "lucide-react";
import { useTranslation } from "../i18n/index.js";
import {
  CoworkersWorkroomIllustration,
  SettingsHubIllustration,
  WorkbenchSessionIllustration,
  WorkflowsAiNativeIllustration,
} from "./DashboardOnboardingIllustrations.js";

export const DASHBOARD_GUIDE_STEP_COUNT = 4;

export interface DashboardOnboardingModalProps {
  initialStep?: number;
  canCreateSession: boolean;
  onClose: () => void;
  onOpenNewSession: () => void;
  onOpenSettingsSkills: () => void;
  onOpenCoworkers: () => void;
}

function clampStep(step: number): number {
  if (!Number.isFinite(step)) return 0;
  return Math.max(0, Math.min(DASHBOARD_GUIDE_STEP_COUNT - 1, Math.trunc(step)));
}

export function DashboardOnboardingModal({
  initialStep = 0,
  canCreateSession,
  onClose,
  onOpenNewSession,
  onOpenSettingsSkills,
  onOpenCoworkers,
}: DashboardOnboardingModalProps) {
  const { t } = useTranslation();
  const [step, setStep] = useState<number>(() => clampStep(initialStep));

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        setStep((prev) => Math.min(DASHBOARD_GUIDE_STEP_COUNT - 1, prev + 1));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setStep((prev) => Math.max(0, prev - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const chapters = [
    {
      index: 0,
      shortTitle: t("guide.page1.shortTitle"),
      badge: t("guide.page1.badge"),
      icon: <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      index: 1,
      shortTitle: t("guide.page2.shortTitle"),
      badge: t("guide.page2.badge"),
      icon: <Settings className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      index: 2,
      shortTitle: t("guide.page3.shortTitle"),
      badge: t("guide.page3.badge"),
      icon: <Users className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      index: 3,
      shortTitle: t("guide.page4.shortTitle"),
      badge: t("guide.page4.badge"),
      icon: <Workflow className="h-3.5 w-3.5 shrink-0" />,
    },
  ];

  const isFirst = step === 0;
  const isLast = step === DASHBOARD_GUIDE_STEP_COUNT - 1;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-overlay p-0 md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("guide.title")}
      data-testid="dashboard-onboarding-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full h-[92dvh] md:h-auto md:max-h-[85dvh] md:max-w-2xl lg:max-w-3xl lg:h-[620px] flex flex-col rounded-t-2xl md:rounded-2xl border border-line bg-surface text-fg shadow-2xl overflow-hidden safe-pb md:pb-0">
        {/* Top Modal Header */}
        <div className="shrink-0 flex items-center justify-between gap-3 border-b border-line-subtle px-4 sm:px-5 py-3 bg-surface-subtle">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-7 w-7 rounded-lg bg-accent-subtle border border-accent-line flex items-center justify-center text-accent-text shrink-0">
              <BookOpen className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold tracking-tight text-fg truncate">
                {t("guide.title")}
              </h2>
              <p className="text-[11px] text-fg-muted truncate">
                {t("guide.stepProgress", {
                  current: step + 1,
                  total: DASHBOARD_GUIDE_STEP_COUNT,
                })}
              </p>
            </div>
          </div>

          <button
            type="button"
            data-testid="guide-close-btn"
            onClick={onClose}
            aria-label={t("guide.closeAria")}
            className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tablet & Mobile Compact Clickable Stepper */}
        <div
          role="tablist"
          aria-label={t("guide.navAria")}
          className="lg:hidden shrink-0 grid grid-cols-4 gap-1.5 border-b border-line-subtle bg-surface-subtle px-3 sm:px-4 py-2"
        >
          {chapters.map((ch) => {
            const active = step === ch.index;
            return (
              <button
                key={ch.index}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`guide-step-tab-${ch.index + 1}`}
                onClick={() => setStep(ch.index)}
                className={`min-h-9 px-1.5 py-1 rounded-lg border text-[11px] font-medium inline-flex items-center justify-center gap-1 transition min-w-0 ${
                  active
                    ? "border-accent-line bg-accent-subtle text-fg"
                    : "border-line-subtle bg-surface text-fg-muted hover:text-fg-secondary"
                }`}
              >
                <span
                  className={`h-4 w-4 rounded-full text-[10px] font-bold inline-flex items-center justify-center shrink-0 ${
                    active
                      ? "bg-accent text-accent-fg"
                      : "bg-elevated text-fg-muted"
                  }`}
                >
                  {ch.index + 1}
                </span>
                <span className="truncate">{ch.shortTitle}</span>
              </button>
            );
          })}
        </div>

        {/* Main Split Body (Desktop Left Directory + Right Scrollable Content) */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
          <nav
            aria-label={t("guide.navAria")}
            className="hidden lg:flex lg:flex-col w-56 shrink-0 border-r border-line-subtle bg-surface-subtle p-3 gap-1.5"
          >
            {chapters.map((ch) => {
              const active = step === ch.index;
              const visited = ch.index < step;
              return (
                <button
                  key={ch.index}
                  type="button"
                  aria-current={active ? "step" : undefined}
                  data-testid={`guide-nav-step-${ch.index + 1}`}
                  onClick={() => setStep(ch.index)}
                  className={`w-full text-left rounded-xl border px-3 py-2.5 transition flex items-start gap-2.5 ${
                    active
                      ? "border-accent-line bg-accent-subtle text-fg"
                      : "border-transparent hover:bg-hover text-fg-muted hover:text-fg"
                  }`}
                >
                  <span
                    className={`mt-0.5 h-5 w-5 rounded-full text-[11px] font-bold inline-flex items-center justify-center shrink-0 ${
                      active
                        ? "bg-accent text-accent-fg"
                        : visited
                          ? "bg-success-subtle text-success border border-success-line"
                          : "bg-elevated text-fg-muted border border-line-subtle"
                    }`}
                  >
                    {visited ? <Check className="h-3 w-3" /> : ch.index + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[10px] font-medium text-fg-muted truncate">
                      {ch.badge}
                    </span>
                    <span className="block text-xs font-semibold text-fg truncate mt-0.5">
                      {ch.shortTitle}
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>

          {/* Active Guide Page Content */}
          <div
            data-testid={`guide-page-${step + 1}`}
            className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-5 space-y-4"
          >
            {step === 0 && (
              <>
                <div className="rounded-xl border border-line-subtle bg-canvas p-2.5 sm:p-3 overflow-hidden">
                  <WorkbenchSessionIllustration />
                </div>

                <div className="space-y-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2.5 py-0.5 text-[11px] font-medium text-accent-text">
                    {t("guide.page1.badge")}
                  </span>
                  <h3 className="text-base font-semibold tracking-tight text-fg">
                    {t("guide.page1.title")}
                  </h3>
                  <p className="text-xs leading-relaxed text-fg-muted">
                    {t("guide.page1.lead")}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2.5">
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <MessageSquarePlus className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page1.point1Title")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page1.point1Body")}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <Layers className="h-4 w-4 text-info shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page1.point2Title")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page1.point2Body")}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-warning-line bg-warning-subtle p-3 flex items-start gap-2.5">
                    <KeyRound className="h-4 w-4 text-warning shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page1.point3Title")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-secondary">
                        {t("guide.page1.point3Body")}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    data-testid="guide-quick-cta"
                    disabled={!canCreateSession}
                    onClick={onOpenNewSession}
                    className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:bg-hover px-3.5 text-xs font-semibold text-accent-text transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("guide.page1.cta")}</span>
                  </button>
                  {!canCreateSession && (
                    <span className="text-[11px] text-fg-muted">
                      {t("guide.machineOfflineHint")}
                    </span>
                  )}
                </div>
              </>
            )}

            {step === 1 && (
              <>
                <div className="rounded-xl border border-line-subtle bg-canvas p-2.5 sm:p-3 overflow-hidden">
                  <SettingsHubIllustration />
                </div>

                <div className="space-y-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2.5 py-0.5 text-[11px] font-medium text-accent-text">
                    {t("guide.page2.badge")}
                  </span>
                  <h3 className="text-base font-semibold tracking-tight text-fg">
                    {t("guide.page2.title")}
                  </h3>
                  <p className="text-xs leading-relaxed text-fg-muted">
                    {t("guide.page2.lead")}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2.5">
                  <div className="rounded-xl border border-accent-line bg-accent-subtle p-3 flex items-start gap-2.5">
                    <Sparkles className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page2.skillsTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-secondary">
                        {t("guide.page2.skillsBody")}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <KeyRound className="h-4 w-4 text-info shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page2.accountsTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page2.accountsBody")}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <Settings className="h-4 w-4 text-success shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page2.machineTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page2.machineBody")}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="pt-0.5">
                  <button
                    type="button"
                    data-testid="guide-quick-cta"
                    onClick={onOpenSettingsSkills}
                    className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:bg-hover px-3.5 text-xs font-semibold text-accent-text transition"
                  >
                    <Settings className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("guide.page2.cta")}</span>
                  </button>
                </div>
              </>
            )}

            {step === 2 && (
              <>
                <div className="rounded-xl border border-line-subtle bg-canvas p-2.5 sm:p-3 overflow-hidden">
                  <CoworkersWorkroomIllustration />
                </div>

                <div className="space-y-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2.5 py-0.5 text-[11px] font-medium text-accent-text">
                    {t("guide.page3.badge")}
                  </span>
                  <h3 className="text-base font-semibold tracking-tight text-fg">
                    {t("guide.page3.title")}
                  </h3>
                  <p className="text-xs leading-relaxed text-fg-muted">
                    {t("guide.page3.lead")}
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2.5">
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <Users className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page3.whenTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page3.whenBody")}
                      </p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 flex items-start gap-2.5">
                    <Sparkles className="h-4 w-4 text-success shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page3.recruitTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-muted">
                        {t("guide.page3.recruitBody")}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="pt-0.5">
                  <button
                    type="button"
                    data-testid="guide-quick-cta"
                    onClick={onOpenCoworkers}
                    className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:bg-hover px-3.5 text-xs font-semibold text-accent-text transition"
                  >
                    <Users className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("guide.page3.cta")}</span>
                  </button>
                </div>
              </>
            )}

            {step === 3 && (
              <>
                <div className="rounded-xl border border-line-subtle bg-canvas p-2.5 sm:p-3 overflow-hidden">
                  <WorkflowsAiNativeIllustration />
                </div>

                <div className="space-y-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full border border-success-line bg-success-subtle px-2.5 py-0.5 text-[11px] font-medium text-success">
                    {t("guide.page4.badge")}
                  </span>
                  <h3 className="text-base font-semibold tracking-tight text-fg">
                    {t("guide.page4.title")}
                  </h3>
                  <p className="text-xs leading-relaxed text-fg-muted">
                    {t("guide.page4.lead")}
                  </p>
                </div>

                <div className="rounded-xl border border-accent-line bg-accent-subtle p-3.5 space-y-2.5">
                  <div className="flex items-start gap-2">
                    <Workflow className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <div className="text-xs font-semibold text-fg">
                        {t("guide.page4.ruleTitle")}
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-fg-secondary">
                        {t("guide.page4.ruleBody")}
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 pt-0.5">
                    <div className="rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-fg">
                      {t("guide.page4.step1")}
                    </div>
                    <div className="rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-fg">
                      {t("guide.page4.step2")}
                    </div>
                    <div className="rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-fg">
                      {t("guide.page4.step3")}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    data-testid="guide-quick-cta"
                    disabled={!canCreateSession}
                    onClick={onOpenNewSession}
                    className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg border border-accent-line bg-accent-subtle hover:bg-hover px-3.5 text-xs font-semibold text-accent-text transition disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("guide.page4.cta")}</span>
                  </button>
                  {!canCreateSession && (
                    <span className="text-[11px] text-fg-muted">
                      {t("guide.machineOfflineHint")}
                    </span>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Sticky Bottom Action Bar (44px min touch target on mobile) */}
        <div className="shrink-0 border-t border-line-subtle bg-surface-subtle px-4 sm:px-5 py-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              data-testid="guide-skip-btn"
              onClick={onClose}
              className="min-h-11 sm:min-h-9 px-3 rounded-lg text-xs font-medium text-fg-muted hover:text-fg hover:bg-hover transition shrink-0"
            >
              {t("guide.skip")}
            </button>
            <span className="hidden lg:inline text-[11px] text-fg-faint truncate">
              {t("guide.keyboardHint")}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!isFirst && (
              <button
                type="button"
                data-testid="guide-prev-btn"
                onClick={() => setStep((prev) => Math.max(0, prev - 1))}
                className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3.5 text-xs font-medium text-fg transition"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{t("guide.prev")}</span>
              </button>
            )}
            {!isLast ? (
              <button
                type="button"
                data-testid="guide-next-btn"
                onClick={() =>
                  setStep((prev) => Math.min(DASHBOARD_GUIDE_STEP_COUNT - 1, prev + 1))
                }
                className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg transition"
              >
                <span>{t("guide.next")}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                data-testid="guide-finish-btn"
                onClick={onClose}
                className="min-h-11 sm:min-h-9 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-4 text-xs font-semibold text-accent-fg transition"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{t("guide.finish")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
