import React from "react";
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
  VaultKeyManager,
  WorkroomSummary,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { AgentIcon, StatusDot } from "./AgentBadge.js";
import { FileViewerContent } from "./FileViewerContent.js";
import { GitDiffContent } from "./GitDiffContent.js";
import type { SettingsSection } from "./SettingsModal.js";
import { useTranslation } from "../i18n/index.js";
import { CoworkersView } from "../views/CoworkersView.js";
import { InboxView } from "../views/InboxView.js";
import { ProjectDetailView } from "../views/ProjectDetailView.js";
import { SessionChatView, type ExternalFileAttachmentRequest } from "../views/SessionChatView.js";
import { TasksView } from "../views/TasksView.js";
import { sessionCompositeKey } from "../views/sorting.js";
import { projectExpandKey } from "../views/workspaceState.js";
import type {
  ActiveProjectContext,
  CoworkersContextSnapshot,
  PaneId,
  ResolvedRightFileTreeContext,
  WorkbenchPaneState,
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
  pane: WorkbenchPaneState;
  tab: WorkbenchTab;
  client: HydraClient;
  vault: VaultKeyManager;
  machines: MachineInfo[];
  sessions: SessionSummary[];
  machineSessions: SessionSummary[];
  pinnedSessions: SessionSummary[];
  fallbackSessions: Record<string, SessionSummary>;
  activeMachineId: string | null;
  activeSessionKey: string | null;
  rightSidebarOpen: boolean;
  rightFileTreeResolved: ResolvedRightFileTreeContext;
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
  onTasksNeedsYouCountChange: (count: number) => void;
  onCoworkersNeedsBossCountChange?: (
    machineId: string,
    count: number,
    rooms?: ReadonlyArray<WorkroomSummary>
  ) => void;
  onBrowseWorkspace: (
    paneId: PaneId,
    opts: {
      machineId: string;
      roomId?: string;
      mount: WorkroomWorkspaceMount;
      effectivePath: string;
    }
  ) => void;
  onActiveWorkspaceChange: (ctx: CoworkersContextSnapshot | null) => void;
  onOpenFileInWorkbench: (
    proj: ActiveProjectContext,
    relPath: string,
    target?: "active" | "side" | PaneId,
    range?: { start?: number; end?: number }
  ) => void;
  onOpenDiffInWorkbench: (
    proj: ActiveProjectContext,
    target?: "active" | "side" | PaneId
  ) => void;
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
  onConsumeExternalFile: () => void;
}

