import React, { useCallback, useEffect, useRef, useState } from "react";
import { NetworkModeSwitchModal } from "./components/NetworkModeSwitchModal";
import { QrModal } from "./components/QrModal";
import { RoleDashboard } from "./components/RoleDashboard";
import { WelcomeWizard, type WizardBranch } from "./components/WelcomeWizard";
import {
  CompanionSpotlightTour,
  persistCompanionGuideSeen,
} from "./components/tour/CompanionSpotlightTour";
import { detectDefaultLocale, getMessages, type Locale } from "./i18n";
import {
  resolveEffectiveHubUrl,
  resolveEffectiveMode,
  shouldAutoOpenCompanionGuide,
} from "./utils/companionHelpers";
import {
  getEnvironmentSnapshot,
  listenCompanionEvent,
  openHydraWorkbench,
  saveCompanionPreferences,
  syncTrayMenu,
  type ApplyUpdateResult,
  type EnvironmentSnapshot,
  type HubNetworkMode,
  type SetupLocalStandaloneResult,
  type UpdateCheckResult,
} from "./utils/tauriApi";

export interface CompanionAppProps {
  initialSnapshot?: EnvironmentSnapshot | null;
  initialLocale?: Locale;
  initialWizardOpen?: boolean;
  initialWizardBranch?: WizardBranch;
  initialWorkerPaste?: string;
  initialLocalResult?: SetupLocalStandaloneResult | null;
  initialQrOpen?: boolean;
  initialNetworkSwitchTarget?: HubNetworkMode | null;
  initialServeAuthUrl?: string;
  initialSettingsOpen?: boolean;
  initialUpdateCheck?: UpdateCheckResult | null;
  initialApplyResult?: ApplyUpdateResult | null;
  initialGuideOpen?: boolean;
  initialGuideStep?: number;
  initialPostSetupTourPrompt?: boolean;
  initialDraftAllowedRoots?: string[];
  initialDraftEnabledClis?: string[];
  initialRestartRequired?: boolean;
  initialUnsavedRestartConfirmOpen?: boolean;
}

