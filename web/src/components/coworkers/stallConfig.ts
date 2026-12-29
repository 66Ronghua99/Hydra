export const DEFAULT_STALL_WARN_MIN = 10;
export const DEFAULT_STALL_HARD_MIN = 60;
export const MIN_STALL_HARD_MIN = 1;
export const MAX_STALL_HARD_MIN = 60;

export type StallValidationErrorKey =
  | "workroom.settings.errStallHardRange"
  | "workroom.settings.errStallWarnRange";

export type StallMinutesParseResult =
  | { ok: true; warnSec: number; hardSec: number }
  | { ok: false; errorKey: StallValidationErrorKey };

const UNSIGNED_INT_RE = /^\d+$/;

/**
 * Converts a backend stall threshold in seconds to a whole-minute string for form inputs,
 * falling back cleanly when legacy agents omit the field.
 */
export function secondsToStallMinutes(sec: number | undefined, fallbackMin: number): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) {
    return String(fallbackMin);
  }
  return String(Math.round(sec / 60));
}

/**
 * Strictly validates integer minute strings for Workroom silent warning and hard reset limits.
 * Rejects decimals, negatives, empty strings, NaN, out-of-range values, and warn >= hard
 * before any Ed25519 write payload is constructed.
 */
export function parseAndValidateStallMinutes(
  warnRaw: string,
  hardRaw: string
): StallMinutesParseResult {
  const hardTrim = hardRaw.trim();
  if (!UNSIGNED_INT_RE.test(hardTrim)) {
    return { ok: false, errorKey: "workroom.settings.errStallHardRange" };
  }
  const hardMin = Number(hardTrim);
  if (
    !Number.isSafeInteger(hardMin) ||
    hardMin < MIN_STALL_HARD_MIN ||
    hardMin > MAX_STALL_HARD_MIN
  ) {
    return { ok: false, errorKey: "workroom.settings.errStallHardRange" };
  }

  const warnTrim = warnRaw.trim();
  if (!UNSIGNED_INT_RE.test(warnTrim)) {
    return { ok: false, errorKey: "workroom.settings.errStallWarnRange" };
  }
  const warnMin = Number(warnTrim);
  if (
    !Number.isSafeInteger(warnMin) ||
    (warnMin !== 0 && (warnMin < 1 || warnMin >= hardMin))
  ) {
    return { ok: false, errorKey: "workroom.settings.errStallWarnRange" };
  }

  return {
    ok: true,
    warnSec: warnMin * 60,
    hardSec: hardMin * 60,
  };
}
