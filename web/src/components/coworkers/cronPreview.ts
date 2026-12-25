import { translate, type Locale } from "../../i18n/index.js";

export const SCHEDULE_MIN_GAP_MINUTES = 5;
export const SCHEDULE_MAX_NAME_RUNES = 100;
export const SCHEDULE_MAX_PROMPT_BYTES = 8192;
export const SCHEDULE_MAX_CRON_BYTES = 128;

export interface CronPreset {
  id: string;
  expr: string;
  labelKey:
    | "schedules.preset.every15m"
    | "schedules.preset.hourly"
    | "schedules.preset.every6h"
    | "schedules.preset.daily0900"
    | "schedules.preset.weekdays0900"
    | "schedules.preset.weeklyMon0900"
    | "schedules.preset.custom";
}

export const SCHEDULE_CRON_PRESETS: ReadonlyArray<CronPreset> = [
  { id: "every15m", expr: "*/15 * * * *", labelKey: "schedules.preset.every15m" },
  { id: "hourly", expr: "0 * * * *", labelKey: "schedules.preset.hourly" },
  { id: "every6h", expr: "0 */6 * * *", labelKey: "schedules.preset.every6h" },
  { id: "daily0900", expr: "0 9 * * *", labelKey: "schedules.preset.daily0900" },
  { id: "weekdays0900", expr: "0 9 * * 1-5", labelKey: "schedules.preset.weekdays0900" },
  { id: "weeklyMon0900", expr: "0 9 * * 1", labelKey: "schedules.preset.weeklyMon0900" },
  { id: "custom", expr: "", labelKey: "schedules.preset.custom" },
];

export const COMMON_IANA_TIMEZONES: ReadonlyArray<string> = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Australia/Sydney",
];

const CRON_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekdays": "0 9 * * 1-5",
  "@weekly": "0 0 * * 0",
};

export interface ParsedCronExpr {
  raw: string;
  normalized: string;
  fields: [string, string, string, string, string];
  minutes: boolean[]; // 0..59
  hours: boolean[]; // 0..23
  dom: boolean[]; // 1..31
  months: boolean[]; // 1..12
  dow: boolean[]; // 0..6 (0=Sunday)
  domStar: boolean;
  dowStar: boolean;
}

export type CronValidationErrorCode =
  | "empty"
  | "too_long"
  | "invalid_syntax"
  | "never_matches"
  | "invalid_timezone"
  | "min_gap";

export interface CronPreviewResult {
  valid: boolean;
  errorCode?: CronValidationErrorCode;
  errorDetail?: string;
  minGapMinutes?: number;
  description: string;
  nextRuns: number[]; // Unix ms timestamps
  formattedNextRuns: string[];
  resolvedTimezone: string;
}

export function getBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && isValidIanaTimezone(tz)) return tz;
  } catch {
    // fallback below
  }
  return "UTC";
}

export function isValidIanaTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  if (trimmed === "UTC" || trimmed === "Local") return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function resolveEffectiveTimezone(tz: string | undefined): string {
  const trimmed = (tz ?? "").trim();
  if (!trimmed || trimmed === "Local") {
    return getBrowserTimezone();
  }
  return trimmed;
}

