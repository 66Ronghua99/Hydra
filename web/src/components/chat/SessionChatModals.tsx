import {
  isExternalFilePath,
  type ContentMessage,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type SessionSummary,
  type WriteSigner,
} from "@hydra/protocol";
import { FileViewerModal } from "../FileViewerModal.js";
import {
  FileLinkCandidatesModal,
  type FileLinkCandidatesModalState,
} from "../FileLinkCandidatesModal.js";
import { GitDiffModal } from "../GitDiffModal.js";
import { RewindSessionModal, type RewindConfirmOptions } from "../RewindSessionModal.js";
import {
  splitExternalFileTarget,
  type FileLinkCandidate,
} from "../../utils/resolveProjectFileLink.js";

export interface SessionChatModalsProps {
  client: HydraClient;
  vault: WriteSigner;
  machine: MachineInfo | null;
  session: SessionSummary;
  messages: ContentMessage[];
  fileModal: ParsedFileLink | { path?: string } | null;
  fileLinkCandidates: FileLinkCandidatesModalState | null;
  showDiff: boolean;
  rewindTarget: ContentMessage | null;
  rewindBusy: boolean;
  rewindErr: string;
  onRequestUnlock: () => void;
  onAttachToChat?: (filePath: string, startLine?: number, endLine?: number) => void;
  onCloseFileModal: () => void;
  onSelectFileLinkCandidate: (candidate: FileLinkCandidate, link: ParsedFileLink) => void;
  onCloseFileLinkCandidates: () => void;
  onCloseDiff: () => void;
  onCloseRewind: () => void;
  onConfirmRewind: (opts: RewindConfirmOptions) => void;
}

export function SessionChatModals({
  client,
  vault,
  machine,
  session,
  messages,
  fileModal,
  fileLinkCandidates,
  showDiff,
  rewindTarget,
  rewindBusy,
  rewindErr,
  onRequestUnlock,
  onAttachToChat,
  onCloseFileModal,
  onSelectFileLinkCandidate,
  onCloseFileLinkCandidates,
  onCloseDiff,
  onCloseRewind,
  onConfirmRewind,
}: SessionChatModalsProps) {
  const rawModalPath = fileModal?.path ?? "";
  const isExternalModalPath = Boolean(
    rawModalPath && (isExternalFilePath(rawModalPath) || ("isExternal" in (fileModal ?? {}) && (fileModal as ParsedFileLink).isExternal))
  );
  const externalSplit = isExternalModalPath ? splitExternalFileTarget(rawModalPath) : null;
  const resolvedModalProjectPath = externalSplit?.projectPath ?? session.project_path;
  const resolvedModalInitialPath = externalSplit?.filePath ?? fileModal?.path;

  return (
    <>
      {fileModal && (
        <FileViewerModal
          client={client}
          vault={vault}
          machine={machine}
          machineId={session.machine_id}
          projectPath={resolvedModalProjectPath}
          initialPath={resolvedModalInitialPath}
          isExternal={isExternalModalPath}
          highlightStart={"startLine" in fileModal ? fileModal.startLine : undefined}
          highlightEnd={"endLine" in fileModal ? fileModal.endLine : undefined}
          onAttachToChat={onAttachToChat}
          onRequestUnlock={onRequestUnlock}
          onClose={onCloseFileModal}
        />
      )}
      {fileLinkCandidates && (
        <FileLinkCandidatesModal
          state={fileLinkCandidates}
          onSelect={onSelectFileLinkCandidate}
          onClose={onCloseFileLinkCandidates}
        />
      )}
      {showDiff && (
        <GitDiffModal
          client={client}
          machineId={session.machine_id}
          projectPath={session.project_path}
          onClose={onCloseDiff}
        />
      )}
      {rewindTarget && (
        <RewindSessionModal
          client={client}
          session={session}
          targetMessage={rewindTarget}
          subsequentCount={Math.max(
            0,
            messages.length - 1 - messages.findIndex((m) => m.seq === rewindTarget.seq)
          )}
          submitting={rewindBusy}
          errorMsg={rewindErr}
          onClose={onCloseRewind}
          onConfirm={onConfirmRewind}
        />
      )}
    </>
  );
}
