import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Star,
  Users,
} from "lucide-react";
import type { WorkroomSummary } from "@hydra/protocol";
import { Tooltip } from "../Tooltip.js";
import {
  getWorkroomMiniLabel,
  getWorkroomMiniStatusDotClass,
} from "./coworkersRailLayout.js";
import {
  formatRelativeTime,
  formatWorkroomMemberStatus,
  getCoworkerColorToken,
  getCoworkerInitials,
  groupWorkroomsByAttention,
  workroomStatusBadgeClass,
} from "./coworkerUtils.js";
import { useTranslation, type MessageKey } from "../../i18n/index.js";

const WORKROOM_STATUS_KEYS: Record<string, MessageKey> = {
  active: "workrooms.status.active",
  paused: "workrooms.status.paused",
  completed: "workrooms.status.completed",
  archived: "workrooms.status.archived",
};

export interface WorkroomsListRailProps {
  workrooms: ReadonlyArray<WorkroomSummary>;
  groupedWorkrooms: ReturnType<typeof groupWorkroomsByAttention>;
  selectedWorkroomId: string | null;
  writesDisabled: boolean;
  onSelectWorkroom: (roomId: string) => void;
  onNewWorkroom: () => void;
  collapsed?: boolean;
  onCollapseRail?: () => void;
  onExpandRail?: () => void;
}

