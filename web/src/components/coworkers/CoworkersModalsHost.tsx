import React from "react";
import type {
  CoworkerDetail,
  CoworkerDraftJob,
  CoworkerGroup,
  CoworkerScopeSummary,
  CoworkerSummary,
  CoworkerTemplate,
  CreateWorkroomResponse,
  CreateWorkroomScheduleRequest,
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  UpdateWorkroomScheduleRequest,
  VaultKeyManager,
  WorkroomSchedule,
  WorkroomSummary,
} from "@hydra/protocol";
import { CoworkerGroupModal } from "./CoworkerGroupModal.js";
import {
  CoworkerProfileDrawer,
  type CoworkerProfileDocTab,
} from "./CoworkerProfileDrawer.js";
import {
  CoworkerTransferModal,
  type CoworkerTransferModalMode,
} from "./CoworkerTransferModal.js";
import {
  buildPortableCoworkerBundle,
  type PortableCoworkerBundle,
} from "./coworkerTransfer.js";
import { NewWorkroomModal } from "./NewWorkroomModal.js";
import { RecruitCoworkerModal } from "./RecruitCoworkerModal.js";
import { WorkroomGroupSyncModal } from "./WorkroomGroupSyncModal.js";
import { WorkroomOrgModal } from "./WorkroomOrgModal.js";
import { WorkroomScheduleModal } from "./WorkroomScheduleModal.js";
import type {
  CoworkersSubView,
  WorkroomCenterPerspective,
} from "./coworkersState.js";
import { coworkerCompositeKey } from "./coworkerUtils.js";
import type {
  InlineDiffModalState,
  InlineFileModalState,
} from "./useCoworkersActions.js";
import { FileViewerModal } from "../FileViewerModal.js";
import {
  FileLinkCandidatesModal,
  type FileLinkCandidatesModalState,
} from "../FileLinkCandidatesModal.js";
import { GitDiffModal } from "../GitDiffModal.js";
import type { FileLinkCandidate } from "../../utils/resolveProjectFileLink.js";
import { upsertDraftJobInList } from "../../hooks/coworkersDataHelpers.js";

export interface CoworkerTransferModalState {
  mode: CoworkerTransferModalMode;
  targetMachine: MachineInfo;
  expectedCoworkerId?: string;
  initialBundle?: PortableCoworkerBundle;
  sourceMachineName?: string;
}

