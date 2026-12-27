import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionDismissError,
  ActionGetSessionLiveState,
  ActionMarkRead,
  ActionReadMessages,
  EventSessionQueueUpdated,
  type ContentMessage,
  type HydraClient,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type QueuedPromptActionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionLiveState,
  type SessionLiveUpdateEvent,
  type SessionQueueUpdatedEvent,
  type SessionSummary,
  type SlashCommand,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  applyDismissError,
  applyInteractionRequestedEvent,
  applyInteractionResolvedEvent,
  applyLiveStateRPC,
  applyLiveUpdateEvent,
  createInitialLiveProjectionState,
  isAbnormalOutcome,
  isLiveStateRPCFresh,
  isTerminalProjectionStatus,
  reconcileSummaryStatus,
  selectDisplayTail,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import {
  isAbortingSession,
  shouldSuppressLiveUpdateWhileAborting,
  type AbortState,
} from "../../utils/abortControl.js";
import {
  appendOptimisticUserMessage,
  reconcileOptimisticUserMessages,
  type OptimisticUserMessage,
} from "../../utils/optimisticMessages.js";
import {
  EMPTY_PROMPT_QUEUE_STATE,
  applyQueueActionResponse,
  applyQueueFromLiveState,
  applyQueueUpdatedEvent,
  applySendPromptQueueResponse,
  beginLiveStateQueueSync,
  beginMutationQueueSync,
  commitLiveStateQueueSync,
  commitMutationQueueSync,
  createPromptQueueSyncCursor,
  matchesQueueEventSession,
  recordQueueEventSync,
  resetPromptQueueSync,
  type MutationQueueSyncToken,
  type PromptQueueState,
  type PromptQueueSyncCursor,
} from "../../utils/promptQueue.js";
import { computeStallState, type StallState } from "../../utils/stallDetection.js";
import { normalizePermissionMode } from "../../utils/permissionModes.js";
import { runtimeMemoryCache } from "../../cache/memoryCache.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export function areContentMessageListsEqual(
  a: ReadonlyArray<ContentMessage>,
  b: ReadonlyArray<ContentMessage>
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.seq !== y.seq ||
      x.role !== y.role ||
      x.markdown !== y.markdown ||
      Boolean(x.pending) !== Boolean(y.pending) ||
      x.timestamp !== y.timestamp
    ) {
      return false;
    }
  }
  return true;
}

export function initialConfigFromSummary(s: SessionSummary): SessionConfigState {
  return {
    permission_mode: normalizePermissionMode(s.permission_mode),
    allow_full_access: false, // fail-closed until get_session_live_state confirms local policy
    current_model: s.model,
    available_models: [],
    current_effort: s.effort,
    available_efforts: [],
    current_agent_mode: s.agent_mode,
    available_agent_modes: [],
    runtime_active: s.control_mode === "native",
  };
}

export function projectSummaryStatus(effectiveStatus: string): SessionSummary["status"] {
  if (
    effectiveStatus === "running" ||
    effectiveStatus === "waiting_input" ||
    effectiveStatus === "error" ||
    effectiveStatus === "idle"
  ) {
    return effectiveStatus;
  }
  if (effectiveStatus === "cancelling" || effectiveStatus === "background_running") {
    return "running";
  }
  return "idle";
}

export function computeAutoMarkReadSeq(params: {
  session: Pick<SessionSummary, "has_unread" | "status" | "last_content_seq" | "last_read_seq">;
  summaryStatus: SessionSummary["status"];
  messages: readonly ContentMessage[];
}): number | null {
  const { session, summaryStatus, messages } = params;
  if (
    !session.has_unread ||
    session.status === "running" ||
    session.status === "waiting_input" ||
    summaryStatus === "running" ||
    summaryStatus === "waiting_input"
  ) {
    return null;
  }
  let lastAssistant: ContentMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!messages[i].pending && messages[i].role === "assistant") {
      lastAssistant = messages[i];
      break;
    }
  }
  if (!lastAssistant) return null;
  const targetSeq = Math.min(lastAssistant.seq, session.last_content_seq);
  if (targetSeq <= 0 || targetSeq <= session.last_read_seq) {
    return null;
  }
  return targetSeq;
}

export interface PendingRewindState {
  beforeSeq: number;
  prompt: string;
}

export interface AppendOptimisticUserMessageInput {
  sessionKey: string;
  markdown: string;
  timestamp: number;
  baseUserCount: number;
  baseLastSeq: number;
}

export interface UseSessionLiveSyncParams {
  client: HydraClient;
  session: SessionSummary;
  sessionKey: string;
  syncGeneration: number;
  abortStateRef: React.RefObject<AbortState>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  onSessionChanged: () => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onRestorePendingRewindPrompt: (prompt: string) => void;
  onError: (msg: string) => void;
  t: TranslateFn;
  /** Optional visibility override (defaults to `useTabVisibility()`, which is `true` outside keep-alive tabs). */
  isVisible?: boolean;
}

