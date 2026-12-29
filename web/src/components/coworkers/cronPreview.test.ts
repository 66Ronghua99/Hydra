import { describe, expect, it } from "vitest";
import {
  SCHEDULE_CRON_PRESETS,
  computeMinGapMinutes,
  computeNextCronRuns,
  describeCronExpr,
  evaluateCronPreview,
  formatNextRunCountdown,
  isValidIanaTimezone,
  matchPresetId,
  nextCronRunAfter,
  parseCronExpr,
} from "./cronPreview.js";

describe("cronPreview", () => {
  it("parses standard 5-field expressions, aliases, and normalizes dow=7 to Sunday (0)", () => {
    const hourly = parseCronExpr("@hourly");
    expect(hourly.ok).toBe(true);
    if (hourly.ok) {
      expect(hourly.schedule.normalized).toBe("0 * * * *");
      expect(hourly.schedule.minutes[0]).toBe(true);
      expect(hourly.schedule.minutes[1]).toBe(false);
    }

    const weekdays = parseCronExpr("@weekdays");
    expect(weekdays.ok).toBe(true);
    if (weekdays.ok) {
      expect(weekdays.schedule.normalized).toBe("0 9 * * 1-5");
      expect(weekdays.schedule.dow[1]).toBe(true);
      expect(weekdays.schedule.dow[5]).toBe(true);
      expect(weekdays.schedule.dow[0]).toBe(false);
    }

    const sunday7 = parseCronExpr("30 8 * * 7");
    expect(sunday7.ok).toBe(true);
    if (sunday7.ok) {
      expect(sunday7.schedule.dow[0]).toBe(true);
    }

    const daily = parseCronExpr("@daily");
    expect(daily.ok).toBe(true);
    const weekly = parseCronExpr("@weekly");
    expect(weekly.ok).toBe(true);
  });

  it("rejects malformed syntax, out-of-range values, and never-matching dates like Feb 31", () => {
    expect(parseCronExpr("").ok).toBe(false);
    expect(parseCronExpr("* * *").ok).toBe(false);
    expect(parseCronExpr("60 * * * *").ok).toBe(false);
    expect(parseCronExpr("0 24 * * *").ok).toBe(false);
    expect(parseCronExpr("*/0 * * * *").ok).toBe(false);
    expect(parseCronExpr("10-5 * * * *").ok).toBe(false);

    const feb31 = evaluateCronPreview("0 0 31 2 *", "UTC", "en");
    expect(feb31.valid).toBe(false);
    expect(feb31.errorCode).toBe("never_matches");
  });

  it("enforces MinGapMinutes >= 5 including cross-hour wrap (59,0 * * * *)", () => {
    const every1m = evaluateCronPreview("* * * * *", "UTC", "en");
    expect(every1m.valid).toBe(false);
    expect(every1m.errorCode).toBe("min_gap");
    expect(every1m.minGapMinutes).toBe(1);

    const every2m = evaluateCronPreview("*/2 * * * *", "UTC", "en");
    expect(every2m.valid).toBe(false);
    expect(every2m.errorCode).toBe("min_gap");
    expect(every2m.minGapMinutes).toBe(2);

    const wrap59_0 = evaluateCronPreview("59,0 * * * *", "UTC", "en");
    expect(wrap59_0.valid).toBe(false);
    expect(wrap59_0.errorCode).toBe("min_gap");
    expect(wrap59_0.minGapMinutes).toBe(1);

    const every5m = evaluateCronPreview("*/5 * * * *", "UTC", "en");
    expect(every5m.valid).toBe(true);
    expect(every5m.minGapMinutes).toBe(5);
    expect(every5m.nextRuns).toHaveLength(3);
  });

  it("computes timezone-accurate next 3 runs for Asia/Shanghai and leap day Feb 29", () => {
    // 2026-01-05 is a Monday. 00:30 UTC is 08:30 Asia/Shanghai.
    const anchorMs = Date.UTC(2026, 0, 5, 0, 30, 0);
    const preview = evaluateCronPreview("0 9 * * 1-5", "Asia/Shanghai", "en", anchorMs, 3);
    expect(preview.valid).toBe(true);
    expect(preview.nextRuns).toEqual([
      Date.UTC(2026, 0, 5, 1, 0, 0), // Mon 09:00 CST
      Date.UTC(2026, 0, 6, 1, 0, 0), // Tue 09:00 CST
      Date.UTC(2026, 0, 7, 1, 0, 0), // Wed 09:00 CST
    ]);
    expect(preview.formattedNextRuns).toHaveLength(3);

    // Leap day check: after 2026-01-01, next Feb 29 00:00 UTC is 2028-02-29T00:00:00Z
    const leapParsed = parseCronExpr("0 0 29 2 *");
    expect(leapParsed.ok).toBe(true);
    if (leapParsed.ok) {
      const leapRun = nextCronRunAfter(leapParsed.schedule, Date.UTC(2026, 0, 1, 0, 0, 0), "UTC");
      expect(leapRun).toBe(Date.UTC(2028, 1, 29, 0, 0, 0));
      expect(computeMinGapMinutes(leapParsed.schedule)).toBeGreaterThan(100_000);
    }
  });

  it("validates IANA timezones and rejects invalid timezone identifiers", () => {
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidIanaTimezone("America/New_York")).toBe(true);
    expect(isValidIanaTimezone("Mars/Olympus_Mons")).toBe(false);

    const badTz = evaluateCronPreview("0 9 * * *", "Mars/Olympus_Mons", "en");
    expect(badTz.valid).toBe(false);
    expect(badTz.errorCode).toBe("invalid_timezone");
  });

  it("formats natural human-readable descriptions and countdowns in en & zh-CN", () => {
    expect(describeCronExpr("*/15 * * * *", "en")).toBe("Every 15 minutes");
    expect(describeCronExpr("*/15 * * * *", "zh-CN")).toBe("每 15 分钟");

    expect(describeCronExpr("0 9 * * 1-5", "en")).toBe("Weekdays at 09:00");
    expect(describeCronExpr("0 9 * * 1-5", "zh-CN")).toBe("工作日 09:00");

    expect(describeCronExpr("0 */6 * * *", "en")).toBe("Every 6 hours");
    expect(describeCronExpr("0 */6 * * *", "zh-CN")).toBe("每 6 小时");

    const nowMs = Date.UTC(2026, 0, 5, 0, 0, 0);
    const twoHours14Min = Math.floor(nowMs / 1000) + 2 * 3600 + 14 * 60;
    expect(formatNextRunCountdown(twoHours14Min, nowMs, "en")).toBe("in 2h 14m");
    expect(formatNextRunCountdown(twoHours14Min, nowMs, "zh-CN")).toBe("2 小时 14 分钟后");
    expect(formatNextRunCountdown(Math.floor(nowMs / 1000) + 20, nowMs, "en")).toBe("in < 1m");
    expect(formatNextRunCountdown(Math.floor(nowMs / 1000) + 20, nowMs, "zh-CN")).toBe("1 分钟内");
  });

  it("matches all 6 built-in presets and falls back to custom", () => {
    expect(SCHEDULE_CRON_PRESETS).toHaveLength(7);
    expect(matchPresetId("*/15 * * * *")).toBe("every15m");
    expect(matchPresetId("0 * * * *")).toBe("hourly");
    expect(matchPresetId("0 */6 * * *")).toBe("every6h");
    expect(matchPresetId("0 9 * * *")).toBe("daily0900");
    expect(matchPresetId("0 9 * * 1-5")).toBe("weekdays0900");
    expect(matchPresetId("0 9 * * 1")).toBe("weeklyMon0900");
    expect(matchPresetId("30 14 * * 2,4")).toBe("custom");
  });

  it("returns strictly increasing timestamps from computeNextCronRuns", () => {
    const parsed = parseCronExpr("*/15 * * * *");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const runs = computeNextCronRuns(parsed.schedule, 3, "UTC", Date.UTC(2026, 0, 5, 10, 2, 0));
      expect(runs).toEqual([
        Date.UTC(2026, 0, 5, 10, 15, 0),
        Date.UTC(2026, 0, 5, 10, 30, 0),
        Date.UTC(2026, 0, 5, 10, 45, 0),
      ]);
    }
  });
});
