import React, { useCallback, useMemo, useRef } from "react";
import {
  FileCode2,
  FileText,
  Folder,
  GitCompare,
  Inbox as InboxIcon,
  Users,
  Workflow,
} from "lucide-react";
import type {
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { AgentIcon, StatusDot } from "./AgentBadge.js";
import { FileViewerContent } from "./FileViewerContent.js";
import { GitDiffContent } from "./GitDiffContent.js";
import type { SettingsSection } from "./SettingsModal.js";
import { useTranslation } from "../i18n/index.js";
import { InboxView } from "../views/InboxView.js";
import { pathBaseName } from "../utils/pathUtils.js";
import {
  isExternalFileTab,
  resolveWorkbenchFileLinkTarget,
} from "../workbench/workbenchState.js";
import { ProjectDetailView } from "../views/ProjectDetailView.js";
import { SessionChatView, type ExternalFileAttachmentRequest } from "../views/SessionChatView.js";

const LazyCoworkersView = React.lazy(() =>
  import("../views/CoworkersView.js").then((m) => ({ default: m.CoworkersView }))
);
const LazyTasksView = React.lazy(() =>
  import("../views/TasksView.js").then((m) => ({ default: m.TasksView }))
);
import { sessionCompositeKey } from "../views/sorting.js";
import { projectExpandKey } from "../views/workspaceState.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  WorkbenchTab,
} from "../workbench/types.js";

export function renderWorkbenchTabIcon(
  tab: WorkbenchTab,
  sessions: SessionSummary[]
): React.ReactNode {
  switch (tab.kind) {
    case "inbox":
      return <InboxIcon className="h-3.5 w-3.5 text-fg-muted shrink-0" />;
    case "tasks":
      return <Workflow className="h-3.5 w-3.5 text-accent-text shrink-0" />;
    case "coworkers":
      return <Users className="h-3.5 w-3.5 text-accent-text shrink-0" />;
    case "project":
      return <Folder className="h-3.5 w-3.5 text-fg-muted shrink-0" />;
    case "session": {
      const live = sessions.find(
        (s) =>
          s.machine_id === tab.machineId &&
          s.agent_type === tab.agentType &&
          s.session_id === tab.sessionId
      );
      return (
        <span className="inline-flex items-center gap-1.5 shrink-0">
          {live && <StatusDot session={live} />}
          <AgentIcon agent={tab.agentType} size="sm" />
        </span>
      );
    }
    case "file":
      return tab.filePath.toLowerCase().endsWith(".md") ? (
        <FileText className="h-3.5 w-3.5 text-accent-text shrink-0" />
      ) : (
        <FileCode2 className="h-3.5 w-3.5 text-fg-muted shrink-0" />
      );
    case "diff":
      return <GitCompare className="h-3.5 w-3.5 text-success shrink-0" />;
  }
}

export interface WorkbenchTabContentProps {
  paneId: PaneId;
  tab: WorkbenchTab;
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  sessions: SessionSummary[];
  machineSessions: SessionSummary[];
  pinnedSessions: SessionSummary[];
  fallbackSessions: Record<string, SessionSummary>;
  activeMachineId: string | null;
  activeSessionKey: string | null;
  activeWorkspaceMountId: string | null;
  projectFilters: Record<string, { agentFilter: string; showAutomated: boolean }>;
  pendingChatFile: (ExternalFileAttachmentRequest & { sessionKey: string }) | null;
  skillsNeedsUpdate: boolean;
  syncGeneration: number;
  onOpenSession: (s: SessionSummary, target?: "active" | "side" | PaneId) => void;
  onCloseTab: (paneId: PaneId, tabId: string) => void;
  onTogglePin: (s: SessionSummary) => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onRequestUnlock: () => void;
  onSessionChanged: () => void;
  onSessionRebound?: (oldSessionKey: string, nextSummary: SessionSummary) => void;
  onSessionRenamed: (renamedKey: string, nextTitle: string, summary?: SessionSummary) => void;
  onOpenNewSession: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
  onTasksNeedsYouCountChange: (machineId: string, count: number) => void;
  onCoworkersNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  workroomsByMachine?: Record<string, WorkroomSummary[]>;
  workroomsSyncGenByMachine?: Record<string, number>;
  fetchWorkroomsShared?: (machineId: string) => Promise<WorkroomSummary[] | null>;
  onBrowseWorkspace: (
    paneId: PaneId,
    opts: {
      machineId: string;
      roomId?: string;
      mount: WorkroomWorkspaceMount;
      effectivePath: string;
    }
  ) => void;
  onActiveWorkspaceChange: (tabId: string, ctx: CoworkersContextSnapshot | null) => void;
  onOpenFileInWorkbench: (
    proj: ActiveProjectContext,
    relPath: string,
    target?: "active" | "side" | PaneId,
    range?: { start?: number; end?: number },
    opts?: { initialEditMode?: boolean }
  ) => void;
  onOpenDiffInWorkbench: (
    proj: ActiveProjectContext,
    target?: "active" | "side" | PaneId
  ) => void;
  onFileTabDirtyChange?: (tabId: string, dirty: boolean) => void;
  onToggleFilesPanel: (paneId: PaneId) => void;
  onChangeProjectFilter: (
    filterKey: string,
    next: { agentFilter: string; showAutomated: boolean }
  ) => void;
  findVisibleNativeSessionKey: (machineId: string, projectPath: string) => string | null;
  onAttachFileToVisibleSession: (
    machineId: string,
    projectPath: string,
    filePath: string,
    startLine?: number,
    endLine?: number
  ) => void;
  onConsumeExternalFile: (consumedId?: number) => void;
}

