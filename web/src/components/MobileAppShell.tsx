import React from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
} from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";
import { isNativeMobileApp } from "../utils/mobileBridge.js";
import type { SettingsSection } from "./SettingsModal.js";
import { TabVisibilityContext } from "../workbench/tabVisibilityContext.js";
import { SessionChatView } from "../views/SessionChatView.js";
import { sessionCompositeKey } from "../views/sorting.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useNavigationStore } from "../stores/navigationStore.js";
import { useNotificationsStore } from "../stores/notificationsStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import type { MainSection, ReturnTarget, WorkspaceNavState } from "../views/workspaceState.js";
import { MobileZeroMachineOnboarding } from "./mobile/MobileZeroMachineOnboarding.js";
import { MobileBottomNav, MobileGlobalHeader } from "./mobile/MobileShellChrome.js";
import { MobileKeepAliveSections } from "./mobile/MobileKeepAliveSections.js";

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
  const { t } = useTranslation();

  const onlineCount = machines.filter((m) => m.online).length;
  const nativeMobile = isNativeMobileApp();
  const showZeroMachineOnboarding =
    isDesktopLocal && machines.length === 0 && !syncedActiveSession;
  const hideMobileChrome =
    Boolean(syncedActiveSession) || (nav.section === "coworkers" && coworkersMobileImmersive);

  return (
    <div
      data-native-mobile={nativeMobile ? "true" : undefined}
      className="h-dvh flex flex-col bg-canvas text-fg overflow-hidden"
    >
      {!hideMobileChrome && (
        <MobileGlobalHeader
          onlineCount={onlineCount}
          machines={machines}
          activeMachine={activeMachine}
          unreadByMachine={unreadByMachine}
          tasksNeedsYouByMachine={tasksNeedsYouByMachine}
          coworkersNeedsBossByMachine={coworkersNeedsBossByMachine}
          isDesktopLocal={isDesktopLocal}
          unlocked={unlocked}
          skillsNeedsUpdate={skillsNeedsUpdate}
          releaseUpdateAvailable={releaseUpdateAvailable}
          onSelectMachine={onSelectMachine}
          onToggleMode={onToggleMode}
          onOpenAddMachine={onOpenAddMachine}
          onRemovePeer={onRemovePeer}
          onOpenSettings={onOpenSettings}
          onOpenGuide={onOpenGuide}
          onToggleUnlock={onToggleUnlock}
          onLogout={onLogout}
        />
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
          <MobileZeroMachineOnboarding
            client={client}
            onSelectMachine={onSelectMachine}
            onOpenAddMachine={onOpenAddMachine}
          />
        ) : (
          <MobileKeepAliveSections
            client={client}
            vault={vault}
            machines={machines}
            activeMachineId={activeMachineId}
            focusedMachine={focusedMachine}
            allSessions={allSessions}
            machineSessions={machineSessions}
            activeMachineSharedWorkrooms={activeMachineSharedWorkrooms}
            activeMachineSharedWorkroomsSyncGen={activeMachineSharedWorkroomsSyncGen}
            fetchWorkroomsShared={fetchWorkroomsShared}
            nav={nav}
            syncedActiveSession={syncedActiveSession}
            mountedMobileSections={mountedMobileSections}
            skillsNeedsUpdate={skillsNeedsUpdate}
            syncGeneration={syncGeneration}
            onOpenAddMachine={onOpenAddMachine}
            onOpenSettings={onOpenSettings}
            onRequestUnlock={onRequestUnlock}
            onToggleExpandProject={onToggleExpandProject}
            onOpenProjectHistory={onOpenProjectHistory}
            onCloseProject={onCloseProject}
            onChangeAgentFilter={onChangeAgentFilter}
            onToggleShowAutomated={onToggleShowAutomated}
            onSelectSession={onSelectSession}
            onTogglePin={onTogglePin}
            onDismissError={onDismissError}
            onOpenNewSession={onOpenNewSession}
            onActiveTasksNeedsYouCountChange={onActiveTasksNeedsYouCountChange}
            onCoworkersNeedsBossCountChange={onCoworkersNeedsBossCountChange}
            onCoworkersMobileImmersiveChange={onCoworkersMobileImmersiveChange}
          />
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
        <MobileBottomNav
          section={nav.section}
          actionableCount={actionableCount}
          activeTasksNeedsYouCount={activeTasksNeedsYouCount}
          activeCoworkersNeedsBossCount={activeCoworkersNeedsBossCount}
          onSelectSection={onSelectSection}
        />
      )}
    </div>
  );
}
