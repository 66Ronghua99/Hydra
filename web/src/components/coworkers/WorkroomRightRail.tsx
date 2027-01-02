import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  List,
  Loader2,
  Network,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import type {
  CoworkerGroup,
  CoworkerSummary,
  HydraClient,
  WriteSigner,
  WorkroomMember,
  WorkroomMessage,
  WorkroomSchedule,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { buildOrgTreeRows } from "./workroomOrgHelpers.js";
import { WorkroomMemoryCard } from "./WorkroomMemoryCard.js";
import { WorkroomSchedulesCard } from "./WorkroomSchedulesCard.js";
import { WorkroomRightRailInvitePanel } from "./WorkroomRightRailInvitePanel.js";
import { WorkroomRightRailOrgTree } from "./WorkroomRightRailOrgTree.js";
import { WorkroomRightRailMemberList } from "./WorkroomRightRailMemberList.js";
import { WorkroomRightRailLinkedGroups } from "./WorkroomRightRailLinkedGroups.js";
import { WorkroomRightRailWorkspaces } from "./WorkroomRightRailWorkspaces.js";
import type { WorkroomSettingsSection } from "./workroomSettingsHelpers.js";
import {
  computeMemberUnreadCount,
  computeWorkroomUnreadCountsByMember,
  getInvitableCoworkers,
  useWorkroomRightRailActions,
} from "./useWorkroomRightRailActions.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { useTranslation } from "../../i18n/index.js";

export {
  computeMemberUnreadCount,
  computeWorkroomUnreadCountsByMember,
  getInvitableCoworkers,
};

export interface WorkroomRightRailProps {
  client: HydraClient;
  vault: WriteSigner;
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
  onOpenSettings?: (section?: WorkroomSettingsSection) => void;
  onRequestDeleteWorkroom?: () => void;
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
  onOpenSettings,
  onRequestDeleteWorkroom,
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

  const invitable = useMemo(
    () => getInvitableCoworkers(availableCoworkers, workroom.members),
    [availableCoworkers, workroom.members]
  );
  const importableGroups = useMemo(
    () => (groupsSupported ? groups : []),
    [groups, groupsSupported]
  );
  const linkedGroups = workroom.linked_groups ?? [];
  const orgTreeRows = useMemo(
    () => buildOrgTreeRows(workroom.members, workroom.lead_coworker_id),
    [workroom.members, workroom.lead_coworker_id]
  );
  const unreadCountsByMember = useMemo(
    () => computeWorkroomUnreadCountsByMember(workroom, messages),
    [workroom, messages]
  );
  const isArchived = workroom.status === "archived";

  const actions = useWorkroomRightRailActions({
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
  });

  return (
    <aside
      aria-label={t("rightRail.aria")}
      className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-3 h-full min-h-0 overflow-y-auto"
    >
      {actions.error && (
        <div
          role="alert"
          className="shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-2 text-[11px] text-danger flex items-start gap-1.5"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{actions.error}</span>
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
                  disabled={actions.busyKey !== null || writesDisabled}
                  onClick={() => actions.setPendingConfirm({ kind: "refresh_all" })}
                  title={t("rightRail.refreshAllTitle")}
                  aria-label={t("rightRail.refreshAllTitle")}
                  className="h-7 w-7 justify-center px-0 inline-flex items-center rounded-md border border-line bg-canvas hover:bg-hover text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition shrink-0"
                >
                  {actions.busyKey === "refresh-all" ? (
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
                onClick={() => actions.setInviteOpen((o) => !o)}
                className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition shrink-0"
              >
                <UserPlus className="h-3 w-3 shrink-0" />
                <span>{t("rightRail.inviteCoworker")}</span>
              </button>
            </div>
          )}
        </div>

        {/* Inline Invite Picker (Individual | Group inside expanded panel so header stays <= 32px) */}
        {actions.inviteOpen && !isArchived && (
          <WorkroomRightRailInvitePanel
            inviteMode={actions.inviteMode}
            onInviteModeChange={actions.setInviteMode}
            inviteId={actions.inviteId}
            onInviteIdChange={actions.setInviteId}
            inviteAccess={actions.inviteAccess}
            onToggleInviteAccess={actions.toggleInviteAccess}
            inviteGroupId={actions.inviteGroupId}
            onInviteGroupIdChange={actions.setInviteGroupId}
            inviteGroupSyncMode={actions.inviteGroupSyncMode}
            onToggleInviteGroupSyncMode={actions.toggleInviteGroupSyncMode}
            inviteNotifyLead={actions.inviteNotifyLead}
            onInviteNotifyLeadChange={actions.setInviteNotifyLead}
            invitable={invitable}
            importableGroups={importableGroups}
            busyKey={actions.busyKey}
            onInvite={() => void actions.handleInvite()}
            onImportGroup={() => void actions.handleImportGroup()}
            locale={locale}
            t={t}
          />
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
          <WorkroomRightRailOrgTree
            charter={workroom.charter}
            charterExpanded={charterExpanded}
            onToggleCharterExpanded={() => setCharterExpanded((v) => !v)}
            isArchived={isArchived}
            writesDisabled={writesDisabled}
            onOpenOrgModal={onOpenOrgModal}
            orgTreeRows={orgTreeRows}
            onInspectMember={onInspectMember}
            locale={locale}
            t={t}
          />
        ) : (
          <WorkroomRightRailMemberList
            workroom={workroom}
            unreadCountsByMember={unreadCountsByMember}
            isArchived={isArchived}
            writesDisabled={writesDisabled}
            busyKey={actions.busyKey}
            onInspectMember={onInspectMember}
            onRequestConfirm={actions.setPendingConfirm}
            onSetLead={actions.handleSetLead}
            onUpdateMemberAccess={actions.handleUpdateMemberAccess}
            locale={locale}
            t={t}
          />
        )}
      </section>

      {/* Linked Work Groups Section */}
      {linkedGroups.length > 0 && (
        <WorkroomRightRailLinkedGroups
          linkedGroups={linkedGroups}
          isArchived={isArchived}
          writesDisabled={writesDisabled}
          busyKey={actions.busyKey}
          onToggleSyncMode={(groupId, nextMode) =>
            void actions.handleUpdateGroupLink(groupId, { sync_mode: nextMode })
          }
          onRequestUnbind={(groupId, groupName) =>
            actions.setPendingConfirm({
              kind: "unbind_group",
              groupId,
              groupName,
            })
          }
          onOpenGroupSync={onOpenGroupSync}
          t={t}
        />
      )}

      {/* Workspaces Section (0 / 1 / N) */}
      <WorkroomRightRailWorkspaces
        workspaces={workroom.workspaces}
        activeWorkspaceMountId={activeWorkspaceMountId}
        isArchived={isArchived}
        writesDisabled={writesDisabled}
        onManageWorkspaces={onOpenSettings ? () => onOpenSettings("workspaces") : undefined}
        onBrowseWorkspace={onBrowseWorkspace}
        onOpenWorkspaceDiff={onOpenWorkspaceDiff}
        t={t}
      />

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

      {/* Room Controls Footer (Desktop + Mobile full parity) */}
      <section
        data-testid="right-rail-room-controls"
        className="mt-auto shrink-0 pt-2.5 border-t border-line-subtle flex flex-col gap-2 text-[11px] text-fg-muted"
      >
        {!isArchived ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono">
                {t("rightRail.turnsLabel", {
                  current: workroom.autonomous_turns_since_owner,
                  max: workroom.max_autonomous_turns,
                })}
              </span>
              {workroom.status === "paused" ? (
                <button
                  type="button"
                  data-testid="right-rail-resume-btn"
                  disabled={actions.busyKey !== null || writesDisabled}
                  onClick={actions.handleResumeRoom}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50"
                >
                  <Play className="h-3 w-3" />
                  <span>{t("workroom.action.resume")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="right-rail-pause-btn"
                  disabled={actions.busyKey !== null || writesDisabled}
                  onClick={() => actions.setPendingConfirm({ kind: "pause" })}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50"
                >
                  <Pause className="h-3 w-3" />
                  <span>{t("workroom.action.pause")}</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {onOpenSettings && (
                <button
                  type="button"
                  data-testid="right-rail-settings-btn"
                  disabled={writesDisabled}
                  onClick={() => onOpenSettings("general")}
                  className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition"
                >
                  <Settings2 className="h-3 w-3 shrink-0" />
                  <span>{t("rightRail.settingsBtn")}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="right-rail-archive-btn"
                disabled={actions.busyKey !== null || writesDisabled}
                onClick={() => actions.setPendingConfirm({ kind: "archive" })}
                className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition"
              >
                <Archive className="h-3 w-3 shrink-0" />
                <span>{t("workroom.action.archive")}</span>
              </button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenSettings && (
              <button
                type="button"
                data-testid="right-rail-settings-btn"
                disabled={writesDisabled}
                onClick={() => onOpenSettings("danger")}
                className="inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition"
              >
                <Settings2 className="h-3 w-3 shrink-0" />
                <span>{t("rightRail.settingsBtn")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="right-rail-unarchive-btn"
              disabled={actions.busyKey !== null || writesDisabled}
              onClick={actions.handleUnarchiveRoom}
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg disabled:opacity-50 transition"
            >
              {actions.busyKey === "unarchive-room" ? (
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
              ) : (
                <RotateCcw className="h-3 w-3 shrink-0" />
              )}
              <span>{t("workroom.action.unarchive")}</span>
            </button>
            {onRequestDeleteWorkroom && (
              <button
                type="button"
                data-testid="right-rail-delete-btn"
                disabled={actions.busyKey !== null || writesDisabled}
                onClick={onRequestDeleteWorkroom}
                className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 px-2 py-1 text-[11px] font-semibold text-danger disabled:opacity-50 transition"
              >
                <Trash2 className="h-3 w-3 shrink-0" />
                <span>{t("rightRail.deleteBtn")}</span>
              </button>
            )}
          </div>
        )}
      </section>

      {actions.pendingConfirm && actions.pendingConfirmSpec && (
        <ConfirmActionModal
          open={true}
          title={actions.pendingConfirmSpec.title}
          description={actions.pendingConfirmSpec.description}
          confirmLabel={actions.pendingConfirmSpec.confirmLabel}
          tone={actions.pendingConfirmSpec.tone}
          busy={actions.busyKey !== null}
          onCancel={() => actions.setPendingConfirm(null)}
          onConfirm={actions.handleConfirmPending}
        />
      )}
    </aside>
  );
}

export const WorkroomRightRail = React.memo(WorkroomRightRailInner);
