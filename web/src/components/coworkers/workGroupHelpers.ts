import type {
  CoworkerGroup,
  CoworkerGroupMemberSpec,
  CoworkerSummary,
  WorkroomGroupSyncMode,
  WorkroomLinkedGroupSummary,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import type { TranslateFn } from "../../i18n/index.js";

export const MAX_MEMBERS_PER_GROUP = 12;
export const MAX_GROUP_NAME_RUNES = 64;
export const MAX_GROUP_DESC_BYTES = 512;
export const MAX_GROUP_CHARTER_BYTES = 4 * 1024;
export const ROSTER_TOAST_DURATION_MS = 6_000;

export function utf8ByteLength(s: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(s).length;
  }
  return s.length;
}

export function runeLength(s: string): number {
  return Array.from(s).length;
}

/**
 * Recognizes legacy agent responses where `list_coworker_groups` is not implemented
 * so the frontend degrades silently by hiding Groups UI with zero errors.
 */
export function isGroupsUnsupportedError(code?: string, message?: string): boolean {
  if (code === "ERR_NOT_SUPPORTED") return true;
  if (code === "ERR_BAD_REQUEST") {
    return /unknown action|not supported|unsupported/i.test(message ?? "");
  }
  return false;
}

export interface GroupDraftValidationInput {
  name: string;
  description: string;
  defaultCharter: string;
  defaultLeadId: string;
  members: ReadonlyArray<CoworkerGroupMemberSpec>;
}

export type GroupDraftValidationError =
  | "name_required"
  | "name_control_chars"
  | "name_too_long"
  | "desc_too_long"
  | "charter_too_long"
  | "members_empty"
  | "members_too_many"
  | "members_duplicate_id"
  | "lead_not_in_members";

export function validateCoworkerGroupDraft(
  draft: GroupDraftValidationInput
): GroupDraftValidationError | null {
  const trimmedName = draft.name.trim();
  if (!trimmedName) return "name_required";
  if (/[\x00\r\n]/.test(trimmedName)) return "name_control_chars";
  if (runeLength(trimmedName) > MAX_GROUP_NAME_RUNES) return "name_too_long";
  if (utf8ByteLength(draft.description) > MAX_GROUP_DESC_BYTES) return "desc_too_long";
  if (utf8ByteLength(draft.defaultCharter) > MAX_GROUP_CHARTER_BYTES) return "charter_too_long";
  if (draft.members.length === 0) return "members_empty";
  if (draft.members.length > MAX_MEMBERS_PER_GROUP) return "members_too_many";

  const seenIds = new Set<string>();
  for (const m of draft.members) {
    if (seenIds.has(m.coworker_id)) return "members_duplicate_id";
    seenIds.add(m.coworker_id);
  }
  if (draft.defaultLeadId && !seenIds.has(draft.defaultLeadId)) {
    return "lead_not_in_members";
  }
  return null;
}

export interface LinkedGroupDraft {
  group_id: string;
  group_name: string;
  sync_mode: WorkroomGroupSyncMode;
  default_lead_id?: string;
}

export interface MultiGroupImportConflictInfo {
  /** Distinct candidate default_lead_ids across linked groups that are present in selected members */
  conflictingLeadIds: Array<{ leadId: string; groupNames: string[] }>;
  /** Untrusted / modified / missing members found in linked groups */
  skippedUntrustedNames: string[];
}

export function analyzeLinkedGroupsForCreate(
  linkedGroups: ReadonlyArray<LinkedGroupDraft>,
  allGroups: ReadonlyArray<CoworkerGroup>,
  coworkers: ReadonlyArray<CoworkerSummary>,
  selectedMemberIds: ReadonlyArray<string>
): MultiGroupImportConflictInfo {
  const selectedSet = new Set(selectedMemberIds);
  const groupById = new Map(allGroups.map((g) => [g.id, g]));
  const leadToGroups = new Map<string, string[]>();
  const skippedUntrusted: string[] = [];
  const seenSkipped = new Set<string>();

  for (const lg of linkedGroups) {
    const full = groupById.get(lg.group_id);
    const leadId = lg.default_lead_id || full?.default_lead_id || "";
    if (leadId && selectedSet.has(leadId)) {
      const list = leadToGroups.get(leadId) ?? [];
      list.push(lg.group_name);
      leadToGroups.set(leadId, list);
    }
    if (full) {
      for (const gm of full.members) {
        const live = coworkers.find(
          (c) =>
            c.id === gm.coworker_id &&
            normalizeDirPath(c.scope_root) === normalizeDirPath(gm.scope_root ?? "")
        );
        const trust = live?.trust_status ?? gm.trust_status ?? "missing";
        if (!live || trust !== "trusted") {
          const label = `@${gm.coworker_id}`;
          if (!seenSkipped.has(label)) {
            seenSkipped.add(label);
            skippedUntrusted.push(label);
          }
        }
      }
    }
  }

  const conflictingLeadIds =
    leadToGroups.size > 1
      ? Array.from(leadToGroups.entries()).map(([leadId, groupNames]) => ({
          leadId,
          groupNames,
        }))
      : [];

  return {
    conflictingLeadIds,
    skippedUntrustedNames: skippedUntrusted,
  };
}