export function buildTimezoneOptions(currentTz?: string): string[] {
  const local = getBrowserTimezone();
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (tz: string) => {
    const t = tz.trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  push(local);
  if (currentTz && isValidIanaTimezone(currentTz) && currentTz !== "Local") {
    push(currentTz);
  }
  for (const tz of COMMON_IANA_TIMEZONES) {
    push(tz);
  }
  return out;
}

export function countUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

export function countRunes(text: string): number {
  return Array.from(text).length;
}

function parseStrictInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseCronField(
  raw: string,
  minVal: number,
  maxVal: number,
  bits: boolean[]
): string | null {
  const parts = raw.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return `empty token in "${raw}"`;
    let step = 1;
    let rangePart = part;
    const hasSlash = part.includes("/");
    if (hasSlash) {
      const sp = part.split("/");
      if (sp.length !== 2) return `invalid step syntax "${part}"`;
      rangePart = sp[0]!;
      const s = parseStrictInt(sp[1]!);
      if (s === null || s <= 0) return `invalid step "${sp[1]}"`;
      step = s;
    }
    let start = minVal;
    let end = maxVal;
    if (rangePart === "*") {
      // full range
    } else if (rangePart.includes("-")) {
      const rp = rangePart.split("-");
      if (rp.length !== 2) return `invalid range "${rangePart}"`;
      const a = parseStrictInt(rp[0]!);
      const b = parseStrictInt(rp[1]!);
      if (a === null || b === null || a < minVal || b > maxVal || a > b) {
        return `range "${rangePart}" out of bounds [${minVal},${maxVal}]`;
      }
      start = a;
      end = b;
    } else {
      const v = parseStrictInt(rangePart);
      if (v === null || v < minVal || v > maxVal) {
        return `value "${rangePart}" out of bounds [${minVal},${maxVal}]`;
      }
      start = v;
      end = hasSlash ? maxVal : v;
    }
    for (let v = start; v <= end; v += step) {
      bits[v] = true;
    }
  }
  return null;
}

function parseCronDOWField(raw: string, bits: boolean[]): string | null {
  const tmp = new Array<boolean>(8).fill(false);
  const err = parseCronField(raw, 0, 7, tmp);
  if (err) return err;
  for (let i = 0; i <= 6; i += 1) {
    bits[i] = tmp[i]!;
  }
  if (tmp[7]) {
    bits[0] = true;
  }
  return null;
}

export function parseCronExpr(
  expr: string
): { ok: true; schedule: ParsedCronExpr } | { ok: false; code: CronValidationErrorCode; detail: string } {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { ok: false, code: "empty", detail: "empty cron expression" };
  }
  if (countUtf8Bytes(trimmed) > SCHEDULE_MAX_CRON_BYTES) {
    return { ok: false, code: "too_long", detail: "cron expression too long" };
  }
  const normalized = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    return {
      ok: false,
      code: "invalid_syntax",
      detail: `expected 5 cron fields, got ${fields.length}`,
    };
  }
  const f = fields as [string, string, string, string, string];
  const minutes = new Array<boolean>(60).fill(false);
  const hours = new Array<boolean>(24).fill(false);
  const dom = new Array<boolean>(32).fill(false);
  const months = new Array<boolean>(13).fill(false);
  const dow = new Array<boolean>(7).fill(false);

  const errMin = parseCronField(f[0], 0, 59, minutes);
  if (errMin) return { ok: false, code: "invalid_syntax", detail: `minute: ${errMin}` };
  const errHour = parseCronField(f[1], 0, 23, hours);
  if (errHour) return { ok: false, code: "invalid_syntax", detail: `hour: ${errHour}` };
  const errDom = parseCronField(f[2], 1, 31, dom);
  if (errDom) return { ok: false, code: "invalid_syntax", detail: `day-of-month: ${errDom}` };
  const errMonth = parseCronField(f[3], 1, 12, months);
  if (errMonth) return { ok: false, code: "invalid_syntax", detail: `month: ${errMonth}` };
  const errDow = parseCronDOWField(f[4], dow);
  if (errDow) return { ok: false, code: "invalid_syntax", detail: `day-of-week: ${errDow}` };

  return {
    ok: true,
    schedule: {
      raw: trimmed,
      normalized,
      fields: f,
      minutes,
      hours,
      dom,
      months,
      dow,
      domStar: f[2] === "*",
      dowStar: f[4] === "*",
    },
  };
}

interface WallClockParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  dow: number; // 0..6 (0=Sun)
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = partsFormatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    });
    partsFormatterCache.set(tz, fmt);
  }
  return fmt;
}

function readWallClock(ms: number, tz: string): WallClockParts {
  if (tz === "UTC") {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      dow: d.getUTCDay(),
    };
  }
  const parts = getPartsFormatter(tz).formatToParts(new Date(ms));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour":
        hour = Number(p.value) % 24;
        break;
      case "minute":
        minute = Number(p.value);
        break;
      case "weekday":
        dow = WEEKDAY_MAP[p.value] ?? 0;
        break;
    }
  }
  return { year, month, day, hour, minute, dow };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function matchesDay(sch: ParsedCronExpr, day: number, dow: number): boolean {
  const domMatch = Boolean(sch.dom[day]);
  const dowMatch = Boolean(sch.dow[dow]);
  if (sch.domStar && sch.dowStar) return true;
  if (sch.domStar) return dowMatch;
  if (sch.dowStar) return domMatch;
  return domMatch || dowMatch;
}

