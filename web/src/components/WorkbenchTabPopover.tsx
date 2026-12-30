import React from "react";
import { Check, Server, X } from "lucide-react";
import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import type { PaneId, WorkbenchTab } from "../workbench/types.js";
import { translate, useTranslation, type Locale } from "../i18n/index.js";
import {
  resolvePaneLabel,
  resolveSectionTabMachineBadge,
  resolveTabDisplayTitle,
  type WorkbenchTabTooltipData,
} from "./workbenchTabBarHelpers.js";

export interface WorkbenchAllTabsMenuProps {
  paneId: PaneId;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  sessions: SessionSummary[];
  machines?: MachineInfo[];
  renderTabIcon: (tab: WorkbenchTab) => React.ReactNode;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  menuRef?: React.RefObject<HTMLDivElement | null>;
}

export function WorkbenchAllTabsMenu({
  paneId,
  tabs,
  activeTabId,
  sessions,
  machines = [],
  renderTabIcon,
  onSelectTab,
  onCloseTab,
  menuRef,
}: WorkbenchAllTabsMenuProps) {
  const { t, locale } = useTranslation();
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("workbench.allOpenTabsInPaneAria", { pane: resolvePaneLabel(paneId, locale) })}
      className="absolute right-0 top-full mt-1 z-50 w-64 max-w-[min(16rem,calc(100vw-2rem))] max-h-80 flex flex-col rounded-xl border border-line bg-surface p-1.5 shadow-2xl"
    >
      <div className="px-2 py-1 flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-fg-muted shrink-0">
        <span>{t("workbench.openTabsHeading")}</span>
        <span className="tabular-nums">{tabs.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto space-y-0.5 py-0.5">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const displayTitle = resolveTabDisplayTitle(tab, sessions, locale);
          const machineBadge = resolveSectionTabMachineBadge(tab, machines);
          const fullTitle = machineBadge ? `${displayTitle} · ${machineBadge}` : displayTitle;
          return (
            <div
              key={tab.id}
              className={`group flex items-center gap-1 rounded-lg pr-1 transition ${
                isActive ? "bg-active text-fg" : "text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <button
                type="button"
                role="menuitem"
                aria-current={isActive ? "true" : undefined}
                onClick={() => onSelectTab(tab.id)}
                title={fullTitle}
                className="flex-1 min-w-0 flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs focus:outline-none focus:ring-1 focus:ring-accent-line"
              >
                {renderTabIcon(tab)}
                <span className="truncate font-medium">{displayTitle}</span>
                {machineBadge && (
                  <span
                    data-testid="tab-menu-machine-name"
                    className="truncate rounded border border-line bg-surface-subtle px-1.5 py-0.25 text-[10px] font-medium text-fg-secondary max-w-[100px] shrink-0"
                  >
                    {machineBadge}
                  </span>
                )}
                <span className="flex-1" />
                {isActive && (
                  <Check className="h-3.5 w-3.5 text-accent-text shrink-0" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                aria-label={t("workbench.closeTab", { title: fullTitle })}
                title={t("workbench.closeTab", { title: fullTitle })}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onCloseTab(tab.id);
                }}
                className="h-5 w-5 inline-flex items-center justify-center rounded text-fg-muted hover:bg-active hover:text-fg transition shrink-0"
              >
                <X className="h-3 w-3 pointer-events-none" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function WorkbenchTabTooltipCard({
  data,
  locale,
}: {
  data: WorkbenchTabTooltipData;
  locale: Locale;
}) {
  const statusBadgeClass =
    data.machineStatus === "online"
      ? "border-success-line bg-success-subtle text-success"
      : data.machineStatus === "readonly"
        ? "border-warning-line bg-warning-subtle text-warning"
        : "border-line bg-surface text-fg-muted";

  const statusDotClass =
    data.machineStatus === "online"
      ? "bg-success-solid"
      : data.machineStatus === "readonly"
        ? "bg-warning-solid"
        : "bg-fg-faint";

  return (
    <div
      data-testid="workbench-tab-tooltip-card"
      className="min-w-[200px] max-w-[320px] space-y-1.5 text-left"
    >
      <div className="font-semibold text-xs text-fg break-words leading-snug">{data.title}</div>

      {data.subtitle && (
        <div className="text-[11px] text-fg-secondary leading-snug">{data.subtitle}</div>
      )}

      {(data.machineName || data.agentType || data.filePath || data.projectPath) && (
        <div className="space-y-1 pt-1 border-t border-line-subtle text-[11px]">
          {data.machineName && (
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span className="inline-flex items-center gap-1 text-fg-muted shrink-0">
                <Server className="h-3 w-3 shrink-0" />
                <span>{translate(locale, "workbench.tooltip.machine")}</span>
              </span>
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <span className="font-medium text-fg truncate">
                  {data.machineName}
                  {data.machineOs ? ` · ${data.machineOs}` : ""}
                </span>
                {data.machineStatusLabel && (
                  <span
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.25 text-[10px] font-medium shrink-0 ${statusBadgeClass}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`} />
                    <span>{data.machineStatusLabel}</span>
                  </span>
                )}
              </span>
            </div>
          )}

          {data.agentType && (
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span className="text-fg-muted shrink-0">
                {translate(locale, "workbench.tooltip.agent")}
              </span>
              <span className="rounded border border-line bg-surface px-1.5 py-0.25 font-mono text-[10.5px] text-fg-secondary truncate">
                {data.agentType}
              </span>
            </div>
          )}

          {data.filePath && (
            <div className="flex items-start justify-between gap-2 min-w-0">
              <span className="text-fg-muted shrink-0">
                {translate(locale, "workbench.tooltip.file")}
              </span>
              <span className="font-mono text-[10.5px] text-fg-secondary break-all text-right">
                {data.filePath}
              </span>
            </div>
          )}

          {data.projectPath && (
            <div className="flex items-start justify-between gap-2 min-w-0">
              <span className="text-fg-muted shrink-0">
                {translate(locale, "workbench.tooltip.project")}
              </span>
              <span className="font-mono text-[10.5px] text-fg-secondary break-all text-right">
                {data.projectPath}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="pt-1 border-t border-line-subtle text-[10px] text-fg-muted">
        {data.dragHint}
      </div>
    </div>
  );
}
