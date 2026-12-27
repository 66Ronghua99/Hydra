import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Globe2,
  Info,
  Loader2,
  Minus,
  Plus,
  Star,
  Users,
  X,
} from "lucide-react";
import type {
  CreateWorkroomScheduleRequest,
  UpdateWorkroomScheduleRequest,
  WorkroomSchedule,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  SCHEDULE_MAX_NAME_RUNES,
  SCHEDULE_MAX_PROMPT_BYTES,
  SCHEDULE_MIN_GAP_MINUTES,
  buildTimezoneOptions,
  countRunes,
  countUtf8Bytes,
  evaluateCronPreview,
  getBrowserTimezone,
} from "./cronPreview.js";
import {
  DEFAULT_VISUAL_SCHEDULE_STATE,
  INTERVAL_HOUR_MINUTE_PRESETS,
  INTERVAL_HOUR_OPTIONS,
  INTERVAL_MINUTE_OPTIONS,
  VISUAL_WEEKDAY_ORDER,
  buildCronFromVisualState,
  formatHumanScheduleSummary,
  normalizeWeekdays,
  parseCronToVisualState,
  type VisualScheduleMode,
  type VisualScheduleState,
} from "./scheduleVisual.js";
import { ScrollWheelTimePicker } from "./ScrollWheelTimePicker.js";
import { getCoworkerColorToken, getCoworkerInitials } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

const CUSTOM_TZ_VALUE = "__custom__";
const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => i + 1);
const MINUTES_0_59 = Array.from({ length: 60 }, (_, i) => i);

const WEEKDAY_KEY_MAP = {
  1: "schedules.visual.weekdayMon",
  2: "schedules.visual.weekdayTue",
  3: "schedules.visual.weekdayWed",
  4: "schedules.visual.weekdayThu",
  5: "schedules.visual.weekdayFri",
  6: "schedules.visual.weekdaySat",
  0: "schedules.visual.weekdaySun",
} as const;

