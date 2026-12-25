import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Globe2,
  Loader2,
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
  SCHEDULE_CRON_PRESETS,
  SCHEDULE_MAX_NAME_RUNES,
  SCHEDULE_MAX_PROMPT_BYTES,
  SCHEDULE_MIN_GAP_MINUTES,
  buildTimezoneOptions,
  countRunes,
  countUtf8Bytes,
  evaluateCronPreview,
  getBrowserTimezone,
  matchPresetId,
} from "./cronPreview.js";
import { getCoworkerColorToken, getCoworkerInitials } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

const CUSTOM_TZ_VALUE = "__custom__";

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

  const [name, setName] = useState(schedule?.name ?? "");
  const [cronExpr, setCronExpr] = useState(schedule?.cron_expr ?? "0 9 * * 1-5");
  const [selectedPreset, setSelectedPreset] = useState(() =>
    matchPresetId(schedule?.cron_expr ?? "0 9 * * 1-5")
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
    const initCron = curSchedule?.cron_expr ?? "0 9 * * 1-5";
    const initTz =
      curSchedule?.timezone && curSchedule.timezone !== "Local"
        ? curSchedule.timezone
        : getBrowserTimezone();
    const opts = buildTimezoneOptions(initTz);
    setName(curSchedule?.name ?? "");
    setCronExpr(initCron);
    setSelectedPreset(matchPresetId(initCron));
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

  const handleSelectPreset = (presetId: string, expr: string) => {
    setSelectedPreset(presetId);
    if (expr) {
      setCronExpr(expr);
    }
  };

  const handleCronInputChange = (val: string) => {
    setCronExpr(val);
    setSelectedPreset(matchPresetId(val));
  };

  const performSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitErr("");
    const trimmedName = name.trim();
    const trimmedCron = cronExpr.trim();
    const trimmedTz = effectiveTimezone.trim();

    const res = isEdit && schedule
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
          className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4 space-y-4"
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

          {/* 2. Cadence Presets + Cron Input + Real-time Preview */}
          <div className="space-y-2">
            <label htmlFor="schedule-cron-input" className="text-xs font-medium text-fg block">
              {t("schedules.modal.cadenceLabel")}
            </label>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("schedules.modal.presetsAria")}>
              {SCHEDULE_CRON_PRESETS.map((preset) => {
                const isSelected = selectedPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`schedule-preset-${preset.id}`}
                    onClick={() => handleSelectPreset(preset.id, preset.expr)}
                    className={`min-h-8 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      isSelected
                        ? "border-accent-line bg-accent-subtle text-accent-text"
                        : "border-line bg-canvas hover:bg-hover text-fg-secondary hover:text-fg"
                    }`}
                  >
                    {t(preset.labelKey)}
                  </button>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-0.5">
              <div className="space-y-1">
                <span className="text-[11px] text-fg-muted block">
                  {t("schedules.modal.cronExprLabel")}
                </span>
                <input
                  id="schedule-cron-input"
                  data-testid="schedule-cron-input"
                  type="text"
                  value={cronExpr}
                  onChange={(e) => handleCronInputChange(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  spellCheck={false}
                  className="w-full min-h-10 sm:min-h-9 rounded-lg border border-line bg-input px-3 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="schedule-timezone-select"
                  className="text-[11px] text-fg-muted flex items-center gap-1"
                >
                  <Globe2 className="h-3 w-3 shrink-0" />
                  <span>{t("schedules.modal.timezoneLabel")}</span>
                </label>
                <select
                  id="schedule-timezone-select"
                  data-testid="schedule-timezone-select"
                  value={timezoneSelect}
                  onChange={(e) => setTimezoneSelect(e.target.value)}
                  className="w-full min-h-10 sm:min-h-9 rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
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
                className="w-full min-h-9 rounded-lg border border-line bg-input px-3 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
              />
            )}

            {/* Live Validation / Next 3 Runs Preview */}
            {cronPreview.valid ? (
              <div
                data-testid="schedule-cron-preview"
                className="rounded-xl border border-info-line/70 bg-info-subtle/40 px-3 py-2.5 space-y-1.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                  <CheckCircle2 className="h-3.5 w-3.5 text-success shrink-0" />
                  <span data-testid="schedule-cron-description">{cronPreview.description}</span>
                  <span className="text-[10.5px] font-mono text-fg-muted ml-auto shrink-0">
                    {cronPreview.resolvedTimezone}
                  </span>
                </div>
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
              <div
                role="alert"
                data-testid="schedule-cron-error"
                className="rounded-xl border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>{cronErrorText}</span>
              </div>
            )}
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
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("schedules.modal.recipientsLabel")}>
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
            <p className="text-[10.5px] text-fg-muted">
              {t("schedules.modal.promptHint")}
            </p>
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
