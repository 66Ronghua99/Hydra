import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Globe2,
  Info,
  Minus,
  Plus,
} from "lucide-react";
import type { CronPreviewResult } from "./cronPreview.js";
import {
  INTERVAL_HOUR_MINUTE_PRESETS,
  INTERVAL_HOUR_OPTIONS,
  INTERVAL_MINUTE_OPTIONS,
  VISUAL_WEEKDAY_ORDER,
  type VisualScheduleMode,
  type VisualScheduleState,
} from "./scheduleVisual.js";
import { ScrollWheelTimePicker } from "./ScrollWheelTimePicker.js";
import {
  CUSTOM_TZ_VALUE,
  DAYS_OF_MONTH,
  MINUTES_0_59,
  MODE_OPTIONS,
  WEEKDAY_KEY_MAP,
  pad2,
} from "./workroomScheduleHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

export function renderScheduleCadenceSection(opts: {
  t: TranslateFn;
  visualState: VisualScheduleState;
  cronExpr: string;
  usingCustomCron: boolean;
  advancedOpen: boolean;
  controlsDisabled: boolean;
  cronPreview: CronPreviewResult;
  cronErrorText: string;
  humanSummary: string;
  timezoneSelect: string;
  customTimezone: string;
  timezoneOptions: ReadonlyArray<string>;
  onModeChange: (mode: VisualScheduleMode) => void;
  onApplyVisualUpdate: (updater: (prev: VisualScheduleState) => VisualScheduleState) => void;
  onToggleWeekday: (day: number) => void;
  onTimezoneSelectChange: (tz: string) => void;
  onCustomTimezoneChange: (tz: string) => void;
  onToggleAdvancedOpen: () => void;
  onCronInputChange: (val: string) => void;
}) {
  const {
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
    onModeChange,
    onApplyVisualUpdate,
    onToggleWeekday,
    onTimezoneSelectChange,
    onCustomTimezoneChange,
    onToggleAdvancedOpen,
    onCronInputChange,
  } = opts;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg">{t("schedules.modal.cadenceLabel")}</span>
        {usingCustomCron && (
          <span
            data-testid="schedule-custom-cron-active-badge"
            className="rounded-full border border-info-line bg-info-subtle px-2 py-0.5 text-[10px] font-medium text-info"
          >
            {t("schedules.visual.customCronBadge")}
          </span>
        )}
      </div>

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
              onClick={() => onModeChange(opt.mode)}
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

      {!usingCustomCron && visualState.mode === "daily" && (
        <ScrollWheelTimePicker
          hour={visualState.hour}
          minute={visualState.minute}
          hourLabel={t("schedules.visual.hourLabel")}
          minuteLabel={t("schedules.visual.minuteLabel")}
          timeHeading={t("schedules.visual.timeHeading")}
          disabled={controlsDisabled}
          onChange={({ hour, minute }) =>
            onApplyVisualUpdate((prev) => ({ ...prev, mode: "daily", hour, minute }))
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
                    onClick={() => onToggleWeekday(day)}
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

            <div className="flex items-center justify-center gap-3 pt-0.5 text-[11px] text-fg-muted">
              <button
                type="button"
                data-testid="schedule-weekly-quick-weekdays"
                disabled={controlsDisabled}
                onClick={() =>
                  onApplyVisualUpdate((prev) => ({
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
                  onApplyVisualUpdate((prev) => ({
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
                  onApplyVisualUpdate((prev) => ({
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
            disabled={controlsDisabled}
            onChange={({ hour, minute }) =>
              onApplyVisualUpdate((prev) => ({ ...prev, mode: "weekly", hour, minute }))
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
                    onApplyVisualUpdate((prev) => ({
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
                    onApplyVisualUpdate((prev) => ({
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
                    onApplyVisualUpdate((prev) => ({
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
            disabled={controlsDisabled}
            onChange={({ hour, minute }) =>
              onApplyVisualUpdate((prev) => ({ ...prev, mode: "monthly", hour, minute }))
            }
          />
        </div>
      )}

      {!usingCustomCron && visualState.mode === "interval" && (
        <div className="rounded-xl border border-line bg-canvas p-3 space-y-3">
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
                  onApplyVisualUpdate((prev) => ({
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
                  onApplyVisualUpdate((prev) => ({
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
                      onApplyVisualUpdate((prev) => ({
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
                        onApplyVisualUpdate((prev) => ({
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
                          onApplyVisualUpdate((prev) => ({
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
                      onApplyVisualUpdate((prev) => ({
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

            <div className="inline-flex items-center gap-1 min-w-0 max-w-full">
              <Globe2 className="h-3 w-3 text-fg-muted shrink-0" />
              <select
                id="schedule-timezone-select"
                data-testid="schedule-timezone-select"
                aria-label={t("schedules.modal.timezoneLabel")}
                value={timezoneSelect}
                onChange={(e) => onTimezoneSelectChange(e.target.value)}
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
              onChange={(e) => onCustomTimezoneChange(e.target.value)}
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

          <div className="flex items-center gap-2">
            <Globe2 className="h-3.5 w-3.5 text-fg-muted shrink-0" />
            <select
              id="schedule-timezone-select"
              data-testid="schedule-timezone-select"
              aria-label={t("schedules.modal.timezoneLabel")}
              value={timezoneSelect}
              onChange={(e) => onTimezoneSelectChange(e.target.value)}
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
              onChange={(e) => onCustomTimezoneChange(e.target.value)}
              placeholder="Asia/Shanghai"
              spellCheck={false}
              className="w-full min-h-8 rounded-lg border border-line bg-input px-2.5 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          )}
        </div>
      )}

      <div className="pt-0.5">
        <button
          type="button"
          data-testid="schedule-advanced-cron-toggle"
          aria-expanded={advancedOpen}
          onClick={onToggleAdvancedOpen}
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
                  onClick={() => onModeChange(visualState.mode)}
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
              onChange={(e) => onCronInputChange(e.target.value)}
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
  );
}
