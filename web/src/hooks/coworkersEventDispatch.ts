import {
  EventCoworkerDraftJobUpdated,
  EventCoworkerGroupsUpdated,
  EventCoworkerRosterUpdated,
  EventWorkroomDeleted,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomMessageDeleted,
  EventWorkroomMessageUpdated,
  EventWorkroomSchedulesUpdated,
  EventWorkroomUpdated,
  type CoworkerDraftJob,
  type CoworkerDraftJobEvent,
  type CoworkerGroup,
  type CoworkerGroupsUpdatedEvent,
  type CoworkerRosterUpdatedEvent,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type WireFrame,
  type WorkroomDeletedEvent,
  type WorkroomFeedFilter,
  type WorkroomMemberStatusEvent,
  type WorkroomMessage,
  type WorkroomMessageDeletedEvent,
  type WorkroomMessageEvent,
  type WorkroomMessageUpdatedEvent,
  type WorkroomSchedule,
  type WorkroomSchedulesUpdatedEvent,
  type WorkroomSummary,
  type WorkroomUpdatedEvent,
} from "@hydra/protocol";
import {
  appendUniqueWorkroomMessage,
  applyMemberStatusToWorkroom,
  applyWorkroomMessageToList,
  markRoomMessageSeen,
  mergeWorkroomInList,
  mergeWorkroomSummary,
  removeWorkroomMessage,
  replaceWorkroomMessage,
  unmarkRoomMessageSeen,
} from "../lib/workroomState.js";
import { workroomCache } from "../cache/workroomCache.js";
import { matchesWorkroomFeedFilter } from "../lib/workroomFeedFilter.js";
import { upsertDraftJobInList } from "./coworkersDataHelpers.js";

export interface CoworkersEventHandlers {
  getSelectedWorkroomId: () => string | null;
  getFeedFilter?: () => WorkroomFeedFilter;
  seenMessageIdsByRoom: Map<string, Set<number>>;
  markWorkroomsInitialized: (machineId: string) => void;
  setCoworkers: (coworkers: CoworkerSummary[]) => void;
  setGroups?: (groups: CoworkerGroup[]) => void;
  setGroupsSupported?: (supported: boolean) => void;
  setKnownScopes?: (scopes: CoworkerScopeSummary[]) => void;
  setDraftJobs?: (updater: (prev: CoworkerDraftJob[]) => CoworkerDraftJob[]) => void;
  onDraftJobCompleted?: (coworker: CoworkerSummary) => void;
  setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => void;
  setSelectedWorkroomDetail: (
    updater:
      | WorkroomSummary
      | null
      | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
  ) => void;
  setMessages: (updater: (prev: WorkroomMessage[]) => WorkroomMessage[]) => void;
  setWorkroomSchedules?: (
    updater: WorkroomSchedule[] | ((prev: WorkroomSchedule[]) => WorkroomSchedule[])
  ) => void;
  onWorkroomEpochAdvanced?: (
    roomId: string,
    nextEpochMsgId: number,
    nextEpochCount?: number
  ) => void;
  onWorkroomDeleted?: (roomId: string, needsBossCount?: number) => void;
}

