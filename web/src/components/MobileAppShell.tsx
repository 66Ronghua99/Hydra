import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  FolderKanban,
  Inbox as InboxIcon,
  KeyRound,
  Languages,
  Laptop,
  Loader2,
  Lock,
  LogOut,
  QrCode,
  Radar,
  Users,
  Workflow,
} from "lucide-react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
} from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";
import {
  QrPairingError,
  hasNativeQRScan,
  isNativeMobileApp,
  pairPeerFromQrUri,
  requestNativeQRScan,
  type QrPairProgress,
} from "../utils/mobileBridge.js";
import { GlobalMachineSelector } from "./GlobalMachineSelector.js";
import type { SettingsSection } from "./SettingsModal.js";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import { InboxView } from "../views/InboxView.js";
import { WorkspaceView } from "../views/WorkspaceView.js";
import { ProjectDetailView } from "../views/ProjectDetailView.js";
import { SessionChatView } from "../views/SessionChatView.js";
import { sessionCompositeKey } from "../views/sorting.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useNavigationStore } from "../stores/navigationStore.js";
import { useNotificationsStore } from "../stores/notificationsStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import type { MainSection, ReturnTarget, WorkspaceNavState } from "../views/workspaceState.js";

const LazyCoworkersView = React.lazy(() =>
  import("../views/CoworkersView.js").then((m) => ({ default: m.CoworkersView }))
);
const LazyTasksView = React.lazy(() =>
  import("../views/TasksView.js").then((m) => ({ default: m.TasksView }))
);

export interface MobileAppShellProps {
  client: HydraClient;
  vault: WriteSigner;
  machines?: MachineInfo[];
  activeMachine: MachineInfo | null;
  activeMachineId: string | null;
  focusedMachine: MachineInfo | null;
  allSessions: SessionSummary[];
  machineSessions: SessionSummary[];
  pinnedSessions: SessionSummary[];
  unreadByMachine: Record<string, number>;
  actionableCount: number;
  tasksNeedsYouByMachine?: Record<string, number>;
  activeTasksNeedsYouCount: number;
  coworkersNeedsBossByMachine?: Record<string, number>;
  activeCoworkersNeedsBossCount: number;
  activeMachineSharedWorkrooms: WorkroomSummary[] | undefined;
  activeMachineSharedWorkroomsSyncGen: number | undefined;
  fetchWorkroomsShared: (machineId: string) => Promise<WorkroomSummary[] | null>;
  nav?: WorkspaceNavState;
  syncedActiveSession: SessionSummary | null;
  fallbackActiveSession?: SessionSummary | null;
  mountedMobileSections?: MainSection[];
  mobileKeepAliveSessionKeys?: string[];
  mobileKeepAliveSnapshots?: Record<string, SessionSummary>;
  coworkersMobileImmersive?: boolean;
  onCoworkersMobileImmersiveChange?: (immersive: boolean) => void;
  mainScrollRef: React.RefObject<HTMLDivElement | null>;
  unlocked?: boolean;
  isDesktopLocal?: boolean;
  bannerErr?: string;
  onDismissBannerErr?: () => void;
  skillsNeedsUpdate: boolean;
  releaseUpdateAvailable?: boolean;
  syncGeneration?: number;
  onSelectMachine: (machineId: string) => void;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onOpenAddMachine: () => void;
  onRemovePeer?: (machineId: string) => Promise<void> | void;
  onOpenSettings: (section?: SettingsSection) => void;
  onOpenGuide?: () => void;
  onToggleUnlock: () => void;
  onRequestUnlock: () => void;
  onLogout: () => void;
  onSelectSection: (section: MainSection) => void;
  onToggleExpandProject: (machineId: string, projectId: string) => void;
  onOpenProjectHistory: (machineId: string, projectId: string) => void;
  onCloseProject: () => void;
  onChangeAgentFilter: (agent: string) => void;
  onToggleShowAutomated: () => void;
  onSelectSession: (session: SessionSummary, source: ReturnTarget) => void;
  onBackFromSession: () => void;
  onTogglePin: (session: SessionSummary) => void;
  onDismissError: (session: SessionSummary) => Promise<string | null>;
  onOpenNewSession: (opts?: {
    machineId?: string;
    projectPath?: string;
    agent?: string;
  }) => void;
  onSessionChanged: () => void;
  onSessionRebound: (oldKey: string, next: SessionSummary) => void;
  onSessionRenamed: (sessionKey: string, nextTitle?: string, summary?: SessionSummary) => void;
  onActiveTasksNeedsYouCountChange: (count: number) => void;
  onCoworkersNeedsBossCountChange: (machineId: string, count: number) => void;
}

