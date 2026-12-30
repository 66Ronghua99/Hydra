import type {
  WorkroomMember,
  WorkroomMemberStatusEvent,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol/p2p";

export interface MachineWorkroomItem {
  machineId: string;
  machineName: string;
  workroom: WorkroomSummary;
}

export interface WorkroomMemberStatusSummary {
  runningCount: number;
  waitingCount: number;
  errorCount: number;
  unreadTotal: number;
  summaryText: string;
}

function isStalePreRefreshMemberSnapshot(
  cur: WorkroomMember,
  inc: WorkroomMember
): boolean {
  return (
    cur.status === "idle" &&
    !cur.session_id &&
    Boolean(cur.pending_refresh_summary) &&
    (inc.status === "running" || inc.status === "waiting_input") &&
    Boolean(inc.session_id) &&
    !inc.pending_refresh_summary &&
    inc.last_read_msg_id <= cur.last_read_msg_id
  );
}

/**
 * Protects against the fast-turn race fixed in PR #287:
 * When a fast coworker turn finishes and emits `EventWorkroomMemberStatus("idle")`
 * (or `"error"` / `"waiting_input"`) ahead of a late `PostWorkroomMessageResponse`
 * or out-of-order `EventWorkroomUpdated` carrying `{ status: "running" }` at the
 * same `last_read_msg_id`, the stale `"running"` snapshot MUST NOT clobber the
 * fresher settled status.
 */
function isStaleRunningMemberSnapshot(
  prevRoom: WorkroomSummary,
  incomingRoom: WorkroomSummary,
  cur: WorkroomMember,
  inc: WorkroomMember,
  postedMsgId?: number
): boolean {
  if (inc.status !== "running") return false;
  if (cur.status === "running") return false;
  if (cur.last_read_msg_id !== inc.last_read_msg_id) return false;

  if (cur.status === "waiting_input") {
    return true;
  }

  const prevRoomNewer =
    prevRoom.updated_at > incomingRoom.updated_at ||
    (prevRoom.message_count > incomingRoom.message_count &&
      prevRoom.updated_at >= incomingRoom.updated_at);

  // If this merge came from PostWorkroomMessageResponse(postedMsgId):
  // - Once the member has already read >= postedMsgId and settled back to idle/error,
  //   the late running snapshot must not clobber the settled state.
  // - Conversely, if cur.last_read_msg_id < postedMsgId and prevRoom is not newer,
  //   the new message is waking the member (even within the same unix second), so allow
  //   idle -> running (and paused -> active) cleanly.
  if (postedMsgId !== undefined && postedMsgId > 0) {
    if (cur.last_read_msg_id >= postedMsgId) {
      return true;
    }
    if (!prevRoomNewer) {
      return false;
    }
  }

  const curActiveAt = cur.last_active_at ?? 0;
  const incActiveAt = inc.last_active_at ?? 0;
  if (curActiveAt > incActiveAt) {
    return true;
  }

  // An incoming WorkroomUpdated carrying a strictly newer message or timestamp is a
  // legitimate new turn wakeup, not a stale snapshot from an earlier turn.
  if (
    incomingRoom.message_count > prevRoom.message_count ||
    incomingRoom.updated_at > prevRoom.updated_at
  ) {
    return false;
  }

  if (
    prevRoomNewer ||
    (prevRoom.message_count === incomingRoom.message_count &&
      prevRoom.updated_at >= incomingRoom.updated_at &&
      curActiveAt >= incActiveAt)
  ) {
    return true;
  }

  return false;
}

/**
 * Safely merges a `WorkroomSummary` snapshot from `list_workrooms`, `get_workroom`,
 * `workroom.updated`, or `post_workroom_message` while preventing stale member
 * status clobbering (`running` overwriting newer `idle`/`waiting_input`/`error`),
 * monotonic `last_read_msg_id` regressions, and feed-epoch rollbacks.
 */
export function mergeWorkroomSummarySafe(
  prev: WorkroomSummary | null | undefined,
  incoming: WorkroomSummary,
  postedMsgId?: number
): WorkroomSummary {
  if (!prev || prev.id !== incoming.id) {
    return incoming;
  }

  const prevEpoch = prev.feed_epoch_msg_id ?? 0;
  const incEpoch = incoming.feed_epoch_msg_id ?? 0;
  const prevEpochNewer = prevEpoch > incEpoch;
  const incEpochNewer = incEpoch > prevEpoch;

  const prevById = new Map(prev.members.map((m) => [m.coworker_id, m]));
  let anyMemberProtected = false;

  const mergedMembers = incoming.members.map((inc) => {
    const cur = prevById.get(inc.coworker_id);
    if (!cur) return inc;

    if (cur.last_read_msg_id > inc.last_read_msg_id) {
      anyMemberProtected = true;
      return cur;
    }

    if (isStalePreRefreshMemberSnapshot(cur, inc)) {
      anyMemberProtected = true;
      return {
        ...cur,
        sessions: cur.sessions ?? inc.sessions,
      };
    }

    if (isStaleRunningMemberSnapshot(prev, incoming, cur, inc, postedMsgId)) {
      anyMemberProtected = true;
      return {
        ...cur,
        sessions: cur.sessions ?? inc.sessions,
      };
    }

    return {
      ...inc,
      sessions: inc.sessions ?? cur.sessions,
    };
  });

  const hasNewerRoomState =
    anyMemberProtected ||
    prevEpochNewer ||
    prev.message_count > incoming.message_count ||
    prev.updated_at > incoming.updated_at;

  const mergedEpochMsgId = Math.max(prevEpoch, incEpoch);
  const mergedEpochCount = prevEpochNewer
    ? (prev.feed_epoch_count ?? 0)
    : incEpochNewer
      ? (incoming.feed_epoch_count ?? 0)
      : Math.max(prev.feed_epoch_count ?? 0, incoming.feed_epoch_count ?? 0);
  const mergedEarlierCount = prevEpochNewer
    ? (prev.earlier_message_count ?? 0)
    : incEpochNewer
      ? (incoming.earlier_message_count ?? 0)
      : Math.max(prev.earlier_message_count ?? 0, incoming.earlier_message_count ?? 0);

  const mergedRosterRev = Math.max(prev.roster_rev ?? 0, incoming.roster_rev ?? 0);

  return {
    ...incoming,
    status: postedMsgId !== undefined && hasNewerRoomState ? prev.status : incoming.status,
    pause_reason:
      postedMsgId !== undefined && hasNewerRoomState
        ? prev.pause_reason
        : (incoming.pause_reason ?? ""),
    completion_summary:
      postedMsgId !== undefined && hasNewerRoomState
        ? prev.completion_summary
        : (incoming.completion_summary ?? ""),
    autonomous_turns_since_owner:
      postedMsgId !== undefined && hasNewerRoomState
        ? prev.autonomous_turns_since_owner
        : incoming.autonomous_turns_since_owner,
    archived_at:
      postedMsgId !== undefined && hasNewerRoomState ? prev.archived_at : incoming.archived_at,
    members: mergedMembers,
    roster_rev: mergedRosterRev || undefined,
    linked_groups: incoming.linked_groups ?? prev.linked_groups,
    message_count:
      postedMsgId !== undefined || prevEpochNewer
        ? Math.max(prev.message_count, incoming.message_count)
        : incoming.message_count,
    updated_at:
      postedMsgId !== undefined || prevEpochNewer
        ? Math.max(prev.updated_at, incoming.updated_at)
        : incoming.updated_at,
    needs_owner_attention:
      postedMsgId !== undefined && hasNewerRoomState
        ? prev.needs_owner_attention || incoming.needs_owner_attention
        : incoming.needs_owner_attention,
    feed_epoch_msg_id: mergedEpochMsgId || undefined,
    feed_epoch_count: mergedEpochCount || undefined,
    earlier_message_count: mergedEarlierCount || undefined,
  };
}

/**
 * Applies an authoritative `workroom.member_status` event to a Workroom summary.
 */
export function applyMemberStatusSafe(
  room: WorkroomSummary,
  ev: WorkroomMemberStatusEvent
): WorkroomSummary {
  if (room.id !== ev.room_id || !ev.member?.coworker_id) {
    return room;
  }
  let changed = false;
  const nextMembers = room.members.map((m) => {
    if (m.coworker_id !== ev.member.coworker_id) return m;
    // Do not regress to an older message watermark from an out-of-order status event.
    if (m.last_read_msg_id > ev.member.last_read_msg_id) {
      return m;
    }
    changed = true;
    return {
      ...m,
      ...ev.member,
      session_id: ev.member.session_id ?? "",
      session_agent_type: ev.member.session_agent_type ?? "",
      last_error: ev.member.last_error ?? "",
      consecutive_failures: ev.member.consecutive_failures ?? 0,
      pending_refresh_summary: ev.member.pending_refresh_summary ?? "",
      unread_count: ev.member.unread_count ?? 0,
      context_health: ev.member.context_health,
      sessions: ev.member.sessions ?? m.sessions,
    };
  });
  return changed ? { ...room, members: nextMembers } : room;
}

/**
 * Monotonically merges workroom messages sorted ascending by id, keeping the
 * newest server copy on duplicate ids.
 */
export function mergeWorkroomMessagesUnique(
  prev: ReadonlyArray<WorkroomMessage>,
  incoming: ReadonlyArray<WorkroomMessage>
): WorkroomMessage[] {
  if (prev.length === 0) {
    return [...incoming].sort((a, b) => a.id - b.id);
  }
  if (incoming.length === 0) {
    return [...prev];
  }
  const byId = new Map<number, WorkroomMessage>();
  for (const m of prev) {
    byId.set(m.id, m);
  }
  for (const m of incoming) {
    byId.set(m.id, m);
  }
  return Array.from(byId.values()).sort((a, b) => a.id - b.id);
}

/**
 * Computes context window usage percentage (0..100, 1 decimal place) for a
 * workroom member, or `null` when window telemetry is unavailable.
 */
export function computeMemberContextPercent(member: WorkroomMember): number | null {
  const health = member.context_health;
  if (!health) return null;
  const input = health.last_input_tokens ?? 0;
  const windowTokens = health.context_window_tokens ?? 0;
  if (!Number.isFinite(input) || !Number.isFinite(windowTokens) || windowTokens <= 0) {
    return null;
  }
  const raw = (Math.max(0, input) / windowTokens) * 100;
  return Math.min(100, Math.round(raw * 10) / 10);
}

/**
 * Returns members ordered for mobile thumb-tap `@mention` quick insertion:
 * Lead first, then running/waiting members, then alphabetical by id.
 * When the draft ends with a partial `@prefix`, filters matching members.
 */
export function getMentionSuggestions(
  draft: string,
  members: ReadonlyArray<WorkroomMember>,
  leadCoworkerId?: string
): WorkroomMember[] {
  const sorted = [...members].sort((a, b) => {
    const aLead = a.coworker_id === leadCoworkerId || a.role_tag === "lead" ? 0 : 1;
    const bLead = b.coworker_id === leadCoworkerId || b.role_tag === "lead" ? 0 : 1;
    if (aLead !== bLead) return aLead - bLead;
    const aBusy = a.status === "running" || a.status === "waiting_input" ? 0 : 1;
    const bBusy = b.status === "running" || b.status === "waiting_input" ? 0 : 1;
    if (aBusy !== bBusy) return aBusy - bBusy;
    return a.coworker_id.localeCompare(b.coworker_id);
  });

  const partialMatch = draft.match(/(?:^|\s)@([a-zA-Z0-9_-]*)$/);
  if (!partialMatch) {
    return sorted;
  }
  const query = partialMatch[1].toLowerCase();
  if (!query) {
    return sorted;
  }
  const filtered = sorted.filter(
    (m) =>
      m.coworker_id.toLowerCase().includes(query) ||
      m.display_name.toLowerCase().includes(query)
  );
  return filtered.length > 0 ? filtered : sorted;
}

/**
 * Inserts or completes a `@coworkerId ` mention into the mobile composer draft
 * in one thumb tap. Replaces a trailing partial `@prefix` if present.
 */
export function applyMentionSuggestion(draft: string, targetId: string): string {
  const cleanId = targetId.trim().replace(/^@+/, "");
  if (!cleanId) return draft;
  const token = `@${cleanId} `;

  const trailingPartial = draft.match(/(^|\s)@[a-zA-Z0-9_-]*$/);
  if (trailingPartial && trailingPartial.index !== undefined) {
    const prefix = draft.slice(0, trailingPartial.index) + trailingPartial[1];
    return `${prefix}${token}`;
  }

  if (!draft) {
    return token;
  }
  if (/\s$/.test(draft)) {
    return `${draft}${token}`;
  }
  return `${draft} ${token}`;
}

/**
 * Extracts explicit `@coworker` recipients (including `@all`) mentioned in an
 * Owner message body, matching known members case-insensitively.
 */
export function extractMentionRecipients(
  bodyMd: string,
  members: ReadonlyArray<WorkroomMember>
): string[] {
  const idByLower = new Map<string, string>();
  for (const m of members) {
    idByLower.set(m.coworker_id.toLowerCase(), m.coworker_id);
  }

  const found: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(bodyMd)) !== null) {
    const raw = match[1].toLowerCase();
    if (raw === "all") {
      if (!seen.has("all")) {
        seen.add("all");
        found.push("all");
      }
      continue;
    }
    const canonical = idByLower.get(raw);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  }
  return found;
}

