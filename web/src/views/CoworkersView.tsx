import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CoworkerGroup,
  type CoworkerSummary,
  type CreateWorkroomResponse,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type WriteSigner,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { CoworkersModalsHost } from "../components/coworkers/CoworkersModalsHost.js";
import {
  CoworkersStatusBanners,
  formatMobileWorkroomSubtitle,
  renderCoworkersNoMachinesEmpty,
  renderCoworkersRosterPane,
} from "../components/coworkers/CoworkersStatusBanners.js";
import { renderCoworkersTopBar } from "../components/coworkers/CoworkersTopBar.js";
import { getWritableTargetMachines } from "../components/coworkers/coworkerTransfer.js";
import { renderWorkroomsStagePane } from "../components/coworkers/WorkroomsStagePane.js";
import { getRightRailToggleIndicator } from "../components/coworkers/coworkersRailLayout.js";
import { useCoworkersViewSync } from "../components/coworkers/useCoworkersViewSync.js";
import { useIsCompactMobile, useIsMobile } from "../components/mobile/useIsMobile.js";
import type {
  CoworkersSubView,
  WorkroomCenterPerspective,
} from "../lib/workroomState.js";
import { coworkerCompositeKey } from "../components/coworkers/coworkerUtils.js";
import { useCoworkersModalState } from "../components/coworkers/useCoworkersModalState.js";
import {
  useCoworkersActions,
  type CoworkerTransferModalState,
} from "../components/coworkers/useCoworkersActions.js";
import { useCoworkersRailController } from "../components/coworkers/useCoworkersRailController.js";
import {
  useCoworkersData,
  type LoadWorkroomDetailOptions,
} from "../hooks/useCoworkersData.js";
import type { CoworkersContextSnapshot } from "../workbench/types.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import { useTranslation } from "../i18n/index.js";

export {
  appendUniqueWorkroomMessage,
  applyMemberStatusToWorkroom,
  applyWorkroomMessageToList,
  buildMemberSessionSummary,
  getHistoricalMemberSessions,
  markRoomMessageSeen,
  mergeWorkroomInList,
  type CoworkersSubView,
  type WorkroomCenterPerspective,
} from "../lib/workroomState.js";

export {
  LEFT_RAIL_COLLAPSED_STORAGE_KEY,
  RIGHT_RAIL_COLLAPSED_STORAGE_KEY,
  getRightRailToggleIndicator,
  getWorkroomMiniLabel,
  getWorkroomMiniStatusDotClass,
  loadCoworkersRailPrefs,
  resolveCoworkersRailLayout,
  saveCoworkersRailPref,
} from "../components/coworkers/coworkersRailLayout.js";

export async function refreshCoworkersView(opts: {
  subView: CoworkersSubView;
  selectedWorkroomId: string | null;
  loadAll: (opts?: { forceWorkrooms?: boolean }) => Promise<void>;
  loadWorkroomDetail: (roomId: string, opts?: LoadWorkroomDetailOptions) => Promise<void>;
  loadWorkroomSchedules?: (roomId: string | null) => Promise<void>;
}): Promise<void> {
  const { subView, selectedWorkroomId, loadAll, loadWorkroomDetail, loadWorkroomSchedules } = opts;
  const tasks: Promise<void>[] = [loadAll({ forceWorkrooms: true })];
  if (subView === "workrooms" && selectedWorkroomId) {
    tasks.push(loadWorkroomDetail(selectedWorkroomId, { silent: true }));
    if (loadWorkroomSchedules) {
      tasks.push(loadWorkroomSchedules(selectedWorkroomId));
    }
  }
  await Promise.all(tasks);
}

