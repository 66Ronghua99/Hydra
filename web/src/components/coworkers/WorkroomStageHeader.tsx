import React, { useEffect, useState } from "react";
import {
  Archive,
  Clock,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  X,
} from "lucide-react";
import {
  ActionArchiveWorkroom,
  ActionPauseWorkroom,
  ActionRefreshWorkroomAll,
  ActionResumeWorkroom,
  ActionUnarchiveWorkroom,
  ActionUpdateWorkroom,
  type HydraClient,
  type UpdateWorkroomRequest,
  type UpdateWorkroomResponse,
  type WriteSigner,
  type WorkroomMember,
  type WorkroomSummary,
} from "@hydra/protocol";
import { Tooltip } from "../Tooltip.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { getRightRailToggleIndicator } from "./coworkersRailLayout.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import {
  DEFAULT_STALL_HARD_MIN,
  DEFAULT_STALL_WARN_MIN,
  parseAndValidateStallMinutes,
  secondsToStallMinutes,
} from "./stallConfig.js";
import {
  parseAndValidateMaxConcurrentTurns,
  resolveAllowLeadStaffing,
  resolveEffectiveMaxConcurrentTurns,
} from "./workroomStaffingConfig.js";
import { WorkroomStaffingFields } from "./WorkroomStaffingBadges.js";
import type { WorkroomCenterPerspective } from "../../lib/workroomState.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export interface WorkroomStageHeaderProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  perspective: WorkroomCenterPerspective;
  inspectedMember: WorkroomMember | null;
  writesDisabled: boolean;
  roomActionBusy: string | null;
  roomActionErr: string;
  onSelectFeed: () => void;
  onSelectMemberView: () => void;
  onOpenMobileRightRail: () => void;
  activeScheduleCount?: number;
  onOpenSchedules?: () => void;
  isRightRailVisible?: boolean;
  onToggleRightRail?: () => void;
  onRunLifecycleAction: (key: string, action: string, payload: unknown) => Promise<boolean>;
  onWorkroomUpdated: (updated: WorkroomSummary) => void;
  onRoomActionErr: (err: string) => void;
  onRequestUnlock: () => void;
  hideBarOnMobile?: boolean;
  hideBarCompletely?: boolean;
  initialSettingsOpen?: boolean;
}

