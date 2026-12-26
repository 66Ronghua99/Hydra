import type React from "react";
import { useCallback, useState } from "react";
import {
  ActionAIDraftCoworker,
  ActionCancelCoworkerDraft,
  ActionCreateWorkroomSchedule,
  ActionDeleteWorkroomSchedule,
  ActionDismissCoworkerDraft,
  ActionTriggerWorkroomSchedule,
  ActionUpdateWorkroomSchedule,
  type AIDraftCoworkerResponse,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type CreateWorkroomScheduleRequest,
  type CreateWorkroomScheduleResponse,
  type DeleteWorkroomScheduleResponse,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type PostWorkroomMessageResponse,
  type TriggerWorkroomScheduleResponse,
  type UpdateWorkroomScheduleRequest,
  type UpdateWorkroomScheduleResponse,
  type VaultKeyManager,
  type WorkroomActionResponse,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import {
  TRANSFER_RPC_CONCURRENCY,
  buildPortableCoworkerBundle,
  copyPortableBundleToClipboard,
  dedupeCoworkersForExport,
  downloadPortableBundleFile,
  mapWithConcurrency,
} from "./coworkerTransfer.js";
import type { CoworkerTransferModalState } from "./CoworkersModalsHost.js";
import type { RosterExportAction } from "./TeamRosterPanel.js";
import {
  resolveEffectiveWorkspacePath,
} from "./coworkersState.js";
import { resolveWorkroomFileTarget } from "./coworkerFileLinks.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import { upsertDraftJobInList } from "../../hooks/coworkersDataHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface InlineFileModalState {
  projectPath: string;
  filePath?: string;
  highlightStart?: number;
  highlightEnd?: number;
}

export interface InlineDiffModalState {
  projectPath: string;
}

export interface UseCoworkersActionsOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  activeMachine: MachineInfo | null;
  activeMachineId: string;
  selectedWorkroom: WorkroomSummary | null;
  onRequestUnlock: () => void;
  setError: React.Dispatch<React.SetStateAction<string>>;
  setRoomActionErr: React.Dispatch<React.SetStateAction<string>>;
  setDraftJobs: React.Dispatch<React.SetStateAction<CoworkerDraftJob[]>>;
  handleWorkroomUpdated: (room: WorkroomSummary) => void;
  handleMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  applyScheduleUpsert?: (schedule: WorkroomSchedule) => void;
  applyScheduleRemoved?: (roomId: string, scheduleId: string) => void;
  onOpenTransferModal: (modal: CoworkerTransferModalState) => void;
  onBrowseWorkspace?: (opts: {
    machineId: string;
    roomId?: string;
    mount: WorkroomWorkspaceMount;
    effectivePath: string;
  }) => void;
  onOpenWorkspaceDiff?: (opts: {
    machineId: string;
    mount: WorkroomWorkspaceMount;
    effectivePath: string;
  }) => void;
  onOpenFileLink?: (opts: {
    machineId: string;
    projectPath: string;
    projectName: string;
    link: ParsedFileLink;
  }) => void;
  t: TranslateFn;
}

export interface UseCoworkersActionsResult {
  roomActionBusy: string | null;
  inlineFileModal: InlineFileModalState | null;
  setInlineFileModal: React.Dispatch<React.SetStateAction<InlineFileModalState | null>>;
  inlineDiffModal: InlineDiffModalState | null;
  setInlineDiffModal: React.Dispatch<React.SetStateAction<InlineDiffModalState | null>>;
  handleExportCoworkers: (
    selected: ReadonlyArray<CoworkerSummary>,
    action: RosterExportAction,
    opts: { includeMemory: boolean }
  ) => Promise<string | void>;
  handleCancelDraftJob: (jobId: string) => Promise<void>;
  handleDismissDraftJob: (jobId: string) => Promise<void>;
  handleRetryDraftJob: (job: CoworkerDraftJob) => Promise<void>;
  runRoomLifecycleAction: (key: string, action: string, payload: unknown) => Promise<boolean>;
  createWorkroomSchedule: (
    req: CreateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; schedule?: WorkroomSchedule; error?: string; locked?: boolean }>;
  updateWorkroomSchedule: (
    req: UpdateWorkroomScheduleRequest
  ) => Promise<{ ok: boolean; schedule?: WorkroomSchedule; error?: string; locked?: boolean }>;
  deleteWorkroomSchedule: (
    roomId: string,
    scheduleId: string
  ) => Promise<{ ok: boolean; error?: string; locked?: boolean }>;
  triggerWorkroomSchedule: (
    roomId: string,
    scheduleId: string
  ) => Promise<{
    ok: boolean;
    schedule?: WorkroomSchedule;
    message?: WorkroomMessage;
    error?: string;
    locked?: boolean;
  }>;
  handleBrowseWorkspaceMount: (mount: WorkroomWorkspaceMount) => void;
  handleOpenWorkspaceMountDiff: (mount: WorkroomWorkspaceMount) => void;
  handleOpenFeedFileLink: (link: ParsedFileLink, preferredWorkspaceId?: string) => void;
}

