import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionCloseCoworkerSetupSession,
  ActionGetCoworkerSetupSession,
  EventCoworkerSetupSessionUpdated,
  type CloseCoworkerSetupSessionResponse,
  type CoworkerSetupSessionState,
  type CoworkerSetupSessionUpdatedEvent,
  type CoworkerSummary,
  type GetCoworkerSetupSessionResponse,
  type HydraClient,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  isSetupSessionActive,
  mergeCoworkerSetupSession,
} from "./CoworkerSetupChatPanel.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";

export interface UseCoworkerSetupLifecycleOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworkerId: string;
  coworkerScopeRoot: string;
  summaryId: string;
  summaryScopeRoot: string;
  initialSetupSession?: CoworkerSetupSessionState | null;
  onClose: () => void;
  onRequestUnlock: () => void;
  onSetupSettled: () => void;
  onSetupDestroyed: (updatedSummary?: CoworkerSummary) => void;
  onSummaryUpdated?: (updatedSummary: CoworkerSummary) => void;
  onError: (message: string) => void;
  t: TranslateFn;
}

export function useCoworkerSetupLifecycle({
  client,
  vault,
  machineId,
  coworkerId,
  coworkerScopeRoot,
  summaryId,
  summaryScopeRoot,
  initialSetupSession = null,
  onClose,
  onRequestUnlock,
  onSetupSettled,
  onSetupDestroyed,
  onSummaryUpdated,
  onError,
  t,
}: UseCoworkerSetupLifecycleOptions) {
  const [setupSession, setSetupSession] =
    useState<CoworkerSetupSessionState | null>(initialSetupSession);
  const [loadingSetupSession, setLoadingSetupSession] = useState(false);
  const [showCloseGuard, setShowCloseGuard] = useState(false);
  const [destroyingOnClose, setDestroyingOnClose] = useState(false);

  const prevSetupStatusRef = useRef<string | null>(
    initialSetupSession?.status ?? null
  );
  const setupSessionRef = useRef<CoworkerSetupSessionState | null>(
    initialSetupSession
  );
  setupSessionRef.current = setupSession;

  const onSetupSettledRef = useRef(onSetupSettled);
  onSetupSettledRef.current = onSetupSettled;
  const onSetupDestroyedRef = useRef(onSetupDestroyed);
  onSetupDestroyedRef.current = onSetupDestroyed;
  const onSummaryUpdatedRef = useRef(onSummaryUpdated);
  onSummaryUpdatedRef.current = onSummaryUpdated;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  // Probe active ephemeral Setup Chat session & subscribe to live updates (machine+coworker+scope isolated)
  useEffect(() => {
    let alive = true;
    setShowCloseGuard(false);
    setDestroyingOnClose(false);
    if (!initialSetupSession) {
      setupSessionRef.current = null;
      setSetupSession(null);
    } else {
      setupSessionRef.current = initialSetupSession;
    }
    prevSetupStatusRef.current = initialSetupSession?.status ?? null;

    if (machineId && typeof client.rpc === "function") {
      setLoadingSetupSession(true);
      void client
        .rpc<GetCoworkerSetupSessionResponse>(
          machineId,
          ActionGetCoworkerSetupSession,
          {
            id: coworkerId,
            scope_root: coworkerScopeRoot || undefined,
          }
        )
        .then((resp) => {
          if (!alive) return;
          if (!resp.error && resp.payload) {
            const activeSess =
              resp.payload.active && resp.payload.session
                ? resp.payload.session
                : null;
            if (!activeSess) {
              // Do not clobber a newer session already started via WS/RPC while probe was in flight
              if (!setupSessionRef.current) {
                setSetupSession(null);
                prevSetupStatusRef.current = null;
              }
              return;
            }
            const merged = mergeCoworkerSetupSession(
              setupSessionRef.current,
              activeSess
            );
            setupSessionRef.current = merged;
            prevSetupStatusRef.current = merged?.status ?? null;
            setSetupSession((prev) => mergeCoworkerSetupSession(prev, activeSess));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (alive) setLoadingSetupSession(false);
        });
    }

    if (typeof client.subscribeEvent !== "function") {
      return () => {
        alive = false;
      };
    }

    const unsub = client.subscribeEvent((frame) => {
      if (!alive || frame.action !== EventCoworkerSetupSessionUpdated) return;
      const ev = frame.payload as CoworkerSetupSessionUpdatedEvent | undefined;
      if (!ev) return;
      if (
        ev.machine_id !== machineId ||
        ev.coworker_id !== coworkerId ||
        (ev.scope_root || "") !== (coworkerScopeRoot || "")
      ) {
        return;
      }

      if (ev.closed || !ev.session || ev.session.status === "closed") {
        setupSessionRef.current = null;
        setSetupSession(null);
        prevSetupStatusRef.current = null;
        onSetupSettledRef.current();
        return;
      }

      const prevSess = setupSessionRef.current;
      const merged = mergeCoworkerSetupSession(prevSess, ev.session);
      if (merged === prevSess) {
        return;
      }
      const prevStatus = prevSetupStatusRef.current ?? prevSess?.status ?? null;
      const nextStatus = merged?.status ?? null;
      setupSessionRef.current = merged;
      prevSetupStatusRef.current = nextStatus;
      setSetupSession((cur) => mergeCoworkerSetupSession(cur, ev.session!));

      const wasRunning =
        prevStatus === "running" || prevStatus === "waiting_input";
      const nowSettled = nextStatus === "idle" || nextStatus === "error";
      if (wasRunning && nowSettled) {
        onSetupSettledRef.current();
      }
    });

    return () => {
      alive = false;
      unsub();
    };
  }, [client, machineId, coworkerId, coworkerScopeRoot, initialSetupSession]);

  const hasActiveSetupSession = isSetupSessionActive(setupSession);
  const setupNeedsApproval =
    hasActiveSetupSession &&
    (setupSession.status === "waiting_input" ||
      (setupSession.pending_interactions?.length ?? 0) > 0);

  const handleRequestClose = useCallback(() => {
    if (hasActiveSetupSession) {
      setShowCloseGuard(true);
      return;
    }
    onClose();
  }, [hasActiveSetupSession, onClose]);

  const handleKeepRunningAndClose = useCallback(() => {
    setShowCloseGuard(false);
    onClose();
  }, [onClose]);

  const handleDestroyAndClose = async () => {
    if (destroyingOnClose) return;
    setDestroyingOnClose(true);
    onErrorRef.current("");
    const res =
      await dispatchSignedCoworkerAction<CloseCoworkerSetupSessionResponse>({
        client,
        vault,
        machineId,
        action: ActionCloseCoworkerSetupSession,
        payload: {
          id: summaryId,
          scope_root: summaryScopeRoot || undefined,
        },
        onRequestUnlock,
      });
    setDestroyingOnClose(false);
    if (res.locked) return;
    if (!res.ok) {
      setShowCloseGuard(false);
      onErrorRef.current(res.error ?? t("setupChat.errDestroy"));
      return;
    }
    setupSessionRef.current = null;
    prevSetupStatusRef.current = null;
    setSetupSession(null);
    setShowCloseGuard(false);
    if (res.payload?.coworker) {
      onSummaryUpdatedRef.current?.(res.payload.coworker);
    }
    onClose();
  };

  const handleSetupSessionChange = useCallback(
    (next: CoworkerSetupSessionState | null) => {
      if (next === null) {
        setupSessionRef.current = null;
        prevSetupStatusRef.current = null;
        setSetupSession(null);
        return;
      }
      const merged = mergeCoworkerSetupSession(setupSessionRef.current, next);
      setupSessionRef.current = merged;
      prevSetupStatusRef.current = merged?.status ?? null;
      setSetupSession((prev) => mergeCoworkerSetupSession(prev, next));
    },
    []
  );

  const handleSetupDestroyed = useCallback(
    (updatedSummary?: CoworkerSummary) => {
      setupSessionRef.current = null;
      setSetupSession(null);
      prevSetupStatusRef.current = null;
      onSetupDestroyedRef.current(updatedSummary);
    },
    []
  );

  return {
    setupSession,
    loadingSetupSession,
    showCloseGuard,
    setShowCloseGuard,
    destroyingOnClose,
    hasActiveSetupSession,
    setupNeedsApproval,
    handleRequestClose,
    handleKeepRunningAndClose,
    handleDestroyAndClose,
    handleSetupSessionChange,
    handleSetupDestroyed,
  };
}