function findNextTrue(bits: boolean[], start: number, max: number): number {
  for (let i = start; i <= max; i += 1) {
    if (bits[i]) return i;
  }
  return -1;
}

/**
 * Computes the next matching timestamp strictly after `afterMs` in the given IANA timezone.
 * Searches up to 4 years (covering leap day Feb 29) using safe jumping across unmatched months/days/hours.
 */
export function nextCronRunAfter(
  sch: ParsedCronExpr,
  afterMs: number,
  tz: string
): number | null {
  const effectiveTz = resolveEffectiveTimezone(tz);
  const horizonMs = afterMs + 4 * 366 * 86_400_000;
  let curMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  let guard = 0;
  const maxIterations = 8000;

  while (curMs <= horizonMs && guard < maxIterations) {
    guard += 1;
    const p = readWallClock(curMs, effectiveTz);

    if (!sch.months[p.month]) {
      // Jump to start of next day/month while staying DST-safe (leave 2h buffer before target midnight).
      const dim = daysInMonth(p.year, p.month);
      const remainingDays = dim - p.day;
      if (remainingDays >= 1) {
        const approxToNextMonth =
          remainingDays * 86_400_000 + (23 - p.hour) * 3_600_000 + (60 - p.minute) * 60_000;
        curMs += Math.max(3_600_000, approxToNextMonth - 7_200_000);
      } else {
        const toMidnight = (23 - p.hour) * 3_600_000 + (60 - p.minute) * 60_000;
        curMs += Math.max(60_000, toMidnight > 7_200_000 ? toMidnight - 3_600_000 : 60_000 * (60 - p.minute));
      }
      continue;
    }

    if (!matchesDay(sch, p.day, p.dow)) {
      const toMidnight = (23 - p.hour) * 3_600_000 + (60 - p.minute) * 60_000;
      if (toMidnight > 7_200_000) {
        curMs += toMidnight - 3_600_000;
      } else {
        curMs += (60 - p.minute) * 60_000;
      }
      continue;
    }

    if (!sch.hours[p.hour]) {
      const nextH = findNextTrue(sch.hours, p.hour + 1, 23);
      if (nextH >= 0) {
        const gapHours = nextH - p.hour;
        if (gapHours > 2) {
          curMs += (gapHours - 1) * 3_600_000 - p.minute * 60_000;
        } else {
          curMs += (60 - p.minute) * 60_000;
        }
      } else {
        const toMidnight = (23 - p.hour) * 3_600_000 + (60 - p.minute) * 60_000;
        curMs += toMidnight > 7_200_000 ? toMidnight - 3_600_000 : (60 - p.minute) * 60_000;
      }
      continue;
    }

    if (!sch.minutes[p.minute]) {
      const nextM = findNextTrue(sch.minutes, p.minute + 1, 59);
      if (nextM >= 0) {
        curMs += (nextM - p.minute) * 60_000;
      } else {
        curMs += (60 - p.minute) * 60_000;
      }
      continue;
    }

    return curMs;
  }

  return null;
}

export function computeNextCronRuns(
  sch: ParsedCronExpr,
  count: number,
  tz: string,
  nowMs: number = Date.now()
): number[] {
  const runs: number[] = [];
  let cursor = nowMs;
  for (let i = 0; i < count; i += 1) {
    const next = nextCronRunAfter(sch, cursor, tz);
    if (next === null) break;
    runs.push(next);
    cursor = next;
  }
  return runs;
}

/**
 * Computes the minimum minute gap between consecutive matches across 128 runs
 * starting from a fixed UTC anchor (2025-01-01T00:00:00Z), matching `internal/cronexpr`.
 */