const MODE_OPTIONS: ReadonlyArray<{
  mode: VisualScheduleMode;
  labelKey:
    | "schedules.visual.modeDaily"
    | "schedules.visual.modeWeekly"
    | "schedules.visual.modeMonthly"
    | "schedules.visual.modeInterval";
}> = [
  { mode: "daily", labelKey: "schedules.visual.modeDaily" },
  { mode: "weekly", labelKey: "schedules.visual.modeWeekly" },
  { mode: "monthly", labelKey: "schedules.visual.modeMonthly" },
  { mode: "interval", labelKey: "schedules.visual.modeInterval" },
];

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export interface WorkroomScheduleModalProps {
  open: boolean;
  workroom: WorkroomSummary;
  schedule: WorkroomSchedule | null; // null => create mode, non-null => edit mode
  writesDisabled?: boolean;
  onClose: () => void;
  onSubmitCreate: (
    req: CreateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  onSubmitUpdate: (
    req: UpdateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
}

function normalizeInitialRecipients(
  schedule: WorkroomSchedule | null,
  workroom: WorkroomSummary
): string[] {
  if (schedule && schedule.recipients && schedule.recipients.length > 0) {
    const cleaned = schedule.recipients
      .map((r) => r.trim().replace(/^@/, "").toLowerCase())
      .filter((r) => r.length > 0 && r !== "owner");
    if (cleaned.includes("all")) return ["all"];
    const validMembers = new Set(workroom.members.map((m) => m.coworker_id.toLowerCase()));
    const filtered = cleaned.filter(
      (r) => (r === "lead" && Boolean(workroom.lead_coworker_id)) || validMembers.has(r)
    );
    if (filtered.length > 0) return Array.from(new Set(filtered));
  }
  if (workroom.lead_coworker_id) return ["lead"];
  if (workroom.members.length === 1 && workroom.members[0]) {
    return [workroom.members[0].coworker_id];
  }
  return ["all"];
}

export function toggleScheduleRecipientSelection(
  current: ReadonlyArray<string>,
  token: string
): string[] {
  const clean = token.trim().replace(/^@/, "").toLowerCase();
  if (!clean || clean === "owner") return [...current];
  if (clean === "all") {
    return ["all"];
  }
  const withoutAll = current.filter((item) => item !== "all");
  if (withoutAll.includes(clean)) {
    return withoutAll.filter((item) => item !== clean);
  }
  return [...withoutAll, clean];
}

function resolveInitialScheduleFormState(schedule: WorkroomSchedule | null): {
  visualState: VisualScheduleState;
  cronExpr: string;
  advancedOpen: boolean;
  usingCustomCron: boolean;
} {
  if (!schedule) {
    const visualState: VisualScheduleState = { ...DEFAULT_VISUAL_SCHEDULE_STATE };
    return {
      visualState,
      cronExpr: buildCronFromVisualState(visualState),
      advancedOpen: false,
      usingCustomCron: false,
    };
  }
  const parsed = parseCronToVisualState(schedule.cron_expr);
  if (parsed.matched) {
    return {
      visualState: parsed.state,
      cronExpr: schedule.cron_expr,
      advancedOpen: false,
      usingCustomCron: false,
    };
  }
  return {
    visualState: parsed.fallbackState,
    cronExpr: schedule.cron_expr,
    advancedOpen: true,
    usingCustomCron: true,
  };
}

export function WorkroomScheduleModal({
  open,
  workroom,
  schedule,
  writesDisabled = false,
  onClose,
  onSubmitCreate,
  onSubmitUpdate,
}: WorkroomScheduleModalProps) {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const isEdit = schedule !== null;

  const defaultTz = useMemo(() => {
    const initial = schedule?.timezone?.trim();
    if (initial && initial !== "Local") return initial;
    return getBrowserTimezone();
  }, [schedule?.timezone]);

  const timezoneOptions = useMemo(() => buildTimezoneOptions(defaultTz), [defaultTz]);

  const initialForm = useMemo(() => resolveInitialScheduleFormState(schedule), [schedule]);

  const [name, setName] = useState(schedule?.name ?? "");
  const [visualState, setVisualState] = useState<VisualScheduleState>(
    () => initialForm.visualState
  );
  const [cronExpr, setCronExpr] = useState<string>(() => initialForm.cronExpr);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => initialForm.advancedOpen);
  const [usingCustomCron, setUsingCustomCron] = useState<boolean>(
    () => initialForm.usingCustomCron
  );
  const [timezoneSelect, setTimezoneSelect] = useState(() =>
    timezoneOptions.includes(defaultTz) ? defaultTz : CUSTOM_TZ_VALUE
  );
  const [customTimezone, setCustomTimezone] = useState(() =>
    timezoneOptions.includes(defaultTz) ? "" : defaultTz
  );
  const [recipients, setRecipients] = useState<string[]>(() =>
    normalizeInitialRecipients(schedule, workroom)
  );
  const [promptMd, setPromptMd] = useState(schedule?.prompt_md ?? "");
  const [skipIfBusy, setSkipIfBusy] = useState(schedule ? schedule.skip_if_busy : true);
  const [enabled, setEnabled] = useState(schedule ? schedule.enabled : true);
  const [submitting, setSubmitting] = useState(false);
  const [submitErr, setSubmitErr] = useState("");

  const initKey = open ? `${workroom.id}:${schedule?.id ?? "__new__"}` : null;
  const lastInitKeyRef = useRef<string | null>(initKey);
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const workroomRef = useRef(workroom);
  workroomRef.current = workroom;

  // Re-initialize form ONLY when modal opens, closes, or switches to a different room/schedule.
  // Live WS updates that refresh `workroom` / `schedule` object references while the user is
  // typing keep the same `initKey` and MUST NOT wipe in-progress edits.
  useEffect(() => {
    if (!initKey) {
      lastInitKeyRef.current = null;
      return;
    }
    if (lastInitKeyRef.current === initKey) {
      return;
    }
    lastInitKeyRef.current = initKey;
    const curSchedule = scheduleRef.current;
    const curWorkroom = workroomRef.current;
    const nextForm = resolveInitialScheduleFormState(curSchedule);
    const initTz =
      curSchedule?.timezone && curSchedule.timezone !== "Local"
        ? curSchedule.timezone
        : getBrowserTimezone();
    const opts = buildTimezoneOptions(initTz);
    setName(curSchedule?.name ?? "");
    setVisualState(nextForm.visualState);
    setCronExpr(nextForm.cronExpr);
    setAdvancedOpen(nextForm.advancedOpen);
    setUsingCustomCron(nextForm.usingCustomCron);
    setTimezoneSelect(opts.includes(initTz) ? initTz : CUSTOM_TZ_VALUE);
    setCustomTimezone(opts.includes(initTz) ? "" : initTz);
    setRecipients(normalizeInitialRecipients(curSchedule, curWorkroom));
    setPromptMd(curSchedule?.prompt_md ?? "");
    setSkipIfBusy(curSchedule ? curSchedule.skip_if_busy : true);
    setEnabled(curSchedule ? curSchedule.enabled : true);
    setSubmitting(false);
    setSubmitErr("");
  }, [initKey]);

  // Escape closes modal when not submitting.
  useEffect(() => {
    if (!open || submitting || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, submitting, onClose]);

  const effectiveTimezone =
    timezoneSelect === CUSTOM_TZ_VALUE ? customTimezone.trim() : timezoneSelect;

  const cronPreview = useMemo(
    () => evaluateCronPreview(cronExpr, effectiveTimezone, locale),
    [cronExpr, effectiveTimezone, locale]
  );

  const humanSummary = useMemo(
    () =>
      formatHumanScheduleSummary(
        usingCustomCron ? null : visualState,
        cronExpr,
        effectiveTimezone,
        locale
      ),
    [usingCustomCron, visualState, cronExpr, effectiveTimezone, locale]
  );

  const nameRunes = countRunes(name.trim());
  const promptBytes = countUtf8Bytes(promptMd);
  const nameTooLong = nameRunes > SCHEDULE_MAX_NAME_RUNES;
  const promptTooLarge = promptBytes > SCHEDULE_MAX_PROMPT_BYTES;

  const cronErrorText = useMemo(() => {
    if (cronPreview.valid) return "";
    switch (cronPreview.errorCode) {
      case "empty":
        return t("schedules.modal.errCronEmpty");
      case "too_long":
        return t("schedules.modal.errCronTooLong");
      case "invalid_timezone":
        return t("schedules.modal.errTimezoneInvalid", {
          tz: cronPreview.errorDetail ?? effectiveTimezone,
        });
      case "min_gap":
        return t("schedules.modal.errCronMinGap", {
          min: SCHEDULE_MIN_GAP_MINUTES,
          actual: cronPreview.minGapMinutes ?? 1,
        });
      case "never_matches":
        return t("schedules.modal.errCronNeverMatches");
      default:
        return t("schedules.modal.errCronInvalid");
    }
  }, [cronPreview, effectiveTimezone, t]);

  const canSubmit =
    !writesDisabled &&
    !submitting &&
    nameRunes > 0 &&
    !nameTooLong &&
    cronPreview.valid &&
    recipients.length > 0 &&
    promptMd.trim().length > 0 &&
    !promptTooLarge &&
    effectiveTimezone.length > 0;

  const applyVisualUpdate = (updater: (prev: VisualScheduleState) => VisualScheduleState) => {
    const next = updater(visualState);
    setVisualState(next);
    setCronExpr(buildCronFromVisualState(next));
    setUsingCustomCron(false);
  };

  const handleModeChange = (mode: VisualScheduleMode) => {
    applyVisualUpdate((prev) => ({ ...prev, mode }));
  };

  const handleToggleWeekday = (day: number) => {
    applyVisualUpdate((prev) => {
      const current = normalizeWeekdays(prev.weekdays);
      const exists = current.includes(day);
      if (exists && current.length <= 1) {
        // Enforce at least 1 active weekday
        return { ...prev, mode: "weekly", weekdays: current };
      }
      const nextDays = exists
        ? current.filter((d) => d !== day)
        : normalizeWeekdays([...current, day]);
      return { ...prev, mode: "weekly", weekdays: nextDays };
    });
  };

  const handleCronInputChange = (val: string) => {
    setCronExpr(val);
    const parsed = parseCronToVisualState(val);
    if (parsed.matched) {
      setVisualState(parsed.state);
      setUsingCustomCron(false);
    } else {
      setUsingCustomCron(true);
    }
  };

  const performSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitErr("");
    const trimmedName = name.trim();
    const trimmedCron = cronExpr.trim();
    const trimmedTz = effectiveTimezone.trim();

    const res =
      isEdit && schedule
        ? await onSubmitUpdate({
            room_id: workroom.id,
            schedule_id: schedule.id,
            name: trimmedName,
            cron_expr: trimmedCron,
            timezone: trimmedTz,
            recipients,
            prompt_md: promptMd,
            enabled,
            skip_if_busy: skipIfBusy,
          })
        : await onSubmitCreate({
            room_id: workroom.id,
            name: trimmedName,
            cron_expr: trimmedCron,
            timezone: trimmedTz,
            recipients,
            prompt_md: promptMd,
            enabled,
            skip_if_busy: skipIfBusy,
          });

    setSubmitting(false);
    if (res.locked) return;
    if (!res.ok) {
      setSubmitErr(res.error ?? t(isEdit ? "schedules.errUpdate" : "schedules.errCreate"));
      return;
    }
    onClose();
  };

  if (!open) return null;

  const hasLead = Boolean(workroom.lead_coworker_id);
  const controlsDisabled = writesDisabled || submitting;

  const modalNode = (
    <div
      data-testid="workroom-schedule-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center bg-overlay/60 p-0 sm:p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="workroom-schedule-modal"
        className="w-full sm:max-w-xl max-h-[92dvh] sm:max-h-[88vh] rounded-t-2xl sm:rounded-2xl border border-line bg-surface text-fg shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 sm:px-5 py-3.5 border-b border-line-subtle bg-surface-subtle">
          <div className="flex items-center gap-2 min-w-0">
            <div className="h-7 w-7 rounded-lg border border-info-line bg-info-subtle flex items-center justify-center shrink-0">
              <CalendarClock className="h-4 w-4 text-info" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-sm font-semibold text-fg truncate">
                {isEdit ? t("schedules.modal.editTitle") : t("schedules.modal.createTitle")}
              </h2>
              <p className="text-[11px] text-fg-muted truncate">{workroom.title}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t("common.close")}
            className="h-8 w-8 inline-flex items-center justify-center rounded-lg text-fg-muted hover:text-fg hover:bg-hover transition shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form
          id="workroom-schedule-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void performSubmit();
          }}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 sm:px-5 py-4 space-y-4"
        >
          {submitErr && (
            <div
              role="alert"
              data-testid="schedule-modal-submit-error"
              className="rounded-xl border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span className="min-w-0 break-words">{submitErr}</span>
            </div>
          )}

          {/* 1. Schedule Name */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="schedule-name-input" className="text-xs font-medium text-fg">
                {t("schedules.modal.nameLabel")}
              </label>
              <span
                className={`text-[10.5px] tabular-nums ${
                  nameTooLong ? "text-danger font-medium" : "text-fg-muted"
                }`}
              >
                {nameRunes} / {SCHEDULE_MAX_NAME_RUNES}
              </span>
            </div>
            <input
              id="schedule-name-input"
              data-testid="schedule-name-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("schedules.modal.namePlaceholder")}
              className="w-full min-h-10 sm:min-h-9 rounded-lg border border-line bg-input px-3 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </div>

          {/* 2. Human-First Visual Schedule Picker */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">
                {t("schedules.modal.cadenceLabel")}
              </span>
              {usingCustomCron && (
                <span
                  data-testid="schedule-custom-cron-active-badge"
                  className="rounded-full border border-info-line bg-info-subtle px-2 py-0.5 text-[10px] font-medium text-info"
                >
                  {t("schedules.visual.customCronBadge")}
                </span>
              )}
            </div>

            {/* Clean single-row 4-option frequency segmented switcher */}
            <div
              role="tablist"
              aria-label={t("schedules.visual.modeSwitchAria")}
              className="grid grid-cols-4 gap-1 rounded-xl border border-line bg-canvas p-1"
            >
              {MODE_OPTIONS.map((opt) => {
                const isSelected = !usingCustomCron && visualState.mode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-testid={`schedule-mode-${opt.mode}`}
                    disabled={controlsDisabled}
                    onClick={() => handleModeChange(opt.mode)}
                    className={`min-h-9 sm:min-h-8 rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap disabled:opacity-40 transition ${
                      isSelected
                        ? "bg-accent text-accent-fg shadow-xs"
                        : "text-fg-secondary hover:text-fg hover:bg-hover"
                    }`}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>

            {/* Mode-specific Visual Controls */}
            {!usingCustomCron && visualState.mode === "daily" && (
              <ScrollWheelTimePicker
                hour={visualState.hour}
                minute={visualState.minute}
                hourLabel={t("schedules.visual.hourLabel")}
                minuteLabel={t("schedules.visual.minuteLabel")}
                timeHeading={t("schedules.visual.timeHeading")}
                disabled={writesDisabled || submitting}
                onChange={({ hour, minute }) =>
                  applyVisualUpdate((prev) => ({ ...prev, mode: "daily", hour, minute }))
                }
              />
            )}

            {!usingCustomCron && visualState.mode === "weekly" && (
              <div className="space-y-2.5">
                <div className="rounded-xl border border-line bg-canvas px-3 py-2.5 space-y-2">
                  <div
                    role="group"
                    aria-label={t("schedules.visual.weekdaysAria")}
                    className="grid grid-cols-7 gap-1 sm:gap-1.5 justify-items-center"
                  >
                    {VISUAL_WEEKDAY_ORDER.map((day) => {
                      const active = visualState.weekdays.includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          aria-pressed={active}
                          data-testid={`schedule-weekday-${day}`}
                          disabled={controlsDisabled}
                          onClick={() => handleToggleWeekday(day)}
                          className={`h-9 w-9 rounded-full border text-xs font-semibold disabled:opacity-40 transition inline-flex items-center justify-center ${
                            active
                              ? "border-accent bg-accent text-accent-fg shadow-xs"
                              : "border-line bg-surface text-fg-secondary hover:text-fg hover:bg-hover"
                          }`}
                        >
                          {t(WEEKDAY_KEY_MAP[day])}
                        </button>
                      );
                    })}
                  </div>

                  {/* Minimal subtle quick links row */}
                  <div className="flex items-center justify-center gap-3 pt-0.5 text-[11px] text-fg-muted">
                    <button
                      type="button"
                      data-testid="schedule-weekly-quick-weekdays"
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyVisualUpdate((prev) => ({
                          ...prev,
                          mode: "weekly",
                          weekdays: [1, 2, 3, 4, 5],
                        }))
                      }
                      className="hover:text-accent-text hover:underline disabled:opacity-40 transition"
                    >
                      {t("schedules.visual.quickWeekdays")}
                    </button>
                    <span aria-hidden="true" className="text-line-strong">
                      ·
                    </span>
                    <button
                      type="button"
                      data-testid="schedule-weekly-quick-everyday"
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyVisualUpdate((prev) => ({
                          ...prev,
                          mode: "weekly",
                          weekdays: [1, 2, 3, 4, 5, 6, 0],
                        }))
                      }
                      className="hover:text-accent-text hover:underline disabled:opacity-40 transition"
                    >
                      {t("schedules.visual.quickEveryday")}
                    </button>
                    <span aria-hidden="true" className="text-line-strong">
                      ·
                    </span>
                    <button
                      type="button"
                      data-testid="schedule-weekly-quick-weekends"
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyVisualUpdate((prev) => ({
                          ...prev,
                          mode: "weekly",
                          weekdays: [6, 0],
                        }))
                      }
                      className="hover:text-accent-text hover:underline disabled:opacity-40 transition"
                    >
                      {t("schedules.visual.quickWeekends")}
                    </button>
                  </div>
                </div>

                <ScrollWheelTimePicker
                  hour={visualState.hour}
                  minute={visualState.minute}
                  hourLabel={t("schedules.visual.hourLabel")}
                  minuteLabel={t("schedules.visual.minuteLabel")}
                  timeHeading={t("schedules.visual.timeHeading")}
                  disabled={writesDisabled || submitting}
                  onChange={({ hour, minute }) =>
                    applyVisualUpdate((prev) => ({ ...prev, mode: "weekly", hour, minute }))
                  }
                />
              </div>
            )}

            {!usingCustomCron && visualState.mode === "monthly" && (
              <div className="space-y-2.5">
                <div className="rounded-xl border border-line bg-canvas px-3 py-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="schedule-monthly-day-select"
                      className="text-xs font-medium text-fg-secondary"
                    >
                      {t("schedules.visual.monthlyDayLabel")}
                    </label>
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="schedule-monthly-day-dec"
                        aria-label={t("schedules.visual.monthlyDayDecAria")}
                        disabled={controlsDisabled}
                        onClick={() =>
                          applyVisualUpdate((prev) => ({
                            ...prev,
                            mode: "monthly",
                            dayOfMonth: prev.dayOfMonth <= 1 ? 31 : prev.dayOfMonth - 1,
                          }))
                        }
                        className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                      >
                        <Minus className="h-3.5 w-3.5" />
                      </button>
                      <select
                        id="schedule-monthly-day-select"
                        data-testid="schedule-monthly-day-select"
                        disabled={controlsDisabled}
                        value={visualState.dayOfMonth}
                        onChange={(e) =>
                          applyVisualUpdate((prev) => ({
                            ...prev,
                            mode: "monthly",
                            dayOfMonth: Number(e.target.value),
                          }))
                        }
                        className="min-h-8 rounded-lg border border-line bg-input px-2.5 py-1 text-xs font-medium text-fg tabular-nums focus:outline-none focus:border-accent-line disabled:opacity-40"
                      >
                        {DAYS_OF_MONTH.map((d) => (
                          <option key={d} value={d}>
                            {t("schedules.visual.monthlyDayOption", { day: d })}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        data-testid="schedule-monthly-day-inc"
                        aria-label={t("schedules.visual.monthlyDayIncAria")}
                        disabled={controlsDisabled}
                        onClick={() =>
                          applyVisualUpdate((prev) => ({
                            ...prev,
                            mode: "monthly",
                            dayOfMonth: prev.dayOfMonth >= 31 ? 1 : prev.dayOfMonth + 1,
                          }))
                        }
                        className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {visualState.dayOfMonth >= 29 && (
                    <p
                      data-testid="schedule-monthly-short-month-hint"
                      className="flex items-center gap-1.5 text-[11px] text-fg-muted"
                    >
                      <Info className="h-3.5 w-3.5 text-info shrink-0" />
                      <span>{t("schedules.visual.monthlyShortMonthHint")}</span>
                    </p>
                  )}
                </div>

                <ScrollWheelTimePicker
                  hour={visualState.hour}
                  minute={visualState.minute}
                  hourLabel={t("schedules.visual.hourLabel")}
                  minuteLabel={t("schedules.visual.minuteLabel")}
                  timeHeading={t("schedules.visual.timeHeading")}
                  disabled={writesDisabled || submitting}
                  onChange={({ hour, minute }) =>
                    applyVisualUpdate((prev) => ({ ...prev, mode: "monthly", hour, minute }))
                  }
                />
              </div>
            )}

            {!usingCustomCron && visualState.mode === "interval" && (
              <div className="rounded-xl border border-line bg-canvas p-3 space-y-3">
                {/* Unit Switch: Minutes vs Hours */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg-secondary">
                    {t("schedules.visual.intervalUnitLabel")}
                  </span>
                  <div className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5">
                    <button
                      type="button"
                      data-testid="schedule-interval-unit-minutes"
                      aria-pressed={visualState.intervalUnit === "minutes"}
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyVisualUpdate((prev) => ({
                          ...prev,
                          mode: "interval",
                          intervalUnit: "minutes",
                        }))
                      }
                      className={`min-h-7 rounded-md px-2.5 text-[11px] font-medium disabled:opacity-40 transition ${
                        visualState.intervalUnit === "minutes"
                          ? "bg-accent text-accent-fg"
                          : "text-fg-secondary hover:text-fg"
                      }`}
                    >
                      {t("schedules.visual.intervalUnitMinutes")}
                    </button>
                    <button
                      type="button"
                      data-testid="schedule-interval-unit-hours"
                      aria-pressed={visualState.intervalUnit === "hours"}
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyVisualUpdate((prev) => ({
                          ...prev,
                          mode: "interval",
                          intervalUnit: "hours",
                        }))
                      }
                      className={`min-h-7 rounded-md px-2.5 text-[11px] font-medium disabled:opacity-40 transition ${
                        visualState.intervalUnit === "hours"
                          ? "bg-accent text-accent-fg"
                          : "text-fg-secondary hover:text-fg"
                      }`}
                    >
                      {t("schedules.visual.intervalUnitHours")}
                    </button>
                  </div>
                </div>

                {visualState.intervalUnit === "minutes" ? (
                  <div className="grid grid-cols-5 gap-1.5">
                    {INTERVAL_MINUTE_OPTIONS.map((step) => {
                      const active = visualState.intervalMinutes === step;
                      return (
                        <button
                          key={step}
                          type="button"
                          aria-pressed={active}
                          data-testid={`schedule-interval-min-${step}`}
                          disabled={controlsDisabled}
                          onClick={() =>
                            applyVisualUpdate((prev) => ({
                              ...prev,
                              mode: "interval",
                              intervalUnit: "minutes",
                              intervalMinutes: step,
                            }))
                          }
                          className={`min-h-9 rounded-lg border text-xs font-medium tabular-nums disabled:opacity-40 transition ${
                            active
                              ? "border-accent-line bg-accent-subtle text-accent-text"
                              : "border-line bg-surface text-fg-secondary hover:text-fg hover:bg-hover"
                          }`}
                        >
                          {t("schedules.visual.intervalMinChip", { n: step })}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5">
                      {INTERVAL_HOUR_OPTIONS.map((step) => {
                        const active = visualState.intervalHours === step;
                        return (
                          <button
                            key={step}
                            type="button"
                            aria-pressed={active}
                            data-testid={`schedule-interval-hour-${step}`}
                            disabled={controlsDisabled}
                            onClick={() =>
                              applyVisualUpdate((prev) => ({
                                ...prev,
                                mode: "interval",
                                intervalUnit: "hours",
                                intervalHours: step,
                              }))
                            }
                            className={`min-h-9 rounded-lg border text-xs font-medium tabular-nums disabled:opacity-40 transition ${
                              active
                                ? "border-accent-line bg-accent-subtle text-accent-text"
                                : "border-line bg-surface text-fg-secondary hover:text-fg hover:bg-hover"
                            }`}
                          >
                            {t("schedules.visual.intervalHourChip", { n: step })}
                          </button>
                        );
                      })}
                    </div>

                    {/* Minute offset for hourly intervals */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-subtle">
                      <span className="text-[11px] text-fg-muted">
                        {t("schedules.visual.intervalHourMinuteLabel")}
                      </span>
                      <div className="flex items-center gap-1 flex-wrap">
                        {INTERVAL_HOUR_MINUTE_PRESETS.map((m) => {
                          const active = visualState.intervalHourMinute === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              data-testid={`schedule-interval-hour-min-${pad2(m)}`}
                              disabled={controlsDisabled}
                              onClick={() =>
                                applyVisualUpdate((prev) => ({
                                  ...prev,
                                  mode: "interval",
                                  intervalUnit: "hours",
                                  intervalHourMinute: m,
                                }))
                              }
                              className={`min-h-7 rounded-md border px-2 font-mono text-[11px] tabular-nums disabled:opacity-40 transition ${
                                active
                                  ? "border-accent-line bg-accent-subtle text-accent-text font-semibold"
                                  : "border-line bg-surface text-fg-secondary hover:text-fg hover:bg-hover"
                              }`}
                            >
                              :{pad2(m)}
                            </button>
                          );
                        })}
                        <select
                          aria-label={t("schedules.visual.intervalHourMinuteCustomAria")}
                          data-testid="schedule-interval-hour-min-select"
                          disabled={controlsDisabled}
                          value={visualState.intervalHourMinute}
                          onChange={(e) =>
                            applyVisualUpdate((prev) => ({
                              ...prev,
                              mode: "interval",
                              intervalUnit: "hours",
                              intervalHourMinute: Number(e.target.value),
                            }))
                          }
                          className="min-h-7 rounded-md border border-line bg-input px-1.5 font-mono text-[11px] text-fg tabular-nums focus:outline-none focus:border-accent-line disabled:opacity-40"
                        >
                          {MINUTES_0_59.map((m) => (
                            <option key={m} value={m}>
                              :{pad2(m)}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Live Human Preview + Quiet Inline Timezone + Next 3 Runs */}
            {cronPreview.valid ? (
              <div
                data-testid="schedule-cron-preview"
                className="rounded-xl border border-info-line/70 bg-info-subtle/35 px-3 py-2.5 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
                    <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
                    <span data-testid="schedule-cron-description" className="truncate">
                      {humanSummary}
                    </span>
                  </div>

                  {/* Compact unobtrusive Timezone selector */}
                  <div className="inline-flex items-center gap-1 min-w-0 max-w-full">
                    <Globe2 className="h-3 w-3 text-fg-muted shrink-0" />
                    <select
                      id="schedule-timezone-select"
                      data-testid="schedule-timezone-select"
                      aria-label={t("schedules.modal.timezoneLabel")}
                      value={timezoneSelect}
                      onChange={(e) => setTimezoneSelect(e.target.value)}
                      className="h-7 max-w-[160px] rounded-md border border-line-subtle bg-surface/90 px-1.5 text-[11px] text-fg-secondary focus:outline-none focus:border-accent-line truncate"
                    >
                      {timezoneOptions.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                      <option value={CUSTOM_TZ_VALUE}>
                        {t("schedules.modal.timezoneCustomOption")}
                      </option>
                    </select>
                  </div>
                </div>

                {timezoneSelect === CUSTOM_TZ_VALUE && (
                  <input
                    type="text"
                    data-testid="schedule-custom-timezone-input"
                    aria-label={t("schedules.modal.timezoneCustomAria")}
                    value={customTimezone}
                    onChange={(e) => setCustomTimezone(e.target.value)}
                    placeholder="Asia/Shanghai"
                    spellCheck={false}
                    className="w-full min-h-8 rounded-lg border border-line bg-input px-2.5 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                  />
                )}

                <div
                  data-testid="schedule-next-runs"
                  className="space-y-1 pl-5 text-[11px] text-fg-secondary"
                >
                  <div className="text-[10px] font-medium uppercase tracking-wide text-fg-muted">
                    {t("schedules.modal.nextRunsTitle")}
                  </div>
                  <ul className="space-y-0.5 font-mono text-[11px] tabular-nums">
                    {cronPreview.formattedNextRuns.map((label, idx) => (
                      <li key={`${idx}-${label}`} className="flex items-center gap-1.5">
                        <Clock className="h-2.5 w-2.5 text-info shrink-0" />
                        <span>{label}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div
                  role="alert"
                  data-testid="schedule-cron-error"
                  className="rounded-xl border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{cronErrorText}</span>
                </div>

                {/* Keep timezone selector accessible when timezone itself is invalid */}
                <div className="flex items-center gap-2">
                  <Globe2 className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                  <select
                    id="schedule-timezone-select"
                    data-testid="schedule-timezone-select"
                    aria-label={t("schedules.modal.timezoneLabel")}
                    value={timezoneSelect}
                    onChange={(e) => setTimezoneSelect(e.target.value)}
                    className="h-8 flex-1 rounded-lg border border-line bg-input px-2 text-xs text-fg focus:outline-none focus:border-accent-line"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                    <option value={CUSTOM_TZ_VALUE}>
                      {t("schedules.modal.timezoneCustomOption")}
                    </option>
                  </select>
                </div>

                {timezoneSelect === CUSTOM_TZ_VALUE && (
                  <input
                    type="text"
                    data-testid="schedule-custom-timezone-input"
                    aria-label={t("schedules.modal.timezoneCustomAria")}
                    value={customTimezone}
                    onChange={(e) => setCustomTimezone(e.target.value)}
                    placeholder="Asia/Shanghai"
                    spellCheck={false}
                    className="w-full min-h-8 rounded-lg border border-line bg-input px-2.5 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                  />
                )}
              </div>
            )}

            {/* Low-key Collapsible Advanced Custom Cron */}
            <div className="pt-0.5">
              <button
                type="button"
                data-testid="schedule-advanced-cron-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-muted hover:text-fg-secondary transition"
              >
                {advancedOpen ? (
                  <ChevronDown className="h-3 w-3 shrink-0" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0" />
                )}
                <Code2 className="h-3 w-3 shrink-0" />
                <span>{t("schedules.visual.advancedCronToggle")}</span>
              </button>

              {advancedOpen && (
                <div
                  data-testid="schedule-advanced-cron-panel"
                  className="mt-2 rounded-xl border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="schedule-cron-input"
                      className="text-[11px] font-medium text-fg-secondary"
                    >
                      {t("schedules.modal.cronExprLabel")}
                    </label>
                    {usingCustomCron && (
                      <button
                        type="button"
                        data-testid="schedule-return-visual-btn"
                        disabled={controlsDisabled}
                        onClick={() => handleModeChange(visualState.mode)}
                        className="text-[10.5px] font-medium text-accent-text hover:underline disabled:opacity-40"
                      >
                        {t("schedules.visual.returnToVisualBtn")}
                      </button>
                    )}
                  </div>
                  <input
                    id="schedule-cron-input"
                    data-testid="schedule-cron-input"
                    type="text"
                    disabled={controlsDisabled}
                    value={cronExpr}
                    onChange={(e) => handleCronInputChange(e.target.value)}
                    placeholder="0 9 * * 1-5"
                    spellCheck={false}
                    className="w-full min-h-9 rounded-lg border border-line bg-input px-3 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-40"
                  />
                  {usingCustomCron && (
                    <p
                      data-testid="schedule-custom-cron-hint"
                      className="text-[10.5px] text-fg-muted leading-snug"
                    >
                      {t("schedules.visual.customCronPreservedHint")}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 3. Target Members Multi-Select Chips */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg flex items-center gap-1.5">
                <Users className="h-3.5 w-3.5 text-accent-text" />
                <span>{t("schedules.modal.recipientsLabel")}</span>
              </span>
              {recipients.length === 0 && (
                <span className="text-[10.5px] text-danger">
                  {t("schedules.modal.errRecipientsEmpty")}
                </span>
              )}
            </div>
            <div
              className="flex flex-wrap gap-1.5"
              role="group"
              aria-label={t("schedules.modal.recipientsLabel")}
            >
              <button
                type="button"
                data-testid="schedule-recipient-all"
                aria-pressed={recipients.includes("all")}
                onClick={() =>
                  setRecipients((prev) => toggleScheduleRecipientSelection(prev, "all"))
                }
                className={`min-h-8 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  recipients.includes("all")
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line bg-canvas hover:bg-hover text-fg-secondary"
                }`}
              >
                <span className="font-mono">@all</span>
                <span className="text-[10.5px] opacity-80">
                  ({t("schedules.modal.allMembers")})
                </span>
              </button>

              {hasLead && (
                <button
                  type="button"
                  data-testid="schedule-recipient-lead"
                  aria-pressed={recipients.includes("lead")}
                  onClick={() =>
                    setRecipients((prev) => toggleScheduleRecipientSelection(prev, "lead"))
                  }
                  className={`min-h-8 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                    recipients.includes("lead")
                      ? "border-accent-line bg-accent-subtle text-accent-text"
                      : "border-line bg-canvas hover:bg-hover text-fg-secondary"
                  }`}
                >
                  <Star className="h-3 w-3 fill-current shrink-0" />
                  <span className="font-mono">@lead</span>
                </button>
              )}

              {workroom.members.map((member) => {
                const selected = recipients.includes(member.coworker_id.toLowerCase());
                const token = getCoworkerColorToken(member.color, member.coworker_id);
                return (
                  <button
                    key={member.coworker_id}
                    type="button"
                    data-testid={`schedule-recipient-${member.coworker_id}`}
                    aria-pressed={selected}
                    onClick={() =>
                      setRecipients((prev) =>
                        toggleScheduleRecipientSelection(prev, member.coworker_id)
                      )
                    }
                    className={`min-h-8 inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                      selected
                        ? "border-accent-line bg-accent-subtle text-accent-text"
                        : "border-line bg-canvas hover:bg-hover text-fg-secondary"
                    }`}
                  >
                    <span
                      className={`h-4 w-4 rounded text-[9.5px] font-semibold border inline-flex items-center justify-center shrink-0 ${token.avatar}`}
                    >
                      {member.avatar?.trim() ||
                        getCoworkerInitials(member.display_name, member.coworker_id)}
                    </span>
                    <span className="truncate max-w-[120px]">{member.display_name}</span>
                    <span className="font-mono text-[10.5px] opacity-75">
                      @{member.coworker_id}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Prompt Markdown */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="schedule-prompt-input" className="text-xs font-medium text-fg">
                {t("schedules.modal.promptLabel")}
              </label>
              <span
                className={`text-[10.5px] tabular-nums ${
                  promptTooLarge ? "text-danger font-medium" : "text-fg-muted"
                }`}
              >
                {promptBytes.toLocaleString()} / {SCHEDULE_MAX_PROMPT_BYTES.toLocaleString()} B
              </span>
            </div>
            <textarea
              id="schedule-prompt-input"
              data-testid="schedule-prompt-input"
              rows={4}
              value={promptMd}
              onChange={(e) => setPromptMd(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
                  e.preventDefault();
                  void performSubmit();
                }
              }}
              placeholder={t("schedules.modal.promptPlaceholder")}
              className="w-full rounded-xl border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y leading-relaxed"
            />
            <p className="text-[10.5px] text-fg-muted">{t("schedules.modal.promptHint")}</p>
          </div>

          {/* 5. Options: Skip If Busy & Enabled */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className="flex items-start gap-2 rounded-xl border border-line-subtle bg-canvas px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="schedule-skip-busy-checkbox"
                checked={skipIfBusy}
                onChange={(e) => setSkipIfBusy(e.target.checked)}
                className="mt-0.5 rounded border-line accent-accent shrink-0"
              />
              <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                <span className="text-xs font-medium text-fg">
                  {t("schedules.modal.skipBusyLabel")}
                </span>
                <span className="text-[10.5px] text-fg-muted leading-snug">
                  {t("schedules.modal.skipBusyHint")}
                </span>
              </span>
            </label>

            <label className="flex items-start gap-2 rounded-xl border border-line-subtle bg-canvas px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="schedule-enabled-checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="mt-0.5 rounded border-line accent-accent shrink-0"
              />
              <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                <span className="text-xs font-medium text-fg">
                  {t("schedules.modal.enabledLabel")}
                </span>
                <span className="text-[10.5px] text-fg-muted leading-snug">
                  {t("schedules.modal.enabledHint")}
                </span>
              </span>
            </label>
          </div>
        </form>

        {/* Sticky Footer */}
        <div className="shrink-0 px-4 sm:px-5 py-3 border-t border-line-subtle bg-surface-subtle safe-pb flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="min-h-10 sm:min-h-8 rounded-lg border border-line bg-surface hover:bg-hover px-3.5 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            form="workroom-schedule-form"
            data-testid="schedule-submit-btn"
            disabled={!canSubmit}
            className="min-h-10 sm:min-h-8 inline-flex items-center justify-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 text-xs font-semibold text-accent-fg transition"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>
              {isEdit ? t("schedules.modal.saveBtn") : t("schedules.modal.createBtn")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
