import { useCallback, type Dispatch, type SetStateAction } from "react";
import type {
  CreateWorkroomResponse,
  EditWorkroomMessageResponse,
  PostWorkroomMessageResponse,
  WithdrawWorkroomMessageResponse,
  WorkroomFeedFilter,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import {
  DEFAULT_WORKROOM_FEED_FILTER,
  matchesWorkroomFeedFilter,
} from "../lib/workroomFeedFilter.js";
import {
  appendUniqueWorkroomMessage,
  markRoomMessageSeen,
  mergePostMessageWorkroomSnapshot,
  mergeWorkroomInList,
  mergeWorkroomSummary,
  removeWorkroomMessage,
  replaceWorkroomMessage,
  unmarkRoomMessageSeen,
} from "../lib/workroomState.js";
import { buildWorkroomCacheKey, workroomCache } from "../cache/workroomCache.js";
import { saveWorkroomSnapshotToCache } from "./coworkersDataHelpers.js";

interface UseWorkroomMutationsOptions {
  activeMachineId: string;
  selectedWorkroomIdRef: { current: string | null };
  feedFilterRef: { current: WorkroomFeedFilter };
  hydratedSlotKeyRef: { current: string | null };
  workroomsInitializedForMachineRef: { current: string | null };
  seenMessageIdsByRoomRef: { current: Map<string, Set<number>> };
  setWorkrooms: Dispatch<SetStateAction<WorkroomSummary[]>>;
  setSelectedWorkroomId: Dispatch<SetStateAction<string | null>>;
  setSelectedWorkroomDetail: Dispatch<SetStateAction<WorkroomSummary | null>>;
  setMessages: Dispatch<SetStateAction<WorkroomMessage[]>>;
  setHasMoreMessages: Dispatch<SetStateAction<boolean>>;
  setFeedFilterState: Dispatch<SetStateAction<WorkroomFeedFilter>>;
  resetSchedules: () => void;
  applyEpochAdvanceIfNewer: (
    roomId: string,
    nextEpochMsgId: number,
    nextEpochCount?: number
  ) => void;
}

export function useWorkroomMutations({
  activeMachineId,
  selectedWorkroomIdRef,
  feedFilterRef,
  hydratedSlotKeyRef,
  workroomsInitializedForMachineRef,
  seenMessageIdsByRoomRef,
  setWorkrooms,
  setSelectedWorkroomId,
  setSelectedWorkroomDetail,
  setMessages,
  setHasMoreMessages,
  setFeedFilterState,
  resetSchedules,
  applyEpochAdvanceIfNewer,
}: UseWorkroomMutationsOptions) {
  const handleWorkroomUpdated = useCallback(
    (updated: WorkroomSummary) => {
      workroomsInitializedForMachineRef.current = activeMachineId;
      workroomCache.applyWorkroomUpdatedEvent(activeMachineId, updated);
      setWorkrooms((prev) => mergeWorkroomInList(prev, updated));
      if (selectedWorkroomIdRef.current === updated.id) {
        setSelectedWorkroomDetail((prev) =>
          prev && prev.id === updated.id ? mergeWorkroomSummary(prev, updated) : updated
        );
        const nextEpochMsgId = updated.feed_epoch_msg_id ?? 0;
        const nextEpochCount = updated.feed_epoch_count ?? 0;
        if (nextEpochMsgId > 0 || nextEpochCount > 0) {
          applyEpochAdvanceIfNewer(updated.id, nextEpochMsgId, nextEpochCount);
        }
      }
    },
    [
      activeMachineId,
      workroomsInitializedForMachineRef,
      selectedWorkroomIdRef,
      setWorkrooms,
      setSelectedWorkroomDetail,
      applyEpochAdvanceIfNewer,
    ]
  );

  const handleMessagePosted = useCallback(
    (resp: PostWorkroomMessageResponse) => {
      if (resp.message) {
        markRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.message.room_id,
          resp.message.id
        );
        workroomCache.applyWorkroomMessageEvent(
          activeMachineId,
          resp.message.room_id,
          resp.message
        );
        if (
          selectedWorkroomIdRef.current === resp.message.room_id &&
          matchesWorkroomFeedFilter(resp.message, feedFilterRef.current)
        ) {
          setMessages((prev) => appendUniqueWorkroomMessage(prev, resp.message));
        }
      }
      if (resp.workroom) {
        const incoming = resp.workroom;
        const postedMsgId = resp.message?.id;
        workroomsInitializedForMachineRef.current = activeMachineId;
        const cachedRoom = workroomCache.getWorkroom(
          activeMachineId,
          incoming.id,
          feedFilterRef.current
        )?.workroom;
        workroomCache.applyWorkroomUpdatedEvent(
          activeMachineId,
          mergePostMessageWorkroomSnapshot(cachedRoom, incoming, postedMsgId)
        );
        setWorkrooms((prev) => {
          const existing = prev.find((r) => r.id === incoming.id);
          return mergeWorkroomInList(
            prev,
            mergePostMessageWorkroomSnapshot(existing, incoming, postedMsgId)
          );
        });
        if (selectedWorkroomIdRef.current === incoming.id) {
          setSelectedWorkroomDetail((prev) =>
            mergePostMessageWorkroomSnapshot(prev, incoming, postedMsgId)
          );
        }
      }
    },
    [
      activeMachineId,
      seenMessageIdsByRoomRef,
      selectedWorkroomIdRef,
      feedFilterRef,
      workroomsInitializedForMachineRef,
      setMessages,
      setWorkrooms,
      setSelectedWorkroomDetail,
    ]
  );

  const handleMessageUpdated = useCallback(
    (resp: EditWorkroomMessageResponse) => {
      if (resp.message) {
        workroomCache.applyWorkroomMessageUpdatedEvent(
          activeMachineId,
          resp.message.room_id,
          resp.message
        );
        if (selectedWorkroomIdRef.current === resp.message.room_id) {
          setMessages((prev) =>
            matchesWorkroomFeedFilter(resp.message, feedFilterRef.current)
              ? replaceWorkroomMessage(prev, resp.message)
              : removeWorkroomMessage(prev, resp.message.id)
          );
        }
      }
      if (resp.workroom) {
        handleWorkroomUpdated(resp.workroom);
      }
    },
    [
      activeMachineId,
      selectedWorkroomIdRef,
      feedFilterRef,
      setMessages,
      handleWorkroomUpdated,
    ]
  );

  const handleMessageDeleted = useCallback(
    (resp: WithdrawWorkroomMessageResponse) => {
      if (resp.room_id && resp.message_id) {
        unmarkRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.room_id,
          resp.message_id
        );
        workroomCache.applyWorkroomMessageDeletedEvent(
          activeMachineId,
          resp.room_id,
          resp.message_id
        );
        if (selectedWorkroomIdRef.current === resp.room_id) {
          setMessages((prev) => removeWorkroomMessage(prev, resp.message_id));
        }
      }
      if (resp.workroom) {
        handleWorkroomUpdated(resp.workroom);
      }
    },
    [
      activeMachineId,
      seenMessageIdsByRoomRef,
      selectedWorkroomIdRef,
      setMessages,
      handleWorkroomUpdated,
    ]
  );

  const handleWorkroomCreated = useCallback(
    (resp: CreateWorkroomResponse) => {
      if (!resp.workroom) return;
      workroomsInitializedForMachineRef.current = activeMachineId;
      setWorkrooms((prev) => mergeWorkroomInList(prev, resp.workroom));
      setSelectedWorkroomDetail(resp.workroom);
      setSelectedWorkroomId(resp.workroom.id);
      resetSchedules();
      if (resp.initial_message) {
        markRoomMessageSeen(
          seenMessageIdsByRoomRef.current,
          resp.workroom.id,
          resp.initial_message.id
        );
      }
      const initMsgs = resp.initial_message
        ? matchesWorkroomFeedFilter(resp.initial_message, DEFAULT_WORKROOM_FEED_FILTER)
          ? [resp.initial_message]
          : []
        : [];
      workroomCache.setRoomFeedFilter(
        activeMachineId,
        resp.workroom.id,
        DEFAULT_WORKROOM_FEED_FILTER
      );
      feedFilterRef.current = DEFAULT_WORKROOM_FEED_FILTER;
      setFeedFilterState(DEFAULT_WORKROOM_FEED_FILTER);
      setMessages(initMsgs);
      setHasMoreMessages(false);
      workroomCache.setLastSelectedWorkroom(activeMachineId, resp.workroom.id);
      saveWorkroomSnapshotToCache({
        machineId: activeMachineId,
        roomId: resp.workroom.id,
        filter: DEFAULT_WORKROOM_FEED_FILTER,
        workroom: resp.workroom,
        messages: initMsgs,
        referencedMessagesById: {},
        hasMore: false,
        appliedEpochMsgId: resp.workroom.feed_epoch_msg_id ?? 0,
        appliedEpochCount: resp.workroom.feed_epoch_count ?? 0,
        historyExpanded: false,
      });
      hydratedSlotKeyRef.current = activeMachineId
        ? buildWorkroomCacheKey(activeMachineId, resp.workroom.id, DEFAULT_WORKROOM_FEED_FILTER)
        : null;
    },
    [
      activeMachineId,
      workroomsInitializedForMachineRef,
      seenMessageIdsByRoomRef,
      feedFilterRef,
      hydratedSlotKeyRef,
      setWorkrooms,
      setSelectedWorkroomDetail,
      setSelectedWorkroomId,
      resetSchedules,
      setFeedFilterState,
      setMessages,
      setHasMoreMessages,
    ]
  );

  return {
    handleWorkroomUpdated,
    handleMessagePosted,
    handleMessageUpdated,
    handleMessageDeleted,
    handleWorkroomCreated,
  };
}
