import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CalendarClock, Loader2, X } from "lucide-react";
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
  buildCronFromVisualState,
  formatHumanScheduleSummary,
  normalizeWeekdays,
  parseCronToVisualState,
  type VisualScheduleMode,
  type VisualScheduleState,
} from "./scheduleVisual.js";
import {
  CUSTOM_TZ_VALUE,
  normalizeInitialRecipients,
  resolveInitialScheduleFormState,
  toggleScheduleRecipientSelection,
} from "./workroomScheduleHelpers.js";
import { renderScheduleCadenceSection } from "./WorkroomScheduleCadenceSection.js";
import { renderScheduleRecipientsSection } from "./WorkroomScheduleRecipientsSection.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

export { toggleScheduleRecipientSelection } from "./workroomScheduleHelpers.js";

export interface WorkroomScheduleModalProps {
  open: boolean;
  workroom: WorkroomSummary;
  schedule: WorkroomSchedule | null;
  writesDisabled?: boolean;
  onClose: () => void;
  onSubmitCreate: (
    req: CreateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  onSubmitUpdate: (
    req: UpdateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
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

  useEffect(() => {
    if (!initKey) {
      lastInitKeyRef.current = null;
      return;
    }
    if (lastInitKeyRef.current === initKey) return;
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

  useMobileBackLayer({
    id: "workroom-schedule-modal",
    active: open,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!submitting) {
        onClose();
      }
    },
  });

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

          {renderScheduleCadenceSection({
            t,
            visualState,
            cronExpr,
            usingCustomCron,
            advancedOpen,
            controlsDisabled,
            cronPreview,
            cronErrorText,
            humanSummary,
            timezoneSelect,
            customTimezone,
            timezoneOptions,
            onModeChange: handleModeChange,
            onApplyVisualUpdate: applyVisualUpdate,
            onToggleWeekday: handleToggleWeekday,
            onTimezoneSelectChange: setTimezoneSelect,
            onCustomTimezoneChange: setCustomTimezone,
            onToggleAdvancedOpen: () => setAdvancedOpen((prev) => !prev),
            onCronInputChange: handleCronInputChange,
          })}

          {renderScheduleRecipientsSection({
            t,
            workroom,
            recipients,
            onToggleRecipient: (token) =>
              setRecipients((prev) => toggleScheduleRecipientSelection(prev, token)),
          })}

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
