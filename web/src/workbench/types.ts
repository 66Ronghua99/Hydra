import type { WorkroomWorkspaceMount } from "@hydra/protocol";

export type PaneId = "primary" | "secondary";

export type WorkbenchTab =
  | {
      id: string;
      kind: "inbox";
      machineId?: string;
      machineName?: string;
      title: string;
    }
  | {
      id: string;
      kind: "tasks";
      machineId?: string;
      machineName?: string;
      title: string;
    }
  | {
      id: string;
      kind: "coworkers";
      machineId?: string;
      machineName?: string;
      title: string;
    }
  | {
      id: string;
      kind: "project";
      machineId: string;
      projectId: string;
      projectName: string;
      projectPath: string;
      title: string;
    }
  | {
      id: string;
      kind: "session";
      machineId: string;
      agentType: string;
      sessionId: string;
      projectId: string;
      projectName: string;
      projectPath: string;
      title: string;
    }
  | {
      id: string;
      kind: "file";
      machineId: string;
      projectPath: string;
      projectName: string;
      filePath: string;
      highlightStart?: number;
      highlightEnd?: number;
      initialEditMode?: boolean;
      workroomId?: string;
      mountAccess?: "rw" | "ro";
      title: string;
    }
  | {
      id: string;
      kind: "diff";
      machineId: string;
      projectPath: string;
      projectName: string;
      title: string;
    };

export interface WorkbenchPaneState {
  id: PaneId;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
}

export interface WorkbenchState {
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
  panes: WorkbenchPaneState[];
  activePaneId: PaneId;
  splitRatio: number; // fraction [0.25, 0.75] for primary pane when split
}

export interface ActiveProjectContext {
  machineId: string;
  projectPath: string;
  projectName: string;
  projectId?: string;
  roomId?: string;
  roomTitle?: string;
  mountId?: string;
  mountAccess?: "rw" | "ro";
  isPrimaryMount?: boolean;
  isIsolatedWorktree?: boolean;
  branch?: string;
  sourcePath?: string;
}

export interface CoworkersContextSnapshot {
  machineId: string;
  subView: "workrooms" | "roster";
  roomId: string | null;
  roomTitle: string;
  mounts: WorkroomWorkspaceMount[];
  primaryMountId: string | null;
}

export type RightFileTreeContextSource = "workroom" | "session" | "tab" | "manual";

export type RightFileTreeEmptyReason =
  | "workroom_no_workspace"
  | "roster_view"
  | "no_focused_project";

export interface ResolvedRightFileTreeContext {
  project: ActiveProjectContext | null;
  source: RightFileTreeContextSource | null;
  autoProject: ActiveProjectContext | null;
  autoSource: Exclude<RightFileTreeContextSource, "manual"> | null;
  activeWorkroom: {
    machineId: string;
    roomId: string;
    roomTitle: string;
    mounts: WorkroomWorkspaceMount[];
    selectedMountId: string | null;
  } | null;
  emptyReason: RightFileTreeEmptyReason | null;
}
