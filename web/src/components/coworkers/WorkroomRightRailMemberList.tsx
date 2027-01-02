import React, { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Loader2,
  RefreshCw,
  RotateCcw,
  Square,
  Star,
  UserMinus,
} from "lucide-react";
import type { WorkroomMember, WorkroomSummary } from "@hydra/protocol";
import { Tooltip } from "../Tooltip.js";
import type { RightRailPendingConfirm } from "./useWorkroomRightRailActions.js";
import { MemberOriginBadge } from "./WorkroomStaffingBadges.js";
import {
  buildNextMemberWorkspaceAccess,
  resolveEffectiveMemberMountAccess,
} from "./workroomSettingsHelpers.js";
import {
  contextHealthBadgeClass,
  formatContextHealthBadgeText,
  formatContextHealthTooltip,
  formatWorkroomMemberStatus,
  getCoworkerColorToken,
  getCoworkerInitials,
  shortenPathLabel,
  workroomMemberStatusDotClass,
} from "./coworkerUtils.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

export interface WorkroomRightRailMemberListProps {
  workroom: WorkroomSummary;
  unreadCountsByMember: ReadonlyMap<string, number>;
  isArchived: boolean;
  writesDisabled: boolean;
  busyKey: string | null;
  onInspectMember: (member: WorkroomMember) => void;
  onRequestConfirm: (confirm: RightRailPendingConfirm) => void;
  onSetLead: (memberId: string) => void;
  onUpdateMemberAccess?: (
    coworkerId: string,
    workspaceAccess: Record<string, "rw" | "ro">
  ) => Promise<{ ok: boolean; sessionReset?: boolean }>;
  locale: Locale;
  t: TranslateFn;
}

