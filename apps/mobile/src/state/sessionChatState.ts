/**
 * Pure streaming chat state machine for `SessionChatScreen`.
 *
 * Keeps message history, optimistic user turns, real-time streaming deltas /
 * segments, live `thinking`/`tool` activity, pending interactions, config
 * state, abort transitions, and read-only machine guards deterministic and
 * directly unit-testable in Node Vitest.
 */
import {
  PermissionModeDefault,
  type ContentMessage,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type LiveActivity,
  type LiveSegment,
  type PendingInteraction,
  type SessionConfigState,
  type SessionLiveState,
  type SessionLiveUpdateEvent,
  type SessionSummary,
} from "@hydra/protocol/p2p";

export interface OptimisticChatMessage {
  localId: string;
  markdown: string;
  timestamp: number;
  baseUserCount: number;
}

export interface MobileChatDisplayItem {
  key: string;
  role: "user" | "assistant";
  markdown: string;
  timestamp: number;
  pending?: boolean;
  streaming?: boolean;
}

export interface SessionChatState {
  messages: ContentMessage[];
  optimisticMessages: OptimisticChatMessage[];
  liveSegments: LiveSegment[];
  streamingMarkdown: string;
  activity: LiveActivity | null;
  config: SessionConfigState;
  pendingInteractions: PendingInteraction[];
  effectiveStatus: string;
  liveRevision: number;
  lastError: string | null;
  isAborting: boolean;
}

export function createInitialSessionChatState(
  session: Pick<
    SessionSummary,
    "status" | "control_mode" | "permission_mode" | "model" | "effort" | "agent_mode" | "last_error"
  >
): SessionChatState {
  return {
    messages: [],
    optimisticMessages: [],
    liveSegments: [],
    streamingMarkdown: "",
    activity: null,
    config: {
      permission_mode: session.permission_mode || PermissionModeDefault,
      allow_full_access: false,
      current_model: session.model,
      available_models: [],
      current_effort: session.effort,
      available_efforts: [],
      current_agent_mode: session.agent_mode,
      available_agent_modes: [],
      runtime_active: session.control_mode === "native",
    },
    pendingInteractions: [],
    effectiveStatus: session.status || "idle",
    liveRevision: 0,
    lastError: session.status === "error" && session.last_error ? session.last_error : null,
    isAborting: false,
  };
}

export function isSessionStatusActive(status: string): boolean {
  return (
    status === "running" ||
    status === "waiting_input" ||
    status === "cancelling" ||
    status === "background_running"
  );
}

export function canSendChatPrompt(params: {
  machineMode: "control" | "readonly" | "";
  machineOnline: boolean;
  text: string;
  isSending: boolean;
}): { allowed: boolean; reason: "readonly" | "offline" | "empty" | "sending" | null } {
  if (!params.machineOnline) {
    return { allowed: false, reason: "offline" };
  }
  if (params.machineMode === "readonly") {
    return { allowed: false, reason: "readonly" };
  }
  if (params.isSending) {
    return { allowed: false, reason: "sending" };
  }
  if (!params.text.trim()) {
    return { allowed: false, reason: "empty" };
  }
  return { allowed: true, reason: null };
}

export function appendOptimisticPrompt(
  state: SessionChatState,
  localId: string,
  markdown: string,
  timestampSec: number
): SessionChatState {
  const userCount = state.messages.filter((m) => m.role === "user" && !m.pending).length;
  return {
    ...state,
    effectiveStatus: "running",
    lastError: null,
    isAborting: false,
    optimisticMessages: [
      ...state.optimisticMessages,
      {
        localId,
        markdown,
        timestamp: timestampSec,
        baseUserCount: userCount,
      },
    ],
  };
}

export function removeOptimisticPrompt(
  state: SessionChatState,
  localId: string
): SessionChatState {
  return {
    ...state,
    optimisticMessages: state.optimisticMessages.filter((m) => m.localId !== localId),
  };
}

export function applyMessagesHistory(
  state: SessionChatState,
  messages: ContentMessage[]
): SessionChatState {
  const persistedUserCount = messages.filter((m) => m.role === "user" && !m.pending).length;
  const remainingOptimistic = state.optimisticMessages.filter(
    (opt) => persistedUserCount <= opt.baseUserCount
  );
  return {
    ...state,
    messages,
    optimisticMessages: remainingOptimistic,
  };
}