export interface UseSessionLiveSyncResult {
  messageState: { key: string; list: ContentMessage[] };
  messages: ContentMessage[];
  messagesRef: React.RefObject<ContentMessage[]>;
  visibleOptimisticUserMsgs: OptimisticUserMessage[];
  loadingMessages: boolean;
  loadMessages: (isRetry?: boolean) => Promise<void>;
  loadLiveState: () => Promise<void>;
  appendOptimisticUserMessageForSend: (input: AppendOptimisticUserMessageInput) => void;
  clearOptimisticUserMessages: () => void;
  liveConfig: SessionConfigState;
  setLiveConfig: React.Dispatch<React.SetStateAction<SessionConfigState>>;
  projection: LiveProjectionState;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  effectiveStatus: string;
  summaryStatus: SessionSummary["status"];
  isActiveTurn: boolean;
  pendingInteractions: LiveProjectionState["pendingInteractions"];
  liveActivity: LiveProjectionState["activity"];
  displayTail: ReturnType<typeof selectDisplayTail>;
  availableCommands: SlashCommand[];
  pendingRewind: PendingRewindState | null;
  setPendingRewind: React.Dispatch<React.SetStateAction<PendingRewindState | null>>;
  promptQueue: PromptQueueState;
  beginQueueMutationSync: () => MutationQueueSyncToken;
  commitSendPromptQueueMutation: (
    token: MutationQueueSyncToken,
    payload: SendPromptResponse
  ) => void;
  commitQueueActionMutation: (
    token: MutationQueueSyncToken,
    payload: QueuedPromptActionResponse
  ) => void;
  clearDismissedError: () => void;
  markSignalNow: () => void;
  showTerminalError: boolean;
  effectiveErrorMsg: string;
  effectiveErrorAt: number | undefined;
  dismissBusy: boolean;
  lastSignalAtSec: number;
  stallState: StallState;
  handleDismissError: () => Promise<void>;
}

