import React from "react";
import {
  BookOpen,
  FolderKanban,
  Inbox as InboxIcon,
  KeyRound,
  Languages,
  Lock,
  LogOut,
  Users,
  Workflow,
} from "lucide-react";
import type { MachineInfo } from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { GlobalMachineSelector } from "../GlobalMachineSelector.js";
import type { SettingsSection } from "../SettingsModal.js";
import type { MainSection } from "../../views/workspaceState.js";

export interface MobileGlobalHeaderProps {
  onlineCount: number;
  machines: MachineInfo[];
  activeMachine: MachineInfo | null;
  unreadByMachine: Record<string, number>;
  tasksNeedsYouByMachine: Record<string, number>;
  coworkersNeedsBossByMachine: Record<string, number>;
  isDesktopLocal: boolean;
  unlocked: boolean;
  skillsNeedsUpdate: boolean;
  releaseUpdateAvailable: boolean;
  onSelectMachine: (machineId: string) => void;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onOpenAddMachine: () => void;
  onRemovePeer?: (machineId: string) => Promise<void> | void;
  onOpenSettings: (section?: SettingsSection) => void;
  onOpenGuide?: () => void;
  onToggleUnlock: () => void;
  onLogout: () => void;
}

export function MobileGlobalHeader({
  onlineCount,
  machines,
  activeMachine,
  unreadByMachine,
  tasksNeedsYouByMachine,
  coworkersNeedsBossByMachine,
  isDesktopLocal,
  unlocked,
  skillsNeedsUpdate,
  releaseUpdateAvailable,
  onSelectMachine,
  onToggleMode,
  onOpenAddMachine,
  onRemovePeer,
  onOpenSettings,
  onOpenGuide,
  onToggleUnlock,
  onLogout,
}: MobileGlobalHeaderProps) {
  const { t, locale, setLocale } = useTranslation();

  return (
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
  );
}

export interface MobileBottomNavProps {
  section: MainSection;
  actionableCount: number;
  activeTasksNeedsYouCount: number;
  activeCoworkersNeedsBossCount: number;
  onSelectSection: (section: MainSection) => void;
}

export function MobileBottomNav({
  section,
  actionableCount,
  activeTasksNeedsYouCount,
  activeCoworkersNeedsBossCount,
  onSelectSection,
}: MobileBottomNavProps) {
  const { t } = useTranslation();

  return (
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
            section === "inbox"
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
            section === "workspace"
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
            section === "tasks"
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
            section === "coworkers"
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
  );
}