export function applyLiveStateSnapshot(
  state: SessionChatState,
  live: SessionLiveState
): SessionChatState {
  const nextRev = live.live_revision ?? 0;
  if (nextRev > 0 && state.liveRevision > 0 && nextRev < state.liveRevision) {
    return state;
  }
  const nextStatus = live.status || state.effectiveStatus;
  const isTerminal = !isSessionStatusActive(nextStatus);
  const nextSegments = isTerminal ? [] : (live.live_segments ?? []);
  const nextStreaming = isTerminal ? "" : (live.streaming_markdown ?? "");
  const nextError =
    nextStatus === "error"
      ? live.last_error || live.last_outcome?.error || state.lastError
      : null;

  return {
    ...state,
    config: live.config ?? state.config,
    activity: isTerminal ? null : (live.activity ?? null),
    liveSegments: nextSegments,
    streamingMarkdown: nextStreaming,
    pendingInteractions: live.pending_interactions ?? [],
    effectiveStatus: nextStatus,
    liveRevision: Math.max(state.liveRevision, nextRev),
    lastError: nextError,
    isAborting: nextStatus === "cancelling",
  };
}

export function applyLiveUpdateEvent(
  state: SessionChatState,
  ev: SessionLiveUpdateEvent
): SessionChatState {
  const nextRev = ev.live_revision ?? 0;
  if (nextRev > 0 && state.liveRevision > 0 && nextRev < state.liveRevision) {
    return state;
  }

  const nextStatus = ev.status || state.effectiveStatus;
  const isTerminal =
    nextStatus === "idle" ||
    nextStatus === "error" ||
    Boolean(ev.outcome && ev.outcome.state !== "running");

  let nextSegments = state.liveSegments;
  let nextStreaming = state.streamingMarkdown;

  if (ev.reset_stream || isTerminal) {
    nextSegments = [];
    nextStreaming = "";
  } else {
    if (Array.isArray(ev.live_segments)) {
      nextSegments = ev.live_segments;
    }
    if (typeof ev.streaming_markdown === "string") {
      nextStreaming = ev.streaming_markdown;
    }
  }

  // While aborting, suppress late non-terminal text pulses.
  if (state.isAborting && !isTerminal && ev.status !== "cancelling") {
    return {
      ...state,
      liveRevision: Math.max(state.liveRevision, nextRev),
    };
  }

  let nextError = state.lastError;
  if (ev.outcome?.error) {
    nextError = ev.outcome.error;
  } else if (ev.activity?.phase === "error" && ev.activity.label) {
    nextError = ev.activity.label;
  } else if (nextStatus === "running" || nextStatus === "idle") {
    nextError = null;
  }

  return {
    ...state,
    liveSegments: nextSegments,
    streamingMarkdown: nextStreaming,
    activity: isTerminal ? null : (ev.activity !== undefined ? ev.activity : state.activity),
    effectiveStatus: nextStatus,
    liveRevision: Math.max(state.liveRevision, nextRev),
    lastError: nextError,
    isAborting: isTerminal ? false : state.isAborting || nextStatus === "cancelling",
  };
}

export function applyInteractionRequested(
  state: SessionChatState,
  ev: InteractionRequestedEvent
): SessionChatState {
  const exists = state.pendingInteractions.some(
    (item) => item.interaction_id === ev.interaction_id
  );
  const nextInteractions = exists
    ? state.pendingInteractions.map((item) =>
        item.interaction_id === ev.interaction_id ? ev : item
      )
    : [...state.pendingInteractions, ev];

  return {
    ...state,
    pendingInteractions: nextInteractions,
    effectiveStatus: ev.status || "waiting_input",
    liveRevision: Math.max(state.liveRevision, ev.live_revision ?? 0),
  };
}

export function applyInteractionResolved(
  state: SessionChatState,
  ev: InteractionResolvedEvent
): SessionChatState {
  const nextInteractions = state.pendingInteractions.filter(
    (item) => item.interaction_id !== ev.interaction_id
  );
  return {
    ...state,
    pendingInteractions: nextInteractions,
    effectiveStatus:
      ev.status ||
      (nextInteractions.length === 0 && state.effectiveStatus === "waiting_input"
        ? "running"
        : state.effectiveStatus),
    liveRevision: Math.max(state.liveRevision, ev.live_revision ?? 0),
  };
}

