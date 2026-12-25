import React, { useCallback, useEffect, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { COMPANION_ONBOARDING_GUIDE_VERSION } from "../utils/companionHelpers";
import {
  saveCompanionPreferences,
  type CompanionPreferences,
  type CompanionPreferencesPatch,
  type EffectiveCompanionMode,
} from "../utils/tauriApi";

export const GUIDE_STEP_COUNT = 4;

export interface PersistGuideSeenParams {
  dontShowAgain: boolean;
  savePrefsFn?: (patch: CompanionPreferencesPatch) => Promise<CompanionPreferences>;
  onLocalSeen?: (version: string) => void;
}

/**
 * Persists `onboarding_guide_seen_version: "v1"` when the user keeps "Don't show automatically again"
 * checked (`[G-TRIG-1]`). Always updates local session state first so the guide cannot re-open
 * during the current session even if persistence fails in browser preview mode.
 */
export async function persistCompanionGuideSeenIfChecked(
  params: PersistGuideSeenParams
): Promise<boolean> {
  if (!params.dontShowAgain) {
    return false;
  }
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

function normalizePlatformKey(platform: string): "macos" | "linux" | "windows" {
  const p = platform.trim().toLowerCase();
  if (p === "windows" || p === "win32") return "windows";
  if (p === "linux") return "linux";
  return "macos";
}

function ArchitectureSvg({ t }: { t: DesktopMessages }) {
  return (
    <svg
      viewBox="0 0 660 198"
      width="100%"
      role="img"
      aria-label={t.guide.svgArchAria}
      className="guide-svg"
      data-testid="guide-svg-step-0"
    >
      {/* Left node: Browser / Mobile PWA */}
      <rect
        x="10"
        y="22"
        width="160"
        height="114"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
        data-arch-card="left"
      />
      {/* Mini browser & phone glyph */}
      <rect
        x="22"
        y="34"
        width="34"
        height="22"
        rx="4"
        fill="var(--surface-subtle)"
        stroke="var(--primary)"
        strokeWidth="1.4"
      />
      <line x1="22" y1="41" x2="56" y2="41" stroke="var(--border)" strokeWidth="1" />
      <rect
        x="62"
        y="36"
        width="14"
        height="20"
        rx="3"
        fill="var(--surface-subtle)"
        stroke="var(--primary)"
        strokeWidth="1.4"
      />
      <circle cx="69" cy="52" r="1.3" fill="var(--primary)" />
      <text x="22" y="79" fill="var(--text)" fontSize="11.5" fontWeight="700">
        {t.guide.svgClientTitle}
      </text>
      <text x="22" y="98" fill="var(--muted)" fontSize="9.5">
        {t.guide.svgClientSub}
      </text>
      <rect x="22" y="109" width="74" height="16" rx="8" fill="var(--neutral-bg)" />
      <text x="59" y="120.5" textAnchor="middle" fill="var(--neutral-text)" fontSize="9.5" fontWeight="600">
        Ed25519 Key
      </text>

      {/* Center node: Hydra Hub */}
      <rect
        x="246"
        y="12"
        width="168"
        height="132"
        rx="12"
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth="2"
        data-arch-card="center"
      />
      <rect x="258" y="24" width="68" height="18" rx="9" fill="var(--primary)" />
      <text
        x="292"
        y="36"
        textAnchor="middle"
        fill="var(--primary-text)"
        fontSize="10"
        fontWeight="700"
      >
        {t.guide.svgHubBadge}
      </text>
      <text x="258" y="64" fill="var(--text)" fontSize="13" fontWeight="700">
        {t.guide.svgHubTitle}
      </text>
      <text x="258" y="84" fill="var(--muted)" fontSize="9.5">
        {t.guide.svgHubLine1}
      </text>
      <rect x="258" y="96" width="144" height="32" rx="7" fill="var(--ok-bg)" />
      <text x="330" y="115.5" textAnchor="middle" fill="var(--ok-text)" fontSize="9.5" fontWeight="600">
        {t.guide.svgHubLine2}
      </text>

      {/* Right node: Agent Server */}
      <rect
        x="490"
        y="22"
        width="160"
        height="114"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
        data-arch-card="right"
      />
      {/* Mini terminal glyph */}
      <rect
        x="502"
        y="34"
        width="36"
        height="22"
        rx="4"
        fill="var(--surface-subtle)"
        stroke="var(--ok-text)"
        strokeWidth="1.4"
      />
      <text x="509" y="49" fill="var(--ok-text)" fontSize="11" fontWeight="700">
        &gt;_
      </text>
      <text x="502" y="79" fill="var(--text)" fontSize="12" fontWeight="700">
        {t.guide.svgAgentTitle}
      </text>
      <text x="502" y="98" fill="var(--muted)" fontSize="9.5">
        {t.guide.svgAgentLine1}
      </text>
      <text x="502" y="116" fill="var(--ok-text)" fontSize="9.5" fontWeight="600">
        {t.guide.svgAgentLine2}
      </text>

      {/* Bottom mode strip */}
      <rect
        x="10"
        y="158"
        width="640"
        height="28"
        rx="8"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1"
      />
      <text x="330" y="175.5" textAnchor="middle" fill="var(--muted)" fontSize="10.5" fontWeight="600">
        {t.guide.svgArchFootnote}
      </text>

      {/* Connector 1 & 2 rendered last so arrows and labels always sit cleanly above cards */}
      <g data-testid="guide-arch-connectors">
        <line x1="178" y1="80" x2="238" y2="80" stroke="var(--primary)" strokeWidth="2" />
        <polygon points="242,80 235,76 235,84" fill="var(--primary)" />
        <polygon points="174,80 181,76 181,84" fill="var(--primary)" />
        <text x="208" y="67" textAnchor="middle" fill="var(--muted)" fontSize="9" fontWeight="600">
          {t.guide.svgRelayLink}
        </text>

        <line x1="422" y1="80" x2="482" y2="80" stroke="var(--primary)" strokeWidth="2" />
        <polygon points="486,80 479,76 479,84" fill="var(--primary)" />
        <polygon points="418,80 425,76 425,84" fill="var(--primary)" />
        <text x="452" y="67" textAnchor="middle" fill="var(--muted)" fontSize="9" fontWeight="600">
          {t.guide.svgAgentLink}
        </text>
      </g>
    </svg>
  );
}

function InstallFlowSvg({
  t,
  platformKey,
}: {
  t: DesktopMessages;
  platformKey: "macos" | "linux" | "windows";
}) {
  const activePlatformPill =
    platformKey === "windows"
      ? t.guide.svgInstallWinPill
      : platformKey === "linux"
        ? t.guide.svgInstallLinuxPill
        : t.guide.svgInstallMacPill;

  return (
    <svg
      viewBox="0 0 600 168"
      width="100%"
      role="img"
      aria-label={t.guide.svgInstallAria}
      className="guide-svg"
      data-testid="guide-svg-step-1"
    >
      {/* Stage 1 */}
      <rect
        x="12"
        y="16"
        width="172"
        height="102"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
      />
      <circle cx="34" cy="38" r="11" fill="var(--primary)" />
      <text x="34" y="42" textAnchor="middle" fill="var(--primary-text)" fontSize="11" fontWeight="700">
        1
      </text>
      <text x="24" y="72" fill="var(--text)" fontSize="12.5" fontWeight="700">
        {t.guide.svgInstallStep1Title}
      </text>
      <text x="24" y="92" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgInstallStep1Sub}
      </text>

      {/* Arrow 1 -> 2 */}
      <line x1="186" y1="67" x2="210" y2="67" stroke="var(--primary)" strokeWidth="2" />
      <polygon points="212,67 205,63 205,71" fill="var(--primary)" />

      {/* Stage 2 (highlighted) */}
      <rect
        x="214"
        y="12"
        width="172"
        height="110"
        rx="10"
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth="2"
      />
      <circle cx="236" cy="36" r="11" fill="var(--primary)" />
      <text x="236" y="40" textAnchor="middle" fill="var(--primary-text)" fontSize="11" fontWeight="700">
        2
      </text>
      <text x="226" y="70" fill="var(--text)" fontSize="12" fontWeight="700">
        {t.guide.svgInstallStep2Title}
      </text>
      <rect x="226" y="82" width="148" height="24" rx="12" fill="var(--ok-bg)" />
      <text x="300" y="98" textAnchor="middle" fill="var(--ok-text)" fontSize="10.5" fontWeight="700">
        {activePlatformPill}
      </text>

      {/* Arrow 2 -> 3 */}
      <line x1="388" y1="67" x2="412" y2="67" stroke="var(--primary)" strokeWidth="2" />
      <polygon points="414,67 407,63 407,71" fill="var(--primary)" />

      {/* Stage 3 */}
      <rect
        x="416"
        y="16"
        width="172"
        height="102"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
      />
      <circle cx="438" cy="38" r="11" fill="var(--primary)" />
      <text x="438" y="42" textAnchor="middle" fill="var(--primary-text)" fontSize="11" fontWeight="700">
        3
      </text>
      <text x="428" y="72" fill="var(--text)" fontSize="12.5" fontWeight="700">
        {t.guide.svgInstallStep3Title}
      </text>
      <text x="428" y="92" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgInstallStep3Sub}
      </text>

      {/* Comparison footer strip */}
      <rect
        x="12"
        y="132"
        width="576"
        height="26"
        rx="8"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1"
      />
      <text x="300" y="149" textAnchor="middle" fill="var(--text)" fontSize="10.5" fontWeight="600">
        {t.guide.svgInstallCompareBar}
      </text>
    </svg>
  );
}

