import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isExternalFilePath,
  type ContentMessage,
  type HydraClient,
  type ParsedFileLink,
  type SessionConfigState,
  type SessionSummary,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { FileLinkCandidatesModalState } from "../FileLinkCandidatesModal.js";
import type { ConfigUpdatePatch } from "../ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import type { ControlCommandExecutionContext } from "../../utils/controlSlashCommands.js";
import {
  extractContextHintPaths,
  resolveProjectFileLink,
  type FileLinkCandidate,
} from "../../utils/resolveProjectFileLink.js";

export interface UseSessionFileLinksParams {
  client: HydraClient;
  session: SessionSummary;
  sessionKey: string;
  isTabVisible: boolean;
  isTabVisibleRef: React.MutableRefObject<boolean>;
  activeSessionKeyRef: React.MutableRefObject<string>;
  unmountedRef: React.MutableRefObject<boolean>;
  messagesRef: React.MutableRefObject<ContentMessage[]>;
  delegateFileLinkResolution: boolean;
  onOpenFileLinkTab?: (link: ParsedFileLink) => void;
  setErr: (msg: string) => void;
  t: TranslateFn;
}

export function useSessionFileLinks({
  client,
  session,
  sessionKey,
  isTabVisible,
  isTabVisibleRef,
  activeSessionKeyRef,
  unmountedRef,
  messagesRef,
  delegateFileLinkResolution,
  onOpenFileLinkTab,
  setErr,
  t,
}: UseSessionFileLinksParams) {
  const [fileModal, setFileModal] = useState<ParsedFileLink | { path?: string } | null>(null);
  const [fileLinkCandidates, setFileLinkCandidates] =
    useState<FileLinkCandidatesModalState | null>(null);
  const fileLinkResolveSeqRef = useRef(0);
  const onOpenFileLinkTabRef = useRef(onOpenFileLinkTab);
  onOpenFileLinkTabRef.current = onOpenFileLinkTab;

  useEffect(() => {
    fileLinkResolveSeqRef.current += 1;
    setFileLinkCandidates(null);
  }, [sessionKey]);

  useEffect(() => {
    if (!isTabVisible) {
      fileLinkResolveSeqRef.current += 1;
      setFileLinkCandidates(null);
      setFileModal(null);
    }
  }, [isTabVisible]);

  const openSessionResolvedFile = useCallback((resolvedLink: ParsedFileLink) => {
    if (onOpenFileLinkTabRef.current) {
      onOpenFileLinkTabRef.current(resolvedLink);
    } else {
      setFileModal(resolvedLink);
    }
  }, []);

  const handleSelectFileLinkCandidate = useCallback(
    (candidate: FileLinkCandidate, link: ParsedFileLink) => {
      setFileLinkCandidates(null);
      setErr("");
      openSessionResolvedFile({ ...link, path: candidate.filePath });
    },
    [openSessionResolvedFile, setErr]
  );

  const handleOpenFileLink = useCallback(
    (link: ParsedFileLink) => {
      if (
        (delegateFileLinkResolution && onOpenFileLinkTabRef.current) ||
        !session.project_path ||
        isExternalFilePath(link.path)
      ) {
        fileLinkResolveSeqRef.current += 1;
        setFileLinkCandidates(null);
        openSessionResolvedFile(link);
        return;
      }
      const reqId = ++fileLinkResolveSeqRef.current;
      const reqSessionKey = activeSessionKeyRef.current;
      const contextHintPaths = extractContextHintPaths(
        messagesRef.current.map((m) => m.markdown),
        session.project_path
      );
      void resolveProjectFileLink({
        client,
        machineId: session.machine_id,
        link,
        roots: [
          {
            projectPath: session.project_path,
            projectName: session.project_name || session.project_id,
            isPrimary: true,
          },
        ],
        directFallback: {
          projectPath: session.project_path,
          projectName: session.project_name || session.project_id,
          filePath: link.path,
          isPrimary: true,
        },
        contextHintPaths,
      }).then((outcome) => {
        if (
          unmountedRef.current ||
          !isTabVisibleRef.current ||
          reqId !== fileLinkResolveSeqRef.current ||
          reqSessionKey !== activeSessionKeyRef.current
        ) {
          return;
        }
        if (outcome.kind === "open") {
          setFileLinkCandidates(null);
          setErr("");
          openSessionResolvedFile(outcome.link);
          return;
        }
        if (outcome.kind === "ambiguous") {
          setErr("");
          setFileLinkCandidates({
            requestedPath: outcome.requestedPath,
            link: outcome.link,
            candidates: outcome.candidates,
          });
          return;
        }
        setFileLinkCandidates(null);
        setErr(t("files.linkNotFound", { path: outcome.requestedPath }));
      });
    },
    [
      activeSessionKeyRef,
      client,
      delegateFileLinkResolution,
      isTabVisibleRef,
      messagesRef,
      openSessionResolvedFile,
      session.machine_id,
      session.project_id,
      session.project_name,
      session.project_path,
      setErr,
      t,
      unmountedRef,
    ]
  );

  return {
    fileModal,
    setFileModal,
    fileLinkCandidates,
    setFileLinkCandidates,
    handleSelectFileLinkCandidate,
    handleOpenFileLink,
  };
}

