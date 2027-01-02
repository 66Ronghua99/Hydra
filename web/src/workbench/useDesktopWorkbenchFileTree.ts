import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MachineInfo,
  SessionSummary,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { pathBaseName } from "../utils/pathUtils.js";
import { groupProjectsForMachine, splitProjectsByActivity } from "../views/sorting.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  ResolvedRightFileTreeContext,
  WorkbenchState,
} from "./types.js";
import {
  computeWorkbenchFocusContextKey,
  focusWorkbenchPane,
  resolveCoworkersContextForWorkbench,
  resolveRightFileTreeState,
} from "./workbenchState.js";

export interface UseDesktopWorkbenchFileTreeOptions {
  wb: WorkbenchState;
  setWb: React.Dispatch<React.SetStateAction<WorkbenchState>>;
  machines: MachineInfo[];
  sessions: SessionSummary[];
  focusedTabMachineId: string | null;
  workroomsByMachine?: Record<string, WorkroomSummary[]>;
  rightFileTreeResolvedRef: React.MutableRefObject<ResolvedRightFileTreeContext>;
  openFileInWorkbench: (
    proj: ActiveProjectContext,
    relPath: string,
    target?: "active" | "side" | PaneId,
    range?: { start?: number; end?: number },
    opts?: { initialEditMode?: boolean }
  ) => void;
  attachFileToVisibleSession: (
    machineId: string,
    projectPath: string,
    filePath: string,
    startLine?: number,
    endLine?: number
  ) => void;
  openDiffInWorkbench: (
    proj: ActiveProjectContext,
    target?: "active" | "side" | PaneId
  ) => void;
  findVisibleNativeSessionKey: (machineId: string, projectPath: string) => string | null;
}

