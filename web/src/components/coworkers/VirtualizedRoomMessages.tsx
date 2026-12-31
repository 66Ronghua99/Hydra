import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { WorkroomMessage } from "@hydra/protocol";
import {
  cancelVirtualizerScroll,
  measureVisibleElement,
  syncVirtualizerViewport,
  useMeasuredScrollMargin,
  useVirtualizerScrollSync,
} from "../../lib/useVirtualizerScrollSync.js";
import { renderVirtualizedNormalFlowList } from "../../lib/virtualizedListLayout.js";
import type { RoomFeedVirtualizerBridge } from "./useRoomFeedScrollNavigation.js";
import { isRosterSystemNoticeMessage } from "./workGroupHelpers.js";

const ROOM_MESSAGE_GAP_PX = 12;

function estimateRoomMessageHeight(msg: WorkroomMessage | undefined): number {
  if (!msg) return 110;
  if (msg.kind === "context_refresh") {
    return msg.sender_type === "system" ? 34 : 44;
  }
  if (msg.kind === "system_notice" && isRosterSystemNoticeMessage(msg)) {
    return 44;
  }
  const len = msg.body_md.length;
  const attExtra = msg.attachments && msg.attachments.length > 0 ? 36 : 0;
  const refExtra = msg.ref_msg_id ? 48 : 0;
  return Math.min(620, Math.max(88, 64 + Math.ceil(len / 95) * 22 + attExtra + refExtra));
}

export interface VirtualizedRoomMessagesProps {
  messages: ReadonlyArray<WorkroomMessage>;
  timelineRef: React.MutableRefObject<HTMLDivElement | null>;
  virtualizerBridgeRef: React.MutableRefObject<RoomFeedVirtualizerBridge | null>;
  onVirtualSizeChange: () => void;
  isProgrammaticScrolling?: () => boolean;
  renderCard: (msg: WorkroomMessage) => React.ReactNode;
}

export function VirtualizedRoomMessages({
  messages,
  timelineRef,
  virtualizerBridgeRef,
  onVirtualSizeChange,
  isProgrammaticScrolling,
  renderCard,
}: VirtualizedRoomMessagesProps) {
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const getScrollElement = useCallback(() => timelineRef.current, [timelineRef]);
  const getInitialOffset = useCallback(
    () => timelineRef.current?.scrollTop ?? 0,
    [timelineRef]
  );
  const estimateSize = useCallback(
    (index: number) => estimateRoomMessageHeight(messagesRef.current[index]),
    []
  );
  const getItemKey = useCallback(
    (index: number) => messagesRef.current[index]?.id ?? index,
    []
  );

  const scrollMargin = useMeasuredScrollMargin(
    listContainerRef,
    getScrollElement,
    messages.length
  );

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement,
    initialOffset: getInitialOffset,
    estimateSize,
    getItemKey,
    measureElement: measureVisibleElement,
    overscan: 8,
    gap: ROOM_MESSAGE_GAP_PX,
    scrollMargin,
    scrollPaddingStart: 16,
    initialRect: { width: 800, height: 700 },
  });

  const { syncScrollOffset } = useVirtualizerScrollSync({
    virtualizer,
    getScrollElement,
    count: messages.length,
  });

  // Compensate scrollTop only for cards strictly ABOVE the visible viewport
  // (`item.end <= scrollOffset`) while reading scrolled-up history. Skipping
  // fold-spanning cards (`item.start < scrollOffset < item.end`) avoids yanking
  // the user's current reading position when a partially visible card resizes at
  // its bottom edge, and `isProgrammaticScrolling()` ensures jumps/sticky-bottom
  // never fight item measurements.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (isProgrammaticScrolling?.()) return false;
    return item.end <= (instance.scrollOffset ?? 0);
  };

  virtualizerBridgeRef.current = {
    getVisibleIndexRange: () => {
      const items = virtualizer.getVirtualItems();
      if (items.length === 0) return null;
      const el = timelineRef.current;
      const scrollTop = el?.scrollTop ?? 0;
      const scrollBottom = scrollTop + (el?.clientHeight ?? 700);
      let startIndex = items[0]!.index;
      let endIndex = items[items.length - 1]!.index;
      for (let i = 0; i < items.length; i++) {
        if (items[i]!.end > scrollTop) {
          startIndex = items[i]!.index;
          break;
        }
      }
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]!.start < scrollBottom) {
          endIndex = items[i]!.index;
          break;
        }
      }
      return { startIndex, endIndex };
    },
    getFirstVisibleAnchor: () => {
      const items = virtualizer.getVirtualItems();
      if (items.length === 0) return null;
      const scrollTop = timelineRef.current?.scrollTop ?? 0;
      const first = items.find((item) => item.end > scrollTop) ?? items[0]!;
      const msg = messages[first.index];
      if (!msg) return null;
      return {
        msgId: msg.id,
        offsetInItem: Math.max(0, scrollTop - first.start),
      };
    },
    scrollToIndex: (index, opts) => {
      virtualizer.scrollToIndex(index, opts);
    },
    scrollToEnd: (opts) => {
      virtualizer.scrollToEnd(opts);
    },
    cancelScroll: () => {
      cancelVirtualizerScroll(virtualizer);
    },
    measure: () => {
      virtualizer.measure();
    },
    syncScrollOffset,
  };

  useEffect(() => {
    return () => {
      virtualizerBridgeRef.current = null;
    };
  }, [virtualizerBridgeRef]);

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  useLayoutEffect(() => {
    onVirtualSizeChange();
    syncVirtualizerViewport(virtualizer, getScrollElement(), messagesRef.current.length);
  }, [totalSize, onVirtualSizeChange, virtualizer, getScrollElement]);

  return renderVirtualizedNormalFlowList({
    listContainerRef,
    virtualizer,
    virtualItems,
    totalSize,
    gapPx: ROOM_MESSAGE_GAP_PX,
    renderRow: (vItem) => {
      const msg = messages[vItem.index];
      return msg ? renderCard(msg) : null;
    },
  });
}
