import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Link2,
  List,
  Loader2,
  Network,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Square,
  Star,
  Unlink,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import {
  ActionAbortWorkroomMember,
  ActionImportGroupToWorkroom,
  ActionInviteWorkroomMember,
  ActionPauseWorkroom,
  ActionRefreshWorkroomAll,
  ActionRefreshWorkroomMember,
  ActionRemoveWorkroomMember,
  ActionResumeWorkroom,
  ActionSetWorkroomLead,
  ActionUpdateWorkroomGroupLink,
  type CoworkerGroup,
  type CoworkerSummary,
  type HydraClient,
  type ImportGroupToWorkroomResponse,
  type UpdateWorkroomGroupLinkResponse,
  type VaultKeyManager,
  type WorkroomActionResponse,
  type WorkroomGroupSyncMode,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { formatRosterDeltaCounts } from "./workGroupHelpers.js";
import { buildOrgTreeRows, roleTagBadgeClass } from "./workroomOrgHelpers.js";
import { getAddressedMembersForMessage } from "./roomFeedHelpers.js";
import {
  applyMemberStatusToWorkroom,
  resolveEffectiveWorkspacePath,
} from "./coworkersState.js";
import { WorkroomMemoryCard } from "./WorkroomMemoryCard.js";
import { WorkroomSchedulesCard } from "./WorkroomSchedulesCard.js";
import { Tooltip } from "../Tooltip.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  contextHealthBadgeClass,
  coworkerCompositeKey,
  dispatchSignedCoworkerAction,
  formatContextHealthBadgeText,
  formatContextHealthTooltip,
  formatCoworkerScopeLabel,
  formatWorkroomMemberStatus,
  getCoworkerColorToken,
  getCoworkerInitials,
  shortenPathLabel,
  workroomMemberStatusDotClass,
} from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export function getInvitableCoworkers(
  available: ReadonlyArray<CoworkerSummary>,
  currentMembers: ReadonlyArray<Pick<WorkroomMember, "coworker_id">>
): CoworkerSummary[] {
  const existing = new Set(currentMembers.map((m) => m.coworker_id));
  return available.filter(
    (c) => c.trust_status === "trusted" && !existing.has(c.id)
  );
}

export function computeMemberUnreadCount(
  room: WorkroomSummary,
  member: WorkroomMember,
  messages?: ReadonlyArray<WorkroomMessage>
): number {
  const fromMessages = (messages ?? []).reduce((acc, msg) => {
    if (msg.id <= member.last_read_msg_id) return acc;
    const targets = getAddressedMembersForMessage(msg, room);
    return targets.some((t) => t.coworker_id === member.coworker_id) ? acc + 1 : acc;
  }, 0);
  return Math.max(member.unread_count ?? 0, fromMessages);
}

/**
 * Single-pass O(N) precomputation of unread message counts across all workroom
 * members (walks backward from newest message and stops early once `msg.id <= minLastReadId`).
 */
export function computeWorkroomUnreadCountsByMember(
  room: WorkroomSummary,
  messages?: ReadonlyArray<WorkroomMessage>
): Map<string, number> {
  const counts = new Map<string, number>();
  if (room.members.length === 0) return counts;

  let minLastReadId = Number.POSITIVE_INFINITY;
  const lastReadById = new Map<string, number>();
  for (const m of room.members) {
    counts.set(m.coworker_id, 0);
    lastReadById.set(m.coworker_id, m.last_read_msg_id);
    if (m.last_read_msg_id < minLastReadId) {
      minLastReadId = m.last_read_msg_id;
    }
  }

  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.id <= minLastReadId) break;
      const targets = getAddressedMembersForMessage(msg, room);
      for (const target of targets) {
        const lastRead = lastReadById.get(target.coworker_id) ?? 0;
        if (msg.id > lastRead) {
          counts.set(target.coworker_id, (counts.get(target.coworker_id) ?? 0) + 1);
        }
      }
    }
  }

  for (const m of room.members) {
    const computed = counts.get(m.coworker_id) ?? 0;
    const serverUnread = m.unread_count ?? 0;
    if (serverUnread > computed) {
      counts.set(m.coworker_id, serverUnread);
    }
  }
  return counts;
}

export interface WorkroomRightRailProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  messages?: ReadonlyArray<WorkroomMessage>;
  availableCoworkers: ReadonlyArray<CoworkerSummary>;
  groups?: ReadonlyArray<CoworkerGroup>;
  groupsSupported?: boolean;
  onInspectMember: (member: WorkroomMember) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onOpenGroupSync?: (groupId: string, groupName: string) => void;
  onOpenOrgModal?: () => void;
  initialMemberViewMode?: "list" | "org_tree";
  onBrowseWorkspace?: (mount: WorkroomWorkspaceMount) => void;
  onOpenWorkspaceDiff?: (mount: WorkroomWorkspaceMount) => void;
  activeWorkspaceMountId?: string | null;
  writesDisabled?: boolean;
  onRequestUnlock: () => void;
  schedules?: ReadonlyArray<WorkroomSchedule>;
  loadingSchedules?: boolean;
  schedulesFocusSeq?: number;
  onOpenNewSchedule?: () => void;
  onEditSchedule?: (schedule: WorkroomSchedule) => void;
  onToggleSchedule?: (
    schedule: WorkroomSchedule,
    nextEnabled: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onRunScheduleNow?: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
  onDeleteSchedule?: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
}

type RightRailPendingConfirm =
  | { kind: "refresh_all" }
  | { kind: "pause" }
  | { kind: "refresh_member"; memberId: string; memberName: string }
  | { kind: "force_reset"; memberId: string; memberName: string }
  | { kind: "abort_member"; memberId: string; memberName: string }
  | { kind: "remove_member"; memberId: string; memberName: string }
  | { kind: "unbind_group"; groupId: string; groupName: string };