export function useSessionLiveSync({
  client,
  session,
  sessionKey,
  syncGeneration,
  abortStateRef,
  activeSessionKeyRef,
  unmountedRef,
  onSessionChanged,
  onDismissError,
  onRestorePendingRewindPrompt,
  onError,
  t,
  isVisible,
}: UseSessionLiveSyncParams): UseSessionLiveSyncResult {
  const tabVisible = useTabVisibility();
  const effectiveVisible = isVisible ?? tabVisible;
  const [messageState, setMessageState] = useState<{ key: string; list: ContentMessage[] }>(() => {
    const cached = runtimeMemoryCache.getSessionMessages(sessionKey);
    return {
      key: sessionKey,
      list: cached ? cached.messages : [],
    };
  });
  const messages = messageState.key === sessionKey ? messageState.list : [];
  const messagesRef = useRef<ContentMessage[]>(messages);
  messagesRef.current = messages;
  const [optimisticUserMsgs, setOptimisticUserMsgs] = useState<OptimisticUserMessage[]>([]);
  const optimisticSeqRef = useRef(0);
  const visibleOptimisticUserMsgs = useMemo(
    () => reconcileOptimisticUserMessages(optimisticUserMsgs, sessionKey, messages),
    [optimisticUserMsgs, sessionKey, messages]
  );
  const [loadingMessages, setLoadingMessages] = useState<boolean>(
    () => !runtimeMemoryCache.getSessionMessages(sessionKey)
  );
  const loadingMessagesRef = useRef(loadingMessages);
  loadingMessagesRef.current = loadingMessages;
  const lastLoadParamsSigRef = useRef<string>("");
  const loadInFlightRef = useRef<boolean>(false);
  const [pendingRewind, setPendingRewind] = useState<PendingRewindState | null>(null);

  // Live native interactive state (warm re-attach + real-time WSS events, revision-gated).
  const [liveConfig, setLiveConfig] = useState<SessionConfigState>(() =>
    initialConfigFromSummary(session)
  );
  const [projectionState, setProjectionState] = useState<{
    key: string;
    data: LiveProjectionState;
  }>(() => ({
    key: sessionKey,
    data: createInitialLiveProjectionState(session.status),
  }));
  const projection =
    projectionState.key === sessionKey
      ? projectionState.data
      : createInitialLiveProjectionState(session.status);
  const projectionRef = useRef<LiveProjectionState>(projection);
  projectionRef.current = projection;
  const liveWsEpochRef = useRef<number>(0);
  const sessionStatusRef = useRef<SessionSummary["status"]>(session.status);
  sessionStatusRef.current = session.status;

  const updateProjection = useCallback(
    (updater: (prev: LiveProjectionState) => LiveProjectionState) => {
      setProjectionState((curr) => {
        const base =
          curr.key === sessionKey
            ? curr.data
            : createInitialLiveProjectionState(sessionStatusRef.current);
        const next = updater(base);
        if (curr.key === sessionKey && next === base) {
          return curr;
        }
        return { key: sessionKey, data: next };
      });
    },
    [sessionKey]
  );

  const prevPropStatusRef = useRef<{ key: string; status: SessionSummary["status"] }>({
    key: sessionKey,
    status: session.status,
  });
  const effectiveStatus: string = projection.hasLiveStatus ? projection.status : session.status;
  const summaryStatus = projectSummaryStatus(effectiveStatus);
  const prevEffectiveStatusRef = useRef<{ key: string; status: string }>({
    key: sessionKey,
    status: effectiveStatus,
  });
  const pendingInteractions = projection.pendingInteractions;
  const [promptQueue, setPromptQueue] = useState<PromptQueueState>(EMPTY_PROMPT_QUEUE_STATE);
  const queueSyncRef = useRef<PromptQueueSyncCursor>(createPromptQueueSyncCursor());
  const rawLiveActivity = projection.activity;
  const stableLiveActivityRef = useRef<LiveProjectionState["activity"]>(rawLiveActivity);
  if (
    rawLiveActivity === null ||
    stableLiveActivityRef.current === null ||
    rawLiveActivity.phase !== stableLiveActivityRef.current.phase ||
    rawLiveActivity.label !== stableLiveActivityRef.current.label
  ) {
    stableLiveActivityRef.current = rawLiveActivity;
  }
  const liveActivity = stableLiveActivityRef.current;
  const liveError = projection.lastError;
  const [dismissedErrorKey, setDismissedErrorKey] = useState("");
  const [dismissBusy, setDismissBusy] = useState(false);
  const [lastSignalAtSec, setLastSignalAtSec] = useState<number>(() =>
    session.status === "running"
      ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
      : 0
  );
  const displayTail = useMemo(
    () => selectDisplayTail(messages, projection),
    [messages, projection]
  );
  const [availableCommands, setAvailableCommands] = useState<SlashCommand[]>([]);

  const lastMarkedRef = useRef<string>("");
  const markInFlightRef = useRef<string>("");
  const reqSeqRef = useRef(0);
  const liveReqSeqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onSessionChangedRef = useRef(onSessionChanged);
  onSessionChangedRef.current = onSessionChanged;
  const onRestorePendingRewindPromptRef = useRef(onRestorePendingRewindPrompt);
  onRestorePendingRewindPromptRef.current = onRestorePendingRewindPrompt;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  const appendOptimisticUserMessageForSend = useCallback(
    (input: AppendOptimisticUserMessageInput) => {
      const optId = `opt-${++optimisticSeqRef.current}`;
      const afterReqSeq = reqSeqRef.current;
      setOptimisticUserMsgs((prev) =>
        reconcileOptimisticUserMessages(
          appendOptimisticUserMessage(prev, {
            id: optId,
            sessionKey: input.sessionKey,
            markdown: input.markdown,
            timestamp: input.timestamp,
            baseUserCount: input.baseUserCount,
            baseLastSeq: input.baseLastSeq,
            afterReqSeq,
          }),
          input.sessionKey,
          messagesRef.current
        )
      );
    },
    []
  );

  const clearOptimisticUserMessages = useCallback(() => {
    setOptimisticUserMsgs([]);
  }, []);

  const beginQueueMutationSync = useCallback((): MutationQueueSyncToken => {
    const mutationSync = beginMutationQueueSync(queueSyncRef.current);
    queueSyncRef.current = mutationSync.cursor;
    return mutationSync.token;
  }, []);

  const commitSendPromptQueueMutation = useCallback(
    (token: MutationQueueSyncToken, payload: SendPromptResponse) => {
      const queueCommit = commitMutationQueueSync(queueSyncRef.current, token);
      queueSyncRef.current = queueCommit.cursor;
      if (queueCommit.applied) {
        setPromptQueue((prev) => applySendPromptQueueResponse(prev, payload));
      }
    },
    []
  );

  const commitQueueActionMutation = useCallback(
    (token: MutationQueueSyncToken, payload: QueuedPromptActionResponse) => {
      const queueCommit = commitMutationQueueSync(queueSyncRef.current, token);
      queueSyncRef.current = queueCommit.cursor;
      if (queueCommit.applied) {
        setPromptQueue(applyQueueActionResponse(payload));
      }
    },
    []
  );

  const clearDismissedError = useCallback(() => {
    setDismissedErrorKey("");
  }, []);

  const markSignalNow = useCallback(() => {
    setLastSignalAtSec(Math.floor(Date.now() / 1000));
  }, []);

  const loadMessages = useCallback(
    async (isRetry = false) => {
      clearRetryTimer();
      const reqId = ++reqSeqRef.current;
      const cacheEpoch = runtimeMemoryCache.captureEpoch(session.machine_id);
      loadInFlightRef.current = true;
      try {
        const resp = await client.rpc<{ messages: ContentMessage[] }>(
          session.machine_id,
          ActionReadMessages,
          {
            agent: session.agent_type,
            session_id: session.session_id,
            before_seq: 0,
            limit: 80,
          }
        );
        if (
          unmountedRef.current ||
          activeSessionKeyRef.current !== sessionKey ||
          !runtimeMemoryCache.isEpochCurrent(session.machine_id, cacheEpoch)
        ) {
          return;
        }
        const isLatest = reqId === reqSeqRef.current;
        // #805 first-paint starvation protection: if an initial read_messages response
        // arrives while a newer reqId is still in flight and the screen is still empty/loading,
        // apply this valid payload immediately and clear loadingMessages so the user never
        // gets stuck on "Loading conversation...". The newer reqId will overwrite once it lands.
        const isFirstPaintRescue =
          !isLatest &&
          !resp.error &&
          messagesRef.current.length === 0 &&
          loadingMessagesRef.current;
        if (!isLatest && !isFirstPaintRescue) return;
        if (resp.error) {
          onErrorRef.current(`${resp.error.code}: ${resp.error.message}`);
          if (
            !isRetry &&
            resp.error.code !== "ERR_UNAUTHORIZED" &&
            resp.error.code !== "ERR_PATH_FORBIDDEN"
          ) {
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null;
              if (!unmountedRef.current && reqId === reqSeqRef.current) {
                void loadMessages(true);
              }
            }, 1500);
          }
          return;
        }
        const nextList = resp.payload?.messages ?? [];
        onErrorRef.current("");
        runtimeMemoryCache.setSessionMessages(sessionKey, nextList, session.machine_id);
        const unchanged = areContentMessageListsEqual(messagesRef.current, nextList);
        if (!unchanged) {
          messagesRef.current = nextList;
        }
        setMessageState((prev) =>
          prev.key === sessionKey && areContentMessageListsEqual(prev.list, nextList)
            ? prev
            : { key: sessionKey, list: nextList }
        );
        setOptimisticUserMsgs((prev) =>
          reconcileOptimisticUserMessages(prev, sessionKey, nextList, reqId)
        );
        if (isFirstPaintRescue) {
          loadingMessagesRef.current = false;
          setLoadingMessages(false);
        }
      } catch (e) {
        if (
          unmountedRef.current ||
          reqId !== reqSeqRef.current ||
          !runtimeMemoryCache.isEpochCurrent(session.machine_id, cacheEpoch)
        ) {
          return;
        }
        onErrorRef.current(e instanceof Error ? e.message : t("chat.view.errLoadMessages"));
        if (!isRetry) {
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (!unmountedRef.current && reqId === reqSeqRef.current) {
              void loadMessages(true);
            }
          }, 1500);
        }
      } finally {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          loadInFlightRef.current = false;
          loadingMessagesRef.current = false;
          setLoadingMessages(false);
        }
      }
    },
    [
      activeSessionKeyRef,
      clearRetryTimer,
      client,
      session.agent_type,
      session.machine_id,
      session.session_id,
      sessionKey,
      t,
      unmountedRef,
    ]
  );

  const loadLiveState = useCallback(async () => {
    const reqId = ++liveReqSeqRef.current;
    const rpcEpoch = liveWsEpochRef.current;
    const liveQueueSync = beginLiveStateQueueSync(queueSyncRef.current);
    queueSyncRef.current = liveQueueSync.cursor;
    try {
      const resp = await client.rpc<SessionLiveState>(
        session.machine_id,
        ActionGetSessionLiveState,
        {
          agent: session.agent_type,
          session_id: session.session_id,
        }
      );
      if (unmountedRef.current || reqId !== liveReqSeqRef.current) return;
      if (!resp.error && resp.payload) {
        const payload = resp.payload;
        const aborting = isAbortingSession(abortStateRef.current, sessionKey);
        const payloadStatus: string = payload.status;
        const isTerminalPayload = isTerminalProjectionStatus(payloadStatus);
        setLiveConfig(payload.config);
        const queueCommit = commitLiveStateQueueSync(queueSyncRef.current, liveQueueSync.token);
        queueSyncRef.current = queueCommit.cursor;
        if (queueCommit.applied) {
          setPromptQueue(applyQueueFromLiveState(payload));
        }
        if (!aborting || isTerminalPayload) {
          const isFresh = isLiveStateRPCFresh(
            projectionRef.current,
            payload,
            rpcEpoch,
            liveWsEpochRef.current
          );
          updateProjection((prev) =>
            applyLiveStateRPC(prev, payload, rpcEpoch, liveWsEpochRef.current)
          );
          if (isFresh && payload.activity?.updated_at && payload.activity.updated_at > 0) {
            setLastSignalAtSec((prev) => Math.max(prev, payload.activity!.updated_at));
          }
        }
        if (Array.isArray(payload.available_commands)) {
          setAvailableCommands(payload.available_commands);
        }
        if (payload.pending_rewind_before_seq && payload.pending_rewind_before_seq > 0) {
          const savedPrompt = payload.pending_rewind_prompt ?? "";
          setPendingRewind({
            beforeSeq: payload.pending_rewind_before_seq,
            prompt: savedPrompt,
          });
          if (savedPrompt) {
            onRestorePendingRewindPromptRef.current(savedPrompt);
          }
        } else {
          setPendingRewind(null);
        }
      }
    } catch {
      // keep existing fallback config on transient fetch failure
    }
  }, [
    abortStateRef,
    client,
    session.agent_type,
    session.machine_id,
    session.session_id,
    sessionKey,
    unmountedRef,
    updateProjection,
  ]);

  // Reset per-session live-sync state when switching sessions.
  useEffect(() => {
    clearRetryTimer();
    const cached = runtimeMemoryCache.getSessionMessages(sessionKey);
    const cachedList = cached ? cached.messages : [];
    messagesRef.current = cachedList;
    setMessageState({ key: sessionKey, list: cachedList });
    setOptimisticUserMsgs([]);
    const shouldShowLoading = !cached;
    loadingMessagesRef.current = shouldShowLoading;
    setLoadingMessages(shouldShowLoading);
    lastLoadParamsSigRef.current = "";
    loadInFlightRef.current = false;
    setPendingRewind(null);
    setLiveConfig(initialConfigFromSummary(session));
    liveWsEpochRef.current += 1;
    setProjectionState({
      key: sessionKey,
      data: createInitialLiveProjectionState(session.status),
    });
    prevPropStatusRef.current = { key: sessionKey, status: session.status };
    prevEffectiveStatusRef.current = { key: sessionKey, status: session.status };
    queueSyncRef.current = resetPromptQueueSync(queueSyncRef.current);
    setPromptQueue(EMPTY_PROMPT_QUEUE_STATE);
    setDismissedErrorKey("");
    setDismissBusy(false);
    setLastSignalAtSec(
      session.status === "running"
        ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
        : 0
    );
    setAvailableCommands([]);
    lastMarkedRef.current = "";
    markInFlightRef.current = "";
    return () => {
      clearRetryTimer();
    };
  }, [clearRetryTimer, sessionKey]);

  // Warm re-attach on open, reconnect (syncGeneration), or control_mode transition.
  // Deliberately exclude pending_interaction_count so in-flight RPCs never race/overwrite newer WS events.
  useEffect(() => {
    void loadLiveState();
  }, [loadLiveState, syncGeneration, session.control_mode]);

  // Reconcile summary status when no monotonic live_revision stream governs this session.
  useEffect(() => {
    const prev = prevPropStatusRef.current;
    if (prev.key !== sessionKey || prev.status !== session.status) {
      prevPropStatusRef.current = { key: sessionKey, status: session.status };
      updateProjection((curr) => reconcileSummaryStatus(curr, session.status));
    }
  }, [sessionKey, session.status, updateProjection]);

  // Clear stale optimistic user bubbles when an active turn transitions to idle/error/background_running
  // (e.g., commands like /compact that complete without persisting a user message on disk).
  useEffect(() => {
    const prev = prevEffectiveStatusRef.current;
    const wasActive =
      prev.key === sessionKey &&
      (prev.status === "running" ||
        prev.status === "waiting_input" ||
        prev.status === "cancelling");
    const isTerminal =
      effectiveStatus === "idle" ||
      effectiveStatus === "error" ||
      effectiveStatus === "background_running";
    if (wasActive && isTerminal) {
      setOptimisticUserMsgs([]);
    }
    prevEffectiveStatusRef.current = { key: sessionKey, status: effectiveStatus };
  }, [effectiveStatus, sessionKey]);

  // Keep liveConfig synchronized with cross-device session.updated broadcasts and silence clock.
  useEffect(() => {
    setLiveConfig((prev) => ({
      ...prev,
      ...(session.permission_mode ? { permission_mode: session.permission_mode } : {}),
      ...(session.model ? { current_model: session.model } : {}),
      ...(session.effort ? { current_effort: session.effort } : {}),
      ...(session.agent_mode ? { current_agent_mode: session.agent_mode } : {}),
    }));
    if (
      effectiveStatus === "idle" ||
      effectiveStatus === "error" ||
      effectiveStatus === "background_running"
    ) {
      setLastSignalAtSec(0);
    } else if (effectiveStatus === "running") {
      setDismissedErrorKey("");
      const candidate = session.last_activity_at || session.running_since || 0;
      setLastSignalAtSec((prev) => {
        if (candidate > 0) return Math.max(prev, candidate);
        return prev > 0 ? prev : Math.floor(Date.now() / 1000);
      });
    }
  }, [
    session.permission_mode,
    session.model,
    session.effort,
    session.agent_mode,
    effectiveStatus,
    session.last_activity_at,
    session.running_since,
  ]);

  // Subscribe to real-time interaction & streaming events for this session.
  // Coalesce high-frequency non-terminal `session.live_update` streaming frames per animation frame
  // so burst deltas never trigger multiple synchronous commits in a single paint frame.
  useEffect(() => {
    let pendingLiveUpdates: SessionLiveUpdateEvent[] = [];
    let rafId: number | null = null;

    const flushPendingLiveUpdates = () => {
      rafId = null;
      if (pendingLiveUpdates.length === 0) return;
      const batch = pendingLiveUpdates;
      pendingLiveUpdates = [];
      let shouldClearDismissedError = false;
      let shouldBumpSignal = false;
      let latestCommands: SlashCommand[] | undefined;

      updateProjection((prev) => {
        let next = prev;
        for (const ev of batch) {
          next = applyLiveUpdateEvent(next, ev);
        }
        return next;
      });
      for (const ev of batch) {
        if (
          ev.activity?.phase === "error" ||
          (Boolean(ev.reset_stream) && isAbnormalOutcome(ev.outcome))
        ) {
          shouldClearDismissedError = true;
        }
        if (
          ev.status === "running" ||
          ev.status === "waiting_input" ||
          (ev.activity && ev.activity.phase !== "idle" && ev.activity.phase !== "error") ||
          (Array.isArray(ev.live_segments) && ev.live_segments.length > 0) ||
          (typeof ev.streaming_markdown === "string" && ev.streaming_markdown.length > 0)
        ) {
          shouldBumpSignal = true;
        }
        if (Array.isArray(ev.available_commands)) {
          latestCommands = ev.available_commands;
        }
      }
      if (shouldClearDismissedError) {
        setDismissedErrorKey("");
      }
      if (shouldBumpSignal) {
        const now = Math.floor(Date.now() / 1000);
        // 5s quantization avoids waking the composer/alert subtree every second
        // during streaming while staying 12x finer than the 60s stall threshold.
        setLastSignalAtSec((prev) => (prev > 0 && now - prev < 5 ? prev : now));
      }
      if (latestCommands) {
        setAvailableCommands(latestCommands);
      }
    };

    const unsubscribe = client.subscribeEvent((frame) => {
      if (frame.type !== "event") return;
      if (frame.action === "session.interaction_requested") {
        const ev = frame.payload as InteractionRequestedEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        if (isAbortingSession(abortStateRef.current, sessionKey)) {
          return;
        }
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        flushPendingLiveUpdates();
        updateProjection((prev) => applyInteractionRequestedEvent(prev, ev));
      } else if (frame.action === "session.interaction_resolved") {
        const ev = frame.payload as InteractionResolvedEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        flushPendingLiveUpdates();
        updateProjection((prev) => applyInteractionResolvedEvent(prev, ev));
      } else if (frame.action === "session.live_update") {
        const ev = frame.payload as SessionLiveUpdateEvent | undefined;
        const mid = ev?.machine_id || frame.machine_id;
        if (
          mid !== session.machine_id ||
          ev?.agent_type !== session.agent_type ||
          ev?.session_id !== session.session_id
        ) {
          return;
        }
        liveWsEpochRef.current += 1;
        const isTerminalOrCancelEv =
          ev.status === "idle" ||
          ev.status === "error" ||
          ev.status === "background_running" ||
          ev.status === "cancelling" ||
          Boolean(ev.reset_stream) ||
          Boolean(ev.outcome);
        if (
          !isTerminalOrCancelEv &&
          (shouldSuppressLiveUpdateWhileAborting(abortStateRef.current, sessionKey, ev) ||
            (isAbortingSession(abortStateRef.current, sessionKey) &&
              Array.isArray(ev.live_segments) &&
              ev.live_segments.length > 0))
        ) {
          if (Array.isArray(ev.available_commands)) {
            setAvailableCommands(ev.available_commands);
          }
          return;
        }
        pendingLiveUpdates.push(ev);
        const canBatchWithRaf =
          !isTerminalOrCancelEv &&
          ev.status === "running" &&
          typeof requestAnimationFrame === "function";
        if (canBatchWithRaf) {
          if (rafId === null) {
            rafId = requestAnimationFrame(flushPendingLiveUpdates);
          }
        } else {
          if (rafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(rafId);
          }
          flushPendingLiveUpdates();
        }
      } else if (frame.action === EventSessionQueueUpdated) {
        const ev = frame.payload as Partial<SessionQueueUpdatedEvent> | undefined;
        if (!matchesQueueEventSession(frame.machine_id, ev, session)) {
          return;
        }
        queueSyncRef.current = recordQueueEventSync(queueSyncRef.current);
        setPromptQueue(applyQueueUpdatedEvent(ev));
      }
    });

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      pendingLiveUpdates = [];
      unsubscribe();
    };
  }, [
    abortStateRef,
    client,
    session.agent_type,
    session.machine_id,
    session.session_id,
    sessionKey,
    updateProjection,
  ]);

  useEffect(() => {
    const loadTriggerSig = [
      sessionKey,
      session.last_content_seq,
      session.last_user_seq ?? "",
      session.content_hash ?? "",
      session.status,
      effectiveStatus,
      session.last_completed_at ?? "",
      session.preview ?? "",
      syncGeneration,
    ].join("\0");
    if (lastLoadParamsSigRef.current === loadTriggerSig) {
      return;
    }
    const prevSig = lastLoadParamsSigRef.current;
    lastLoadParamsSigRef.current = loadTriggerSig;
    // Avoid cancelling/restarting an already in-flight initial load solely because
    // live state promoted effectiveStatus to "running" with identical content markers.
    if (loadInFlightRef.current && prevSig) {
      const prevParts = prevSig.split("\0");
      const contentMarkersUnchanged =
        prevParts[0] === sessionKey &&
        prevParts[1] === String(session.last_content_seq) &&
        prevParts[2] === String(session.last_user_seq ?? "") &&
        prevParts[3] === (session.content_hash ?? "") &&
        prevParts[6] === String(session.last_completed_at ?? "") &&
        prevParts[7] === (session.preview ?? "") &&
        prevParts[8] === String(syncGeneration);
      const isNonTerminalStatusPulse =
        effectiveStatus === "running" ||
        effectiveStatus === "waiting_input" ||
        effectiveStatus === "cancelling";
      if (contentMarkersUnchanged && isNonTerminalStatusPulse) {
        return;
      }
    }
    void loadMessages();
  }, [
    loadMessages,
    sessionKey,
    session.last_content_seq,
    session.last_user_seq,
    session.content_hash,
    session.status,
    effectiveStatus,
    session.last_completed_at,
    session.preview,
    syncGeneration,
  ]);

  // Reset silence clock when new messages arrive for the active running session.
  const prevMsgSigRef = useRef<string>("");
  useEffect(() => {
    const lastSeq = messages.length > 0 ? messages[messages.length - 1].seq : 0;
    const sig = `${sessionKey}:${messages.length}:${lastSeq}:${session.content_hash ?? ""}`;
    if (
      prevMsgSigRef.current &&
      prevMsgSigRef.current.startsWith(`${sessionKey}:`) &&
      prevMsgSigRef.current !== sig
    ) {
      if (effectiveStatus === "running") {
        setLastSignalAtSec(Math.floor(Date.now() / 1000));
      }
    }
    prevMsgSigRef.current = sig;
  }, [messages, session.content_hash, effectiveStatus, sessionKey]);

  // Stall ticking is intentionally localized inside `SessionAlertBanners` so
  // `SessionChatView` & `SessionMessageList` perform 0 renders while a turn runs silently.

  const autoMarkReadTargetSeq = useMemo(() => {
    if (!effectiveVisible || messageState.key !== sessionKey) return null;
    return computeAutoMarkReadSeq({
      session,
      summaryStatus,
      messages: messageState.list,
    });
  }, [
    effectiveVisible,
    messageState,
    session,
    sessionKey,
    summaryStatus,
  ]);

  useEffect(() => {
    if (!effectiveVisible || autoMarkReadTargetSeq === null) return;
    const targetSeq = autoMarkReadTargetSeq;

    const markKey = `${sessionKey}:${targetSeq}:${session.content_hash ?? ""}`;
    if (lastMarkedRef.current === markKey || markInFlightRef.current === markKey) {
      return;
    }

    let cancelled = false;
    markInFlightRef.current = markKey;

    void (async () => {
      try {
        const markResp = await client.rpc(session.machine_id, ActionMarkRead, {
          agent: session.agent_type,
          session_id: session.session_id,
          seq: targetSeq,
        });
        if (cancelled) return;
        if (!markResp.error) {
          lastMarkedRef.current = markKey;
          onSessionChangedRef.current();
        }
      } catch {
        // retry cleanly on next render
      } finally {
        if (markInFlightRef.current === markKey) {
          markInFlightRef.current = "";
        }
      }
    })();

    return () => {
      cancelled = true;
      if (markInFlightRef.current === markKey) {
        markInFlightRef.current = "";
      }
    };
  }, [
    autoMarkReadTargetSeq,
    client,
    effectiveVisible,
    session.agent_type,
    session.content_hash,
    session.machine_id,
    session.session_id,
    sessionKey,
  ]);

  const isActiveTurn =
    effectiveStatus === "running" ||
    effectiveStatus === "waiting_input" ||
    effectiveStatus === "cancelling" ||
    pendingInteractions.length > 0;

  const hasAbnormalOutcome = isAbnormalOutcome(projection.lastOutcome);
  const effectiveErrorMsg =
    effectiveStatus === "error"
      ? liveError?.message ||
        projection.lastOutcome?.error ||
        session.last_error ||
        t("chat.alert.unexpectedDefault")
      : liveError?.message || projection.lastOutcome?.error || "";
  const effectiveErrorAt =
    effectiveStatus === "error"
      ? liveError?.at || projection.lastOutcome?.occurred_at || session.last_error_at
      : liveError?.at || projection.lastOutcome?.occurred_at;
  const errorInstanceKey = `${sessionKey}:${effectiveErrorAt ?? 0}:${projection.lastOutcome?.state ?? ""}:${projection.lastOutcome?.stop_reason ?? ""}:${effectiveErrorMsg}`;
  const showTerminalError =
    !isActiveTurn &&
    (effectiveStatus === "error" || Boolean(liveError?.message) || hasAbnormalOutcome) &&
    dismissedErrorKey !== errorInstanceKey;

  const stallState = useMemo(
    () =>
      computeStallState({
        status: summaryStatus,
        hasPendingInteractions: pendingInteractions.length > 0,
        lastSignalAtSec,
        nowSec: Math.floor(Date.now() / 1000),
      }),
    [summaryStatus, pendingInteractions.length, lastSignalAtSec]
  );

  const handleDismissError = useCallback(async () => {
    if (dismissBusy) return;
    const capturedKey = sessionKey;
    const prevDismissed = dismissedErrorKey;
    const prevProjection = projectionRef.current;

    liveReqSeqRef.current += 1;
    setDismissBusy(true);
    onErrorRef.current("");
    setDismissedErrorKey(errorInstanceKey);
    updateProjection(applyDismissError);

    const restoreOnFailure = (msg: string) => {
      if (unmountedRef.current || activeSessionKeyRef.current !== capturedKey) return;
      setDismissedErrorKey(prevDismissed);
      updateProjection(() => prevProjection);
      onErrorRef.current(msg);
    };

    try {
      if (onDismissError) {
        const errMsg = await onDismissError(session);
        if (typeof errMsg === "string" && errMsg) {
          restoreOnFailure(errMsg);
          return;
        }
      } else {
        const resp =
          typeof client.dismissError === "function"
            ? await client.dismissError(session.machine_id, session.agent_type, session.session_id)
            : await client.rpc<{ ok: boolean }>(session.machine_id, ActionDismissError, {
                agent: session.agent_type,
                session_id: session.session_id,
              });
        if (resp.error) {
          restoreOnFailure(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        onSessionChangedRef.current();
      }
    } catch (e) {
      restoreOnFailure(e instanceof Error ? e.message : t("chat.view.errDismissError"));
    } finally {
      if (!unmountedRef.current && activeSessionKeyRef.current === capturedKey) {
        setDismissBusy(false);
      }
    }
  }, [
    activeSessionKeyRef,
    client,
    dismissBusy,
    dismissedErrorKey,
    errorInstanceKey,
    onDismissError,
    session,
    sessionKey,
    t,
    unmountedRef,
    updateProjection,
  ]);

  return {
    messageState,
    messages,
    messagesRef,
    visibleOptimisticUserMsgs,
    loadingMessages,
    loadMessages,
    loadLiveState,
    appendOptimisticUserMessageForSend,
    clearOptimisticUserMessages,
    liveConfig,
    setLiveConfig,
    projection,
    updateProjection,
    effectiveStatus,
    summaryStatus,
    isActiveTurn,
    pendingInteractions,
    liveActivity,
    displayTail,
    availableCommands,
    pendingRewind,
    setPendingRewind,
    promptQueue,
    beginQueueMutationSync,
    commitSendPromptQueueMutation,
    commitQueueActionMutation,
    clearDismissedError,
    markSignalNow,
    showTerminalError,
    effectiveErrorMsg,
    effectiveErrorAt,
    dismissBusy,
    lastSignalAtSec,
    stallState,
    handleDismissError,
  };
}
