import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionAbortSession,
  ActionGetCLICatalog,
  ActionGetSessionLiveState,
  ActionMarkRead,
  ActionReadMessages,
  ActionRespondInteraction,
  ActionSendPrompt,
  ActionSetSessionConfig,
  type CLICatalog,
  type ContentMessage,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionLiveState,
  type SessionLiveUpdateEvent,
  type SessionSummary,
} from "@hydra/protocol/p2p";
import {
  createSingleFlightLock,
  type MobileInteractionAnswer,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  appendOptimisticPrompt,
  applyInteractionRequested,
  applyInteractionResolved,
  applyLiveStateSnapshot,
  applyLiveUpdateEvent,
  applyMessagesHistory,
  buildDisplayChatItems,
  canSendChatPrompt,
  createInitialSessionChatState,
  createMonotonicRequestTracker,
  isSessionStatusActive,
  markAbortRequested,
  removeOptimisticPrompt,
  type MonotonicRequestTracker,
  type SessionChatState,
} from "../state/sessionChatState";
import type { PeerRuntimeSnapshot } from "../types/peer";

export interface UseSessionChatControllerParams {
  session: SessionSummary;
  snapshot?: PeerRuntimeSnapshot;
  connMgr: PeerConnectionManager;
}

function buildSessionScopeKey(
  machineId: string,
  agentType: string,
  sessionId: string
): string {
  return `${machineId}:${agentType}:${sessionId}`;
}

