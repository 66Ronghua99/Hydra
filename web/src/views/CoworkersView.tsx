import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Loader2,
  Menu,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  ShieldAlert,
  UserPlus,
  Users,
  WifiOff,
  X,
} from "lucide-react";
import {
  ActionDeleteCoworkerGroup,
  type CoworkerGroup,
  type CoworkerSummary,
  type CreateWorkroomResponse,
  type DeleteCoworkerGroupResponse,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type VaultKeyManager,
  type WorkroomMember,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import {
  CoworkersModalsHost,
  type CoworkerTransferModalState,
} from "../components/coworkers/CoworkersModalsHost.js";
import { getWritableTargetMachines } from "../components/coworkers/coworkerTransfer.js";
import { RoomFeedPanel } from "../components/coworkers/RoomFeedPanel.js";
import { TeamRosterPanel } from "../components/coworkers/TeamRosterPanel.js";
import { WorkroomMemberView } from "../components/coworkers/WorkroomMemberView.js";
import { WorkroomRightRail } from "../components/coworkers/WorkroomRightRail.js";
import { WorkroomStageHeader } from "../components/coworkers/WorkroomStageHeader.js";
import { WorkroomsListRail } from "../components/coworkers/WorkroomsListRail.js";
import { getRightRailToggleIndicator } from "../components/coworkers/coworkersRailLayout.js";
import { MobileTopBar } from "../components/mobile/MobileTopBar.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../components/mobile/MobileBackStackContext.js";
import { useIsCompactMobile, useIsMobile } from "../components/mobile/useIsMobile.js";
import {
  getWorkroomPrimaryWorkspace,
  type CoworkersSubView,
  type WorkroomCenterPerspective,
} from "../components/coworkers/coworkersState.js";
import {
  coworkerCompositeKey,
  dispatchSignedCoworkerAction,
} from "../components/coworkers/coworkerUtils.js";
import { useCoworkersActions } from "../components/coworkers/useCoworkersActions.js";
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
  getWorkroomPrimaryWorkspace,
  markRoomMessageSeen,
  mergeWorkroomInList,
  resolveEffectiveWorkspacePath,
  type CoworkersSubView,
  type HistoricalMemberSessionOption,
  type WorkroomCenterPerspective,
} from "../components/coworkers/coworkersState.js";

