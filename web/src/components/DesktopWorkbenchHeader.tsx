import React from "react";
import {
  BookOpen,
  KeyRound,
  Languages,
  Lock,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
} from "lucide-react";
import type { MachineInfo } from "@hydra/protocol";
import { GlobalMachineSelector } from "./GlobalMachineSelector.js";
import { Tooltip } from "./Tooltip.js";
import { useTranslation } from "../i18n/index.js";

export interface DesktopWorkbenchHeaderProps {
  leftSidebarOpen: boolean;
  onToggleLeftSidebar: () => void;
  onlineCount: number;
  machines: MachineInfo[];
  activeMachine: MachineInfo | null;
  unreadByMachine: Record<string, number>;
  tasksNeedsYouByMachine: Record<string, number>;
  coworkersNeedsBossByMachine?: Record<string, number>;
  onSelectMachine: (machineId: string) => void;
  onToggleMode: (machineId: string, nextMode: "control" | "readonly") => void;
  onOpenAddMachine: () => void;
  onRemovePeer?: (machineId: string) => Promise<void> | void;
  onOpenSettings?: () => void;
  skillsNeedsUpdate: boolean;
  releaseUpdateAvailable: boolean;
  onOpenNewSession: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onOpenGuide?: () => void;
  unlocked: boolean;
  isDesktopLocal?: boolean;
  onToggleUnlock: () => void;
  onLogout: () => void;
}

export function DesktopWorkbenchHeader({
  leftSidebarOpen,
  onToggleLeftSidebar,
  onlineCount,
  machines,
  activeMachine,
  unreadByMachine,
  tasksNeedsYouByMachine,
  coworkersNeedsBossByMachine,
  onSelectMachine,
  onToggleMode,
  onOpenAddMachine,
  onRemovePeer,
  onOpenSettings,
  skillsNeedsUpdate,
  releaseUpdateAvailable,
  onOpenNewSession,
  onOpenGuide,
  unlocked,
  isDesktopLocal = false,
  onToggleUnlock,
  onLogout,
}: DesktopWorkbenchHeaderProps) {
  const { t, locale, setLocale } = useTranslation();

  return (
    <header className="h-11 shrink-0 border-b border-line-subtle bg-surface-subtle px-3 flex items-center justify-between gap-3 select-none z-30">
      <div className="flex items-center gap-2 min-w-0">
        <Tooltip
          content={leftSidebarOpen ? t("nav.collapseSidebar") : t("nav.expandSidebar")}
          shortcut="⌘B"
          side="bottom"
        >
          <button
            type="button"
            onClick={onToggleLeftSidebar}
            aria-label={leftSidebarOpen ? t("nav.collapseSidebar") : t("nav.expandSidebar")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
          >
            {leftSidebarOpen ? (
              <PanelLeftClose className="h-4 w-4" />
            ) : (
              <PanelLeftOpen className="h-4 w-4" />
            )}
          </button>
        </Tooltip>

        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`h-2 w-2 rounded-full ${
              onlineCount > 0 ? "bg-success-solid" : "bg-fg-faint"
            }`}
          />
          <span className="text-[13px] font-semibold tracking-tight text-fg">
            Hydra
          </span>
        </div>

        <span className="h-4 w-px bg-line mx-0.5 shrink-0" aria-hidden="true" />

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
          onOpenSettings={onOpenSettings}
          isDesktopLocal={isDesktopLocal}
          skillsNeedsUpdate={skillsNeedsUpdate}
          releaseUpdateAvailable={releaseUpdateAvailable}
        />
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {activeMachine?.online && (
          <Tooltip content={t("nav.newSessionTitle")} side="bottom">
            <button
              type="button"
              data-tour="hub-new-session-btn"
              onClick={() => onOpenNewSession({ machineId: activeMachine.machine_id })}
              className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-elevated px-2.5 text-xs font-medium text-fg transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("nav.newSession")}</span>
            </button>
          </Tooltip>
        )}
        {onOpenGuide && (
          <Tooltip content={t("guide.headerButton")} side="bottom">
            <button
              type="button"
              data-testid="header-guide-btn"
              data-tour="hub-guide-btn"
              onClick={onOpenGuide}
              aria-label={t("guide.headerButtonAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <BookOpen className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
        <Tooltip
          content={t("locale.switchTo", {
            lang: locale === "en" ? "简体中文" : "English",
          })}
          side="bottom"
        >
          <button
            type="button"
            data-testid="header-locale-toggle"
            onClick={() => setLocale(locale === "en" ? "zh-CN" : "en")}
            aria-label={t("locale.toggleAria")}
            className="h-7 inline-flex items-center gap-1 rounded-lg border border-line px-2 text-[11px] font-medium text-fg-muted hover:bg-hover hover:text-fg transition"
          >
            <Languages className="h-3.5 w-3.5" />
            <span>{locale === "en" ? "EN" : "中"}</span>
          </button>
        </Tooltip>
        {!isDesktopLocal && (
          <>
            <Tooltip
              content={unlocked ? t("nav.signingKeyUnlocked") : t("nav.unlockSigningKey")}
              side="bottom"
            >
              <button
                type="button"
                onClick={onToggleUnlock}
                className={`h-7 inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-medium transition ${
                  unlocked
                    ? "border-success-line bg-success-subtle text-success hover:opacity-90"
                    : "border-warning-line bg-warning-subtle text-warning hover:opacity-90"
                }`}
              >
                {unlocked ? <KeyRound className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
                <span>{unlocked ? t("nav.unlocked") : t("nav.unlockKey")}</span>
              </button>
            </Tooltip>
            <Tooltip content={t("nav.logout")} side="bottom">
              <button
                type="button"
                onClick={onLogout}
                aria-label={t("nav.logout")}
                className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg transition"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </header>
  );
}