export function useSessionChatController({
  session,
  snapshot,
  connMgr,
}: UseSessionChatControllerParams) {
  const [activeSessionId, setActiveSessionId] = useState(session.session_id);
  const [chatState, setChatState] = useState<SessionChatState>(() =>
    createInitialSessionChatState(session)
  );
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [catalog, setCatalog] = useState<CLICatalog | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const optSeqRef = useRef(0);
  const lastMarkedReadRef = useRef<number>(session.last_read_seq ?? 0);

  const currentScopeKey = buildSessionScopeKey(
    session.machine_id,
    session.agent_type,
    activeSessionId
  );
  const sessionKeyRef = useRef(currentScopeKey);
  sessionKeyRef.current = currentScopeKey;

  const loadTrackerRef = useRef<MonotonicRequestTracker | null>(null);
  if (!loadTrackerRef.current) {
    loadTrackerRef.current = createMonotonicRequestTracker();
  }
  const sendFlightRef = useRef<SingleFlightLock | null>(null);
  if (!sendFlightRef.current) {
    sendFlightRef.current = createSingleFlightLock();
  }
  const abortFlightRef = useRef<SingleFlightLock | null>(null);
  if (!abortFlightRef.current) {
    abortFlightRef.current = createSingleFlightLock();
  }
  const configFlightRef = useRef<SingleFlightLock | null>(null);
  if (!configFlightRef.current) {
    configFlightRef.current = createSingleFlightLock();
  }

  const machineOnline = snapshot?.connectionState === "connected";
  const machineMode = snapshot?.mode ?? "";
  const isReadonly = machineMode === "readonly";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadTrackerRef.current?.invalidate();
    };
  }, []);

  useEffect(() => {
    const nextScope = buildSessionScopeKey(
      session.machine_id,
      session.agent_type,
      session.session_id
    );
    sessionKeyRef.current = nextScope;
    loadTrackerRef.current?.invalidate();
    setActiveSessionId(session.session_id);
    setChatState(createInitialSessionChatState(session));
    setCatalog(null);
    setActionError(null);
    lastMarkedReadRef.current = session.last_read_seq ?? 0;
  }, [session.machine_id, session.agent_type, session.session_id]);

  const loadHistoryAndLive = useCallback(async () => {
    const reqScopeKey = buildSessionScopeKey(
      session.machine_id,
      session.agent_type,
      activeSessionId
    );
    const token = loadTrackerRef.current!.next(reqScopeKey);

    if (!machineOnline) {
      if (
        mountedRef.current &&
        loadTrackerRef.current!.isCurrent(token, sessionKeyRef.current)
      ) {
        setLoading(false);
      }
      return;
    }

    try {
      const [msgRes, liveRes] = await Promise.allSettled([
        connMgr.rpc<{ messages?: ContentMessage[] }>(
          session.machine_id,
          ActionReadMessages,
          {
            agent: session.agent_type,
            session_id: activeSessionId,
            before_seq: 0,
            limit: 120,
          }
        ),
        connMgr.rpc<SessionLiveState>(
          session.machine_id,
          ActionGetSessionLiveState,
          {
            agent: session.agent_type,
            session_id: activeSessionId,
          }
        ),
      ]);

      if (
        !mountedRef.current ||
        !loadTrackerRef.current!.isCurrent(token, sessionKeyRef.current)
      ) {
        return;
      }

      setChatState((prev) => {
        let next = prev;
        if (msgRes.status === "fulfilled") {
          next = applyMessagesHistory(next, msgRes.value?.messages ?? []);
        }
        if (liveRes.status === "fulfilled" && liveRes.value) {
          next = applyLiveStateSnapshot(next, liveRes.value);
        }
        return next;
      });

      if (msgRes.status === "fulfilled") {
        const msgs = msgRes.value?.messages ?? [];
        const lastAssistant = [...msgs]
          .reverse()
          .find((m) => m.role === "assistant" && !m.pending);
        if (
          lastAssistant &&
          lastAssistant.seq > lastMarkedReadRef.current &&
          sessionKeyRef.current === reqScopeKey
        ) {
          lastMarkedReadRef.current = lastAssistant.seq;
          void connMgr
            .rpc(session.machine_id, ActionMarkRead, {
              agent: session.agent_type,
              session_id: activeSessionId,
              seq: lastAssistant.seq,
            })
            .catch(() => {});
        }
      }
    } finally {
      if (
        mountedRef.current &&
        loadTrackerRef.current!.isCurrent(token, sessionKeyRef.current)
      ) {
        setLoading(false);
      }
    }
  }, [
    machineOnline,
    connMgr,
    session.machine_id,
    session.agent_type,
    activeSessionId,
  ]);

  useEffect(() => {
    setLoading(true);
    void loadHistoryAndLive();
  }, [loadHistoryAndLive]);

  const loadRef = useRef(loadHistoryAndLive);
  loadRef.current = loadHistoryAndLive;

  useEffect(() => {
    const unsub = connMgr.subscribeEvents(({ machineId, frame }) => {
      if (machineId !== session.machine_id || frame.type !== "event") return;

      if (frame.action === "session.live_update") {
        const ev = frame.payload as SessionLiveUpdateEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyLiveUpdateEvent(prev, ev));
        if (
          ev.status === "idle" ||
          ev.status === "error" ||
          Boolean(ev.outcome)
        ) {
          void loadRef.current();
        }
      } else if (frame.action === "session.interaction_requested") {
        const ev = frame.payload as InteractionRequestedEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyInteractionRequested(prev, ev));
      } else if (frame.action === "session.interaction_resolved") {
        const ev = frame.payload as InteractionResolvedEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyInteractionResolved(prev, ev));
      } else if (frame.action === "session.updated") {
        const ev = frame.payload as
          | { agent_type?: string; session_id?: string }
          | undefined;
        if (
          !ev?.session_id ||
          (ev.agent_type === session.agent_type &&
            ev.session_id === activeSessionId)
        ) {
          void loadRef.current();
        }
      }
    });

    return unsub;
  }, [connMgr, session.machine_id, session.agent_type, activeSessionId]);

  const displayItems = useMemo(() => buildDisplayChatItems(chatState), [chatState]);
  const activeTurn = isSessionStatusActive(chatState.effectiveStatus);

  const sendGuard = canSendChatPrompt({
    machineMode,
    machineOnline,
    text: draft,
    isSending: sending,
  });

  const handleSend = async (): Promise<boolean> => {
    if (!sendGuard.allowed || sendFlightRef.current?.isBusy()) return false;
    const reqScopeKey = sessionKeyRef.current;
    const text = draft.trim();
    const localId = `local-${++optSeqRef.current}`;
    const nowSec = Math.floor(Date.now() / 1000);

    setActionError(null);
    setDraft("");
    setSending(true);
    setChatState((prev) => appendOptimisticPrompt(prev, localId, text, nowSec));

    try {
      const result = await sendFlightRef.current!.run(() =>
        connMgr.rpc<SendPromptResponse>(session.machine_id, ActionSendPrompt, {
          agent: session.agent_type,
          session_id: activeSessionId,
          project_path: session.project_path,
          text,
        })
      );
      if (
        mountedRef.current &&
        sessionKeyRef.current === reqScopeKey &&
        result.ran &&
        result.value?.rebound_session_id
      ) {
        setActiveSessionId(result.value.rebound_session_id);
      }
      return true;
    } catch (err) {
      if (mountedRef.current && sessionKeyRef.current === reqScopeKey) {
        setChatState((prev) => removeOptimisticPrompt(prev, localId));
        setDraft(text);
        setActionError(
          err instanceof Error ? err.message : "Failed to send prompt."
        );
      }
      return false;
    } finally {
      if (mountedRef.current && sessionKeyRef.current === reqScopeKey) {
        setSending(false);
      }
    }
  };

  const handleAbort = async () => {
    if (!machineOnline || isReadonly || abortFlightRef.current?.isBusy()) return;
    const reqScopeKey = sessionKeyRef.current;
    setActionError(null);
    setChatState((prev) => markAbortRequested(prev));
    try {
      await abortFlightRef.current!.run(() =>
        connMgr.rpc(session.machine_id, ActionAbortSession, {
          agent: session.agent_type,
          session_id: activeSessionId,
        })
      );
    } catch (err) {
      if (mountedRef.current && sessionKeyRef.current === reqScopeKey) {
        setActionError(
          err instanceof Error ? err.message : "Failed to abort turn."
        );
      }
    }
  };

  const handleRespondInteraction = async (answer: MobileInteractionAnswer) => {
    if (!machineOnline || isReadonly) return;
    const reqScopeKey = sessionKeyRef.current;
    setActionError(null);
    await connMgr.rpc(session.machine_id, ActionRespondInteraction, {
      agent: session.agent_type,
      session_id: activeSessionId,
      interaction_id: answer.interaction_id,
      decision: answer.decision,
      answers: answer.answers,
      custom_texts: answer.custom_texts,
    });
    if (!mountedRef.current || sessionKeyRef.current !== reqScopeKey) return;
  };

  const openConfigSheet = () => {
    setConfigOpen(true);
    if (!catalog && machineOnline) {
      const reqScopeKey = sessionKeyRef.current;
      void connMgr
        .rpc<CLICatalog>(session.machine_id, ActionGetCLICatalog, {
          agent: session.agent_type,
          project_path: session.project_path,
        })
        .then((res) => {
          if (mountedRef.current && sessionKeyRef.current === reqScopeKey && res) {
            setCatalog(res);
          }
        })
        .catch(() => {});
    }
  };

  const applyConfigPatch = async (patch: {
    permission_mode?: string;
    model?: string;
  }) => {
    if (
      !machineOnline ||
      isReadonly ||
      savingConfig ||
      configFlightRef.current?.isBusy()
    ) {
      return;
    }
    const reqScopeKey = sessionKeyRef.current;
    setSavingConfig(true);
    setActionError(null);
    try {
      const outcome = await configFlightRef.current!.run(() =>
        connMgr.rpc<SessionConfigState>(
          session.machine_id,
          ActionSetSessionConfig,
          {
            agent: session.agent_type,
            session_id: activeSessionId,
            project_path: session.project_path,
            ...patch,
          }
        )
      );
      if (
        mountedRef.current &&
        sessionKeyRef.current === reqScopeKey &&
        outcome.ran &&
        outcome.value
      ) {
        setChatState((prev) => ({ ...prev, config: outcome.value }));
      }
    } catch (err) {
      if (mountedRef.current && sessionKeyRef.current === reqScopeKey) {
        setActionError(
          err instanceof Error ? err.message : "Failed to update session config."
        );
      }
    } finally {
      if (mountedRef.current && sessionKeyRef.current === reqScopeKey) {
        setSavingConfig(false);
      }
    }
  };

  const availableModels =
    chatState.config.available_models.length > 0
      ? chatState.config.available_models
      : catalog?.models ?? [];

  const allowFullAccess =
    chatState.config.allow_full_access || Boolean(catalog?.allow_full_access);

  return {
    activeSessionId,
    chatState,
    displayItems,
    activeTurn,
    loading,
    draft,
    setDraft,
    sending,
    sendGuard,
    configOpen,
    setConfigOpen,
    savingConfig,
    actionError,
    machineOnline,
    isReadonly,
    availableModels,
    allowFullAccess,
    handleSend,
    handleAbort,
    handleRespondInteraction,
    openConfigSheet,
    applyConfigPatch,
  };
}
