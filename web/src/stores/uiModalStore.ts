import { create } from "zustand";
import type { SessionSummary } from "@hydra/protocol";
import type { EnrollModalState } from "../components/EnrollMachineModal.js";
import { capturePendingTourHandoffFromLocation } from "../utils/onboardingGuideStorage.js";

export type SettingsSection =
  | "appearance"
  | "notifications"
  | "mobile_tailscale"
  | "machine_skills"
  | "accounts"
  | "system_updates";

export interface PendingWorkroomTarget {
  machineId: string;
  roomId: string;
  seq: number;
}

export interface NewSessionDefaults {
  machineId?: string;
  projectPath?: string;
  agent?: string;
}

export interface UiModalState {
  settingsModalSection: SettingsSection | null;
  settingsModalExplicit: boolean;
  newSessionDefaults: NewSessionDefaults | null;
  createdSessionForDesktop: SessionSummary | null;
  enrollModal: EnrollModalState | null;
  addDeviceModalOpen: boolean;
  addDeviceInitialTab: "discover" | "manual";
  pairThisDeviceModalOpen: boolean;
  bannerErr: string;
  guideOpen: boolean;
  guideDismissedInSession: boolean;
  pendingTourHandoff: boolean;
  externalOpenTasksSeq: number;
  externalOpenTasksMachineId: string | null;
  externalOpenCoworkersSeq: number;
  externalOpenCoworkersMachineId: string | null;
  pendingWorkroomTarget: PendingWorkroomTarget | null;

  setSettingsModal: (section: SettingsSection | null, explicit?: boolean) => void;
  setNewSessionDefaults: (defaults: NewSessionDefaults | null) => void;
  setCreatedSessionForDesktop: (session: SessionSummary | null) => void;
  setEnrollModal: (enroll: EnrollModalState | null) => void;
  setAddDeviceModalOpen: (open: boolean) => void;
  setAddDeviceInitialTab: (tab: "discover" | "manual") => void;
  setPairThisDeviceModalOpen: (open: boolean) => void;
  setBannerErr: (err: string) => void;
  setGuideOpen: (open: boolean) => void;
  setGuideDismissedInSession: (dismissed: boolean) => void;
  setPendingTourHandoff: (pending: boolean) => void;
  bumpExternalOpenTasksSeq: (machineId?: string) => void;
  bumpExternalOpenCoworkersSeq: (machineId?: string) => void;
  requestOpenWorkroom: (machineId: string, roomId: string) => void;
  consumePendingWorkroomTarget: (seq: number) => void;
  prunePendingWorkroomTarget: (validIds: ReadonlySet<string>) => void;
  clearPendingWorkroomTargetForMachine: (machineId: string) => void;
  clearPendingWorkroomTargetIfRoom: (machineId: string, roomId: string) => void;
  clearPendingWorkroomTargetIfOtherMachine: (selectedMachineId: string) => void;
  resetModals: () => void;
}

export const useUiModalStore = create<UiModalState>((set) => ({
  settingsModalSection: null,
  settingsModalExplicit: false,
  newSessionDefaults: null,
  createdSessionForDesktop: null,
  enrollModal: null,
  addDeviceModalOpen: false,
  addDeviceInitialTab: "discover",
  pairThisDeviceModalOpen: false,
  bannerErr: "",
  guideOpen: false,
  guideDismissedInSession: false,
  pendingTourHandoff: capturePendingTourHandoffFromLocation(),
  externalOpenTasksSeq: 0,
  externalOpenTasksMachineId: null,
  externalOpenCoworkersSeq: 0,
  externalOpenCoworkersMachineId: null,
  pendingWorkroomTarget: null,

  setSettingsModal: (settingsModalSection, explicit = false) =>
    set({
      settingsModalSection,
      settingsModalExplicit: settingsModalSection ? explicit : false,
    }),

  setNewSessionDefaults: (newSessionDefaults) => set({ newSessionDefaults }),
  setCreatedSessionForDesktop: (createdSessionForDesktop) => set({ createdSessionForDesktop }),
  setEnrollModal: (enrollModal) => set({ enrollModal }),
  setAddDeviceModalOpen: (addDeviceModalOpen) =>
    set((state) => ({
      addDeviceModalOpen,
      addDeviceInitialTab: addDeviceModalOpen ? state.addDeviceInitialTab : "discover",
    })),
  setAddDeviceInitialTab: (addDeviceInitialTab) => set({ addDeviceInitialTab }),
  setPairThisDeviceModalOpen: (pairThisDeviceModalOpen) => set({ pairThisDeviceModalOpen }),
  setBannerErr: (bannerErr) => set({ bannerErr }),
  setGuideOpen: (guideOpen) => set({ guideOpen }),
  setGuideDismissedInSession: (guideDismissedInSession) => set({ guideDismissedInSession }),
  setPendingTourHandoff: (pendingTourHandoff) => set({ pendingTourHandoff }),

  bumpExternalOpenTasksSeq: (machineId?: string) =>
    set((state) => ({
      externalOpenTasksSeq: state.externalOpenTasksSeq + 1,
      externalOpenTasksMachineId: machineId?.trim() || null,
    })),

  bumpExternalOpenCoworkersSeq: (machineId?: string) =>
    set((state) => ({
      externalOpenCoworkersSeq: state.externalOpenCoworkersSeq + 1,
      externalOpenCoworkersMachineId: machineId?.trim() || null,
    })),

  requestOpenWorkroom: (machineId, roomId) =>
    set((state) => ({
      pendingWorkroomTarget: {
        machineId,
        roomId,
        seq: (state.pendingWorkroomTarget?.seq ?? 0) + 1,
      },
    })),

  consumePendingWorkroomTarget: (seq) =>
    set((state) =>
      state.pendingWorkroomTarget && state.pendingWorkroomTarget.seq === seq
        ? { pendingWorkroomTarget: null }
        : state
    ),

  prunePendingWorkroomTarget: (validIds) =>
    set((state) =>
      state.pendingWorkroomTarget && !validIds.has(state.pendingWorkroomTarget.machineId)
        ? { pendingWorkroomTarget: null }
        : state
    ),

  clearPendingWorkroomTargetForMachine: (machineId) =>
    set((state) =>
      state.pendingWorkroomTarget && state.pendingWorkroomTarget.machineId === machineId
        ? { pendingWorkroomTarget: null }
        : state
    ),

  clearPendingWorkroomTargetIfRoom: (machineId, roomId) =>
    set((state) =>
      state.pendingWorkroomTarget &&
      state.pendingWorkroomTarget.roomId === roomId &&
      (!machineId || state.pendingWorkroomTarget.machineId === machineId)
        ? { pendingWorkroomTarget: null }
        : state
    ),

  clearPendingWorkroomTargetIfOtherMachine: (selectedMachineId) =>
    set((state) =>
      state.pendingWorkroomTarget && state.pendingWorkroomTarget.machineId !== selectedMachineId
        ? { pendingWorkroomTarget: null }
        : state
    ),

  resetModals: () =>
    set({
      settingsModalSection: null,
      settingsModalExplicit: false,
      enrollModal: null,
      addDeviceModalOpen: false,
      addDeviceInitialTab: "discover",
      pairThisDeviceModalOpen: false,
      newSessionDefaults: null,
      createdSessionForDesktop: null,
      externalOpenTasksMachineId: null,
      externalOpenCoworkersMachineId: null,
      pendingWorkroomTarget: null,
      guideOpen: false,
      bannerErr: "",
    }),
}));
