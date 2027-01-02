import { useCallback, useEffect, useState } from "react";
import {
  ActionDeleteCoworkerGroup,
  type CoworkerGroup,
  type DeleteCoworkerGroupResponse,
  type HydraClient,
  type WriteSigner,
  type WorkroomSchedule,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import type { WorkroomSettingsSection } from "./workroomSettingsHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface UseCoworkersModalStateParams {
  client: HydraClient;
  vault: WriteSigner;
  activeMachineId: string;
  selectedWorkroomId: string | null;
  onRequestUnlock: () => void;
  setGroups: React.Dispatch<React.SetStateAction<CoworkerGroup[]>>;
  closeLeftDrawer: () => void;
  closeRightDrawer?: () => void;
  expandRightRail: () => void;
  updateWorkroomSchedule: (req: {
    room_id: string;
    schedule_id: string;
    enabled: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  triggerWorkroomSchedule: (
    roomId: string,
    scheduleId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  deleteWorkroomSchedule: (
    roomId: string,
    scheduleId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  loadTemplatesOnDemand: () => Promise<void>;
  t: TranslateFn;
}

export function useCoworkersModalState({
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
}: UseCoworkersModalStateParams) {
  const [selectedRosterKey, setSelectedRosterKey] = useState<string | null>(null);
  const [selectedRosterInitialDoc, setSelectedRosterInitialDoc] = useState<
    "soul" | "memory" | "skills" | "setup"
  >("soul");
  useEffect(() => {
    if (!selectedRosterKey) setSelectedRosterInitialDoc("soul");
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
  const [settingsModal, setSettingsModal] = useState<{
    open: boolean;
    section: WorkroomSettingsSection;
  } | null>(null);
  const [deleteWorkroomModalOpen, setDeleteWorkroomModalOpen] = useState(false);
  const [showRecruitModal, setShowRecruitModal] = useState(false);
  const [recruitDefaultScopeRoot, setRecruitDefaultScopeRoot] = useState("");
  const [scheduleModal, setScheduleModal] = useState<{
    open: boolean;
    schedule: WorkroomSchedule | null;
  } | null>(null);
  const [schedulesFocusSeq, setSchedulesFocusSeq] = useState(0);

  useEffect(() => {
    setScheduleModal(null);
    setGroupSyncModal(null);
    setShowOrgModal(false);
    setSettingsModal(null);
    setDeleteWorkroomModalOpen(false);
  }, [activeMachineId, selectedWorkroomId]);

  useEffect(() => {
    setGroupModal(null);
  }, [activeMachineId]);

  useEffect(() => {
    if (showRecruitModal) void loadTemplatesOnDemand();
  }, [showRecruitModal, loadTemplatesOnDemand]);

  const handleCloseRosterProfile = useCallback(() => setSelectedRosterKey(null), []);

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
  const handleOpenOrgModal = useCallback(() => setShowOrgModal(true), []);
  const handleOpenSettings = useCallback(
    (section: WorkroomSettingsSection = "general") => {
      closeRightDrawer?.();
      setSettingsModal({ open: true, section });
    },
    [closeRightDrawer]
  );
  const handleCloseSettings = useCallback(() => setSettingsModal(null), []);
  const handleOpenDeleteWorkroom = useCallback(() => {
    closeRightDrawer?.();
    setDeleteWorkroomModalOpen(true);
  }, [closeRightDrawer]);
  const handleCloseDeleteWorkroom = useCallback(() => setDeleteWorkroomModalOpen(false), []);
  const handleOpenSchedules = useCallback(() => {
    expandRightRail();
    setSchedulesFocusSeq((n) => n + 1);
  }, [expandRightRail]);
  const handleOpenNewSchedule = useCallback(
    () => setScheduleModal({ open: true, schedule: null }),
    []
  );
  const handleEditSchedule = useCallback(
    (schedule: WorkroomSchedule) => setScheduleModal({ open: true, schedule }),
    []
  );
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
    (schedule: WorkroomSchedule) => triggerWorkroomSchedule(schedule.room_id, schedule.id),
    [triggerWorkroomSchedule]
  );
  const handleDeleteSchedule = useCallback(
    (schedule: WorkroomSchedule) => deleteWorkroomSchedule(schedule.room_id, schedule.id),
    [deleteWorkroomSchedule]
  );

  return {
    selectedRosterKey,
    setSelectedRosterKey,
    selectedRosterInitialDoc,
    setSelectedRosterInitialDoc,
    showNewWorkroomModal,
    setShowNewWorkroomModal,
    newWorkroomInitialMemberIds,
    setNewWorkroomInitialMemberIds,
    newWorkroomInitialMemberKeys,
    setNewWorkroomInitialMemberKeys,
    newWorkroomInitialGroupId,
    setNewWorkroomInitialGroupId,
    groupModal,
    setGroupModal,
    groupSyncModal,
    setGroupSyncModal,
    showOrgModal,
    setShowOrgModal,
    settingsModal,
    deleteWorkroomModalOpen,
    showRecruitModal,
    setShowRecruitModal,
    recruitDefaultScopeRoot,
    setRecruitDefaultScopeRoot,
    scheduleModal,
    setScheduleModal,
    schedulesFocusSeq,
    handleCloseRosterProfile,
    openNewWorkroomModal,
    handleGroupSaved,
    handleDeleteGroup,
    handleOpenGroupSync,
    handleOpenOrgModal,
    handleOpenSettings,
    handleCloseSettings,
    handleOpenDeleteWorkroom,
    handleCloseDeleteWorkroom,
    handleOpenSchedules,
    handleOpenNewSchedule,
    handleEditSchedule,
    handleToggleSchedule,
    handleRunScheduleNow,
    handleDeleteSchedule,
  };
}
