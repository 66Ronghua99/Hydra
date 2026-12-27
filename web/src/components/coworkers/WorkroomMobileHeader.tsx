import React from "react";
import { Clock, PanelRightClose, PanelRightOpen, X } from "lucide-react";
import type { WorkroomSummary } from "@hydra/protocol";
import { MobileTopBar } from "../mobile/MobileTopBar.js";
import type { RightRailToggleIndicator } from "./coworkersRailLayout.js";
import { useTranslation } from "../../i18n/index.js";

export interface WorkroomMobileHeaderProps {
  workroom: WorkroomSummary;
  subtitle: string;
  activeScheduleCount: number;
  isRightRailVisible: boolean;
  rightToggleIndicator: RightRailToggleIndicator | null;
  roomActionErr: string;
  onBack: () => void;
  onOpenSchedules: () => void;
  onToggleRightRail: () => void;
  onDismissRoomActionErr: () => void;
}

export function WorkroomMobileHeader({
  workroom,
  subtitle,
  activeScheduleCount,
  isRightRailVisible,
  rightToggleIndicator,
  roomActionErr,
  onBack,
  onOpenSchedules,
  onToggleRightRail,
  onDismissRoomActionErr,
}: WorkroomMobileHeaderProps) {
  const { t } = useTranslation();

  return (
    <>
      <MobileTopBar
        testId="mobile-workroom-top-bar"
        backTestId="mobile-workroom-back-btn"
        onBack={onBack}
        backAriaLabel={t("mobile.workroom.backToListAria")}
        title={workroom.title}
        subtitle={subtitle}
        rightActions={
          <>
            <button
              type="button"
              data-testid="workroom-schedules-header-btn"
              onClick={onOpenSchedules}
              aria-label={
                activeScheduleCount > 0
                  ? t("schedules.headerBtnWithCountAria", {
                      count: activeScheduleCount,
                    })
                  : t("schedules.headerBtnAria")
              }
              className={`h-8 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                activeScheduleCount > 0
                  ? "gap-1 px-1.5 border-info-line bg-info-subtle text-info"
                  : "w-8 px-0 border-line bg-surface hover:bg-hover text-fg-secondary"
              }`}
            >
              <Clock className="h-4 w-4 shrink-0" />
              {activeScheduleCount > 0 && (
                <span
                  data-testid="workroom-schedules-header-badge"
                  className="tabular-nums text-[10.5px] leading-none font-semibold"
                >
                  {activeScheduleCount}
                </span>
              )}
            </button>
            <button
              type="button"
              data-testid="toggle-right-rail-btn"
              onClick={onToggleRightRail}
              aria-label={
                isRightRailVisible
                  ? t("workroom.collapseRightRail")
                  : t("workroom.expandRightRail")
              }
              aria-pressed={isRightRailVisible}
              className={`h-8 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                isRightRailVisible
                  ? "w-8 px-0 border-accent-line bg-active text-fg"
                  : "gap-1 px-1.5 border-line bg-surface hover:bg-hover text-fg-secondary"
              }`}
            >
              {isRightRailVisible ? (
                <PanelRightClose className="h-4 w-4 shrink-0" />
              ) : (
                <>
                  <PanelRightOpen className="h-4 w-4 shrink-0" />
                  <span
                    data-testid="toggle-right-rail-member-count"
                    className="tabular-nums text-[10.5px] leading-none"
                  >
                    {rightToggleIndicator?.memberCount ?? workroom.members.length}
                  </span>
                  {rightToggleIndicator?.statusTone && (
                    <span
                      aria-hidden="true"
                      data-testid={`toggle-right-rail-dot-${rightToggleIndicator.statusTone}`}
                      className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                        rightToggleIndicator.statusTone === "error"
                          ? "bg-danger-solid"
                          : rightToggleIndicator.statusTone === "running"
                            ? "bg-info-solid animate-pulse"
                            : "bg-warning-solid"
                      }`}
                    />
                  )}
                </>
              )}
            </button>
          </>
        }
      />
      {roomActionErr && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-2 border-b border-danger-line bg-danger-subtle px-3 py-1.5 text-xs text-danger"
        >
          <span className="truncate">{roomActionErr}</span>
          <button
            type="button"
            onClick={onDismissRoomActionErr}
            aria-label={t("coworkers.dismissErrorAria")}
            className="shrink-0 text-danger hover:opacity-80"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  );
}
