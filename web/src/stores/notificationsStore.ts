import { create } from "zustand";
import type { WireFrame, WorkroomSummary } from "@hydra/protocol";
import type { TaskApprovalToastItem } from "../components/TaskApprovalToast.js";

export interface NotificationRuntimeHandlers {
  pruneTaskMachines?: (validIds: ReadonlySet<string>) => void;
  pruneCoworkerMachines?: (validIds: ReadonlySet<string>) => void;
  syncStreamNeedsYou?: (machineId: string, streamCount: number | undefined) => void;
  scheduleMachineNeedsYouRefresh?: (machineId: string) => void;
  handleLiveTaskNotification?: (frame: WireFrame) => void;
  clearNeedsYouTimers?: () => void;
  resetTasks?: () => void;
  resetCoworkers?: () => void;
  handleTasksNeedsYouCountChange?: (machineId: string, count: number) => void;
  dismissApprovalToast?: (id: string) => void;
  setDesktopTasksVisible?: (visible: boolean) => void;
  handleCoworkersNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
}

export interface NotificationsState {
  tasksNeedsYouByMachine: Record<string, number>;
  approvalToasts: TaskApprovalToastItem[];
  coworkersNeedsBossByMachine: Record<string, number>;
  workroomsByMachine: Record<string, WorkroomSummary[]>;
  workroomsSyncGenByMachine: Record<string, number>;
  handlers: NotificationRuntimeHandlers;

  setTaskState: (
    tasksNeedsYouByMachine: Record<string, number>,
    approvalToasts: TaskApprovalToastItem[]
  ) => void;
  setCoworkerState: (
    coworkersNeedsBossByMachine: Record<string, number>,
    workroomsByMachine: Record<string, WorkroomSummary[]>,
    workroomsSyncGenByMachine: Record<string, number>
  ) => void;
  registerHandlers: (patch: NotificationRuntimeHandlers) => void;
  clearHandlers: (expected: NotificationRuntimeHandlers) => void;
  pruneAllMachines: (validIds: ReadonlySet<string>) => void;
  resetAllNotifications: () => void;
}

export const useNotificationsStore = create<NotificationsState>((set, get) => ({
  tasksNeedsYouByMachine: {},
  approvalToasts: [],
  coworkersNeedsBossByMachine: {},
  workroomsByMachine: {},
  workroomsSyncGenByMachine: {},
  handlers: {},

  setTaskState: (tasksNeedsYouByMachine, approvalToasts) =>
    set({ tasksNeedsYouByMachine, approvalToasts }),

  setCoworkerState: (
    coworkersNeedsBossByMachine,
    workroomsByMachine,
    workroomsSyncGenByMachine
  ) =>
    set({
      coworkersNeedsBossByMachine,
      workroomsByMachine,
      workroomsSyncGenByMachine,
    }),

  registerHandlers: (patch) =>
    set((state) => (state.handlers === patch ? state : { handlers: patch })),

  clearHandlers: (expected) =>
    set((state) => (state.handlers === expected ? { handlers: {} } : state)),

  pruneAllMachines: (validIds) => {
    const { handlers } = get();
    handlers.pruneTaskMachines?.(validIds);
    handlers.pruneCoworkerMachines?.(validIds);
  },

  resetAllNotifications: () => {
    const { handlers } = get();
    handlers.resetTasks?.();
    handlers.resetCoworkers?.();
    set({
      tasksNeedsYouByMachine: {},
      approvalToasts: [],
      coworkersNeedsBossByMachine: {},
      workroomsByMachine: {},
      workroomsSyncGenByMachine: {},
    });
  },
}));