function SecurityShieldSvg({ t }: { t: DesktopMessages }) {
  return (
    <svg
      viewBox="0 0 600 190"
      width="100%"
      role="img"
      aria-label={t.guide.svgSecAria}
      className="guide-svg"
      data-testid="guide-svg-step-2"
    >
      {/* Layer 1: Workspace Allowlist */}
      <rect
        x="12"
        y="14"
        width="180"
        height="132"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
      />
      <path
        d="M36 28 L50 33 V44 C50 52 43 57 36 60 C29 57 22 52 22 44 V33 Z"
        fill="var(--ok-bg)"
        stroke="var(--ok-text)"
        strokeWidth="1.5"
      />
      <path d="M31 44 L35 48 L42 39" fill="none" stroke="var(--ok-text)" strokeWidth="1.8" />
      <text x="24" y="82" fill="var(--text)" fontSize="12" fontWeight="700">
        {t.guide.svgSec1Title}
      </text>
      <text x="24" y="102" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgSec1Line1}
      </text>
      <text x="24" y="120" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgSec1Line2}
      </text>

      {/* Layer 2: Password + TOTP */}
      <rect
        x="210"
        y="14"
        width="180"
        height="132"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
      />
      <rect
        x="224"
        y="38"
        width="24"
        height="18"
        rx="4"
        fill="var(--warn-bg)"
        stroke="var(--warn-text)"
        strokeWidth="1.5"
      />
      <path
        d="M229 38 V33 C229 29 243 29 243 33 V38"
        fill="none"
        stroke="var(--warn-text)"
        strokeWidth="1.5"
      />
      <circle cx="236" cy="47" r="2" fill="var(--warn-text)" />
      <text x="222" y="82" fill="var(--text)" fontSize="12" fontWeight="700">
        {t.guide.svgSec2Title}
      </text>
      <text x="222" y="102" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgSec2Line1}
      </text>
      <text x="222" y="120" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgSec2Line2}
      </text>

      {/* Layer 3: Vault Ed25519 (primary highlight) */}
      <rect
        x="408"
        y="14"
        width="180"
        height="132"
        rx="10"
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth="2"
      />
      <circle cx="432" cy="44" r="12" fill="var(--primary)" />
      <path
        d="M427 44 L431 48 L438 40"
        fill="none"
        stroke="var(--primary-text)"
        strokeWidth="2"
      />
      <text x="420" y="82" fill="var(--text)" fontSize="12" fontWeight="700">
        {t.guide.svgSec3Title}
      </text>
      <text x="420" y="102" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgSec3Line1}
      </text>
      <text x="420" y="120" fill="var(--primary)" fontSize="10.5" fontWeight="600">
        {t.guide.svgSec3Line2}
      </text>

      {/* Bottom zero-upload invariant */}
      <rect
        x="12"
        y="156"
        width="576"
        height="24"
        rx="8"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1"
      />
      <text x="300" y="172" textAnchor="middle" fill="var(--muted)" fontSize="10" fontWeight="600">
        {t.guide.svgSecFootnote}
      </text>
    </svg>
  );
}

