import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionDismissError,
  ActionMarkRead,
  type ContentMessage,
  type HydraClient,
  type SessionSummary,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  applyDismissError,
  isAbnormalOutcome,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import { computeStallState, type StallState } from "../../utils/stallDetection.js";
import { computeAutoMarkReadSeq } from "./sessionLiveSyncHelpers.js";

export interface UseSessionLiveSideEffectsParams {
  client: HydraClient;
  session: SessionSummary;
  sessionKey: string;
  effectiveVisible: boolean;
  messageState: { key: string; list: ContentMessage[] };
  messages: ContentMessage[];
  effectiveStatus: string;
  summaryStatus: SessionSummary["status"];
  projection: LiveProjectionState;
  projectionRef: React.RefObject<LiveProjectionState>;
  updateProjection: (updater: (prev: LiveProjectionState) => LiveProjectionState) => void;
  liveReqSeqRef: React.MutableRefObject<number>;
  activeSessionKeyRef: React.RefObject<string>;
  unmountedRef: React.RefObject<boolean>;
  onSessionChangedRef: React.RefObject<() => void>;
  onErrorRef: React.RefObject<(msg: string) => void>;
  onDismissError?: (s: SessionSummary) => Promise<string | null> | void;
  dismissedErrorKey: string;
  setDismissedErrorKey: React.Dispatch<React.SetStateAction<string>>;
  lastSignalAtSec: number;
  setLastSignalAtSec: React.Dispatch<React.SetStateAction<number>>;
  t: TranslateFn;
}

export interface UseSessionLiveSideEffectsResult {
  isActiveTurn: boolean;
  showTerminalError: boolean;
  effectiveErrorMsg: string;
  effectiveErrorAt: number | undefined;
  dismissBusy: boolean;
  stallState: StallState;
  handleDismissError: () => Promise<void>;
}

export function useSessionLiveSideEffects({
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
}: UseSessionLiveSideEffectsParams): UseSessionLiveSideEffectsResult {
  const [dismissBusy, setDismissBusy] = useState(false);
  const lastMarkedRef = useRef<string>("");
  const markInFlightRef = useRef<string>("");
  const prevMsgSigRef = useRef<string>("");

  useEffect(() => {
    setDismissBusy(false);
    lastMarkedRef.current = "";
    markInFlightRef.current = "";
  }, [sessionKey]);

  useEffect(() => {
    const lastSeq = messages.length > 0 ? messages[messages.length - 1].seq : 0;
    const sig = `${sessionKey}:${messages.length}:${lastSeq}:${session.content_hash ?? ""}`;
    if (
      prevMsgSigRef.current &&
      prevMsgSigRef.current.startsWith(`${sessionKey}:`) &&
      prevMsgSigRef.current !== sig &&
      effectiveStatus === "running"
    ) {
      setLastSignalAtSec(Math.floor(Date.now() / 1000));
    }
    prevMsgSigRef.current = sig;
  }, [messages, session.content_hash, effectiveStatus, sessionKey, setLastSignalAtSec]);

  const autoMarkReadTargetSeq = useMemo(() => {
    if (!effectiveVisible || messageState.key !== sessionKey) return null;
    return computeAutoMarkReadSeq({ session, summaryStatus, messages: messageState.list });
  }, [effectiveVisible, messageState, session, sessionKey, summaryStatus]);

  useEffect(() => {
    if (!effectiveVisible || autoMarkReadTargetSeq === null) return;
    const targetSeq = autoMarkReadTargetSeq;
    const markKey = `${sessionKey}:${targetSeq}:${session.content_hash ?? ""}`;
    if (lastMarkedRef.current === markKey || markInFlightRef.current === markKey) return;
    let cancelled = false;
    markInFlightRef.current = markKey;
    void (async () => {
      try {
        const markResp = await client.rpc(session.machine_id, ActionMarkRead, {
          agent: session.agent_type,
          session_id: session.session_id,
          seq: targetSeq,
        });
        if (!cancelled && !markResp.error) {
          lastMarkedRef.current = markKey;
          onSessionChangedRef.current();
        }
      } catch {
        // retry cleanly on next render
      } finally {
        if (markInFlightRef.current === markKey) markInFlightRef.current = "";
      }
    })();
    return () => {
      cancelled = true;
      if (markInFlightRef.current === markKey) markInFlightRef.current = "";
    };
  }, [
    autoMarkReadTargetSeq,
    client,
    effectiveVisible,
    onSessionChangedRef,
    session.agent_type,
    session.content_hash,
    session.machine_id,
    session.session_id,
    sessionKey,
  ]);

  const pendingInteractions = projection.pendingInteractions;
  const liveError = projection.lastError;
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
    liveReqSeqRef,
    onDismissError,
    onErrorRef,
    onSessionChangedRef,
    projectionRef,
    session,
    sessionKey,
    setDismissedErrorKey,
    t,
    unmountedRef,
    updateProjection,
  ]);

  return {
    isActiveTurn,
    showTerminalError,
    effectiveErrorMsg,
    effectiveErrorAt,
    dismissBusy,
    stallState,
    handleDismissError,
  };
}