export interface CoworkersViewProps {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  selectedMachineId: string | null;
  onRequestUnlock: () => void;
  onNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  onBrowseWorkspace?: (opts: {
    machineId: string;
    roomId?: string;
    mount: WorkroomWorkspaceMount;
    effectivePath: string;
  }) => void;
  onOpenWorkspaceDiff?: (opts: {
    machineId: string;
    mount: WorkroomWorkspaceMount;
    effectivePath: string;
  }) => void;
  onActiveWorkspaceChange?: (ctx: CoworkersContextSnapshot | null) => void;
  activeWorkspaceMountId?: string | null;
  onOpenFileLink?: (opts: {
    machineId: string;
    projectPath: string;
    projectName: string;
    link: ParsedFileLink;
  }) => void;
  syncGeneration?: number;
  onMobileImmersiveChange?: (immersive: boolean) => void;
  sharedWorkrooms?: WorkroomSummary[];
  sharedWorkroomsSyncGeneration?: number;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  initialSubView?: CoworkersSubView;
  initialWorkrooms?: WorkroomSummary[];
  initialCoworkers?: CoworkerSummary[];
  initialGroups?: CoworkerGroup[];
  initialGroupsSupported?: boolean;
  initialSelectedWorkroomId?: string | null;
  initialMessages?: WorkroomMessage[];
  initialSchedules?: WorkroomSchedule[];
  initialPerspective?: WorkroomCenterPerspective;
  initialInspectedMemberId?: string | null;
  initialContainerWidth?: number | null;
  initialLeftRailCollapsed?: boolean;
  initialRightRailCollapsed?: boolean;
}