export function dispatchCoworkersEventFrame(
  frame: WireFrame,
  activeMachineId: string,
  handlers: CoworkersEventHandlers
): boolean {
  if (frame.type !== "event") return false;
  const frameMachineId =
    (frame.payload as { machine_id?: string } | undefined)?.machine_id || frame.machine_id;
  if (frameMachineId && frameMachineId !== activeMachineId) return false;

  if (frame.action === EventCoworkerRosterUpdated) {
    const payload = frame.payload as CoworkerRosterUpdatedEvent | undefined;
    if (payload?.coworkers) {
      handlers.setCoworkers(payload.coworkers);
      if (Array.isArray(payload.known_scopes)) {
        handlers.setKnownScopes?.(payload.known_scopes);
      }
      return true;
    }
    return false;
  }

  if (frame.action === EventCoworkerGroupsUpdated) {
    const payload = frame.payload as CoworkerGroupsUpdatedEvent | undefined;
    if (Array.isArray(payload?.groups)) {
      handlers.setGroupsSupported?.(true);
      handlers.setGroups?.(payload.groups);
      return true;
    }
    return false;
  }

  if (frame.action === EventCoworkerDraftJobUpdated) {
    const payload = frame.payload as CoworkerDraftJobEvent | undefined;
    if (!payload?.job?.job_id) return false;
    handlers.setDraftJobs?.((prev) =>
      upsertDraftJobInList(prev, payload.job, Boolean(payload.removed))
    );
    if (payload.job.status === "completed" && payload.job.coworker) {
      handlers.onDraftJobCompleted?.(payload.job.coworker);
    }
    return true;
  }

  if (frame.action === EventWorkroomUpdated) {
    const payload = frame.payload as WorkroomUpdatedEvent | undefined;
    if (!payload?.workroom) return false;
    const updatedRoom = payload.workroom;
    handlers.markWorkroomsInitialized(activeMachineId);
    workroomCache.applyWorkroomUpdatedEvent(activeMachineId, updatedRoom);
    handlers.setWorkrooms((prev) => mergeWorkroomInList(prev, updatedRoom));
    if (handlers.getSelectedWorkroomId() === updatedRoom.id) {
      handlers.setSelectedWorkroomDetail((prev) =>
        prev && prev.id === updatedRoom.id ? mergeWorkroomSummary(prev, updatedRoom) : updatedRoom
      );
      const nextEpochMsgId = updatedRoom.feed_epoch_msg_id ?? 0;
      const nextEpochCount = updatedRoom.feed_epoch_count ?? 0;
      if (nextEpochMsgId > 0 || nextEpochCount > 0) {
        handlers.onWorkroomEpochAdvanced?.(updatedRoom.id, nextEpochMsgId, nextEpochCount);
      }
    }
    return true;
  }

  if (frame.action === EventWorkroomDeleted) {
    const payload = frame.payload as WorkroomDeletedEvent | undefined;
    if (!payload?.room_id) return false;
    handlers.markWorkroomsInitialized(activeMachineId);
    handlers.seenMessageIdsByRoom.delete(payload.room_id);
    workroomCache.deleteWorkroom(activeMachineId, payload.room_id);
    if (handlers.onWorkroomDeleted) {
      handlers.onWorkroomDeleted(payload.room_id, payload.needs_boss_count);
    } else {
      handlers.setWorkrooms((prev) => prev.filter((r) => r.id !== payload.room_id));
      if (handlers.getSelectedWorkroomId() === payload.room_id) {
        handlers.setSelectedWorkroomDetail(null);
        handlers.setMessages(() => []);
        handlers.setWorkroomSchedules?.([]);
      }
    }
    return true;
  }

  if (frame.action === EventWorkroomMessage) {
    const payload = frame.payload as WorkroomMessageEvent | undefined;
    if (!payload?.message || !payload.room_id) return false;
    const isNewMessage = markRoomMessageSeen(
      handlers.seenMessageIdsByRoom,
      payload.room_id,
      payload.message.id
    );
    workroomCache.applyWorkroomMessageEvent(
      activeMachineId,
      payload.room_id,
      payload.message
    );
    const activeFilter = handlers.getFeedFilter?.() ?? "all";
    if (handlers.getSelectedWorkroomId() === payload.room_id) {
      if (matchesWorkroomFeedFilter(payload.message, activeFilter)) {
        handlers.setMessages((prev) => appendUniqueWorkroomMessage(prev, payload.message));
      }
      if (isNewMessage) {
        handlers.setSelectedWorkroomDetail((prev) =>
          prev && prev.id === payload.room_id
            ? {
                ...prev,
                message_count: prev.message_count + 1,
                updated_at: Math.max(prev.updated_at, payload.message.created_at),
              }
            : prev
        );
      }
    }
    handlers.setWorkrooms((prev) =>
      applyWorkroomMessageToList(prev, payload.room_id, payload.message, isNewMessage)
    );
    return true;
  }

  if (frame.action === EventWorkroomMessageUpdated) {
    const payload = frame.payload as WorkroomMessageUpdatedEvent | undefined;
    if (!payload?.message || !payload.room_id) return false;
    workroomCache.applyWorkroomMessageUpdatedEvent(
      activeMachineId,
      payload.room_id,
      payload.message
    );
    const activeFilter = handlers.getFeedFilter?.() ?? "all";
    if (handlers.getSelectedWorkroomId() === payload.room_id) {
      handlers.setMessages((prev) =>
        matchesWorkroomFeedFilter(payload.message, activeFilter)
          ? replaceWorkroomMessage(prev, payload.message)
          : removeWorkroomMessage(prev, payload.message.id)
      );
    }
    return true;
  }

  if (frame.action === EventWorkroomMessageDeleted) {
    const payload = frame.payload as WorkroomMessageDeletedEvent | undefined;
    if (!payload?.room_id || !payload.message_id) return false;
    unmarkRoomMessageSeen(
      handlers.seenMessageIdsByRoom,
      payload.room_id,
      payload.message_id
    );
    workroomCache.applyWorkroomMessageDeletedEvent(
      activeMachineId,
      payload.room_id,
      payload.message_id
    );
    if (handlers.getSelectedWorkroomId() === payload.room_id) {
      handlers.setMessages((prev) => removeWorkroomMessage(prev, payload.message_id));
    }
    return true;
  }

  if (frame.action === EventWorkroomMemberStatus) {
    const payload = frame.payload as WorkroomMemberStatusEvent | undefined;
    if (!payload?.room_id || !payload.member?.coworker_id) return false;
    workroomCache.applyWorkroomMemberStatusEvent(activeMachineId, payload);
    handlers.setWorkrooms((prev) => prev.map((r) => applyMemberStatusToWorkroom(r, payload)));
    handlers.setSelectedWorkroomDetail((prev) =>
      prev ? applyMemberStatusToWorkroom(prev, payload) : prev
    );
    return true;
  }

  if (frame.action === EventWorkroomSchedulesUpdated) {
    const payload = frame.payload as WorkroomSchedulesUpdatedEvent | undefined;
    if (!payload?.room_id || !Array.isArray(payload.schedules)) return false;
    const activeCount = payload.schedules.filter((s) => s.enabled).length;
    handlers.setWorkrooms((prev) =>
      prev.map((r) =>
        r.id === payload.room_id ? { ...r, active_schedule_count: activeCount } : r
      )
    );
    handlers.setSelectedWorkroomDetail((prev) =>
      prev && prev.id === payload.room_id
        ? { ...prev, active_schedule_count: activeCount }
        : prev
    );
    if (handlers.getSelectedWorkroomId() === payload.room_id) {
      handlers.setWorkroomSchedules?.(payload.schedules);
    }
    return true;
  }

  return false;
}