const defaultSetCoworkersMobileImmersive = (v: boolean) => {
  useNavigationStore.getState().setCoworkersMobileImmersive(v);
};

const defaultDismissBannerErr = () => {
  useUiModalStore.getState().setBannerErr("");
};

function botProjectBaseName(rawPath: string): string {
  const trimmed = rawPath.replace(/[/\\]+$/, "");
  if (!trimmed) return "Bot Task";
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || "Bot Task";
}

export function MobileAppShell({
  client,
  vault,
  machines: machinesProp,
  activeMachine,
  activeMachineId,
  focusedMachine,
  allSessions,
  machineSessions,
  pinnedSessions,
  unreadByMachine,
  actionableCount,
  tasksNeedsYouByMachine: tasksNeedsYouByMachineProp,
  activeTasksNeedsYouCount,
  coworkersNeedsBossByMachine: coworkersNeedsBossByMachineProp,
  activeCoworkersNeedsBossCount,
  activeMachineSharedWorkrooms,
  activeMachineSharedWorkroomsSyncGen,
  fetchWorkroomsShared,
  nav: navProp,
  syncedActiveSession,
  fallbackActiveSession: fallbackActiveSessionProp,
  mountedMobileSections: mountedMobileSectionsProp,
  mobileKeepAliveSessionKeys: mobileKeepAliveSessionKeysProp,
  mobileKeepAliveSnapshots: mobileKeepAliveSnapshotsProp,
  coworkersMobileImmersive: coworkersMobileImmersiveProp,
  onCoworkersMobileImmersiveChange: onCoworkersMobileImmersiveChangeProp,
  mainScrollRef,
  unlocked: unlockedProp,
  isDesktopLocal: isDesktopLocalProp,
  bannerErr: bannerErrProp,
  onDismissBannerErr: onDismissBannerErrProp,
  skillsNeedsUpdate,
  releaseUpdateAvailable: releaseUpdateAvailableProp,
  syncGeneration: syncGenerationProp,
  onSelectMachine,
  onToggleMode,
  onOpenAddMachine,
  onRemovePeer,
  onOpenSettings,
  onOpenGuide,
  onToggleUnlock,
  onRequestUnlock,
  onLogout,
  onSelectSection,
  onToggleExpandProject,
  onOpenProjectHistory,
  onCloseProject,
  onChangeAgentFilter,
  onToggleShowAutomated,
  onSelectSession,
  onBackFromSession,
  onTogglePin,
  onDismissError,
  onOpenNewSession,
  onSessionChanged,
  onSessionRebound,
  onSessionRenamed,
  onActiveTasksNeedsYouCountChange,
  onCoworkersNeedsBossCountChange,
}: MobileAppShellProps) {
  const storeMachines = useFleetStore((s) => s.machines);
  const storeSyncGeneration = useFleetStore((s) => s.syncGeneration);
  const storeReleaseUpdateAvailable = useFleetStore((s) => s.releaseUpdateAvailable);
  const storeUnlocked = useAuthVaultStore((s) => s.unlocked);
  const storeIsDesktopLocal = useAuthVaultStore((s) => s.authMeta?.auth_mode === "desktop_local");
  const storeNav = useNavigationStore((s) => s.nav);
  const storeFallbackActiveSession = useNavigationStore((s) => s.fallbackActiveSession);
  const storeMountedMobileSections = useNavigationStore((s) => s.mountedMobileSections);
  const storeMobileKeepAliveSessionKeys = useNavigationStore((s) => s.mobileKeepAliveSessionKeys);
  const storeMobileKeepAliveSnapshots = useNavigationStore((s) => s.mobileKeepAliveSnapshots);
  const storeCoworkersMobileImmersive = useNavigationStore((s) => s.coworkersMobileImmersive);
  const storeTasksNeedsYouByMachine = useNotificationsStore((s) => s.tasksNeedsYouByMachine);
  const storeCoworkersNeedsBossByMachine = useNotificationsStore(
    (s) => s.coworkersNeedsBossByMachine
  );
  const storeBannerErr = useUiModalStore((s) => s.bannerErr);

  const machines = machinesProp ?? storeMachines;
  const tasksNeedsYouByMachine = tasksNeedsYouByMachineProp ?? storeTasksNeedsYouByMachine;
  const coworkersNeedsBossByMachine =
    coworkersNeedsBossByMachineProp ?? storeCoworkersNeedsBossByMachine;
  const nav = navProp ?? storeNav;
  const fallbackActiveSession =
    fallbackActiveSessionProp !== undefined ? fallbackActiveSessionProp : storeFallbackActiveSession;
  const mountedMobileSections = mountedMobileSectionsProp ?? storeMountedMobileSections;
  const mobileKeepAliveSessionKeys =
    mobileKeepAliveSessionKeysProp ?? storeMobileKeepAliveSessionKeys;
  const mobileKeepAliveSnapshots = mobileKeepAliveSnapshotsProp ?? storeMobileKeepAliveSnapshots;
  const coworkersMobileImmersive = coworkersMobileImmersiveProp ?? storeCoworkersMobileImmersive;
  const onCoworkersMobileImmersiveChange =
    onCoworkersMobileImmersiveChangeProp ?? defaultSetCoworkersMobileImmersive;
  const unlocked = unlockedProp ?? storeUnlocked;
  const isDesktopLocal = isDesktopLocalProp ?? storeIsDesktopLocal;
  const bannerErr = bannerErrProp ?? storeBannerErr;
  const onDismissBannerErr = onDismissBannerErrProp ?? defaultDismissBannerErr;
  const releaseUpdateAvailable = releaseUpdateAvailableProp ?? storeReleaseUpdateAvailable;
  const syncGeneration = syncGenerationProp ?? storeSyncGeneration;
  const { t, locale, setLocale } = useTranslation();
  const mountedRef = useRef(true);
  const onboardingQrAbortRef = useRef<AbortController | null>(null);
  const onboardingQrBusyRef = useRef(false);
  const [onboardingQrScanning, setOnboardingQrScanning] = useState(false);
  const [onboardingQrProgress, setOnboardingQrProgress] = useState<QrPairProgress | null>(null);
  const [onboardingQrErr, setOnboardingQrErr] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onboardingQrAbortRef.current?.abort();
      onboardingQrAbortRef.current = null;
      onboardingQrBusyRef.current = false;
    };
  }, []);

  const onlineCount = machines.filter((m) => m.online).length;
  const nativeMobile = isNativeMobileApp();
  const nativeQrAvailable = hasNativeQRScan();
  const showZeroMachineOnboarding =
    isDesktopLocal && machines.length === 0 && !syncedActiveSession;
  const hideMobileChrome =
    Boolean(syncedActiveSession) || (nav.section === "coworkers" && coworkersMobileImmersive);

  const handleOnboardingScanQr = async () => {
    if (!nativeQrAvailable) {
      onOpenAddMachine();
      return;
    }
    if (onboardingQrBusyRef.current) return;
    onboardingQrBusyRef.current = true;
    setOnboardingQrErr("");
    setOnboardingQrScanning(true);
    let controller: AbortController | null = null;
    try {
      const scanned = await requestNativeQRScan();
      if (mountedRef.current) {
        setOnboardingQrScanning(false);
      }
      if (!mountedRef.current || !scanned) return;

      controller = new AbortController();
      onboardingQrAbortRef.current = controller;
      const result = await pairPeerFromQrUri(client, scanned, {
        signal: controller.signal,
        onAttempt: (progress) => {
          if (mountedRef.current) {
            setOnboardingQrProgress(progress);
          }
        },
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      onSelectMachine(result.peer.machine_id);
      const refreshed = await client.listMachines().catch(() => null);
      if (mountedRef.current && Array.isArray(refreshed)) {
        useFleetStore.getState().setMachines(refreshed);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (mountedRef.current) {
        if (err instanceof QrPairingError) {
          setOnboardingQrErr(
            err.kind === "pubkey_mismatch"
              ? t("desktopDevices.qrPubKeyMismatch")
              : t("desktopDevices.qrInvalidUri", { reason: err.message })
          );
        } else {
          setOnboardingQrErr(
            err instanceof Error && err.message.trim()
              ? err.message
              : t("desktopDevices.errGeneric")
          );
        }
      }
    } finally {
      if (controller && onboardingQrAbortRef.current === controller) {
        onboardingQrAbortRef.current = null;
      }
      onboardingQrBusyRef.current = false;
      if (mountedRef.current) {
        setOnboardingQrScanning(false);
        setOnboardingQrProgress(null);
      }
    }
  };

  return (
    <div
      data-native-mobile={nativeMobile ? "true" : undefined}
      className="h-dvh flex flex-col bg-canvas text-fg overflow-hidden"
    >
      {!hideMobileChrome && (
        <header
          data-testid="mobile-global-header"
          className="shrink-0 border-b border-line bg-surface/95 backdrop-blur-md pt-[env(safe-area-inset-top)] z-30 shadow-2xs"
        >
          <div className="h-[47px] px-2.5 sm:px-3 flex items-center justify-between gap-1.5 sm:gap-2">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 shrink-0">
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${
                  onlineCount > 0 ? "bg-success-solid" : "bg-fg-faint"
                }`}
              />
              <span className="text-[13px] font-semibold tracking-tight text-fg">Hydra</span>
            </div>
            <span className="h-4 w-px bg-line shrink-0" aria-hidden="true" />
            <GlobalMachineSelector
              machines={machines}
              activeMachine={activeMachine}
              unreadByMachine={unreadByMachine}
              tasksNeedsYouByMachine={tasksNeedsYouByMachine}
              coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
              onSelectMachine={onSelectMachine}
              onToggleMode={onToggleMode}
              onOpenAddMachine={onOpenAddMachine}
              onRemovePeer={onRemovePeer}
              onOpenSettings={() => onOpenSettings()}
              isDesktopLocal={isDesktopLocal}
              skillsNeedsUpdate={skillsNeedsUpdate}
              releaseUpdateAvailable={releaseUpdateAvailable}
              compact
            />
          </div>
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {onOpenGuide && (
              <button
                type="button"
                data-testid="mobile-header-guide-btn"
                data-tour="hub-mobile-guide-btn"
                onClick={onOpenGuide}
                aria-label={t("guide.headerButtonAria")}
                title={t("guide.headerButton")}
                className="h-7 w-7 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
              >
                <BookOpen className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              data-testid="mobile-header-locale-toggle"
              onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}
              aria-label={t("locale.toggleAria")}
              title={t("locale.switchTo", {
                lang: locale === "en" ? "简体中文" : "English",
              })}
              className="h-7 sm:h-8 inline-flex items-center justify-center gap-1 rounded-lg border border-line px-1.5 sm:px-2 text-[11px] font-medium text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <Languages className="h-3.5 w-3.5" />
              <span>{locale === "en" ? "EN" : "中"}</span>
            </button>
            {!isDesktopLocal && (
              <>
                <button
                  type="button"
                  onClick={onToggleUnlock}
                  aria-label={unlocked ? t("nav.signingKeyUnlocked") : t("nav.unlockSigningKey")}
                  title={unlocked ? t("nav.signingKeyUnlocked") : t("nav.unlockSigningKey")}
                  className={`h-7 sm:h-8 inline-flex items-center justify-center gap-1 rounded-lg border px-1.5 sm:px-2.5 text-[11px] font-medium transition ${
                    unlocked
                      ? "border-success-line bg-success-subtle text-success"
                      : "border-warning-line bg-warning-subtle text-warning"
                  }`}
                >
                  {unlocked ? (
                    <KeyRound className="h-3.5 w-3.5" />
                  ) : (
                    <Lock className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {unlocked ? t("nav.unlocked") : t("nav.unlock")}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={onLogout}
                  aria-label={t("nav.logout")}
                  className="h-7 w-7 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition"
                >
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
          </div>
        </header>
      )}

      {bannerErr && (
        <div role="alert" className="shrink-0 px-3 pt-2.5">
          <div className="max-w-3xl mx-auto rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-center justify-between gap-2">
            <span className="font-mono break-all">{bannerErr}</span>
            <button
              type="button"
              onClick={onDismissBannerErr}
              className="text-[11px] text-danger hover:text-fg shrink-0 transition"
            >
              {t("common.dismiss")}
            </button>
          </div>
        </div>
      )}

      {/* Mobile Keep-Alive Main Sections (rendered before foreground overlays so active foreground matches DOM order) */}
      <main
        ref={mainScrollRef}
        aria-hidden={Boolean(syncedActiveSession) || undefined}
        className={
          syncedActiveSession ? "hidden" : "flex-1 min-h-0 flex flex-col overflow-hidden"
        }
      >
        {showZeroMachineOnboarding ? (
          <div className="flex-1 min-h-0 overflow-y-auto px-4 py-8 flex items-center justify-center">
            <section
              data-testid="mobile-zero-machine-onboarding"
              aria-label={t("desktopDevices.mobileOnboardingTitle")}
              className="w-full max-w-sm rounded-2xl border border-line bg-surface p-5 shadow-sm space-y-4 text-center"
            >
              <div className="mx-auto h-12 w-12 rounded-2xl border border-accent-line/50 bg-accent-subtle text-accent-text flex items-center justify-center">
                <Laptop className="h-6 w-6" aria-hidden="true" />
              </div>
              <div className="space-y-1.5">
                <h1 className="text-base font-semibold tracking-tight text-fg">
                  {t("desktopDevices.mobileOnboardingTitle")}
                </h1>
                <p className="text-xs text-fg-muted leading-relaxed">
                  {t("desktopDevices.mobileOnboardingDesc")}
                </p>
              </div>

              {onboardingQrProgress && (
                <div
                  data-testid="mobile-onboarding-qr-status"
                  className="rounded-xl border border-accent-line/50 bg-accent-subtle px-3 py-2 text-xs text-accent-text flex items-center justify-center gap-2 text-left"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                  <span className="break-all">
                    {t("desktopDevices.qrPairingAttempt", {
                      name:
                        onboardingQrProgress.peerName ||
                        t("desktopDevices.qrPairingFallbackName"),
                      address: onboardingQrProgress.address,
                      index: String(onboardingQrProgress.index),
                      total: String(onboardingQrProgress.total),
                    })}
                  </span>
                </div>
              )}

              {onboardingQrErr && (
                <div
                  role="alert"
                  data-testid="mobile-onboarding-qr-error"
                  className="rounded-xl border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2 text-left"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="break-words">{onboardingQrErr}</span>
                </div>
              )}

              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  data-testid="mobile-onboarding-scan-qr-btn"
                  disabled={onboardingQrScanning || onboardingQrProgress !== null}
                  onClick={() => void handleOnboardingScanQr()}
                  className="w-full h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 px-4 text-xs font-semibold text-accent-fg shadow-xs transition"
                >
                  {onboardingQrScanning || onboardingQrProgress !== null ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <QrCode className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {onboardingQrScanning
                      ? t("desktopDevices.qrScanning")
                      : t("desktopDevices.mobileOnboardingScanQr")}
                  </span>
                </button>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="mobile-onboarding-manual-btn"
                    disabled={onboardingQrScanning || onboardingQrProgress !== null}
                    onClick={() => {
                      useUiModalStore.getState().setAddDeviceInitialTab("manual");
                      onOpenAddMachine();
                    }}
                    className="h-10 inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-canvas hover:bg-hover disabled:opacity-50 px-3 text-xs font-medium text-fg transition"
                  >
                    <KeyRound className="h-3.5 w-3.5 text-fg-secondary shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("desktopDevices.mobileOnboardingManual")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="mobile-onboarding-discover-btn"
                    disabled={onboardingQrScanning || onboardingQrProgress !== null}
                    onClick={() => {
                      useUiModalStore.getState().setAddDeviceInitialTab("discover");
                      onOpenAddMachine();
                    }}
                    className="h-10 inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-canvas hover:bg-hover disabled:opacity-50 px-3 text-xs font-medium text-fg transition"
                  >
                    <Radar className="h-3.5 w-3.5 text-fg-secondary shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("desktopDevices.mobileOnboardingDiscover")}</span>
                  </button>
                </div>
              </div>
            </section>
          </div>
        ) : (
          <>
        {mountedMobileSections.includes("inbox") && (
          <div
            aria-hidden={Boolean(syncedActiveSession) || nav.section !== "inbox" || undefined}
            className={
              !syncedActiveSession && nav.section === "inbox"
                ? "flex-1 min-h-0 overflow-y-auto"
                : "hidden"
            }
          >
            <TabVisibilityContext.Provider value={!syncedActiveSession && nav.section === "inbox"}>
              <InboxView
                machines={machines}
                sessions={machineSessions}
                activeSessionKey={nav.activeSessionKey}
                onSelectSession={(s) => onSelectSession(s, "inbox")}
                onTogglePin={onTogglePin}
                onDismissError={onDismissError}
              />
            </TabVisibilityContext.Provider>
          </div>
        )}

        {mountedMobileSections.includes("tasks") && (
          <div
            aria-hidden={Boolean(syncedActiveSession) || nav.section !== "tasks" || undefined}
            className={
              !syncedActiveSession && nav.section === "tasks"
                ? "flex-1 min-h-0 flex flex-col overflow-hidden"
                : "hidden"
            }
          >
            <TabVisibilityContext.Provider value={!syncedActiveSession && nav.section === "tasks"}>
              <React.Suspense
                fallback={
                  <div className="h-full flex items-center justify-center text-xs text-fg-muted">
                    {t("common.loading")}
                  </div>
                }
              >
                <LazyTasksView
                  key={activeMachineId ?? "none"}
                  client={client}
                  vault={vault}
                  machines={machines}
                  selectedMachineId={activeMachineId}
                  syncGeneration={syncGeneration}
                  onRequestUnlock={onRequestUnlock}
                  onNeedsYouCountChange={onActiveTasksNeedsYouCountChange}
                  onOpenMachineSettings={() => onOpenSettings("machine_skills")}
                  skillsNeedsUpdate={skillsNeedsUpdate}
                  onOpenBotSession={(opts) => {
                    const sKey = `${opts.machineId}:${opts.agentType}:${opts.sessionId}`;
                    const existing = allSessions.find((s) => sessionCompositeKey(s) === sKey);
                    const target: SessionSummary = existing ?? {
                      machine_id: opts.machineId,
                      agent_type: opts.agentType,
                      project_id: opts.projectPath || "bot-task",
                      project_name: botProjectBaseName(opts.projectPath),
                      project_path: opts.projectPath,
                      is_git_repo: true,
                      session_id: opts.sessionId,
                      title: opts.title,
                      status: opts.status ?? "idle",
                      control_mode: "managed",
                      is_automated: true,
                      is_bot: true,
                      last_content_seq: 0,
                      last_read_seq: 0,
                      has_unread: false,
                      watched: false,
                      last_completed_at: Math.floor(Date.now() / 1000),
                    };
                    onSelectSession(target, "tasks");
                  }}
                />
              </React.Suspense>
            </TabVisibilityContext.Provider>
          </div>
        )}

        {mountedMobileSections.includes("coworkers") && (
          <div
            aria-hidden={Boolean(syncedActiveSession) || nav.section !== "coworkers" || undefined}
            className={
              !syncedActiveSession && nav.section === "coworkers"
                ? "flex-1 min-h-0 flex flex-col overflow-hidden"
                : "hidden"
            }
          >
            <TabVisibilityContext.Provider
              value={!syncedActiveSession && nav.section === "coworkers"}
            >
              <React.Suspense
                fallback={
                  <div className="h-full flex items-center justify-center text-xs text-fg-muted">
                    {t("common.loading")}
                  </div>
                }
              >
                <LazyCoworkersView
                  key={activeMachineId ?? "none"}
                  client={client}
                  vault={vault}
                  machines={machines}
                  selectedMachineId={activeMachineId}
                  onRequestUnlock={onRequestUnlock}
                  onNeedsBossCountChange={onCoworkersNeedsBossCountChange}
                  onMobileImmersiveChange={onCoworkersMobileImmersiveChange}
                  syncGeneration={syncGeneration}
                  sharedWorkrooms={activeMachineSharedWorkrooms}
                  sharedWorkroomsSyncGeneration={activeMachineSharedWorkroomsSyncGen}
                  fetchWorkroomsShared={fetchWorkroomsShared}
                />
              </React.Suspense>
            </TabVisibilityContext.Provider>
          </div>
        )}

        {mountedMobileSections.includes("workspace") && (
          <div
            aria-hidden={Boolean(syncedActiveSession) || nav.section !== "workspace" || undefined}
            className={
              !syncedActiveSession && nav.section === "workspace"
                ? "flex-1 min-h-0 flex flex-col overflow-hidden"
                : "hidden"
            }
          >
            <TabVisibilityContext.Provider
              value={!syncedActiveSession && nav.section === "workspace"}
            >
              <div
                aria-hidden={Boolean(nav.focusedProject) || undefined}
                className={nav.focusedProject ? "hidden" : "flex-1 min-h-0 overflow-y-auto"}
              >
                <WorkspaceView
                  machines={machines}
                  sessions={machineSessions}
                  selectedMachineId={activeMachineId}
                  expandedProjectIds={nav.expandedProjectIds}
                  activeSessionKey={nav.activeSessionKey}
                  onToggleExpandProject={onToggleExpandProject}
                  onOpenProjectHistory={onOpenProjectHistory}
                  onSelectSession={(s) => onSelectSession(s, "workspace")}
                  onTogglePin={onTogglePin}
                  onOpenAddMachine={onOpenAddMachine}
                  onOpenNewSession={onOpenNewSession}
                />
              </div>
              {nav.focusedProject && (
                <div className="flex-1 min-h-0 overflow-y-auto">
                  <ProjectDetailView
                    machine={focusedMachine}
                    sessions={allSessions}
                    machineId={nav.focusedProject.machineId}
                    projectId={nav.focusedProject.projectId}
                    agentFilter={nav.agentFilter}
                    showAutomated={nav.showAutomated}
                    activeSessionKey={nav.activeSessionKey}
                    onBack={onCloseProject}
                    onChangeAgentFilter={onChangeAgentFilter}
                    onToggleShowAutomated={onToggleShowAutomated}
                    onSelectSession={(s) => onSelectSession(s, "project")}
                    onTogglePin={onTogglePin}
                    onOpenNewSession={onOpenNewSession}
                  />
                </div>
              )}
            </TabVisibilityContext.Provider>
          </div>
        )}
          </>
        )}
      </main>

      {/* Mobile Keep-Alive Standalone Sessions (LRU cap = 2; rendered AFTER main sections so active foreground matches DOM order) */}
      {mobileKeepAliveSessionKeys.map((sKey) => {
        const liveSession =
          allSessions.find((s) => sessionCompositeKey(s) === sKey) ??
          (fallbackActiveSession && sessionCompositeKey(fallbackActiveSession) === sKey
            ? fallbackActiveSession
            : undefined) ??
          mobileKeepAliveSnapshots[sKey];
        if (!liveSession) return null;
        const isVisibleSession =
          Boolean(syncedActiveSession) && sessionCompositeKey(syncedActiveSession!) === sKey;
        return (
          <div
            key={sKey}
            aria-hidden={!isVisibleSession || undefined}
            className={
              isVisibleSession ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"
            }
          >
            <TabVisibilityContext.Provider value={isVisibleSession}>
              <SessionChatView
                client={client}
                vault={vault}
                session={liveSession}
                machine={machines.find((m) => m.machine_id === liveSession.machine_id) ?? null}
                pinnedSessions={pinnedSessions}
                onBack={onBackFromSession}
                onSelectSession={(s) => onSelectSession(s, nav.returnTo)}
                onTogglePin={onTogglePin}
                onDismissError={onDismissError}
                onRequestUnlock={onRequestUnlock}
                onSessionChanged={onSessionChanged}
                onSessionRebound={onSessionRebound}
                onOpenNewSession={onOpenNewSession}
                onSessionRenamed={(_key, nextTitle, summary) =>
                  onSessionRenamed(sKey, nextTitle, summary)
                }
                syncGeneration={syncGeneration}
              />
            </TabVisibilityContext.Provider>
          </div>
        );
      })}

      {!hideMobileChrome && (
        <nav
          data-testid="mobile-bottom-nav"
          aria-label={t("nav.primary")}
          className="shrink-0 relative z-30 border-t border-line bg-surface/95 backdrop-blur-md safe-nav-pb pb-[max(0.5rem,env(safe-area-inset-bottom))]"
        >
          <div className="grid grid-cols-4 gap-1 px-2 pt-1.5">
            <button
              type="button"
              data-testid="mobile-nav-inbox"
              data-tour="hub-mobile-nav-inbox"
              onClick={() => onSelectSection("inbox")}
              className={`h-11 flex flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] transition ${
                nav.section === "inbox"
                  ? "bg-accent-subtle text-accent-text font-semibold"
                  : "text-fg-muted font-medium hover:text-fg"
              }`}
            >
              <span className="relative">
                <InboxIcon className="h-4 w-4" />
                {actionableCount > 0 && (
                  <span className="absolute -top-1.5 -right-3 min-w-[16px] h-4 rounded-full bg-success-solid px-1 text-[9.5px] font-bold text-fg dark:text-canvas flex items-center justify-center tabular-nums">
                    {actionableCount > 99 ? "99+" : actionableCount}
                  </span>
                )}
              </span>
              <span>{t("nav.inbox")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-nav-workspace"
              data-tour="hub-mobile-nav-workspace"
              onClick={() => onSelectSection("workspace")}
              className={`h-11 flex flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] transition ${
                nav.section === "workspace"
                  ? "bg-accent-subtle text-accent-text font-semibold"
                  : "text-fg-muted font-medium hover:text-fg"
              }`}
            >
              <FolderKanban className="h-4 w-4" />
              <span>{t("nav.workspace")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-nav-tasks"
              data-tour="hub-mobile-nav-tasks"
              onClick={() => onSelectSection("tasks")}
              className={`h-11 flex flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] transition ${
                nav.section === "tasks"
                  ? "bg-accent-subtle text-accent-text font-semibold"
                  : "text-fg-muted font-medium hover:text-fg"
              }`}
            >
              <span className="relative">
                <Workflow className="h-4 w-4" />
                {activeTasksNeedsYouCount > 0 && (
                  <span className="absolute -top-1.5 -right-3 min-w-[16px] h-4 rounded-full bg-warning-solid px-1 text-[9.5px] font-bold text-fg dark:text-canvas flex items-center justify-center tabular-nums">
                    {activeTasksNeedsYouCount > 99 ? "99+" : activeTasksNeedsYouCount}
                  </span>
                )}
              </span>
              <span>{t("nav.workflow")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-nav-coworkers"
              data-tour="hub-mobile-nav-coworkers"
              onClick={() => onSelectSection("coworkers")}
              className={`h-11 flex flex-col items-center justify-center gap-0.5 rounded-xl text-[11px] transition ${
                nav.section === "coworkers"
                  ? "bg-accent-subtle text-accent-text font-semibold"
                  : "text-fg-muted font-medium hover:text-fg"
              }`}
            >
              <span className="relative">
                <Users className="h-4 w-4" />
                {activeCoworkersNeedsBossCount > 0 && (
                  <span className="absolute -top-1.5 -right-3 min-w-[16px] h-4 rounded-full bg-warning-solid px-1 text-[9.5px] font-bold text-fg dark:text-canvas flex items-center justify-center tabular-nums">
                    {activeCoworkersNeedsBossCount > 99 ? "99+" : activeCoworkersNeedsBossCount}
                  </span>
                )}
              </span>
              <span>{t("nav.coworkers")}</span>
            </button>
          </div>
        </nav>
      )}
    </div>
  );
}