export function computeMinGapMinutes(sch: ParsedCronExpr): number | null {
  const baseMs = Date.UTC(2025, 0, 1, 0, 0, 0) - 60_000;
  let prev = nextCronRunAfter(sch, baseMs, "UTC");
  if (prev === null) return null;
  let minGap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 128; i += 1) {
    const next = nextCronRunAfter(sch, prev, "UTC");
    if (next === null) break;
    const diffMin = Math.round((next - prev) / 60_000);
    if (diffMin < minGap) {
      minGap = diffMin;
      if (minGap <= 1) return minGap;
    }
    prev = next;
  }
  return Number.isFinite(minGap) ? minGap : Number.MAX_SAFE_INTEGER;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatClock(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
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

const EN_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function formatDowList(dowBits: boolean[], locale: Locale): string {
  const labels = locale === "zh-CN" ? ZH_WEEKDAYS : EN_WEEKDAYS;
  const active: number[] = [];
  for (let i = 0; i <= 6; i += 1) {
    if (dowBits[i]) active.push(i);
  }
  if (
    active.length === 5 &&
    active[0] === 1 &&
    active[1] === 2 &&
    active[2] === 3 &&
    active[3] === 4 &&
    active[4] === 5
  ) {
    return translate(locale, "schedules.human.weekdays");
  }
  if (active.length === 2 && active[0] === 0 && active[1] === 6) {
    return translate(locale, "schedules.human.weekends");
  }
  return active.map((d) => labels[d]!).join(locale === "zh-CN" ? "、" : ", ");
}

/**
 * Produces a concise, natural human-readable summary of a parsed cron expression in en / zh-CN.
 */
export function describeCronExpr(exprOrParsed: string | ParsedCronExpr, locale: Locale = "en"): string {
  let sch: ParsedCronExpr;
  if (typeof exprOrParsed === "string") {
    const parsed = parseCronExpr(exprOrParsed);
    if (!parsed.ok) return exprOrParsed.trim();
    sch = parsed.schedule;
  } else {
    sch = exprOrParsed;
  }

  const [minF, hourF, domF, monthF, dowF] = sch.fields;
  const allHours = allTrue(sch.hours, 0, 23);
  const allMonths = allTrue(sch.months, 1, 12);
  const everyDay = sch.domStar && sch.dowStar && allMonths;

  // Every N minutes: */N * * * *
  const stepMinMatch = /^\*\/(\d+)$/.exec(minF);
  if (stepMinMatch && allHours && everyDay) {
    const step = Number(stepMinMatch[1]);
    return translate(locale, "schedules.human.everyNMinutes", { n: step });
  }

  const singleMin = singleTrueIndex(sch.minutes, 0, 59);
  const singleHour = singleTrueIndex(sch.hours, 0, 23);

  // Every N hours: M */N * * *
  const stepHourMatch = /^\*\/(\d+)$/.exec(hourF);
  if (stepHourMatch && singleMin !== null && everyDay) {
    const step = Number(stepHourMatch[1]);
    if (singleMin === 0) {
      return translate(locale, "schedules.human.everyNHours", { n: step });
    }
    return translate(locale, "schedules.human.everyNHoursAtMin", {
      n: step,
      minute: pad2(singleMin),
    });
  }

  // Every hour at :MM
  if (allHours && singleMin !== null && everyDay) {
    if (singleMin === 0) {
      return translate(locale, "schedules.human.hourly");
    }
    return translate(locale, "schedules.human.hourlyAtMin", { minute: pad2(singleMin) });
  }

  // Daily / Weekdays / Specific DOW at HH:MM
  if (singleHour !== null && singleMin !== null && allMonths) {
    const time = formatClock(singleHour, singleMin);
    if (sch.domStar && sch.dowStar) {
      return translate(locale, "schedules.human.dailyAt", { time });
    }
    if (sch.domStar && !sch.dowStar) {
      const days = formatDowList(sch.dow, locale);
      return translate(locale, "schedules.human.dowAt", { days, time });
    }
    if (!sch.domStar && sch.dowStar) {
      const singleDom = singleTrueIndex(sch.dom, 1, 31);
      if (singleDom !== null) {
        return translate(locale, "schedules.human.monthlyAt", { day: singleDom, time });
      }
    }
  }

  // Fallback structured summary
  if (monthF === "*" && domF === "*" && dowF === "*") {
    return translate(locale, "schedules.human.customExpr", { expr: sch.raw });
  }
  return translate(locale, "schedules.human.customExpr", { expr: sch.raw });
}

export function formatRunTimestamp(ms: number, tz: string, locale: Locale = "en"): string {
  const effectiveTz = resolveEffectiveTimezone(tz);
  try {
    const fmt = new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
      timeZone: effectiveTz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    return fmt.format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/**
 * Formats a future Unix timestamp (in seconds) into a concise relative countdown
 * like "in 2h 14m" / "2 小时 14 分钟后".
 */
export function formatNextRunCountdown(
  nextRunUnixSec: number | undefined,
  nowMs: number = Date.now(),
  locale: Locale = "en"
): string {
  if (!nextRunUnixSec || !Number.isFinite(nextRunUnixSec) || nextRunUnixSec <= 0) {
    return translate(locale, "schedules.countdown.pending");
  }
  const diffSec = Math.max(0, Math.round(nextRunUnixSec - nowMs / 1000));
  if (diffSec < 60) {
    return translate(locale, "schedules.countdown.underMinute");
  }
  const totalMin = Math.floor(diffSec / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const minutes = totalMin % 60;

  if (days > 0) {
    if (hours > 0) {
      return translate(locale, "schedules.countdown.daysHours", { days, hours });
    }
    return translate(locale, "schedules.countdown.days", { days });
  }
  if (hours > 0) {
    if (minutes > 0) {
      return translate(locale, "schedules.countdown.hoursMinutes", { hours, minutes });
    }
    return translate(locale, "schedules.countdown.hours", { hours });
  }
  return translate(locale, "schedules.countdown.minutes", { minutes });
}

/**
 * Full real-time validation & preview pipeline for WorkroomScheduleModal.
 */
export function evaluateCronPreview(
  expr: string,
  timezone: string,
  locale: Locale = "en",
  nowMs: number = Date.now(),
  runCount: number = 3
): CronPreviewResult {
  const trimmedTz = timezone.trim();
  const resolvedTimezone = resolveEffectiveTimezone(trimmedTz);

  if (trimmedTz && !isValidIanaTimezone(trimmedTz)) {
    return {
      valid: false,
      errorCode: "invalid_timezone",
      errorDetail: trimmedTz,
      description: "",
      nextRuns: [],
      formattedNextRuns: [],
      resolvedTimezone,
    };
  }

  const parsed = parseCronExpr(expr);
  if (!parsed.ok) {
    return {
      valid: false,
      errorCode: parsed.code,
      errorDetail: parsed.detail,
      description: "",
      nextRuns: [],
      formattedNextRuns: [],
      resolvedTimezone,
    };
  }

  const minGap = computeMinGapMinutes(parsed.schedule);
  if (minGap === null) {
    return {
      valid: false,
      errorCode: "never_matches",
      description: "",
      nextRuns: [],
      formattedNextRuns: [],
      resolvedTimezone,
    };
  }

  if (minGap < SCHEDULE_MIN_GAP_MINUTES) {
    return {
      valid: false,
      errorCode: "min_gap",
      minGapMinutes: minGap,
      description: describeCronExpr(parsed.schedule, locale),
      nextRuns: [],
      formattedNextRuns: [],
      resolvedTimezone,
    };
  }

  const nextRuns = computeNextCronRuns(parsed.schedule, runCount, resolvedTimezone, nowMs);
  if (nextRuns.length === 0) {
    return {
      valid: false,
      errorCode: "never_matches",
      description: "",
      nextRuns: [],
      formattedNextRuns: [],
      resolvedTimezone,
    };
  }

  return {
    valid: true,
    minGapMinutes: minGap,
    description: describeCronExpr(parsed.schedule, locale),
    nextRuns,
    formattedNextRuns: nextRuns.map((ms) => formatRunTimestamp(ms, resolvedTimezone, locale)),
    resolvedTimezone,
  };
}

export function matchPresetId(expr: string): string {
  const normalized = expr.trim().replace(/\s+/g, " ");
  for (const preset of SCHEDULE_CRON_PRESETS) {
    if (preset.expr && preset.expr === normalized) {
      return preset.id;
    }
  }
  return "custom";
}