export function WorkbenchTabContent({
  pane,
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
  rightSidebarOpen,
  rightFileTreeResolved,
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
  onBrowseWorkspace,
  onActiveWorkspaceChange,
  onOpenFileInWorkbench,
  onOpenDiffInWorkbench,
  onToggleFilesPanel,
  onChangeProjectFilter,
  findVisibleNativeSessionKey,
  onAttachFileToVisibleSession,
  onConsumeExternalFile,
}: WorkbenchTabContentProps) {
  const { t } = useTranslation();

  switch (tab.kind) {
    case "inbox":
      return (
        <div className="h-full overflow-y-auto">
          <InboxView
            machines={machines}
            sessions={machineSessions}
            activeSessionKey={activeSessionKey}
            onSelectSession={(s) => onOpenSession(s, pane.id)}
            onTogglePin={onTogglePin}
            onDismissError={onDismissError}
          />
        </div>
      );

    case "tasks":
      return (
        <TasksView
          key={activeMachineId ?? "none"}
          client={client}
          vault={vault}
          machines={machines}
          selectedMachineId={activeMachineId}
          onRequestUnlock={onRequestUnlock}
          onNeedsYouCountChange={onTasksNeedsYouCountChange}
          onOpenMachineSettings={
            onOpenSettings ? () => onOpenSettings("machine_skills") : undefined
          }
          skillsNeedsUpdate={skillsNeedsUpdate}
          onOpenBotSession={(opts) => {
            const sKey = `${opts.machineId}:${opts.agentType}:${opts.sessionId}`;
            const existing = sessions.find((s) => sessionCompositeKey(s) === sKey);
            const target: SessionSummary = existing ?? {
              machine_id: opts.machineId,
              agent_type: opts.agentType,
              project_id: opts.projectPath || "bot-task",
              project_name: opts.projectPath.split("/").filter(Boolean).pop() || "Bot Task",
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
            onOpenSession(target, "side");
          }}
        />
      );

    case "coworkers":
      return (
        <CoworkersView
          key={activeMachineId ?? "none"}
          client={client}
          vault={vault}
          machines={machines}
          selectedMachineId={activeMachineId}
          onRequestUnlock={onRequestUnlock}
          onNeedsBossCountChange={onCoworkersNeedsBossCountChange}
          syncGeneration={syncGeneration}
          onBrowseWorkspace={(opts) => onBrowseWorkspace(pane.id, opts)}
          onActiveWorkspaceChange={onActiveWorkspaceChange}
          activeWorkspaceMountId={
            rightSidebarOpen && rightFileTreeResolved.source === "workroom"
              ? rightFileTreeResolved.activeWorkroom?.selectedMountId ?? null
              : null
          }
          onOpenWorkspaceDiff={({ machineId, mount, effectivePath }) => {
            onOpenDiffInWorkbench(
              {
                machineId,
                projectPath: effectivePath,
                projectName:
                  mount.label ||
                  effectivePath.split("/").filter(Boolean).pop() ||
                  "Workspace",
              },
              "side"
            );
          }}
          onOpenFileLink={({ machineId, projectPath, projectName, link }) => {
            onOpenFileInWorkbench(
              { machineId, projectPath, projectName },
              link.path,
              "side",
              { start: link.startLine, end: link.endLine }
            );
          }}
        />
      );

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
            onBack={() => onCloseTab(pane.id, tab.id)}
            onChangeAgentFilter={(agent) =>
              onChangeProjectFilter(filterKey, { ...fState, agentFilter: agent })
            }
            onToggleShowAutomated={() =>
              onChangeProjectFilter(filterKey, {
                ...fState,
                showAutomated: !fState.showAutomated,
              })
            }
            onSelectSession={(s) => onOpenSession(s, pane.id)}
            onTogglePin={onTogglePin}
            onOpenNewSession={(opts) => onOpenNewSession(opts)}
          />
        </div>
      );
    }

    case "session": {
      const sKey = `${tab.machineId}:${tab.agentType}:${tab.sessionId}`;
      const live =
        sessions.find((s) => sessionCompositeKey(s) === sKey) ?? fallbackSessions[sKey];
      if (!live) {
        return (
          <div className="h-full flex items-center justify-center text-xs text-fg-muted">
            {t("workbench.sessionUnavailable")}
          </div>
        );
      }
      const projCtx: ActiveProjectContext = {
        machineId: live.machine_id,
        projectId: live.project_id,
        projectName: live.project_name || live.project_id,
        projectPath: live.project_path,
      };
      return (
        <SessionChatView
          client={client}
          vault={vault}
          session={live}
          machine={machines.find((m) => m.machine_id === live.machine_id) ?? null}
          pinnedSessions={pinnedSessions}
          embeddedInTab
          onBack={() => onCloseTab(pane.id, tab.id)}
          onSelectSession={(s) => onOpenSession(s, pane.id)}
          onTogglePin={onTogglePin}
          onDismissError={onDismissError}
          onRequestUnlock={onRequestUnlock}
          onSessionChanged={onSessionChanged}
          onSessionRebound={onSessionRebound}
          syncGeneration={syncGeneration}
          onOpenFileLinkTab={(link: ParsedFileLink) =>
            onOpenFileInWorkbench(projCtx, link.path, "side", {
              start: link.startLine,
              end: link.endLine,
            })
          }
          onOpenFilesPanel={() => onToggleFilesPanel(pane.id)}
          onOpenDiffTab={() => onOpenDiffInWorkbench(projCtx, "side")}
          onOpenNewSession={(opts) => onOpenNewSession(opts)}
          onSessionRenamed={onSessionRenamed}
          pendingExternalFile={
            pendingChatFile && pendingChatFile.sessionKey === sKey ? pendingChatFile : null
          }
          onConsumeExternalFile={onConsumeExternalFile}
        />
      );
    }

    case "file": {
      const projCtx: ActiveProjectContext = {
        machineId: tab.machineId,
        projectName: tab.projectName,
        projectPath: tab.projectPath,
      };
      const canAttachFile = Boolean(
        findVisibleNativeSessionKey(tab.machineId, tab.projectPath)
      );
      return (
        <FileViewerContent
          client={client}
          machineId={tab.machineId}
          projectPath={tab.projectPath}
          filePath={tab.filePath}
          highlightStart={tab.highlightStart}
          highlightEnd={tab.highlightEnd}
          onOpenFileLink={(link) =>
            onOpenFileInWorkbench(projCtx, link.path, pane.id, {
              start: link.startLine,
              end: link.endLine,
            })
          }
          onAttachToChat={
            canAttachFile
              ? (fp, sLine, eLine) =>
                  onAttachFileToVisibleSession(tab.machineId, tab.projectPath, fp, sLine, eLine)
              : undefined
          }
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