export interface CoworkersModalsHostProps {
  client: HydraClient;
  vault: VaultKeyManager;
  activeMachine: MachineInfo | null;
  activeMachineId: string;
  writesDisabled: boolean;
  writableOtherMachines: MachineInfo[];
  coworkers: CoworkerSummary[];
  groups?: CoworkerGroup[];
  groupsSupported?: boolean;
  knownScopes?: CoworkerScopeSummary[];
  templates: CoworkerTemplate[];
  selectedRosterCoworker: CoworkerSummary | null;
  selectedRosterInitialDoc?: CoworkerProfileDocTab;
  profileReloadTrigger: number;
  transferModal: CoworkerTransferModalState | null;
  showNewWorkroomModal: boolean;
  newWorkroomInitialMemberIds: string[];
  newWorkroomInitialMemberKeys?: string[];
  newWorkroomInitialGroupId?: string | null;
  groupModal?: { open: boolean; group: CoworkerGroup | null } | null;
  onCloseGroupModal?: () => void;
  onGroupSaved?: (group: CoworkerGroup) => void;
  groupSyncModal?: { groupId: string; groupName: string } | null;
  onCloseGroupSyncModal?: () => void;
  showOrgModal?: boolean;
  onCloseOrgModal?: () => void;
  onWorkroomUpdated?: (workroom: WorkroomSummary) => void;
  showRecruitModal: boolean;
  recruitDefaultScopeRoot?: string;
  inlineFileModal: InlineFileModalState | null;
  inlineDiffModal: InlineDiffModalState | null;
  fileLinkCandidates?: FileLinkCandidatesModalState | null;
  onSelectFileLinkCandidate?: (candidate: FileLinkCandidate, link: ParsedFileLink) => void;
  onCloseFileLinkCandidates?: () => void;
  selectedWorkroom?: WorkroomSummary | null;
  scheduleModal?: { open: boolean; schedule: WorkroomSchedule | null } | null;
  onCloseScheduleModal?: () => void;
  onCreateWorkroomSchedule?: (
    req: CreateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  onUpdateWorkroomSchedule?: (
    req: UpdateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  setCoworkers: React.Dispatch<React.SetStateAction<CoworkerSummary[]>>;
  setDraftJobs: React.Dispatch<React.SetStateAction<CoworkerDraftJob[]>>;
  setSelectedRosterKey: React.Dispatch<React.SetStateAction<string | null>>;
  setProfileReloadTrigger: React.Dispatch<React.SetStateAction<number>>;
  setTransferModal: React.Dispatch<React.SetStateAction<CoworkerTransferModalState | null>>;
  setShowNewWorkroomModal: React.Dispatch<React.SetStateAction<boolean>>;
  setShowRecruitModal: React.Dispatch<React.SetStateAction<boolean>>;
  setInlineFileModal: React.Dispatch<React.SetStateAction<InlineFileModalState | null>>;
  setInlineDiffModal: React.Dispatch<React.SetStateAction<InlineDiffModalState | null>>;
  setSubView: React.Dispatch<React.SetStateAction<CoworkersSubView>>;
  setPerspective: React.Dispatch<React.SetStateAction<WorkroomCenterPerspective>>;
  loadAll: () => Promise<void>;
  handleWorkroomCreated: (resp: CreateWorkroomResponse) => void;
  onRequestUnlock: () => void;
}

export function CoworkersModalsHost({
  client,
  vault,
  activeMachine,
  activeMachineId,
  writesDisabled,
  writableOtherMachines,
  coworkers,
  groups = [],
  groupsSupported = true,
  knownScopes = [],
  templates,
  selectedRosterCoworker,
  selectedRosterInitialDoc = "soul",
  profileReloadTrigger,
  transferModal,
  showNewWorkroomModal,
  newWorkroomInitialMemberIds,
  newWorkroomInitialMemberKeys = [],
  newWorkroomInitialGroupId = null,
  groupModal = null,
  onCloseGroupModal,
  onGroupSaved,
  groupSyncModal = null,
  onCloseGroupSyncModal,
  showOrgModal = false,
  onCloseOrgModal,
  onWorkroomUpdated,
  showRecruitModal,
  recruitDefaultScopeRoot = "",
  inlineFileModal,
  inlineDiffModal,
  fileLinkCandidates = null,
  onSelectFileLinkCandidate,
  onCloseFileLinkCandidates,
  selectedWorkroom = null,
  scheduleModal = null,
  onCloseScheduleModal,
  onCreateWorkroomSchedule,
  onUpdateWorkroomSchedule,
  setCoworkers,
  setDraftJobs,
  setSelectedRosterKey,
  setProfileReloadTrigger,
  setTransferModal,
  setShowNewWorkroomModal,
  setShowRecruitModal,
  setInlineFileModal,
  setInlineDiffModal,
  setSubView,
  setPerspective,
  loadAll,
  handleWorkroomCreated,
  onRequestUnlock,
}: CoworkersModalsHostProps) {
  return (
    <>
      {/* Team Roster Profile Drawer */}
      {selectedRosterCoworker && activeMachineId && (
        <CoworkerProfileDrawer
          key={`${activeMachineId}::${coworkerCompositeKey(selectedRosterCoworker)}`}
          client={client}
          vault={vault}
          machineId={activeMachineId}
          coworker={selectedRosterCoworker}
          initialDoc={selectedRosterInitialDoc}
          reloadTrigger={profileReloadTrigger}
          writableOtherMachines={writableOtherMachines}
          onClose={() => setSelectedRosterKey(null)}
          onUpdated={(detail: CoworkerDetail) => {
            setCoworkers((prev) =>
              prev.map((c) =>
                coworkerCompositeKey(c) === coworkerCompositeKey(detail.summary)
                  ? detail.summary
                  : c
              )
            );
          }}
          onSummaryUpdated={(summary: CoworkerSummary) => {
            setCoworkers((prev) =>
              prev.map((c) =>
                coworkerCompositeKey(c) === coworkerCompositeKey(summary)
                  ? summary
                  : c
              )
            );
          }}
          onDeleted={(coworkerId, scopeRoot) => {
            const removedKey = `${scopeRoot || ""}::${coworkerId}`;
            setCoworkers((prev) => prev.filter((c) => coworkerCompositeKey(c) !== removedKey));
            setSelectedRosterKey(null);
          }}
          onTrusted={(summary) => {
            setCoworkers((prev) =>
              prev.map((c) =>
                coworkerCompositeKey(c) === coworkerCompositeKey(summary) ? summary : c
              )
            );
          }}
          onPendingMemoryCountChanged={(coworkerId, scopeRoot, count) => {
            const key = `${scopeRoot || ""}::${coworkerId}`;
            setCoworkers((prev) => {
              let changed = false;
              const next = prev.map((c) => {
                if (coworkerCompositeKey(c) !== key) return c;
                if ((c.pending_memory_candidates ?? 0) === count) return c;
                changed = true;
                return { ...c, pending_memory_candidates: count };
              });
              return changed ? next : prev;
            });
          }}
          onOverwriteFromBundle={
            activeMachine
              ? (summary) =>
                  setTransferModal({
                    mode: "overwrite_single",
                    targetMachine: activeMachine,
                    expectedCoworkerId: summary.id,
                  })
              : undefined
          }
          onPushToMachine={(detail, targetMachine) => {
            setTransferModal({
              mode: "push_machine",
              targetMachine,
              initialBundle: buildPortableCoworkerBundle([detail]),
              sourceMachineName: activeMachine?.name || activeMachineId,
            });
          }}
          writesDisabled={writesDisabled}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Portable Transfer / Import / Sync Modal */}
      {transferModal && (
        <CoworkerTransferModal
          mode={transferModal.mode}
          client={client}
          vault={vault}
          targetMachine={transferModal.targetMachine}
          initialTargetCoworkers={
            transferModal.targetMachine.machine_id === activeMachineId
              ? coworkers
              : undefined
          }
          initialTargetKnownScopes={
            transferModal.mode !== "push_machine" &&
            transferModal.targetMachine.machine_id === activeMachineId
              ? knownScopes
              : undefined
          }
          expectedCoworkerId={transferModal.expectedCoworkerId}
          initialBundle={transferModal.initialBundle}
          sourceMachineName={transferModal.sourceMachineName}
          onClose={() => setTransferModal(null)}
          onCompleted={(targetMachineId) => {
            if (targetMachineId === activeMachineId) {
              void loadAll();
              if (selectedRosterCoworker) {
                setProfileReloadTrigger((n) => n + 1);
              }
            }
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* New Workroom Modal */}
      {showNewWorkroomModal && activeMachineId && (
        <NewWorkroomModal
          client={client}
          vault={vault}
          machineId={activeMachineId}
          coworkers={coworkers}
          groups={groups}
          groupsSupported={groupsSupported}
          initialGroupId={newWorkroomInitialGroupId}
          knownScopes={knownScopes}
          initialMemberIds={newWorkroomInitialMemberIds}
          initialMemberKeys={newWorkroomInitialMemberKeys}
          machineReadOnly={writesDisabled}
          onClose={() => setShowNewWorkroomModal(false)}
          onCreated={(resp) => {
            setShowNewWorkroomModal(false);
            if (resp.workroom) {
              handleWorkroomCreated(resp);
              setSubView("workrooms");
              setPerspective("feed");
            }
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Work Group Create / Edit Modal */}
      {groupModal?.open && activeMachineId && onCloseGroupModal && (
        <CoworkerGroupModal
          client={client}
          vault={vault}
          machineId={activeMachineId}
          coworkers={coworkers}
          group={groupModal.group}
          writesDisabled={writesDisabled}
          onClose={onCloseGroupModal}
          onSaved={(saved) => {
            onGroupSaved?.(saved);
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Workroom Linked Group Sync Preview & Apply Modal */}
      {groupSyncModal && selectedWorkroom && activeMachineId && onCloseGroupSyncModal && (
        <WorkroomGroupSyncModal
          client={client}
          vault={vault}
          machineId={activeMachineId}
          workroom={selectedWorkroom}
          groupId={groupSyncModal.groupId}
          groupName={groupSyncModal.groupName}
          writesDisabled={writesDisabled}
          onClose={onCloseGroupSyncModal}
          onSynced={(updatedRoom) => {
            onWorkroomUpdated?.(updatedRoom);
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Recruit Coworker Modal */}
      {showRecruitModal && activeMachineId && (
        <RecruitCoworkerModal
          client={client}
          vault={vault}
          machineId={activeMachineId}
          templates={templates}
          knownScopes={knownScopes}
          defaultScopeRoot={recruitDefaultScopeRoot}
          machineReadOnly={writesDisabled}
          onClose={() => setShowRecruitModal(false)}
          onDraftStarted={(job) => {
            setDraftJobs((prev) => upsertDraftJobInList(prev, job, false));
          }}
          onCreated={(detail) => {
            setShowRecruitModal(false);
            setCoworkers((prev) => {
              const key = coworkerCompositeKey(detail.summary);
              const exists = prev.some((c) => coworkerCompositeKey(c) === key);
              return exists
                ? prev.map((c) => (coworkerCompositeKey(c) === key ? detail.summary : c))
                : [detail.summary, ...prev];
            });
            setSubView("roster");
            setSelectedRosterKey(coworkerCompositeKey(detail.summary));
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Workroom Org Hierarchy & Charter Modal */}
      {showOrgModal && selectedWorkroom && activeMachineId && onCloseOrgModal && (
        <WorkroomOrgModal
          client={client}
          vault={vault}
          machineId={activeMachineId}
          workroom={selectedWorkroom}
          writesDisabled={writesDisabled}
          onClose={onCloseOrgModal}
          onUpdated={(updatedRoom) => {
            onWorkroomUpdated?.(updatedRoom);
          }}
          onRequestUnlock={onRequestUnlock}
        />
      )}

      {/* Inline File Viewer & Git Diff Modals (used on mobile / when parent doesn't supply workbench callbacks) */}
      {inlineFileModal && activeMachineId && (
        <FileViewerModal
          client={client}
          vault={vault}
          machine={activeMachine}
          machineId={activeMachineId}
          projectPath={inlineFileModal.projectPath}
          workroomId={selectedWorkroom?.id}
          mountAccess={
            selectedWorkroom?.status === "archived" ||
            selectedWorkroom?.workspaces?.find(
              (ws) =>
                ws.path === inlineFileModal.projectPath ||
                ws.git_worktree?.worktree_path === inlineFileModal.projectPath
            )?.access === "ro"
              ? "ro"
              : "rw"
          }
          initialPath={inlineFileModal.filePath}
          highlightStart={inlineFileModal.highlightStart}
          highlightEnd={inlineFileModal.highlightEnd}
          onRequestUnlock={onRequestUnlock}
          onClose={() => setInlineFileModal(null)}
        />
      )}
      {inlineDiffModal && activeMachineId && (
        <GitDiffModal
          client={client}
          machineId={activeMachineId}
          projectPath={inlineDiffModal.projectPath}
          onClose={() => setInlineDiffModal(null)}
        />
      )}

      {/* Ambiguous File Reference Candidate Picker (desktop modal / mobile BottomSheet) */}
      {fileLinkCandidates && onSelectFileLinkCandidate && onCloseFileLinkCandidates && (
        <FileLinkCandidatesModal
          state={fileLinkCandidates}
          onSelect={onSelectFileLinkCandidate}
          onClose={onCloseFileLinkCandidates}
        />
      )}

      {/* Workroom Scheduled Trigger Create / Edit Modal */}
      {scheduleModal?.open &&
        selectedWorkroom &&
        onCloseScheduleModal &&
        onCreateWorkroomSchedule &&
        onUpdateWorkroomSchedule && (
          <WorkroomScheduleModal
            open={scheduleModal.open}
            workroom={selectedWorkroom}
            schedule={scheduleModal.schedule}
            writesDisabled={writesDisabled}
            onClose={onCloseScheduleModal}
            onSubmitCreate={onCreateWorkroomSchedule}
            onSubmitUpdate={onUpdateWorkroomSchedule}
          />
        )}
    </>
  );
}