function CoworkersViewInner({
  client,
  vault,
  machines,
  selectedMachineId,
  onRequestUnlock,
  onNeedsBossCountChange,
  onBrowseWorkspace,
  onOpenWorkspaceDiff,
  onActiveWorkspaceChange,
  activeWorkspaceMountId = null,
  onOpenFileLink,
  syncGeneration = 0,
  onMobileImmersiveChange,
  sharedWorkrooms,
  sharedWorkroomsSyncGeneration,
  fetchWorkroomsShared,
  initialSubView = "workrooms",
  initialWorkrooms,
  initialCoworkers,
  initialGroups,
  initialGroupsSupported,
  initialSelectedWorkroomId,
  initialMessages,
  initialSchedules,
  initialPerspective = "feed",
  initialInspectedMemberId = null,
  initialContainerWidth = null,
  initialLeftRailCollapsed,
  initialRightRailCollapsed,
}: CoworkersViewProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const isMobile = useIsMobile();
  const isCompactMobile = useIsCompactMobile();
  const [mobileInRoom, setMobileInRoom] = useState(false);

  const activeMachine = useMemo(() => {
    if (machines.length === 0) return null;
    if (selectedMachineId) {
      const found = machines.find((m) => m.machine_id === selectedMachineId);
      if (found) return found;
    }
    return machines.find((m) => m.online) ?? machines[0] ?? null;
  }, [machines, selectedMachineId]);

  const activeMachineId = activeMachine?.machine_id ?? "";
  const isOnline = Boolean(activeMachine?.online);
  const isReadOnly = activeMachine?.mode === "readonly";
  const writesDisabled = !isOnline || isReadOnly;

  const writableOtherMachines = useMemo(
    () => getWritableTargetMachines(machines, activeMachineId),
    [machines, activeMachineId]
  );

  const [subView, setSubView] = useState<CoworkersSubView>(initialSubView);
  const [perspective, setPerspective] = useState<WorkroomCenterPerspective>(initialPerspective);
  const [inspectedMemberId, setInspectedMemberId] = useState<string | null>(
    initialInspectedMemberId
  );
  const prevActiveMachineIdRef = useRef<string>(activeMachineId);
  const externalRoomSelectMachineRef = useRef<string | null>(null);
  const closeLeftDrawerRef = useRef<() => void>(() => {});
  const closeActiveRoomModalsRef = useRef<() => void>(() => {});
  const [profileReloadTrigger, setProfileReloadTrigger] = useState(0);
  const [transferModal, setTransferModal] = useState<CoworkerTransferModalState | null>(null);
  const [completedDraftToast, setCompletedDraftToast] = useState<CoworkerSummary | null>(null);
  const [roomActionNotice, setRoomActionNotice] = useState("");

  useEffect(() => {
    if (!completedDraftToast) return;
    const timer = window.setTimeout(() => setCompletedDraftToast(null), 10000);
    return () => window.clearTimeout(timer);
  }, [completedDraftToast]);

  useEffect(() => {
    if (!roomActionNotice) return;
    const timer = window.setTimeout(() => setRoomActionNotice(""), 8000);
    return () => window.clearTimeout(timer);
  }, [roomActionNotice]);

  const {
    workrooms,
    coworkers,
    setCoworkers,
    groups,
    setGroups,
    groupsSupported,
    knownScopes,
    scanProjectScope,
    templates,
    draftJobs,
    setDraftJobs,
    loading,
    error,
    setError,
    roomActionErr,
    setRoomActionErr,
    selectedWorkroomId,
    selectedWorkroom,
    feedFilter,
    setFeedFilter,
    messages,
    referencedMessagesById,
    historyExpanded,
    hasMoreMessages,
    loadingRoom,
    loadingMoreMessages,
    workroomSchedules,
    loadingSchedules,
    groupedWorkrooms,
    needsBossCount,
    untrustedCoworkerCount,
    loadAll,
    loadTemplatesOnDemand,
    loadWorkroomDetail,
    loadWorkroomSchedules,
    applyScheduleUpsert,
    applyScheduleRemoved,
    handleLoadMoreMessages,
    handleCollapseHistory,
    handleWorkroomUpdated,
    handleWorkroomDeleted,
    handleMessagePosted,
    handleMessageUpdated,
    handleMessageDeleted,
    handleWorkroomCreated,
    selectWorkroom,
  } = useCoworkersData({
    client,
    activeMachineId,
    isOnline,
    syncGeneration,
    onNeedsBossCountChange,
    onDraftJobCompleted: (created) => {
      setCompletedDraftToast(created);
    },
    onExternalWorkroomSelected: () => {
      if (prevActiveMachineIdRef.current !== activeMachineId) {
        externalRoomSelectMachineRef.current = activeMachineId;
      }
      setSubView("workrooms");
      setPerspective("feed");
      setInspectedMemberId(null);
      closeLeftDrawerRef.current();
      if (isMobile) {
        setMobileInRoom(true);
      }
    },
    onWorkroomDeleted: (_deletedRoomId, wasSelected) => {
      if (!wasSelected) return;
      setPerspective("feed");
      setInspectedMemberId(null);
      setRoomActionNotice("");
      closeActiveRoomModalsRef.current();
    },
    sharedWorkrooms,
    sharedWorkroomsSyncGeneration,
    fetchWorkroomsShared,
    initialWorkrooms,
    initialCoworkers,
    initialGroups,
    initialGroupsSupported,
    initialSelectedWorkroomId,
    initialMessages,
    initialSchedules,
  });

  const runningDraftCount = useMemo(
    () => draftJobs.filter((j) => j.status === "running").length,
    [draftJobs]
  );
  const failedDraftCount = useMemo(
    () => draftJobs.filter((j) => j.status === "failed").length,
    [draftJobs]
  );
  const pendingMemoryReviewCount = useMemo(
    () => coworkers.reduce((sum, c) => sum + (c.pending_memory_candidates ?? 0), 0),
    [coworkers]
  );

  const {
    roomActionBusy,
    inlineFileModal,
    setInlineFileModal,
    inlineDiffModal,
    setInlineDiffModal,
    fileLinkCandidates,
    setFileLinkCandidates,
    handleSelectFileLinkCandidate,
    handleExportCoworkers,
    handleCancelDraftJob,
    handleDismissDraftJob,
    handleRetryDraftJob,
    runRoomLifecycleAction,
    createWorkroomSchedule,
    updateWorkroomSchedule,
    deleteWorkroomSchedule,
    triggerWorkroomSchedule,
    handleBrowseWorkspaceMount,
    handleOpenWorkspaceMountDiff,
    handleOpenFeedFileLink,
  } = useCoworkersActions({
    client,
    vault,
    activeMachine,
    activeMachineId,
    selectedWorkroom,
    messages,
    fileLinkSurfaceActive: isTabVisible && subView === "workrooms",
    onRequestUnlock,
    setError,
    setRoomActionErr,
    setDraftJobs,
    handleWorkroomUpdated,
    handleMessagePosted,
    applyScheduleUpsert,
    applyScheduleRemoved,
    onOpenTransferModal: setTransferModal,
    onBrowseWorkspace,
    onOpenWorkspaceDiff,
    onOpenFileLink,
    t,
  });

  useEffect(() => {
    const prev = prevActiveMachineIdRef.current;
    prevActiveMachineIdRef.current = activeMachineId;
    if (externalRoomSelectMachineRef.current === activeMachineId) {
      externalRoomSelectMachineRef.current = null;
      return;
    }
    externalRoomSelectMachineRef.current = null;
    if (prev !== activeMachineId) {
      setMobileInRoom(false);
    }
  }, [activeMachineId]);

  useEffect(() => {
    if (!loading && !loadingRoom && workrooms.length === 0 && !selectedWorkroom && !selectedWorkroomId) {
      setMobileInRoom(false);
    }
  }, [loading, loadingRoom, workrooms.length, selectedWorkroom, selectedWorkroomId]);

  const {
    rootContainerRef,
    hasMeasuredContainer,
    railLayout,
    mobileLeftOpen,
    mobileRightOpen,
    openLeftDrawer,
    closeLeftDrawer,
    openRightDrawer,
    closeRightDrawer,
    handleCollapseLeftRail,
    handleExpandLeftRail,
    handleToggleRightRail,
    expandRightRail,
  } = useCoworkersRailController({
    hasMachines: machines.length > 0,
    initialContainerWidth,
    initialLeftRailCollapsed,
    initialRightRailCollapsed,
  });
  closeLeftDrawerRef.current = closeLeftDrawer;

  const modalState = useCoworkersModalState({
    client,
    vault,
    activeMachineId,
    selectedWorkroomId,
    onRequestUnlock,
    setGroups,
    closeLeftDrawer,
    closeRightDrawer,
    expandRightRail,
    updateWorkroomSchedule,
    triggerWorkroomSchedule,
    deleteWorkroomSchedule,
    loadTemplatesOnDemand,
    t,
  });

  closeActiveRoomModalsRef.current = () => {
    closeRightDrawer();
    modalState.handleCloseSettings();
    modalState.handleCloseDeleteWorkroom();
    modalState.setShowOrgModal(false);
    modalState.setScheduleModal(null);
    modalState.setGroupSyncModal(null);
    setInlineFileModal(null);
    setInlineDiffModal(null);
    setFileLinkCandidates(null);
  };

  useEffect(() => {
    setRoomActionNotice("");
  }, [activeMachineId, selectedWorkroomId]);

  const handleWorkroomUpdatedWithNotice = useCallback(
    (room: WorkroomSummary, notice?: string) => {
      handleWorkroomUpdated(room);
      if (notice) {
        setRoomActionNotice(notice);
      }
    },
    [handleWorkroomUpdated]
  );

  const inspectedMember = useMemo(() => {
    if (!selectedWorkroom) return null;
    if (inspectedMemberId) {
      const found = selectedWorkroom.members.find((m) => m.coworker_id === inspectedMemberId);
      if (found) return found;
    }
    return selectedWorkroom.members[0] ?? null;
  }, [selectedWorkroom, inspectedMemberId]);

  const isMemberPerspective =
    machines.length > 0 &&
    subView === "workrooms" &&
    perspective === "member" &&
    Boolean(selectedWorkroom) &&
    Boolean(inspectedMember);

  const isMemberImmersive = hasMeasuredContainer
    ? isMemberPerspective && railLayout.isNarrowContainer
    : isMemberPerspective;

  const isWorkroomMobileImmersive =
    machines.length > 0 &&
    isMobile &&
    subView === "workrooms" &&
    Boolean(selectedWorkroom) &&
    mobileInRoom;

  const isMobileImmersive = isMemberImmersive || isWorkroomMobileImmersive;
  const showMobileWorkroomsListOnly = isMobile && subView === "workrooms" && !mobileInRoom;

  const isRightRailVisible =
    Boolean(selectedWorkroom) &&
    (railLayout.rightToggleUsesDrawer
      ? mobileRightOpen
      : railLayout.rightRailMode === "expanded");

  useEffect(() => {
    if (perspective === "member" && selectedWorkroom && selectedWorkroom.members.length === 0) {
      setPerspective("feed");
    }
  }, [perspective, selectedWorkroom]);

  const selectedRosterCoworker = useMemo(() => {
    if (!modalState.selectedRosterKey) return null;
    return coworkers.find((c) => coworkerCompositeKey(c) === modalState.selectedRosterKey) ?? null;
  }, [coworkers, modalState.selectedRosterKey]);

  const handleSelectWorkroom = useCallback(
    (roomId: string) => {
      selectWorkroom(roomId);
      setPerspective("feed");
      setInspectedMemberId(null);
      setMobileInRoom(true);
      closeLeftDrawer();
    },
    [selectWorkroom, closeLeftDrawer]
  );

  const handleWorkroomCreatedAndEnter = useCallback(
    (resp: CreateWorkroomResponse) => {
      handleWorkroomCreated(resp);
      setMobileInRoom(true);
    },
    [handleWorkroomCreated]
  );

  const handleInspectMember = useCallback(
    (member: WorkroomMember) => {
      setInspectedMemberId(member.coworker_id);
      setPerspective("member");
      closeRightDrawer();
    },
    [closeRightDrawer]
  );

  const handleExitMobileWorkroom = useCallback(() => {
    setPerspective("feed");
    setInspectedMemberId(null);
    closeRightDrawer();
    closeLeftDrawer();
    setMobileInRoom(false);
  }, [closeLeftDrawer, closeRightDrawer]);

  const handleBackToFeed = useCallback(() => {
    setPerspective("feed");
  }, []);

  const handleCloseInlineDiffModal = useCallback(
    () => setInlineDiffModal(null),
    [setInlineDiffModal]
  );

  useCoworkersViewSync({
    activeMachineId,
    subView,
    selectedWorkroom,
    isTabVisible,
    isMobile,
    isMobileImmersive,
    isWorkroomMobileImmersive,
    isMemberPerspective,
    mobileLeftOpen,
    mobileRightOpen,
    hasInlineDiffModal: Boolean(inlineDiffModal),
    hasSelectedRosterCoworker: Boolean(selectedRosterCoworker),
    onActiveWorkspaceChange,
    onMobileImmersiveChange,
    onExitMobileWorkroom: handleExitMobileWorkroom,
    onBackToFeed: handleBackToFeed,
    onCloseRightDrawer: closeRightDrawer,
    onCloseLeftDrawer: closeLeftDrawer,
    onCloseInlineDiffModal: handleCloseInlineDiffModal,
    onCloseRosterProfile: modalState.handleCloseRosterProfile,
  });

  const handleLoadMoreFeed = useCallback(() => {
    void handleLoadMoreMessages();
  }, [handleLoadMoreMessages]);

  const activeScheduleCount = useMemo(() => {
    if (!selectedWorkroom) return 0;
    const loadedActive = workroomSchedules.filter((s) => s.enabled).length;
    if (workroomSchedules.length > 0) return loadedActive;
    return selectedWorkroom.active_schedule_count ?? 0;
  }, [selectedWorkroom, workroomSchedules]);

  const mobileRightToggleIndicator = useMemo(
    () => (selectedWorkroom ? getRightRailToggleIndicator(selectedWorkroom.members) : null),
    [selectedWorkroom]
  );

  const mobileWorkroomSubtitle = useMemo(
    () => formatMobileWorkroomSubtitle(selectedWorkroom, t),
    [selectedWorkroom, t]
  );

  if (machines.length === 0) {
    return renderCoworkersNoMachinesEmpty(t);
  }

  return (
    <div
      ref={rootContainerRef}
      data-testid="coworkers-view"
      data-container-tier={railLayout.tier}
      className="relative h-full min-h-0 flex flex-col bg-canvas text-fg overflow-hidden"
    >
      {renderCoworkersTopBar({
        t,
        subView,
        onSubViewChange: setSubView,
        isMobileImmersive,
        hasMeasuredContainer,
        isWorkroomMobileImmersive,
        showMobileWorkroomsListOnly,
        showLeftDrawerTrigger: railLayout.showLeftDrawerTrigger,
        onOpenLeftDrawer: openLeftDrawer,
        needsBossCount,
        runningDraftCount,
        failedDraftCount,
        untrustedCoworkerCount,
        pendingMemoryReviewCount,
        loading,
        isOnline,
        writesDisabled,
        isCompactMobile,
        onRefresh: () =>
          void refreshCoworkersView({
            subView,
            selectedWorkroomId,
            loadAll,
            loadWorkroomDetail,
            loadWorkroomSchedules,
          }),
        onOpenNewWorkroom: modalState.openNewWorkroomModal,
        onOpenRecruit: () => {
          modalState.setRecruitDefaultScopeRoot("");
          modalState.setShowRecruitModal(true);
        },
      })}

      <CoworkersStatusBanners
        activeMachine={activeMachine}
        isOnline={isOnline}
        isReadOnly={isReadOnly}
        error={error}
        onDismissError={() => setError("")}
        completedDraftToast={completedDraftToast}
        onViewCompletedDraft={(created) => {
          setSubView("roster");
          modalState.setSelectedRosterInitialDoc("soul");
          modalState.setSelectedRosterKey(coworkerCompositeKey(created));
          setCompletedDraftToast(null);
        }}
        onDismissCompletedDraft={() => setCompletedDraftToast(null)}
      />

      {subView === "roster" ? (
        renderCoworkersRosterPane({
          isCompactMobile,
          client,
          machineId: activeMachineId,
          coworkers,
          groups,
          groupsSupported,
          knownScopes,
          draftJobs,
          loading,
          error: error || undefined,
          selectedCoworkerKey: modalState.selectedRosterKey,
          writesDisabled,
          writableOtherMachines,
          onSelectCoworker: (c, opts) => {
            modalState.setSelectedRosterInitialDoc(opts?.initialDoc ?? "soul");
            modalState.setSelectedRosterKey(coworkerCompositeKey(c));
          },
          onRecruitClick: (defaultScopeRoot) => {
            modalState.setRecruitDefaultScopeRoot(defaultScopeRoot ?? "");
            modalState.setShowRecruitModal(true);
          },
          onCreateGroupClick: () => modalState.setGroupModal({ open: true, group: null }),
          onEditGroupClick: (g) => modalState.setGroupModal({ open: true, group: g }),
          onDeleteGroup: modalState.handleDeleteGroup,
          onStartWorkroomWithGroup: (g) => {
            modalState.setNewWorkroomInitialMemberIds([]);
            modalState.setNewWorkroomInitialMemberKeys([]);
            modalState.setNewWorkroomInitialGroupId(g.id);
            modalState.setShowNewWorkroomModal(true);
          },
          onScanProjectScope: isOnline ? scanProjectScope : undefined,
          onOpenImport: activeMachine
            ? () => setTransferModal({ mode: "import", targetMachine: activeMachine })
            : undefined,
          onExportCoworkers: isOnline ? handleExportCoworkers : undefined,
          onStartWorkroomWith: (c) => {
            modalState.setNewWorkroomInitialMemberIds([c.id]);
            modalState.setNewWorkroomInitialMemberKeys([coworkerCompositeKey(c)]);
            modalState.setNewWorkroomInitialGroupId(null);
            modalState.setShowNewWorkroomModal(true);
          },
          onCancelDraftJob: (jobId) => void handleCancelDraftJob(jobId),
          onDismissDraftJob: (jobId) => void handleDismissDraftJob(jobId),
          onRetryDraftJob: (job) => void handleRetryDraftJob(job),
        })
      ) : (
        renderWorkroomsStagePane({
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
          onFeedFilterChange: setFeedFilter,
          messages,
          referencedMessagesById,
          historyExpanded,
          hasMoreMessages,
          loadingRoom,
          loadingMoreMessages,
          workroomSchedules,
          loadingSchedules,
          schedulesFocusSeq: modalState.schedulesFocusSeq,
          activeScheduleCount,
          activeWorkspaceMountId,
          perspective,
          inspectedMember,
          inspectedMemberId,
          roomActionBusy,
          roomActionErr,
          roomActionNotice,
          settingsModal: modalState.settingsModal,
          deleteWorkroomModalOpen: modalState.deleteWorkroomModalOpen,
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
          onSelectWorkroom: handleSelectWorkroom,
          onOpenNewWorkroom: modalState.openNewWorkroomModal,
          onCollapseLeftRail: handleCollapseLeftRail,
          onExpandLeftRail: handleExpandLeftRail,
          onCloseLeftDrawer: closeLeftDrawer,
          onOpenRightDrawer: openRightDrawer,
          onCloseRightDrawer: closeRightDrawer,
          onToggleRightRail: handleToggleRightRail,
          onExitMobileWorkroom: handleExitMobileWorkroom,
          onSelectFeed: () => setPerspective("feed"),
          onSelectMemberView: () => {
            if (!inspectedMemberId && selectedWorkroom?.members[0]) {
              setInspectedMemberId(selectedWorkroom.members[0].coworker_id);
            }
            setPerspective("member");
          },
          onSelectMemberId: setInspectedMemberId,
          onInspectMember: handleInspectMember,
          onOpenSchedules: modalState.handleOpenSchedules,
          onOpenSettings: modalState.handleOpenSettings,
          onCloseSettings: modalState.handleCloseSettings,
          onRequestDeleteWorkroom: modalState.handleOpenDeleteWorkroom,
          onCloseDeleteWorkroom: modalState.handleCloseDeleteWorkroom,
          onRunLifecycleAction: runRoomLifecycleAction,
          onWorkroomUpdated: handleWorkroomUpdatedWithNotice,
          onWorkroomDeleted: handleWorkroomDeleted,
          onMessagePosted: handleMessagePosted,
          onMessageUpdated: handleMessageUpdated,
          onMessageDeleted: handleMessageDeleted,
          onRoomActionErr: setRoomActionErr,
          onDismissRoomActionNotice: () => setRoomActionNotice(""),
          onReloadWorkroom: () => {
            if (selectedWorkroomId) {
              void loadWorkroomDetail(selectedWorkroomId, { silent: true, incremental: true });
            }
          },
          onLoadMoreFeed: handleLoadMoreFeed,
          onCollapseHistory: handleCollapseHistory,
          onOpenGroupSync: modalState.handleOpenGroupSync,
          onOpenOrgModal: modalState.handleOpenOrgModal,
          onBrowseWorkspaceMount: handleBrowseWorkspaceMount,
          onOpenWorkspaceMountDiff: handleOpenWorkspaceMountDiff,
          onOpenFeedFileLink: handleOpenFeedFileLink,
          onOpenNewSchedule: modalState.handleOpenNewSchedule,
          onEditSchedule: modalState.handleEditSchedule,
          onToggleSchedule: modalState.handleToggleSchedule,
          onRunScheduleNow: modalState.handleRunScheduleNow,
          onDeleteSchedule: modalState.handleDeleteSchedule,
          onRequestUnlock,
        })
      )}

      <CoworkersModalsHost
        client={client}
        vault={vault}
        activeMachine={activeMachine}
        activeMachineId={activeMachineId}
        writesDisabled={writesDisabled}
        writableOtherMachines={writableOtherMachines}
        coworkers={coworkers}
        groups={groups}
        groupsSupported={groupsSupported}
        knownScopes={knownScopes}
        templates={templates}
        selectedRosterCoworker={selectedRosterCoworker}
        selectedRosterInitialDoc={modalState.selectedRosterInitialDoc}
        profileReloadTrigger={profileReloadTrigger}
        transferModal={transferModal}
        showNewWorkroomModal={modalState.showNewWorkroomModal}
        newWorkroomInitialMemberIds={modalState.newWorkroomInitialMemberIds}
        newWorkroomInitialMemberKeys={modalState.newWorkroomInitialMemberKeys}
        newWorkroomInitialGroupId={modalState.newWorkroomInitialGroupId}
        groupModal={modalState.groupModal}
        onCloseGroupModal={() => modalState.setGroupModal(null)}
        onGroupSaved={modalState.handleGroupSaved}
        groupSyncModal={modalState.groupSyncModal}
        onCloseGroupSyncModal={() => modalState.setGroupSyncModal(null)}
        showOrgModal={modalState.showOrgModal}
        onCloseOrgModal={() => modalState.setShowOrgModal(false)}
        onWorkroomUpdated={handleWorkroomUpdated}
        showRecruitModal={modalState.showRecruitModal}
        recruitDefaultScopeRoot={modalState.recruitDefaultScopeRoot}
        inlineFileModal={inlineFileModal}
        inlineDiffModal={inlineDiffModal}
        fileLinkCandidates={fileLinkCandidates}
        onSelectFileLinkCandidate={handleSelectFileLinkCandidate}
        onCloseFileLinkCandidates={() => setFileLinkCandidates(null)}
        selectedWorkroom={selectedWorkroom}
        scheduleModal={modalState.scheduleModal}
        onCloseScheduleModal={() => modalState.setScheduleModal(null)}
        onCreateWorkroomSchedule={createWorkroomSchedule}
        onUpdateWorkroomSchedule={updateWorkroomSchedule}
        setCoworkers={setCoworkers}
        setDraftJobs={setDraftJobs}
        setSelectedRosterKey={modalState.setSelectedRosterKey}
        setProfileReloadTrigger={setProfileReloadTrigger}
        setTransferModal={setTransferModal}
        setShowNewWorkroomModal={modalState.setShowNewWorkroomModal}
        setShowRecruitModal={modalState.setShowRecruitModal}
        setInlineFileModal={setInlineFileModal}
        setInlineDiffModal={setInlineDiffModal}
        setSubView={setSubView}
        setPerspective={setPerspective}
        loadAll={loadAll}
        handleWorkroomCreated={handleWorkroomCreatedAndEnter}
        onRequestUnlock={onRequestUnlock}
      />
    </div>
  );
}

export const CoworkersView = React.memo(CoworkersViewInner);
