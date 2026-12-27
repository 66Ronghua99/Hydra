import { create } from "zustand";
import type { SessionSummary } from "@hydra/protocol";
import type { EnrollModalState } from "../components/EnrollMachineModal.js";
import { capturePendingTourHandoffFromLocation } from "../utils/onboardingGuideStorage.js";

export type SettingsSection =
  | "appearance"
  | "mobile_tailscale"
  | "machine_skills"
  | "accounts"
  | "system_updates";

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
  bannerErr: string;
  guideOpen: boolean;
  guideDismissedInSession: boolean;
  pendingTourHandoff: boolean;
  externalOpenTasksSeq: number;
  externalOpenCoworkersSeq: number;

  setSettingsModal: (section: SettingsSection | null, explicit?: boolean) => void;
  setNewSessionDefaults: (defaults: NewSessionDefaults | null) => void;
  setCreatedSessionForDesktop: (session: SessionSummary | null) => void;
  setEnrollModal: (enroll: EnrollModalState | null) => void;
  setBannerErr: (err: string) => void;
  setGuideOpen: (open: boolean) => void;
  setGuideDismissedInSession: (dismissed: boolean) => void;
  setPendingTourHandoff: (pending: boolean) => void;
  bumpExternalOpenTasksSeq: () => void;
  bumpExternalOpenCoworkersSeq: () => void;
  resetModals: () => void;
}

export const useUiModalStore = create<UiModalState>((set) => ({
  settingsModalSection: null,
  settingsModalExplicit: false,
  newSessionDefaults: null,
  createdSessionForDesktop: null,
  enrollModal: null,
  bannerErr: "",
  guideOpen: false,
  guideDismissedInSession: false,
  pendingTourHandoff: capturePendingTourHandoffFromLocation(),
  externalOpenTasksSeq: 0,
  externalOpenCoworkersSeq: 0,

  setSettingsModal: (settingsModalSection, explicit = false) =>
    set({
      settingsModalSection,
      settingsModalExplicit: settingsModalSection ? explicit : false,
    }),

  setNewSessionDefaults: (newSessionDefaults) => set({ newSessionDefaults }),
  setCreatedSessionForDesktop: (createdSessionForDesktop) => set({ createdSessionForDesktop }),
  setEnrollModal: (enrollModal) => set({ enrollModal }),
  setBannerErr: (bannerErr) => set({ bannerErr }),
  setGuideOpen: (guideOpen) => set({ guideOpen }),
  setGuideDismissedInSession: (guideDismissedInSession) => set({ guideDismissedInSession }),
  setPendingTourHandoff: (pendingTourHandoff) => set({ pendingTourHandoff }),

  bumpExternalOpenTasksSeq: () =>
    set((state) => ({ externalOpenTasksSeq: state.externalOpenTasksSeq + 1 })),

  bumpExternalOpenCoworkersSeq: () =>
    set((state) => ({ externalOpenCoworkersSeq: state.externalOpenCoworkersSeq + 1 })),

  resetModals: () =>
    set({
      settingsModalSection: null,
      settingsModalExplicit: false,
      enrollModal: null,
      newSessionDefaults: null,
      createdSessionForDesktop: null,
      guideOpen: false,
      bannerErr: "",
    }),
}));
