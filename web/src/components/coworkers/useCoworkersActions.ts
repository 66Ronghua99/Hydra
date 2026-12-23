import type React from "react";
import { useCallback, useState } from "react";
import {
  ActionAIDraftCoworker,
  ActionCancelCoworkerDraft,
  ActionDismissCoworkerDraft,
  type AIDraftCoworkerResponse,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerSummary,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type VaultKeyManager,
  type WorkroomActionResponse,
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
  getWorkroomPrimaryWorkspace,
  resolveEffectiveWorkspacePath,
} from "./coworkersState.js";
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
  handleBrowseWorkspaceMount: (mount: WorkroomWorkspaceMount) => void;
  handleOpenWorkspaceMountDiff: (mount: WorkroomWorkspaceMount) => void;
  handleOpenFeedFileLink: (link: ParsedFileLink) => void;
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
    (link: ParsedFileLink) => {
      if (!activeMachineId || !selectedWorkroom) return;
      const primary = getWorkroomPrimaryWorkspace(selectedWorkroom);
      const projectPath = resolveEffectiveWorkspacePath(primary);
      if (!projectPath) return;
      if (onOpenFileLink) {
        onOpenFileLink({
          machineId: activeMachineId,
          projectPath,
          projectName: primary?.label || selectedWorkroom.title,
          link,
        });
      } else {
        setInlineFileModal({
          projectPath,
          filePath: link.path,
          highlightStart: link.startLine,
          highlightEnd: link.endLine,
        });
      }
    },
    [activeMachineId, selectedWorkroom, onOpenFileLink]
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
    handleBrowseWorkspaceMount,
    handleOpenWorkspaceMountDiff,
    handleOpenFeedFileLink,
  };
}