export function sortWorkroomsForMobile(
  items: ReadonlyArray<MachineWorkroomItem>
): MachineWorkroomItem[] {
  const rank = (r: WorkroomSummary): number => {
    if (r.needs_owner_attention) return 0;
    if (r.status === "active") return 1;
    if (r.status === "paused") return 2;
    if (r.status === "completed") return 3;
    return 4;
  };
  return [...items].sort((a, b) => {
    const ra = rank(a.workroom);
    const rb = rank(b.workroom);
    if (ra !== rb) return ra - rb;
    return (b.workroom.updated_at || 0) - (a.workroom.updated_at || 0);
  });
}

export function summarizeWorkroomMembers(
  members: ReadonlyArray<WorkroomMember>
): WorkroomMemberStatusSummary {
  let runningCount = 0;
  let waitingCount = 0;
  let errorCount = 0;
  let unreadTotal = 0;

  for (const m of members) {
    if (m.status === "running") runningCount++;
    else if (m.status === "waiting_input") waitingCount++;
    else if (m.status === "error") errorCount++;
    unreadTotal += Math.max(0, m.unread_count ?? 0);
  }

  const parts: string[] = [];
  if (runningCount > 0) parts.push(`${runningCount} running`);
  if (waitingCount > 0) parts.push(`${waitingCount} waiting`);
  if (errorCount > 0) parts.push(`${errorCount} error`);
  if (parts.length === 0) {
    parts.push(members.length > 0 ? `${members.length} idle` : "No members");
  }

  return {
    runningCount,
    waitingCount,
    errorCount,
    unreadTotal,
    summaryText: parts.join(" · "),
  };
}

export function getPrimaryWorkspacePath(room: WorkroomSummary | null | undefined): string | null {
  if (!room || !Array.isArray(room.workspaces) || room.workspaces.length === 0) {
    return null;
  }
  const primary = room.workspaces.find((w) => w.is_primary) ?? room.workspaces[0];
  const p = primary?.git_worktree?.worktree_path || primary?.path || "";
  return p.trim() || null;
}