export interface BuildSessionControlCommandContextParams {
  session: SessionSummary;
  effectiveSession: SessionSummary;
  liveConfig: SessionConfigState;
  messages: ContentMessage[];
  machineReadOnly: boolean;
  machineOffline: boolean;
  isNativeControl: boolean;
  isActiveTurn: boolean;
  forkBusy: boolean;
  vaultUnlocked: boolean;
  onOpenNewSession?: (opts?: { machineId?: string; projectPath?: string; agent?: string }) => void;
  onOpenDiffTab?: () => void;
  setShowDiff: (show: boolean) => void;
  t: TranslateFn;
  setErr: (msg: string) => void;
  showNotice: (msg: string) => void;
  requestUnlock: () => void;
  setEditingTitle: (editing: boolean) => void;
  handleRenameSession: (rawTitle: string) => Promise<boolean>;
  forkFrom: (atSeq?: number) => Promise<boolean>;
  setRewindErr: (msg: string) => void;
  setRewindTarget: (target: ContentMessage | null) => void;
  onTogglePin: (s: SessionSummary) => void;
  toggleWatch: () => Promise<boolean>;
  updateSessionConfig: (patch: ConfigUpdatePatch) => Promise<boolean>;
}

export function buildSessionControlCommandContext({
  session,
  effectiveSession,
  liveConfig,
  messages,
  machineReadOnly,
  machineOffline,
  isNativeControl,
  isActiveTurn,
  forkBusy,
  vaultUnlocked,
  onOpenNewSession,
  onOpenDiffTab,
  setShowDiff,
  t,
  setErr,
  showNotice,
  requestUnlock,
  setEditingTitle,
  handleRenameSession,
  forkFrom,
  setRewindErr,
  setRewindTarget,
  onTogglePin,
  toggleWatch,
  updateSessionConfig,
}: BuildSessionControlCommandContextParams): ControlCommandExecutionContext<ContentMessage> {
  return {
    session,
    effectiveSession,
    liveConfig,
    messages,
    machineReadOnly,
    machineOffline,
    isNativeControl,
    isActiveTurn,
    forkBusy,
    vaultUnlocked,
    hasOpenNewSession: Boolean(onOpenNewSession),
    t,
    setErr,
    showNotice,
    requestUnlock,
    startEditTitle: () => setEditingTitle(true),
    renameSession: handleRenameSession,
    forkFrom: () => forkFrom(),
    openRewind: (target) => {
      setRewindErr("");
      setRewindTarget(target);
    },
    openNewSession: (opts) => onOpenNewSession?.(opts),
    openDiff: () => {
      if (onOpenDiffTab) {
        onOpenDiffTab();
      } else {
        setShowDiff(true);
      }
    },
    togglePin: onTogglePin,
    toggleWatch,
    updateSessionConfig,
    downloadMarkdown: (filename, markdown) => {
      if (typeof document !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(url);
      }
    },
  };
}

export interface SessionViewActionBindings {
  toggleWatch: () => Promise<boolean>;
  updateSessionConfig: (patch: ConfigUpdatePatch) => Promise<boolean>;
  takeoverNative: () => Promise<void>;
  respondToInteraction: (ans: InteractionAnswerPayload) => Promise<void>;
  handleRenameSession: (rawTitle: string) => Promise<boolean>;
  sendPrompt: (text: string) => Promise<void>;
  insertQueuedPrompt: (queueId: string) => Promise<void>;
  cancelQueuedPrompt: (queueId: string) => Promise<void>;
  cancelPendingRewind: () => Promise<void>;
  undoWorkspaceRestore: () => Promise<void>;
  forkFrom: (seq?: number) => Promise<boolean>;
  abortRun: () => Promise<void>;
  handleDismissError: () => Promise<void>;
  onOpenFilesPanel?: () => void;
  onOpenDiffTab?: () => void;
}

export interface UseSessionViewCallbacksParams {
  actions: SessionViewActionBindings;
  setErr: (msg: string) => void;
  setEditingTitle: (editing: boolean) => void;
  setFileModal: React.Dispatch<React.SetStateAction<ParsedFileLink | { path?: string } | null>>;
  setShowDiff: React.Dispatch<React.SetStateAction<boolean>>;
  setShowTmux: React.Dispatch<React.SetStateAction<boolean>>;
  setRewindErr: (msg: string) => void;
  setRewindTarget: (target: ContentMessage | null) => void;
  setCtrlNotice: (msg: string) => void;
  setUndoRestoreCheckpointId: (id: string | null) => void;
  scrollToBottom: (behavior: ScrollBehavior, force?: boolean) => void;
}

