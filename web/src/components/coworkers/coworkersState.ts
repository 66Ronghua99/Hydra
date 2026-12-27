import type {
  SessionSummary,
  WorkroomMember,
  WorkroomMemberSession,
  WorkroomMemberStatusEvent,
  WorkroomMessage,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";

export type CoworkersSubView = "workrooms" | "roster";
export type WorkroomCenterPerspective = "feed" | "member";

export function resolveEffectiveWorkspacePath(mount?: WorkroomWorkspaceMount | null): string {
  if (!mount) return "";
  return mount.git_worktree?.worktree_path || mount.path || "";
}

export function getWorkroomPrimaryWorkspace(
  room?: WorkroomSummary | null
): WorkroomWorkspaceMount | null {
  if (!room || room.workspaces.length === 0) return null;
  return room.workspaces.find((w) => w.is_primary) ?? room.workspaces[0] ?? null;
}

export function buildMemberSessionSummary(opts: {
  machineId: string;
  workroom: WorkroomSummary;
  member: WorkroomMember;
  historicalSession?: WorkroomMemberSession | null;
}): SessionSummary | null {
  const { machineId, workroom, member, historicalSession } = opts;
  const sessionId = historicalSession?.session_id || member.session_id;
  const agentType = historicalSession?.session_agent_type || member.session_agent_type || "agy";
  if (!sessionId) return null;

  const primaryWs = getWorkroomPrimaryWorkspace(workroom);
  const projectPath = resolveEffectiveWorkspacePath(primaryWs);
  const projectName = primaryWs?.label || workroom.title || "Workroom";

  const isLiveRunning =
    !historicalSession && (member.status === "running" || member.status === "waiting_input");

  return {
    machine_id: machineId,
    agent_type: agentType,
    project_id: projectPath || `workroom:${workroom.id}`,
    project_name: projectName,
    project_path: projectPath,
    is_git_repo: Boolean(primaryWs?.git_worktree?.enabled),
    session_id: sessionId,
    title: `${member.display_name || member.coworker_id} · ${workroom.title}`,
    status: historicalSession ? "idle" : member.status,
    control_mode: "native",
    is_automated: true,
    is_bot: true,
    last_error: historicalSession ? undefined : member.last_error,
    last_content_seq: 0,
    last_read_seq: 0,
    has_unread: false,
    watched: false,
    // Never mirror volatile `workroom.updated_at` or in-flight `member.last_active_at`
    // while a member turn is actively running (#805), so `useSessionLiveSync` does not
    // repeatedly restart & starve its initial `read_messages` RPC.
    last_completed_at: historicalSession
      ? historicalSession.ended_at || historicalSession.started_at || 0
      : isLiveRunning
        ? 0
        : member.last_active_at || 0,
  };
}

/**
 * Detects an out-of-order pre-rotation snapshot (e.g. an HTTP `RefreshWorkroomAll`
 * response or delayed `workroom.updated` frame carrying the member's pre-rotation
 * `running` status and old `session_id`) arriving after `workroom.member_status`
 * has already rotated the member to `idle` with a cleared `session_id` and persisted
 * `pending_refresh_summary`.
 */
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
 * Monotonically merges an incoming WorkroomSummary (e.g. from `workroom.updated`,
 * `GetWorkroom`, or `RefreshWorkroomAll`) onto existing client state so stale or
 * out-of-order WebSocket/HTTP snapshots can never regress `feed_epoch_msg_id` /
 * `feed_epoch_count` / `earlier_message_count` (`#696 [E3]`), overwrite members
 * whose watermark or graceful rotation already completed, or wipe cached member
 * session histories.
 */
export function mergeWorkroomSummary(
  prev: WorkroomSummary | null | undefined,
  incoming: WorkroomSummary
): WorkroomSummary {
  if (!prev || prev.id !== incoming.id) {
    return incoming;
  }
  const prevEpoch = prev.feed_epoch_msg_id ?? 0;
  const incEpoch = incoming.feed_epoch_msg_id ?? 0;
  const prevEpochNewer = prevEpoch > incEpoch;
  const incEpochNewer = incEpoch > prevEpoch;

  const prevById = new Map(prev.members.map((m) => [m.coworker_id, m]));
  const mergedMembers = incoming.members.map((inc) => {
    const cur = prevById.get(inc.coworker_id);
    if (!cur) return inc;
    if (cur.last_read_msg_id > inc.last_read_msg_id) {
      return cur;
    }
    if (isStalePreRefreshMemberSnapshot(cur, inc)) {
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
    members: mergedMembers,
    roster_rev: mergedRosterRev || undefined,
    linked_groups: incoming.linked_groups ?? prev.linked_groups,
    message_count: prevEpochNewer
      ? Math.max(prev.message_count, incoming.message_count)
      : incoming.message_count,
    updated_at: prevEpochNewer
      ? Math.max(prev.updated_at, incoming.updated_at)
      : incoming.updated_at,
    feed_epoch_msg_id: mergedEpochMsgId || undefined,
    feed_epoch_count: mergedEpochCount || undefined,
    earlier_message_count: mergedEarlierCount || undefined,
  };
}

export function mergeWorkroomInList(
  prev: ReadonlyArray<WorkroomSummary>,
  updated: WorkroomSummary
): WorkroomSummary[] {
  const idx = prev.findIndex((r) => r.id === updated.id);
  if (idx < 0) {
    return [updated, ...prev];
  }
  const next = [...prev];
  next[idx] = mergeWorkroomSummary(prev[idx], updated);
  return next;
}

/**
 * Monotonically merges a WorkroomSummary returned in an HTTP PostWorkroomMessageResponse
 * onto existing live client state. Because `deliverTurn` runs asynchronously and pushes
 * WebSocket events (`workroom.member_status`, `workroom.updated`, `workroom.message`)
 * that can arrive before the HTTP RPC response, this prevents an older HTTP snapshot
 * from regressing any member whose watermark (`last_read_msg_id`) already advanced,
 * or regressing room message_count / needs_owner_attention when newer events arrived.
 */
export function mergePostMessageWorkroomSnapshot(
  prev: WorkroomSummary | null | undefined,
  incoming: WorkroomSummary
): WorkroomSummary {
  if (!prev || prev.id !== incoming.id) {
    return incoming;
  }
  const prevById = new Map(prev.members.map((m) => [m.coworker_id, m]));
  let anyMemberAdvanced = false;
  const mergedMembers = incoming.members.map((inc) => {
    const cur = prevById.get(inc.coworker_id);
    if (!cur) return inc;
    if (cur.last_read_msg_id > inc.last_read_msg_id) {
      anyMemberAdvanced = true;
      return cur;
    }
    if (
      cur.last_read_msg_id === inc.last_read_msg_id &&
      cur.status === "waiting_input" &&
      inc.status === "running"
    ) {
      anyMemberAdvanced = true;
      return cur;
    }
    return {
      ...inc,
      sessions: inc.sessions ?? cur.sessions,
    };
  });
  const prevEpoch = prev.feed_epoch_msg_id ?? 0;
  const incEpoch = incoming.feed_epoch_msg_id ?? 0;
  const prevEpochNewer = prevEpoch > incEpoch;
  const incEpochNewer = incEpoch > prevEpoch;
  const hasNewerRoomState =
    anyMemberAdvanced ||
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

  return {
    ...incoming,
    status: hasNewerRoomState ? prev.status : incoming.status,
    pause_reason: hasNewerRoomState ? prev.pause_reason : (incoming.pause_reason ?? ""),
    completion_summary: hasNewerRoomState
      ? prev.completion_summary
      : (incoming.completion_summary ?? ""),
    autonomous_turns_since_owner: hasNewerRoomState
      ? prev.autonomous_turns_since_owner
      : incoming.autonomous_turns_since_owner,
    archived_at: hasNewerRoomState ? prev.archived_at : incoming.archived_at,
    members: mergedMembers,
    message_count: Math.max(prev.message_count, incoming.message_count),
    feed_epoch_msg_id: mergedEpochMsgId || undefined,
    feed_epoch_count: mergedEpochCount || undefined,
    earlier_message_count: mergedEarlierCount || undefined,
    updated_at: Math.max(prev.updated_at, incoming.updated_at),
    needs_owner_attention: hasNewerRoomState
      ? prev.needs_owner_attention || incoming.needs_owner_attention
      : incoming.needs_owner_attention,
  };
}

/**
 * Merges server-truncated cross-epoch referenced message previews into a dedicated
 * lookup map (never mutating the main `messages` timeline array).
 */
export function mergeReferencedMessages(
  prev: Readonly<Record<number, WorkroomMessage>>,
  incoming: ReadonlyArray<WorkroomMessage> | undefined
): Record<number, WorkroomMessage> {
  if (!incoming || incoming.length === 0) {
    return prev as Record<number, WorkroomMessage>;
  }
  let changed = false;
  const next: Record<number, WorkroomMessage> = { ...prev };
  for (const msg of incoming) {
    const cur = next[msg.id];
    if (!cur || cur.body_md !== msg.body_md || cur.created_at !== msg.created_at) {
      next[msg.id] = msg;
      changed = true;
    }
  }
  return changed ? next : (prev as Record<number, WorkroomMessage>);
}

export function applyMemberStatusToWorkroom(
  room: WorkroomSummary,
  ev: WorkroomMemberStatusEvent
): WorkroomSummary {
  if (room.id !== ev.room_id || !ev.member?.coworker_id) return room;
  let changed = false;
  const nextMembers = room.members.map((m) => {
    if (m.coworker_id !== ev.member.coworker_id) return m;
    changed = true;
    return {
      ...m,
      ...ev.member,
      // Go serializes empty strings with `omitempty`, so cleared runtime fields
      // are absent from JSON and must overwrite stale client values explicitly.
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

export function appendUniqueWorkroomMessage(
  prev: ReadonlyArray<WorkroomMessage>,
  msg: WorkroomMessage
): WorkroomMessage[] {
  const len = prev.length;
  if (len === 0) {
    return [msg];
  }
  const last = prev[len - 1]!;
  if (msg.id > last.id) {
    // O(1) strictly increasing append fast-path (normal real-time WS arrival).
    return [...prev, msg];
  }
  if (msg.id === last.id) {
    // Duplicate ID: preserve referential equality so React skips unnecessary re-renders.
    return prev as WorkroomMessage[];
  }
  // Binary search for duplicate check + exact insertion index in O(log N) comparisons.
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midId = prev[mid]!.id;
    if (midId === msg.id) {
      return prev as WorkroomMessage[];
    }
    if (midId < msg.id) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const next = prev.slice();
  next.splice(lo, 0, msg);
  return next;
}

export interface HistoricalMemberSessionOption {
  session: WorkroomMemberSession;
  /** 1-based chronological session number (Session #1 = oldest). */
  sessionNumber: number;
}

/**
 * Extracts pre-refresh historical sessions for a workroom member.
 * Backend `ListMemberSessions` returns all sessions ordered `started_at ASC`
 * (oldest first), including the active live session (`session_id === member.session_id`).
 * Excludes the active live session, assigns 1-based chronological numbers, and
 * returns options newest-first for the dropdown.
 */
export function getHistoricalMemberSessions(
  member?: Pick<WorkroomMember, "session_id" | "sessions"> | null
): HistoricalMemberSessionOption[] {
  const all = member?.sessions;
  if (!all || all.length === 0) return [];
  const activeSessionId = member.session_id;
  const historicalAsc = all.filter((s) => !activeSessionId || s.session_id !== activeSessionId);
  return historicalAsc
    .map((session, idx) => ({
      session,
      sessionNumber: idx + 1,
    }))
    .reverse();
}

export function markRoomMessageSeen(
  seenByRoom: Map<string, Set<number>>,
  roomId: string,
  messageId: number
): boolean {
  let seen = seenByRoom.get(roomId);
  if (!seen) {
    seen = new Set<number>();
    seenByRoom.set(roomId, seen);
  }
  if (seen.has(messageId)) {
    return false;
  }
  seen.add(messageId);
  return true;
}

export function applyWorkroomMessageToList(
  rooms: ReadonlyArray<WorkroomSummary>,
  roomId: string,
  message: Pick<WorkroomMessage, "created_at">,
  isNewMessage: boolean
): WorkroomSummary[] {
  return rooms.map((r) => {
    if (r.id !== roomId) return r;
    return {
      ...r,
      message_count: isNewMessage ? r.message_count + 1 : r.message_count,
      updated_at: Math.max(r.updated_at, message.created_at),
    };
  });
}
