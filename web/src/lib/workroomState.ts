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
    last_completed_at: historicalSession
      ? historicalSession.ended_at || historicalSession.started_at || 0
      : isLiveRunning
        ? 0
        : member.last_active_at || 0,
  };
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

function isStaleRunningMemberSnapshot(
  cur: WorkroomMember,
  inc: WorkroomMember,
  opts: { postedMsgId?: number; prevRoomNewer: boolean }
): boolean {
  if (cur.last_read_msg_id !== inc.last_read_msg_id || inc.status !== "running") {
    return false;
  }
  if (cur.status === "waiting_input") {
    return true;
  }
  if (cur.status === "idle" || cur.status === "error") {
    if (opts.postedMsgId !== undefined && cur.last_read_msg_id >= opts.postedMsgId) {
      return true;
    }
    if (opts.prevRoomNewer) {
      return true;
    }
  }
  return false;
}

function mergeWorkroomMembers(
  prevMembers: ReadonlyArray<WorkroomMember>,
  incomingMembers: ReadonlyArray<WorkroomMember>,
  opts: { postedMsgId?: number; prevRoomNewer: boolean }
): { members: WorkroomMember[]; anyMemberAdvanced: boolean } {
  const prevById = new Map(prevMembers.map((m) => [m.coworker_id, m]));
  let anyMemberAdvanced = false;
  const members = incomingMembers.map((inc) => {
    const cur = prevById.get(inc.coworker_id);
    if (!cur) return inc;
    if (cur.last_read_msg_id > inc.last_read_msg_id) {
      anyMemberAdvanced = true;
      return cur;
    }
    if (
      isStalePreRefreshMemberSnapshot(cur, inc) ||
      isStaleRunningMemberSnapshot(cur, inc, opts)
    ) {
      anyMemberAdvanced = true;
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
  return { members, anyMemberAdvanced };
}

function mergeWorkroomEpochAndRoster(prev: WorkroomSummary, incoming: WorkroomSummary) {
  const prevEpoch = prev.feed_epoch_msg_id ?? 0;
  const incEpoch = incoming.feed_epoch_msg_id ?? 0;
  const prevEpochNewer = prevEpoch > incEpoch;
  const incEpochNewer = incEpoch > prevEpoch;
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
    prevEpochNewer,
    incEpochNewer,
    roster_rev: mergedRosterRev || undefined,
    linked_groups: incoming.linked_groups ?? prev.linked_groups,
    feed_epoch_msg_id: mergedEpochMsgId || undefined,
    feed_epoch_count: mergedEpochCount || undefined,
    earlier_message_count: mergedEarlierCount || undefined,
  };
}

function finalizeMergedWorkroomSummary(opts: {
  prev: WorkroomSummary;
  incoming: WorkroomSummary;
  meta: Omit<ReturnType<typeof mergeWorkroomEpochAndRoster>, "prevEpochNewer" | "incEpochNewer">;
  members: WorkroomMember[];
  preservePrevRoomState: boolean;
  monotonicCounts: boolean;
}): WorkroomSummary {
  const { prev, incoming, meta, members, preservePrevRoomState, monotonicCounts } = opts;
  return {
    ...incoming,
    ...meta,
    status: preservePrevRoomState ? prev.status : incoming.status,
    pause_reason: preservePrevRoomState ? prev.pause_reason : (incoming.pause_reason ?? ""),
    completion_summary: preservePrevRoomState
      ? prev.completion_summary
      : (incoming.completion_summary ?? ""),
    autonomous_turns_since_owner: preservePrevRoomState
      ? prev.autonomous_turns_since_owner
      : incoming.autonomous_turns_since_owner,
    archived_at: preservePrevRoomState ? prev.archived_at : incoming.archived_at,
    members,
    message_count:
      monotonicCounts || preservePrevRoomState
        ? Math.max(prev.message_count, incoming.message_count)
        : incoming.message_count,
    updated_at:
      monotonicCounts || preservePrevRoomState
        ? Math.max(prev.updated_at, incoming.updated_at)
        : incoming.updated_at,
    needs_owner_attention: preservePrevRoomState
      ? prev.needs_owner_attention || incoming.needs_owner_attention
      : incoming.needs_owner_attention,
  };
}

interface MergeWorkroomSummaryOptions {
  /**
   * When true (stale-prone HTTP read snapshots such as `get_workroom`), preserve
   * newer same-epoch room metadata instead of letting a late read regress live WS state.
   * Keep false (default) for authoritative write responses (`acknowledge_workroom`,
   * `withdraw_workroom_message`, etc.) and ordered live `workroom.updated` WS events.
   */
  preserveNewerRoomState?: boolean;
}

export function mergeWorkroomSummary(
  prev: WorkroomSummary | null | undefined,
  incoming: WorkroomSummary,
  opts?: MergeWorkroomSummaryOptions
): WorkroomSummary {
  if (!prev || prev.id !== incoming.id) {
    return incoming;
  }
  const prevRoomNewer =
    prev.updated_at > incoming.updated_at ||
    (prev.message_count > incoming.message_count && prev.updated_at >= incoming.updated_at);
  const { members } = mergeWorkroomMembers(prev.members, incoming.members, { prevRoomNewer });
  const { prevEpochNewer, incEpochNewer, ...meta } = mergeWorkroomEpochAndRoster(prev, incoming);
  const preservePrevRoomState =
    prevEpochNewer || (Boolean(opts?.preserveNewerRoomState) && prevRoomNewer && !incEpochNewer);

  return finalizeMergedWorkroomSummary({
    prev,
    incoming,
    meta,
    members,
    preservePrevRoomState,
    monotonicCounts: false,
  });
}

export function mergeWorkroomInList(
  prev: ReadonlyArray<WorkroomSummary>,
  updated: WorkroomSummary,
  opts?: MergeWorkroomSummaryOptions
): WorkroomSummary[] {
  const idx = prev.findIndex((r) => r.id === updated.id);
  if (idx < 0) {
    return [updated, ...prev];
  }
  const next = [...prev];
  next[idx] = mergeWorkroomSummary(prev[idx], updated, opts);
  return next;
}

export function mergePostMessageWorkroomSnapshot(
  prev: WorkroomSummary | null | undefined,
  incoming: WorkroomSummary,
  postedMsgId?: number
): WorkroomSummary {
  if (!prev || prev.id !== incoming.id) {
    return incoming;
  }
  const prevRoomNewer =
    prev.message_count > incoming.message_count || prev.updated_at > incoming.updated_at;
  const { members, anyMemberAdvanced } = mergeWorkroomMembers(prev.members, incoming.members, {
    postedMsgId,
    prevRoomNewer,
  });
  const { prevEpochNewer, incEpochNewer: _incEpochNewer, ...meta } = mergeWorkroomEpochAndRoster(
    prev,
    incoming
  );
  const hasNewerRoomState =
    anyMemberAdvanced ||
    prevEpochNewer ||
    prev.message_count > incoming.message_count ||
    prev.updated_at > incoming.updated_at;

  return finalizeMergedWorkroomSummary({
    prev,
    incoming,
    meta,
    members,
    preservePrevRoomState: hasNewerRoomState,
    monotonicCounts: true,
  });
}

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
    return [...prev, msg];
  }
  if (msg.id === last.id) {
    return prev as WorkroomMessage[];
  }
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

export function replaceWorkroomMessage(
  prev: ReadonlyArray<WorkroomMessage>,
  msg: WorkroomMessage
): WorkroomMessage[] {
  const idx = prev.findIndex((m) => m.id === msg.id);
  if (idx < 0) {
    return prev as WorkroomMessage[];
  }
  const next = prev.slice();
  next[idx] = msg;
  return next;
}

export function removeWorkroomMessage(
  prev: ReadonlyArray<WorkroomMessage>,
  messageId: number
): WorkroomMessage[] {
  const idx = prev.findIndex((m) => m.id === messageId);
  if (idx < 0) {
    return prev as WorkroomMessage[];
  }
  const next = prev.slice();
  next.splice(idx, 1);
  return next;
}

export interface HistoricalMemberSessionOption {
  session: WorkroomMemberSession;
  sessionNumber: number;
}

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

export function unmarkRoomMessageSeen(
  seenByRoom: Map<string, Set<number>>,
  roomId: string,
  messageId: number
): void {
  const seen = seenByRoom.get(roomId);
  if (seen) {
    seen.delete(messageId);
  }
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