export function useSessionViewCallbacks({
  actions,
  setErr,
  setEditingTitle,
  setFileModal,
  setShowDiff,
  setShowTmux,
  setRewindErr,
  setRewindTarget,
  setCtrlNotice,
  setUndoRestoreCheckpointId,
  scrollToBottom,
}: UseSessionViewCallbacksParams) {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const handleStartEditTitle = useCallback(() => {
    setErr("");
    setEditingTitle(true);
  }, [setErr, setEditingTitle]);
  const handleCancelEditTitle = useCallback(() => setEditingTitle(false), [setEditingTitle]);
  const handleCommitTitle = useCallback((nextTitle: string) => {
    void actionsRef.current.handleRenameSession(nextTitle);
  }, []);
  const handleToggleWatch = useCallback(() => {
    void actionsRef.current.toggleWatch();
  }, []);
  const handleOpenFilesDesktop = useCallback(() => {
    if (actionsRef.current.onOpenFilesPanel) {
      actionsRef.current.onOpenFilesPanel();
    } else {
      setFileModal({});
    }
  }, [setFileModal]);
  const handleCloseDiffModal = useCallback(() => setShowDiff(false), [setShowDiff]);
  const handleCloseTmuxDrawer = useCallback(() => setShowTmux(false), [setShowTmux]);
  const handleCloseRewindModal = useCallback(() => {
    setRewindErr("");
    setRewindTarget(null);
  }, [setRewindErr, setRewindTarget]);
  const handleOpenFilesMobile = useCallback(() => setFileModal({}), [setFileModal]);
  const handleOpenDiffDesktop = useCallback(() => {
    if (actionsRef.current.onOpenDiffTab) {
      actionsRef.current.onOpenDiffTab();
    } else {
      setShowDiff(true);
    }
  }, [setShowDiff]);
  const handleOpenDiffMobile = useCallback(() => setShowDiff(true), [setShowDiff]);
  const handleForkSession = useCallback(() => {
    void actionsRef.current.forkFrom();
  }, []);
  const handleToggleTmux = useCallback(() => setShowTmux((v) => !v), [setShowTmux]);
  const handleAbort = useCallback(() => {
    void actionsRef.current.abortRun();
  }, []);
  const handleSelectRewindTarget = useCallback(
    (m: ContentMessage) => {
      setRewindErr("");
      setRewindTarget(m);
    },
    [setRewindErr, setRewindTarget]
  );
  const handleForkFromSeq = useCallback((seq: number) => {
    void actionsRef.current.forkFrom(seq);
  }, []);
  const handleJumpBottom = useCallback(() => {
    scrollToBottom("smooth", true);
  }, [scrollToBottom]);
  const handleClearErr = useCallback(() => setErr(""), [setErr]);
  const handleDismissCtrlNotice = useCallback(() => setCtrlNotice(""), [setCtrlNotice]);
  const handleCancelPendingRewind = useCallback(() => {
    void actionsRef.current.cancelPendingRewind();
  }, []);
  const handleUndoWorkspaceRestore = useCallback(() => {
    void actionsRef.current.undoWorkspaceRestore();
  }, []);
  const handleDismissUndoRestore = useCallback(
    () => setUndoRestoreCheckpointId(null),
    [setUndoRestoreCheckpointId]
  );
  const handleDismissErrorStable = useCallback(() => {
    void actionsRef.current.handleDismissError();
  }, []);
  const handleRespondInteractionStable = useCallback((ans: InteractionAnswerPayload) => {
    void actionsRef.current.respondToInteraction(ans);
  }, []);
  const handleInsertQueuedPromptStable = useCallback((queueId: string) => {
    void actionsRef.current.insertQueuedPrompt(queueId);
  }, []);
  const handleCancelQueuedPromptStable = useCallback((queueId: string) => {
    void actionsRef.current.cancelQueuedPrompt(queueId);
  }, []);
  const handleUpdateConfigStable = useCallback((patch: ConfigUpdatePatch) => {
    void actionsRef.current.updateSessionConfig(patch);
  }, []);
  const handleTakeoverNativeStable = useCallback(() => {
    void actionsRef.current.takeoverNative();
  }, []);
  const handleSendPromptStable = useCallback((text: string) => {
    void actionsRef.current.sendPrompt(text);
  }, []);

  return {
    handleStartEditTitle,
    handleCancelEditTitle,
    handleCommitTitle,
    handleToggleWatch,
    handleOpenFilesDesktop,
    handleCloseDiffModal,
    handleCloseTmuxDrawer,
    handleCloseRewindModal,
    handleOpenFilesMobile,
    handleOpenDiffDesktop,
    handleOpenDiffMobile,
    handleForkSession,
    handleToggleTmux,
    handleAbort,
    handleSelectRewindTarget,
    handleForkFromSeq,
    handleJumpBottom,
    handleClearErr,
    handleDismissCtrlNotice,
    handleCancelPendingRewind,
    handleUndoWorkspaceRestore,
    handleDismissUndoRestore,
    handleDismissErrorStable,
    handleRespondInteractionStable,
    handleInsertQueuedPromptStable,
    handleCancelQueuedPromptStable,
    handleUpdateConfigStable,
    handleTakeoverNativeStable,
    handleSendPromptStable,
  };
}
