import { translate, type Locale } from "../../i18n/index.js";
import { describeCronExpr, parseCronExpr, type ParsedCronExpr } from "./cronPreview.js";

export type VisualScheduleMode = "daily" | "weekly" | "monthly" | "interval";
export type VisualIntervalUnit = "minutes" | "hours";

export interface VisualScheduleState {
  mode: VisualScheduleMode;
  hour: number; // 0..23
  minute: number; // 0..59
  weekdays: number[]; // unique subset of 0..6 (0=Sun, 1=Mon..6=Sat), ordered Mon..Sun
  dayOfMonth: number; // 1..31
  intervalUnit: VisualIntervalUnit;
  intervalMinutes: number; // 5 | 10 | 15 | 20 | 30
  intervalHours: number; // 1 | 2 | 3 | 4 | 6 | 8 | 12
  intervalHourMinute: number; // 0..59
}

/** Mon..Sun visual display order (1=Mon .. 6=Sat, 0=Sun). */
export const VISUAL_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const INTERVAL_MINUTE_OPTIONS = [5, 10, 15, 20, 30] as const;
export const INTERVAL_HOUR_OPTIONS = [1, 2, 3, 4, 6, 8, 12] as const;
export const INTERVAL_HOUR_MINUTE_PRESETS = [0, 15, 30, 45] as const;

export const DEFAULT_VISUAL_SCHEDULE_STATE: VisualScheduleState = {
  mode: "daily",
  hour: 9,
  minute: 0,
  weekdays: [1, 2, 3, 4, 5],
  dayOfMonth: 1,
  intervalUnit: "minutes",
  intervalMinutes: 15,
  intervalHours: 1,
  intervalHourMinute: 0,
};

