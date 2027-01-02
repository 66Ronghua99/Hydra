import { useEffect, useState } from "react";
import {
  ActionAbortWorkroomMember,
  ActionArchiveWorkroom,
  ActionImportGroupToWorkroom,
  ActionInviteWorkroomMember,
  ActionPauseWorkroom,
  ActionRefreshWorkroomAll,
  ActionRefreshWorkroomMember,
  ActionRemoveWorkroomMember,
  ActionResumeWorkroom,
  ActionSetWorkroomLead,
  ActionUnarchiveWorkroom,
  ActionUpdateWorkroomGroupLink,
  ActionUpdateWorkroomMemberAccess,
  type CoworkerGroup,
  type CoworkerSummary,
  type HydraClient,
  type ImportGroupToWorkroomResponse,
  type UpdateWorkroomGroupLinkResponse,
  type UpdateWorkroomMemberAccessResponse,
  type WriteSigner,
  type WorkroomActionResponse,
  type WorkroomGroupSyncMode,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { getAddressedMembersForMessage } from "./roomFeedHelpers.js";
import { applyMemberStatusToWorkroom } from "../../lib/workroomState.js";
import {
  buildWorkroomConfirmation,
  type WorkroomConfirmationSpec,
} from "./workroomConfirmations.js";
import {
  coworkerCompositeKey,
  dispatchSignedCoworkerAction,
} from "./coworkerUtils.js";
import type { TranslateFn } from "../../i18n/index.js";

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

export type RightRailPendingConfirm =
  | { kind: "refresh_all" }
  | { kind: "pause" }
  | { kind: "archive" }
  | { kind: "refresh_member"; memberId: string; memberName: string }
  | { kind: "force_reset"; memberId: string; memberName: string }
  | { kind: "abort_member"; memberId: string; memberName: string }
  | { kind: "remove_member"; memberId: string; memberName: string }
  | { kind: "unbind_group"; groupId: string; groupName: string };

export function resolveRightRailConfirmSpec(
  pendingConfirm: RightRailPendingConfirm,
  workroomTitle: string,
  t: TranslateFn
): WorkroomConfirmationSpec {
  if (pendingConfirm.kind === "refresh_all") {
    return buildWorkroomConfirmation(
      { kind: "refresh_all", workroomTitle },
      t
    );
  }
  if (pendingConfirm.kind === "pause") {
    return buildWorkroomConfirmation({ kind: "pause", workroomTitle }, t);
  }
  if (pendingConfirm.kind === "archive") {
    return buildWorkroomConfirmation({ kind: "archive", workroomTitle }, t);
  }
  if (pendingConfirm.kind === "unbind_group") {
    return {
      title: t("groups.unbindConfirmTitle", { name: pendingConfirm.groupName }),
      description: t("groups.unbindConfirmDesc"),
      confirmLabel: t("groups.unbindConfirmBtn"),
      tone: "warning",
    };
  }
  if (pendingConfirm.kind === "remove_member") {
    return buildWorkroomConfirmation(
      {
        kind: "remove_member",
        memberId: pendingConfirm.memberId,
        memberName: pendingConfirm.memberName,
        workroomTitle,
      },
      t
    );
  }
  return buildWorkroomConfirmation(pendingConfirm, t);
}

export interface UseWorkroomRightRailActionsParams {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  invitable: ReadonlyArray<CoworkerSummary>;
  importableGroups: ReadonlyArray<CoworkerGroup>;
  isTabVisible: boolean;
  writesDisabled: boolean;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onRequestUnlock: () => void;
  t: TranslateFn;
}

export function useWorkroomRightRailActions({
  client,
  vault,
  machineId,
  workroom,
  invitable,
  importableGroups,
  isTabVisible,
  writesDisabled,
  onWorkroomUpdated,
  onRequestUnlock,
  t,
}: UseWorkroomRightRailActionsParams) {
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
  const [pendingConfirm, setPendingConfirm] =
    useState<RightRailPendingConfirm | null>(null);

  const isArchived = workroom.status === "archived";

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
    if (pendingConfirm.kind === "archive") {
      return;
    }
    if (pendingConfirm.kind === "unbind_group") {
      const linkedGroups = workroom.linked_groups ?? [];
      if (!linkedGroups.some((lg) => lg.group_id === pendingConfirm.groupId)) {
        setPendingConfirm(null);
      }
      return;
    }
    const targetMember = workroom.members.find(
      (m) => m.coworker_id === pendingConfirm.memberId
    );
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
    } else if (
      pendingConfirm.kind === "remove_member" &&
      workroom.members.length <= 1
    ) {
      setPendingConfirm(null);
    }
  }, [pendingConfirm, workroom.members, workroom.status, workroom.linked_groups]);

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

  const pendingConfirmSpec = pendingConfirm
    ? resolveRightRailConfirmSpec(pendingConfirm, workroom.title, t)
    : null;

  const handleConfirmPending = () => {
    if (!pendingConfirm) return;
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
      case "archive":
        void runAction("archive-room", ActionArchiveWorkroom, {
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
  };

  const handleSetLead = (memberId: string) => {
    void runAction(`lead-${memberId}`, ActionSetWorkroomLead, {
      room_id: workroom.id,
      lead_coworker_id: memberId,
    });
  };

  const handleResumeRoom = () => {
    void runAction("resume-room", ActionResumeWorkroom, {
      room_id: workroom.id,
    });
  };

  const handleUnarchiveRoom = () => {
    void runAction("unarchive-room", ActionUnarchiveWorkroom, {
      room_id: workroom.id,
    });
  };

  const handleUpdateMemberAccess = async (
    coworkerId: string,
    workspaceAccess: Record<string, "rw" | "ro">
  ): Promise<{ ok: boolean; sessionReset?: boolean }> => {
    setBusyKey(`member-access-${coworkerId}`);
    setError("");
    const res = await dispatchSignedCoworkerAction<UpdateWorkroomMemberAccessResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroomMemberAccess,
      payload: {
        room_id: workroom.id,
        coworker_id: coworkerId,
        workspace_access: workspaceAccess,
      },
      onRequestUnlock,
    });
    setBusyKey(null);
    if (res.locked) return { ok: false };
    if (!res.ok) {
      setError(res.error ?? t("rightRail.errUpdateMemberAccess"));
      return { ok: false };
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated?.(res.payload.workroom);
    }
    return { ok: true, sessionReset: Boolean(res.payload?.session_reset) };
  };

  const toggleInviteAccess = () =>
    setInviteAccess((prev) => (prev === "rw" ? "ro" : "rw"));

  const toggleInviteGroupSyncMode = () =>
    setInviteGroupSyncMode((prev) => (prev === "manual" ? "auto" : "manual"));

  return {
    inviteOpen,
    setInviteOpen,
    inviteMode,
    setInviteMode,
    inviteId,
    setInviteId,
    inviteAccess,
    setInviteAccess,
    toggleInviteAccess,
    inviteGroupId,
    setInviteGroupId,
    inviteGroupSyncMode,
    setInviteGroupSyncMode,
    toggleInviteGroupSyncMode,
    inviteNotifyLead,
    setInviteNotifyLead,
    busyKey,
    error,
    pendingConfirm,
    setPendingConfirm,
    pendingConfirmSpec,
    runAction,
    handleInvite,
    handleImportGroup,
    handleUpdateGroupLink,
    handleSetLead,
    handleResumeRoom,
    handleUnarchiveRoom,
    handleUpdateMemberAccess,
    handleConfirmPending,
  };
}