export function WorkroomsListRail({
  workrooms,
  groupedWorkrooms,
  selectedWorkroomId,
  writesDisabled,
  onSelectWorkroom,
  onNewWorkroom,
  collapsed = false,
  onCollapseRail,
  onExpandRail,
}: WorkroomsListRailProps) {
  const { t, locale } = useTranslation();
  const selectedIsArchived = Boolean(
    selectedWorkroomId &&
      groupedWorkrooms.archived.some((r) => r.id === selectedWorkroomId)
  );
  const [archivedExpanded, setArchivedExpanded] = useState(selectedIsArchived);

  useEffect(() => {
    if (selectedIsArchived) {
      setArchivedExpanded(true);
    }
  }, [selectedWorkroomId, selectedIsArchived]);

  const resolveRoomStatusLabel = (room: WorkroomSummary): string =>
    room.needs_owner_attention && room.status !== "archived"
      ? t("workrooms.group.needsBoss")
      : Object.hasOwn(WORKROOM_STATUS_KEYS, room.status)
        ? t(WORKROOM_STATUS_KEYS[room.status]!)
        : room.status;

  if (collapsed) {
    const orderedRooms = [
      ...groupedWorkrooms.needsBoss,
      ...groupedWorkrooms.active,
      ...groupedWorkrooms.paused,
      ...groupedWorkrooms.archived,
    ];

    return (
      <div
        data-testid="workrooms-left-rail-collapsed"
        role="navigation"
        aria-label={t("workrooms.collapsedRailAria")}
        className="flex flex-col items-center w-12 shrink-0 h-full py-2 gap-2 select-none"
      >
        {/* Fixed top actions: expand + quick new */}
        <div className="shrink-0 flex flex-col items-center gap-1.5 pb-2 border-b border-line-subtle w-full px-2">
          <Tooltip content={t("workrooms.expandRail")} side="right">
            <button
              type="button"
              data-testid="expand-left-rail-btn"
              onClick={onExpandRail}
              aria-label={t("workrooms.expandRail")}
              className="h-8 w-8 inline-flex items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          </Tooltip>
          <Tooltip content={t("coworkers.newWorkroom")} side="right">
            <button
              type="button"
              data-testid="collapsed-new-workroom-btn"
              onClick={onNewWorkroom}
              disabled={writesDisabled}
              aria-label={t("coworkers.newWorkroom")}
              className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-fg-secondary hover:text-fg transition"
            >
              <Plus className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>

        {/* Scrollable compact room switcher ordered Needs Boss -> Active -> Paused/Archived */}
        <div className="flex-1 min-h-0 w-full overflow-y-auto flex flex-col items-center gap-1.5 px-2 py-0.5">
          {orderedRooms.map((room) => {
            const isSelected = room.id === selectedWorkroomId;
            const statusLabel = resolveRoomStatusLabel(room);
            const membersLabel = t("rightRail.members", { count: room.members.length });
            const miniAriaLabel = `${room.title} · ${statusLabel} · ${membersLabel}`;
            const dotClass = getWorkroomMiniStatusDotClass(room);

            return (
              <Tooltip
                key={room.id}
                side="right"
                content={
                  <div className="space-y-0.5">
                    <div className="font-medium text-fg">{room.title}</div>
                    <div className="text-[10.5px] text-fg-muted">
                      {statusLabel} · {membersLabel}
                    </div>
                  </div>
                }
              >
                <button
                  type="button"
                  data-testid={`workroom-mini-item-${room.id}`}
                  onClick={() => onSelectWorkroom(room.id)}
                  aria-label={miniAriaLabel}
                  aria-current={isSelected ? "true" : undefined}
                  className={`relative h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-lg border text-[11px] font-semibold transition ${
                    isSelected
                      ? "bg-active text-fg border-accent-line"
                      : room.needs_owner_attention && room.status !== "archived"
                        ? "border-warning-line bg-warning-subtle/40 hover:bg-warning-subtle/70 text-fg"
                        : "border-line-subtle bg-surface hover:bg-hover text-fg-secondary hover:text-fg"
                  } ${room.status === "archived" || room.status === "paused" ? "opacity-80" : ""}`}
                >
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="absolute -left-2 top-1.5 bottom-1.5 w-0.5 rounded-r bg-accent"
                    />
                  )}
                  <span className="leading-none">{getWorkroomMiniLabel(room.title)}</span>
                  <span
                    aria-hidden="true"
                    data-testid={`workroom-mini-dot-${room.id}`}
                    className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-surface-subtle ${dotClass}`}
                  />
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>
    );
  }

  const renderWorkroomCard = (room: WorkroomSummary) => {
    const isSelected = room.id === selectedWorkroomId;
    const leadMember = room.lead_coworker_id
      ? room.members.find((m) => m.coworker_id === room.lead_coworker_id)
      : null;

    return (
      <button
        key={room.id}
        type="button"
        data-testid={`workroom-item-${room.id}`}
        onClick={() => onSelectWorkroom(room.id)}
        className={`w-full text-left rounded-xl border p-2.5 transition space-y-1.5 ${
          isSelected
            ? "border-accent-line bg-active text-fg"
            : room.needs_owner_attention && room.status !== "archived"
              ? "border-warning-line bg-warning-subtle/40 hover:bg-warning-subtle/70 text-fg"
              : "border-line-subtle bg-surface hover:bg-hover text-fg-secondary"
        }`}
      >
        <div className="flex items-start justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              aria-hidden="true"
              className={`h-2 w-2 rounded-full shrink-0 ${
                room.needs_owner_attention && room.status !== "archived"
                  ? "bg-warning-solid animate-pulse"
                  : room.status === "active"
                    ? "bg-info-solid"
                    : room.status === "completed"
                      ? "bg-success-solid"
                      : "bg-fg-faint"
              }`}
            />
            <span className="text-xs font-semibold truncate">{room.title}</span>
          </div>
          <span className="text-[10px] tabular-nums text-fg-muted shrink-0">
            {formatRelativeTime(room.updated_at || room.created_at, Date.now(), locale)}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {leadMember && (
            <span className="inline-flex items-center gap-0.5 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-medium text-warning">
              <Star className="h-2.5 w-2.5 fill-current" />
              <span>
                {t("workrooms.leadPrefix", {
                  name: leadMember.display_name || leadMember.coworker_id,
                })}
              </span>
            </span>
          )}
          <span
            className={`inline-flex items-center rounded border px-1.5 py-0.25 text-[10px] font-medium ${workroomStatusBadgeClass(
              room.status,
              room.needs_owner_attention
            )}`}
          >
            {room.needs_owner_attention && room.status !== "archived"
              ? t("workrooms.group.needsBoss")
              : Object.hasOwn(WORKROOM_STATUS_KEYS, room.status)
                ? t(WORKROOM_STATUS_KEYS[room.status]!)
                : room.status}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center -space-x-1 overflow-hidden">
            {room.members.slice(0, 5).map((m) => {
              const token = getCoworkerColorToken(m.color, m.coworker_id);
              return (
                <span
                  key={m.coworker_id}
                  title={t("workrooms.memberTooltip", {
                    name: m.display_name || m.coworker_id,
                    status: formatWorkroomMemberStatus(m.status, locale),
                  })}
                  className={`inline-flex h-5 w-5 items-center justify-center rounded-full border text-[9px] font-semibold ${token.avatar}`}
                >
                  {m.avatar || getCoworkerInitials(m.display_name, m.coworker_id)}
                </span>
              );
            })}
            {room.members.length > 5 && (
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-line bg-elevated text-[9px] font-medium text-fg-muted">
                +{room.members.length - 5}
              </span>
            )}
          </div>
          <span className="inline-flex items-center gap-1 text-[10px] text-fg-muted tabular-nums">
            <MessageSquare className="h-2.5 w-2.5" />
            {room.message_count}
          </span>
        </div>
      </button>
    );
  };

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between gap-1.5 px-3 py-2.5 border-b border-line-subtle shrink-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted truncate">
          {t("workrooms.listHeader", { count: workrooms.length })}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onNewWorkroom}
            disabled={writesDisabled}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 py-1 text-[11px] font-medium text-fg transition"
          >
            <Plus className="h-3 w-3" />
            <span>{t("workrooms.newShort")}</span>
          </button>
          {onCollapseRail && (
            <Tooltip content={t("workrooms.collapseRail")} side="bottom">
              <button
                type="button"
                data-testid="collapse-left-rail-btn"
                onClick={onCollapseRail}
                aria-label={t("workrooms.collapseRail")}
                className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
              >
                <PanelLeftClose className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2.5 space-y-4">
        {workrooms.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line bg-surface p-4 text-center space-y-2">
            <Users className="h-5 w-5 text-fg-muted mx-auto" />
            <p className="text-xs font-medium text-fg">{t("workrooms.emptyTitle")}</p>
            <p className="text-[11px] text-fg-muted">{t("workrooms.emptyDesc")}</p>
            <button
              type="button"
              onClick={onNewWorkroom}
              disabled={writesDisabled}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("coworkers.newWorkroom")}</span>
            </button>
          </div>
        ) : (
          <>
            {groupedWorkrooms.needsBoss.length > 0 && (
              <section
                aria-label={t("workrooms.group.needsBossAria")}
                data-testid="workroom-group-needs-boss"
                className="space-y-1.5"
              >
                <div className="px-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-warning">
                  <span className="inline-flex items-center gap-1">
                    <AlertTriangle className="h-3 w-3" />
                    <span>{t("workrooms.group.needsBoss")}</span>
                  </span>
                  <span className="tabular-nums">{groupedWorkrooms.needsBoss.length}</span>
                </div>
                <div className="space-y-1.5">
                  {groupedWorkrooms.needsBoss.map(renderWorkroomCard)}
                </div>
              </section>
            )}

            {groupedWorkrooms.active.length > 0 && (
              <section
                aria-label={t("workrooms.group.activeAria")}
                data-testid="workroom-group-active"
                className="space-y-1.5"
              >
                <div className="px-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-fg-muted">
                  <span>{t("workrooms.group.active")}</span>
                  <span className="tabular-nums">{groupedWorkrooms.active.length}</span>
                </div>
                <div className="space-y-1.5">
                  {groupedWorkrooms.active.map(renderWorkroomCard)}
                </div>
              </section>
            )}

            {groupedWorkrooms.paused.length > 0 && (
              <section
                aria-label={t("workrooms.group.pausedAria")}
                data-testid="workroom-group-paused"
                className="space-y-1.5"
              >
                <div className="px-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-fg-muted">
                  <span>{t("workrooms.group.paused")}</span>
                  <span className="tabular-nums">{groupedWorkrooms.paused.length}</span>
                </div>
                <div className="space-y-1.5">
                  {groupedWorkrooms.paused.map(renderWorkroomCard)}
                </div>
              </section>
            )}

            {groupedWorkrooms.archived.length > 0 && (
              <section
                aria-label={t("workrooms.group.archivedAria")}
                data-testid="workroom-group-archived"
                className="space-y-1.5"
              >
                <button
                  type="button"
                  data-testid="workroom-group-archived-toggle"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((v) => !v)}
                  className="w-full px-1 py-0.5 rounded-md flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-fg-muted hover:text-fg hover:bg-hover transition"
                >
                  <span className="inline-flex items-center gap-1">
                    {archivedExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0" />
                    )}
                    <span>{t("workrooms.group.archived")}</span>
                  </span>
                  <span className="tabular-nums">{groupedWorkrooms.archived.length}</span>
                </button>
                {archivedExpanded && (
                  <div className="space-y-1.5 opacity-80">
                    {groupedWorkrooms.archived.map(renderWorkroomCard)}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
