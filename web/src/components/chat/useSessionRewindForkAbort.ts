import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionAbortSession,
  ActionForkSession,
  ActionRewindSession,
  type ContentMessage,
  type ForkSessionResponse,
  type HydraClient,
  type RewindSessionResponse,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { RewindConfirmOptions } from "../RewindSessionModal.js";
import { applyOptimisticAbort, type LiveProjectionState } from "../../lib/conversationProjection.js";
import {
  ABORT_SAFETY_TIMEOUT_MS,
  IDLE_ABORT_STATE,
  beginAbortState,
  isAbortingSession,
  reconcileAbortState,
  type AbortState,
} from "../../utils/abortControl.js";
import type { PendingRewindState } from "./useSessionLiveSync.js";

export interface UseSessionRewindForkAbortParams {
  client: HydraClient;
  vault: VaultKeyManager;
  session: SessionSummary;
  sessionKey: string;
  isActiveTurn: boolean;
  pendingRewind: PendingRewindState | null;
  setPendingRewind: React.Dispatch<React.SetStateAction<PendingRewindState | null>>;
  abortStateRef: React.RefObject<AbortState>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  input?: string;
  inputRef?: React.RefObject<string>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  clearOptimisticUserMessages: () => void;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  loadMessages: (isRetry?: boolean) => Promise<void>;
  setErr: React.Dispatch<React.SetStateAction<string>>;
  onRequestUnlock: () => void;
  onSessionChanged: () => void;
  onSelectSession: (s: SessionSummary) => void;
  t: TranslateFn;
}

