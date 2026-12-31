import React from "react";
import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";

export interface RenderVirtualizedNormalFlowListParams {
  listContainerRef: React.RefObject<HTMLDivElement | null>;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  virtualItems: ReadonlyArray<VirtualItem>;
  totalSize: number;
  gapPx: number;
  renderRow: (vItem: VirtualItem) => React.ReactNode;
}

/**
 * Renders virtualized rows inside a single normal-flow flex column positioned
 * with `paddingTop` (zero per-card `position: absolute` or large `translateY`),
 * avoiding macOS WKWebView/WebKit compositor tile eviction at large scroll
 * offsets while preserving exact flex-gap card spacing.
 */
export function renderVirtualizedNormalFlowList({
  listContainerRef,
  virtualizer,
  virtualItems,
  totalSize,
  gapPx,
  renderRow,
}: RenderVirtualizedNormalFlowListParams): React.ReactElement {
  const firstItemOffset =
    virtualItems.length > 0
      ? Math.max(0, virtualItems[0]!.start - virtualizer.options.scrollMargin)
      : 0;

  return (
    <div
      ref={listContainerRef}
      style={{
        minHeight: `${totalSize}px`,
        width: "100%",
        flexShrink: 0,
        overflowAnchor: "none",
      }}
    >
      {virtualItems.length > 0 && (
        <div
          style={{
            paddingTop: `${firstItemOffset}px`,
            display: "flex",
            flexDirection: "column",
            gap: `${gapPx}px`,
            overflowAnchor: "none",
          }}
        >
          {virtualItems.map((vItem) => {
            const content = renderRow(vItem);
            if (content === null || content === undefined) return null;
            return (
              <div
                key={vItem.key}
                data-index={vItem.index}
                ref={virtualizer.measureElement}
              >
                {content}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
