import React, { useCallback, useEffect, useState } from "react";
import {
  ArrowUpCircle,
  Bell,
  ChevronRight,
  KeyRound,
  Palette,
  QrCode,
  Server,
  Settings,
  Smartphone,
  X,
} from "lucide-react";
import type {
  HydraClient,
  FleetUpdateSnapshot,
  ListCLIAccountsResponse,
  MachineInfo,
  MachineSkillsStatusResponse,
  NetworkAccelConfigView,
  SessionSummary,
  SystemUpdatesResponse,
  WriteSigner,
} from "@hydra/protocol";
import { AppearanceSection } from "./AppearanceSection.js";
import { NotificationsSettingsSection } from "./settings/NotificationsSettingsSection.js";
import {
  SettingsMachineSwitcher,
  resolveSettingsMachineScopedProps,
} from "./settings/SettingsMachineSwitcher.js";
import {
  MachineSkillsSection,
  type MachineSkillsSubTab,
} from "./MachineSkillsSection.js";
import { MobileTailscaleSection } from "./MobileTailscaleSection.js";
import { SystemUpdatesSection, type UpdateTab } from "./SystemUpdatesSection.js";
import {
  AccountsSettingsSection,
  type AccountsSubTab,
} from "./accounts/AccountsSettingsSection.js";
import { MobileTopBar } from "./mobile/MobileTopBar.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";
import { useIsCompactMobile } from "./mobile/useIsMobile.js";
import { useTranslation } from "../i18n/index.js";
import { getNotificationRuntimeShell } from "../utils/browserNotifications.js";

import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useUiModalStore, type SettingsSection } from "../stores/uiModalStore.js";

export type { SettingsSection };

export interface SettingsModalProps {
  client?: HydraClient;
  vault?: WriteSigner;
  machines?: MachineInfo[];
  activeMachine: MachineInfo | null;
  sessions: SessionSummary[];
  initialSection?: SettingsSection;
  initialMobileView?: "index" | "detail";
  forceMobile?: boolean;
  initialMachineSubTab?: MachineSkillsSubTab;
  initialAccountsSubtab?: AccountsSubTab;
  skillsNeedsUpdate?: boolean;
  releaseUpdateAvailable?: boolean;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onRequestUnlock: () => void;
  onSkillsStatusUpdated?: (machineId: string, status: MachineSkillsStatusResponse) => void;
  onMachineRevoked?: (machineId: string) => void;
  onReleaseStatusChange?: (available: boolean, resp?: SystemUpdatesResponse) => void;
  onFleetUpdated?: () => void;
  onClose: () => void;
  initialSkillsStatus?: MachineSkillsStatusResponse | null;
  initialMachineNetworkConfig?: NetworkAccelConfigView | null;
  initialReleaseData?: SystemUpdatesResponse | null;
  initialDevData?: SystemUpdatesResponse | null;
  initialUpdatesTab?: UpdateTab;
  initialRollout?: FleetUpdateSnapshot | null;
  initialHubNetworkConfig?: NetworkAccelConfigView | null;
  initialMachineNetworkConfigs?: Record<string, NetworkAccelConfigView>;
  initialAccountsData?: ListCLIAccountsResponse | null;
  mobileHubOriginOverride?: string;
  isDesktopLocal?: boolean;
  localPeerAvailable?: boolean;
}