export function useSessionRewindForkAbort({
  client,
  vault,
  session,
  sessionKey,
  isActiveTurn,
  pendingRewind,
  setPendingRewind,
  abortStateRef,
  activeSessionKeyRef,
  unmountedRef,
  input,
  inputRef,
  setInput,
  textareaRef,
  clearOptimisticUserMessages,
  updateProjection,
  loadMessages,
  setErr,
  onRequestUnlock,
  onSessionChanged,
  onSelectSession,
  t,
}: UseSessionRewindForkAbortParams) {
  const [abortState, setAbortState] = useState<AbortState>(IDLE_ABORT_STATE);
  abortStateRef.current = abortState;
  const abortTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortReqSeqRef = useRef(0);
  const abortBusy = isAbortingSession(abortState, sessionKey);

  const [rewindTarget, setRewindTarget] = useState<ContentMessage | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindErr, setRewindErr] = useState("");
  const [forkBusySeq, setForkBusySeq] = useState<number | null>(null);
  const [undoRestoreCheckpointId, setUndoRestoreCheckpointId] = useState<string | null>(null);

  const onSessionChangedRef = useRef(onSessionChanged);
  onSessionChangedRef.current = onSessionChanged;

  const clearAbortTimer = useCallback(() => {
    if (abortTimerRef.current !== null) {
      clearTimeout(abortTimerRef.current);
      abortTimerRef.current = null;
    }
  }, []);

  const clearAbortState = useCallback(() => {
    abortReqSeqRef.current += 1;
    clearAbortTimer();
    abortStateRef.current = IDLE_ABORT_STATE;
    setAbortState(IDLE_ABORT_STATE);
  }, [abortStateRef, clearAbortTimer]);

  useEffect(() => clearAbortTimer, [clearAbortTimer]);

  useEffect(() => {
    clearAbortState();
    setRewindTarget(null);
    setRewindBusy(false);
    setRewindErr("");
    setForkBusySeq(null);
    setUndoRestoreCheckpointId(null);
  }, [clearAbortState, sessionKey]);

  useEffect(() => {
    const next = reconcileAbortState(abortState, {
      sessionKey,
      isActiveTurn,
      sessionStatus: session.status,
      lastUserSeq: session.last_user_seq,
    });
    if (next !== abortState) {
      abortReqSeqRef.current += 1;
      clearAbortTimer();
      abortStateRef.current = next;
      setAbortState(next);
    }
  }, [
    abortState,
    abortStateRef,
    clearAbortTimer,
    isActiveTurn,
    session.last_user_seq,
    session.status,
    sessionKey,
  ]);

  const confirmRewind = async (opts: RewindConfirmOptions) => {
    if (!rewindTarget) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const target = rewindTarget;
    setRewindBusy(true);
    setRewindErr("");
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        target_seq: target.seq,
        rewind_conversation: opts.rewindConversation,
        restore_workspace: opts.restoreWorkspace,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setRewindErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      const data = resp.payload;
      setRewindErr("");
      setRewindTarget(null);
      clearOptimisticUserMessages();
      if (data?.workspace_restored && data.pre_restore_checkpoint_id) {
        setUndoRestoreCheckpointId(data.pre_restore_checkpoint_id);
      }
      if (data?.conversation_rewound) {
        const promptText = data.restored_prompt_text ?? target.markdown;
        setInput(promptText);
        setPendingRewind(data.pending_rebind ? { beforeSeq: target.seq, prompt: promptText } : null);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(promptText.length, promptText.length);
          }
        });
      }
      onSessionChanged();
      void loadMessages();
    } catch (e) {
      setRewindErr(e instanceof Error ? e.message : t("chat.view.errRewind"));
    } finally {
      setRewindBusy(false);
    }
  };

  const cancelPendingRewind = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setRewindBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        cancel_pending_rewind: true,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      const currentInput = inputRef ? inputRef.current : (input ?? "");
      if (pendingRewind && currentInput === pendingRewind.prompt) setInput("");
      setPendingRewind(null);
      onSessionChanged();
      void loadMessages();
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errCancelRewind"));
    } finally {
      setRewindBusy(false);
    }
  };

  const undoWorkspaceRestore = async () => {
    if (!undoRestoreCheckpointId) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setRewindBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "rewind_session", {
        agent: session.agent_type,
        session_id: session.session_id,
        restore_checkpoint_id: undoRestoreCheckpointId,
      });
      const resp = await client.rpc<RewindSessionResponse>(
        session.machine_id,
        ActionRewindSession,
        signed
      );
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      setUndoRestoreCheckpointId(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errUndoRestore"));
    } finally {
      setRewindBusy(false);
    }
  };

  const forkFrom = async (atSeq?: number): Promise<boolean> => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    const startedSessionKey = sessionKey;
    setForkBusySeq(atSeq ?? -1);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
      };
      if (typeof atSeq === "number" && atSeq > 0) payload.at_seq = atSeq;
      const signed = await vault.signWriteEnvelope(session.machine_id, "fork_session", payload);
      const resp = await client.rpc<ForkSessionResponse>(
        session.machine_id,
        ActionForkSession,
        signed
      );
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) return false;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return false;
      }
      onSessionChanged();
      if (resp.payload?.summary?.session_id) onSelectSession(resp.payload.summary);
      return true;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errFork"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setForkBusySeq(null);
      }
    }
  };

  const abortRun = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    if (isAbortingSession(abortStateRef.current, sessionKey)) return;
    const startedSessionKey = sessionKey;
    const abortReqId = ++abortReqSeqRef.current;
    const nextAbortState = beginAbortState(startedSessionKey, session.last_user_seq);
    clearAbortTimer();
    abortStateRef.current = nextAbortState;
    setAbortState(nextAbortState);
    abortTimerRef.current = setTimeout(() => {
      abortTimerRef.current = null;
      if (
        !unmountedRef.current &&
        abortReqSeqRef.current === abortReqId &&
        isAbortingSession(abortStateRef.current, startedSessionKey)
      ) {
        abortStateRef.current = IDLE_ABORT_STATE;
        setAbortState(IDLE_ABORT_STATE);
        onSessionChangedRef.current();
      }
    }, ABORT_SAFETY_TIMEOUT_MS);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "abort_session", {
        agent: session.agent_type,
        session_id: session.session_id,
      });
      const resp = await client.rpc(session.machine_id, ActionAbortSession, signed);
      if (
        unmountedRef.current ||
        activeSessionKeyRef.current !== startedSessionKey ||
        abortReqSeqRef.current !== abortReqId
      ) {
        return;
      }
      if (resp.error) {
        clearAbortState();
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        updateProjection(applyOptimisticAbort);
        clearOptimisticUserMessages();
      }
    } catch (e) {
      if (
        !unmountedRef.current &&
        activeSessionKeyRef.current === startedSessionKey &&
        abortReqSeqRef.current === abortReqId
      ) {
        clearAbortState();
        setErr(e instanceof Error ? e.message : t("chat.view.errAbort"));
      }
    }
  };

  return {
    abortBusy,
    clearAbortState,
    rewindTarget,
    setRewindTarget,
    rewindBusy,
    rewindErr,
    setRewindErr,
    forkBusySeq,
    undoRestoreCheckpointId,
    setUndoRestoreCheckpointId,
    confirmRewind,
    cancelPendingRewind,
    undoWorkspaceRestore,
    forkFrom,
    abortRun,
  };
}
