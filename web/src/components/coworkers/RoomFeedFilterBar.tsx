import React from "react";
import { Loader2 } from "lucide-react";
import {
  WORKROOM_FEED_FILTERS,
  filterWorkroomMessages,
  type WorkroomFeedFilter,
} from "../../lib/workroomFeedFilter.js";
import type { TranslateFn } from "../../i18n/index.js";

export { filterWorkroomMessages };

export interface RoomFeedFilterBarProps {
  filter: WorkroomFeedFilter;
  totalMessageCount: number;
  loading?: boolean;
  isMobile?: boolean;
  t: TranslateFn;
  onChange: (next: WorkroomFeedFilter) => void;
}

function filterLabelKey(filter: WorkroomFeedFilter) {
  switch (filter) {
    case "owner":
      return "feed.filter.owner" as const;
    case "to_owner":
      return "feed.filter.toOwner" as const;
    case "from_owner":
      return "feed.filter.fromOwner" as const;
    case "all":
      return "feed.filter.all" as const;
  }
}

/**
 * Compact single-row segmented filter bar at the top of Room Feed (`<= 36px` tall,
 * zero horizontal overflow on desktop & 390px mobile).
 */
export function RoomFeedFilterBar({
  filter,
  totalMessageCount,
  loading = false,
  isMobile = false,
  t,
  onChange,
}: RoomFeedFilterBarProps) {
  const showAllCount = totalMessageCount > 0 && filter !== "all";

  return (
    <div
      data-testid="room-feed-filter-bar"
      className={`shrink-0 h-8 border-b border-line-subtle bg-surface-subtle/70 flex items-center justify-between gap-1.5 min-w-0 ${
        isMobile ? "px-2" : "px-3"
      }`}
    >
      <div
        role="tablist"
        aria-label={t("feed.filter.aria")}
        className="inline-flex items-center gap-0.5 rounded-lg border border-line-subtle bg-canvas/80 p-0.5 min-w-0 overflow-x-auto max-w-full"
      >
        {WORKROOM_FEED_FILTERS.map((mode) => {
          const active = filter === mode;
          return (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`room-feed-filter-${mode}`}
              onClick={() => onChange(mode)}
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-4 font-medium transition shrink-0 ${
                active
                  ? "bg-surface text-fg shadow-xs"
                  : "text-fg-muted hover:text-fg-secondary"
              }`}
            >
              <span>{t(filterLabelKey(mode))}</span>
              {mode === "all" && showAllCount && (
                <span
                  data-testid="room-feed-filter-all-count"
                  className="tabular-nums text-[10px] text-fg-muted"
                >
                  ({totalMessageCount})
                </span>
              )}
            </button>
          );
        })}
      </div>

      {loading && (
        <Loader2
          aria-label={t("feed.filter.loadingAria")}
          className="h-3 w-3 animate-spin text-fg-muted shrink-0"
        />
      )}
    </div>
  );
}
