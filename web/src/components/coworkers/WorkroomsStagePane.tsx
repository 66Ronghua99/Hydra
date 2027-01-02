import React from "react";
import { Info, MessageSquare, Plus, X } from "lucide-react";
import type {
  CoworkerGroup,
  CoworkerSummary,
  EditWorkroomMessageResponse,
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  PostWorkroomMessageResponse,
  WriteSigner,
  WithdrawWorkroomMessageResponse,
  WorkroomFeedFilter,
  WorkroomMember,
  WorkroomMessage,
  WorkroomSchedule,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import type { WorkroomCenterPerspective } from "../../lib/workroomState.js";
import type { groupWorkroomsByAttention } from "./coworkerUtils.js";
import type { CoworkersRailLayout, RightRailToggleIndicator } from "./coworkersRailLayout.js";
import { RoomFeedPanel } from "./RoomFeedPanel.js";
import { WorkroomMemberView } from "./WorkroomMemberView.js";
import { WorkroomMobileHeader } from "./WorkroomMobileHeader.js";
import { WorkroomRightRail } from "./WorkroomRightRail.js";
import { WorkroomStageHeader } from "./WorkroomStageHeader.js";
import { WorkroomsListRail } from "./WorkroomsListRail.js";
import {
  WorkroomSettingsModal,
  type WorkroomSettingsSection,
} from "./WorkroomSettingsModal.js";
import { WorkroomDeleteConfirmModal } from "./WorkroomDeleteConfirmModal.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomsStagePaneProps {
  t: TranslateFn;
  client: HydraClient;
  vault: WriteSigner;
  activeMachine: MachineInfo | null;
  activeMachineId: string;
  isOnline: boolean;
  isReadOnly: boolean;
  writesDisabled: boolean;
  syncGeneration: number;
  workrooms: WorkroomSummary[];
  groupedWorkrooms: ReturnType<typeof groupWorkroomsByAttention>;
  selectedWorkroomId: string | null;
  selectedWorkroom: WorkroomSummary | null;
  coworkers: CoworkerSummary[];
  groups: CoworkerGroup[];
  groupsSupported: boolean;
  feedFilter: WorkroomFeedFilter;
  onFeedFilterChange: (next: WorkroomFeedFilter) => void;
  messages: WorkroomMessage[];
  referencedMessagesById: Readonly<Record<number, WorkroomMessage>>;
  historyExpanded: boolean;
  hasMoreMessages: boolean;
  loadingRoom: boolean;
  loadingMoreMessages: boolean;
  workroomSchedules: WorkroomSchedule[];
  loadingSchedules: boolean;
  schedulesFocusSeq: number;
  activeScheduleCount: number;
  activeWorkspaceMountId: string | null;
  perspective: WorkroomCenterPerspective;
  inspectedMember: WorkroomMember | null;
  inspectedMemberId: string | null;
  roomActionBusy: string | null;
  roomActionErr: string;
  roomActionNotice?: string;
  settingsModal?: { open: boolean; section: WorkroomSettingsSection } | null;
  deleteWorkroomModalOpen?: boolean;
  hasMeasuredContainer: boolean;
  railLayout: CoworkersRailLayout;
  mobileLeftOpen: boolean;
  mobileRightOpen: boolean;
  isMemberImmersive: boolean;
  isWorkroomMobileImmersive: boolean;
  showMobileWorkroomsListOnly: boolean;
  isRightRailVisible: boolean;
  mobileRightToggleIndicator: RightRailToggleIndicator | null;
  mobileWorkroomSubtitle: string;
  onSelectWorkroom: (roomId: string) => void;
  onOpenNewWorkroom: () => void;
  onCollapseLeftRail: () => void;
  onExpandLeftRail: () => void;
  onCloseLeftDrawer: () => void;
  onOpenRightDrawer: () => void;
  onCloseRightDrawer: () => void;
  onToggleRightRail: () => void;
  onExitMobileWorkroom: () => void;
  onSelectFeed: () => void;
  onSelectMemberView: () => void;
  onSelectMemberId: (id: string) => void;
  onInspectMember: (member: WorkroomMember) => void;
  onOpenSchedules: () => void;
  onOpenSettings?: (section?: WorkroomSettingsSection) => void;
  onCloseSettings?: () => void;
  onRequestDeleteWorkroom?: () => void;
  onCloseDeleteWorkroom?: () => void;
  onRunLifecycleAction: (key: string, action: string, payload: unknown) => Promise<boolean>;
  onWorkroomUpdated: (room: WorkroomSummary, notice?: string) => void;
  onWorkroomDeleted?: (roomId: string) => void;
  onMessagePosted: (resp: PostWorkroomMessageResponse) => void;
  onMessageUpdated?: (resp: EditWorkroomMessageResponse) => void;
  onMessageDeleted?: (resp: WithdrawWorkroomMessageResponse) => void;
  onRoomActionErr: (msg: string) => void;
  onDismissRoomActionNotice?: () => void;
  onReloadWorkroom: () => void;
  onLoadMoreFeed: () => void;
  onCollapseHistory: () => void;
  onOpenGroupSync: (groupId: string, groupName: string) => void;
  onOpenOrgModal: () => void;
  onBrowseWorkspaceMount: (mount: WorkroomWorkspaceMount) => void;
  onOpenWorkspaceMountDiff: (mount: WorkroomWorkspaceMount) => void;
  onOpenFeedFileLink: (link: ParsedFileLink) => void;
  onOpenNewSchedule: () => void;
  onEditSchedule: (schedule: WorkroomSchedule) => void;
  onToggleSchedule: (
    schedule: WorkroomSchedule,
    nextEnabled: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onRunScheduleNow: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
  onDeleteSchedule: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
  onRequestUnlock: () => void;
}

export function renderWorkroomsStagePane(props: WorkroomsStagePaneProps) {
  const {
    t,
    client,
    vault,
    activeMachine,
    activeMachineId,
    isOnline,
    isReadOnly,
    writesDisabled,
    syncGeneration,
    workrooms,
    groupedWorkrooms,
    selectedWorkroomId,
    selectedWorkroom,
    coworkers,
    groups,
    groupsSupported,
    feedFilter,
    onFeedFilterChange,
    messages,
    referencedMessagesById,
    historyExpanded,
    hasMoreMessages,
    loadingRoom,
    loadingMoreMessages,
    workroomSchedules,
    loadingSchedules,
    schedulesFocusSeq,
    activeScheduleCount,
    activeWorkspaceMountId,
    perspective,
    inspectedMember,
    roomActionBusy,
    roomActionErr,
    roomActionNotice = "",
    settingsModal = null,
    deleteWorkroomModalOpen = false,
    hasMeasuredContainer,
    railLayout,
    mobileLeftOpen,
    mobileRightOpen,
    isMemberImmersive,
    isWorkroomMobileImmersive,
    showMobileWorkroomsListOnly,
    isRightRailVisible,
    mobileRightToggleIndicator,
    mobileWorkroomSubtitle,
    onSelectWorkroom,
    onOpenNewWorkroom,
    onCollapseLeftRail,
    onExpandLeftRail,
    onCloseLeftDrawer,
    onOpenRightDrawer,
    onCloseRightDrawer,
    onToggleRightRail,
    onExitMobileWorkroom,
    onSelectFeed,
    onSelectMemberView,
    onSelectMemberId,
    onInspectMember,
    onOpenSchedules,
    onOpenSettings,
    onCloseSettings,
    onRequestDeleteWorkroom,
    onCloseDeleteWorkroom,
    onRunLifecycleAction,
    onWorkroomUpdated,
    onWorkroomDeleted,
    onMessagePosted,
    onMessageUpdated,
    onMessageDeleted,
    onRoomActionErr,
    onDismissRoomActionNotice,
    onReloadWorkroom,
    onLoadMoreFeed,
    onCollapseHistory,
    onOpenGroupSync,
    onOpenOrgModal,
    onBrowseWorkspaceMount,
    onOpenWorkspaceMountDiff,
    onOpenFeedFileLink,
    onOpenNewSchedule,
    onEditSchedule,
    onToggleSchedule,
    onRunScheduleNow,
    onDeleteSchedule,
    onRequestUnlock,
  } = props;

  const renderRightRail = (includeActiveMountId: boolean) =>
    selectedWorkroom ? (
      <WorkroomRightRail
        client={client}
        vault={vault}
        machineId={activeMachineId}
        workroom={selectedWorkroom}
        messages={messages}
        availableCoworkers={coworkers}
        groups={groups}
        groupsSupported={groupsSupported}
        onInspectMember={onInspectMember}
        onWorkroomUpdated={onWorkroomUpdated}
        onOpenGroupSync={onOpenGroupSync}
        onOpenOrgModal={onOpenOrgModal}
        onOpenSettings={onOpenSettings}
        onRequestDeleteWorkroom={onRequestDeleteWorkroom}
        onBrowseWorkspace={onBrowseWorkspaceMount}
        onOpenWorkspaceDiff={onOpenWorkspaceMountDiff}
        activeWorkspaceMountId={includeActiveMountId ? activeWorkspaceMountId : undefined}
        writesDisabled={writesDisabled}
        onRequestUnlock={onRequestUnlock}
        schedules={workroomSchedules}
        loadingSchedules={loadingSchedules}
        schedulesFocusSeq={schedulesFocusSeq}
        onOpenNewSchedule={onOpenNewSchedule}
        onEditSchedule={onEditSchedule}
        onToggleSchedule={onToggleSchedule}
        onRunScheduleNow={onRunScheduleNow}
        onDeleteSchedule={onDeleteSchedule}
      />
    ) : null;

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden relative">
      {/* Desktop / Container-Adaptive Left Rail */}
      {railLayout.leftRailMode !== "hidden" && (
        <aside
          aria-label={t("coworkers.workroomsRailAria")}
          data-testid="workrooms-left-rail"
          className={`${
            hasMeasuredContainer ? "flex" : `hidden ${isMemberImmersive ? "lg:flex" : "md:flex"}`
          } flex-col ${
            railLayout.leftRailMode === "collapsed" ? "w-12" : "w-68"
          } shrink-0 border-r border-line-subtle bg-surface-subtle overflow-hidden`}
        >
          <WorkroomsListRail
            workrooms={workrooms}
            groupedWorkrooms={groupedWorkrooms}
            selectedWorkroomId={selectedWorkroomId}
            writesDisabled={writesDisabled}
            onSelectWorkroom={onSelectWorkroom}
            onNewWorkroom={onOpenNewWorkroom}
            collapsed={railLayout.leftRailMode === "collapsed"}
            onCollapseRail={railLayout.tier === "wide" ? onCollapseLeftRail : undefined}
            onExpandRail={onExpandLeftRail}
          />
        </aside>
      )}

      {/* Left Overlay Drawer */}
      {mobileLeftOpen && (
        <div className="absolute inset-0 z-40 flex">
          <div
            className="absolute inset-0 bg-overlay/50"
            onClick={onCloseLeftDrawer}
            aria-hidden="true"
          />
          <aside
            aria-label={t("coworkers.workroomsDrawerAria")}
            className="relative z-10 w-72 max-w-[85%] h-full bg-surface-subtle border-r border-line flex flex-col shadow-2xl"
          >
            <div className="shrink-0 flex items-center justify-between px-3 py-2 border-b border-line-subtle">
              <span className="text-xs font-semibold text-fg">
                {t("coworkers.tab.workrooms")}
              </span>
              <button
                type="button"
                onClick={onCloseLeftDrawer}
                aria-label={t("coworkers.closeWorkroomsDrawerAria")}
                className="p-1 rounded-md text-fg-muted hover:text-fg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
              <WorkroomsListRail
                workrooms={workrooms}
                groupedWorkrooms={groupedWorkrooms}
                selectedWorkroomId={selectedWorkroomId}
                writesDisabled={writesDisabled}
                onSelectWorkroom={onSelectWorkroom}
                onNewWorkroom={onOpenNewWorkroom}
              />
            </div>
          </aside>
        </div>
      )}

      {/* Center Stage */}
      <main className="flex-1 min-w-0 min-h-0 flex flex-col h-full overflow-hidden bg-canvas">
        {showMobileWorkroomsListOnly ? (
          <div
            data-testid="mobile-workrooms-list"
            className="flex-1 min-h-0 overflow-hidden bg-surface-subtle"
          >
            <WorkroomsListRail
              workrooms={workrooms}
              groupedWorkrooms={groupedWorkrooms}
              selectedWorkroomId={selectedWorkroomId}
              writesDisabled={writesDisabled}
              onSelectWorkroom={onSelectWorkroom}
              onNewWorkroom={onOpenNewWorkroom}
            />
          </div>
        ) : !selectedWorkroom ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-sm text-center space-y-2.5">
              <MessageSquare className="h-6 w-6 text-fg-muted mx-auto" />
              <p className="text-sm font-medium text-fg">
                {t("coworkers.selectWorkroomTitle")}
              </p>
              <p className="text-xs text-fg-muted">{t("coworkers.selectWorkroomDesc")}</p>
              <button
                type="button"
                onClick={onOpenNewWorkroom}
                disabled={writesDisabled}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("coworkers.newWorkroom")}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {isWorkroomMobileImmersive && perspective === "feed" ? (
              <WorkroomMobileHeader
                workroom={selectedWorkroom}
                subtitle={mobileWorkroomSubtitle}
                activeScheduleCount={activeScheduleCount}
                isRightRailVisible={isRightRailVisible}
                rightToggleIndicator={mobileRightToggleIndicator}
                roomActionErr={roomActionErr}
                onBack={onExitMobileWorkroom}
                onOpenSchedules={onOpenSchedules}
                onToggleRightRail={onToggleRightRail}
                onDismissRoomActionErr={() => onRoomActionErr("")}
              />
            ) : (
              <WorkroomStageHeader
                machineId={activeMachineId}
                workroom={selectedWorkroom}
                perspective={perspective}
                inspectedMember={inspectedMember}
                writesDisabled={writesDisabled}
                roomActionBusy={roomActionBusy}
                roomActionErr={roomActionErr}
                onSelectFeed={onSelectFeed}
                onSelectMemberView={onSelectMemberView}
                onOpenMobileRightRail={onOpenRightDrawer}
                activeScheduleCount={activeScheduleCount}
                onOpenSchedules={onOpenSchedules}
                onOpenSettings={onOpenSettings}
                isRightRailVisible={isRightRailVisible}
                onToggleRightRail={onToggleRightRail}
                onRunLifecycleAction={onRunLifecycleAction}
                onRoomActionErr={onRoomActionErr}
                hideBarOnMobile={!hasMeasuredContainer && isMemberImmersive}
                hideBarCompletely={hasMeasuredContainer && isMemberImmersive}
              />
            )}

            {roomActionNotice && (
              <div
                role="status"
                data-testid="workroom-settings-notice"
                className="shrink-0 flex items-center justify-between gap-2 border-b border-info-line bg-info-subtle px-3 py-1.5 text-xs text-info"
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Info className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{roomActionNotice}</span>
                </span>
                {onDismissRoomActionNotice && (
                  <button
                    type="button"
                    onClick={onDismissRoomActionNotice}
                    aria-label={t("coworkers.dismissNotifAria")}
                    className="shrink-0 text-info hover:opacity-80"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}

            {perspective === "feed" ? (
              <div
                className={`flex-1 min-h-0 overflow-hidden ${
                  isWorkroomMobileImmersive ? "p-0" : "p-2 sm:p-3"
                }`}
              >
                <div className="h-full overflow-hidden">
                  <RoomFeedPanel
                    client={client}
                    vault={vault}
                    machineId={activeMachineId}
                    workroom={selectedWorkroom}
                    messages={messages}
                    feedFilter={feedFilter}
                    onFeedFilterChange={onFeedFilterChange}
                    loadingFeed={loadingRoom}
                    referencedMessagesById={referencedMessagesById}
                    historyExpanded={historyExpanded}
                    hasMore={hasMoreMessages}
                    loadingMore={loadingMoreMessages}
                    writesDisabled={writesDisabled}
                    isMobileImmersive={isWorkroomMobileImmersive}
                    onLoadMore={onLoadMoreFeed}
                    onCollapseHistory={onCollapseHistory}
                    onMessagePosted={onMessagePosted}
                    onMessageUpdated={onMessageUpdated}
                    onMessageDeleted={onMessageDeleted}
                    onWorkroomUpdated={onWorkroomUpdated}
                    onRequestDeleteWorkroom={onRequestDeleteWorkroom}
                    onOpenGroupSync={onOpenGroupSync}
                    onOpenFileLink={onOpenFeedFileLink}
                    onRequestUnlock={onRequestUnlock}
                  />
                </div>
              </div>
            ) : (
              <WorkroomMemberView
                client={client}
                vault={vault}
                activeMachine={activeMachine}
                activeMachineId={activeMachineId}
                isOnline={isOnline}
                isReadOnly={isReadOnly}
                writesDisabled={writesDisabled}
                workroom={selectedWorkroom}
                inspectedMember={inspectedMember}
                roomActionBusy={roomActionBusy}
                syncGeneration={syncGeneration}
                onBackToFeed={onSelectFeed}
                onSelectMemberId={onSelectMemberId}
                onRunLifecycleAction={onRunLifecycleAction}
                onMessagePosted={onMessagePosted}
                onReloadWorkroom={onReloadWorkroom}
                onRoomActionErr={onRoomActionErr}
                onOpenFileLink={onOpenFeedFileLink}
                onBrowseWorkspaceMount={onBrowseWorkspaceMount}
                onOpenWorkspaceMountDiff={onOpenWorkspaceMountDiff}
                onRequestUnlock={onRequestUnlock}
                onOpenMobileRightRail={onOpenRightDrawer}
                showRightRailButton={
                  hasMeasuredContainer ? railLayout.isNarrowContainer : undefined
                }
              />
            )}
          </>
        )}
      </main>

      {/* Desktop / Container-Adaptive Right Rail */}
      {selectedWorkroom && railLayout.rightRailMode === "expanded" && (
        <aside
          aria-label={t("coworkers.rightRailAria")}
          data-testid="workrooms-right-rail"
          className={`${
            hasMeasuredContainer ? "flex" : "hidden lg:flex"
          } flex-col w-76 shrink-0 min-h-0 border-l border-line-subtle bg-surface-subtle overflow-y-auto p-2.5`}
        >
          {renderRightRail(true)}
        </aside>
      )}

      {/* Right Overlay Drawer */}
      {mobileRightOpen && selectedWorkroom && (
        <div className="absolute inset-0 z-40 flex justify-end">
          <div
            className="absolute inset-0 bg-overlay/50"
            onClick={onCloseRightDrawer}
            aria-hidden="true"
          />
          <aside
            aria-label={t("coworkers.rightDrawerAria")}
            className="relative z-10 w-80 max-w-[90%] h-full bg-surface-subtle border-l border-line flex flex-col shadow-2xl"
          >
            <div className="shrink-0 flex items-center justify-between px-3 py-2 border-b border-line-subtle">
              <span className="text-xs font-semibold text-fg">
                {t("coworkers.membersAndWorkspaces")}
              </span>
              <button
                type="button"
                onClick={onCloseRightDrawer}
                aria-label={t("coworkers.closeInfoDrawerAria")}
                className="p-1 rounded-md text-fg-muted hover:text-fg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2.5">{renderRightRail(false)}</div>
          </aside>
        </div>
      )}

      {selectedWorkroom && settingsModal?.open && onCloseSettings && (
        <WorkroomSettingsModal
          open={settingsModal.open}
          initialSection={settingsModal.section}
          client={client}
          vault={vault}
          machineId={activeMachineId}
          workroom={selectedWorkroom}
          coworkers={coworkers}
          writesDisabled={writesDisabled}
          onClose={onCloseSettings}
          onWorkroomUpdated={onWorkroomUpdated}
          onWorkroomDeleted={(roomId) => {
            onWorkroomDeleted?.(roomId);
            onCloseSettings();
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {selectedWorkroom && deleteWorkroomModalOpen && onCloseDeleteWorkroom && (
        <WorkroomDeleteConfirmModal
          open={deleteWorkroomModalOpen}
          client={client}
          vault={vault}
          machineId={activeMachineId}
          workroom={selectedWorkroom}
          onCancel={onCloseDeleteWorkroom}
          onDeleted={(roomId) => {
            onWorkroomDeleted?.(roomId);
            onCloseDeleteWorkroom();
          }}
          onError={onRoomActionErr}
          onRequestUnlock={onRequestUnlock}
        />
      )}
    </div>
  );
}
