import React, { useEffect, useRef, useState } from "react";
import { Network, RefreshCw, Star, UserMinus, UserPlus, Users, X } from "lucide-react";
import {
  EventWorkroomMessage,
  type HydraClient,
  type WorkroomMessage,
  type WorkroomMessageEvent,
} from "@hydra/protocol";
import {
  ROSTER_TOAST_DURATION_MS,
  formatRosterEventCopy,
  isRosterSystemNoticeMessage,
} from "./workGroupHelpers.js";
import { useTranslation } from "../../i18n/index.js";

export interface WorkroomRosterToastProps {
  client: HydraClient;
  machineId: string;
  roomId: string;
  durationMs?: number;
}

interface ActiveRosterToast {
  msgId: number;
  message: WorkroomMessage;
}

/**
 * Non-blocking 6-second top-right toast for live Workroom roster changes
 * (`member_joined` / `member_left` / `group_imported` / `group_synced` / `lead_changed`).
 *
 * Strictly scoped to `(machineId, roomId)`, fires ONLY on live WebSocket
 * `EventWorkroomMessage` frames (never on historical loads), pauses auto-dismiss on hover,
 * and NEVER steals focus from the Workroom composer.
 */
export function WorkroomRosterToast({
  client,
  machineId,
  roomId,
  durationMs = ROSTER_TOAST_DURATION_MS,
}: WorkroomRosterToastProps) {
  const { t } = useTranslation();
  const [toast, setToast] = useState<ActiveRosterToast | null>(null);
  const [hovered, setHovered] = useState(false);

  const seenIdsRef = useRef<Set<number>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  // Clear immediately when switching machine or room
  useEffect(() => {
    clearTimer();
    seenIdsRef.current = new Set();
    setToast(null);
    setHovered(false);
  }, [machineId, roomId]);

  // Subscribe strictly to live EventWorkroomMessage frames
  useEffect(() => {
    if (!machineId || !roomId || typeof client.subscribeEvent !== "function") {
      return;
    }
    return client.subscribeEvent((frame) => {
      if (frame.type !== "event" || frame.action !== EventWorkroomMessage) {
        return;
      }
      const payload = frame.payload as WorkroomMessageEvent | undefined;
      if (!payload?.message || payload.room_id !== roomId) return;
      const evMachineId = payload.machine_id || frame.machine_id || "";
      if (evMachineId && evMachineId !== machineId) return;
      if (!isRosterSystemNoticeMessage(payload.message)) return;
      if (seenIdsRef.current.has(payload.message.id)) return;
      seenIdsRef.current.add(payload.message.id);
      setToast({ msgId: payload.message.id, message: payload.message });
    });
  }, [client, machineId, roomId]);

  // Auto-dismiss timer (paused on hover)
  useEffect(() => {
    clearTimer();
    if (!toast || hovered) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setToast(null);
    }, durationMs);
    return clearTimer;
  }, [toast, hovered, durationMs]);

  if (!toast) return null;

  const copy = formatRosterEventCopy(toast.message, t);
  const icon = (() => {
    switch (copy.kind) {
      case "member_left":
        return <UserMinus className="h-3.5 w-3.5 text-warning shrink-0" />;
      case "group_imported":
        return <Users className="h-3.5 w-3.5 text-accent-text shrink-0" />;
      case "group_synced":
        return <RefreshCw className="h-3.5 w-3.5 text-info shrink-0" />;
      case "lead_changed":
        return <Star className="h-3.5 w-3.5 text-accent-text fill-current shrink-0" />;
      case "org_updated":
        return <Network className="h-3.5 w-3.5 text-accent-text shrink-0" />;
      default:
        return <UserPlus className="h-3.5 w-3.5 text-success shrink-0" />;
    }
  })();

  return (
    <div className="pointer-events-none absolute top-3 right-3 z-20 max-w-[calc(100%-1.5rem)] sm:max-w-sm">
      <div
        role="status"
        aria-live="polite"
        data-testid="workroom-roster-toast"
        data-roster-event-kind={copy.kind}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className="pointer-events-auto rounded-xl border border-line-strong bg-elevated/95 backdrop-blur-xs shadow-lg px-3 py-2 flex items-start gap-2 text-xs text-fg"
      >
        <div className="mt-0.5">{icon}</div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="font-medium leading-snug break-words">{copy.headline}</div>
          {copy.notifiedLead && (
            <div className="text-[10.5px] text-fg-muted">
              {t("groups.rosterEvent.notifiedLead", { lead: `@${copy.notifiedLead}` })}
            </div>
          )}
        </div>
        <button
          type="button"
          tabIndex={-1}
          data-testid="workroom-roster-toast-dismiss"
          aria-label={t("common.dismiss")}
          onClick={() => {
            clearTimer();
            setToast(null);
          }}
          className="h-5 w-5 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg shrink-0"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