export function markAbortRequested(state: SessionChatState): SessionChatState {
  return {
    ...state,
    isAborting: true,
    effectiveStatus: "cancelling",
  };
}

export interface ScrollNearBottomMetrics {
  contentOffsetY: number;
  layoutHeight: number;
  contentHeight: number;
}

/**
 * Returns true when the chat viewport is within `thresholdPx` of the bottom
 * (or when content fits entirely within the viewport), preventing auto-scroll
 * from yanking the user back down while reading older history.
 */
export function isScrollNearBottom(
  metrics: ScrollNearBottomMetrics,
  thresholdPx: number = 48
): boolean {
  const distanceFromBottom =
    metrics.contentHeight - (metrics.contentOffsetY + metrics.layoutHeight);
  return distanceFromBottom <= thresholdPx;
}

export interface MonotonicRequestTracker {
  next: (scopeKey?: string) => { seq: number; scopeKey: string };
  isCurrent: (token: { seq: number; scopeKey: string }, activeScopeKey?: string) => boolean;
  invalidate: () => void;
}

/**
 * Guards async RPC responses against out-of-order arrival and cross-session
 * contamination when the user switches sessions or hosts mid-flight.
 */
export function createMonotonicRequestTracker(): MonotonicRequestTracker {
  let seq = 0;
  return {
    next: (scopeKey = "") => {
      seq += 1;
      return { seq, scopeKey };
    },
    isCurrent: (token, activeScopeKey = "") =>
      token.seq === seq && token.scopeKey === activeScopeKey,
    invalidate: () => {
      seq += 1;
    },
  };
}

/**
 * Keeps the user's selected host stable across background snapshot jitter and
 * only falls back to another online host if the currently selected host goes offline.
 */
export function selectFallbackOnlineMachine(
  currentMachineId: string,
  onlineMachineIds: readonly string[],
  preferredMachineId?: string | null
): string {
  if (currentMachineId && onlineMachineIds.includes(currentMachineId)) {
    return currentMachineId;
  }
  if (preferredMachineId && onlineMachineIds.includes(preferredMachineId)) {
    return preferredMachineId;
  }
  return onlineMachineIds[0] ?? "";
}

export function buildDisplayChatItems(state: SessionChatState): MobileChatDisplayItem[] {
  const items: MobileChatDisplayItem[] = [];

  for (const msg of state.messages) {
    if (!msg.markdown || !msg.markdown.trim()) continue;
    items.push({
      key: `msg-${msg.seq}-${msg.role}`,
      role: msg.role === "user" ? "user" : "assistant",
      markdown: msg.markdown,
      timestamp: msg.timestamp,
      pending: msg.pending,
    });
  }

  for (const opt of state.optimisticMessages) {
    items.push({
      key: `opt-${opt.localId}`,
      role: "user",
      markdown: opt.markdown,
      timestamp: opt.timestamp,
      pending: true,
    });
  }

  // Append active streaming content (prefer structured liveSegments, fall back to streamingMarkdown).
  if (state.liveSegments.length > 0) {
    const lastPersistedAssistant = [...state.messages]
      .reverse()
      .find((m) => m.role === "assistant" && !m.pending);
    for (const seg of state.liveSegments) {
      if (!seg.markdown || !seg.markdown.trim()) continue;
      if (
        lastPersistedAssistant &&
        lastPersistedAssistant.markdown.trim() === seg.markdown.trim()
      ) {
        continue;
      }
      items.push({
        key: `seg-${seg.segment_id}`,
        role: "assistant",
        markdown: seg.markdown,
        timestamp: seg.updated_at,
        streaming: seg.status !== "sealed",
      });
    }
  } else if (state.streamingMarkdown.trim()) {
    const lastPersistedAssistant = [...state.messages]
      .reverse()
      .find((m) => m.role === "assistant" && !m.pending);
    if (
      !lastPersistedAssistant ||
      lastPersistedAssistant.markdown.trim() !== state.streamingMarkdown.trim()
    ) {
      items.push({
        key: "live-stream",
        role: "assistant",
        markdown: state.streamingMarkdown,
        timestamp: state.activity?.updated_at ?? Math.floor(Date.now() / 1000),
        streaming: true,
      });
    }
  }

  return items;
}