function WorkroomRightRailInner({
  client,
  vault,
  machineId,
  workroom,
  messages,
  availableCoworkers,
  groups = [],
  groupsSupported = true,
  onInspectMember,
  onWorkroomUpdated,
  onOpenGroupSync,
  onOpenOrgModal,
  initialMemberViewMode = "list",
  onBrowseWorkspace,
  onOpenWorkspaceDiff,
  activeWorkspaceMountId = null,
  writesDisabled = false,
  onRequestUnlock,
  schedules,
  loadingSchedules = false,
  schedulesFocusSeq = 0,
  onOpenNewSchedule,
  onEditSchedule,
  onToggleSchedule,
  onRunScheduleNow,
  onDeleteSchedule,
}: WorkroomRightRailProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [memberViewMode, setMemberViewMode] = useState<"list" | "org_tree">(
    initialMemberViewMode
  );
  const [charterExpanded, setCharterExpanded] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteMode, setInviteMode] = useState<"individual" | "group">("individual");
  const [inviteId, setInviteId] = useState("");
  const [inviteAccess, setInviteAccess] = useState<"rw" | "ro">("rw");
  const [inviteGroupId, setInviteGroupId] = useState("");
  const [inviteGroupSyncMode, setInviteGroupSyncMode] =
    useState<WorkroomGroupSyncMode>("manual");
  const [inviteNotifyLead, setInviteNotifyLead] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<RightRailPendingConfirm | null>(null);

  useEffect(() => {
    setInviteOpen(false);
    setInviteMode("individual");
    setInviteId("");
    setInviteGroupId("");
    setInviteGroupSyncMode("manual");
    setInviteNotifyLead(true);
    setError("");
    setPendingConfirm(null);
  }, [workroom.id, machineId]);

  const invitable = useMemo(
    () => getInvitableCoworkers(availableCoworkers, workroom.members),
    [availableCoworkers, workroom.members]
  );

  const importableGroups = useMemo(() => {
    if (!groupsSupported) return [];
    return groups;
  }, [groups, groupsSupported]);

  const linkedGroups = workroom.linked_groups ?? [];

  const orgTreeRows = useMemo(
    () => buildOrgTreeRows(workroom.members, workroom.lead_coworker_id),
    [workroom.members, workroom.lead_coworker_id]
  );

  const roleBadgeLabel = (role: "lead" | "sub_lead" | "assistant" | "member"): string => {
    switch (role) {
      case "lead":
        return t("org.role.lead");
      case "sub_lead":
        return t("org.role.subLead");
      case "assistant":
        return t("org.role.assistant");
      default:
        return t("org.role.member");
    }
  };

  const unreadCountsByMember = useMemo(
    () => computeWorkroomUnreadCountsByMember(workroom, messages),
    [workroom, messages]
  );

  const isArchived = workroom.status === "archived";

  useEffect(() => {
    if (!isTabVisible || isArchived || writesDisabled) {
      setPendingConfirm(null);
    }
  }, [isTabVisible, isArchived, writesDisabled]);

  useEffect(() => {
    if (!pendingConfirm) return;
    if (pendingConfirm.kind === "refresh_all") {
      if (workroom.members.length === 0) setPendingConfirm(null);
      return;
    }
    if (pendingConfirm.kind === "pause") {
      if (workroom.status === "paused") setPendingConfirm(null);
      return;
    }
    if (pendingConfirm.kind === "unbind_group") {
      if (!linkedGroups.some((lg) => lg.group_id === pendingConfirm.groupId)) {
        setPendingConfirm(null);
      }
      return;
    }
    const targetMember = workroom.members.find((m) => m.coworker_id === pendingConfirm.memberId);
    if (!targetMember) {
      setPendingConfirm(null);
      return;
    }
    if (
      pendingConfirm.kind === "abort_member" &&
      targetMember.status !== "running" &&
      targetMember.status !== "waiting_input"
    ) {
      setPendingConfirm(null);
    } else if (pendingConfirm.kind === "remove_member" && workroom.members.length <= 1) {
      setPendingConfirm(null);
    }
  }, [pendingConfirm, workroom.members, workroom.status]);

  const runAction = async (
    key: string,
    action: string,
    payload: unknown
  ): Promise<boolean> => {
    setBusyKey(key);
    setError("");
    const res = await dispatchSignedCoworkerAction<
      WorkroomActionResponse & { member?: WorkroomMember }
    >({
      client,
      vault,
      machineId,
      action,
      payload,
      onRequestUnlock,
    });
    setBusyKey(null);
    if (res.locked) return false;
    if (!res.ok) {
      setError(res.error ?? t("coworkers.errActionFailed", { action }));
      return false;
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated?.(res.payload.workroom);
    } else if (res.payload?.member && onWorkroomUpdated) {
      onWorkroomUpdated(
        applyMemberStatusToWorkroom(workroom, {
          machine_id: machineId,
          room_id: workroom.id,
          member: res.payload.member,
        })
      );
    }
    return true;
  };

  const handleInvite = async () => {
    const selected =
      invitable.find((c) => coworkerCompositeKey(c) === inviteId) ?? invitable[0];
    if (!selected) return;
    const accessMap =
      workroom.workspaces.length > 0
        ? Object.fromEntries(workroom.workspaces.map((ws) => [ws.id, inviteAccess]))
        : undefined;
    const ok = await runAction("invite", ActionInviteWorkroomMember, {
      room_id: workroom.id,
      coworker_id: selected.id,
      scope_root: selected.scope_root || undefined,
      workspace_access: accessMap,
      notify_lead: inviteNotifyLead,
    });
    if (ok) {
      setInviteOpen(false);
      setInviteId("");
    }
  };

  const handleImportGroup = async () => {
    const selected =
      importableGroups.find((g) => g.id === inviteGroupId) ?? importableGroups[0];
    if (!selected) return;
    setBusyKey("import-group");
    setError("");
    const res = await dispatchSignedCoworkerAction<ImportGroupToWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionImportGroupToWorkroom,
      payload: {
        room_id: workroom.id,
        group_id: selected.id,
        sync_mode: inviteGroupSyncMode,
        apply_lead: !workroom.lead_coworker_id,
        notify_lead: inviteNotifyLead,
      },
      onRequestUnlock,
    });
    setBusyKey(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("groups.errImportToRoom"));
      return;
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated?.(res.payload.workroom);
    }
    setInviteOpen(false);
    setInviteGroupId("");
  };

  const handleUpdateGroupLink = async (
    groupId: string,
    opts: { sync_mode?: WorkroomGroupSyncMode; unbind?: boolean }
  ) => {
    setBusyKey(`group-link-${groupId}`);
    setError("");
    const res = await dispatchSignedCoworkerAction<UpdateWorkroomGroupLinkResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroomGroupLink,
      payload: {
        room_id: workroom.id,
        group_id: groupId,
        ...opts,
      },
      onRequestUnlock,
    });
    setBusyKey(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("groups.errUpdateLink"));
      return;
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated?.(res.payload.workroom);
    }
  };

  return (
    <aside
      aria-label={t("rightRail.aria")}
      className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-3 h-full min-h-0 overflow-y-auto"
    >
      {error && (
        <div
          role="alert"
          className="shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-2 text-[11px] text-danger flex items-start gap-1.5"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Members Section */}
      <section className="shrink-0 flex flex-col gap-2">
        <div
          data-testid="right-rail-members-header"
          className="flex items-center justify-between gap-1.5 min-w-0"
        >
          <div className="flex items-center gap-1 min-w-0">
            <Users className="h-3.5 w-3.5 shrink-0 text-accent-text" />
            <h3 className="text-xs font-semibold text-fg whitespace-nowrap truncate">
              {t("rightRail.members", { count: workroom.members.length })}
            </h3>
          </div>
          {!isArchived && (
            <div className="flex items-center gap-1 shrink-0">
              {workroom.members.length > 0 && (
                <button
                  type="button"
                  data-testid="right-rail-refresh-all-btn"
                  disabled={busyKey !== null || writesDisabled}
                  onClick={() => setPendingConfirm({ kind: "refresh_all" })}
                  title={t("rightRail.refreshAllTitle")}
                  aria-label={t("rightRail.refreshAllTitle")}
                  className="h-7 w-7 justify-center px-0 inline-flex items-center rounded-md border border-line bg-canvas hover:bg-hover text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition shrink-0"
                >
                  {busyKey === "refresh-all" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  <span className="sr-only">{t("rightRail.refreshAll")}</span>
                </button>
              )}
              <button
                type="button"
                disabled={writesDisabled}
                onClick={() => setInviteOpen((o) => !o)}
                className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition shrink-0"
              >
                <UserPlus className="h-3 w-3 shrink-0" />
                <span>{t("rightRail.inviteCoworker")}</span>
              </button>
            </div>
          )}
        </div>

        {/* Inline Invite Picker (Individual | Group inside expanded panel so header stays <= 32px) */}
        {inviteOpen && !isArchived && (
          <div
            data-testid="right-rail-invite-panel"
            className="rounded-xl border border-line bg-canvas p-2.5 flex flex-col gap-2"
          >
            {importableGroups.length > 0 && (
              <div className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5 self-start">
                <button
                  type="button"
                  data-testid="invite-mode-individual"
                  onClick={() => setInviteMode("individual")}
                  className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
                    inviteMode === "individual"
                      ? "bg-surface text-fg border border-line-subtle"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {t("groups.inviteModeIndividual")}
                </button>
                <button
                  type="button"
                  data-testid="invite-mode-group"
                  onClick={() => setInviteMode("group")}
                  className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
                    inviteMode === "group"
                      ? "bg-surface text-fg border border-line-subtle"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {t("groups.inviteModeGroup")}
                </button>
              </div>
            )}

            {inviteMode === "group" && importableGroups.length > 0 ? (
              <>
                <select
                  aria-label={t("groups.importGroupAria")}
                  data-testid="invite-group-select"
                  value={
                    inviteGroupId && importableGroups.some((g) => g.id === inviteGroupId)
                      ? inviteGroupId
                      : (importableGroups[0]?.id ?? "")
                  }
                  onChange={(e) => setInviteGroupId(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
                >
                  {importableGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name} ({g.members.length})
                      {g.default_lead_id ? ` · ★ @${g.default_lead_id}` : ""}
                    </option>
                  ))}
                </select>

                <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="invite-notify-lead-checkbox"
                    checked={inviteNotifyLead}
                    onChange={(e) => setInviteNotifyLead(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
                  />
                  <span>{t("groups.notifyLeadLabel")}</span>
                </label>

                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid="invite-group-sync-mode"
                    onClick={() =>
                      setInviteGroupSyncMode((prev) => (prev === "manual" ? "auto" : "manual"))
                    }
                    className={`rounded-md border px-2 py-1 text-[10.5px] font-medium ${
                      inviteGroupSyncMode === "auto"
                        ? "border-info-line bg-info-subtle text-info"
                        : "border-line bg-elevated text-fg-secondary"
                    }`}
                  >
                    {inviteGroupSyncMode === "auto"
                      ? t("groups.syncModeAuto")
                      : t("groups.syncModeManual")}
                  </button>
                  <button
                    type="button"
                    data-testid="invite-group-submit-btn"
                    disabled={busyKey === "import-group"}
                    onClick={() => void handleImportGroup()}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                  >
                    {busyKey === "import-group" && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    <span>{t("groups.importBtn")}</span>
                  </button>
                </div>
              </>
            ) : invitable.length === 0 ? (
              <p className="text-[11px] text-fg-muted">{t("rightRail.allInvited")}</p>
            ) : (
              <>
                <select
                  aria-label={t("rightRail.selectInviteAria")}
                  value={
                    inviteId &&
                    invitable.some((c) => coworkerCompositeKey(c) === inviteId)
                      ? inviteId
                      : invitable[0]
                        ? coworkerCompositeKey(invitable[0])
                        : ""
                  }
                  onChange={(e) => setInviteId(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
                >
                  {invitable.map((c) => {
                    const key = coworkerCompositeKey(c);
                    const scopeSuffix = c.scope_root
                      ? ` [${formatCoworkerScopeLabel(c.scope_root, locale)}]`
                      : "";
                    return (
                      <option key={key} value={key}>
                        {c.name} (@{c.id}){scopeSuffix} · {c.runtime.cli}
                      </option>
                    );
                  })}
                </select>
                <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="invite-notify-lead-checkbox"
                    checked={inviteNotifyLead}
                    onChange={(e) => setInviteNotifyLead(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
                  />
                  <span>{t("groups.notifyLeadLabel")}</span>
                </label>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setInviteAccess((prev) => (prev === "rw" ? "ro" : "rw"))
                    }
                    className={`rounded-md border px-2 py-1 font-mono text-[10.5px] font-medium ${
                      inviteAccess === "rw"
                        ? "border-info-line bg-info-subtle text-info"
                        : "border-line bg-elevated text-fg-secondary"
                    }`}
                  >
                    {t("rightRail.accessLabel", { mode: inviteAccess.toUpperCase() })}
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === "invite"}
                    onClick={() => void handleInvite()}
                    className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                  >
                    {busyKey === "invite" && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    <span>{t("rightRail.addBtn")}</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Compact List | Org Tree & Edit Org Sub-Row (kept strictly below header so header stays <= 32px) */}
        {workroom.members.length > 0 && (
          <div
            data-testid="right-rail-org-controls"
            className="flex items-center justify-between gap-1.5 min-w-0"
          >
            <div
              role="tablist"
              aria-label={t("org.memberViewToggleAria")}
              className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={memberViewMode === "list"}
                data-testid="right-rail-view-list"
                onClick={() => setMemberViewMode("list")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
                  memberViewMode === "list"
                    ? "bg-surface text-fg border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <List className="h-3 w-3 shrink-0" />
                <span>{t("org.viewList")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={memberViewMode === "org_tree"}
                data-testid="right-rail-view-org-tree"
                onClick={() => setMemberViewMode("org_tree")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
                  memberViewMode === "org_tree"
                    ? "bg-surface text-fg border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Network className="h-3 w-3 shrink-0" />
                <span>{t("org.viewOrgTree")}</span>
              </button>
            </div>

            {!isArchived && onOpenOrgModal && (
              <button
                type="button"
                data-testid="right-rail-edit-org-btn"
                disabled={writesDisabled}
                onClick={onOpenOrgModal}
                title={t("org.editOrgTitle")}
                className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover disabled:opacity-45 px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
              >
                <Network className="h-3 w-3 shrink-0" />
                <span>{t("org.editOrgBtn")}</span>
              </button>
            )}
          </div>
        )}

        {/* Member List OR Org Tree */}
        {memberViewMode === "org_tree" ? (
          <div data-testid="right-rail-org-tree" className="flex flex-col gap-1.5">
            {workroom.charter?.trim() && (
              <div
                data-testid="right-rail-charter-capsule"
                className="rounded-xl border border-line-subtle bg-surface-subtle p-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    aria-expanded={charterExpanded}
                    onClick={() => setCharterExpanded((v) => !v)}
                    className="inline-flex items-center gap-1 text-[10.5px] font-medium text-fg-secondary hover:text-fg min-w-0"
                  >
                    {charterExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0" />
                    )}
                    <ScrollText className="h-3 w-3 text-accent-text shrink-0" />
                    <span className="truncate">{t("org.charterCapsuleLabel")}</span>
                  </button>
                  {!isArchived && onOpenOrgModal && (
                    <button
                      type="button"
                      disabled={writesDisabled}
                      onClick={onOpenOrgModal}
                      className="text-[10px] font-medium text-accent-text hover:underline disabled:opacity-40 shrink-0"
                    >
                      {t("org.editOrgShort")}
                    </button>
                  )}
                </div>
                {charterExpanded ? (
                  <p className="text-[11px] text-fg-secondary whitespace-pre-wrap break-words leading-relaxed">
                    {workroom.charter}
                  </p>
                ) : (
                  <p className="text-[10.5px] text-fg-muted truncate" title={workroom.charter}>
                    {workroom.charter}
                  </p>
                )}
              </div>
            )}

            {orgTreeRows.map((row) => {
              const member = row.member;
              const token = getCoworkerColorToken(member.color, member.coworker_id);
              const indentClass =
                row.depth === 0 ? "" : row.depth === 1 ? "ml-3 pl-2 border-l-2 border-line-subtle" : "ml-6 pl-2 border-l-2 border-line-subtle";
              const mandate = (member.room_mandate ?? "").trim();

              return (
                <div
                  key={member.coworker_id}
                  data-testid={`org-tree-node-${member.coworker_id}`}
                  data-org-depth={row.depth}
                  data-org-role={row.effectiveRole}
                  className={indentClass}
                >
                  <button
                    type="button"
                    onClick={() => onInspectMember(member)}
                    className="w-full rounded-xl border border-line bg-canvas hover:bg-hover px-2.5 py-2 text-left flex flex-col gap-1 transition"
                  >
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0 flex-1">
                        <div
                          className={`h-5 w-5 rounded-md border flex items-center justify-center text-[10px] font-semibold shrink-0 ${token.avatar}`}
                        >
                          {member.avatar?.trim() ||
                            getCoworkerInitials(member.display_name, member.coworker_id)}
                        </div>
                        <span className="text-xs font-medium text-fg truncate">
                          {member.display_name || member.coworker_id}
                        </span>
                        {row.effectiveRole !== "member" && (
                          <span
                            data-testid={`org-tree-role-${member.coworker_id}`}
                            className={`inline-flex items-center gap-0.5 rounded border px-1 py-0.25 text-[9.5px] font-medium shrink-0 ${roleTagBadgeClass(
                              row.effectiveRole
                            )}`}
                          >
                            {row.effectiveRole === "lead" && (
                              <Star className="h-2.5 w-2.5 fill-current shrink-0" />
                            )}
                            <span>{roleBadgeLabel(row.effectiveRole)}</span>
                          </span>
                        )}
                      </div>
                      <span
                        title={formatWorkroomMemberStatus(member.status, locale)}
                        className={`h-2 w-2 rounded-full shrink-0 ${workroomMemberStatusDotClass(
                          member.status
                        )}`}
                      />
                    </div>
                    {mandate && (
                      <p
                        data-testid={`org-tree-mandate-${member.coworker_id}`}
                        title={mandate}
                        className="text-[10.5px] text-fg-muted truncate pl-6"
                      >
                        {mandate}
                      </p>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
        <div className="flex flex-col gap-2">
          {workroom.members.map((member) => {
            const isLead = workroom.lead_coworker_id === member.coworker_id;
            const token = getCoworkerColorToken(member.color, member.coworker_id);
            const isActiveRun =
              member.status === "running" || member.status === "waiting_input";
            const unreadCount =
              unreadCountsByMember.get(member.coworker_id) ?? member.unread_count ?? 0;
            const memberStatusLabel = formatWorkroomMemberStatus(member.status, locale);

            return (
              <div
                key={member.coworker_id}
                data-testid={`rail-member-${member.coworker_id}`}
                className="rounded-xl border border-line bg-canvas p-2.5 flex flex-col gap-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onInspectMember(member)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left group"
                  >
                    <div className="relative shrink-0">
                      <div
                        className={`h-8 w-8 rounded-lg border flex items-center justify-center text-xs font-semibold ${token.avatar}`}
                      >
                        {member.avatar?.trim() ||
                          getCoworkerInitials(member.display_name, member.coworker_id)}
                      </div>
                      <span
                        title={t("rightRail.statusTitle", { status: memberStatusLabel })}
                        data-testid={`member-status-dot-${member.coworker_id}`}
                        className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-canvas ${workroomMemberStatusDotClass(
                          member.status
                        )}`}
                      />
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-xs font-semibold text-fg group-hover:text-accent-text truncate transition">
                          {member.display_name}
                        </span>
                        {isLead && (
                          <span
                            data-testid={`lead-badge-${member.coworker_id}`}
                            className="inline-flex items-center gap-0.5 rounded border border-accent-line bg-accent-subtle px-1 py-0.25 text-[9.5px] font-medium text-accent-text shrink-0"
                          >
                            <Star className="h-2.5 w-2.5 fill-current" />
                            <span>{t("rightRail.leadBadge")}</span>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 text-[10.5px] text-fg-muted min-w-0">
                        <span className="truncate min-w-0">
                          @{member.coworker_id} · {memberStatusLabel}
                        </span>
                        {member.session_id &&
                          member.context_health &&
                          (() => {
                            const tooltipText = formatContextHealthTooltip(
                              member.context_health,
                              locale
                            );
                            return (
                              <Tooltip content={tooltipText} side="top">
                                <span
                                  data-testid={`member-context-health-${member.coworker_id}`}
                                  aria-label={tooltipText}
                                  className={`shrink-0 whitespace-nowrap tabular-nums rounded border px-1 py-0.25 text-[9.5px] font-medium ${contextHealthBadgeClass(
                                    member.context_health.level
                                  )}`}
                                >
                                  {formatContextHealthBadgeText(member.context_health, locale)}
                                </span>
                              </Tooltip>
                            );
                          })()}
                        {unreadCount > 0 && (
                          <span
                            data-testid={`member-unread-badge-${member.coworker_id}`}
                            className="shrink-0 rounded-full border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[9.5px] font-medium text-warning tabular-nums"
                          >
                            {isActiveRun
                              ? t("rightRail.queuedBadge", { count: unreadCount })
                              : t("rightRail.unreadBadge", { count: unreadCount })}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>

                  {(() => {
                    const accessValues = member.workspace_access
                      ? Object.values(member.workspace_access)
                      : [];
                    const isRO =
                      accessValues.length > 0 && accessValues.every((v) => v === "ro");
                    const label = isRO ? "RO" : "RW";
                    return (
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium shrink-0 ${
                          !isRO
                            ? "border-info-line bg-info-subtle text-info"
                            : "border-line bg-elevated text-fg-secondary"
                        }`}
                      >
                        {label}
                      </span>
                    );
                  })()}
                </div>

                {member.last_error && (
                  <div className="rounded-md border border-danger-line bg-danger-subtle px-2 py-1 text-[10.5px] text-danger line-clamp-2">
                    {member.last_error}
                  </div>
                )}

                {!isArchived && (
                  <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-line-subtle">
                    <button
                      type="button"
                      data-testid={`right-rail-refresh-context-${member.coworker_id}`}
                      disabled={busyKey !== null || writesDisabled}
                      onClick={() =>
                        setPendingConfirm({
                          kind: "refresh_member",
                          memberId: member.coworker_id,
                          memberName: member.display_name || member.coworker_id,
                        })
                      }
                      title={t("rightRail.refreshContextTitle")}
                      className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-1.5 py-0.5 text-[10px] text-fg-secondary hover:text-fg disabled:opacity-50"
                    >
                      <RefreshCw className="h-2.5 w-2.5" />
                      <span>{t("rightRail.refreshContext")}</span>
                    </button>

                    {(Boolean(member.session_id) || member.status === "error") && (
                      <button
                        type="button"
                        data-testid={`right-rail-force-reset-${member.coworker_id}`}
                        disabled={busyKey !== null || writesDisabled}
                        onClick={() =>
                          setPendingConfirm({
                            kind: "force_reset",
                            memberId: member.coworker_id,
                            memberName: member.display_name || member.coworker_id,
                          })
                        }
                        title={t("rightRail.forceResetTitle")}
                        className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle hover:opacity-90 px-1.5 py-0.5 text-[10px] font-medium text-warning disabled:opacity-50"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        <span>{t("rightRail.forceReset")}</span>
                      </button>
                    )}

                    {isActiveRun && (
                      <button
                        type="button"
                        data-testid={`right-rail-abort-${member.coworker_id}`}
                        disabled={busyKey !== null || writesDisabled}
                        onClick={() =>
                          setPendingConfirm({
                            kind: "abort_member",
                            memberId: member.coworker_id,
                            memberName: member.display_name || member.coworker_id,
                          })
                        }
                        title={t("rightRail.abortTitle")}
                        className="inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle px-1.5 py-0.5 text-[10px] font-medium text-danger disabled:opacity-50"
                      >
                        <Square className="h-2.5 w-2.5" />
                        <span>{t("rightRail.abort")}</span>
                      </button>
                    )}

                    {!isLead && workroom.members.length > 1 && (
                      <button
                        type="button"
                        disabled={busyKey !== null || writesDisabled}
                        onClick={() =>
                          void runAction(
                            `lead-${member.coworker_id}`,
                            ActionSetWorkroomLead,
                            { room_id: workroom.id, lead_coworker_id: member.coworker_id }
                          )
                        }
                        title={t("rightRail.makeLeadTitle")}
                        className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-1.5 py-0.5 text-[10px] text-fg-secondary hover:text-fg disabled:opacity-50"
                      >
                        <Star className="h-2.5 w-2.5" />
                        <span>{t("rightRail.makeLead")}</span>
                      </button>
                    )}

                    {workroom.members.length > 1 && (
                      <button
                        type="button"
                        data-testid={`right-rail-remove-${member.coworker_id}`}
                        disabled={busyKey !== null || writesDisabled}
                        onClick={() =>
                          setPendingConfirm({
                            kind: "remove_member",
                            memberId: member.coworker_id,
                            memberName: member.display_name || member.coworker_id,
                          })
                        }
                        title={t("rightRail.removeMemberTitle", { name: member.display_name })}
                        aria-label={t("rightRail.removeMemberTitle", { name: member.display_name })}
                        className="ml-auto inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-danger-subtle hover:border-danger-line hover:text-danger px-1.5 py-0.5 text-[10px] text-fg-muted disabled:opacity-50"
                      >
                        <UserMinus className="h-2.5 w-2.5" />
                        <span>{t("rightRail.remove")}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        )}
      </section>

      {/* Linked Work Groups Section */}
      {linkedGroups.length > 0 && (
        <section
          data-testid="right-rail-linked-groups"
          className="shrink-0 flex flex-col gap-2 pt-2 border-t border-line-subtle"
        >
          <div className="flex items-center gap-1.5">
            <Link2 className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <h3 className="text-xs font-semibold text-fg">
              {t("groups.linkedGroupsHeading", { count: linkedGroups.length })}
            </h3>
          </div>

          <div className="flex flex-col gap-1.5">
            {linkedGroups.map((lg) => {
              const deltaText = formatRosterDeltaCounts(lg);
              const isAuto = lg.sync_mode === "auto";
              return (
                <div
                  key={lg.group_id}
                  data-testid={`rail-linked-group-${lg.group_id}`}
                  className={`rounded-xl border p-2.5 flex flex-col gap-1.5 ${
                    lg.out_of_sync
                      ? "border-warning-line bg-warning-subtle/25"
                      : "border-line bg-canvas"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <span className="text-xs font-medium text-fg truncate">
                      {lg.group_name}
                    </span>
                    {!isArchived && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          data-testid={`rail-linked-group-mode-${lg.group_id}`}
                          disabled={busyKey !== null || writesDisabled}
                          title={t("groups.syncModeToggleTitle")}
                          onClick={() =>
                            void handleUpdateGroupLink(lg.group_id, {
                              sync_mode: isAuto ? "manual" : "auto",
                            })
                          }
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-40 transition ${
                            isAuto
                              ? "border-info-line bg-info-subtle text-info"
                              : "border-line bg-surface-subtle text-fg-secondary"
                          }`}
                        >
                          {isAuto ? t("groups.syncModeAuto") : t("groups.syncModeManual")}
                        </button>
                        <button
                          type="button"
                          data-testid={`rail-linked-group-unbind-${lg.group_id}`}
                          disabled={busyKey !== null || writesDisabled}
                          title={t("groups.unbindGroupTitle")}
                          aria-label={t("groups.unbindGroupAria", { name: lg.group_name })}
                          onClick={() =>
                            setPendingConfirm({
                              kind: "unbind_group",
                              groupId: lg.group_id,
                              groupName: lg.group_name,
                            })
                          }
                          className="h-5 w-5 inline-flex items-center justify-center rounded border border-transparent hover:border-danger-line hover:bg-danger-subtle text-fg-muted hover:text-danger disabled:opacity-40 transition"
                        >
                          <Unlink className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {lg.out_of_sync && !isArchived && (
                    <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-warning-line/40">
                      <span className="text-[10.5px] font-medium text-warning truncate">
                        {deltaText
                          ? t("groups.outOfSyncBadgeDelta", { delta: deltaText })
                          : t("groups.outOfSyncBadge")}
                      </span>
                      {onOpenGroupSync && (
                        <button
                          type="button"
                          data-testid={`rail-linked-group-sync-${lg.group_id}`}
                          disabled={writesDisabled}
                          onClick={() => onOpenGroupSync(lg.group_id, lg.group_name)}
                          className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-surface hover:bg-hover disabled:opacity-40 px-2 py-0.5 text-[10.5px] font-medium text-warning shrink-0 transition"
                        >
                          <RefreshCw className="h-2.5 w-2.5" />
                          <span>{t("groups.previewAndSyncBtn")}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Workspaces Section (0 / 1 / N) */}
      <section className="shrink-0 flex flex-col gap-2 pt-2 border-t border-line-subtle">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-fg">
            {t("rightRail.workspaces", { count: workroom.workspaces.length })}
          </h3>
        </div>

        {workroom.workspaces.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line bg-surface-subtle px-3 py-4 text-center text-[11px] text-fg-muted">
            {t("rightRail.noWorkspaces")}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {workroom.workspaces.map((mount) => {
              const hasWorktree = Boolean(mount.git_worktree?.enabled);
              const effectivePath = resolveEffectiveWorkspacePath(mount);
              const hasIsolatedWorktreePath = Boolean(
                hasWorktree &&
                  mount.git_worktree?.worktree_path &&
                  mount.git_worktree.worktree_path !== mount.path
              );
              const worktreeTooltipLine = hasIsolatedWorktreePath
                ? t("rightRail.worktreePathTooltip", { worktreePath: effectivePath })
                : "";
              const sourceTooltipLine = hasIsolatedWorktreePath
                ? t("rightRail.sourcePathTooltip", { sourcePath: mount.path })
                : "";
              const worktreeAriaLabel = hasIsolatedWorktreePath
                ? `${worktreeTooltipLine} · ${sourceTooltipLine}`
                : undefined;
              const worktreeTooltipContent = hasIsolatedWorktreePath ? (
                <div className="space-y-0.5 font-mono text-[10.5px] break-all">
                  <div className="text-fg">{worktreeTooltipLine}</div>
                  <div className="text-fg-muted">{sourceTooltipLine}</div>
                </div>
              ) : null;
              const isActiveMount = Boolean(
                activeWorkspaceMountId && activeWorkspaceMountId === mount.id
              );
              return (
                <div
                  key={mount.id}
                  data-testid={`rail-workspace-${mount.id}`}
                  data-active-mount={isActiveMount ? "true" : undefined}
                  className={`rounded-xl border bg-canvas p-2.5 flex flex-col gap-2 transition ${
                    isActiveMount ? "border-accent-line" : "border-line"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      {hasWorktree ? (
                        <FolderGit2 className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                      ) : (
                        <Folder className="h-4 w-4 text-fg-muted shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-medium text-fg truncate">
                            {mount.label}
                          </span>
                          {mount.is_primary && (
                            <span className="rounded border border-accent-line bg-accent-subtle px-1 py-0.25 text-[9.5px] font-medium text-accent-text">
                              {t("rightRail.primaryBadge")}
                            </span>
                          )}
                        </div>
                        {hasIsolatedWorktreePath ? (
                          <Tooltip
                            content={worktreeTooltipContent}
                            side="top"
                            maxWidthClass="max-w-sm"
                          >
                            <div
                              data-testid={`rail-workspace-path-${mount.id}`}
                              aria-label={worktreeAriaLabel}
                              className="font-mono text-[10px] text-fg-muted truncate"
                            >
                              {shortenPathLabel(effectivePath)}
                            </div>
                          </Tooltip>
                        ) : (
                          <div
                            data-testid={`rail-workspace-path-${mount.id}`}
                            title={mount.path}
                            className="font-mono text-[10px] text-fg-muted truncate"
                          >
                            {shortenPathLabel(mount.path)}
                          </div>
                        )}
                      </div>
                    </div>

                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium shrink-0 ${
                        mount.access === "rw"
                          ? "border-info-line bg-info-subtle text-info"
                          : "border-line bg-elevated text-fg-secondary"
                      }`}
                    >
                      {mount.access.toUpperCase()}
                    </span>
                  </div>

                  {hasWorktree &&
                    (hasIsolatedWorktreePath ? (
                      <Tooltip
                        content={worktreeTooltipContent}
                        side="top"
                        maxWidthClass="max-w-sm"
                      >
                        <div
                          data-testid={`rail-workspace-worktree-${mount.id}`}
                          aria-label={worktreeAriaLabel}
                          className="flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle/50 px-2 py-1 font-mono text-[10px] text-accent-text"
                        >
                          <GitBranch className="h-3 w-3 shrink-0" />
                          <span className="truncate flex-1 min-w-0">
                            {mount.git_worktree?.branch || "worktree"}
                          </span>
                          <span
                            data-testid={`rail-workspace-isolated-badge-${mount.id}`}
                            className="shrink-0 rounded border border-accent-line/70 bg-surface/60 px-1 py-0.25 font-sans text-[9px] font-medium text-accent-text"
                          >
                            {t("rightRail.isolatedBadge")}
                          </span>
                        </div>
                      </Tooltip>
                    ) : (
                      <div
                        data-testid={`rail-workspace-worktree-${mount.id}`}
                        className="flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle/50 px-2 py-1 font-mono text-[10px] text-accent-text"
                      >
                        <GitBranch className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {mount.git_worktree?.branch || "worktree"}
                        </span>
                      </div>
                    ))}

                  {(onBrowseWorkspace || onOpenWorkspaceDiff) && (
                    <div className="flex items-center gap-1.5 pt-1 border-t border-line-subtle">
                      {onBrowseWorkspace && (
                        <button
                          type="button"
                          onClick={() => onBrowseWorkspace(mount)}
                          className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                        >
                          <FolderOpen className="h-3 w-3" />
                          <span>{t("rightRail.browseFiles")}</span>
                        </button>
                      )}
                      {onOpenWorkspaceDiff && (
                        <button
                          type="button"
                          onClick={() => onOpenWorkspaceDiff(mount)}
                          className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                        >
                          <GitCompareArrows className="h-3 w-3" />
                          <span>{t("rightRail.gitDiff")}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Shared Workroom Memory (L1 ROOM_MEMORY.md) */}
      <WorkroomMemoryCard
        client={client}
        vault={vault}
        machineId={machineId}
        workroom={workroom}
        writesDisabled={writesDisabled}
        onRequestUnlock={onRequestUnlock}
      />

      {/* Scheduled Triggers */}
      {onOpenNewSchedule &&
        onEditSchedule &&
        onToggleSchedule &&
        onRunScheduleNow &&
        onDeleteSchedule && (
          <WorkroomSchedulesCard
            workroom={workroom}
            schedules={schedules ?? []}
            loading={loadingSchedules}
            writesDisabled={writesDisabled}
            focusSeq={schedulesFocusSeq}
            onCreateClick={onOpenNewSchedule}
            onEditClick={onEditSchedule}
            onToggleEnabled={onToggleSchedule}
            onRunNow={onRunScheduleNow}
            onDelete={onDeleteSchedule}
          />
        )}

      {/* Room Controls Footer */}
      {!isArchived && (
        <section className="mt-auto shrink-0 pt-2 border-t border-line-subtle flex items-center justify-between gap-2 text-[11px] text-fg-muted">
          <span className="font-mono">
            {t("rightRail.turnsLabel", {
              current: workroom.autonomous_turns_since_owner,
              max: workroom.max_autonomous_turns,
            })}
          </span>
          {workroom.status === "paused" ? (
            <button
              type="button"
              disabled={busyKey !== null || writesDisabled}
              onClick={() =>
                void runAction("resume-room", ActionResumeWorkroom, {
                  room_id: workroom.id,
                })
              }
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50"
            >
              <Play className="h-3 w-3" />
              <span>{t("workroom.action.resume")}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="right-rail-pause-btn"
              disabled={busyKey !== null || writesDisabled}
              onClick={() => setPendingConfirm({ kind: "pause" })}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50"
            >
              <Pause className="h-3 w-3" />
              <span>{t("workroom.action.pause")}</span>
            </button>
          )}
        </section>
      )}

      {pendingConfirm &&
        (() => {
          const spec =
            pendingConfirm.kind === "refresh_all"
              ? buildWorkroomConfirmation(
                  { kind: "refresh_all", workroomTitle: workroom.title },
                  t
                )
              : pendingConfirm.kind === "pause"
                ? buildWorkroomConfirmation(
                    { kind: "pause", workroomTitle: workroom.title },
                    t
                  )
                : pendingConfirm.kind === "unbind_group"
                  ? {
                      title: t("groups.unbindConfirmTitle", { name: pendingConfirm.groupName }),
                      description: t("groups.unbindConfirmDesc"),
                      confirmLabel: t("groups.unbindConfirmBtn"),
                      tone: "warning" as const,
                    }
                  : pendingConfirm.kind === "remove_member"
                  ? buildWorkroomConfirmation(
                      {
                        kind: "remove_member",
                        memberId: pendingConfirm.memberId,
                        memberName: pendingConfirm.memberName,
                        workroomTitle: workroom.title,
                      },
                      t
                    )
                  : buildWorkroomConfirmation(pendingConfirm, t);
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={busyKey !== null}
              onCancel={() => setPendingConfirm(null)}
              onConfirm={() => {
                const action = pendingConfirm;
                setPendingConfirm(null);
                switch (action.kind) {
                  case "refresh_all":
                    void runAction("refresh-all", ActionRefreshWorkroomAll, {
                      room_id: workroom.id,
                      mode: "graceful",
                    });
                    break;
                  case "pause":
                    void runAction("pause-room", ActionPauseWorkroom, {
                      room_id: workroom.id,
                    });
                    break;
                  case "refresh_member":
                    void runAction(
                      `refresh-${action.memberId}`,
                      ActionRefreshWorkroomMember,
                      {
                        room_id: workroom.id,
                        coworker_id: action.memberId,
                        mode: "graceful",
                      }
                    );
                    break;
                  case "force_reset":
                    void runAction(
                      `force-reset-${action.memberId}`,
                      ActionRefreshWorkroomMember,
                      {
                        room_id: workroom.id,
                        coworker_id: action.memberId,
                        mode: "force",
                      }
                    );
                    break;
                  case "abort_member":
                    void runAction(
                      `abort-${action.memberId}`,
                      ActionAbortWorkroomMember,
                      {
                        room_id: workroom.id,
                        coworker_id: action.memberId,
                      }
                    );
                    break;
                  case "remove_member":
                    void runAction(
                      `remove-${action.memberId}`,
                      ActionRemoveWorkroomMember,
                      {
                        room_id: workroom.id,
                        coworker_id: action.memberId,
                      }
                    );
                    break;
                  case "unbind_group":
                    void handleUpdateGroupLink(action.groupId, { unbind: true });
                    break;
                }
              }}
            />
          );
        })()}
    </aside>
  );
}

export const WorkroomRightRail = React.memo(WorkroomRightRailInner);