export function getOutOfSyncLinkedGroups(
  workroom: Pick<WorkroomSummary, "linked_groups"> | null | undefined
): WorkroomLinkedGroupSummary[] {
  if (!workroom?.linked_groups || workroom.linked_groups.length === 0) return [];
  return workroom.linked_groups.filter((g) => Boolean(g.out_of_sync));
}

export function formatRosterDeltaCounts(lg: WorkroomLinkedGroupSummary): string {
  const parts: string[] = [];
  if ((lg.pending_additions ?? 0) > 0) parts.push(`+${lg.pending_additions}`);
  const totalRemovals = (lg.pending_removals ?? 0) + (lg.pending_removals_running ?? 0);
  if (totalRemovals > 0) parts.push(`-${totalRemovals}`);
  return parts.join(" / ");
}

export function isRosterSystemNoticeMessage(msg: WorkroomMessage): boolean {
  return Boolean(msg.meta?.roster_event_kind);
}

export function formatRosterEventCopy(
  msg: WorkroomMessage,
  t: TranslateFn
): {
  kind: string;
  headline: string;
  actorId: string | null;
  detailMembers: string[];
  removedMembers: string[];
  notifiedLead: string | null;
} {
  const meta = msg.meta;
  const kind = meta?.roster_event_kind ?? "member_joined";
  const actorId = (meta?.actor_id ?? "").trim().replace(/^@/, "");
  const actorLabel = actorId ? `@${actorId}` : "";
  const added = meta?.added_members ?? [];
  const removed = meta?.removed_members ?? [];
  const updated = meta?.updated_members ?? [];
  const groupName = meta?.group_name || meta?.group_id || "";
  const leadId = meta?.lead_coworker_id || "";
  const singleRecipient =
    msg.recipients && msg.recipients.length === 1 && msg.recipients[0]
      ? msg.recipients[0].replace(/^@/, "")
      : "";
  const notifiedLead =
    singleRecipient &&
    singleRecipient !== "all" &&
    singleRecipient !== "owner" &&
    singleRecipient !== actorId
      ? singleRecipient
      : null;

  const formatList = (ids: string[]) => ids.map((id) => `@${id.replace(/^@/, "")}`).join(", ");
  const fallbackHeadline = msg.body_md.split(/\r?\n/)[0]?.trim() || "";

  const formatMemberEvent = (
    targets: string[],
    keys: {
      plain: Parameters<TranslateFn>[0];
      generic: Parameters<TranslateFn>[0];
      byActor: Parameters<TranslateFn>[0];
      byActorGeneric: Parameters<TranslateFn>[0];
    }
  ): string => {
    if (targets.length > 0) {
      const members = formatList(targets);
      return actorLabel
        ? t(keys.byActor, { actor: actorLabel, members })
        : t(keys.plain, { members });
    }
    if (fallbackHeadline) return fallbackHeadline;
    return actorLabel ? t(keys.byActorGeneric, { actor: actorLabel }) : t(keys.generic);
  };

  let headline = fallbackHeadline;
  if (kind === "member_joined") {
    headline = formatMemberEvent(added, {
      plain: "groups.rosterEvent.memberJoined",
      generic: "groups.rosterEvent.memberJoinedGeneric",
      byActor: "groups.rosterEvent.memberJoinedByActor",
      byActorGeneric: "groups.rosterEvent.memberJoinedByActorGeneric",
    });
  } else if (kind === "member_left") {
    headline = formatMemberEvent(removed, {
      plain: "groups.rosterEvent.memberLeft",
      generic: "groups.rosterEvent.memberLeftGeneric",
      byActor: "groups.rosterEvent.memberLeftByActor",
      byActorGeneric: "groups.rosterEvent.memberLeftByActorGeneric",
    });
  } else if (kind === "member_spawned") {
    headline = formatMemberEvent(added.length > 0 ? added : updated, {
      plain: "groups.rosterEvent.memberSpawned",
      generic: "groups.rosterEvent.memberSpawnedGeneric",
      byActor: "groups.rosterEvent.memberSpawnedByActor",
      byActorGeneric: "groups.rosterEvent.memberSpawnedByActorGeneric",
    });
  } else if (kind === "member_destroyed") {
    headline = formatMemberEvent(removed.length > 0 ? removed : updated, {
      plain: "groups.rosterEvent.memberDestroyed",
      generic: "groups.rosterEvent.memberDestroyedGeneric",
      byActor: "groups.rosterEvent.memberDestroyedByActor",
      byActorGeneric: "groups.rosterEvent.memberDestroyedByActorGeneric",
    });
  } else if (kind === "member_updated") {
    headline = formatMemberEvent(updated.length > 0 ? updated : added, {
      plain: "groups.rosterEvent.memberUpdated",
      generic: "groups.rosterEvent.memberUpdatedGeneric",
      byActor: "groups.rosterEvent.memberUpdatedByActor",
      byActorGeneric: "groups.rosterEvent.memberUpdatedByActorGeneric",
    });
  } else if (kind === "member_aborted") {
    const targets = updated.length > 0 ? updated : removed.length > 0 ? removed : added;
    headline = formatMemberEvent(targets, {
      plain: "groups.rosterEvent.memberAborted",
      generic: "groups.rosterEvent.memberAbortedGeneric",
      byActor: "groups.rosterEvent.memberAbortedByActor",
      byActorGeneric: "groups.rosterEvent.memberAbortedByActorGeneric",
    });
  } else if (kind === "member_refreshed") {
    headline = formatMemberEvent(updated.length > 0 ? updated : added, {
      plain: "groups.rosterEvent.memberRefreshed",
      generic: "groups.rosterEvent.memberRefreshedGeneric",
      byActor: "groups.rosterEvent.memberRefreshedByActor",
      byActorGeneric: "groups.rosterEvent.memberRefreshedByActorGeneric",
    });
  } else if (kind === "group_imported") {
    headline = t("groups.rosterEvent.groupImported", {
      group: groupName || t("groups.unnamedGroup"),
      count: added.length,
    });
  } else if (kind === "group_synced") {
    const deltaParts: string[] = [];
    if (added.length > 0) deltaParts.push(`+${added.length}`);
    if (removed.length > 0) deltaParts.push(`-${removed.length}`);
    const delta = deltaParts.join(" / ") || "0";
    headline = t("groups.rosterEvent.groupSynced", {
      group: groupName || t("groups.unnamedGroup"),
      delta,
    });
  } else if (kind === "lead_changed") {
    headline = leadId
      ? t("groups.rosterEvent.leadChanged", { lead: `@${leadId.replace(/^@/, "")}` })
      : t("groups.rosterEvent.leadCleared");
  } else if (kind === "org_updated") {
    const charterUpdated = Boolean(meta?.charter_updated);
    if (charterUpdated && updated.length > 0) {
      headline = t("org.rosterEvent.orgAndCharterUpdated", {
        count: updated.length,
      });
    } else if (charterUpdated) {
      headline = t("org.rosterEvent.charterUpdated");
    } else if (updated.length > 0) {
      headline = t("org.rosterEvent.orgUpdatedMembers", {
        members:
          formatList(updated.slice(0, 3)) +
          (updated.length > 3 ? ` +${updated.length - 3}` : ""),
      });
    } else {
      headline = t("org.rosterEvent.orgUpdatedGeneric");
    }
  } else if (kind === "workspaces_updated") {
    headline = fallbackHeadline || t("groups.rosterEvent.workspacesUpdated");
  }

  return {
    kind,
    headline,
    actorId: actorId || null,
    detailMembers: added,
    removedMembers: removed,
    notifiedLead,
  };
}