export function WorkroomRightRailMemberList({
  workroom,
  unreadCountsByMember,
  isArchived,
  writesDisabled,
  busyKey,
  onInspectMember,
  onRequestConfirm,
  onSetLead,
  onUpdateMemberAccess,
  locale,
  t,
}: WorkroomRightRailMemberListProps) {
  const [expandedAccessId, setExpandedAccessId] = useState<string | null>(null);
  const [resetNoticedIds, setResetNoticedIds] = useState<Record<string, boolean>>({});
  const canEditWorkspaceAccess =
    !isArchived && workroom.workspaces.length > 0 && Boolean(onUpdateMemberAccess);

  useEffect(() => {
    setExpandedAccessId(null);
    setResetNoticedIds({});
  }, [workroom.id]);
  return (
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
                    <MemberOriginBadge
                      ephemeral={member.ephemeral}
                      createdBy={member.created_by}
                      testId={`member-origin-badge-${member.coworker_id}`}
                      t={t}
                    />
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
                              {formatContextHealthBadgeText(
                                member.context_health,
                                locale
                              )}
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
                const isRO =
                  workroom.workspaces.length > 0
                    ? workroom.workspaces.every(
                        (ws) => resolveEffectiveMemberMountAccess(ws, member.workspace_access) === "ro"
                      )
                    : (() => {
                        const accessValues = member.workspace_access
                          ? Object.values(member.workspace_access)
                          : [];
                        return accessValues.length > 0 && accessValues.every((v) => v === "ro");
                      })();
                const label = isRO ? "RO" : "RW";
                const isExpanded = canEditWorkspaceAccess && expandedAccessId === member.coworker_id;
                const pillToneClass = !isRO
                  ? "border-info-line bg-info-subtle text-info"
                  : "border-line bg-elevated text-fg-secondary";

                if (canEditWorkspaceAccess) {
                  return (
                    <button
                      type="button"
                      data-testid={`member-access-toggle-${member.coworker_id}`}
                      aria-expanded={isExpanded}
                      title={t("rightRail.memberAccessToggleTitle")}
                      onClick={() =>
                        setExpandedAccessId((cur) =>
                          cur === member.coworker_id ? null : member.coworker_id
                        )
                      }
                      className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium shrink-0 hover:opacity-85 transition ${pillToneClass}`}
                    >
                      <span>{label}</span>
                      {isExpanded ? (
                        <ChevronUp className="h-2.5 w-2.5 shrink-0" />
                      ) : (
                        <ChevronDown className="h-2.5 w-2.5 shrink-0" />
                      )}
                    </button>
                  );
                }

                return (
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium shrink-0 ${pillToneClass}`}
                  >
                    {label}
                  </span>
                );
              })()}
            </div>

            {canEditWorkspaceAccess && expandedAccessId === member.coworker_id && (
              <div
                data-testid={`member-access-panel-${member.coworker_id}`}
                className="rounded-lg border border-line-subtle bg-surface-subtle p-2 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-medium text-fg-muted">
                  <span>{t("rightRail.memberAccessHeading")}</span>
                  {busyKey === `member-access-${member.coworker_id}` && (
                    <Loader2 className="h-3 w-3 animate-spin text-accent-text shrink-0" />
                  )}
                </div>
                <div className="space-y-1">
                  {workroom.workspaces.map((ws) => {
                    const effective = resolveEffectiveMemberMountAccess(
                      ws,
                      member.workspace_access
                    );
                    const roomIsRo = ws.access === "ro";
                    const memberAccessBusy = busyKey !== null || writesDisabled;

                    const handleSelect = (nextAccess: "rw" | "ro") => {
                      if (memberAccessBusy || nextAccess === effective || !onUpdateMemberAccess) {
                        return;
                      }
                      if (nextAccess === "rw" && roomIsRo) return;
                      const nextMap = buildNextMemberWorkspaceAccess(
                        workroom.workspaces,
                        member.workspace_access,
                        ws.id,
                        nextAccess
                      );
                      void onUpdateMemberAccess(member.coworker_id, nextMap).then((res) => {
                        if (res.ok && res.sessionReset) {
                          setResetNoticedIds((prev) => ({
                            ...prev,
                            [member.coworker_id]: true,
                          }));
                        }
                      });
                    };

                    return (
                      <div
                        key={ws.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface px-2 py-1"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 min-w-0">
                            <span className="text-[11px] font-medium text-fg truncate">
                              {ws.label}
                            </span>
                            {roomIsRo && (
                              <span
                                title={t("rightRail.memberAccessRoomRoHint")}
                                className="rounded border border-line bg-elevated px-1 py-0.25 text-[9px] text-fg-muted shrink-0"
                              >
                                {t("rightRail.memberAccessRoomRoBadge")}
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[9.5px] text-fg-muted truncate">
                            {shortenPathLabel(ws.path)}
                          </div>
                        </div>

                        <div className="inline-flex items-center rounded border border-line bg-canvas p-0.5 shrink-0">
                          <button
                            type="button"
                            data-testid={`member-access-${member.coworker_id}-${ws.id}-ro`}
                            disabled={memberAccessBusy}
                            aria-pressed={effective === "ro"}
                            onClick={() => handleSelect("ro")}
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium transition ${
                              effective === "ro"
                                ? "bg-surface text-fg shadow-xs"
                                : "text-fg-muted hover:text-fg"
                            }`}
                          >
                            RO
                          </button>
                          <button
                            type="button"
                            data-testid={`member-access-${member.coworker_id}-${ws.id}-rw`}
                            disabled={memberAccessBusy || roomIsRo}
                            aria-pressed={effective === "rw"}
                            title={roomIsRo ? t("rightRail.memberAccessRoomRoHint") : undefined}
                            onClick={() => handleSelect("rw")}
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium disabled:opacity-40 transition ${
                              effective === "rw"
                                ? "bg-info-subtle text-info"
                                : "text-fg-muted hover:text-fg"
                            }`}
                          >
                            RW
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {resetNoticedIds[member.coworker_id] && (
                  <p
                    data-testid={`member-access-reset-notice-${member.coworker_id}`}
                    className="text-[10px] text-info leading-snug"
                  >
                    {t("rightRail.memberAccessSessionReset")}
                  </p>
                )}
              </div>
            )}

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
                    onRequestConfirm({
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
                      onRequestConfirm({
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
                      onRequestConfirm({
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
                    onClick={() => onSetLead(member.coworker_id)}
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
                      onRequestConfirm({
                        kind: "remove_member",
                        memberId: member.coworker_id,
                        memberName: member.display_name || member.coworker_id,
                      })
                    }
                    title={t("rightRail.removeMemberTitle", {
                      name: member.display_name,
                    })}
                    aria-label={t("rightRail.removeMemberTitle", {
                      name: member.display_name,
                    })}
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
  );
}