function UpgradePathSvg({ t }: { t: DesktopMessages }) {
  return (
    <svg
      viewBox="0 0 600 190"
      width="100%"
      role="img"
      aria-label={t.guide.svgUpAria}
      className="guide-svg"
      data-testid="guide-svg-step-3"
    >
      {/* Left: Local Standalone */}
      <rect
        x="12"
        y="14"
        width="224"
        height="132"
        rx="10"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1.5"
      />
      <rect x="24" y="26" width="84" height="18" rx="9" fill="var(--ok-bg)" />
      <text x="66" y="38.5" textAnchor="middle" fill="var(--ok-text)" fontSize="9.5" fontWeight="700">
        {t.guide.svgUpLocalBadge}
      </text>
      <text x="24" y="64" fill="var(--text)" fontSize="13" fontWeight="700">
        {t.guide.svgUpLocalTitle}
      </text>
      <text x="24" y="83" fill="var(--primary)" fontSize="11" fontWeight="600">
        {t.guide.svgUpLocalUrl}
      </text>
      <text x="24" y="105" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgUpLocalBullet1}
      </text>
      <text x="24" y="124" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgUpLocalBullet2}
      </text>

      {/* Center: One-Click Upgrade Arrow */}
      <rect x="246" y="42" width="108" height="22" rx="11" fill="var(--primary)" />
      <text
        x="300"
        y="56.5"
        textAnchor="middle"
        fill="var(--primary-text)"
        fontSize="10"
        fontWeight="700"
      >
        {t.guide.svgUpArrowBadge}
      </text>
      <line x1="246" y1="84" x2="346" y2="84" stroke="var(--primary)" strokeWidth="2.5" />
      <polygon points="356,84 344,78 344,90" fill="var(--primary)" />
      <text x="300" y="106" textAnchor="middle" fill="var(--ok-text)" fontSize="10" fontWeight="700">
        {t.guide.svgUpArrowSub}
      </text>

      {/* Right: Tailscale Remote / Multi */}
      <rect
        x="364"
        y="14"
        width="224"
        height="132"
        rx="10"
        fill="var(--surface)"
        stroke="var(--primary)"
        strokeWidth="2"
      />
      <rect x="376" y="26" width="96" height="18" rx="9" fill="var(--primary)" />
      <text
        x="424"
        y="38.5"
        textAnchor="middle"
        fill="var(--primary-text)"
        fontSize="9.5"
        fontWeight="700"
      >
        {t.guide.svgUpRemoteBadge}
      </text>
      <text x="376" y="64" fill="var(--text)" fontSize="13" fontWeight="700">
        {t.guide.svgUpRemoteTitle}
      </text>
      <text x="376" y="83" fill="var(--primary)" fontSize="11" fontWeight="600">
        {t.guide.svgUpRemoteUrl}
      </text>
      <text x="376" y="105" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgUpRemoteBullet1}
      </text>
      <text x="376" y="124" fill="var(--muted)" fontSize="10.5">
        {t.guide.svgUpRemoteBullet2}
      </text>

      {/* Bottom strip */}
      <rect
        x="12"
        y="156"
        width="576"
        height="24"
        rx="8"
        fill="var(--surface)"
        stroke="var(--border)"
        strokeWidth="1"
      />
      <text x="300" y="172" textAnchor="middle" fill="var(--muted)" fontSize="10" fontWeight="600">
        {t.guide.svgUpFootnote}
      </text>
    </svg>
  );
}

