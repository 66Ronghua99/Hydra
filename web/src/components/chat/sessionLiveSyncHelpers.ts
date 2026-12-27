import type React from "react";
import {
  EventSessionQueueUpdated,
  type ContentMessage,
  type HydraClient,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type SessionConfigState,
  type SessionLiveUpdateEvent,
  type SessionQueueUpdatedEvent,
  type SessionSummary,
  type SlashCommand,
} from "@hydra/protocol";
import {
  applyInteractionRequestedEvent,
  applyInteractionResolvedEvent,
  applyLiveUpdateEvent,
  isAbnormalOutcome,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import {
  isAbortingSession,
  shouldSuppressLiveUpdateWhileAborting,
  type AbortState,
} from "../../utils/abortControl.js";
import {
  applyQueueUpdatedEvent,
  matchesQueueEventSession,
  recordQueueEventSync,
  type PromptQueueState,
  type PromptQueueSyncCursor,
} from "../../utils/promptQueue.js";
import { normalizePermissionMode } from "../../utils/permissionModes.js";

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
    allow_full_access: false,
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

export function shouldSkipRedundantMessageLoad(params: {
  loadInFlight: boolean;
  prevSig: string;
  sessionKey: string;
  session: Pick<
    SessionSummary,
    "last_content_seq" | "last_user_seq" | "content_hash" | "last_completed_at" | "preview"
  >;
  effectiveStatus: string;
  syncGeneration: number;
}): boolean {
  const { loadInFlight, prevSig, sessionKey, session, effectiveStatus, syncGeneration } = params;
  if (!loadInFlight || !prevSig) return false;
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
  return contentMarkersUnchanged && isNonTerminalStatusPulse;
}

export function subscribeSessionLiveEvents(params: {
  client: HydraClient;
  session: Pick<SessionSummary, "machine_id" | "agent_type" | "session_id">;
  sessionKey: string;
  abortStateRef: React.RefObject<AbortState>;
  liveWsEpochRef: React.MutableRefObject<number>;
  queueSyncRef: React.MutableRefObject<PromptQueueSyncCursor>;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  setDismissedErrorKey: React.Dispatch<React.SetStateAction<string>>;
  setLastSignalAtSec: React.Dispatch<React.SetStateAction<number>>;
  setAvailableCommands: React.Dispatch<React.SetStateAction<SlashCommand[]>>;
  setPromptQueue: React.Dispatch<React.SetStateAction<PromptQueueState>>;
}): () => void {
  const {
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
  } = params;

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
    if (shouldClearDismissedError) setDismissedErrorKey("");
    if (shouldBumpSignal) {
      const now = Math.floor(Date.now() / 1000);
      setLastSignalAtSec((prev) => (prev > 0 && now - prev < 5 ? prev : now));
    }
    if (latestCommands) setAvailableCommands(latestCommands);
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
      if (isAbortingSession(abortStateRef.current, sessionKey)) return;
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
        if (rafId === null) rafId = requestAnimationFrame(flushPendingLiveUpdates);
      } else {
        if (rafId !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(rafId);
        }
        flushPendingLiveUpdates();
      }
    } else if (frame.action === EventSessionQueueUpdated) {
      const ev = frame.payload as Partial<SessionQueueUpdatedEvent> | undefined;
      if (!matchesQueueEventSession(frame.machine_id, ev, session)) return;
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
}
