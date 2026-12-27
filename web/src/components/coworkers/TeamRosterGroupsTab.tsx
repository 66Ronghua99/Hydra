import React, { useState } from "react";
import {
  AlertTriangle,
  Link2,
  MessageSquarePlus,
  Pencil,
  Plus,
  ShieldAlert,
  Star,
  Trash2,
  Users,
} from "lucide-react";
import type { CoworkerGroup } from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { getCoworkerColorToken, getCoworkerInitials } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export interface TeamRosterGroupsTabProps {
  groups: ReadonlyArray<CoworkerGroup>;
  loading?: boolean;
  writesDisabled?: boolean;
  onCreateGroupClick?: () => void;
  onEditGroupClick?: (group: CoworkerGroup) => void;
  onDeleteGroup?: (group: CoworkerGroup) => Promise<{ ok: boolean; error?: string }>;
  onStartWorkroomWithGroup?: (group: CoworkerGroup) => void;
}

export function TeamRosterGroupsTab({
  groups,
  loading = false,
  writesDisabled = false,
  onCreateGroupClick,
  onEditGroupClick,
  onDeleteGroup,
  onStartWorkroomWithGroup,
}: TeamRosterGroupsTabProps) {
  const { t } = useTranslation();
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<CoworkerGroup | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");

  const handleConfirmDelete = async () => {
    if (!confirmDeleteGroup || !onDeleteGroup || deleting) return;
    setDeleting(true);
    setDeleteErr("");
    try {
      const res = await onDeleteGroup(confirmDeleteGroup);
      if (res.ok) {
        setConfirmDeleteGroup(null);
      } else if (res.error) {
        setDeleteErr(res.error);
      }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div data-testid="roster-groups-panel" className="space-y-3">
      {deleteErr && (
        <div
          role="alert"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{deleteErr}</span>
        </div>
      )}

      {loading && groups.length === 0 ? (
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-6 text-center text-xs text-fg-muted">
          {t("groups.loading")}
        </div>
      ) : groups.length === 0 ? (
        <div
          data-testid="roster-groups-empty"
          className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-2.5"
        >
          <Users className="h-6 w-6 text-fg-muted mx-auto" />
          <div className="text-xs font-semibold text-fg">{t("groups.emptyTitle")}</div>
          <p className="text-[11.5px] text-fg-muted max-w-md mx-auto leading-relaxed">
            {t("groups.emptyDesc")}
          </p>
          {onCreateGroupClick && (
            <button
              type="button"
              data-testid="groups-empty-new-btn"
              disabled={writesDisabled}
              onClick={onCreateGroupClick}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("groups.newGroupBtn")}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {groups.map((g) => {
            const linkedCount = g.linked_room_count ?? 0;
            return (
              <div
                key={g.id}
                data-testid={`coworker-group-card-${g.id}`}
                className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3 min-w-0"
              >
                {/* Card Header */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-xs font-semibold text-fg truncate">{g.name}</h3>
                      <span className="rounded-full border border-line-subtle bg-surface-subtle px-1.5 py-0.25 text-[10px] font-mono text-fg-muted">
                        {t("groups.memberCountBadge", { count: g.members.length })}
                      </span>
                      {g.default_lead_id && (
                        <span
                          data-testid={`group-lead-badge-${g.id}`}
                          className="inline-flex items-center gap-0.5 rounded-full border border-accent-line bg-accent-subtle px-1.5 py-0.25 text-[10px] font-medium text-accent-text"
                        >
                          <Star className="h-2.5 w-2.5 fill-current shrink-0" />
                          <span>@{g.default_lead_id}</span>
                        </span>
                      )}
                    </div>
                    {g.description && (
                      <p className="text-[11px] text-fg-muted leading-snug break-words">
                        {g.description}
                      </p>
                    )}
                  </div>

                  {linkedCount > 0 && (
                    <span
                      data-testid={`group-linked-rooms-badge-${g.id}`}
                      className="inline-flex items-center gap-1 rounded-md border border-info-line/70 bg-info-subtle/50 px-1.5 py-0.5 text-[10px] font-medium text-info shrink-0"
                    >
                      <Link2 className="h-2.5 w-2.5 shrink-0" />
                      <span>{t("groups.linkedRoomsCount", { count: linkedCount })}</span>
                    </span>
                  )}
                </div>

                {/* Member Chips */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {g.members.map((m) => {
                    const isUntrustedOrMissing =
                      m.trust_status !== undefined && m.trust_status !== "trusted";
                    const token = getCoworkerColorToken(m.color, m.coworker_id);
                    const isLead = g.default_lead_id === m.coworker_id;

                    return (
                      <span
                        key={`${m.scope_root ?? ""}::${m.coworker_id}`}
                        data-testid={`group-member-chip-${g.id}-${m.coworker_id}`}
                        title={
                          isUntrustedOrMissing
                            ? `${m.display_name || m.coworker_id} (${m.trust_status})`
                            : `${m.display_name || m.coworker_id} · ${(m.default_access || "ro").toUpperCase()}`
                        }
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] max-w-full ${
                          isUntrustedOrMissing
                            ? "border-warning-line bg-warning-subtle/60 text-warning"
                            : "border-line-subtle bg-surface text-fg-secondary"
                        }`}
                      >
                        <span
                          className={`h-4 w-4 rounded inline-flex items-center justify-center text-[9px] font-semibold shrink-0 border ${token.avatar}`}
                        >
                          {m.avatar?.trim() ||
                            getCoworkerInitials(m.display_name || m.coworker_id, m.coworker_id)}
                        </span>
                        <span className="truncate max-w-[110px]">
                          {m.display_name || `@${m.coworker_id}`}
                        </span>
                        {isLead && (
                          <Star className="h-2.5 w-2.5 text-accent-text fill-current shrink-0" />
                        )}
                        <span className="font-mono text-[9.5px] opacity-75 shrink-0">
                          {(m.default_access || "ro").toUpperCase()}
                        </span>
                        {isUntrustedOrMissing && (
                          <ShieldAlert className="h-3 w-3 text-warning shrink-0" />
                        )}
                      </span>
                    );
                  })}
                </div>

                {/* Actions */}
                <div className="mt-auto pt-2 border-t border-line-subtle flex flex-wrap items-center justify-between gap-1.5">
                  {onStartWorkroomWithGroup ? (
                    <button
                      type="button"
                      data-testid={`group-start-workroom-${g.id}`}
                      disabled={writesDisabled}
                      onClick={() => onStartWorkroomWithGroup(g)}
                      className="inline-flex items-center gap-1 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-accent-text transition"
                    >
                      <MessageSquarePlus className="h-3 w-3 shrink-0" />
                      <span>{t("groups.startWorkroomBtn")}</span>
                    </button>
                  ) : (
                    <span />
                  )}

                  <div className="flex items-center gap-1">
                    {onEditGroupClick && (
                      <button
                        type="button"
                        data-testid={`group-edit-${g.id}`}
                        disabled={writesDisabled}
                        onClick={() => onEditGroupClick(g)}
                        className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                      >
                        <Pencil className="h-3 w-3 shrink-0" />
                        <span>{t("groups.editBtn")}</span>
                      </button>
                    )}
                    {onDeleteGroup && (
                      <button
                        type="button"
                        data-testid={`group-delete-${g.id}`}
                        disabled={writesDisabled}
                        onClick={() => {
                          setDeleteErr("");
                          setConfirmDeleteGroup(g);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2 py-1 text-[11px] font-medium text-danger transition"
                      >
                        <Trash2 className="h-3 w-3 shrink-0" />
                        <span>{t("groups.deleteBtn")}</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {confirmDeleteGroup && (
        <ConfirmActionModal
          open={true}
          title={t("groups.deleteConfirmTitle", { name: confirmDeleteGroup.name })}
          description={t("groups.deleteConfirmDesc")}
          confirmLabel={t("groups.deleteConfirmBtn")}
          tone="danger"
          busy={deleting}
          onCancel={() => {
            if (!deleting) setConfirmDeleteGroup(null);
          }}
          onConfirm={() => void handleConfirmDelete()}
        />
      )}
    </div>
  );
}
