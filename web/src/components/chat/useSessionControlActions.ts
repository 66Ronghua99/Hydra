import type React from "react";
import { useCallback, useEffect, useState } from "react";
import {
  ActionRenameSession,
  ActionRespondInteraction,
  ActionSetSessionConfig,
  ActionSetWatch,
  ActionTakeoverNative,
  type HydraClient,
  type RenameSessionResponse,
  type SessionConfigState,
  type SessionSummary,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import type { ConfigUpdatePatch } from "../ComposerControlStrip.js";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import {
  applyOptimisticInteractionResolved,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";

export interface UseSessionControlActionsParams {
  client: HydraClient;
  vault: VaultKeyManager;
  session: SessionSummary;
  sessionKey: string;
  machineOffline: boolean;
  setLiveConfig: React.Dispatch<React.SetStateAction<SessionConfigState>>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  loadLiveState: () => Promise<void>;
  setErr: (msg: string) => void;
  showCtrlNotice: (message: string) => void;
  onRequestUnlock: () => void;
  onSessionChanged: () => void;
  onSessionRenamed?: (sessionKey: string, nextTitle: string, summary?: SessionSummary) => void;
  onCloseTmux: () => void;
  t: TranslateFn;
}

export function useSessionControlActions({
  client,
  vault,
  session,
  sessionKey,
  machineOffline,
  setLiveConfig,
  activeSessionKeyRef,
  unmountedRef,
  updateProjection,
  loadLiveState,
  setErr,
  showCtrlNotice,
  onRequestUnlock,
  onSessionChanged,
  onSessionRenamed,
  onCloseTmux,
  t,
}: UseSessionControlActionsParams) {
  const [configBusy, setConfigBusy] = useState(false);
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const [watchBusy, setWatchBusy] = useState(false);
  const [submittingInteractionId, setSubmittingInteractionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [renameBusy, setRenameBusy] = useState(false);
  const [titleOverride, setTitleOverride] = useState<{ key: string; title: string } | null>(null);

  useEffect(() => {
    setEditingTitle(false);
    setRenameBusy(false);
    setWatchBusy(false);
    setConfigBusy(false);
    setTakeoverBusy(false);
  }, [sessionKey]);

  useEffect(() => {
    setTitleOverride(null);
  }, [sessionKey, session.title]);

  const toggleWatch = async (): Promise<boolean> => {
    if (machineOffline) {
      setErr(t("chat.view.machineOffline"));
      return false;
    }
    const startedSessionKey = sessionKey;
    setWatchBusy(true);
    setErr("");
    try {
      const resp = await client.rpc(session.machine_id, ActionSetWatch, {
        agent: session.agent_type,
        session_id: session.session_id,
        watched: !session.watched,
      });
      if (unmountedRef.current) return false;
      const isStillActive = activeSessionKeyRef.current === startedSessionKey;
      if (resp.error) {
        if (isStillActive) setErr(`${resp.error.code}: ${resp.error.message}`);
        return false;
      }
      onSessionChanged();
      return isStillActive;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errToggleWatch"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setWatchBusy(false);
      }
    }
  };

  const updateSessionConfig = async (patch: ConfigUpdatePatch): Promise<boolean> => {
    if (machineOffline) {
      setErr(t("chat.view.machineOffline"));
      return false;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    const startedSessionKey = sessionKey;
    setConfigBusy(true);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
        project_path: session.project_path,
      };
      if (patch.permission_mode) payload.permission_mode = patch.permission_mode;
      if (patch.model) payload.model = patch.model;
      if (patch.effort) payload.effort = patch.effort;
      if (patch.agent_mode !== undefined) payload.agent_mode = patch.agent_mode;

      const signed = await vault.signWriteEnvelope(
        session.machine_id,
        "set_session_config",
        payload
      );
      const resp = await client.rpc<SessionConfigState>(
        session.machine_id,
        ActionSetSessionConfig,
        signed
      );
      if (unmountedRef.current) return false;
      const isStillActive = activeSessionKeyRef.current === startedSessionKey;
      if (resp.error) {
        if (isStillActive) setErr(`${resp.error.code}: ${resp.error.message}`);
        return false;
      }
      if (isStillActive && resp.payload) setLiveConfig(resp.payload);
      onSessionChanged();
      return isStillActive;
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errUpdateConfig"));
      }
      return false;
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setConfigBusy(false);
      }
    }
  };

  const takeoverNative = async () => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    const startedSessionKey = sessionKey;
    setTakeoverBusy(true);
    setErr("");
    try {
      const signed = await vault.signWriteEnvelope(session.machine_id, "takeover_native", {
        agent: session.agent_type,
        session_id: session.session_id,
        project_path: session.project_path,
      });
      const resp = await client.rpc<SessionSummary>(
        session.machine_id,
        ActionTakeoverNative,
        signed
      );
      if (unmountedRef.current || activeSessionKeyRef.current !== startedSessionKey) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        onCloseTmux();
        onSessionChanged();
        void loadLiveState();
      }
    } catch (e) {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setErr(e instanceof Error ? e.message : t("chat.view.errTakeover"));
      }
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
        setTakeoverBusy(false);
      }
    }
  };

  const respondToInteraction = async (answer: InteractionAnswerPayload) => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setSubmittingInteractionId(answer.interaction_id);
    setErr("");
    try {
      const payload: Record<string, unknown> = {
        agent: session.agent_type,
        session_id: session.session_id,
        interaction_id: answer.interaction_id,
      };
      if (answer.decision) payload.decision = answer.decision;
      if (answer.answers) payload.answers = answer.answers;
      if (answer.custom_texts) payload.custom_texts = answer.custom_texts;

      const signed = await vault.signWriteEnvelope(
        session.machine_id,
        "respond_interaction",
        payload
      );
      const resp = await client.rpc(session.machine_id, ActionRespondInteraction, signed);
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        updateProjection((prev) => applyOptimisticInteractionResolved(prev, answer.interaction_id));
        onSessionChanged();
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : t("chat.view.errRespond"));
    } finally {
      setSubmittingInteractionId(null);
    }
  };

  const handleRenameSession = useCallback(
    async (rawTitle: string): Promise<boolean> => {
      if (renameBusy) return false;
      if (machineOffline) {
        setErr(t("chat.view.machineOffline"));
        return false;
      }
      if (!vault.isUnlocked()) {
        onRequestUnlock();
        return false;
      }
      const cleanedInput = rawTitle.trim() === '""' || rawTitle.trim() === "''" ? "" : rawTitle;
      const startedSessionKey = sessionKey;
      setRenameBusy(true);
      setErr("");
      try {
        const signed = await vault.signWriteEnvelope(session.machine_id, ActionRenameSession, {
          agent: session.agent_type,
          session_id: session.session_id,
          title: cleanedInput,
        });
        const resp = await client.rpc<RenameSessionResponse>(
          session.machine_id,
          ActionRenameSession,
          signed
        );
        if (unmountedRef.current) return false;
        const isStillActive = activeSessionKeyRef.current === startedSessionKey;
        if (resp.error) {
          if (isStillActive) setErr(`${resp.error.code}: ${resp.error.message}`);
          return false;
        }
        const nextTitle =
          resp.payload?.summary?.title ?? resp.payload?.title ?? cleanedInput.trim();
        onSessionRenamed?.(startedSessionKey, nextTitle, resp.payload?.summary);
        onSessionChanged();
        if (isStillActive) {
          setTitleOverride(nextTitle ? { key: startedSessionKey, title: nextTitle } : null);
          setEditingTitle(false);
          if (resp.payload?.custom_title) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renamed", { title: resp.payload.custom_title }));
          } else if (!cleanedInput.trim()) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renameReset"));
          } else if (nextTitle) {
            showCtrlNotice(t("chat.ctrlCmd.notice.renamed", { title: nextTitle }));
          }
        }
        return true;
      } catch (e) {
        if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
          setErr(e instanceof Error ? e.message : t("chat.ctrlCmd.err.renameFailed"));
        }
        return false;
      } finally {
        if (!unmountedRef.current && activeSessionKeyRef.current === startedSessionKey) {
          setRenameBusy(false);
        }
      }
    },
    [
      activeSessionKeyRef,
      client,
      machineOffline,
      onRequestUnlock,
      onSessionChanged,
      onSessionRenamed,
      renameBusy,
      session.agent_type,
      session.machine_id,
      session.session_id,
      sessionKey,
      setErr,
      showCtrlNotice,
      t,
      unmountedRef,
      vault,
    ]
  );

  return {
    configBusy,
    takeoverBusy,
    watchBusy,
    submittingInteractionId,
    editingTitle,
    setEditingTitle,
    renameBusy,
    titleOverride,
    toggleWatch,
    updateSessionConfig,
    takeoverNative,
    respondToInteraction,
    handleRenameSession,
  };
}