export function App({
  initialSnapshot = null,
  initialLocale,
  initialWizardOpen = false,
  initialWizardBranch = "choose",
  initialWorkerPaste = "",
  initialLocalResult = null,
  initialQrOpen = false,
  initialNetworkSwitchTarget = null,
  initialServeAuthUrl = "",
  initialSettingsOpen = false,
  initialUpdateCheck = null,
  initialApplyResult = null,
  initialGuideOpen = false,
  initialGuideStep = 0,
  initialPostSetupTourPrompt = false,
  initialDraftAllowedRoots,
  initialDraftEnabledClis,
  initialRestartRequired = false,
  initialUnsavedRestartConfirmOpen = false,
}: CompanionAppProps) {
  const [locale, setLocale] = useState<Locale>(() => {
    if (initialLocale) return initialLocale;
    const prefLoc = initialSnapshot?.companion_prefs?.locale;
    if (prefLoc === "en" || prefLoc === "zh-CN") return prefLoc;
    return detectDefaultLocale();
  });
  const [snapshot, setSnapshot] = useState<EnvironmentSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(initialSnapshot === null);
  const [banner, setBanner] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [wizardOverride, setWizardOverride] = useState<WizardBranch | null>(
    initialWizardOpen ? initialWizardBranch : null
  );
  const [qrOpen, setQrOpen] = useState(initialQrOpen);
  const [networkSwitchTarget, setNetworkSwitchTarget] = useState<HubNetworkMode | null>(
    initialNetworkSwitchTarget
  );
  const [guideOpen, setGuideOpen] = useState(initialGuideOpen);
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [postSetupTourPrompt, setPostSetupTourPrompt] = useState(initialPostSetupTourPrompt);
  const dashboardTourSeenRef = useRef<boolean>(false);
  // Track initial mode to offer a non-blocking "Tour Dashboard" banner once when first
  // transitioning out of WelcomeWizard into RoleDashboard.
  const startedUnconfiguredRef = useRef<boolean>(
    initialSnapshot !== null ? resolveEffectiveMode(initialSnapshot) === "unconfigured" : false
  );
  // Only check auto-open once on real live runtime (`initialSnapshot === null`) so static unit
  // tests and subsequent refreshes are never unexpectedly interrupted (`[G-TRIG-1]`).
  const autoGuideCheckedRef = useRef<boolean>(initialSnapshot !== null || initialGuideOpen);
  const hasUnsavedWorkerConfigRef = useRef<boolean>(false);

  const t = getMessages(locale);

  const pushBanner = useCallback((kind: "ok" | "error", text: string) => {
    setBanner({ kind, text });
  }, []);

  const handleWorkerDirtyStateChange = useCallback((dirty: boolean) => {
    hasUnsavedWorkerConfigRef.current = dirty;
  }, []);

  const refresh = useCallback(async (): Promise<boolean> => {
    setLoading(true);
    try {
      const snap = await getEnvironmentSnapshot();
      const nextMode = resolveEffectiveMode(snap);
      setSnapshot(snap);
      if (!autoGuideCheckedRef.current) {
        autoGuideCheckedRef.current = true;
        if (nextMode === "unconfigured") {
          startedUnconfiguredRef.current = true;
        }
        if (shouldAutoOpenCompanionGuide(snap)) {
          setGuideOpen(true);
        }
      } else if (
        startedUnconfiguredRef.current &&
        nextMode !== "unconfigured" &&
        !dashboardTourSeenRef.current
      ) {
        startedUnconfiguredRef.current = false;
        setPostSetupTourPrompt(true);
      }
      const prefLoc = snap.companion_prefs?.locale;
      if (!initialLocale && (prefLoc === "en" || prefLoc === "zh-CN")) {
        setLocale(prefLoc);
      }
      await syncTrayMenu().catch(() => {});
      return true;
    } catch (err) {
      setBanner({ kind: "error", text: String(err) });
      return false;
    } finally {
      setLoading(false);
    }
  }, [initialLocale]);

  const handleRefreshVoid = useCallback(async () => {
    await refresh();
  }, [refresh]);

  const handleManualRefresh = useCallback(async () => {
    const hadUnsaved = hasUnsavedWorkerConfigRef.current;
    const ok = await refresh();
    if (ok && hadUnsaved) {
      setBanner({ kind: "ok", text: t.config.unsavedRefreshedNotice });
    }
  }, [refresh, t.config.unsavedRefreshedNotice]);

  useEffect(() => {
    if (initialSnapshot !== null) return;
    void refresh();
  }, [initialSnapshot, refresh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void listenCompanionEvent<string>("hydra://navigate", (target) => {
      if (!active) return;
      if (target === "mobile") {
        setGuideOpen(false);
        setQrOpen(true);
      } else if (target === "wizard" || target === "setup") {
        setGuideOpen(false);
        setQrOpen(false);
        setWizardOverride("choose");
      } else if (target === "dashboard" || target === "overview") {
        setGuideOpen(false);
        setQrOpen(false);
        setWizardOverride(null);
      }
    })
      .then((fn) => {
        if (active) unlisteners.push(fn);
        else fn();
      })
      .catch(() => {});

    void listenCompanionEvent<void>("hydra://refresh", () => {
      if (active) void refresh();
    })
      .then((fn) => {
        if (active) unlisteners.push(fn);
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      for (const fn of unlisteners) fn();
    };
  }, [refresh]);

  const effectiveMode = snapshot ? resolveEffectiveMode(snapshot) : "unconfigured";
  const effectiveHubUrl = snapshot ? resolveEffectiveHubUrl(snapshot) : "";

  const handleToggleLocale = async () => {
    const next: Locale = locale === "en" ? "zh-CN" : "en";
    setLocale(next);
    try {
      await saveCompanionPreferences({ locale: next });
    } catch {
      // Non-fatal if running in browser preview without Tauri backend
    }
  };

  const handleOpenWorkbench = async (startTour = false) => {
    if (!effectiveHubUrl) {
      pushBanner("error", t.status.noPinnedHub);
      setWizardOverride("choose");
      return;
    }
    try {
      await openHydraWorkbench(effectiveHubUrl, startTour ? { startTour: true } : undefined);
    } catch (err) {
      pushBanner("error", String(err));
    }
  };

  const handleMarkGuideSeenLocal = useCallback(
    (version: string) => {
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              companion_prefs: {
                locale: prev.companion_prefs?.locale ?? locale,
                update_channel: prev.companion_prefs?.update_channel ?? "auto",
                ...prev.companion_prefs,
                onboarding_guide_seen_version: version,
              },
            }
          : prev
      );
    },
    [locale]
  );

  const showWizard = snapshot !== null && (effectiveMode === "unconfigured" || wizardOverride !== null);

  const handleCloseGuide = useCallback(async () => {
    setGuideOpen(false);
    if (!showWizard && effectiveMode !== "unconfigured") {
      dashboardTourSeenRef.current = true;
      setPostSetupTourPrompt(false);
    }
    await persistCompanionGuideSeen({
      onLocalSeen: handleMarkGuideSeenLocal,
    });
  }, [showWizard, effectiveMode, handleMarkGuideSeenLocal]);

  const handleGuideStartLocal = useCallback(async () => {
    setGuideOpen(false);
    setWizardOverride("local");
    await persistCompanionGuideSeen({
      onLocalSeen: handleMarkGuideSeenLocal,
    });
  }, [handleMarkGuideSeenLocal]);

  const handleGuideOpenHubAndStartTour = useCallback(async () => {
    setGuideOpen(false);
    dashboardTourSeenRef.current = true;
    setPostSetupTourPrompt(false);
    await persistCompanionGuideSeen({
      onLocalSeen: handleMarkGuideSeenLocal,
    });
    await handleOpenWorkbench(true);
  }, [handleMarkGuideSeenLocal, effectiveHubUrl, t.status.noPinnedHub, pushBanner]);

  return (
    <div className="shell">
      <header className="topbar">
        <div>
          <h1>{t.appTitle}</h1>
          <p className="subtitle">{t.appSubtitle}</p>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              setPostSetupTourPrompt(false);
              setGuideOpen(true);
            }}
            data-testid="companion-guide-btn"
            data-tour="companion-guide-btn"
          >
            {t.guideBtn}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleToggleLocale()}
            data-testid="lang-toggle-btn"
          >
            {t.langToggle}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleManualRefresh()}
            data-testid="refresh-btn"
          >
            {t.refresh}
          </button>
        </div>
      </header>

      {snapshot?.tailscale.funnel_enabled && (
        <div className="alert alert-danger" role="alert" data-testid="funnel-security-alert">
          {t.status.funnelWarning}
        </div>
      )}

      {!showWizard && effectiveMode !== "unconfigured" && postSetupTourPrompt && (
        <div
          className="alert tour-post-setup-banner"
          role="status"
          data-testid="post-setup-tour-banner"
        >
          <span>{t.guide.postSetupBannerText}</span>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setPostSetupTourPrompt(false);
                setGuideOpen(true);
              }}
              data-testid="post-setup-tour-dashboard-btn"
            >
              {t.guide.postSetupTourBtn}
            </button>
            <button
              type="button"
              className="btn-dismiss"
              onClick={() => setPostSetupTourPrompt(false)}
              aria-label="dismiss"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {banner && (
        <div
          className={`alert ${banner.kind === "error" ? "alert-danger" : "alert-ok"}`}
          role="status"
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="btn-dismiss"
            onClick={() => setBanner(null)}
            aria-label="dismiss"
          >
            ×
          </button>
        </div>
      )}

      <main className="content">
        {loading && !snapshot ? (
          <section className="card">
            <p className="muted">{t.loading}</p>
          </section>
        ) : snapshot && showWizard ? (
          <WelcomeWizard
            snapshot={snapshot}
            t={t}
            canReturnToDashboard={effectiveMode !== "unconfigured"}
            initialBranch={wizardOverride ?? initialWizardBranch}
            initialWorkerPaste={initialWorkerPaste}
            initialLocalResult={initialLocalResult}
            onSelectBranch={(next) => setWizardOverride(next)}
            onReturnToDashboard={() => setWizardOverride(null)}
            onRefresh={handleRefreshVoid}
            onBanner={pushBanner}
          />
        ) : snapshot && effectiveMode !== "unconfigured" ? (
          <RoleDashboard
            snapshot={snapshot}
            mode={effectiveMode}
            effectiveHubUrl={effectiveHubUrl}
            t={t}
            onOpenWorkbench={() => void handleOpenWorkbench(false)}
            onOpenQr={() => setQrOpen(true)}
            onOpenNetworkSwitch={(target) => setNetworkSwitchTarget(target)}
            onOpenWizard={(branch = "choose") => setWizardOverride(branch)}
            onRefresh={handleRefreshVoid}
            onBanner={pushBanner}
            onDirtyStateChange={handleWorkerDirtyStateChange}
            settingsOpen={settingsOpen}
            onSettingsOpenChange={setSettingsOpen}
            initialSettingsOpen={initialSettingsOpen}
            initialUpdateCheck={initialUpdateCheck}
            initialApplyResult={initialApplyResult}
            initialDraftAllowedRoots={initialDraftAllowedRoots}
            initialDraftEnabledClis={initialDraftEnabledClis}
            initialRestartRequired={initialRestartRequired}
            initialUnsavedRestartConfirmOpen={initialUnsavedRestartConfirmOpen}
          />
        ) : null}
      </main>

      <QrModal
        open={qrOpen}
        hubUrl={effectiveHubUrl}
        t={t}
        onClose={() => setQrOpen(false)}
        onSwitchToRemote={
          effectiveMode === "local" ? () => setNetworkSwitchTarget("tailscale") : undefined
        }
      />

      {snapshot && networkSwitchTarget && (
        <NetworkModeSwitchModal
          open
          targetMode={networkSwitchTarget}
          snapshot={snapshot}
          t={t}
          initialServeAuthUrl={initialServeAuthUrl}
          onClose={() => setNetworkSwitchTarget(null)}
          onRefresh={handleRefreshVoid}
          onBanner={pushBanner}
        />
      )}

      <CompanionSpotlightTour
        open={guideOpen}
        effectiveMode={effectiveMode}
        showWizard={showWizard}
        hasHubUrl={Boolean(effectiveHubUrl)}
        settingsDrawerOpen={settingsOpen}
        onSettingsDrawerOpenChange={setSettingsOpen}
        t={t}
        initialStep={initialGuideStep}
        onClose={() => void handleCloseGuide()}
        onStartLocalSetup={() => void handleGuideStartLocal()}
        onOpenHubAndStartTour={() => void handleGuideOpenHubAndStartTour()}
      />
    </div>
  );
}