function clampInt(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function normalizeWeekdays(days: ReadonlyArray<number>): number[] {
  const seen = new Set<number>();
  for (const d of days) {
    const norm = d === 7 ? 0 : d;
    if (Number.isInteger(norm) && norm >= 0 && norm <= 6) {
      seen.add(norm);
    }
  }
  const ordered = VISUAL_WEEKDAY_ORDER.filter((d) => seen.has(d));
  return ordered.length > 0 ? ordered : [1];
}

function singleTrueIndex(bits: boolean[], minVal: number, maxVal: number): number | null {
  let found: number | null = null;
  for (let i = minVal; i <= maxVal; i += 1) {
    if (bits[i]) {
      if (found !== null) return null;
      found = i;
    }
  }
  return found;
}

function allTrue(bits: boolean[], minVal: number, maxVal: number): boolean {
  for (let i = minVal; i <= maxVal; i += 1) {
    if (!bits[i]) return false;
  }
  return true;
}

function collectTrueIndices(bits: boolean[], minVal: number, maxVal: number): number[] {
  const out: number[] = [];
  for (let i = minVal; i <= maxVal; i += 1) {
    if (bits[i]) out.push(i);
  }
  return out;
}

function matchesExactStepFromZero(bits: boolean[], maxVal: number, step: number): boolean {
  if (step <= 0) return false;
  for (let i = 0; i <= maxVal; i += 1) {
    const expected = i % step === 0;
    if (Boolean(bits[i]) !== expected) return false;
  }
  return true;
}

export type ParseCronToVisualResult =
  | { matched: true; state: VisualScheduleState }
  | { matched: false; fallbackState: VisualScheduleState };

/**
 * Losslessly parses standard 5-field Cron expressions (and @hourly/@daily/@weekdays/@weekly
 * aliases, plus dow=7 for Sunday) into VisualScheduleState.
 *
 * Complex expressions (e.g. `0 9,18 * * *`, `0 9 1,15 * *`, month filters, or `<5m` steps)
 * return `{ matched: false }` so the modal automatically reveals Advanced Custom Cron without
 * mutating or destroying the user's expression.
 */
export function parseCronToVisualState(cronExpr: string): ParseCronToVisualResult {
  const parsed = parseCronExpr(cronExpr);
  if (!parsed.ok) {
    return { matched: false, fallbackState: { ...DEFAULT_VISUAL_SCHEDULE_STATE } };
  }
  const sch: ParsedCronExpr = parsed.schedule;
  const allMonths = allTrue(sch.months, 1, 12);
  if (!allMonths) {
    return { matched: false, fallbackState: { ...DEFAULT_VISUAL_SCHEDULE_STATE } };
  }

  const allHours = allTrue(sch.hours, 0, 23);
  const allDom = sch.domStar || allTrue(sch.dom, 1, 31);
  const allDow = sch.dowStar || allTrue(sch.dow, 0, 6);
  const everyDay = allDom && allDow;

  // 1. Interval minutes: */5, */10, */15, */20, */30 * * * *
  if (allHours && everyDay) {
    for (const step of INTERVAL_MINUTE_OPTIONS) {
      if (matchesExactStepFromZero(sch.minutes, 59, step)) {
        return {
          matched: true,
          state: {
            ...DEFAULT_VISUAL_SCHEDULE_STATE,
            mode: "interval",
            intervalUnit: "minutes",
            intervalMinutes: step,
          },
        };
      }
    }
  }

  const singleMin = singleTrueIndex(sch.minutes, 0, 59);
  const singleHour = singleTrueIndex(sch.hours, 0, 23);

  // 2. Interval hours: M * * * * (every 1h) or M */N * * * (N in 1,2,3,4,6,8,12)
  if (singleMin !== null && everyDay) {
    if (allHours) {
      return {
        matched: true,
        state: {
          ...DEFAULT_VISUAL_SCHEDULE_STATE,
          mode: "interval",
          intervalUnit: "hours",
          intervalHours: 1,
          intervalHourMinute: singleMin,
        },
      };
    }
    for (const step of INTERVAL_HOUR_OPTIONS) {
      if (step > 1 && matchesExactStepFromZero(sch.hours, 23, step)) {
        return {
          matched: true,
          state: {
            ...DEFAULT_VISUAL_SCHEDULE_STATE,
            mode: "interval",
            intervalUnit: "hours",
            intervalHours: step,
            intervalHourMinute: singleMin,
          },
        };
      }
    }
  }

  // 3. Daily / Weekly / Monthly at exact HH:MM
  if (singleMin !== null && singleHour !== null) {
    // Daily: M H * * * (or all 7 days selected)
    if (everyDay) {
      return {
        matched: true,
        state: {
          ...DEFAULT_VISUAL_SCHEDULE_STATE,
          mode: "daily",
          hour: singleHour,
          minute: singleMin,
        },
      };
    }

    // Weekly: M H * * <dow> (strictly 1..6 days; 7 days is handled as daily above)
    if (allDom && !sch.dowStar) {
      const activeDays = collectTrueIndices(sch.dow, 0, 6);
      if (activeDays.length >= 1 && activeDays.length <= 6) {
        return {
          matched: true,
          state: {
            ...DEFAULT_VISUAL_SCHEDULE_STATE,
            mode: "weekly",
            hour: singleHour,
            minute: singleMin,
            weekdays: normalizeWeekdays(activeDays),
          },
        };
      }
    }

    // Monthly: M H <dom> * * (single day 1..31)
    if (!sch.domStar && allDow) {
      const singleDom = singleTrueIndex(sch.dom, 1, 31);
      if (singleDom !== null) {
        return {
          matched: true,
          state: {
            ...DEFAULT_VISUAL_SCHEDULE_STATE,
            mode: "monthly",
            hour: singleHour,
            minute: singleMin,
            dayOfMonth: singleDom,
          },
        };
      }
    }
  }

  return { matched: false, fallbackState: { ...DEFAULT_VISUAL_SCHEDULE_STATE } };
}

/**
 * Formats a non-empty subset of cron weekdays (0=Sun..6=Sat) into concise canonical syntax
 * like `1-5`, `1,3,5`, `0,6`, or `0`.
 */
function formatCronDowField(weekdays: ReadonlyArray<number>): string {
  const unique = Array.from(new Set(normalizeWeekdays(weekdays)));
  if (unique.length >= 7) return "*";

  // Sort numerically (0..6), except keep Mon..Sat..Sun intuitive when contiguous Mon-Fri etc.
  const asc = [...unique].sort((a, b) => a - b);
  // Check if weekdays are exactly Mon..Fri -> "1-5"
  if (asc.length === 5 && asc[0] === 1 && asc[4] === 5) {
    return "1-5";
  }

  // Collapse contiguous runs of >= 3 into a-b
  const segments: string[] = [];
  let i = 0;
  while (i < asc.length) {
    let j = i;
    while (j + 1 < asc.length && asc[j + 1] === asc[j]! + 1) {
      j += 1;
    }
    const runLen = j - i + 1;
    if (runLen >= 3) {
      segments.push(`${asc[i]}-${asc[j]}`);
    } else {
      for (let k = i; k <= j; k += 1) {
        segments.push(String(asc[k]));
      }
    }
    i = j + 1;
  }
  return segments.join(",");
}

/**
 * Compiles VisualScheduleState into the cleanest canonical 5-field Cron expression.
 */
export function buildCronFromVisualState(state: VisualScheduleState): string {
  const hour = clampInt(state.hour, 0, 23);
  const minute = clampInt(state.minute, 0, 59);

  switch (state.mode) {
    case "daily":
      return `${minute} ${hour} * * *`;
    case "weekly": {
      const dow = formatCronDowField(state.weekdays);
      return `${minute} ${hour} * * ${dow}`;
    }
    case "monthly": {
      const dom = clampInt(state.dayOfMonth, 1, 31);
      return `${minute} ${hour} ${dom} * *`;
    }
    case "interval": {
      if (state.intervalUnit === "minutes") {
        const step = INTERVAL_MINUTE_OPTIONS.includes(
          state.intervalMinutes as (typeof INTERVAL_MINUTE_OPTIONS)[number]
        )
          ? state.intervalMinutes
          : Math.max(5, clampInt(state.intervalMinutes, 5, 30));
        return `*/${step} * * * *`;
      }
      const hours = INTERVAL_HOUR_OPTIONS.includes(
        state.intervalHours as (typeof INTERVAL_HOUR_OPTIONS)[number]
      )
        ? state.intervalHours
        : 1;
      const offsetMin = clampInt(state.intervalHourMinute, 0, 59);
      if (hours === 1) {
        return `${offsetMin} * * * *`;
      }
      return `${offsetMin} */${hours} * * *`;
    }
  }
}

const EN_SHORT_DAYS: Record<number, string> = {
  0: "Sun",
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
};

const ZH_SHORT_DAYS: Record<number, string> = {
  0: "日",
  1: "一",
  2: "二",
  3: "三",
  4: "四",
  5: "五",
  6: "六",
};

function formatHumanWeekdays(weekdays: ReadonlyArray<number>, locale: Locale): string {
  const ordered = normalizeWeekdays(weekdays);
  if (ordered.length === 7) {
    return locale === "zh-CN" ? "每天" : "Every day";
  }
  const isWeekdays =
    ordered.length === 5 &&
    ordered[0] === 1 &&
    ordered[1] === 2 &&
    ordered[2] === 3 &&
    ordered[3] === 4 &&
    ordered[4] === 5;
  if (isWeekdays) {
    return translate(locale, "schedules.visual.summaryWeekdays");
  }
  const isWeekends = ordered.length === 2 && ordered[0] === 6 && ordered[1] === 0;
  if (isWeekends) {
    return translate(locale, "schedules.visual.summaryWeekends");
  }
  if (locale === "zh-CN") {
    return `每周${ordered.map((d) => ZH_SHORT_DAYS[d]!).join("、")}`;
  }
  return ordered.map((d) => EN_SHORT_DAYS[d]!).join(", ");
}

/**
 * Generates a natural, human-first schedule summary in zh-CN / en
 * (e.g. "每天 03:45" / "Every day at 03:45", "每周一至周五 09:00" / "Weekdays at 09:00").
 */
export function formatHumanScheduleSummary(
  state: VisualScheduleState | null,
  cronExpr: string,
  _timezone: string,
  locale: Locale = "en"
): string {
  let effectiveState = state;
  if (!effectiveState) {
    const parsed = parseCronToVisualState(cronExpr);
    if (parsed.matched) {
      effectiveState = parsed.state;
    }
  }

  if (!effectiveState) {
    return describeCronExpr(cronExpr, locale);
  }

  const time = `${pad2(clampInt(effectiveState.hour, 0, 23))}:${pad2(clampInt(effectiveState.minute, 0, 59))}`;

  switch (effectiveState.mode) {
    case "daily":
      return translate(locale, "schedules.visual.summaryDailyAt", { time });
    case "weekly": {
      const ordered = normalizeWeekdays(effectiveState.weekdays);
      if (ordered.length === 7) {
        return translate(locale, "schedules.visual.summaryDailyAt", { time });
      }
      const days = formatHumanWeekdays(ordered, locale);
      return translate(locale, "schedules.human.dowAt", { days, time });
    }
    case "monthly":
      return translate(locale, "schedules.human.monthlyAt", {
        day: clampInt(effectiveState.dayOfMonth, 1, 31),
        time,
      });
    case "interval": {
      if (effectiveState.intervalUnit === "minutes") {
        return translate(locale, "schedules.human.everyNMinutes", {
          n: effectiveState.intervalMinutes,
        });
      }
      const min = clampInt(effectiveState.intervalHourMinute, 0, 59);
      if (effectiveState.intervalHours === 1) {
        return min === 0
          ? translate(locale, "schedules.human.hourly")
          : translate(locale, "schedules.human.hourlyAtMin", { minute: pad2(min) });
      }
      return min === 0
        ? translate(locale, "schedules.human.everyNHours", { n: effectiveState.intervalHours })
        : translate(locale, "schedules.human.everyNHoursAtMin", {
            n: effectiveState.intervalHours,
            minute: pad2(min),
          });
    }
  }
}