export function useCoworkersActions({
  client,
  vault,
  activeMachine,
  activeMachineId,
  selectedWorkroom,
  onRequestUnlock,
  setError,
  setRoomActionErr,
  setDraftJobs,
  handleWorkroomUpdated,
  handleMessagePosted,
  applyScheduleUpsert,
  applyScheduleRemoved,
  onOpenTransferModal,
  onBrowseWorkspace,
  onOpenWorkspaceDiff,
  onOpenFileLink,
  t,
}: UseCoworkersActionsOptions): UseCoworkersActionsResult {
  // Shared busy state for signed room/member lifecycle actions
  const [roomActionBusy, setRoomActionBusy] = useState<string | null>(null);

  // Mobile / standalone FileViewer & GitDiff modals
  const [inlineFileModal, setInlineFileModal] = useState<InlineFileModalState | null>(null);
  const [inlineDiffModal, setInlineDiffModal] = useState<InlineDiffModalState | null>(null);

  const handleExportCoworkers = useCallback(
    async (
      selected: ReadonlyArray<CoworkerSummary>,
      action: RosterExportAction,
      opts: { includeMemory: boolean }
    ): Promise<string | void> => {
      if (!activeMachineId || selected.length === 0) return;
      const uniqueSelected = dedupeCoworkersForExport(selected);
      const settled = await mapWithConcurrency(
        uniqueSelected,
        TRANSFER_RPC_CONCURRENCY,
        async (c) => {
          try {
            const resp = await client.getCoworker(activeMachineId, {
              id: c.id,
              scope_root: c.scope_root || undefined,
            });
            if (resp.error || !resp.payload?.coworker) {
              return { id: c.id, detail: null as CoworkerDetail | null };
            }
            return { id: c.id, detail: resp.payload.coworker };
          } catch {
            return { id: c.id, detail: null as CoworkerDetail | null };
          }
        }
      );

      const failedIds = settled.filter((s) => !s.detail).map((s) => s.id);
      if (failedIds.length > 0) {
        throw new Error(
          t("transfer.errExportPartialFailure", {
            ids: failedIds.map((id) => `@${id}`).join(", "),
          })
        );
      }

      const details = settled.map((s) => s.detail!);
      const bundle = buildPortableCoworkerBundle(details, {
        includeMemory: opts.includeMemory,
      });

      if (action.kind === "copy") {
        await copyPortableBundleToClipboard(bundle);
        return bundle.coworkers.length === 1
          ? t("transfer.copiedSingleNotice", {
              name: bundle.coworkers[0]!.name,
            })
          : t("transfer.copiedMultipleNotice", {
              count: bundle.coworkers.length,
            });
      }
      if (action.kind === "download") {
        const filename = downloadPortableBundleFile(bundle);
        return t("transfer.downloadedNotice", { filename });
      }
      onOpenTransferModal({
        mode: "push_machine",
        targetMachine: action.targetMachine,
        initialBundle: bundle,
        sourceMachineName: activeMachine?.name || activeMachineId,
      });
    },
    [activeMachine, activeMachineId, client, onOpenTransferModal, t]
  );

  const handleCancelDraftJob = useCallback(
    async (jobId: string) => {
      const res = await dispatchSignedCoworkerAction({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionCancelCoworkerDraft,
        payload: { job_id: jobId },
        onRequestUnlock,
      });
      if (res.locked) return;
      if (!res.ok) {
        setError(res.error ?? t("coworkers.errCancelDraft"));
        return;
      }
      setDraftJobs((prev) => prev.filter((j) => j.job_id !== jobId));
    },
    [client, vault, activeMachineId, onRequestUnlock, setError, setDraftJobs, t]
  );

  const handleDismissDraftJob = useCallback(
    async (jobId: string) => {
      const res = await dispatchSignedCoworkerAction({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionDismissCoworkerDraft,
        payload: { job_id: jobId },
        onRequestUnlock,
      });
      if (res.locked) return;
      if (!res.ok) {
        setError(res.error ?? t("coworkers.errDismissDraft"));
        return;
      }
      setDraftJobs((prev) => prev.filter((j) => j.job_id !== jobId));
    },
    [client, vault, activeMachineId, onRequestUnlock, setError, setDraftJobs, t]
  );

  const handleRetryDraftJob = useCallback(
    async (job: CoworkerDraftJob) => {
      const res = await dispatchSignedCoworkerAction<AIDraftCoworkerResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionAIDraftCoworker,
        payload: {
          prompt: job.prompt,
          cli: job.cli || undefined,
          model: job.model || undefined,
          effort: job.effort || undefined,
          scope_root: job.scope_root || undefined,
        },
        onRequestUnlock,
      });
      if (res.locked) return;
      if (!res.ok || !res.payload?.job) {
        setError(res.error ?? t("coworkers.errRetryDraft"));
        return;
      }
      setDraftJobs((prev) =>
        upsertDraftJobInList(
          prev.filter((j) => j.job_id !== job.job_id),
          res.payload!.job,
          false
        )
      );
      void dispatchSignedCoworkerAction({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionDismissCoworkerDraft,
        payload: { job_id: job.job_id },
        onRequestUnlock,
      });
    },
    [client, vault, activeMachineId, onRequestUnlock, setError, setDraftJobs, t]
  );

  const runRoomLifecycleAction = useCallback(
    async (key: string, action: string, payload: unknown): Promise<boolean> => {
      if (!activeMachineId) return false;
      setRoomActionBusy(key);
      setRoomActionErr("");
      const res = await dispatchSignedCoworkerAction<WorkroomActionResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action,
        payload,
        onRequestUnlock,
      });
      setRoomActionBusy(null);
      if (res.locked) return false;
      if (!res.ok) {
        setRoomActionErr(res.error ?? t("coworkers.errActionFailed", { action }));
        return false;
      }
      if (res.payload?.workroom) {
        handleWorkroomUpdated(res.payload.workroom);
      }
      return true;
    },
    [activeMachineId, client, vault, onRequestUnlock, handleWorkroomUpdated, setRoomActionErr, t]
  );

  const createWorkroomSchedule = useCallback(
    async (req: CreateWorkroomScheduleRequest) => {
      if (!activeMachineId) return { ok: false, error: t("schedules.errCreate") };
      const res = await dispatchSignedCoworkerAction<CreateWorkroomScheduleResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionCreateWorkroomSchedule,
        payload: req,
        onRequestUnlock,
      });
      if (res.locked) return { ok: false, locked: true };
      if (!res.ok || !res.payload?.schedule) {
        return { ok: false, error: res.error ?? t("schedules.errCreate") };
      }
      applyScheduleUpsert?.(res.payload.schedule);
      return { ok: true, schedule: res.payload.schedule };
    },
    [activeMachineId, client, vault, onRequestUnlock, applyScheduleUpsert, t]
  );

  const updateWorkroomSchedule = useCallback(
    async (req: UpdateWorkroomScheduleRequest) => {
      if (!activeMachineId) return { ok: false, error: t("schedules.errUpdate") };
      const res = await dispatchSignedCoworkerAction<UpdateWorkroomScheduleResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionUpdateWorkroomSchedule,
        payload: req,
        onRequestUnlock,
      });
      if (res.locked) return { ok: false, locked: true };
      if (!res.ok || !res.payload?.schedule) {
        return { ok: false, error: res.error ?? t("schedules.errUpdate") };
      }
      applyScheduleUpsert?.(res.payload.schedule);
      return { ok: true, schedule: res.payload.schedule };
    },
    [activeMachineId, client, vault, onRequestUnlock, applyScheduleUpsert, t]
  );

  const deleteWorkroomSchedule = useCallback(
    async (roomId: string, scheduleId: string) => {
      if (!activeMachineId) return { ok: false, error: t("schedules.errDelete") };
      const res = await dispatchSignedCoworkerAction<DeleteWorkroomScheduleResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionDeleteWorkroomSchedule,
        payload: { room_id: roomId, schedule_id: scheduleId },
        onRequestUnlock,
      });
      if (res.locked) return { ok: false, locked: true };
      if (!res.ok) {
        return { ok: false, error: res.error ?? t("schedules.errDelete") };
      }
      applyScheduleRemoved?.(roomId, scheduleId);
      return { ok: true };
    },
    [activeMachineId, client, vault, onRequestUnlock, applyScheduleRemoved, t]
  );

  const triggerWorkroomSchedule = useCallback(
    async (roomId: string, scheduleId: string) => {
      if (!activeMachineId) return { ok: false, error: t("schedules.errTrigger") };
      const res = await dispatchSignedCoworkerAction<TriggerWorkroomScheduleResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionTriggerWorkroomSchedule,
        payload: { room_id: roomId, schedule_id: scheduleId },
        onRequestUnlock,
      });
      if (res.locked) return { ok: false, locked: true };
      if (!res.ok) {
        return { ok: false, error: res.error ?? t("schedules.errTrigger") };
      }
      if (res.payload?.schedule) {
        applyScheduleUpsert?.(res.payload.schedule);
      }
      if (res.payload?.message) {
        handleMessagePosted?.({ ok: true, message: res.payload.message });
      }
      return {
        ok: true,
        schedule: res.payload?.schedule,
        message: res.payload?.message,
      };
    },
    [activeMachineId, client, vault, onRequestUnlock, applyScheduleUpsert, handleMessagePosted, t]
  );

  const handleBrowseWorkspaceMount = useCallback(
    (mount: WorkroomWorkspaceMount) => {
      if (!activeMachineId) return;
      const effectivePath = resolveEffectiveWorkspacePath(mount);
      if (!effectivePath) return;
      if (onBrowseWorkspace) {
        onBrowseWorkspace({
          machineId: activeMachineId,
          roomId: selectedWorkroom?.id,
          mount,
          effectivePath,
        });
      } else {
        setInlineFileModal({ projectPath: effectivePath });
      }
    },
    [activeMachineId, selectedWorkroom?.id, onBrowseWorkspace]
  );

  const handleOpenWorkspaceMountDiff = useCallback(
    (mount: WorkroomWorkspaceMount) => {
      if (!activeMachineId) return;
      const effectivePath = resolveEffectiveWorkspacePath(mount);
      if (!effectivePath) return;
      if (onOpenWorkspaceDiff) {
        onOpenWorkspaceDiff({ machineId: activeMachineId, mount, effectivePath });
      } else {
        setInlineDiffModal({ projectPath: effectivePath });
      }
    },
    [activeMachineId, onOpenWorkspaceDiff]
  );

  const handleOpenFeedFileLink = useCallback(
    (link: ParsedFileLink, preferredWorkspaceId?: string) => {
      if (!activeMachineId || !selectedWorkroom) return;
      const resolved = resolveWorkroomFileTarget(
        link,
        selectedWorkroom,
        preferredWorkspaceId
      );
      if (!resolved.ok) {
        if (resolved.reason === "no_workspace") {
          setRoomActionErr(t("feed.fileLinkErrNoWorkspace", { path: link.path }));
        } else if (resolved.reason === "filesystem_root") {
          setRoomActionErr(t("feed.fileLinkErrFilesystemRoot", { path: link.path }));
        } else {
          setRoomActionErr(t("feed.fileLinkErrInvalidPath", { path: link.path }));
        }
        return;
      }
      setRoomActionErr("");
      const resolvedLink: ParsedFileLink = {
        ...link,
        path: resolved.filePath,
      };
      if (onOpenFileLink) {
        onOpenFileLink({
          machineId: activeMachineId,
          projectPath: resolved.projectPath,
          projectName: resolved.projectName || selectedWorkroom.title,
          link: resolvedLink,
        });
      } else {
        setInlineFileModal({
          projectPath: resolved.projectPath,
          filePath: resolved.filePath,
          highlightStart: link.startLine,
          highlightEnd: link.endLine,
        });
      }
    },
    [activeMachineId, selectedWorkroom, onOpenFileLink, setRoomActionErr, t]
  );

  return {
    roomActionBusy,
    inlineFileModal,
    setInlineFileModal,
    inlineDiffModal,
    setInlineDiffModal,
    handleExportCoworkers,
    handleCancelDraftJob,
    handleDismissDraftJob,
    handleRetryDraftJob,
    runRoomLifecycleAction,
    createWorkroomSchedule,
    updateWorkroomSchedule,
    deleteWorkroomSchedule,
    triggerWorkroomSchedule,
    handleBrowseWorkspaceMount,
    handleOpenWorkspaceMountDiff,
    handleOpenFeedFileLink,
  };
}
