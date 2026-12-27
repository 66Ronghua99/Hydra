import type { WorkroomSchedule, WorkroomSummary } from "@hydra/protocol";
import {
  DEFAULT_VISUAL_SCHEDULE_STATE,
  buildCronFromVisualState,
  parseCronToVisualState,
  type VisualScheduleMode,
  type VisualScheduleState,
} from "./scheduleVisual.js";

export const CUSTOM_TZ_VALUE = "__custom__";
export const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => i + 1);
export const MINUTES_0_59 = Array.from({ length: 60 }, (_, i) => i);

export const WEEKDAY_KEY_MAP = {
  1: "schedules.visual.weekdayMon",
  2: "schedules.visual.weekdayTue",
  3: "schedules.visual.weekdayWed",
  4: "schedules.visual.weekdayThu",
  5: "schedules.visual.weekdayFri",
  6: "schedules.visual.weekdaySat",
  0: "schedules.visual.weekdaySun",
} as const;

export const MODE_OPTIONS: ReadonlyArray<{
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

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function normalizeInitialRecipients(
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

export function resolveInitialScheduleFormState(schedule: WorkroomSchedule | null): {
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