export function SettingsModal({
  client: clientProp,
  vault: vaultProp,
  machines: machinesProp,
  activeMachine,
  sessions,
  initialSection: initialSectionProp,
  initialMobileView,
  forceMobile,
  initialMachineSubTab,
  initialAccountsSubtab = "oauth",
  skillsNeedsUpdate = false,
  releaseUpdateAvailable: releaseUpdateAvailableProp,
  onToggleMode,
  onRequestUnlock,
  onSkillsStatusUpdated,
  onMachineRevoked,
  onReleaseStatusChange,
  onFleetUpdated,
  onClose,
  initialSkillsStatus = null,
  initialMachineNetworkConfig = null,
  initialReleaseData = null,
  initialDevData = null,
  initialUpdatesTab = "release",
  initialRollout = null,
  initialHubNetworkConfig = null,
  initialMachineNetworkConfigs,
  initialAccountsData = null,
  mobileHubOriginOverride,
  isDesktopLocal: isDesktopLocalProp,
  localPeerAvailable: localPeerAvailableProp,
}: SettingsModalProps) {
  const storeClient = useAuthVaultStore((s) => s.client);
  const storeVault = useAuthVaultStore((s) => s.vault);
  const storeIsDesktopLocal = useAuthVaultStore((s) => s.authMeta?.auth_mode === "desktop_local");
  const storeLocalPeerAvailable = useAuthVaultStore((s) =>
    s.authMeta ? s.authMeta.has_local_agent !== false : true
  );
  const storeMachines = useFleetStore((s) => s.machines);
  const storeReleaseUpdateAvailable = useFleetStore((s) => s.releaseUpdateAvailable);
  const client = clientProp ?? storeClient;
  const vault = vaultProp ?? storeVault;
  const isDesktopLocal = isDesktopLocalProp ?? storeIsDesktopLocal;
  const localPeerAvailable = localPeerAvailableProp ?? storeLocalPeerAvailable;
  const showPairPhoneQr = isDesktopLocal && localPeerAvailable;
  const machines = machinesProp ?? storeMachines;
  const releaseUpdateAvailable = releaseUpdateAvailableProp ?? storeReleaseUpdateAvailable;
  const { t } = useTranslation();
  const requestedInitialSection: SettingsSection = initialSectionProp ?? "machine_skills";
  const initialSection: SettingsSection =
    isDesktopLocal && requestedInitialSection === "mobile_tailscale"
      ? "machine_skills"
      : requestedInitialSection;
  const detectedCompactMobile = useIsCompactMobile();
  const isMobile = forceMobile ?? detectedCompactMobile;
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [mobileView, setMobileView] = useState<"index" | "detail">(() => {
    if (!isMobile) return "detail";
    if (initialMobileView) return initialMobileView;
    return initialSectionProp ? "detail" : "index";
  });
  const [machineSubTab, setMachineSubTab] = useState<MachineSkillsSubTab | undefined>(
    initialMachineSubTab
  );
  const [accountsSubtab, setAccountsSubtab] = useState<AccountsSubTab>(initialAccountsSubtab);
  const [selectedMachineId, setSelectedMachineId] = useState<string | null>(
    () =>
      activeMachine?.machine_id ??
      machines.find((m) => m.online)?.machine_id ??
      machines[0]?.machine_id ??
      null
  );
  const [skillsNeedsUpdateByMachine, setSkillsNeedsUpdateByMachine] = useState<
    Record<string, boolean>
  >(() =>
    activeMachine ? { [activeMachine.machine_id]: skillsNeedsUpdate } : {}
  );

  useEffect(() => {
    if (!activeMachine) return;
    setSkillsNeedsUpdateByMachine((prev) =>
      prev[activeMachine.machine_id] === skillsNeedsUpdate
        ? prev
        : { ...prev, [activeMachine.machine_id]: skillsNeedsUpdate }
    );
  }, [activeMachine, skillsNeedsUpdate]);

  const {
    effectiveMachine,
    sectionKey,
    isUsingParentActiveMachine,
    scopedInitialSkillsStatus,
    scopedInitialMachineNetworkConfig,
    scopedInitialAccountsData,
  } = resolveSettingsMachineScopedProps({
    machines,
    selectedMachineId,
    activeMachine,
    initialSkillsStatus,
    initialMachineNetworkConfig,
    initialAccountsData,
  });

  useEffect(() => {
    const resolvedId = effectiveMachine?.machine_id ?? null;
    if (resolvedId !== selectedMachineId) {
      setSelectedMachineId(resolvedId);
    }
  }, [effectiveMachine?.machine_id, selectedMachineId]);

  const handleSkillsStatusUpdated = useCallback(
    (machineId: string, status: MachineSkillsStatusResponse) => {
      const needsUpdate = status.targets.some(
        (target) => target.status === "outdated" || target.status === "partial"
      );
      setSkillsNeedsUpdateByMachine((prev) =>
        prev[machineId] === needsUpdate ? prev : { ...prev, [machineId]: needsUpdate }
      );
      onSkillsStatusUpdated?.(machineId, status);
    },
    [onSkillsStatusUpdated]
  );

  const isMachineScopedSection =
    section === "machine_skills" ||
    section === "accounts" ||
    section === "system_updates";
  const showMachineSwitcher = machines.length > 0 && isMachineScopedSection;

  const handleOpenAccountsTab = (subtab?: AccountsSubTab) => {
    setAccountsSubtab(subtab ?? "oauth");
    setSection("accounts");
    setMobileView("detail");
  };

  const handleOpenCLIEngines = () => {
    setMachineSubTab("clis");
    setSection("machine_skills");
    setMobileView("detail");
  };

  const handleBackToMobileIndex = useCallback(() => {
    setMobileView("index");
  }, []);

  const handleOpenPairPhoneQr = useCallback(() => {
    onClose();
    useUiModalStore.getState().setPairThisDeviceModalOpen(true);
  }, [onClose]);

  useMobileBackLayer({
    id: "settings-modal:index",
    active: true,
    priority: MOBILE_BACK_PRIORITY.settings_index,
    onBack: onClose,
  });

  useMobileBackLayer({
    id: "settings-modal:detail",
    active: isMobile && mobileView === "detail",
    priority: MOBILE_BACK_PRIORITY.settings_detail,
    onBack: handleBackToMobileIndex,
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const effectiveSkillsNeedsUpdate = effectiveMachine
    ? Boolean(
        skillsNeedsUpdateByMachine[effectiveMachine.machine_id] ??
          (isUsingParentActiveMachine ? skillsNeedsUpdate : false)
      )
    : false;
  const showSkillsDot = Boolean(effectiveSkillsNeedsUpdate && effectiveMachine?.online);
  const isNativeNotifShell = getNotificationRuntimeShell() !== "browser";

  const navItems: Array<{
    id: SettingsSection;
    label: string;
    summary: string;
    icon: React.ReactNode;
    hasDot: boolean;
  }> = [
    {
      id: "appearance",
      label: t("settings.nav.appearance"),
      summary: t("settings.mobileSummary.appearance"),
      icon: <Palette className="h-3.5 w-3.5 shrink-0" />,
      hasDot: false,
    },
    {
      id: "notifications",
      label: isNativeNotifShell
        ? t("settings.nav.notificationsNative")
        : t("settings.nav.notifications"),
      summary: isNativeNotifShell
        ? t("settings.mobileSummary.notificationsNative")
        : t("settings.mobileSummary.notifications"),
      icon: <Bell className="h-3.5 w-3.5 shrink-0" />,
      hasDot: false,
    },
    ...(!isDesktopLocal
      ? [
          {
            id: "mobile_tailscale" as const,
            label: t("settings.nav.mobileTailscale"),
            summary: t("settings.mobileSummary.mobileTailscale"),
            icon: <Smartphone className="h-3.5 w-3.5 shrink-0" />,
            hasDot: false,
          },
        ]
      : []),
    {
      id: "machine_skills",
      label: t("settings.nav.machineSkills"),
      summary: effectiveMachine
        ? `${effectiveMachine.name} · ${t("settings.mobileSummary.machineSkills")}`
        : t("settings.mobileSummary.machineSkills"),
      icon: <Server className="h-3.5 w-3.5 shrink-0" />,
      hasDot: showSkillsDot,
    },
    {
      id: "accounts",
      label: t("settings.nav.accounts"),
      summary: effectiveMachine
        ? `${effectiveMachine.name} · ${t("settings.mobileSummary.accounts")}`
        : t("settings.mobileSummary.accounts"),
      icon: <KeyRound className="h-3.5 w-3.5 shrink-0" />,
      hasDot: false,
    },
    {
      id: "system_updates",
      label: t("settings.nav.systemUpdates"),
      summary: t("settings.mobileSummary.systemUpdates"),
      icon: <ArrowUpCircle className="h-3.5 w-3.5 shrink-0" />,
      hasDot: releaseUpdateAvailable,
    },
  ];

  const activeNavItem = navItems.find((item) => item.id === section) ?? navItems[0]!;

  const sectionSubtitle =
    section === "appearance"
      ? t("settings.subtitle.appearance")
      : section === "notifications"
      ? isNativeNotifShell
        ? t("settings.subtitle.notificationsNative")
        : t("settings.subtitle.notifications")
      : section === "mobile_tailscale"
      ? t("settings.subtitle.mobileTailscale")
      : section === "machine_skills"
      ? effectiveMachine
        ? t("settings.subtitle.machineSkillsNamed", { name: effectiveMachine.name })
        : t("settings.subtitle.machineSkills")
      : section === "accounts"
      ? effectiveMachine
        ? t("settings.subtitle.accountsNamed", { name: effectiveMachine.name })
        : t("settings.subtitle.accounts")
      : t("settings.subtitle.systemUpdates");

  const renderSectionContent = (compactMobileHeader: boolean) => {
    if (section === "appearance") {
      return <AppearanceSection />;
    }
    if (section === "notifications") {
      return <NotificationsSettingsSection compactMobileHeader={compactMobileHeader} />;
    }
    if (section === "mobile_tailscale" && !isDesktopLocal) {
      return <MobileTailscaleSection hubOriginOverride={mobileHubOriginOverride} />;
    }
    if (section === "machine_skills") {
      return (
        <MachineSkillsSection
          key={sectionKey}
          client={client}
          vault={vault}
          machine={effectiveMachine}
          machines={machines}
          onToggleMode={onToggleMode}
          onRequestUnlock={onRequestUnlock}
          onStatusUpdated={handleSkillsStatusUpdated}
          onMachineRevoked={onMachineRevoked}
          onOpenAccountsTab={handleOpenAccountsTab}
          onSubTabChange={setMachineSubTab}
          initialSubTab={machineSubTab}
          initialStatus={scopedInitialSkillsStatus}
          initialNetworkConfig={scopedInitialMachineNetworkConfig}
          compactMobileHeader={compactMobileHeader}
        />
      );
    }
    if (section === "accounts") {
      return (
        <AccountsSettingsSection
          key={sectionKey}
          client={client}
          vault={vault}
          machine={effectiveMachine}
          onRequestUnlock={onRequestUnlock}
          initialData={scopedInitialAccountsData}
          initialSubtab={accountsSubtab}
          onSubTabChange={setAccountsSubtab}
          compactMobileHeader={compactMobileHeader}
        />
      );
    }
    return (
      <SystemUpdatesSection
        client={client}
        vault={vault}
        machines={machines}
        activeMachine={effectiveMachine}
        sessions={sessions}
        onRequestUnlock={onRequestUnlock}
        onOpenCLIEngines={handleOpenCLIEngines}
        onReleaseStatusChange={onReleaseStatusChange}
        onFleetUpdated={onFleetUpdated}
        initialTab={initialUpdatesTab}
        initialReleaseData={initialReleaseData}
        initialDevData={initialDevData}
        initialRollout={initialRollout}
        initialHubNetworkConfig={initialHubNetworkConfig}
        initialMachineNetworkConfigs={initialMachineNetworkConfigs}
        compactMobileHeader={compactMobileHeader}
        isDesktopLocal={isDesktopLocal}
      />
    );
  };

  const mobileCloseBtn = (
    <button
      type="button"
      onClick={onClose}
      aria-label={t("settings.closeAria")}
      className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
    >
      <X className="h-4 w-4" />
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center bg-overlay p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-testid="settings-modal-shell"
        className="w-full sm:max-w-4xl h-dvh sm:h-[82dvh] sm:max-h-[760px] flex flex-col rounded-none sm:rounded-2xl border-0 sm:border border-line bg-surface text-fg shadow-2xl overflow-hidden safe-pb"
      >
        {isMobile ? (
          mobileView === "index" ? (
            <>
              <MobileTopBar
                testId="mobile-settings-top-bar"
                title={t("settings.title")}
                rightActions={mobileCloseBtn}
              />
              <div
                data-testid="mobile-settings-index"
                role="tablist"
                aria-label={t("settings.sectionsAria")}
                className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-2"
              >
                {navItems.map((item) => {
                  const active = section === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-label={item.label}
                      data-testid={`mobile-settings-row-${item.id}`}
                      onClick={() => {
                        setSection(item.id);
                        setMobileView("detail");
                      }}
                      className="w-full min-h-[56px] flex items-center justify-between gap-3 rounded-xl border border-line-subtle bg-surface-subtle hover:bg-hover active:bg-active px-3.5 py-2.5 text-left transition"
                    >
                      <span className="h-9 w-9 rounded-lg border border-line bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                        {item.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold text-fg truncate">
                          {item.label}
                        </span>
                        <span className="block text-[11.5px] text-fg-muted truncate">
                          {item.summary}
                        </span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0">
                        {item.hasDot && (
                          <span
                            aria-hidden="true"
                            className="h-2 w-2 rounded-full bg-warning-solid shrink-0"
                          />
                        )}
                        <ChevronRight className="h-4 w-4 text-fg-faint shrink-0" />
                      </span>
                    </button>
                  );
                })}
                {showPairPhoneQr && (
                  <button
                    type="button"
                    data-testid="mobile-settings-pair-phone-qr-btn"
                    onClick={handleOpenPairPhoneQr}
                    className="w-full min-h-[56px] flex items-center justify-between gap-3 rounded-xl border border-accent-line/60 bg-accent-subtle/50 hover:bg-accent-subtle px-3.5 py-2.5 text-left transition"
                  >
                    <span className="h-9 w-9 rounded-lg border border-accent-line/60 bg-surface inline-flex items-center justify-center shrink-0 text-accent-text">
                      <QrCode className="h-4 w-4 shrink-0" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-fg truncate">
                        {t("desktopDevices.pairPhoneShowQr")}
                      </span>
                      <span className="block text-[11.5px] text-fg-muted truncate">
                        {t("desktopDevices.pairPhoneShowQrDesc")}
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 text-accent-text shrink-0" />
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <MobileTopBar
                testId="mobile-settings-top-bar"
                backTestId="mobile-settings-back-btn"
                backAriaLabel={t("settings.mobileBackToIndexAria")}
                onBack={() => setMobileView("index")}
                title={activeNavItem.label}
                rightActions={
                  <>
                    {showMachineSwitcher && (
                      <SettingsMachineSwitcher
                        machines={machines}
                        selectedMachine={effectiveMachine}
                        onSelectMachine={setSelectedMachineId}
                        compact
                      />
                    )}
                    {mobileCloseBtn}
                  </>
                }
              />
              <div
                data-testid="mobile-settings-detail"
                className="flex-1 min-h-0 flex flex-col overflow-hidden"
              >
                {renderSectionContent(true)}
              </div>
            </>
          )
        ) : (
          <>
            {/* Desktop Top Modal Header */}
            <div className="shrink-0 flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-3.5 bg-surface-subtle">
              <div className="flex items-center gap-2.5 min-w-0">
                <Settings className="h-4 w-4 text-accent-text shrink-0" />
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold tracking-tight text-fg truncate">
                    {t("settings.title")}
                  </h2>
                  <p className="text-[11px] text-fg-muted truncate">{sectionSubtitle}</p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {showMachineSwitcher && (
                  <SettingsMachineSwitcher
                    machines={machines}
                    selectedMachine={effectiveMachine}
                    onSelectMachine={setSelectedMachineId}
                  />
                )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("settings.closeAria")}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Desktop Main Split Layout (Left Nav + Active Section Body) */}
            <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
              <nav
                aria-label={t("settings.navAria")}
                className="hidden md:flex md:flex-col w-52 shrink-0 border-r border-line-subtle bg-surface-subtle p-2.5 gap-1"
              >
                {navItems.map((item) => {
                  const active = section === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => setSection(item.id)}
                      className={`w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs font-medium transition text-left ${
                        active
                          ? "bg-active text-fg"
                          : "text-fg-muted hover:bg-hover hover:text-fg-secondary"
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        {item.icon}
                        <span className="truncate">{item.label}</span>
                      </span>
                      {item.hasDot && (
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 rounded-full bg-warning-solid shrink-0"
                        />
                      )}
                    </button>
                  );
                })}
                {showPairPhoneQr && (
                  <div className="mt-2 pt-2 border-t border-line-subtle">
                    <button
                      type="button"
                      data-testid="settings-pair-phone-qr-btn"
                      onClick={handleOpenPairPhoneQr}
                      className="w-full flex items-center gap-2 rounded-lg border border-accent-line/60 bg-accent-subtle/60 hover:bg-accent-subtle px-3 py-2 text-xs font-semibold text-accent-text transition text-left"
                    >
                      <QrCode className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{t("desktopDevices.pairPhoneShowQr")}</span>
                    </button>
                  </div>
                )}
              </nav>

              <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
                {renderSectionContent(false)}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
