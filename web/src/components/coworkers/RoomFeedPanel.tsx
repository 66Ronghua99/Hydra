import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, ChevronUp, History, Loader2, RefreshCw, Users } from "lucide-react";
import {
  ActionAcknowledgeWorkroom,
  ActionArchiveWorkroom,
  ActionResumeWorkroom,
  ActionUnarchiveWorkroom,
  type EditWorkroomMessageResponse,
  type HydraClient,
  type ParsedFileLink,
  type PostWorkroomMessageResponse,
  type WriteSigner,
  type WithdrawWorkroomMessageResponse,
  type WorkroomActionResponse,
  type WorkroomFeedFilter,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import {
  getPrimaryWorkspacePath,
  shouldShowWorkroomActionBanner,
} from "./roomFeedHelpers.js";
import { useRoomFeedScrollNavigation } from "./useRoomFeedScrollNavigation.js";
import { RoomFeedBanners, type WorkroomBannerActionKind } from "./RoomFeedBanners.js";
import { RoomFeedFilterBar, filterWorkroomMessages } from "./RoomFeedFilterBar.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { RoomFeedComposerContainer } from "./RoomFeedComposerContainer.js";
import { VirtualizedRoomMessages } from "./VirtualizedRoomMessages.js";
import { WorkroomRosterToast } from "./WorkroomRosterToast.js";
import { useIsMobile } from "../mobile/useIsMobile.js";
import { formatRosterDeltaCounts, getOutOfSyncLinkedGroups } from "./workGroupHelpers.js";
import { useTranslation } from "../../i18n/index.js";

export interface RoomFeedPanelProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  messages: ReadonlyArray<WorkroomMessage>;
  feedFilter?: WorkroomFeedFilter;
  onFeedFilterChange?: (next: WorkroomFeedFilter) => void;
  loadingFeed?: boolean;
  referencedMessagesById?: Readonly<Record<number, WorkroomMessage>>;
  historyExpanded?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  writesDisabled?: boolean;
  isMobileImmersive?: boolean;
  onLoadMore?: () => void;
  onCollapseHistory?: () => void;
  onMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  onMessageUpdated?: (resp: EditWorkroomMessageResponse) => void;
  onMessageDeleted?: (resp: WithdrawWorkroomMessageResponse) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onRequestDeleteWorkroom?: () => void;
  onOpenGroupSync?: (groupId: string, groupName: string) => void;
  onOpenFileLink?: (link: ParsedFileLink, preferredWorkspaceId?: string) => void;
  onRequestUnlock: () => void;
}

