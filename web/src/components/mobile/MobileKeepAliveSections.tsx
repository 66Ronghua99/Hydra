import React from "react";
import type {
  HydraClient,
  MachineInfo,
  SessionSummary,
  WriteSigner,
  WorkroomSummary,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import type { SettingsSection } from "../SettingsModal.js";
import { TabVisibilityContext } from "../../workbench/tabVisibilityContext.js";
import { InboxView } from "../../views/InboxView.js";
import { WorkspaceView } from "../../views/WorkspaceView.js";
import { ProjectDetailView } from "../../views/ProjectDetailView.js";
import { sessionCompositeKey } from "../../views/sorting.js";
import type { MainSection, ReturnTarget, WorkspaceNavState } from "../../views/workspaceState.js";

const LazyCoworkersView = React.lazy(() =>
  import("../../views/CoworkersView.js").then((m) => ({ default: m.CoworkersView }))
);
const LazyTasksView = React.lazy(() =>
  import("../../views/TasksView.js").then((m) => ({ default: m.TasksView }))
);

function botProjectBaseName(rawPath: string): string {
  const trimmed = rawPath.replace(/[/\\]+$/, "");
  if (!trimmed) return "Bot Task";
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  return parts[parts.length - 1] || "Bot Task";
}

export interface MobileKeepAliveSectionsProps {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  activeMachineId: string | null;
  focusedMachine: MachineInfo | null;
  allSessions: SessionSummary[];
  machineSessions: SessionSummary[];
  activeMachineSharedWorkrooms: WorkroomSummary[] | undefined;
  activeMachineSharedWorkroomsSyncGen: number | undefined;
  fetchWorkroomsShared: (machineId: string) => Promise<WorkroomSummary[] | null>;
  nav: WorkspaceNavState;
  syncedActiveSession: SessionSummary | null;
  mountedMobileSections: MainSection[];
  skillsNeedsUpdate: boolean;
  syncGeneration: number;
  onOpenAddMachine: () => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onRequestUnlock: () => void;
  onToggleExpandProject: (machineId: string, projectId: string) => void;
  onOpenProjectHistory: (machineId: string, projectId: string) => void;
  onCloseProject: () => void;
  onChangeAgentFilter: (agent: string) => void;
  onToggleShowAutomated: () => void;
  onSelectSession: (session: SessionSummary, source: ReturnTarget) => void;
  onTogglePin: (session: SessionSummary) => void;
  onDismissError: (session: SessionSummary) => Promise<string | null>;
  onOpenNewSession: (opts?: {
    machineId?: string;
    projectPath?: string;
    agent?: string;
  }) => void;
  onActiveTasksNeedsYouCountChange: (count: number) => void;
  onCoworkersNeedsBossCountChange: (machineId: string, count: number) => void;
  onCoworkersMobileImmersiveChange: (immersive: boolean) => void;
}

export function MobileKeepAliveSections({
  client,
  vault,
  machines,
  activeMachineId,
  focusedMachine,
  allSessions,
  machineSessions,
  activeMachineSharedWorkrooms,
  activeMachineSharedWorkroomsSyncGen,
  fetchWorkroomsShared,
  nav,
  syncedActiveSession,
  mountedMobileSections,
  skillsNeedsUpdate,
  syncGeneration,
  onOpenAddMachine,
  onOpenSettings,
  onRequestUnlock,
  onToggleExpandProject,
  onOpenProjectHistory,
  onCloseProject,
  onChangeAgentFilter,
  onToggleShowAutomated,
  onSelectSession,
  onTogglePin,
  onDismissError,
  onOpenNewSession,
  onActiveTasksNeedsYouCountChange,
  onCoworkersNeedsBossCountChange,
  onCoworkersMobileImmersiveChange,
}: MobileKeepAliveSectionsProps) {
  const { t } = useTranslation();

  return (
    <>
      {mountedMobileSections.includes("inbox") && (
        <div
          aria-hidden={Boolean(syncedActiveSession) || nav.section !== "inbox" || undefined}
          className={
            !syncedActiveSession && nav.section === "inbox"
              ? "flex-1 min-h-0 overflow-y-auto"
              : "hidden"
          }
        >
          <TabVisibilityContext.Provider value={!syncedActiveSession && nav.section === "inbox"}>
            <InboxView
              machines={machines}
              sessions={machineSessions}
              activeSessionKey={nav.activeSessionKey}
              onSelectSession={(s) => onSelectSession(s, "inbox")}
              onTogglePin={onTogglePin}
              onDismissError={onDismissError}
            />
          </TabVisibilityContext.Provider>
        </div>
      )}

      {mountedMobileSections.includes("tasks") && (
        <div
          aria-hidden={Boolean(syncedActiveSession) || nav.section !== "tasks" || undefined}
          className={
            !syncedActiveSession && nav.section === "tasks"
              ? "flex-1 min-h-0 flex flex-col overflow-hidden"
              : "hidden"
          }
        >
          <TabVisibilityContext.Provider value={!syncedActiveSession && nav.section === "tasks"}>
            <React.Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-xs text-fg-muted">
                  {t("common.loading")}
                </div>
              }
            >
              <LazyTasksView
                key={activeMachineId ?? "none"}
                client={client}
                vault={vault}
                machines={machines}
                selectedMachineId={activeMachineId}
                syncGeneration={syncGeneration}
                onRequestUnlock={onRequestUnlock}
                onNeedsYouCountChange={onActiveTasksNeedsYouCountChange}
                onOpenMachineSettings={() => onOpenSettings("machine_skills")}
                skillsNeedsUpdate={skillsNeedsUpdate}
                onOpenBotSession={(opts) => {
                  const sKey = `${opts.machineId}:${opts.agentType}:${opts.sessionId}`;
                  const existing = allSessions.find((s) => sessionCompositeKey(s) === sKey);
                  const target: SessionSummary = existing ?? {
                    machine_id: opts.machineId,
                    agent_type: opts.agentType,
                    project_id: opts.projectPath || "bot-task",
                    project_name: botProjectBaseName(opts.projectPath),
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
                  onSelectSession(target, "tasks");
                }}
              />
            </React.Suspense>
          </TabVisibilityContext.Provider>
        </div>
      )}

      {mountedMobileSections.includes("coworkers") && (
        <div
          aria-hidden={Boolean(syncedActiveSession) || nav.section !== "coworkers" || undefined}
          className={
            !syncedActiveSession && nav.section === "coworkers"
              ? "flex-1 min-h-0 flex flex-col overflow-hidden"
              : "hidden"
          }
        >
          <TabVisibilityContext.Provider
            value={!syncedActiveSession && nav.section === "coworkers"}
          >
            <React.Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-xs text-fg-muted">
                  {t("common.loading")}
                </div>
              }
            >
              <LazyCoworkersView
                key={activeMachineId ?? "none"}
                client={client}
                vault={vault}
                machines={machines}
                selectedMachineId={activeMachineId}
                onRequestUnlock={onRequestUnlock}
                onNeedsBossCountChange={onCoworkersNeedsBossCountChange}
                onMobileImmersiveChange={onCoworkersMobileImmersiveChange}
                syncGeneration={syncGeneration}
                sharedWorkrooms={activeMachineSharedWorkrooms}
                sharedWorkroomsSyncGeneration={activeMachineSharedWorkroomsSyncGen}
                fetchWorkroomsShared={fetchWorkroomsShared}
              />
            </React.Suspense>
          </TabVisibilityContext.Provider>
        </div>
      )}

      {mountedMobileSections.includes("workspace") && (
        <div
          aria-hidden={Boolean(syncedActiveSession) || nav.section !== "workspace" || undefined}
          className={
            !syncedActiveSession && nav.section === "workspace"
              ? "flex-1 min-h-0 flex flex-col overflow-hidden"
              : "hidden"
          }
        >
          <TabVisibilityContext.Provider
            value={!syncedActiveSession && nav.section === "workspace"}
          >
            <div
              aria-hidden={Boolean(nav.focusedProject) || undefined}
              className={nav.focusedProject ? "hidden" : "flex-1 min-h-0 overflow-y-auto"}
            >
              <WorkspaceView
                machines={machines}
                sessions={machineSessions}
                selectedMachineId={activeMachineId}
                expandedProjectIds={nav.expandedProjectIds}
                activeSessionKey={nav.activeSessionKey}
                onToggleExpandProject={onToggleExpandProject}
                onOpenProjectHistory={onOpenProjectHistory}
                onSelectSession={(s) => onSelectSession(s, "workspace")}
                onTogglePin={onTogglePin}
                onOpenAddMachine={onOpenAddMachine}
                onOpenNewSession={onOpenNewSession}
              />
            </div>
            {nav.focusedProject && (
              <div className="flex-1 min-h-0 overflow-y-auto">
                <ProjectDetailView
                  machine={focusedMachine}
                  sessions={allSessions}
                  machineId={nav.focusedProject.machineId}
                  projectId={nav.focusedProject.projectId}
                  agentFilter={nav.agentFilter}
                  showAutomated={nav.showAutomated}
                  activeSessionKey={nav.activeSessionKey}
                  onBack={onCloseProject}
                  onChangeAgentFilter={onChangeAgentFilter}
                  onToggleShowAutomated={onToggleShowAutomated}
                  onSelectSession={(s) => onSelectSession(s, "project")}
                  onTogglePin={onTogglePin}
                  onOpenNewSession={onOpenNewSession}
                />
              </div>
            )}
          </TabVisibilityContext.Provider>
        </div>
      )}
    </>
  );
}
