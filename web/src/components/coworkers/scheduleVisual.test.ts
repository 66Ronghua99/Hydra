import { describe, expect, it } from "vitest";
import {
  DEFAULT_VISUAL_SCHEDULE_STATE,
  buildCronFromVisualState,
  formatHumanScheduleSummary,
  parseCronToVisualState,
  type VisualScheduleState,
} from "./scheduleVisual.js";

describe("scheduleVisual — bidirectional Cron <-> Visual parser & human summary", () => {
  it("parses and round-trips daily, weekly, monthly, interval, aliases, and dow=7 losslessly", () => {
    // Daily 03:45
    const daily = parseCronToVisualState("45 3 * * *");
    expect(daily.matched).toBe(true);
    if (daily.matched) {
      expect(daily.state.mode).toBe("daily");
      expect(daily.state.hour).toBe(3);
      expect(daily.state.minute).toBe(45);
      expect(buildCronFromVisualState(daily.state)).toBe("45 3 * * *");
    }

    // Weekdays 09:00
    const weekdays = parseCronToVisualState("0 9 * * 1-5");
    expect(weekdays.matched).toBe(true);
    if (weekdays.matched) {
      expect(weekdays.state.mode).toBe("weekly");
      expect(weekdays.state.weekdays).toEqual([1, 2, 3, 4, 5]);
      expect(weekdays.state.hour).toBe(9);
      expect(weekdays.state.minute).toBe(0);
      expect(buildCronFromVisualState(weekdays.state)).toBe("0 9 * * 1-5");
    }

    // Weekly Sunday (0 and 7)
    const sun0 = parseCronToVisualState("0 9 * * 0");
    expect(sun0.matched).toBe(true);
    if (sun0.matched) {
      expect(sun0.state.mode).toBe("weekly");
      expect(sun0.state.weekdays).toEqual([0]);
      expect(buildCronFromVisualState(sun0.state)).toBe("0 9 * * 0");
    }

    const sun7 = parseCronToVisualState("15 8 * * 7");
    expect(sun7.matched).toBe(true);
    if (sun7.matched) {
      expect(sun7.state.mode).toBe("weekly");
      expect(sun7.state.weekdays).toEqual([0]);
      expect(buildCronFromVisualState(sun7.state)).toBe("15 8 * * 0");
    }

    // Weekly Mon/Wed/Fri
    const mwf = parseCronToVisualState("45 3 * * 1,3,5");
    expect(mwf.matched).toBe(true);
    if (mwf.matched) {
      expect(mwf.state.mode).toBe("weekly");
      expect(mwf.state.weekdays).toEqual([1, 3, 5]);
      expect(buildCronFromVisualState(mwf.state)).toBe("45 3 * * 1,3,5");
    }

    // Monthly day 15 at 14:30
    const monthly = parseCronToVisualState("30 14 15 * *");
    expect(monthly.matched).toBe(true);
    if (monthly.matched) {
      expect(monthly.state.mode).toBe("monthly");
      expect(monthly.state.dayOfMonth).toBe(15);
      expect(monthly.state.hour).toBe(14);
      expect(monthly.state.minute).toBe(30);
      expect(buildCronFromVisualState(monthly.state)).toBe("30 14 15 * *");
    }

    // Interval minutes */15
    const min15 = parseCronToVisualState("*/15 * * * *");
    expect(min15.matched).toBe(true);
    if (min15.matched) {
      expect(min15.state.mode).toBe("interval");
      expect(min15.state.intervalUnit).toBe("minutes");
      expect(min15.state.intervalMinutes).toBe(15);
      expect(buildCronFromVisualState(min15.state)).toBe("*/15 * * * *");
    }

    // Interval hours 0 */2 * * * and 30 * * * *
    const hr2 = parseCronToVisualState("0 */2 * * *");
    expect(hr2.matched).toBe(true);
    if (hr2.matched) {
      expect(hr2.state.mode).toBe("interval");
      expect(hr2.state.intervalUnit).toBe("hours");
      expect(hr2.state.intervalHours).toBe(2);
      expect(hr2.state.intervalHourMinute).toBe(0);
      expect(buildCronFromVisualState(hr2.state)).toBe("0 */2 * * *");
    }

    const hr1Offset = parseCronToVisualState("30 * * * *");
    expect(hr1Offset.matched).toBe(true);
    if (hr1Offset.matched) {
      expect(hr1Offset.state.mode).toBe("interval");
      expect(hr1Offset.state.intervalUnit).toBe("hours");
      expect(hr1Offset.state.intervalHours).toBe(1);
      expect(hr1Offset.state.intervalHourMinute).toBe(30);
      expect(buildCronFromVisualState(hr1Offset.state)).toBe("30 * * * *");
    }

    // Aliases: @daily, @weekdays, @weekly, @hourly
    const aliasDaily = parseCronToVisualState("@daily");
    expect(aliasDaily.matched).toBe(true);
    if (aliasDaily.matched) {
      expect(aliasDaily.state).toMatchObject({ mode: "daily", hour: 0, minute: 0 });
    }
    const aliasWeekdays = parseCronToVisualState("@weekdays");
    expect(aliasWeekdays.matched).toBe(true);
    if (aliasWeekdays.matched) {
      expect(aliasWeekdays.state).toMatchObject({
        mode: "weekly",
        weekdays: [1, 2, 3, 4, 5],
        hour: 9,
        minute: 0,
      });
    }
    const aliasWeekly = parseCronToVisualState("@weekly");
    expect(aliasWeekly.matched).toBe(true);
    if (aliasWeekly.matched) {
      expect(aliasWeekly.state).toMatchObject({
        mode: "weekly",
        weekdays: [0],
        hour: 0,
        minute: 0,
      });
    }
    const aliasHourly = parseCronToVisualState("@hourly");
    expect(aliasHourly.matched).toBe(true);
    if (aliasHourly.matched) {
      expect(aliasHourly.state).toMatchObject({
        mode: "interval",
        intervalUnit: "hours",
        intervalHours: 1,
        intervalHourMinute: 0,
      });
    }
  });

  it("falls back cleanly to advanced custom cron for complex or sub-5m expressions", () => {
    expect(parseCronToVisualState("0 9,18 * * *").matched).toBe(false);
    expect(parseCronToVisualState("0 9 1,15 * *").matched).toBe(false);
    expect(parseCronToVisualState("0 9 1 1 *").matched).toBe(false);
    expect(parseCronToVisualState("*/2 * * * *").matched).toBe(false);
    expect(parseCronToVisualState("*/7 * * * *").matched).toBe(false);
    expect(parseCronToVisualState("not a cron").matched).toBe(false);
  });

  it("rejects oversized 10 KiB malicious Cron input immediately without stalling", () => {
    const malicious = "*/1 ".repeat(2500); // ~10 KiB
    const t0 = Date.now();
    const res = parseCronToVisualState(malicious);
    const elapsedMs = Date.now() - t0;
    expect(res.matched).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("compiles all 7 selected weekdays to canonical daily cron", () => {
    const state: VisualScheduleState = {
      ...DEFAULT_VISUAL_SCHEDULE_STATE,
      mode: "weekly",
      weekdays: [1, 2, 3, 4, 5, 6, 0],
      hour: 7,
      minute: 30,
    };
    expect(buildCronFromVisualState(state)).toBe("30 7 * * *");
  });

  it("formats natural human schedule summaries in zh-CN and en", () => {
    expect(formatHumanScheduleSummary(null, "45 3 * * *", "Asia/Shanghai", "zh-CN")).toBe(
      "每天 03:45"
    );
    expect(formatHumanScheduleSummary(null, "45 3 * * *", "Asia/Shanghai", "en")).toBe(
      "Every day at 03:45"
    );

    expect(formatHumanScheduleSummary(null, "0 9 * * 1-5", "Asia/Shanghai", "zh-CN")).toBe(
      "每周一至周五 09:00"
    );
    expect(formatHumanScheduleSummary(null, "0 9 * * 1-5", "Asia/Shanghai", "en")).toBe(
      "Weekdays at 09:00"
    );

    expect(formatHumanScheduleSummary(null, "45 3 * * 1,3,5", "Asia/Shanghai", "zh-CN")).toBe(
      "每周一、三、五 03:45"
    );
    expect(formatHumanScheduleSummary(null, "45 3 * * 1,3,5", "Asia/Shanghai", "en")).toBe(
      "Mon, Wed, Fri at 03:45"
    );

    expect(formatHumanScheduleSummary(null, "*/15 * * * *", "Asia/Shanghai", "zh-CN")).toBe(
      "每 15 分钟"
    );
    expect(formatHumanScheduleSummary(null, "*/15 * * * *", "Asia/Shanghai", "en")).toBe(
      "Every 15 minutes"
    );

    expect(formatHumanScheduleSummary(null, "0 9 1 * *", "Asia/Shanghai", "zh-CN")).toBe(
      "每月 1 日 09:00"
    );
    expect(formatHumanScheduleSummary(null, "0 9 1 * *", "Asia/Shanghai", "en")).toBe(
      "Monthly on day 1 at 09:00"
    );

    // Complex cron preserves explicit Cron label
    expect(formatHumanScheduleSummary(null, "0 9,18 * * *", "UTC", "en")).toBe(
      "Cron: 0 9,18 * * *"
    );
  });
});
