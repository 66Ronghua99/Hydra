import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CompanionOnboardingModal,
  persistCompanionGuideSeenIfChecked,
} from "./components/CompanionOnboardingModal";
import { NetworkModeSwitchModal } from "./components/NetworkModeSwitchModal";
import { QrModal } from "./components/QrModal";
import { RoleDashboard } from "./components/RoleDashboard";
import { WelcomeWizard, type WizardBranch } from "./components/WelcomeWizard";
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
      setSnapshot(snap);
      if (!autoGuideCheckedRef.current) {
        autoGuideCheckedRef.current = true;
        if (shouldAutoOpenCompanionGuide(snap)) {
          setGuideOpen(true);
        }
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

  const handleOpenWorkbench = async () => {
    if (!effectiveHubUrl) {
      pushBanner("error", t.status.noPinnedHub);
      setWizardOverride("choose");
      return;
    }
    try {
      await openHydraWorkbench(effectiveHubUrl);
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

  const handleCloseGuide = useCallback(
    async (dontShowAgain: boolean) => {
      setGuideOpen(false);
      await persistCompanionGuideSeenIfChecked({
        dontShowAgain,
        onLocalSeen: handleMarkGuideSeenLocal,
      });
    },
    [handleMarkGuideSeenLocal]
  );

  const handleGuideStartLocal = useCallback(
    async (dontShowAgain: boolean) => {
      setGuideOpen(false);
      setWizardOverride("local");
      await persistCompanionGuideSeenIfChecked({
        dontShowAgain,
        onLocalSeen: handleMarkGuideSeenLocal,
      });
    },
    [handleMarkGuideSeenLocal]
  );

  const handleGuideViewAllModes = useCallback(
    async (dontShowAgain: boolean) => {
      setGuideOpen(false);
      setWizardOverride("choose");
      await persistCompanionGuideSeenIfChecked({
        dontShowAgain,
        onLocalSeen: handleMarkGuideSeenLocal,
      });
    },
    [handleMarkGuideSeenLocal]
  );

  const showWizard = snapshot !== null && (effectiveMode === "unconfigured" || wizardOverride !== null);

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
            onClick={() => setGuideOpen(true)}
            data-testid="companion-guide-btn"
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
            onOpenWorkbench={() => void handleOpenWorkbench()}
            onOpenQr={() => setQrOpen(true)}
            onOpenNetworkSwitch={(target) => setNetworkSwitchTarget(target)}
            onOpenWizard={(branch = "choose") => setWizardOverride(branch)}
            onRefresh={handleRefreshVoid}
            onBanner={pushBanner}
            onDirtyStateChange={handleWorkerDirtyStateChange}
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

      <CompanionOnboardingModal
        open={guideOpen}
        platform={snapshot?.platform ?? "macos"}
        effectiveMode={effectiveMode}
        t={t}
        initialStep={initialGuideStep}
        onClose={(dontShowAgain) => void handleCloseGuide(dontShowAgain)}
        onStartLocalSetup={(dontShowAgain) => void handleGuideStartLocal(dontShowAgain)}
        onViewAllModes={(dontShowAgain) => void handleGuideViewAllModes(dontShowAgain)}
      />
    </div>
  );
}
