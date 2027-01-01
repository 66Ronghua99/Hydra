import type { WorkroomFeedFilter, WorkroomMessage } from "@hydra/protocol";

export type { WorkroomFeedFilter };

export const DEFAULT_WORKROOM_FEED_FILTER: WorkroomFeedFilter = "owner";

export const WORKROOM_FEED_FILTERS: ReadonlyArray<WorkroomFeedFilter> = [
  "owner",
  "to_owner",
  "from_owner",
  "all",
];

function isOwnerToken(recipient: string): boolean {
  const clean = recipient.trim().toLowerCase();
  return clean === "owner" || clean === "@owner";
}

export function normalizeWorkroomFeedFilter(
  raw: string | undefined | null,
  fallback: WorkroomFeedFilter = DEFAULT_WORKROOM_FEED_FILTER
): WorkroomFeedFilter {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "owner" || clean === "to_owner" || clean === "from_owner" || clean === "all") {
    return clean;
  }
  return fallback;
}

export function isFromOwnerMessage(msg: Pick<WorkroomMessage, "sender_type">): boolean {
  return msg.sender_type === "owner";
}

/**
 * Backend-parity `To Owner` predicate (#3770 / #3771):
 * - `sender_type !== "owner"` AND
 * - `recipients` contains `@owner` / `owner` (case-insensitive, trimmed), OR
 *   `kind === "escalation"`, OR `kind === "completion"`.
 */
export function isToOwnerMessage(
  msg: Pick<WorkroomMessage, "sender_type" | "recipients" | "kind">
): boolean {
  if (msg.sender_type === "owner") return false;
  if (msg.kind === "escalation" || msg.kind === "completion") return true;
  return (msg.recipients ?? []).some(isOwnerToken);
}

/**
 * Evaluates whether a Workroom message belongs to the selected Room Feed filter.
 * Strictly mirrors backend SQLite `MatchesMessageFilter` semantics.
 */
export function matchesWorkroomFeedFilter(
  msg: Pick<WorkroomMessage, "sender_type" | "recipients" | "kind">,
  filter: WorkroomFeedFilter
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "from_owner":
      return isFromOwnerMessage(msg);
    case "to_owner":
      return isToOwnerMessage(msg);
    case "owner":
      return isFromOwnerMessage(msg) || isToOwnerMessage(msg);
  }
}

export function filterWorkroomMessages<
  T extends Pick<WorkroomMessage, "sender_type" | "recipients" | "kind">,
>(messages: ReadonlyArray<T>, filter: WorkroomFeedFilter): T[] {
  if (filter === "all") {
    return messages as T[];
  }
  return messages.filter((msg) => matchesWorkroomFeedFilter(msg, filter));
}
