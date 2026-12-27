import React, { useEffect, useLayoutEffect } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { WorkroomMessage } from "@hydra/protocol";
import type { RoomFeedVirtualizerBridge } from "./useRoomFeedScrollNavigation.js";
import { isRosterSystemNoticeMessage } from "./workGroupHelpers.js";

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
  renderCard: (msg: WorkroomMessage) => React.ReactNode;
}

export function VirtualizedRoomMessages({
  messages,
  timelineRef,
  virtualizerBridgeRef,
  onVirtualSizeChange,
  renderCard,
}: VirtualizedRoomMessagesProps) {
  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => timelineRef.current,
    estimateSize: (index) => estimateRoomMessageHeight(messages[index]),
    getItemKey: (index) => messages[index]?.id ?? index,
    overscan: 8,
    gap: 12,
    initialRect: { width: 800, height: 700 },
  });

  // Compensate scrollTop when above-viewport cards expand/collapse (e.g., CodeBlock,
  // context_refresh summary, KaTeX/Mermaid/image async layout).
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    return item.start < (instance.scrollOffset ?? 0);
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
    measure: () => {
      virtualizer.measure();
    },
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
  }, [totalSize, onVirtualSizeChange]);

  return (
    <div
      style={{
        height: `${totalSize}px`,
        width: "100%",
        position: "relative",
        flexShrink: 0,
      }}
    >
      {virtualItems.map((vItem) => {
        const msg = messages[vItem.index];
        if (!msg) return null;
        return (
          <div
            key={vItem.key}
            data-index={vItem.index}
            ref={virtualizer.measureElement}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${vItem.start}px)`,
            }}
          >
            {renderCard(msg)}
          </div>
        );
      })}
    </div>
  );
}