function RoomFeedPanelInner({
  client,
  vault,
  machineId,
  workroom,
  messages,
  feedFilter = "all",
  onFeedFilterChange,
  loadingFeed = false,
  referencedMessagesById,
  historyExpanded = false,
  hasMore = false,
  loadingMore = false,
  writesDisabled = false,
  isMobileImmersive = false,
  onLoadMore,
  onCollapseHistory,
  onMessagePosted,
  onMessageUpdated,
  onMessageDeleted,
  onWorkroomUpdated,
  onRequestDeleteWorkroom,
  onOpenGroupSync,
  onOpenFileLink,
  onRequestUnlock,
}: RoomFeedPanelProps) {
  const { t, locale } = useTranslation();
  const isMobileViewport = useIsMobile();
  const isMobile = isMobileImmersive || isMobileViewport;
  const [expandedRefreshes, setExpandedRefreshes] = useState<Record<number, boolean>>({});
  const isTabVisible = useTabVisibility();
  const [bannerBusy, setBannerBusy] = useState<WorkroomBannerActionKind | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [refNotice, setRefNotice] = useState("");

  const activeRoomIdRef = useRef<string>(workroom.id);
  activeRoomIdRef.current = workroom.id;
  const unmountedRef = useRef<boolean>(false);
  const quoteHandlerRef = useRef<((msg: WorkroomMessage) => void) | null>(null);
  const editQueuedHandlerRef = useRef<((msg: WorkroomMessage) => void) | null>(null);
  const withdrawQueuedHandlerRef = useRef<((msg: WorkroomMessage) => void) | null>(null);
  const pendingJumpRefIdRef = useRef<number | null>(null);
  const pendingJumpAwaitingAllRef = useRef<boolean>(false);
  const refNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const visibleMessages = useMemo(
    () => filterWorkroomMessages(messages, feedFilter),
    [messages, feedFilter]
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (refNoticeTimerRef.current !== null) {
        clearTimeout(refNoticeTimerRef.current);
        refNoticeTimerRef.current = null;
      }
    };
  }, []);

  const feedEpochMsgId = workroom.feed_epoch_msg_id ?? 0;
  const feedEpochCount = workroom.feed_epoch_count ?? 0;
  const earlierMessageCount = workroom.earlier_message_count ?? 0;
  const currentCycleNum = feedEpochCount + 1;

  const {
    timelineRef,
    msgNodeRefs,
    virtualizerBridgeRef,
    showJumpBottom,
    activeOwnerIndex,
    highlightedOwnerMsgId,
    ownerMessageIds,
    scrollToBottom,
    markPendingOwnSendScroll,
    handleTimelineScroll,
    handleUserScrollInterrupt,
    handleLoadMoreClick,
    jumpToOwnerMessage,
    jumpToMessageById,
    resetForHistoryCollapse,
    notifyVirtualSizeChange,
    isProgrammaticScrolling,
  } = useRoomFeedScrollNavigation({
    roomId: workroom.id,
    feedEpochMsgId,
    feedFilter,
    messages: visibleMessages,
    loadingMore,
    onLoadMore,
  });

  useEffect(() => {
    setBannerBusy(null);
    setBannerError("");
    setConfirmArchiveOpen(false);
    setExpandedRefreshes({});
    setRefNotice("");
    pendingJumpRefIdRef.current = null;
    pendingJumpAwaitingAllRef.current = false;
  }, [workroom.id, machineId]);

  const messagesById = useMemo(() => {
    const map = new Map<number, WorkroomMessage>();
    for (const m of visibleMessages) map.set(m.id, m);
    return map;
  }, [visibleMessages]);

  const cycleNumberByMarkerId = useMemo(() => {
    const map = new Map<number, number>();
    let cycleNum = currentCycleNum;
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const m = visibleMessages[i]!;
      if (m.sender_type === "system" && m.kind === "context_refresh") {
        map.set(m.id, Math.max(2, cycleNum));
        cycleNum -= 1;
      }
    }
    return map;
  }, [visibleMessages, currentCycleNum]);

  const showRefNotLoadedNotice = useCallback(
    (refId: number) => {
      setRefNotice(t("feed.epoch.refNotLoaded", { id: refId }));
      if (refNoticeTimerRef.current !== null) clearTimeout(refNoticeTimerRef.current);
      refNoticeTimerRef.current = setTimeout(() => {
        refNoticeTimerRef.current = null;
        setRefNotice("");
      }, 4000);
    },
    [t]
  );

  const showEarlierEpochBar =
    !hasMore &&
    !historyExpanded &&
    feedEpochMsgId > 0 &&
    earlierMessageCount > 0 &&
    Boolean(onLoadMore);

  const canLoadAnyEarlier = Boolean(onLoadMore) && (hasMore || showEarlierEpochBar);

  useEffect(() => {
    const pendingId = pendingJumpRefIdRef.current;
    if (pendingId === null || loadingMore || loadingFeed) return;
    if (pendingJumpAwaitingAllRef.current) {
      if (feedFilter !== "all") return;
      pendingJumpAwaitingAllRef.current = false;
      if (jumpToMessageById(pendingId)) {
        pendingJumpRefIdRef.current = null;
        return;
      }
      if (canLoadAnyEarlier) {
        handleLoadMoreClick();
        return;
      }
      pendingJumpRefIdRef.current = null;
      showRefNotLoadedNotice(pendingId);
      return;
    }
    pendingJumpRefIdRef.current = null;
    if (!jumpToMessageById(pendingId)) showRefNotLoadedNotice(pendingId);
  }, [
    loadingMore,
    loadingFeed,
    feedFilter,
    visibleMessages,
    canLoadAnyEarlier,
    handleLoadMoreClick,
    jumpToMessageById,
    showRefNotLoadedNotice,
  ]);

  const handleManualFeedFilterChange = useCallback(
    (next: WorkroomFeedFilter) => {
      pendingJumpRefIdRef.current = null;
      pendingJumpAwaitingAllRef.current = false;
      setRefNotice("");
      onFeedFilterChange?.(next);
    },
    [onFeedFilterChange]
  );

  const handleJumpToRef = useCallback(
    (refMsgId: number) => {
      setRefNotice("");
      if (jumpToMessageById(refMsgId)) return;
      if (feedFilter !== "all" && onFeedFilterChange) {
        pendingJumpRefIdRef.current = refMsgId;
        pendingJumpAwaitingAllRef.current = true;
        onFeedFilterChange("all");
        return;
      }
      if (canLoadAnyEarlier && !loadingMore) {
        pendingJumpRefIdRef.current = refMsgId;
        handleLoadMoreClick();
        return;
      }
      showRefNotLoadedNotice(refMsgId);
    },
    [
      canLoadAnyEarlier,
      feedFilter,
      handleLoadMoreClick,
      jumpToMessageById,
      loadingMore,
      onFeedFilterChange,
      showRefNotLoadedNotice,
    ]
  );

  const handleCollapseHistoryClick = useCallback(() => {
    if (!onCollapseHistory) return;
    setRefNotice("");
    onCollapseHistory();
    resetForHistoryCollapse();
  }, [onCollapseHistory, resetForHistoryCollapse]);

  const useVirtualized =
    typeof window !== "undefined" && typeof ResizeObserver !== "undefined";

  const hasCurrentEpochMarkerInMessages =
    feedEpochMsgId > 0 && visibleMessages.some((m) => m.id === feedEpochMsgId);
  const showTrailingBoundaryDivider =
    historyExpanded &&
    feedEpochMsgId > 0 &&
    visibleMessages.length > 0 &&
    !hasCurrentEpochMarkerInMessages &&
    visibleMessages[visibleMessages.length - 1]!.id < feedEpochMsgId;

  const primaryPath = useMemo(() => getPrimaryWorkspacePath(workroom), [workroom]);
  const showActionBanner = shouldShowWorkroomActionBanner(workroom);
  const isArchived = workroom.status === "archived";

  useEffect(() => {
    if (!isTabVisible || isArchived || writesDisabled) setConfirmArchiveOpen(false);
  }, [isTabVisible, isArchived, writesDisabled]);

  const registerMessageNode = useCallback(
    (msgId: number, node: HTMLElement | null) => {
      if (node) msgNodeRefs.current.set(msgId, node);
      else msgNodeRefs.current.delete(msgId);
    },
    [msgNodeRefs]
  );

  const toggleRefreshMarker = useCallback((msgId: number) => {
    setExpandedRefreshes((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);

  const handleQuoteForward = useCallback((msg: WorkroomMessage) => {
    quoteHandlerRef.current?.(msg);
  }, []);

  const handleEditQueuedMessage = useCallback((msg: WorkroomMessage) => {
    editQueuedHandlerRef.current?.(msg);
  }, []);

  const handleWithdrawQueuedMessage = useCallback((msg: WorkroomMessage) => {
    withdrawQueuedHandlerRef.current?.(msg);
  }, []);

  const handleDismissBannerError = useCallback(() => setBannerError(""), []);

  const handleBannerAction = useCallback(
    async (kind: WorkroomBannerActionKind) => {
      if (writesDisabled) return;
      const targetRoomId = workroom.id;
      setBannerBusy(kind);
      setBannerError("");
      const action =
        kind === "acknowledge"
          ? ActionAcknowledgeWorkroom
          : kind === "resume"
            ? ActionResumeWorkroom
            : kind === "unarchive"
              ? ActionUnarchiveWorkroom
              : ActionArchiveWorkroom;
      const res = await dispatchSignedCoworkerAction<WorkroomActionResponse>({
        client,
        vault,
        machineId,
        action,
        payload: { room_id: targetRoomId },
        onRequestUnlock,
      });
      if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) return;
      setBannerBusy(null);
      if (res.locked) return;
      if (!res.ok) {
        setBannerError(res.error ?? t("feed.banner.errAction", { kind }));
        return;
      }
      if (res.payload?.workroom) onWorkroomUpdated?.(res.payload.workroom);
    },
    [client, machineId, onRequestUnlock, onWorkroomUpdated, t, vault, workroom.id, writesDisabled]
  );

  const onBannerActionStable = useCallback(
    (kind: WorkroomBannerActionKind) => {
      if (kind === "archive") {
        setConfirmArchiveOpen(true);
        return;
      }
      if (kind === "delete") {
        onRequestDeleteWorkroom?.();
        return;
      }
      void handleBannerAction(kind);
    },
    [handleBannerAction, onRequestDeleteWorkroom]
  );

  const archiveConfirmSpec = confirmArchiveOpen
    ? buildWorkroomConfirmation({ kind: "archive", workroomTitle: workroom.title }, t)
    : null;

  const outOfSyncGroups = useMemo(() => getOutOfSyncLinkedGroups(workroom), [workroom]);

  const renderMessageCard = (msg: WorkroomMessage) => (
    <RoomFeedMessageCard
      key={msg.id}
      msg={msg}
      workroom={workroom}
      primaryPath={primaryPath}
      isArchived={isArchived}
      writesDisabled={writesDisabled}
      expanded={Boolean(expandedRefreshes[msg.id])}
      cycleNumber={cycleNumberByMarkerId.get(msg.id)}
      referencedMsg={
        msg.ref_msg_id
          ? (messagesById.get(msg.ref_msg_id) ?? referencedMessagesById?.[msg.ref_msg_id])
          : undefined
      }
      isJumpHighlighted={highlightedOwnerMsgId === msg.id}
      locale={locale}
      t={t}
      onToggleRefreshMarker={toggleRefreshMarker}
      onQuoteForward={handleQuoteForward}
      onEditQueuedMessage={handleEditQueuedMessage}
      onWithdrawQueuedMessage={handleWithdrawQueuedMessage}
      onJumpToRef={handleJumpToRef}
      onOpenFileLink={onOpenFileLink}
      registerMessageNode={registerMessageNode}
    />
  );

  return (
    <div
      className={`flex flex-col h-full min-h-0 bg-canvas overflow-hidden ${
        isMobileImmersive ? "" : "rounded-2xl border border-line"
      }`}
    >
      <RoomFeedBanners
        workroom={workroom}
        showActionBanner={showActionBanner}
        isArchived={isArchived}
        writesDisabled={writesDisabled}
        bannerBusy={bannerBusy}
        bannerError={bannerError}
        isMobile={isMobile}
        t={t}
        onBannerAction={onBannerActionStable}
        onDismissBannerError={handleDismissBannerError}
      />

      {!isArchived && outOfSyncGroups.length > 0 && (
        <div
          role="status"
          data-testid="workroom-group-sync-banner"
          className="shrink-0 border-b border-warning-line bg-warning-subtle/70 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-warning"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Users className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {outOfSyncGroups.length === 1
                ? t("groups.feedSyncBannerSingle", {
                    name: outOfSyncGroups[0]!.group_name,
                    delta: formatRosterDeltaCounts(outOfSyncGroups[0]!) || "updated",
                  })
                : t("groups.feedSyncBannerMulti", { count: outOfSyncGroups.length })}
            </span>
          </div>
          {onOpenGroupSync && (
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {outOfSyncGroups.slice(0, 2).map((lg) => (
                <button
                  key={lg.group_id}
                  type="button"
                  data-testid={
                    outOfSyncGroups.length === 1
                      ? "workroom-group-sync-banner-btn"
                      : `workroom-group-sync-banner-btn-${lg.group_id}`
                  }
                  disabled={writesDisabled}
                  onClick={() => onOpenGroupSync(lg.group_id, lg.group_name)}
                  className="inline-flex items-center gap-1 rounded-lg border border-warning-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-warning transition"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>
                    {outOfSyncGroups.length === 1
                      ? t("groups.previewAndSyncBtn")
                      : `${t("groups.previewAndSyncBtn")} (${lg.group_name})`}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {archiveConfirmSpec && (
        <ConfirmActionModal
          open={true}
          title={archiveConfirmSpec.title}
          description={archiveConfirmSpec.description}
          confirmLabel={archiveConfirmSpec.confirmLabel}
          tone={archiveConfirmSpec.tone}
          busy={bannerBusy !== null}
          onCancel={() => setConfirmArchiveOpen(false)}
          onConfirm={() => {
            setConfirmArchiveOpen(false);
            void handleBannerAction("archive");
          }}
        />
      )}

      {onFeedFilterChange && (
        <RoomFeedFilterBar
          filter={feedFilter}
          totalMessageCount={workroom.message_count}
          loading={loadingFeed}
          isMobile={isMobile}
          t={t}
          onChange={handleManualFeedFilterChange}
        />
      )}

      <div className="relative flex-1 min-h-0 flex flex-col">
        <WorkroomRosterToast client={client} machineId={machineId} roomId={workroom.id} />
        <div
          ref={timelineRef}
          data-testid="room-feed-timeline"
          onScroll={handleTimelineScroll}
          onWheel={handleUserScrollInterrupt}
          onTouchStart={handleUserScrollInterrupt}
          onTouchMove={handleUserScrollInterrupt}
          style={{ overflowAnchor: "none" }}
          className={`flex-1 overflow-y-auto flex flex-col min-h-0 ${
            isMobile ? "p-2.5 pb-12 gap-2.5" : "p-4 pb-14 gap-3"
          }`}
        >
          {(hasMore ||
            showEarlierEpochBar ||
            (historyExpanded && feedEpochMsgId > 0 && onCollapseHistory)) && (
            <div className="shrink-0 flex flex-wrap items-center justify-center gap-2">
              {hasMore && onLoadMore && (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={handleLoadMoreClick}
                  className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface hover:bg-hover px-3 py-1 text-[11px] text-fg-secondary disabled:opacity-50 transition"
                >
                  {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>{t("feed.loadOlder")}</span>
                </button>
              )}

              {showEarlierEpochBar && (
                <div
                  data-testid="feed-earlier-epoch-bar"
                  className="inline-flex flex-wrap items-center justify-center gap-2 rounded-full border border-line bg-surface-subtle px-3 py-1 text-[11px] text-fg-secondary"
                >
                  <History className="h-3 w-3 text-fg-muted shrink-0" />
                  <span>{t("feed.epoch.earlierBar", { count: earlierMessageCount })}</span>
                  <button
                    type="button"
                    data-testid="feed-show-earlier-btn"
                    disabled={loadingMore}
                    onClick={handleLoadMoreClick}
                    className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline disabled:opacity-50 transition"
                  >
                    {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>{t("feed.epoch.showEarlier")}</span>
                  </button>
                </div>
              )}

              {historyExpanded && feedEpochMsgId > 0 && onCollapseHistory && (
                <button
                  type="button"
                  data-testid="feed-collapse-history-btn"
                  onClick={handleCollapseHistoryClick}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-surface hover:bg-hover px-3 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                >
                  <span>{t("feed.epoch.collapseHistory")}</span>
                </button>
              )}
            </div>
          )}

          {refNotice && (
            <div
              role="status"
              data-testid="feed-ref-not-loaded-notice"
              className="shrink-0 mx-auto rounded-lg border border-info-line bg-info-subtle px-3 py-1.5 text-[11px] text-info"
            >
              {refNotice}
            </div>
          )}

          {loadingFeed && visibleMessages.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-12 text-xs text-fg-muted gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("coworkers.loadingFeed")}</span>
            </div>
          ) : visibleMessages.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-12 text-center gap-2">
              {feedFilter !== "all" && workroom.message_count > 0 && onFeedFilterChange ? (
                <>
                  <p
                    data-testid="feed-filter-empty-title"
                    className="text-xs font-medium text-fg-secondary"
                  >
                    {feedFilter === "to_owner"
                      ? t("feed.filter.emptyToOwnerTitle")
                      : feedFilter === "from_owner"
                        ? t("feed.filter.emptyFromOwnerTitle")
                        : t("feed.filter.emptyOwnerTitle")}
                  </p>
                  <p className="text-[11px] text-fg-muted max-w-sm">
                    {t("feed.filter.emptyHiddenDesc", { count: workroom.message_count })}
                  </p>
                  <button
                    type="button"
                    data-testid="feed-filter-empty-show-all"
                    onClick={() => handleManualFeedFilterChange("all")}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg transition"
                  >
                    <span>{t("feed.filter.showAllBtn")}</span>
                  </button>
                </>
              ) : feedEpochMsgId > 0 ? (
                <>
                  <p
                    data-testid="feed-empty-current-cycle"
                    className="text-xs font-medium text-fg-secondary"
                  >
                    {t("feed.epoch.emptyCurrentTitle", { num: currentCycleNum })}
                  </p>
                  <p className="text-[11px] text-fg-muted max-w-sm">
                    {t("feed.epoch.emptyCurrentDesc")}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-xs font-medium text-fg-secondary">{t("feed.emptyTitle")}</p>
                  <p className="text-[11px] text-fg-muted max-w-sm">
                    {t("feed.emptyDesc", {
                      target: workroom.lead_coworker_id
                        ? `@${workroom.lead_coworker_id}`
                        : t("feed.emptyTargetTeam"),
                    })}
                  </p>
                </>
              )}
            </div>
          ) : useVirtualized ? (
            <VirtualizedRoomMessages
              messages={visibleMessages}
              timelineRef={timelineRef}
              virtualizerBridgeRef={virtualizerBridgeRef}
              onVirtualSizeChange={notifyVirtualSizeChange}
              isProgrammaticScrolling={isProgrammaticScrolling}
              renderCard={renderMessageCard}
            />
          ) : (
            visibleMessages.map(renderMessageCard)
          )}

          {showTrailingBoundaryDivider && (
            <div
              data-testid={`epoch-divider-${feedEpochMsgId}`}
              className="shrink-0 py-1.5 flex items-center gap-2.5 text-[11px] text-fg-muted"
            >
              <span className="h-px flex-1 bg-line-subtle" />
              <span className="inline-flex items-center gap-1.5 px-1">
                <RefreshCw className="h-3 w-3 text-info shrink-0" />
                <span>{t("feed.epoch.divider", { num: currentCycleNum })}</span>
              </span>
              <span className="h-px flex-1 bg-line-subtle" />
            </div>
          )}
        </div>

        {(ownerMessageIds.length > 0 || showJumpBottom) && (
          <div
            className={`pointer-events-none absolute z-10 flex items-center justify-end gap-2 ${
              isMobile ? "inset-x-2 bottom-2" : "inset-x-3 bottom-3"
            }`}
          >
            {ownerMessageIds.length > 0 && (
              <div
                data-testid="owner-jump-nav"
                role="group"
                aria-label={t("feed.ownerJumpAria")}
                className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full border border-info-line bg-elevated px-2 py-1 text-[11px] font-medium text-fg shadow-lg"
              >
                <span className="font-mono text-[10.5px] text-info pl-1 pr-1">@owner</span>
                <span
                  data-testid="owner-jump-counter"
                  className="tabular-nums text-[11px] text-fg-secondary px-1 min-w-[2.5rem] text-center"
                >
                  {activeOwnerIndex >= 0
                    ? `${activeOwnerIndex + 1} / ${ownerMessageIds.length}`
                    : `– / ${ownerMessageIds.length}`}
                </span>
                <button
                  type="button"
                  data-testid="owner-jump-prev"
                  onClick={() => jumpToOwnerMessage("prev")}
                  aria-label={t("feed.ownerJumpPrev")}
                  title={t("feed.ownerJumpPrev")}
                  className="h-6 w-6 inline-flex items-center justify-center rounded-full hover:bg-hover text-fg-secondary hover:text-fg transition"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="owner-jump-next"
                  onClick={() => jumpToOwnerMessage("next")}
                  aria-label={t("feed.ownerJumpNext")}
                  title={t("feed.ownerJumpNext")}
                  className="h-6 w-6 inline-flex items-center justify-center rounded-full hover:bg-hover text-fg-secondary hover:text-fg transition"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {showJumpBottom && (
              <button
                type="button"
                data-testid="feed-jump-bottom-btn"
                onClick={() => scrollToBottom("smooth", true)}
                aria-label={t("feed.jumpLatestAria")}
                title={t("feed.jumpLatestAria")}
                className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-line bg-elevated px-3 py-1.5 text-[11px] font-medium text-fg shadow-lg hover:bg-active transition"
              >
                <ArrowDown className="h-3.5 w-3.5" />
                <span>{t("feed.jumpLatest")}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <RoomFeedComposerContainer
        client={client}
        vault={vault}
        machineId={machineId}
        workroom={workroom}
        messages={messages}
        primaryPath={primaryPath}
        isArchived={isArchived}
        writesDisabled={writesDisabled}
        isMobile={isMobile}
        t={t}
        markPendingOwnSendScroll={markPendingOwnSendScroll}
        onMessagePosted={onMessagePosted}
        onMessageUpdated={onMessageUpdated}
        onMessageDeleted={onMessageDeleted}
        onWorkroomUpdated={onWorkroomUpdated}
        onRequestUnlock={onRequestUnlock}
        quoteHandlerRef={quoteHandlerRef}
        editQueuedHandlerRef={editQueuedHandlerRef}
        withdrawQueuedHandlerRef={withdrawQueuedHandlerRef}
      />
    </div>
  );
}

export const RoomFeedPanel = React.memo(RoomFeedPanelInner);
