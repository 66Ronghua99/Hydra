export const DEFAULT_ALLOW_LEAD_STAFFING = true;
export const DEFAULT_MAX_CONCURRENT_TURNS = 6;
export const MIN_MAX_CONCURRENT_TURNS = 1;
export const MAX_MAX_CONCURRENT_TURNS = 16;

export const MAX_CONCURRENT_TURNS_OPTIONS: ReadonlyArray<number> = Array.from(
  { length: MAX_MAX_CONCURRENT_TURNS - MIN_MAX_CONCURRENT_TURNS + 1 },
  (_, idx) => MIN_MAX_CONCURRENT_TURNS + idx
);

export type MaxConcurrentTurnsValidationErrorKey =
  "workroom.settings.errMaxConcurrentTurnsRange";

export type MaxConcurrentTurnsParseResult =
  | { ok: true; value: number }
  | { ok: false; errorKey: MaxConcurrentTurnsValidationErrorKey };

const UNSIGNED_INT_RE = /^\d+$/;

/**
 * Resolves `allow_lead_staffing` with backward-compatible default `true`
 * when legacy agents omit the field.
 */
export function resolveAllowLeadStaffing(val: boolean | undefined): boolean {
  return val ?? DEFAULT_ALLOW_LEAD_STAFFING;
}

/**
 * Resolves the effective concurrent active member turns limit for a Workroom.
 * Backend encodes `0` (or omitted) as "inherit default (6)".
 */
export function resolveEffectiveMaxConcurrentTurns(val: number | undefined): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    return DEFAULT_MAX_CONCURRENT_TURNS;
  }
  const intVal = Math.trunc(val);
  if (intVal <= 0) {
    return DEFAULT_MAX_CONCURRENT_TURNS;
  }
  return Math.min(MAX_MAX_CONCURRENT_TURNS, Math.max(MIN_MAX_CONCURRENT_TURNS, intVal));
}

/**
 * Strictly validates an integer string for Workroom `max_concurrent_turns` (1..16)
 * before constructing any Ed25519 write payload.
 */
export function parseAndValidateMaxConcurrentTurns(
  raw: string
): MaxConcurrentTurnsParseResult {
  const trimmed = raw.trim();
  if (!UNSIGNED_INT_RE.test(trimmed)) {
    return { ok: false, errorKey: "workroom.settings.errMaxConcurrentTurnsRange" };
  }
  const value = Number(trimmed);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_MAX_CONCURRENT_TURNS ||
    value > MAX_MAX_CONCURRENT_TURNS
  ) {
    return { ok: false, errorKey: "workroom.settings.errMaxConcurrentTurnsRange" };
  }
  return { ok: true, value };
}

/**
 * Extracts the recruiting Lead coworker ID from `created_by` metadata
 * formatted as `"lead:<coworker_id>"`. Returns `null` for Owner-created records.
 */
export function parseLeadCreatorId(createdBy: string | undefined): string | null {
  const trimmed = (createdBy ?? "").trim();
  if (!trimmed.startsWith("lead:")) {
    return null;
  }
  const leadId = trimmed.slice("lead:".length).trim().replace(/^@/, "");
  return leadId ? leadId : null;
}

export interface MemberOriginBadgeInfo {
  kind: "ephemeral" | "lead_recruited";
  leadCreatorId: string | null;
}

/**
 * Determines whether a Workroom member or Coworker card should display a
 * restrained origin badge (`Ephemeral` or `Lead-recruited`).
 */
export function resolveMemberOriginBadge(source: {
  ephemeral?: boolean;
  created_by?: string;
}): MemberOriginBadgeInfo | null {
  const leadCreatorId = parseLeadCreatorId(source.created_by);
  if (source.ephemeral) {
    return { kind: "ephemeral", leadCreatorId };
  }
  if (leadCreatorId) {
    return { kind: "lead_recruited", leadCreatorId };
  }
  return null;
}
