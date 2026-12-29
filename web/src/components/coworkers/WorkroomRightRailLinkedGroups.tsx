import React from "react";
import { Link2, RefreshCw, Unlink } from "lucide-react";
import type {
  WorkroomGroupSyncMode,
  WorkroomLinkedGroupSummary,
} from "@hydra/protocol";
import { formatRosterDeltaCounts } from "./workGroupHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomRightRailLinkedGroupsProps {
  linkedGroups: ReadonlyArray<WorkroomLinkedGroupSummary>;
  isArchived: boolean;
  writesDisabled: boolean;
  busyKey: string | null;
  onToggleSyncMode: (groupId: string, nextMode: WorkroomGroupSyncMode) => void;
  onRequestUnbind: (groupId: string, groupName: string) => void;
  onOpenGroupSync?: (groupId: string, groupName: string) => void;
  t: TranslateFn;
}

export function WorkroomRightRailLinkedGroups({
  linkedGroups,
  isArchived,
  writesDisabled,
  busyKey,
  onToggleSyncMode,
  onRequestUnbind,
  onOpenGroupSync,
  t,
}: WorkroomRightRailLinkedGroupsProps) {
  return (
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
                        onToggleSyncMode(lg.group_id, isAuto ? "manual" : "auto")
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
                      onClick={() => onRequestUnbind(lg.group_id, lg.group_name)}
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
  );
}