export interface CompanionOnboardingModalProps {
  open: boolean;
  platform: string;
  effectiveMode: EffectiveCompanionMode;
  t: DesktopMessages;
  initialStep?: number;
  onClose: (dontShowAgain: boolean) => void;
  onStartLocalSetup: (dontShowAgain: boolean) => void;
  onViewAllModes: (dontShowAgain: boolean) => void;
}

export function CompanionOnboardingModal({
  open,
  platform,
  effectiveMode,
  t,
  initialStep = 0,
  onClose,
  onStartLocalSetup,
  onViewAllModes,
}: CompanionOnboardingModalProps) {
  const clampStep = (n: number) => Math.max(0, Math.min(GUIDE_STEP_COUNT - 1, n));
  const [step, setStep] = useState<number>(() => clampStep(initialStep));
  const [dontShowAgain, setDontShowAgain] = useState<boolean>(true);

  useEffect(() => {
    if (open) {
      setStep(clampStep(initialStep));
      setDontShowAgain(true);
    }
  }, [open, initialStep]);

  const handleDismiss = useCallback(() => {
    onClose(dontShowAgain);
  }, [dontShowAgain, onClose]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (ev.key === "Escape") {
        ev.preventDefault();
        handleDismiss();
        return;
      }
      if (tag === "input" || tag === "textarea" || tag === "select") {
        return;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        setStep((prev) => Math.min(GUIDE_STEP_COUNT - 1, prev + 1));
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        setStep((prev) => Math.max(0, prev - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleDismiss]);

  if (!open) return null;

  const platformKey = normalizePlatformKey(platform);
  const stepTabs = [
    t.guide.step1Tab,
    t.guide.step2Tab,
    t.guide.step3Tab,
    t.guide.step4Tab,
  ];
  const isUnconfigured = effectiveMode === "unconfigured";

  const platformCards: Array<{
    key: "macos" | "linux" | "windows";
    title: string;
    desc: string;
  }> = [
    { key: "macos", title: t.guide.platformMacTitle, desc: t.guide.platformMacDesc },
    { key: "linux", title: t.guide.platformLinuxTitle, desc: t.guide.platformLinuxDesc },
    { key: "windows", title: t.guide.platformWinTitle, desc: t.guide.platformWinDesc },
  ];

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="companion-guide-title"
      data-testid="companion-onboarding-modal"
      onClick={handleDismiss}
    >
      <div className="guide-modal-sheet" onClick={(ev) => ev.stopPropagation()}>
        <div className="guide-modal-header">
          <div className="guide-header-top">
            <div className="guide-header-title-wrap">
              <h2 id="companion-guide-title">{t.guide.modalTitle}</h2>
              <span className="pill pill-role" data-testid="guide-step-counter">
                {t.guide.stepCounterPrefix} {step + 1} / {GUIDE_STEP_COUNT}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleDismiss}
              aria-label={t.close}
              data-testid="guide-close-btn"
            >
              {t.close}
            </button>
          </div>

          <nav className="guide-stepper" aria-label={t.guide.modalTitle}>
            {stepTabs.map((label, idx) => (
              <button
                key={label}
                type="button"
                className={`guide-step-tab ${idx === step ? "guide-step-tab-active" : ""}`}
                aria-current={idx === step ? "step" : undefined}
                onClick={() => setStep(idx)}
                data-testid={`guide-step-tab-${idx}`}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="guide-modal-body" data-testid={`guide-step-body-${step}`}>
          {step === 0 && (
            <>
              <h3 className="guide-step-heading" data-testid="guide-step-heading">
                {t.guide.step1Title}
              </h3>
              <p className="guide-step-lead">{t.guide.step1Lead}</p>
              <div className="guide-svg-frame">
                <ArchitectureSvg t={t} />
              </div>
              <div className="guide-info-box">
                <h4>{t.guide.step1WhyTitle}</h4>
                <p>{t.guide.step1WhyDesc}</p>
              </div>
              <div className="guide-two-col">
                <div className="guide-detail-card guide-detail-card-featured">
                  <h4>{t.guide.step1LocalTitle}</h4>
                  <p>{t.guide.step1LocalDesc}</p>
                </div>
                <div className="guide-detail-card">
                  <h4>{t.guide.step1RemoteTitle}</h4>
                  <p>{t.guide.step1RemoteDesc}</p>
                </div>
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <h3 className="guide-step-heading" data-testid="guide-step-heading">
                {t.guide.step2Title}
              </h3>
              <p className="guide-step-lead">{t.guide.step2Lead}</p>
              <div className="guide-svg-frame">
                <InstallFlowSvg t={t} platformKey={platformKey} />
              </div>
              <div className="guide-platform-grid">
                {platformCards.map((card) => {
                  const isCurrent = card.key === platformKey;
                  return (
                    <div
                      key={card.key}
                      className={`guide-platform-card ${
                        isCurrent ? "guide-platform-card-active" : ""
                      }`}
                      data-testid={`guide-platform-card-${card.key}`}
                      data-current-platform={isCurrent ? "true" : "false"}
                    >
                      <div className="guide-platform-header">
                        <strong>{card.title}</strong>
                        {isCurrent && (
                          <span className="pill pill-primary" data-testid="guide-current-platform-badge">
                            {t.guide.currentPlatformBadge}
                          </span>
                        )}
                      </div>
                      <p>{card.desc}</p>
                    </div>
                  );
                })}
              </div>
              <div className="guide-info-box">
                <h4>{t.guide.step2CompareTitle}</h4>
                <ul className="guide-compare-list">
                  <li>{t.guide.step2CompareLocal}</li>
                  <li>{t.guide.step2CompareTailscale}</li>
                </ul>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h3 className="guide-step-heading" data-testid="guide-step-heading">
                {t.guide.step3Title}
              </h3>
              <p className="guide-step-lead">{t.guide.step3Lead}</p>
              <div className="guide-svg-frame">
                <SecurityShieldSvg t={t} />
              </div>
              <div className="guide-two-col">
                <div className="guide-detail-card">
                  <h4>{t.guide.step3WhyRootsTitle}</h4>
                  <p>{t.guide.step3WhyRootsDesc}</p>
                </div>
                <div className="guide-detail-card guide-detail-card-featured">
                  <h4>{t.guide.step3WhyVaultTitle}</h4>
                  <p>{t.guide.step3WhyVaultDesc}</p>
                </div>
              </div>
            </>
          )}

          {step === 3 && (
            <>
              <h3 className="guide-step-heading" data-testid="guide-step-heading">
                {t.guide.step4Title}
              </h3>
              <p className="guide-step-lead">{t.guide.step4Lead}</p>
              <div className="guide-svg-frame">
                <UpgradePathSvg t={t} />
              </div>
              <div className="guide-two-col">
                <div className="guide-detail-card">
                  <h4>{t.guide.step4StayLocalTitle}</h4>
                  <p>{t.guide.step4StayLocalDesc}</p>
                </div>
                <div className="guide-detail-card guide-detail-card-featured">
                  <h4>{t.guide.step4UpgradeTitle}</h4>
                  <p>{t.guide.step4UpgradeDesc}</p>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="guide-modal-footer">
          <label className="guide-dont-show-label">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(ev) => setDontShowAgain(ev.target.checked)}
              data-testid="guide-dont-show-checkbox"
            />
            <span>{t.guide.dontShowAgain}</span>
          </label>

          <div className="guide-footer-actions">
            {step < GUIDE_STEP_COUNT - 1 ? (
              <>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleDismiss}
                  data-testid="guide-skip-btn"
                >
                  {t.guide.skipBtn}
                </button>
                {step > 0 && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setStep((prev) => Math.max(0, prev - 1))}
                    data-testid="guide-prev-btn"
                  >
                    {t.guide.prevBtn}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setStep((prev) => Math.min(GUIDE_STEP_COUNT - 1, prev + 1))}
                  data-testid="guide-next-btn"
                >
                  {t.guide.nextBtn}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setStep((prev) => Math.max(0, prev - 1))}
                  data-testid="guide-prev-btn"
                >
                  {t.guide.prevBtn}
                </button>
                {isUnconfigured ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => onViewAllModes(dontShowAgain)}
                      data-testid="guide-view-all-modes-btn"
                    >
                      {t.guide.viewAllModesCta}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => onStartLocalSetup(dontShowAgain)}
                      data-testid="guide-setup-local-btn"
                    >
                      {t.guide.setupLocalCta}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleDismiss}
                    data-testid="guide-done-btn"
                  >
                    {t.guide.doneBtn}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
