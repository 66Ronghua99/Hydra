import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionGetSessionLiveState,
  ActionReadMessages,
  type ContentMessage,
  type HydraClient,
  type QueuedPromptActionResponse,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionLiveState,
  type SessionSummary,
  type SlashCommand,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  applyLiveStateRPC,
  createInitialLiveProjectionState,
  isLiveStateRPCFresh,
  isTerminalProjectionStatus,
  reconcileSummaryStatus,
  selectDisplayTail,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import { isAbortingSession, type AbortState } from "../../utils/abortControl.js";
import {
  appendOptimisticUserMessage,
  reconcileOptimisticUserMessages,
  type OptimisticUserMessage,
} from "../../utils/optimisticMessages.js";
import {
  EMPTY_PROMPT_QUEUE_STATE,
  applyQueueActionResponse,
  applyQueueFromLiveState,
  applySendPromptQueueResponse,
  beginLiveStateQueueSync,
  beginMutationQueueSync,
  commitLiveStateQueueSync,
  commitMutationQueueSync,
  createPromptQueueSyncCursor,
  resetPromptQueueSync,
  type MutationQueueSyncToken,
  type PromptQueueState,
  type PromptQueueSyncCursor,
} from "../../utils/promptQueue.js";
import type { StallState } from "../../utils/stallDetection.js";
import { captureCacheEpoch, isCacheEpochCurrent } from "../../cache/cacheLifecycle.js";
import { sessionMessagesCache } from "../../cache/sessionMessagesCache.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  areContentMessageListsEqual,
  initialConfigFromSummary,
  projectSummaryStatus,
  shouldSkipRedundantMessageLoad,
  subscribeSessionLiveEvents,
} from "./sessionLiveSyncHelpers.js";
import { useSessionLiveSideEffects } from "./useSessionLiveSideEffects.js";

export {
  computeAutoMarkReadSeq,
  initialConfigFromSummary,
  projectSummaryStatus,
} from "./sessionLiveSyncHelpers.js";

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
  machineOnline?: boolean;
  syncGeneration: number;
  abortStateRef: React.RefObject<AbortState>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  onSessionChanged: () => void;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  onRestorePendingRewindPrompt: (prompt: string) => void;
  onError: (msg: string) => void;
  t: TranslateFn;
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

function areLiveSegmentListsEqual(
  a: ReturnType<typeof selectDisplayTail>,
  b: ReturnType<typeof selectDisplayTail>
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.segment_id !== y.segment_id || x.markdown !== y.markdown || x.status !== y.status) {
      return false;
    }
  }
  return true;
}