function WorkbenchTabContentInner({
  paneId,
  tab,
  client,
  vault,
  machines,
  sessions,
  machineSessions,
  pinnedSessions,
  fallbackSessions,
  activeMachineId,
  activeSessionKey,
  activeWorkspaceMountId,
  projectFilters,
  pendingChatFile,
  skillsNeedsUpdate,
  syncGeneration,
  onOpenSession,
  onCloseTab,
  onTogglePin,
  onDismissError,
  onRequestUnlock,
  onSessionChanged,
  onSessionRebound,
  onSessionRenamed,
  onOpenNewSession,
  onOpenSettings,
  onTasksNeedsYouCountChange,
  onCoworkersNeedsBossCountChange,
  workroomsByMachine,
  workroomsSyncGenByMachine,
  fetchWorkroomsShared,
  onBrowseWorkspace,
  onActiveWorkspaceChange,
  onOpenFileInWorkbench,
  onOpenDiffInWorkbench,
  onFileTabDirtyChange,
  onToggleFilesPanel,
  onChangeProjectFilter,
  findVisibleNativeSessionKey,
  onAttachFileToVisibleSession,
  onConsumeExternalFile,
}: WorkbenchTabContentProps) {
  const { t } = useTranslation();

  // Keep latest prop refs so memoized child views (`CoworkersView`, `SessionChatView`, etc.)
  // receive referentially stable callbacks across parent focus/sash/tab renders.
  const latestRef = useRef({
    paneId,
    tab,
    activeMachineId,
    sessions,
    projectFilters,
    onOpenSession,
    onCloseTab,
    onOpenNewSession,
    onOpenSettings,
    onTasksNeedsYouCountChange,
    onBrowseWorkspace,
    onActiveWorkspaceChange,
    onOpenFileInWorkbench,
    onOpenDiffInWorkbench,
    onToggleFilesPanel,
    onChangeProjectFilter,
    onAttachFileToVisibleSession,
  });
  latestRef.current = {
    paneId,
    tab,
    activeMachineId,
    sessions,
    projectFilters,
    onOpenSession,
    onCloseTab,
    onOpenNewSession,
    onOpenSettings,
    onTasksNeedsYouCountChange,
    onBrowseWorkspace,
    onActiveWorkspaceChange,
    onOpenFileInWorkbench,
    onOpenDiffInWorkbench,
    onToggleFilesPanel,
    onChangeProjectFilter,
    onAttachFileToVisibleSession,
  };

  const handleTabTasksNeedsYouCountChange = useCallback((count: number) => {
    const curTab = latestRef.current.tab;
    const targetMachineId =
      curTab.kind === "tasks" ? (curTab.machineId ?? latestRef.current.activeMachineId) : null;
    if (targetMachineId) {
      latestRef.current.onTasksNeedsYouCountChange(targetMachineId, count);
    }
  }, []);

  const handleTabActiveWorkspaceChange = useCallback((ctx: CoworkersContextSnapshot | null) => {
    latestRef.current.onActiveWorkspaceChange(latestRef.current.tab.id, ctx);
  }, []);

  const inboxMachineId =
    tab.kind === "inbox" ? (tab.machineId ?? activeMachineId) : null;
  const scopedInboxSessions = useMemo(() => {
    if (tab.kind !== "inbox") return machineSessions;
    if (!inboxMachineId) return [];
    return sessions.filter((s) => s.machine_id === inboxMachineId);
  }, [tab.kind, inboxMachineId, sessions, machineSessions]);

  const handleOpenSessionInPane = useCallback((s: SessionSummary) => {
    latestRef.current.onOpenSession(s, latestRef.current.paneId);
  }, []);

  const handleCloseCurrentTab = useCallback(() => {
    latestRef.current.onCloseTab(latestRef.current.paneId, latestRef.current.tab.id);
  }, []);

  const handleOpenMachineSkillsSettings = useCallback(() => {
    latestRef.current.onOpenSettings?.("machine_skills");
  }, []);

  const handleOpenBotSession = useCallback(
    (opts: {
      machineId: string;
      agentType: string;
      sessionId: string;
      projectPath: string;
      title: string;
      status?: SessionSummary["status"];
    }) => {
      const sKey = `${opts.machineId}:${opts.agentType}:${opts.sessionId}`;
      const existing = latestRef.current.sessions.find((s) => sessionCompositeKey(s) === sKey);
      const target: SessionSummary = existing ?? {
        machine_id: opts.machineId,
        agent_type: opts.agentType,
        project_id: opts.projectPath || "bot-task",
        project_name: pathBaseName(opts.projectPath, "Bot Task") || "Bot Task",
        project_path: opts.projectPath,
        is_git_repo: true,
        session_id: opts.sessionId,
        title: opts.title,
        status: opts.status ?? "idle",
        control_mode: "managed",
        is_automated: true,
        is_bot: true,
        last_content_seq: 0,
        last_read_seq: 0,
        has_unread: false,
        watched: false,
        last_completed_at: Math.floor(Date.now() / 1000),
      };
      latestRef.current.onOpenSession(target, "side");
    },
    []
  );

  const handleCoworkersBrowseWorkspace = useCallback(
    (opts: {
      machineId: string;
      roomId?: string;
      mount: WorkroomWorkspaceMount;
      effectivePath: string;
    }) => {
      latestRef.current.onBrowseWorkspace(latestRef.current.paneId, opts);
    },
    []
  );

  const handleCoworkersOpenWorkspaceDiff = useCallback(
    ({
      machineId,
      mount,
      effectivePath,
    }: {
      machineId: string;
      mount: WorkroomWorkspaceMount;
      effectivePath: string;
    }) => {
      latestRef.current.onOpenDiffInWorkbench(
        {
          machineId,
          projectPath: effectivePath,
          projectName:
            mount.label || pathBaseName(effectivePath, "Workspace") || "Workspace",
        },
        "side"
      );
    },
    []
  );

  const handleCoworkersOpenFileLink = useCallback(
    ({
      machineId,
      projectPath,
      projectName,
      link,
    }: {
      machineId: string;
      projectPath: string;
      projectName: string;
      link: ParsedFileLink;
    }) => {
      latestRef.current.onOpenFileInWorkbench(
        { machineId, projectPath, projectName },
        link.path,
        "side",
        { start: link.startLine, end: link.endLine }
      );
    },
    []
  );

  const handleToggleCurrentFilesPanel = useCallback(() => {
    latestRef.current.onToggleFilesPanel(latestRef.current.paneId);
  }, []);

  const handleOpenNewSessionStable = useCallback(
    (opts?: { machineId?: string; projectPath?: string; agent?: string }) => {
      latestRef.current.onOpenNewSession(opts);
    },
    []
  );

  const sessionLiveRef = useRef<SessionSummary | null>(null);
  const handleSessionOpenFileLinkTab = useCallback((link: ParsedFileLink) => {
    const live = sessionLiveRef.current;
    if (!live) return;
    const { proj, relPath } = resolveWorkbenchFileLinkTarget(
      {
        machineId: live.machine_id,
        projectId: live.project_id,
        projectName: live.project_name || live.project_id,
        projectPath: live.project_path,
      },
      link
    );
    latestRef.current.onOpenFileInWorkbench(proj, relPath, "side", {
      start: link.startLine,
      end: link.endLine,
    });
  }, []);

  const handleSessionOpenDiffTab = useCallback(() => {
    const live = sessionLiveRef.current;
    if (!live) return;
    latestRef.current.onOpenDiffInWorkbench(
      {
        machineId: live.machine_id,
        projectId: live.project_id,
        projectName: live.project_name || live.project_id,
        projectPath: live.project_path,
      },
      "side"
    );
  }, []);

  const handleFileOpenLink = useCallback((link: ParsedFileLink) => {
    const curTab = latestRef.current.tab;
    if (curTab.kind !== "file") return;
    const { proj, relPath } = resolveWorkbenchFileLinkTarget(
      {
        machineId: curTab.machineId,
        projectName: curTab.projectName,
        projectPath: curTab.projectPath,
      },
      link
    );
    latestRef.current.onOpenFileInWorkbench(proj, relPath, latestRef.current.paneId, {
      start: link.startLine,
      end: link.endLine,
    });
  }, []);

  const handleFileAttachToChat = useCallback(
    (fp: string, sLine?: number, eLine?: number) => {
      const curTab = latestRef.current.tab;
      if (curTab.kind !== "file") return;
      latestRef.current.onAttachFileToVisibleSession(
        curTab.machineId,
        curTab.projectPath,
        fp,
        sLine,
        eLine
      );
    },
    []
  );

  const handleFileTabDirtyChange = useCallback(
    (dirty: boolean) => {
      onFileTabDirtyChange?.(latestRef.current.tab.id, dirty);
    },
    [onFileTabDirtyChange]
  );

  switch (tab.kind) {
    case "inbox":
      return (
        <div
          className="h-full overflow-y-auto"
          data-testid="workbench-inbox-pane"
          data-machine-id={inboxMachineId ?? undefined}
        >
          <InboxView
            machines={machines}
            sessions={scopedInboxSessions}
            activeSessionKey={activeSessionKey}
            onSelectSession={handleOpenSessionInPane}
            onTogglePin={onTogglePin}
            onDismissError={onDismissError}
          />
        </div>
      );

    case "tasks": {
      const tasksMachineId = tab.machineId ?? activeMachineId;
      return (
        <React.Suspense
          fallback={
            <div className="h-full flex items-center justify-center text-xs text-fg-muted">
              {t("common.loading")}
            </div>
          }
        >
          <LazyTasksView
            key={tasksMachineId ?? "none"}
            client={client}
            vault={vault}
            machines={machines}
            selectedMachineId={tasksMachineId}
            syncGeneration={syncGeneration}
            onRequestUnlock={onRequestUnlock}
            onNeedsYouCountChange={handleTabTasksNeedsYouCountChange}
            onOpenMachineSettings={onOpenSettings ? handleOpenMachineSkillsSettings : undefined}
            skillsNeedsUpdate={skillsNeedsUpdate}
            onOpenBotSession={handleOpenBotSession}
          />
        </React.Suspense>
      );
    }

    case "coworkers": {
      const coworkersMachineId = tab.machineId ?? activeMachineId;
      return (
        <React.Suspense
          fallback={
            <div className="h-full flex items-center justify-center text-xs text-fg-muted">
              {t("common.loading")}
            </div>
          }
        >
          <LazyCoworkersView
            key={coworkersMachineId ?? "none"}
            client={client}
            vault={vault}
            machines={machines}
            selectedMachineId={coworkersMachineId}
            onRequestUnlock={onRequestUnlock}
            onNeedsBossCountChange={onCoworkersNeedsBossCountChange}
            syncGeneration={syncGeneration}
            sharedWorkrooms={
              coworkersMachineId ? workroomsByMachine?.[coworkersMachineId] : undefined
            }
            sharedWorkroomsSyncGeneration={
              coworkersMachineId ? workroomsSyncGenByMachine?.[coworkersMachineId] : undefined
            }
            fetchWorkroomsShared={fetchWorkroomsShared}
            onBrowseWorkspace={handleCoworkersBrowseWorkspace}
            onActiveWorkspaceChange={handleTabActiveWorkspaceChange}
            activeWorkspaceMountId={activeWorkspaceMountId}
            onOpenWorkspaceDiff={handleCoworkersOpenWorkspaceDiff}
            onOpenFileLink={handleCoworkersOpenFileLink}
          />
        </React.Suspense>
      );
    }

    case "project": {
      const filterKey = projectExpandKey(tab.machineId, tab.projectId);
      const fState = projectFilters[filterKey] ?? {
        agentFilter: "all",
        showAutomated: false,
      };
      const machineObj = machines.find((m) => m.machine_id === tab.machineId) ?? null;
      return (
        <div className="h-full overflow-y-auto">
          <ProjectDetailView
            machine={machineObj}
            sessions={sessions}
            machineId={tab.machineId}
            projectId={tab.projectId}
            agentFilter={fState.agentFilter}
            showAutomated={fState.showAutomated}
            activeSessionKey={activeSessionKey}
            onBack={handleCloseCurrentTab}
            onChangeAgentFilter={(agent) =>
              onChangeProjectFilter(filterKey, { ...fState, agentFilter: agent })
            }
            onToggleShowAutomated={() =>
              onChangeProjectFilter(filterKey, {
                ...fState,
                showAutomated: !fState.showAutomated,
              })
            }
            onSelectSession={handleOpenSessionInPane}
            onTogglePin={onTogglePin}
            onOpenNewSession={handleOpenNewSessionStable}
            onOpenProjectFiles={handleToggleCurrentFilesPanel}
            onOpenProjectDiff={
              tab.projectPath
                ? () =>
                    onOpenDiffInWorkbench(
                      {
                        machineId: tab.machineId,
                        projectId: tab.projectId,
                        projectName: tab.projectName || tab.projectId,
                        projectPath: tab.projectPath,
                      },
                      "side"
                    )
                : undefined
            }
          />
        </div>
      );
    }

    case "session": {
      const sKey = `${tab.machineId}:${tab.agentType}:${tab.sessionId}`;
      const live =
        sessions.find((s) => sessionCompositeKey(s) === sKey) ?? fallbackSessions[sKey];
      sessionLiveRef.current = live ?? null;
      if (!live) {
        return (
          <div className="h-full flex items-center justify-center text-xs text-fg-muted">
            {t("workbench.sessionUnavailable")}
          </div>
        );
      }
      return (
        <SessionChatView
          client={client}
          vault={vault}
          session={live}
          machine={machines.find((m) => m.machine_id === live.machine_id) ?? null}
          pinnedSessions={pinnedSessions}
          embeddedInTab
          onBack={handleCloseCurrentTab}
          onSelectSession={handleOpenSessionInPane}
          onTogglePin={onTogglePin}
          onDismissError={onDismissError}
          onRequestUnlock={onRequestUnlock}
          onSessionChanged={onSessionChanged}
          onSessionRebound={onSessionRebound}
          syncGeneration={syncGeneration}
          onOpenFileLinkTab={handleSessionOpenFileLinkTab}
          onOpenFilesPanel={handleToggleCurrentFilesPanel}
          onOpenDiffTab={handleSessionOpenDiffTab}
          onOpenNewSession={handleOpenNewSessionStable}
          onSessionRenamed={onSessionRenamed}
          pendingExternalFile={
            pendingChatFile && pendingChatFile.sessionKey === sKey ? pendingChatFile : null
          }
          onConsumeExternalFile={onConsumeExternalFile}
        />
      );
    }

    case "file": {
      const isExternal = isExternalFileTab(tab);
      const canAttachFile =
        !isExternal && Boolean(findVisibleNativeSessionKey(tab.machineId, tab.projectPath));
      const fileMachine =
        machines.find((m) => m.machine_id === tab.machineId) ?? null;
      return (
        <FileViewerContent
          client={client}
          vault={vault}
          machine={fileMachine}
          machineId={tab.machineId}
          projectPath={tab.projectPath}
          filePath={tab.filePath}
          isExternal={isExternal}
          workroomId={tab.workroomId}
          mountAccess={tab.mountAccess}
          highlightStart={tab.highlightStart}
          highlightEnd={tab.highlightEnd}
          initialEditMode={tab.initialEditMode}
          onOpenFileLink={handleFileOpenLink}
          onAttachToChat={canAttachFile ? handleFileAttachToChat : undefined}
          onRequestUnlock={onRequestUnlock}
          onDirtyChange={handleFileTabDirtyChange}
        />
      );
    }

    case "diff":
      return (
        <GitDiffContent
          client={client}
          machineId={tab.machineId}
          projectPath={tab.projectPath}
        />
      );
  }
}

export const WorkbenchTabContent = React.memo(WorkbenchTabContentInner);