export {
  COWORKERS_MEDIUM_MIN_WIDTH,
  COWORKERS_WIDE_MIN_WIDTH,
  DEFAULT_COWORKERS_RAIL_PREFS,
  LEFT_RAIL_COLLAPSED_STORAGE_KEY,
  RIGHT_RAIL_COLLAPSED_STORAGE_KEY,
  getRightRailToggleIndicator,
  getWorkroomMiniLabel,
  getWorkroomMiniStatusDotClass,
  loadCoworkersRailPrefs,
  resolveCoworkersRailLayout,
  saveCoworkersRailPref,
  type CoworkersContainerTier,
  type CoworkersLeftRailMode,
  type CoworkersRailLayout,
  type CoworkersRailPrefs,
  type CoworkersRightRailMode,
  type RightRailStatusTone,
  type RightRailToggleIndicator,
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
  vault: VaultKeyManager;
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
  // Optional initial state props for deterministic SSR / unit tests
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

  const [profileReloadTrigger, setProfileReloadTrigger] = useState(0);
  const [transferModal, setTransferModal] = useState<CoworkerTransferModalState | null>(null);

  const [completedDraftToast, setCompletedDraftToast] = useState<CoworkerSummary | null>(null);

  useEffect(() => {
    if (!completedDraftToast) return;
    const timer = window.setTimeout(() => setCompletedDraftToast(null), 10000);
    return () => window.clearTimeout(timer);
  }, [completedDraftToast]);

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
    handleMessagePosted,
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
    () =>
      coworkers.reduce(
        (sum, c) => sum + (c.pending_memory_candidates ?? 0),
        0
      ),
    [coworkers]
  );

  const [subView, setSubView] = useState<CoworkersSubView>(initialSubView);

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

  const [perspective, setPerspective] = useState<WorkroomCenterPerspective>(initialPerspective);
  const [inspectedMemberId, setInspectedMemberId] = useState<string | null>(
    initialInspectedMemberId
  );

  const [selectedRosterKey, setSelectedRosterKey] = useState<string | null>(null);
  const [selectedRosterInitialDoc, setSelectedRosterInitialDoc] = useState<
    "soul" | "memory" | "skills" | "setup"
  >("soul");
  useEffect(() => {
    if (!selectedRosterKey) {
      setSelectedRosterInitialDoc("soul");
    }
  }, [selectedRosterKey]);
  const [showNewWorkroomModal, setShowNewWorkroomModal] = useState(false);
  const [newWorkroomInitialMemberIds, setNewWorkroomInitialMemberIds] = useState<string[]>([]);
  const [newWorkroomInitialMemberKeys, setNewWorkroomInitialMemberKeys] = useState<string[]>([]);
  const [newWorkroomInitialGroupId, setNewWorkroomInitialGroupId] = useState<string | null>(null);
  const [groupModal, setGroupModal] = useState<{
    open: boolean;
    group: CoworkerGroup | null;
  } | null>(null);
  const [groupSyncModal, setGroupSyncModal] = useState<{
    groupId: string;
    groupName: string;
  } | null>(null);
  const [showOrgModal, setShowOrgModal] = useState(false);
  const [showRecruitModal, setShowRecruitModal] = useState(false);
  const [recruitDefaultScopeRoot, setRecruitDefaultScopeRoot] = useState("");
  const [scheduleModal, setScheduleModal] = useState<{
    open: boolean;
    schedule: WorkroomSchedule | null;
  } | null>(null);
  const [schedulesFocusSeq, setSchedulesFocusSeq] = useState(0);

  // Close room-scoped modals cleanly whenever machine or selected workroom changes.
  useEffect(() => {
    setScheduleModal(null);
    setGroupSyncModal(null);
    setShowOrgModal(false);
  }, [activeMachineId, selectedWorkroomId]);

  useEffect(() => {
    setGroupModal(null);
    setMobileInRoom(false);
  }, [activeMachineId]);

  useEffect(() => {
    if (workrooms.length === 0) {
      setMobileInRoom(false);
    }
  }, [workrooms.length]);

  // M13: Fetch starter templates lazily on first Recruit modal open (RAM-cached per machine).
  useEffect(() => {
    if (showRecruitModal) {
      void loadTemplatesOnDemand();
    }
  }, [showRecruitModal, loadTemplatesOnDemand]);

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
  const showMobileWorkroomsListOnly =
    isMobile && subView === "workrooms" && !mobileInRoom;

  const isRightRailVisible =
    Boolean(selectedWorkroom) &&
    (railLayout.rightToggleUsesDrawer
      ? mobileRightOpen
      : railLayout.rightRailMode === "expanded");

  const onMobileImmersiveChangeRef = useRef(onMobileImmersiveChange);
  onMobileImmersiveChangeRef.current = onMobileImmersiveChange;

  const onActiveWorkspaceChangeRef = useRef(onActiveWorkspaceChange);
  onActiveWorkspaceChangeRef.current = onActiveWorkspaceChange;

  const coworkersContextSnapshot = useMemo<CoworkersContextSnapshot | null>(() => {
    if (!activeMachineId) return null;
    if (subView === "roster") {
      return {
        machineId: activeMachineId,
        subView: "roster",
        roomId: null,
        roomTitle: "",
        mounts: [],
        primaryMountId: null,
      };
    }
    if (!selectedWorkroom) {
      return {
        machineId: activeMachineId,
        subView: "workrooms",
        roomId: null,
        roomTitle: "",
        mounts: [],
        primaryMountId: null,
      };
    }
    const primary = getWorkroomPrimaryWorkspace(selectedWorkroom);
    return {
      machineId: activeMachineId,
      subView: "workrooms",
      roomId: selectedWorkroom.id,
      roomTitle: selectedWorkroom.title,
      mounts: selectedWorkroom.workspaces,
      primaryMountId: primary?.id ?? null,
    };
  }, [activeMachineId, subView, selectedWorkroom]);

  const coworkersContextKey = coworkersContextSnapshot
    ? [
        coworkersContextSnapshot.machineId,
        coworkersContextSnapshot.subView,
        coworkersContextSnapshot.roomId ?? "",
        coworkersContextSnapshot.roomTitle,
        coworkersContextSnapshot.primaryMountId ?? "",
        coworkersContextSnapshot.mounts
          .map(
            (m) =>
              `${m.id}|${m.path}|${m.label}|${m.access}|${m.is_primary ? "1" : "0"}|${
                m.git_worktree?.enabled ? "1" : "0"
              }|${m.git_worktree?.branch ?? ""}|${m.git_worktree?.worktree_path ?? ""}`
          )
          .join(","),
      ].join("::")
    : "";

  const coworkersContextRef = useRef(coworkersContextSnapshot);
  coworkersContextRef.current = coworkersContextSnapshot;

  useEffect(() => {
    if (!isTabVisible) return;
    onActiveWorkspaceChangeRef.current?.(coworkersContextRef.current);
  }, [coworkersContextKey, isTabVisible]);

  useEffect(() => {
    return () => {
      onActiveWorkspaceChangeRef.current?.(null);
    };
  }, []);

  useEffect(() => {
    if (perspective === "member" && selectedWorkroom && selectedWorkroom.members.length === 0) {
      setPerspective("feed");
    }
  }, [perspective, selectedWorkroom]);

  useEffect(() => {
    onMobileImmersiveChange?.(isTabVisible ? isMobileImmersive : false);
  }, [isMobileImmersive, isTabVisible, onMobileImmersiveChange]);

  useEffect(() => {
    return () => {
      onMobileImmersiveChangeRef.current?.(false);
    };
  }, []);

  const selectedRosterCoworker = useMemo(() => {
    if (!selectedRosterKey) return null;
    return coworkers.find((c) => coworkerCompositeKey(c) === selectedRosterKey) ?? null;
  }, [coworkers, selectedRosterKey]);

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

  const handleCloseInlineFileModal = useCallback(
    () => setInlineFileModal(null),
    [setInlineFileModal]
  );
  const handleCloseInlineDiffModal = useCallback(
    () => setInlineDiffModal(null),
    [setInlineDiffModal]
  );
  const handleCloseRosterProfile = useCallback(() => setSelectedRosterKey(null), []);

  useMobileBackLayer({
    id: "coworkers:workroom-feed",
    active: isTabVisible && isWorkroomMobileImmersive,
    priority: MOBILE_BACK_PRIORITY.view,
    onBack: handleExitMobileWorkroom,
  });

  useMobileBackLayer({
    id: "coworkers:member-perspective",
    active: isTabVisible && isMobile && isMemberPerspective,
    priority: MOBILE_BACK_PRIORITY.subview,
    onBack: handleBackToFeed,
  });

  useMobileBackLayer({
    id: "coworkers:right-drawer",
    active: isTabVisible && isMobile && mobileRightOpen && Boolean(selectedWorkroom),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeRightDrawer,
  });

  useMobileBackLayer({
    id: "coworkers:left-drawer",
    active: isTabVisible && isMobile && mobileLeftOpen,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: closeLeftDrawer,
  });

  useMobileBackLayer({
    id: "coworkers:inline-file-modal",
    active: isTabVisible && isMobile && Boolean(inlineFileModal),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseInlineFileModal,
  });

  useMobileBackLayer({
    id: "coworkers:inline-diff-modal",
    active: isTabVisible && isMobile && Boolean(inlineDiffModal),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseInlineDiffModal,
  });

  useMobileBackLayer({
    id: "coworkers:roster-profile-drawer",
    active: isTabVisible && isMobile && Boolean(selectedRosterCoworker),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: handleCloseRosterProfile,
  });

  const handleLoadMoreFeed = useCallback(() => {
    void handleLoadMoreMessages();
  }, [handleLoadMoreMessages]);

  const openNewWorkroomModal = useCallback(() => {
    setNewWorkroomInitialMemberIds([]);
    setNewWorkroomInitialMemberKeys([]);
    setNewWorkroomInitialGroupId(null);
    setShowNewWorkroomModal(true);
    closeLeftDrawer();
  }, [closeLeftDrawer]);

  const handleGroupSaved = useCallback(
    (saved: CoworkerGroup) => {
      setGroups((prev) => {
        const exists = prev.some((g) => g.id === saved.id);
        return exists ? prev.map((g) => (g.id === saved.id ? saved : g)) : [saved, ...prev];
      });
    },
    [setGroups]
  );

  const handleDeleteGroup = useCallback(
    async (group: CoworkerGroup): Promise<{ ok: boolean; error?: string }> => {
      if (!activeMachineId) return { ok: false, error: "No active machine" };
      const res = await dispatchSignedCoworkerAction<DeleteCoworkerGroupResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionDeleteCoworkerGroup,
        payload: { group_id: group.id },
        onRequestUnlock,
      });
      if (res.locked) return { ok: false };
      if (!res.ok) return { ok: false, error: res.error ?? t("groups.errDelete") };
      setGroups((prev) => prev.filter((g) => g.id !== group.id));
      return { ok: true };
    },
    [activeMachineId, client, vault, onRequestUnlock, setGroups, t]
  );

  const handleOpenGroupSync = useCallback((groupId: string, groupName: string) => {
    setGroupSyncModal({ groupId, groupName });
  }, []);

  const handleOpenOrgModal = useCallback(() => {
    setShowOrgModal(true);
  }, []);

  const handleOpenSchedules = useCallback(() => {
    expandRightRail();
    setSchedulesFocusSeq((n) => n + 1);
  }, [expandRightRail]);

  const handleOpenNewSchedule = useCallback(() => {
    setScheduleModal({ open: true, schedule: null });
  }, []);

  const handleEditSchedule = useCallback((schedule: WorkroomSchedule) => {
    setScheduleModal({ open: true, schedule });
  }, []);

  const handleToggleSchedule = useCallback(
    (schedule: WorkroomSchedule, nextEnabled: boolean) =>
      updateWorkroomSchedule({
        room_id: schedule.room_id,
        schedule_id: schedule.id,
        enabled: nextEnabled,
      }),
    [updateWorkroomSchedule]
  );

  const handleRunScheduleNow = useCallback(
    (schedule: WorkroomSchedule) =>
      triggerWorkroomSchedule(schedule.room_id, schedule.id),
    [triggerWorkroomSchedule]
  );

  const handleDeleteSchedule = useCallback(
    (schedule: WorkroomSchedule) =>
      deleteWorkroomSchedule(schedule.room_id, schedule.id),
    [deleteWorkroomSchedule]
  );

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

  const mobileWorkroomSubtitle = useMemo(() => {
    if (!selectedWorkroom) return "";
    const statusText =
      selectedWorkroom.needs_owner_attention && selectedWorkroom.status !== "archived"
        ? t("workrooms.group.needsBoss")
        : selectedWorkroom.status === "paused"
          ? t("workrooms.status.paused")
          : selectedWorkroom.status === "completed"
            ? t("workrooms.status.completed")
            : selectedWorkroom.status === "archived"
              ? t("workrooms.status.archived")
              : t("workrooms.status.active");
    return `${t("rightRail.members", { count: selectedWorkroom.members.length })} · ${statusText}`;
  }, [selectedWorkroom, t]);

  // Empty state: no machines enrolled
  if (machines.length === 0) {
    return (
      <div
        data-testid="coworkers-no-machines"
        className="h-full min-h-0 flex items-center justify-center p-6"
      >
        <div className="max-w-md w-full rounded-2xl border border-line bg-surface p-6 text-center space-y-3">
          <div className="mx-auto h-10 w-10 rounded-xl border border-line bg-elevated flex items-center justify-center">
            <Users className="h-5 w-5 text-accent-text" />
          </div>
          <h1 className="text-base font-semibold text-fg">{t("coworkers.noMachinesTitle")}</h1>
          <p className="text-xs text-fg-muted leading-relaxed">
            {t("coworkers.noMachinesDesc")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootContainerRef}
      data-testid="coworkers-view"
      data-container-tier={railLayout.tier}
      className="relative h-full min-h-0 flex flex-col bg-canvas text-fg overflow-hidden"
    >
      {/* Top Bar */}
      <header
        data-testid="coworkers-top-bar"
        className={`shrink-0 border-b border-line-subtle bg-surface-subtle px-2.5 sm:px-3 py-1.5 flex-nowrap items-center justify-between gap-1.5 ${
          isMobileImmersive
            ? hasMeasuredContainer || isWorkroomMobileImmersive
              ? "hidden"
              : "hidden lg:flex"
            : "flex"
        }`}
      >
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
          {subView === "workrooms" &&
            !showMobileWorkroomsListOnly &&
            (!hasMeasuredContainer || railLayout.showLeftDrawerTrigger) && (
              <button
                type="button"
                onClick={openLeftDrawer}
                aria-label={t("coworkers.openWorkroomsDrawerAria")}
                data-testid="mobile-workrooms-drawer-btn"
                className={`relative ${
                  hasMeasuredContainer ? "inline-flex" : "md:hidden inline-flex"
                } h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-fg-secondary hover:bg-hover transition`}
              >
                <Menu className="h-4 w-4" />
                {needsBossCount > 0 && (
                  <span
                    data-testid="mobile-workrooms-needs-boss-badge"
                    className="absolute -top-1 -right-1 min-w-[14px] h-3.5 rounded-full bg-warning-solid px-1 text-[9px] font-bold text-fg dark:text-canvas flex items-center justify-center tabular-nums"
                  >
                    {needsBossCount > 9 ? "9+" : needsBossCount}
                  </span>
                )}
              </button>
            )}
          <Users className="hidden md:block h-4 w-4 text-accent-text shrink-0" />
          <h1 className="sr-only md:not-sr-only text-sm font-semibold text-fg truncate">
            {t("coworkers.title")}
          </h1>

          {/* Segmented Sub-View Switcher */}
          <div
            role="tablist"
            aria-label={t("coworkers.sectionsAria")}
            className="inline-flex items-center rounded-lg border border-line-subtle bg-canvas p-0.5 min-w-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subView === "workrooms"}
              data-testid="coworkers-tab-workrooms"
              onClick={() => setSubView("workrooms")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium transition ${
                subView === "workrooms"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg-secondary"
              }`}
            >
              <span>{t("coworkers.tab.workrooms")}</span>
              {needsBossCount > 0 && (
                <span
                  data-testid="coworkers-subview-needs-boss-badge"
                  className="tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning"
                >
                  {needsBossCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === "roster"}
              data-testid="coworkers-tab-roster"
              onClick={() => setSubView("roster")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 sm:px-2.5 py-1 text-xs font-medium transition ${
                subView === "roster"
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg-secondary"
              }`}
            >
              <span className="hidden sm:inline">{t("coworkers.tab.roster")}</span>
              <span className="sm:hidden">{t("coworkers.tab.rosterShort")}</span>
              {runningDraftCount > 0 && (
                <span className="inline-flex items-center gap-0.5 tabular-nums rounded-full bg-accent-subtle px-1.5 py-0.25 text-[10px] font-semibold text-accent-text">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  {runningDraftCount}
                </span>
              )}
              {failedDraftCount > 0 && (
                <span
                  data-testid="roster-failed-draft-count"
                  className="tabular-nums rounded-full bg-danger-subtle px-1.5 py-0.25 text-[10px] font-semibold text-danger"
                >
                  {failedDraftCount}
                </span>
              )}
              {untrustedCoworkerCount > 0 && (
                <span className="tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning">
                  {untrustedCoworkerCount}
                </span>
              )}
              {pendingMemoryReviewCount > 0 && (
                <span
                  data-testid="roster-tab-pending-memory-badge"
                  className="inline-flex items-center gap-0.5 tabular-nums rounded-full bg-warning-subtle px-1.5 py-0.25 text-[10px] font-semibold text-warning"
                >
                  <ShieldAlert className="h-2.5 w-2.5" />
                  {pendingMemoryReviewCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="coworkers-refresh-btn"
            onClick={() =>
              void refreshCoworkersView({
                subView,
                selectedWorkroomId,
                loadAll,
                loadWorkroomDetail,
                loadWorkroomSchedules,
              })
            }
            disabled={loading || !isOnline}
            title={t("coworkers.refreshTitle")}
            aria-label={t("coworkers.refreshAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-fg-secondary transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>

          {subView === "workrooms" ? (
            <button
              type="button"
              data-testid="btn-new-workroom"
              onClick={openNewWorkroomModal}
              disabled={writesDisabled}
              className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>
                {isCompactMobile ? t("coworkers.newRoomShort") : t("coworkers.newWorkroom")}
              </span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="btn-recruit-coworker"
              onClick={() => {
                setRecruitDefaultScopeRoot("");
                setShowRecruitModal(true);
              }}
              disabled={writesDisabled}
              className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition"
            >
              <UserPlus className="h-3.5 w-3.5 shrink-0" />
              <span>
                {isCompactMobile ? t("coworkers.recruit") : t("coworkers.recruitCoworker")}
              </span>
            </button>
          )}
        </div>
      </header>

      {/* Machine Status Banners */}
      {!isOnline && activeMachine && (
        <div
          role="status"
          data-testid="coworkers-offline-banner"
          className="shrink-0 flex items-center gap-2 border-b border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t("coworkers.offlineBannerBefore")}
            <strong className="font-semibold">{activeMachine.name}</strong>
            {t("coworkers.offlineBannerAfter")}
          </span>
        </div>
      )}

      {isOnline && isReadOnly && activeMachine && (
        <div
          role="status"
          data-testid="coworkers-readonly-banner"
          className="shrink-0 flex items-center gap-2 border-b border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t("coworkers.readOnlyBannerBefore")}
            <strong className="font-semibold">{activeMachine.name}</strong>
            {t("coworkers.readOnlyBannerAfter")}
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-2 border-b border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError("")}
            className="text-danger hover:opacity-80"
            aria-label={t("coworkers.dismissErrorAria")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {completedDraftToast && (
        <div
          role="status"
          data-testid="coworker-draft-completed-toast"
          className="px-4 py-2 bg-success-subtle border-b border-success-line text-xs text-success flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("coworkers.draftReadyBefore")}
              <strong className="font-semibold">{completedDraftToast.name}</strong>
              {t("coworkers.draftReadyAfter")}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setSubView("roster");
                setSelectedRosterInitialDoc("soul");
                setSelectedRosterKey(coworkerCompositeKey(completedDraftToast));
                setCompletedDraftToast(null);
              }}
              className="rounded-md border border-success-line bg-surface px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-hover transition"
            >
              {t("coworkers.viewProfile")}
            </button>
            <button
              type="button"
              onClick={() => setCompletedDraftToast(null)}
              aria-label={t("coworkers.dismissNotifAria")}
              className="text-success hover:opacity-80"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Content */}
      {subView === "roster" ? (
        <div
          className={
            isCompactMobile
              ? "flex-1 min-h-0 flex flex-col overflow-hidden"
              : "flex-1 min-h-0 overflow-y-auto p-3 sm:p-4"
          }
        >
          <div
            className={
              isCompactMobile
                ? "flex-1 min-h-0 flex flex-col overflow-hidden"
                : "max-w-6xl mx-auto"
            }
          >
            <TeamRosterPanel
              client={client}
              machineId={activeMachineId}
              coworkers={coworkers}
              groups={groups}
              groupsSupported={groupsSupported}
              knownScopes={knownScopes}
              draftJobs={draftJobs}
              loading={loading}
              error={error || undefined}
              selectedCoworkerKey={selectedRosterKey}
              writesDisabled={writesDisabled}
              writableOtherMachines={writableOtherMachines}
              hideHeaderRecruitButton={isCompactMobile}
              onSelectCoworker={(c, opts) => {
                setSelectedRosterInitialDoc(opts?.initialDoc ?? "soul");
                setSelectedRosterKey(coworkerCompositeKey(c));
              }}
              onRecruitClick={(defaultScopeRoot) => {
                setRecruitDefaultScopeRoot(defaultScopeRoot ?? "");
                setShowRecruitModal(true);
              }}
              onCreateGroupClick={() => setGroupModal({ open: true, group: null })}
              onEditGroupClick={(g) => setGroupModal({ open: true, group: g })}
              onDeleteGroup={handleDeleteGroup}
              onStartWorkroomWithGroup={(g) => {
                setNewWorkroomInitialMemberIds([]);
                setNewWorkroomInitialMemberKeys([]);
                setNewWorkroomInitialGroupId(g.id);
                setShowNewWorkroomModal(true);
              }}
              onScanProjectScope={isOnline ? scanProjectScope : undefined}
              onOpenImport={
                activeMachine
                  ? () =>
                      setTransferModal({
                        mode: "import",
                        targetMachine: activeMachine,
                      })
                  : undefined
              }
              onExportCoworkers={isOnline ? handleExportCoworkers : undefined}
              onStartWorkroomWith={(c) => {
                setNewWorkroomInitialMemberIds([c.id]);
                setNewWorkroomInitialMemberKeys([coworkerCompositeKey(c)]);
                setNewWorkroomInitialGroupId(null);
                setShowNewWorkroomModal(true);
              }}
              onCancelDraftJob={(jobId) => void handleCancelDraftJob(jobId)}
              onDismissDraftJob={(jobId) => void handleDismissDraftJob(jobId)}
              onRetryDraftJob={(job) => void handleRetryDraftJob(job)}
            />
          </div>
        </div>
      ) : (
        /* 3-Pane Workrooms Layout */
        <div className="flex-1 min-h-0 flex overflow-hidden relative">
          {/* Desktop / Container-Adaptive Left Rail (expanded w-68, collapsed w-12, or hidden 0px) */}
          {railLayout.leftRailMode !== "hidden" && (
            <aside
              aria-label={t("coworkers.workroomsRailAria")}
              data-testid="workrooms-left-rail"
              className={`${
                hasMeasuredContainer
                  ? "flex"
                  : `hidden ${isMemberImmersive ? "lg:flex" : "md:flex"}`
              } flex-col ${
                railLayout.leftRailMode === "collapsed" ? "w-12" : "w-68"
              } shrink-0 border-r border-line-subtle bg-surface-subtle overflow-hidden`}
            >
              <WorkroomsListRail
                workrooms={workrooms}
                groupedWorkrooms={groupedWorkrooms}
                selectedWorkroomId={selectedWorkroomId}
                writesDisabled={writesDisabled}
                onSelectWorkroom={handleSelectWorkroom}
                onNewWorkroom={openNewWorkroomModal}
                collapsed={railLayout.leftRailMode === "collapsed"}
                onCollapseRail={railLayout.tier === "wide" ? handleCollapseLeftRail : undefined}
                onExpandRail={handleExpandLeftRail}
              />
            </aside>
          )}

          {/* Left Overlay Drawer (medium / narrow containers & mobile) */}
          {mobileLeftOpen && (
            <div className="absolute inset-0 z-40 flex">
              <div
                className="absolute inset-0 bg-overlay/50"
                onClick={closeLeftDrawer}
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
                    onClick={closeLeftDrawer}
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
                    onSelectWorkroom={handleSelectWorkroom}
                    onNewWorkroom={openNewWorkroomModal}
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
                  onSelectWorkroom={handleSelectWorkroom}
                  onNewWorkroom={openNewWorkroomModal}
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
                    onClick={openNewWorkroomModal}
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
                  <>
                    <MobileTopBar
                      testId="mobile-workroom-top-bar"
                      backTestId="mobile-workroom-back-btn"
                      onBack={handleExitMobileWorkroom}
                      backAriaLabel={t("mobile.workroom.backToListAria")}
                      title={selectedWorkroom.title}
                      subtitle={mobileWorkroomSubtitle}
                      rightActions={
                        <>
                          <button
                            type="button"
                            data-testid="workroom-schedules-header-btn"
                            onClick={handleOpenSchedules}
                            aria-label={
                              activeScheduleCount > 0
                                ? t("schedules.headerBtnWithCountAria", {
                                    count: activeScheduleCount,
                                  })
                                : t("schedules.headerBtnAria")
                            }
                            className={`h-8 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                              activeScheduleCount > 0
                                ? "gap-1 px-1.5 border-info-line bg-info-subtle text-info"
                                : "w-8 px-0 border-line bg-surface hover:bg-hover text-fg-secondary"
                            }`}
                          >
                            <Clock className="h-4 w-4 shrink-0" />
                            {activeScheduleCount > 0 && (
                              <span
                                data-testid="workroom-schedules-header-badge"
                                className="tabular-nums text-[10.5px] leading-none font-semibold"
                              >
                                {activeScheduleCount}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            data-testid="toggle-right-rail-btn"
                            onClick={handleToggleRightRail}
                            aria-label={
                              isRightRailVisible
                                ? t("workroom.collapseRightRail")
                                : t("workroom.expandRightRail")
                            }
                            aria-pressed={isRightRailVisible}
                            className={`h-8 inline-flex items-center justify-center rounded-lg border text-[11px] font-medium transition shrink-0 ${
                              isRightRailVisible
                                ? "w-8 px-0 border-accent-line bg-active text-fg"
                                : "gap-1 px-1.5 border-line bg-surface hover:bg-hover text-fg-secondary"
                            }`}
                          >
                            {isRightRailVisible ? (
                              <PanelRightClose className="h-4 w-4 shrink-0" />
                            ) : (
                              <>
                                <PanelRightOpen className="h-4 w-4 shrink-0" />
                                <span
                                  data-testid="toggle-right-rail-member-count"
                                  className="tabular-nums text-[10.5px] leading-none"
                                >
                                  {mobileRightToggleIndicator?.memberCount ??
                                    selectedWorkroom.members.length}
                                </span>
                                {mobileRightToggleIndicator?.statusTone && (
                                  <span
                                    aria-hidden="true"
                                    data-testid={`toggle-right-rail-dot-${mobileRightToggleIndicator.statusTone}`}
                                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                                      mobileRightToggleIndicator.statusTone === "error"
                                        ? "bg-danger-solid"
                                        : mobileRightToggleIndicator.statusTone === "running"
                                          ? "bg-info-solid animate-pulse"
                                          : "bg-warning-solid"
                                    }`}
                                  />
                                )}
                              </>
                            )}
                          </button>
                        </>
                      }
                    />
                    {roomActionErr && (
                      <div
                        role="alert"
                        className="shrink-0 flex items-center justify-between gap-2 border-b border-danger-line bg-danger-subtle px-3 py-1.5 text-xs text-danger"
                      >
                        <span className="truncate">{roomActionErr}</span>
                        <button
                          type="button"
                          onClick={() => setRoomActionErr("")}
                          aria-label={t("coworkers.dismissErrorAria")}
                          className="shrink-0 text-danger hover:opacity-80"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <WorkroomStageHeader
                    client={client}
                    vault={vault}
                    machineId={activeMachineId}
                    workroom={selectedWorkroom}
                    perspective={perspective}
                    inspectedMember={inspectedMember}
                    writesDisabled={writesDisabled}
                    roomActionBusy={roomActionBusy}
                    roomActionErr={roomActionErr}
                    onSelectFeed={() => setPerspective("feed")}
                    onSelectMemberView={() => {
                      if (!inspectedMemberId && selectedWorkroom.members[0]) {
                        setInspectedMemberId(selectedWorkroom.members[0].coworker_id);
                      }
                      setPerspective("member");
                    }}
                    onOpenMobileRightRail={openRightDrawer}
                    activeScheduleCount={activeScheduleCount}
                    onOpenSchedules={handleOpenSchedules}
                    isRightRailVisible={isRightRailVisible}
                    onToggleRightRail={handleToggleRightRail}
                    onRunLifecycleAction={runRoomLifecycleAction}
                    onWorkroomUpdated={handleWorkroomUpdated}
                    onRoomActionErr={setRoomActionErr}
                    onRequestUnlock={onRequestUnlock}
                    hideBarOnMobile={!hasMeasuredContainer && isMemberImmersive}
                    hideBarCompletely={hasMeasuredContainer && isMemberImmersive}
                  />
                )}

                {/* Center Body: Room Feed OR Live Member View */}
                {perspective === "feed" ? (
                  <div
                    className={`flex-1 min-h-0 overflow-hidden ${
                      isWorkroomMobileImmersive ? "p-0" : "p-2 sm:p-3"
                    }`}
                  >
                    {loadingRoom && messages.length === 0 ? (
                      <div className="h-full flex items-center justify-center text-xs text-fg-muted gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>{t("coworkers.loadingFeed")}</span>
                      </div>
                    ) : (
                      <div className="h-full overflow-hidden">
                        <RoomFeedPanel
                          client={client}
                          vault={vault}
                          machineId={activeMachineId}
                          workroom={selectedWorkroom}
                          messages={messages}
                          referencedMessagesById={referencedMessagesById}
                          historyExpanded={historyExpanded}
                          hasMore={hasMoreMessages}
                          loadingMore={loadingMoreMessages}
                          writesDisabled={writesDisabled}
                          isMobileImmersive={isWorkroomMobileImmersive}
                          onLoadMore={handleLoadMoreFeed}
                          onCollapseHistory={handleCollapseHistory}
                          onMessagePosted={handleMessagePosted}
                          onWorkroomUpdated={handleWorkroomUpdated}
                          onOpenGroupSync={handleOpenGroupSync}
                          onOpenFileLink={handleOpenFeedFileLink}
                          onRequestUnlock={onRequestUnlock}
                        />
                      </div>
                    )}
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
                    onBackToFeed={() => setPerspective("feed")}
                    onSelectMemberId={setInspectedMemberId}
                    onRunLifecycleAction={runRoomLifecycleAction}
                    onMessagePosted={handleMessagePosted}
                    onReloadWorkroom={() => {
                      if (selectedWorkroomId) {
                        void loadWorkroomDetail(selectedWorkroomId);
                      }
                    }}
                    onRoomActionErr={setRoomActionErr}
                    onOpenFileLink={handleOpenFeedFileLink}
                    onBrowseWorkspaceMount={handleBrowseWorkspaceMount}
                    onOpenWorkspaceMountDiff={handleOpenWorkspaceMountDiff}
                    onRequestUnlock={onRequestUnlock}
                    onOpenMobileRightRail={openRightDrawer}
                    showRightRailButton={
                      hasMeasuredContainer ? railLayout.isNarrowContainer : undefined
                    }
                  />
                )}
              </>
            )}
          </main>

          {/* Desktop / Container-Adaptive Right Rail (expanded w-76 or hidden 0px) */}
          {selectedWorkroom && railLayout.rightRailMode === "expanded" && (
            <aside
              aria-label={t("coworkers.rightRailAria")}
              data-testid="workrooms-right-rail"
              className={`${
                hasMeasuredContainer ? "flex" : "hidden lg:flex"
              } flex-col w-76 shrink-0 min-h-0 border-l border-line-subtle bg-surface-subtle overflow-y-auto p-2.5`}
            >
              <WorkroomRightRail
                client={client}
                vault={vault}
                machineId={activeMachineId}
                workroom={selectedWorkroom}
                messages={messages}
                availableCoworkers={coworkers}
                groups={groups}
                groupsSupported={groupsSupported}
                onInspectMember={handleInspectMember}
                onWorkroomUpdated={handleWorkroomUpdated}
                onOpenGroupSync={handleOpenGroupSync}
                onOpenOrgModal={handleOpenOrgModal}
                onBrowseWorkspace={handleBrowseWorkspaceMount}
                onOpenWorkspaceDiff={handleOpenWorkspaceMountDiff}
                activeWorkspaceMountId={activeWorkspaceMountId}
                writesDisabled={writesDisabled}
                onRequestUnlock={onRequestUnlock}
                schedules={workroomSchedules}
                loadingSchedules={loadingSchedules}
                schedulesFocusSeq={schedulesFocusSeq}
                onOpenNewSchedule={handleOpenNewSchedule}
                onEditSchedule={handleEditSchedule}
                onToggleSchedule={handleToggleSchedule}
                onRunScheduleNow={handleRunScheduleNow}
                onDeleteSchedule={handleDeleteSchedule}
              />
            </aside>
          )}

          {/* Right Overlay Drawer (medium / narrow containers & mobile) */}
          {mobileRightOpen && selectedWorkroom && (
            <div className="absolute inset-0 z-40 flex justify-end">
              <div
                className="absolute inset-0 bg-overlay/50"
                onClick={closeRightDrawer}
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
                    onClick={closeRightDrawer}
                    aria-label={t("coworkers.closeInfoDrawerAria")}
                    className="p-1 rounded-md text-fg-muted hover:text-fg"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto p-2.5">
                  <WorkroomRightRail
                    client={client}
                    vault={vault}
                    machineId={activeMachineId}
                    workroom={selectedWorkroom}
                    messages={messages}
                    availableCoworkers={coworkers}
                    groups={groups}
                    groupsSupported={groupsSupported}
                    onInspectMember={handleInspectMember}
                    onWorkroomUpdated={handleWorkroomUpdated}
                    onOpenGroupSync={handleOpenGroupSync}
                    onOpenOrgModal={handleOpenOrgModal}
                    onBrowseWorkspace={handleBrowseWorkspaceMount}
                    onOpenWorkspaceDiff={handleOpenWorkspaceMountDiff}
                    writesDisabled={writesDisabled}
                    onRequestUnlock={onRequestUnlock}
                    schedules={workroomSchedules}
                    loadingSchedules={loadingSchedules}
                    schedulesFocusSeq={schedulesFocusSeq}
                    onOpenNewSchedule={handleOpenNewSchedule}
                    onEditSchedule={handleEditSchedule}
                    onToggleSchedule={handleToggleSchedule}
                    onRunScheduleNow={handleRunScheduleNow}
                    onDeleteSchedule={handleDeleteSchedule}
                  />
                </div>
              </aside>
            </div>
          )}
        </div>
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
        selectedRosterInitialDoc={selectedRosterInitialDoc}
        profileReloadTrigger={profileReloadTrigger}
        transferModal={transferModal}
        showNewWorkroomModal={showNewWorkroomModal}
        newWorkroomInitialMemberIds={newWorkroomInitialMemberIds}
        newWorkroomInitialMemberKeys={newWorkroomInitialMemberKeys}
        newWorkroomInitialGroupId={newWorkroomInitialGroupId}
        groupModal={groupModal}
        onCloseGroupModal={() => setGroupModal(null)}
        onGroupSaved={handleGroupSaved}
        groupSyncModal={groupSyncModal}
        onCloseGroupSyncModal={() => setGroupSyncModal(null)}
        showOrgModal={showOrgModal}
        onCloseOrgModal={() => setShowOrgModal(false)}
        onWorkroomUpdated={handleWorkroomUpdated}
        showRecruitModal={showRecruitModal}
        recruitDefaultScopeRoot={recruitDefaultScopeRoot}
        inlineFileModal={inlineFileModal}
        inlineDiffModal={inlineDiffModal}
        fileLinkCandidates={fileLinkCandidates}
        onSelectFileLinkCandidate={handleSelectFileLinkCandidate}
        onCloseFileLinkCandidates={() => setFileLinkCandidates(null)}
        selectedWorkroom={selectedWorkroom}
        scheduleModal={scheduleModal}
        onCloseScheduleModal={() => setScheduleModal(null)}
        onCreateWorkroomSchedule={createWorkroomSchedule}
        onUpdateWorkroomSchedule={updateWorkroomSchedule}
        setCoworkers={setCoworkers}
        setDraftJobs={setDraftJobs}
        setSelectedRosterKey={setSelectedRosterKey}
        setProfileReloadTrigger={setProfileReloadTrigger}
        setTransferModal={setTransferModal}
        setShowNewWorkroomModal={setShowNewWorkroomModal}
        setShowRecruitModal={setShowRecruitModal}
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