export function WorkroomStageHeader({
  client,
  vault,
  machineId,
  workroom,
  perspective,
  inspectedMember,
  writesDisabled,
  roomActionBusy,
  roomActionErr,
  onSelectFeed,
  onSelectMemberView,
  onOpenMobileRightRail,
  activeScheduleCount = 0,
  onOpenSchedules,
  isRightRailVisible = false,
  onToggleRightRail,
  onRunLifecycleAction,
  onWorkroomUpdated,
  onRoomActionErr,
  onRequestUnlock,
  hideBarOnMobile = false,
  hideBarCompletely = false,
  initialSettingsOpen = false,
}: WorkroomStageHeaderProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [pendingConfirm, setPendingConfirm] = useState<"refresh_all" | "pause" | "archive" | null>(
    null
  );
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [settingsTitle, setSettingsTitle] = useState(workroom.title);
  const [settingsGoal, setSettingsGoal] = useState(workroom.goal ?? "");
  const [settingsMaxTurns, setSettingsMaxTurns] = useState(
    String(workroom.max_autonomous_turns || 20)
  );
  const [settingsSoftTurns, setSettingsSoftTurns] = useState(
    String(workroom.soft_escalate_turns || 10)
  );
  const [settingsStallWarnMin, setSettingsStallWarnMin] = useState(() =>
    secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN)
  );
  const [settingsStallHardMin, setSettingsStallHardMin] = useState(() =>
    secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN)
  );
  const [settingsAllowLeadStaffing, setSettingsAllowLeadStaffing] = useState(() =>
    resolveAllowLeadStaffing(workroom.allow_lead_staffing)
  );
  const [settingsMaxConcurrentTurns, setSettingsMaxConcurrentTurns] = useState(() =>
    String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns))
  );
  const [settingsAutoRotate, setSettingsAutoRotate] = useState(
    Boolean(workroom.auto_rotate_on_idle)
  );
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    setSettingsOpen(false);
    setSettingsStallWarnMin(
      secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN)
    );
    setSettingsStallHardMin(
      secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN)
    );
    setSettingsAllowLeadStaffing(resolveAllowLeadStaffing(workroom.allow_lead_staffing));
    setSettingsMaxConcurrentTurns(
      String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns))
    );
    setSettingsAutoRotate(Boolean(workroom.auto_rotate_on_idle));
    setPendingConfirm(null);
  }, [workroom.id, machineId]);

  useEffect(() => {
    if (hideBarOnMobile || hideBarCompletely) {
      setSettingsOpen(false);
    }
  }, [hideBarOnMobile, hideBarCompletely]);

  useEffect(() => {
    if (!isTabVisible || workroom.status === "archived" || writesDisabled || hideBarCompletely) {
      setPendingConfirm(null);
    }
  }, [isTabVisible, workroom.status, writesDisabled, hideBarCompletely]);

  useEffect(() => {
    if (pendingConfirm === "pause" && workroom.status !== "active") {
      setPendingConfirm(null);
    } else if (pendingConfirm === "refresh_all" && workroom.members.length === 0) {
      setPendingConfirm(null);
    }
  }, [pendingConfirm, workroom.status, workroom.members.length]);

  const rightToggleIndicator = getRightRailToggleIndicator(workroom.members);
  const rightRailSummaryText =
    rightToggleIndicator.runningCount > 0
      ? t("workroom.rightRailToggleRunningSummary", {
          members: rightToggleIndicator.memberCount,
          running: rightToggleIndicator.runningCount,
        })
      : t("workroom.rightRailToggleSummary", {
          members: rightToggleIndicator.memberCount,
        });
  const rightRailTooltipText = isRightRailVisible
    ? t("workroom.collapseRightRail")
    : `${t("workroom.expandRightRail")} · ${rightRailSummaryText}`;
  const handleRightRailClick = onToggleRightRail ?? onOpenMobileRightRail;

  const openRoomSettings = () => {
    setSettingsTitle(workroom.title);
    setSettingsGoal(workroom.goal ?? "");
    setSettingsMaxTurns(String(workroom.max_autonomous_turns || 20));
    setSettingsSoftTurns(String(workroom.soft_escalate_turns || 10));
    setSettingsStallWarnMin(
      secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN)
    );
    setSettingsStallHardMin(
      secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN)
    );
    setSettingsAllowLeadStaffing(resolveAllowLeadStaffing(workroom.allow_lead_staffing));
    setSettingsMaxConcurrentTurns(
      String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns))
    );
    setSettingsAutoRotate(Boolean(workroom.auto_rotate_on_idle));
    setSettingsOpen(true);
  };

  const handleSaveRoomSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!machineId) return;
    const stallValidation = parseAndValidateStallMinutes(
      settingsStallWarnMin,
      settingsStallHardMin
    );
    if (!stallValidation.ok) {
      onRoomActionErr(t(stallValidation.errorKey));
      return;
    }
    const maxConcurrentValidation = parseAndValidateMaxConcurrentTurns(
      settingsMaxConcurrentTurns
    );
    if (!maxConcurrentValidation.ok) {
      onRoomActionErr(t(maxConcurrentValidation.errorKey));
      return;
    }
    setSavingSettings(true);
    onRoomActionErr("");
    const payload: UpdateWorkroomRequest = {
      room_id: workroom.id,
      title: settingsTitle.trim() || workroom.title,
      goal: settingsGoal.trim(),
      max_autonomous_turns: Math.max(1, parseInt(settingsMaxTurns, 10) || 20),
      soft_escalate_turns: Math.max(1, parseInt(settingsSoftTurns, 10) || 10),
      turn_stall_warn_sec: stallValidation.warnSec,
      turn_stall_hard_sec: stallValidation.hardSec,
      allow_lead_staffing: settingsAllowLeadStaffing,
      max_concurrent_turns: maxConcurrentValidation.value,
      auto_rotate_on_idle: settingsAutoRotate,
    };
    const res = await dispatchSignedCoworkerAction<UpdateWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroom,
      payload,
      onRequestUnlock,
    });
    setSavingSettings(false);
    if (res.locked) return;
    if (!res.ok) {
      onRoomActionErr(res.error ?? t("workroom.settings.errUpdate"));
      return;
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated(res.payload.workroom);
    }
    setSettingsOpen(false);
  };

  return (
    <>
      {/* Center Stage Header: Perspective Switcher + Room Controls */}
      <div
        data-testid="workroom-stage-header"
        className={`shrink-0 border-b border-line-subtle bg-surface px-2.5 sm:px-3 py-1.5 flex-nowrap items-center justify-between gap-1.5 ${
          hideBarCompletely
            ? "hidden"
            : hideBarOnMobile
              ? "hidden lg:flex"
              : "flex"
        }`}
      >
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 overflow-hidden">
          {/* Dual Perspective Switcher */}
          <div
            role="tablist"
            aria-label={t("workroom.perspectiveAria")}
            className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5 shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={perspective === "feed"}
              data-testid="perspective-tab-feed"
              onClick={onSelectFeed}
              className={`whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium transition ${
                perspective === "feed"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg-secondary"
              }`}
            >
              <span className="hidden sm:inline">{t("workroom.perspective.feed")}</span>
              <span className="sm:hidden">{t("workroom.perspective.feedShort")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={perspective === "member"}
              data-testid="perspective-tab-member"
              disabled={workroom.members.length === 0}
              onClick={onSelectMemberView}
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium disabled:opacity-40 transition min-w-0 ${
                perspective === "member"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg-secondary"
              }`}
            >
              <span className="hidden sm:inline max-w-[140px] lg:max-w-[160px] xl:max-w-[175px] truncate">
                {inspectedMember
                  ? t("workroom.perspective.memberLive", { id: inspectedMember.coworker_id })
                  : t("workroom.perspective.member")}
              </span>
              <span className="sm:hidden max-w-[92px] truncate">
                {inspectedMember
                  ? `@${inspectedMember.coworker_id}`
                  : t("workroom.perspective.memberShort")}
              </span>
            </button>
          </div>

          <span className="hidden 2xl:inline text-xs font-medium text-fg-secondary truncate">
            {workroom.title}
          </span>
        </div>

        {/* Quick Room Lifecycle & Mobile Info Drawer Controls */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {workroom.status !== "archived" && workroom.members.length > 0 && (
            <button
              type="button"
              data-testid="workroom-refresh-all-btn"
              disabled={roomActionBusy !== null || writesDisabled}
              onClick={() => setPendingConfirm("refresh_all")}
              title={t("workroom.action.refreshAllTitle")}
              aria-label={t("workroom.action.refreshAllTitle")}
              className="h-7 w-7 2xl:w-auto justify-center px-0 2xl:px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary transition"
            >
              {roomActionBusy === "refresh-all" ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3 shrink-0" />
              )}
              <span className="hidden 2xl:inline">{t("workroom.action.refreshAll")}</span>
            </button>
          )}
          {workroom.status === "active" && (
            <button
              type="button"
              data-testid="workroom-pause-btn"
              disabled={roomActionBusy !== null || writesDisabled}
              onClick={() => setPendingConfirm("pause")}
              title={t("workroom.action.pauseTitle")}
              aria-label={t("workroom.action.pauseTitle")}
              className="h-7 w-7 2xl:w-auto justify-center px-0 2xl:px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary transition"
            >
              <Pause className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">{t("workroom.action.pause")}</span>
            </button>
          )}
          {(workroom.status === "paused" || workroom.status === "completed") && (
            <button
              type="button"
              disabled={roomActionBusy !== null || writesDisabled}
              onClick={() =>
                void onRunLifecycleAction("resume", ActionResumeWorkroom, {
                  room_id: workroom.id,
                })
              }
              title={t("workroom.action.resumeTitle")}
              aria-label={t("workroom.action.resumeTitle")}
              className="h-7 w-7 2xl:w-auto justify-center px-0 2xl:px-2 inline-flex items-center gap-1 rounded-lg border border-success-line bg-success-subtle hover:opacity-90 disabled:opacity-40 text-[11px] font-medium text-success transition"
            >
              <Play className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">{t("workroom.action.resume")}</span>
            </button>
          )}
          {workroom.status !== "archived" ? (
            <button
              type="button"
              data-testid="workroom-header-archive-btn"
              disabled={roomActionBusy !== null || writesDisabled}
              onClick={() => setPendingConfirm("archive")}
              title={t("workroom.action.archiveTitle")}
              aria-label={t("workroom.action.archiveTitle")}
              className="h-7 w-7 2xl:w-auto justify-center px-0 2xl:px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-muted transition"
            >
              <Archive className="h-3 w-3 shrink-0" />
              <span className="hidden 2xl:inline">{t("workroom.action.archive")}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="header-unarchive-btn"
              disabled={roomActionBusy !== null || writesDisabled}
              onClick={() =>
                void onRunLifecycleAction("unarchive", ActionUnarchiveWorkroom, {
                  room_id: workroom.id,
                })
              }
              title={t("workroom.action.unarchiveTitle")}
              aria-label={t("workroom.action.unarchiveTitle")}
              className="h-7 w-7 2xl:w-auto justify-center px-0 2xl:px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary transition"
            >
              {roomActionBusy === "unarchive" ? (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3 shrink-0" />
              )}
              <span className="hidden 2xl:inline">{t("workroom.action.unarchive")}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="workroom-settings-btn"
            disabled={writesDisabled}
            onClick={openRoomSettings}
            title={t("workroom.settings.aria")}
            aria-label={t("workroom.settings.aria")}
            className="h-7 w-7 justify-center px-0 inline-flex items-center rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-fg-muted hover:text-fg transition"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
          {onOpenSchedules && (
            <Tooltip
              content={
                activeScheduleCount > 0
                  ? t("schedules.headerBtnWithCountAria", { count: activeScheduleCount })
                  : t("schedules.headerBtnTitle")
              }
              side="bottom"
            >
              <button
                type="button"
                data-testid="workroom-schedules-header-btn"
                onClick={onOpenSchedules}
                aria-label={
                  activeScheduleCount > 0
                    ? t("schedules.headerBtnWithCountAria", { count: activeScheduleCount })
                    : t("schedules.headerBtnAria")
                }
                className={`h-7 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                  activeScheduleCount > 0
                    ? "gap-1 px-1.5 border-info-line bg-info-subtle text-info hover:opacity-90"
                    : "w-7 px-0 border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg"
                }`}
              >
                <Clock className="h-3.5 w-3.5 shrink-0" />
                {activeScheduleCount > 0 && (
                  <span
                    data-testid="workroom-schedules-header-badge"
                    className="tabular-nums text-[10.5px] leading-none font-semibold"
                  >
                    {activeScheduleCount}
                  </span>
                )}
              </button>
            </Tooltip>
          )}
          <Tooltip content={rightRailTooltipText} side="bottom">
            <button
              type="button"
              onClick={handleRightRailClick}
              aria-label={
                isRightRailVisible
                  ? t("workroom.collapseRightRail")
                  : t("workroom.expandRightRail")
              }
              aria-pressed={isRightRailVisible}
              data-testid="toggle-right-rail-btn"
              className={`h-7 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                isRightRailVisible
                  ? "w-7 px-0 border-accent-line bg-active text-fg"
                  : "gap-1 px-1.5 border-line bg-surface hover:bg-hover text-fg-secondary hover:text-fg"
              }`}
            >
              {isRightRailVisible ? (
                <PanelRightClose className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <>
                  <PanelRightOpen className="h-3.5 w-3.5 shrink-0" />
                  <span
                    data-testid="toggle-right-rail-member-count"
                    className="tabular-nums text-[10.5px] leading-none"
                  >
                    {rightToggleIndicator.memberCount}
                  </span>
                  {rightToggleIndicator.statusTone && (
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
          </Tooltip>
        </div>
      </div>

      {roomActionErr && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-2 border-b border-danger-line bg-danger-subtle px-3 py-1.5 text-xs text-danger"
        >
          <span>{roomActionErr}</span>
          <button
            type="button"
            onClick={() => onRoomActionErr("")}
            aria-label={t("workroom.dismissErrorAria")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Inline Workroom Settings Drawer/Bar */}
      {settingsOpen && (
        <form
          noValidate
          onSubmit={(e) => void handleSaveRoomSettings(e)}
          className="shrink-0 border-b border-line bg-surface-subtle px-3 py-2.5 space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-fg">{t("workroom.settings.title")}</span>
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              className="text-fg-muted hover:text-fg"
              aria-label={t("workroom.settings.closeAria")}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">{t("workroom.settings.fieldTitle")}</span>
              <input
                type="text"
                value={settingsTitle}
                onChange={(e) => setSettingsTitle(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">{t("workroom.settings.fieldGoal")}</span>
              <input
                type="text"
                value={settingsGoal}
                onChange={(e) => setSettingsGoal(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">
                {t("workroom.settings.fieldSoftTurns")}
              </span>
              <input
                type="number"
                min={1}
                value={settingsSoftTurns}
                onChange={(e) => setSettingsSoftTurns(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">
                {t("workroom.settings.fieldMaxTurns")}
              </span>
              <input
                type="number"
                min={1}
                value={settingsMaxTurns}
                onChange={(e) => setSettingsMaxTurns(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">
                {t("workroom.settings.fieldStallWarnMin")}
              </span>
              <input
                type="number"
                min={0}
                max={59}
                step={1}
                data-testid="workroom-settings-stall-warn-min"
                value={settingsStallWarnMin}
                onChange={(e) => setSettingsStallWarnMin(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-fg-muted">
                {t("workroom.settings.fieldStallHardMin")}
              </span>
              <input
                type="number"
                min={1}
                max={60}
                step={1}
                data-testid="workroom-settings-stall-hard-min"
                value={settingsStallHardMin}
                onChange={(e) => setSettingsStallHardMin(e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
            </label>
          </div>
          <p className="text-[10.5px] text-fg-muted leading-snug">
            {t("workroom.settings.stallHint")}
          </p>
          <WorkroomStaffingFields
            allowLeadStaffing={settingsAllowLeadStaffing}
            onAllowLeadStaffingChange={setSettingsAllowLeadStaffing}
            maxConcurrentTurns={settingsMaxConcurrentTurns}
            onMaxConcurrentTurnsChange={setSettingsMaxConcurrentTurns}
            allowTestId="workroom-settings-allow-lead-staffing"
            maxConcurrentTestId="workroom-settings-max-concurrent-turns"
            compact
            t={t}
          />
          <label className="flex items-start gap-2 rounded-lg border border-line-subtle bg-canvas px-2.5 py-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="workroom-settings-auto-rotate"
              checked={settingsAutoRotate}
              onChange={(e) => setSettingsAutoRotate(e.target.checked)}
              className="mt-0.5 rounded border-line accent-accent shrink-0"
            />
            <span className="min-w-0 flex-1 flex flex-col gap-0.5">
              <span className="text-xs font-medium text-fg">
                {t("workroom.settings.autoRotateLabel")}
              </span>
              <span className="text-[10.5px] text-fg-muted leading-snug">
                {t("workroom.settings.autoRotateHint")}
              </span>
            </span>
          </label>
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={savingSettings || writesDisabled}
              className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1 text-xs font-medium text-accent-fg"
            >
              {savingSettings && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{t("workroom.settings.save")}</span>
            </button>
          </div>
        </form>
      )}

      {pendingConfirm &&
        (() => {
          const spec = buildWorkroomConfirmation(
            { kind: pendingConfirm, workroomTitle: workroom.title },
            t
          );
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={roomActionBusy !== null}
              onCancel={() => setPendingConfirm(null)}
              onConfirm={() => {
                const actionKind = pendingConfirm;
                setPendingConfirm(null);
                if (actionKind === "refresh_all") {
                  void onRunLifecycleAction("refresh-all", ActionRefreshWorkroomAll, {
                    room_id: workroom.id,
                    mode: "graceful",
                  });
                } else if (actionKind === "pause") {
                  void onRunLifecycleAction("pause", ActionPauseWorkroom, {
                    room_id: workroom.id,
                  });
                } else {
                  void onRunLifecycleAction("archive", ActionArchiveWorkroom, {
                    room_id: workroom.id,
                  });
                }
              }}
            />
          );
        })()}
    </>
  );
}