export function useDesktopWorkbenchFileTree({
  wb,
  setWb,
  machines,
  sessions,
  focusedTabMachineId,
  workroomsByMachine,
  rightFileTreeResolvedRef,
  openFileInWorkbench,
  attachFileToVisibleSession,
  openDiffInWorkbench,
  findVisibleNativeSessionKey,
}: UseDesktopWorkbenchFileTreeOptions) {
  const [manualProjectCtx, setManualProjectCtx] = useState<ActiveProjectContext | null>(null);
  const [coworkersCtxByTabId, setCoworkersCtxByTabId] = useState<
    Record<string, CoworkersContextSnapshot>
  >({});
  const [selectedMountByRoomId, setSelectedMountByRoomId] = useState<Record<string, string>>({});

  // Prune stale coworkers workspace snapshots for closed tabs or removed machines.
  useEffect(() => {
    const validTabIds = new Set<string>();
    for (const pane of wb.panes) {
      for (const tab of pane.tabs) {
        if (tab.kind === "coworkers") validTabIds.add(tab.id);
      }
    }
    const validMachineIds = new Set(machines.map((m) => m.machine_id));
    setCoworkersCtxByTabId((prev) => {
      let changed = false;
      const next: Record<string, CoworkersContextSnapshot> = {};
      for (const [tabId, snap] of Object.entries(prev)) {
        if (validTabIds.has(tabId) && validMachineIds.has(snap.machineId)) {
          next[tabId] = snap;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [wb.panes, machines]);

  const handleTabActiveWorkspaceChange = useCallback(
    (tabId: string, ctx: CoworkersContextSnapshot | null) => {
      setCoworkersCtxByTabId((prev) => {
        if (!ctx) {
          if (!(tabId in prev)) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        const existing = prev[tabId];
        if (
          existing &&
          existing.machineId === ctx.machineId &&
          existing.subView === ctx.subView &&
          existing.roomId === ctx.roomId &&
          existing.roomTitle === ctx.roomTitle &&
          existing.primaryMountId === ctx.primaryMountId &&
          existing.mounts === ctx.mounts
        ) {
          return prev;
        }
        return { ...prev, [tabId]: ctx };
      });
    },
    []
  );

  const coworkersCtx = useMemo(
    () => resolveCoworkersContextForWorkbench(wb, coworkersCtxByTabId),
    [wb, coworkersCtxByTabId]
  );

  const availableProjects = useMemo<ActiveProjectContext[]>(() => {
    if (!focusedTabMachineId) return [];
    const scopedSessions = sessions.filter((s) => s.machine_id === focusedTabMachineId);
    const groups = groupProjectsForMachine(scopedSessions, focusedTabMachineId, 1);
    const { active } = splitProjectsByActivity(groups);
    const source = active.length > 0 ? active : groups;
    return source.map((g) => ({
      machineId: g.machineId,
      projectId: g.projectId,
      projectName: g.projectName,
      projectPath: g.projectPath,
    }));
  }, [sessions, focusedTabMachineId]);

  const rightFileTreeResolved = useMemo(() => {
    const resolved = resolveRightFileTreeState({
      state: wb,
      coworkersCtx,
      selectedMountByRoomId,
      manualProjectCtx,
    });
    if (
      resolved.project?.roomId &&
      resolved.project.mountAccess !== "ro" &&
      workroomsByMachine?.[resolved.project.machineId]?.some(
        (r) => r.id === resolved.project!.roomId && r.status === "archived"
      )
    ) {
      return {
        ...resolved,
        project: { ...resolved.project, mountAccess: "ro" as const },
      };
    }
    return resolved;
  }, [wb, coworkersCtx, selectedMountByRoomId, manualProjectCtx, workroomsByMachine]);
  rightFileTreeResolvedRef.current = rightFileTreeResolved;

  const rightFileTreeProject = rightFileTreeResolved.project;

  const focusContextKey = useMemo(
    () => computeWorkbenchFocusContextKey(wb, focusedTabMachineId, coworkersCtx),
    [wb, focusedTabMachineId, coworkersCtx]
  );
  const prevFocusContextKeyRef = useRef(focusContextKey);
  useEffect(() => {
    if (prevFocusContextKeyRef.current !== focusContextKey) {
      prevFocusContextKeyRef.current = focusContextKey;
      setManualProjectCtx(null);
    }
  }, [focusContextKey]);

  const handleBrowseWorkspace = useCallback(
    (
      paneId: PaneId,
      {
        machineId,
        roomId,
        mount,
        effectivePath,
      }: {
        machineId: string;
        roomId?: string;
        mount: WorkroomWorkspaceMount;
        effectivePath: string;
      }
    ) => {
      if (roomId) {
        setSelectedMountByRoomId((prev) =>
          prev[roomId] === mount.id ? prev : { ...prev, [roomId]: mount.id }
        );
        setManualProjectCtx(null);
      } else {
        setManualProjectCtx({
          machineId,
          projectPath: effectivePath,
          projectName: mount.label || pathBaseName(effectivePath, "Workspace") || "Workspace",
        });
      }
      setWb((prev) => ({ ...focusWorkbenchPane(prev, paneId), rightSidebarOpen: true }));
    },
    [setWb]
  );

  const handleToggleFilesPanel = useCallback(
    (paneId: PaneId) => {
      setManualProjectCtx(null);
      setWb((prev) => ({
        ...focusWorkbenchPane(prev, paneId),
        rightSidebarOpen: !prev.rightSidebarOpen,
      }));
    },
    [setWb]
  );

  const handleSelectWorkroomMount = useCallback((roomId: string, mountId: string) => {
    setSelectedMountByRoomId((prev) =>
      prev[roomId] === mountId ? prev : { ...prev, [roomId]: mountId }
    );
    setManualProjectCtx(null);
  }, []);

  const handleSelectRightTreeProject = useCallback(
    (proj: ActiveProjectContext) => {
      const autoProject = rightFileTreeResolvedRef.current.autoProject;
      if (
        autoProject &&
        autoProject.machineId === proj.machineId &&
        autoProject.projectPath === proj.projectPath
      ) {
        setManualProjectCtx(null);
        return;
      }
      setManualProjectCtx(proj);
    },
    [rightFileTreeResolvedRef]
  );

  const handleReturnToAuto = useCallback(() => setManualProjectCtx(null), []);

  const handleOpenRightTreeFile = useCallback(
    (filePath: string, target: "active" | "side", opts?: { initialEditMode?: boolean }) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (proj) openFileInWorkbench(proj, filePath, target, undefined, opts);
    },
    [openFileInWorkbench, rightFileTreeResolvedRef]
  );

  const handleAttachRightTreeFile = useCallback(
    (filePath: string) => {
      const proj = rightFileTreeResolvedRef.current.project;
      if (proj) attachFileToVisibleSession(proj.machineId, proj.projectPath, filePath);
    },
    [attachFileToVisibleSession, rightFileTreeResolvedRef]
  );

  const handleOpenRightTreeDiff = useCallback(() => {
    const proj = rightFileTreeResolvedRef.current.project;
    if (proj) openDiffInWorkbench(proj, "side");
  }, [openDiffInWorkbench, rightFileTreeResolvedRef]);

  const canAttachRightTreeFile = Boolean(
    rightFileTreeProject &&
      findVisibleNativeSessionKey(rightFileTreeProject.machineId, rightFileTreeProject.projectPath)
  );
  const activeCoworkersMountId =
    wb.rightSidebarOpen && rightFileTreeResolved.source === "workroom"
      ? (rightFileTreeResolved.activeWorkroom?.selectedMountId ?? null)
      : null;
  const activeCoworkersMachineId =
    wb.rightSidebarOpen && rightFileTreeResolved.source === "workroom"
      ? (rightFileTreeResolved.activeWorkroom?.machineId ?? null)
      : null;

  return {
    availableProjects,
    rightFileTreeResolved,
    canAttachRightTreeFile,
    activeCoworkersMountId,
    activeCoworkersMachineId,
    handleTabActiveWorkspaceChange,
    handleBrowseWorkspace,
    handleToggleFilesPanel,
    handleSelectWorkroomMount,
    handleSelectRightTreeProject,
    handleReturnToAuto,
    handleOpenRightTreeFile,
    handleAttachRightTreeFile,
    handleOpenRightTreeDiff,
  };
}