export function useSessionLiveSync({
  client,
  session,
  sessionKey,
  machineOnline = true,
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
    const cached = sessionMessagesCache.getSessionMessages(sessionKey);
    return { key: sessionKey, list: cached ? cached.messages : [] };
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
    () => !sessionMessagesCache.getSessionMessages(sessionKey)
  );
  const loadingMessagesRef = useRef(loadingMessages);
  loadingMessagesRef.current = loadingMessages;
  const lastLoadParamsSigRef = useRef<string>("");
  const loadInFlightRef = useRef<boolean>(false);
  const [pendingRewind, setPendingRewind] = useState<PendingRewindState | null>(null);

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
        if (curr.key === sessionKey && next === base) return curr;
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
  const [dismissedErrorKey, setDismissedErrorKey] = useState("");
  const [lastSignalAtSec, setLastSignalAtSec] = useState<number>(() =>
    session.status === "running"
      ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
      : 0
  );
  const rawDisplayTail = useMemo(
    () => selectDisplayTail(messages, projection),
    [messages, projection]
  );
  const stableDisplayTailRef = useRef(rawDisplayTail);
  if (!areLiveSegmentListsEqual(stableDisplayTailRef.current, rawDisplayTail)) {
    stableDisplayTailRef.current = rawDisplayTail;
  }
  const displayTail = stableDisplayTailRef.current;
  const [availableCommands, setAvailableCommands] = useState<SlashCommand[]>([]);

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

  useEffect(() => clearRetryTimer, [clearRetryTimer]);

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

  const clearOptimisticUserMessages = useCallback(() => setOptimisticUserMsgs([]), []);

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
      if (queueCommit.applied) setPromptQueue(applyQueueActionResponse(payload));
    },
    []
  );

  const clearDismissedError = useCallback(() => setDismissedErrorKey(""), []);
  const markSignalNow = useCallback(() => setLastSignalAtSec(Math.floor(Date.now() / 1000)), []);

  const loadMessages = useCallback(
    async (isRetry = false) => {
      clearRetryTimer();
      const reqId = ++reqSeqRef.current;
      const cacheEpoch = captureCacheEpoch(session.machine_id);
      loadInFlightRef.current = true;
      try {
        const resp = await client.rpc<{ messages: ContentMessage[] }>(
          session.machine_id,
          ActionReadMessages,
          { agent: session.agent_type, session_id: session.session_id, before_seq: 0, limit: 80 }
        );
        if (
          unmountedRef.current ||
          activeSessionKeyRef.current !== sessionKey ||
          !isCacheEpochCurrent(session.machine_id, cacheEpoch)
        ) {
          return;
        }
        const isLatest = reqId === reqSeqRef.current;
        const isFirstPaintRescue =
          !isLatest && !resp.error && messagesRef.current.length === 0 && loadingMessagesRef.current;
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
              if (!unmountedRef.current && reqId === reqSeqRef.current) void loadMessages(true);
            }, 1500);
          }
          return;
        }
        const nextList = resp.payload?.messages ?? [];
        onErrorRef.current("");
        sessionMessagesCache.setSessionMessages(sessionKey, nextList, session.machine_id);
        if (!areContentMessageListsEqual(messagesRef.current, nextList)) {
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
          !isCacheEpochCurrent(session.machine_id, cacheEpoch)
        ) {
          return;
        }
        onErrorRef.current(e instanceof Error ? e.message : t("chat.view.errLoadMessages"));
        if (!isRetry) {
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (!unmountedRef.current && reqId === reqSeqRef.current) void loadMessages(true);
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
        { agent: session.agent_type, session_id: session.session_id }
      );
      if (unmountedRef.current || reqId !== liveReqSeqRef.current) return;
      if (!resp.error && resp.payload) {
        const payload = resp.payload;
        const aborting = isAbortingSession(abortStateRef.current, sessionKey);
        const isTerminalPayload = isTerminalProjectionStatus(payload.status);
        setLiveConfig(payload.config);
        const queueCommit = commitLiveStateQueueSync(queueSyncRef.current, liveQueueSync.token);
        queueSyncRef.current = queueCommit.cursor;
        if (queueCommit.applied) setPromptQueue(applyQueueFromLiveState(payload));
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
          setPendingRewind({ beforeSeq: payload.pending_rewind_before_seq, prompt: savedPrompt });
          if (savedPrompt) onRestorePendingRewindPromptRef.current(savedPrompt);
        } else {
          setPendingRewind(null);
        }
      }
    } catch {
      // keep existing fallback config on transient fetch failure
    }
  }, [abortStateRef, client, session.agent_type, session.machine_id, session.session_id, sessionKey, unmountedRef, updateProjection]);

  useEffect(() => {
    clearRetryTimer();
    const cached = sessionMessagesCache.getSessionMessages(sessionKey);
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
    setLastSignalAtSec(
      session.status === "running"
        ? session.last_activity_at || session.running_since || Math.floor(Date.now() / 1000)
        : 0
    );
    setAvailableCommands([]);
    return clearRetryTimer;
  }, [clearRetryTimer, sessionKey]);

  useEffect(() => {
    if (!machineOnline) return;
    void loadLiveState();
  }, [loadLiveState, machineOnline, syncGeneration, session.control_mode]);

  useEffect(() => {
    const prev = prevPropStatusRef.current;
    if (prev.key !== sessionKey || prev.status !== session.status) {
      prevPropStatusRef.current = { key: sessionKey, status: session.status };
      updateProjection((curr) => reconcileSummaryStatus(curr, session.status));
    }
  }, [sessionKey, session.status, updateProjection]);

  useEffect(() => {
    const prev = prevEffectiveStatusRef.current;
    const wasActive =
      prev.key === sessionKey &&
      (prev.status === "running" ||
        prev.status === "waiting_input" ||
        prev.status === "cancelling");
    if (wasActive && isTerminalProjectionStatus(effectiveStatus)) {
      setOptimisticUserMsgs([]);
    }
    prevEffectiveStatusRef.current = { key: sessionKey, status: effectiveStatus };
  }, [effectiveStatus, sessionKey]);

  useEffect(() => {
    setLiveConfig((prev) => ({
      ...prev,
      ...(session.permission_mode ? { permission_mode: session.permission_mode } : {}),
      ...(session.model ? { current_model: session.model } : {}),
      ...(session.effort ? { current_effort: session.effort } : {}),
      ...(session.agent_mode ? { current_agent_mode: session.agent_mode } : {}),
    }));
    if (isTerminalProjectionStatus(effectiveStatus)) {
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

  useEffect(
    () =>
      subscribeSessionLiveEvents({
        client,
        session,
        sessionKey,
        abortStateRef,
        liveWsEpochRef,
        queueSyncRef,
        updateProjection,
        setDismissedErrorKey,
        setLastSignalAtSec,
        setAvailableCommands,
        setPromptQueue,
      }),
    [abortStateRef, client, session.agent_type, session.machine_id, session.session_id, sessionKey, updateProjection]
  );

  useEffect(() => {
    if (!machineOnline) {
      clearRetryTimer();
      lastLoadParamsSigRef.current = "";
      return;
    }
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
    if (lastLoadParamsSigRef.current === loadTriggerSig) return;
    const prevSig = lastLoadParamsSigRef.current;
    lastLoadParamsSigRef.current = loadTriggerSig;
    if (
      shouldSkipRedundantMessageLoad({
        loadInFlight: loadInFlightRef.current,
        prevSig,
        sessionKey,
        session,
        effectiveStatus,
        syncGeneration,
      })
    ) {
      return;
    }
    void loadMessages();
  }, [
    clearRetryTimer,
    loadMessages,
    machineOnline,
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

  const sideEffects = useSessionLiveSideEffects({
    client,
    session,
    sessionKey,
    effectiveVisible,
    messageState,
    messages,
    effectiveStatus,
    summaryStatus,
    projection,
    projectionRef,
    updateProjection,
    liveReqSeqRef,
    activeSessionKeyRef,
    unmountedRef,
    onSessionChangedRef,
    onErrorRef,
    onDismissError,
    dismissedErrorKey,
    setDismissedErrorKey,
    lastSignalAtSec,
    setLastSignalAtSec,
    t,
  });

  return {
    messageState, messages, messagesRef, visibleOptimisticUserMsgs, loadingMessages,
    loadMessages, loadLiveState, appendOptimisticUserMessageForSend, clearOptimisticUserMessages,
    liveConfig, setLiveConfig, projection, updateProjection, effectiveStatus, summaryStatus,
    pendingInteractions, liveActivity, displayTail, availableCommands, pendingRewind,
    setPendingRewind, promptQueue, beginQueueMutationSync, commitSendPromptQueueMutation,
    commitQueueActionMutation, clearDismissedError, markSignalNow, lastSignalAtSec,
    ...sideEffects,
  };
}
