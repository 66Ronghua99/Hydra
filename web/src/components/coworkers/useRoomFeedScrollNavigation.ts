import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkroomFeedFilter, WorkroomMessage } from "@hydra/protocol";
import {
  FEED_BOTTOM_SMOOTH_LOCK_MS,
  FEED_BOTTOM_STICKY_PX,
  OWNER_JUMP_HIGHLIGHT_MS,
  OWNER_JUMP_PROGRAMMATIC_LOCK_MS,
  OWNER_JUMP_SETTLE_MS,
  computeOwnerViewportState,
  computePrependScrollTop,
  computeScrollTopForTarget,
  doMessagesMatchWorkroom,
  getOwnerAddressedMessageIds,
  isNearFeedBottom,
  resolveNextOwnerJumpId,
  scrollContainerTo,
  shouldShowFeedJumpBottom,
} from "./roomFeedNavigation.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  restoreZeroedScrollTop,
  type BaseVirtualizerBridge,
} from "../../lib/useVirtualizerScrollSync.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const MAX_JUMP_REFINE_PASSES = 6;
const MAX_BOTTOM_SETTLE_PASSES = 4;

export interface RoomFeedVirtualizerBridge extends BaseVirtualizerBridge {
  getFirstVisibleAnchor: () => { msgId: number; offsetInItem: number } | null;
}

export interface UseRoomFeedScrollNavigationOptions {
  roomId: string;
  feedEpochMsgId?: number;
  feedFilter?: WorkroomFeedFilter;
  messages: ReadonlyArray<WorkroomMessage>;
  loadingMore: boolean;
  onLoadMore?: () => void;
  /** Optional visibility override (defaults to `useTabVisibility()`). */
  isVisible?: boolean;
}

export interface RoomFeedScrollNavigation {
  timelineRef: React.MutableRefObject<HTMLDivElement | null>;
  msgNodeRefs: React.MutableRefObject<Map<number, HTMLElement>>;
  virtualizerBridgeRef: React.MutableRefObject<RoomFeedVirtualizerBridge | null>;
  showJumpBottom: boolean;
  activeOwnerMsgId: number | null;
  activeOwnerIndex: number;
  highlightedOwnerMsgId: number | null;
  ownerMessageIds: number[];
  scrollToBottom: (behavior?: ScrollBehavior, userTriggered?: boolean) => void;
  markPendingOwnSendScroll: () => void;
  handleTimelineScroll: () => void;
  handleUserScrollInterrupt: (
    e?: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>
  ) => void;
  handleLoadMoreClick: () => void;
  jumpToOwnerMessage: (direction: "prev" | "next") => void;
  jumpToMessageById: (msgId: number) => boolean;
  resetForHistoryCollapse: () => void;
  notifyVirtualSizeChange: () => void;
  isProgrammaticScrolling: () => boolean;
}

export function useRoomFeedScrollNavigation({
  roomId,
  feedEpochMsgId = 0,
  feedFilter = "all",
  messages,
  loadingMore,
  onLoadMore,
  isVisible,
}: UseRoomFeedScrollNavigationOptions): RoomFeedScrollNavigation {
  const tabVisible = useTabVisibility();
  const effectiveVisible = isVisible ?? tabVisible;
  const effectiveVisibleRef = useRef(effectiveVisible);
  effectiveVisibleRef.current = effectiveVisible;
  const wasVisibleRef = useRef(effectiveVisible);
  const visibilityRestoreRafRef = useRef<number | null>(null);
  const jumpRefineRafRef = useRef<number | null>(null);
  const bottomSettleRafRef = useRef<number | null>(null);
  const prependRefineRafRef = useRef<number | null>(null);
  const virtualizerBridgeRef = useRef<RoomFeedVirtualizerBridge | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [activeOwnerMsgId, setActiveOwnerMsgId] = useState<number | null>(null);
  const [highlightedOwnerMsgId, setHighlightedOwnerMsgId] = useState<number | null>(null);

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const msgNodeRefs = useRef<Map<number, HTMLElement>>(new Map());
  const activeRoomIdRef = useRef<string>(roomId);
  activeRoomIdRef.current = roomId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const unmountedRef = useRef<boolean>(false);
  const isNearBottomRef = useRef<boolean>(true);
  const needsInitialScrollRef = useRef<boolean>(true);
  const pendingOwnSendScrollRef = useRef<boolean>(false);
  const programmaticJumpUntilRef = useRef<number>(0);
  const pendingJumpSettleRef = useRef<{
    roomId: string;
    targetId: number;
    until: number;
    passes: number;
  } | null>(null);
  const programmaticBottomScrollUntilRef = useRef<number>(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevEpochRef = useRef<{ roomId: string; epochMsgId: number }>({
    roomId,
    epochMsgId: feedEpochMsgId,
  });
  const prevFilterRef = useRef<WorkroomFeedFilter>(feedFilter);
  const prependAnchorRef = useRef<{
    roomId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    prevFirstId: number | null;
    anchorMsgId?: number;
    offsetInItem?: number;
  } | null>(null);
  const lastKnownMetricsRef = useRef<{
    roomId: string;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const lastVisibleScrollTopRef = useRef<number | null>(null);
  const prevScrollMetaRef = useRef<{
    roomId: string;
    count: number;
    firstId: number | null;
    lastId: number | null;
  }>({
    roomId: "",
    count: 0,
    firstId: null,
    lastId: null,
  });

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, []);

  const clearBottomSettleRaf = useCallback(() => {
    if (bottomSettleRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(bottomSettleRafRef.current);
      bottomSettleRafRef.current = null;
    }
  }, []);

  const clearPendingJumpSettle = useCallback(() => {
    pendingJumpSettleRef.current = null;
    if (jumpRefineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(jumpRefineRafRef.current);
      jumpRefineRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      programmaticJumpUntilRef.current = 0;
      programmaticBottomScrollUntilRef.current = 0;
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      if (
        visibilityRestoreRafRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(visibilityRestoreRafRef.current);
        visibilityRestoreRafRef.current = null;
      }
      if (prependRefineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(prependRefineRafRef.current);
        prependRefineRafRef.current = null;
      }
      clearHighlightTimer();
    };
  }, [clearBottomSettleRaf, clearHighlightTimer, clearPendingJumpSettle]);

  const ownerMessageIds = useMemo(
    () => getOwnerAddressedMessageIds(messages),
    [messages]
  );

  const messageIndexById = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 0; i < messages.length; i++) {
      map.set(messages[i]!.id, i);
    }
    return map;
  }, [messages]);
  const messageIndexByIdRef = useRef(messageIndexById);
  messageIndexByIdRef.current = messageIndexById;

  const activeOwnerIndex = useMemo(
    () => (activeOwnerMsgId !== null ? ownerMessageIds.indexOf(activeOwnerMsgId) : -1),
    [activeOwnerMsgId, ownerMessageIds]
  );

  const syncViewportIndicators = useCallback(
    (allowActiveUpdate: boolean) => {
      if (!effectiveVisibleRef.current) return;
      const el = timelineRef.current;
      if (!el || (el.clientHeight === 0 && el.scrollHeight === 0)) return;
      const nearBottom = isNearFeedBottom(el, FEED_BOTTOM_STICKY_PX);
      const bottomScrollLocked = Date.now() < programmaticBottomScrollUntilRef.current;
      if (nearBottom) {
        programmaticBottomScrollUntilRef.current = 0;
        isNearBottomRef.current = true;
        setShowJumpBottom((prev) => (prev ? false : prev));
      } else if (!bottomScrollLocked) {
        isNearBottomRef.current = false;
        const nextShow = shouldShowFeedJumpBottom(el, FEED_BOTTOM_STICKY_PX);
        setShowJumpBottom((prev) => (prev === nextShow ? prev : nextShow));
      }
      lastKnownMetricsRef.current = {
        roomId: activeRoomIdRef.current,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      if (wasVisibleRef.current && el.clientHeight > 0) {
        lastVisibleScrollTopRef.current = el.scrollTop;
      }

      if (!allowActiveUpdate) return;
      if (ownerMessageIds.length === 0) {
        setActiveOwnerMsgId((prev) => (prev === null ? prev : null));
        return;
      }

      // O(1) virtualizer path: zero `getBoundingClientRect()` DOM reflows on scroll.
      const bridge = virtualizerBridgeRef.current;
      if (bridge) {
        const range = bridge.getVisibleIndexRange();
        if (!range) return;
        const idxMap = messageIndexByIdRef.current;
        const visibleIds: number[] = [];
        for (let i = 0; i < ownerMessageIds.length; i++) {
          const id = ownerMessageIds[i]!;
          const idx = idxMap.get(id);
          if (idx !== undefined && idx >= range.startIndex && idx <= range.endIndex) {
            visibleIds.push(id);
          }
        }
        if (visibleIds.length === 0) {
          setActiveOwnerMsgId((prev) => (prev === null ? prev : null));
          return;
        }
        setActiveOwnerMsgId((prev) => {
          if (prev !== null && visibleIds.includes(prev)) {
            return prev;
          }
          return visibleIds[visibleIds.length - 1] ?? null;
        });
        return;
      }

      const viewport = computeOwnerViewportState(
        el.getBoundingClientRect(),
        ownerMessageIds,
        (id) => msgNodeRefs.current.get(id)?.getBoundingClientRect()
      );
      if (!viewport) return;
      if (viewport.visibleIds.length === 0) {
        setActiveOwnerMsgId((prev) => (prev === null ? prev : null));
        return;
      }
      setActiveOwnerMsgId((prev) => {
        if (prev !== null && viewport.visibleIds.includes(prev)) {
          return prev;
        }
        return viewport.visibleIds[viewport.visibleIds.length - 1] ?? null;
      });
    },
    [ownerMessageIds]
  );

  const alignJumpTargetToStart = useCallback(
    (targetId: number, targetRoomId: string): boolean => {
      if (
        unmountedRef.current ||
        !effectiveVisibleRef.current ||
        activeRoomIdRef.current !== targetRoomId
      ) {
        return false;
      }
      const targetIdx = messageIndexByIdRef.current.get(targetId);
      if (targetIdx === undefined) return false;

      const container = timelineRef.current;
      const targetEl = msgNodeRefs.current.get(targetId);
      const targetInContainer =
        Boolean(container && targetEl) &&
        (typeof container!.contains !== "function" || container!.contains(targetEl!));

      if (container && targetEl && targetInContainer) {
        const containerRect = container.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const containerHeight = containerRect.height ?? containerRect.bottom - containerRect.top;
        if (containerHeight > 0) {
          const rawTargetTop = computeScrollTopForTarget(
            container.scrollTop,
            containerRect.top,
            targetRect.top
          );
          const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
          const clampedTargetTop =
            container.scrollHeight > 0 && container.clientHeight > 0
              ? Math.min(rawTargetTop, maxScrollTop)
              : rawTargetTop;
          if (Math.abs(container.scrollTop - clampedTargetTop) > 1) {
            virtualizerBridgeRef.current?.cancelScroll?.();
            scrollContainerTo(container, clampedTargetTop, "instant");
            virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
          } else {
            virtualizerBridgeRef.current?.syncScrollOffset?.();
          }
          const nextMetrics = {
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight,
          };
          isNearBottomRef.current = isNearFeedBottom(nextMetrics, FEED_BOTTOM_STICKY_PX);
          setShowJumpBottom(shouldShowFeedJumpBottom(nextMetrics, FEED_BOTTOM_STICKY_PX));
          lastKnownMetricsRef.current = {
            roomId: targetRoomId,
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
          };
          return true;
        }
      }

      const bridge = virtualizerBridgeRef.current;
      if (bridge) {
        bridge.cancelScroll?.();
        bridge.scrollToIndex(targetIdx, { align: "start" });
        bridge.syncScrollOffset?.();
        syncViewportIndicators(false);
        return true;
      }
      return false;
    },
    [syncViewportIndicators]
  );

  const scheduleBottomSettlePass = useCallback(
    (targetRoomId: string, remainingPasses: number) => {
      if (
        remainingPasses <= 0 ||
        typeof requestAnimationFrame !== "function"
      ) {
        return;
      }
      clearBottomSettleRaf();
      bottomSettleRafRef.current = requestAnimationFrame(() => {
        bottomSettleRafRef.current = null;
        if (
          unmountedRef.current ||
          !effectiveVisibleRef.current ||
          activeRoomIdRef.current !== targetRoomId ||
          !isNearBottomRef.current ||
          pendingJumpSettleRef.current !== null ||
          prependAnchorRef.current !== null
        ) {
          return;
        }
        const el = timelineRef.current;
        if (!el || el.clientHeight <= 0) return;
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom > 1) {
          virtualizerBridgeRef.current?.cancelScroll?.();
          el.scrollTop = el.scrollHeight;
          virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
          lastKnownMetricsRef.current = {
            roomId: targetRoomId,
            scrollHeight: el.scrollHeight,
            scrollTop: el.scrollTop,
          };
          if (wasVisibleRef.current) {
            lastVisibleScrollTopRef.current = el.scrollTop;
          }
          scheduleBottomSettlePass(targetRoomId, remainingPasses - 1);
          return;
        }
        virtualizerBridgeRef.current?.syncScrollOffset?.();
      });
    },
    [clearBottomSettleRaf]
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "instant", userTriggered = false) => {
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      const el = timelineRef.current;
      if (!el || !effectiveVisibleRef.current) return;
      const targetRoomId = activeRoomIdRef.current;
      if (userTriggered) {
        programmaticJumpUntilRef.current = 0;
        setActiveOwnerMsgId(null);
      }
      isNearBottomRef.current = true;
      setShowJumpBottom(false);

      const bridge = virtualizerBridgeRef.current;
      if (bridge && messagesRef.current.length > 0) {
        // Under virtualization with drastically variable card heights (44px–2500px),
        // native `behavior: "smooth"` animates toward a stale estimated scrollHeight
        // and stalls mid-way or drops WebKit compositor tiles. Use deterministic
        // instant positioning + bounded rAF settle so tail measurement converges cleanly.
        programmaticBottomScrollUntilRef.current = Date.now() + FEED_BOTTOM_SMOOTH_LOCK_MS;
        bridge.cancelScroll?.();
        if (bridge.scrollToEnd) {
          bridge.scrollToEnd({ behavior: "auto" });
        } else {
          bridge.scrollToIndex(messagesRef.current.length - 1, { align: "end" });
        }
        scrollContainerTo(el, el.scrollHeight, "instant");
        bridge.syncScrollOffset?.({ cancelInFlightScroll: true });
        if (userTriggered) {
          scheduleBottomSettlePass(targetRoomId, MAX_BOTTOM_SETTLE_PASSES);
        }
      } else {
        programmaticBottomScrollUntilRef.current =
          behavior === "smooth"
            ? Date.now() + FEED_BOTTOM_SMOOTH_LOCK_MS
            : Date.now() + 180;
        scrollContainerTo(el, el.scrollHeight, behavior);
      }

      lastKnownMetricsRef.current = {
        roomId: targetRoomId,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      if (wasVisibleRef.current && el.clientHeight > 0) {
        lastVisibleScrollTopRef.current = el.scrollTop;
      }
    },
    [clearBottomSettleRaf, clearPendingJumpSettle, scheduleBottomSettlePass]
  );

  // Re-pin to exact bottom when TanStack Virtual measures newly mounted tail
  // cards (initial open, perspective switch, or live message growth) while the
  // user is already pinned at bottom; or refine top-start alignment during the
  // short post-jump settle window until the user scrolls manually.
  const notifyVirtualSizeChange = useCallback(() => {
    if (!effectiveVisibleRef.current) return;
    if (prependAnchorRef.current) return;
    const settle = pendingJumpSettleRef.current;
    if (settle) {
      if (
        settle.roomId !== activeRoomIdRef.current ||
        Date.now() > settle.until ||
        !messageIndexByIdRef.current.has(settle.targetId)
      ) {
        pendingJumpSettleRef.current = null;
      } else {
        alignJumpTargetToStart(settle.targetId, settle.roomId);
        return;
      }
    }
    const el = timelineRef.current;
    if (!el || (el.clientHeight === 0 && el.scrollHeight === 0)) return;
    if (Date.now() < programmaticJumpUntilRef.current || !isNearBottomRef.current) {
      syncViewportIndicators(false);
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 1) {
      virtualizerBridgeRef.current?.cancelScroll?.();
      el.scrollTop = el.scrollHeight;
      virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
      lastKnownMetricsRef.current = {
        roomId: activeRoomIdRef.current,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
      if (wasVisibleRef.current && el.clientHeight > 0) {
        lastVisibleScrollTopRef.current = el.scrollTop;
      }
    }
  }, [alignJumpTargetToStart, syncViewportIndicators]);

  const isProgrammaticScrolling = useCallback(
    () =>
      isNearBottomRef.current ||
      pendingOwnSendScrollRef.current ||
      prependAnchorRef.current !== null ||
      pendingJumpSettleRef.current !== null ||
      Date.now() < programmaticBottomScrollUntilRef.current ||
      Date.now() < programmaticJumpUntilRef.current,
    []
  );

  const markPendingOwnSendScroll = useCallback(() => {
    pendingOwnSendScrollRef.current = true;
    isNearBottomRef.current = true;
  }, []);

  const handleTimelineScroll = useCallback(() => {
    if (!effectiveVisibleRef.current) return;
    const allowActiveUpdate = Date.now() >= programmaticJumpUntilRef.current;
    syncViewportIndicators(allowActiveUpdate);
  }, [syncViewportIndicators]);

  const handleUserScrollInterrupt = useCallback(
    (e?: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
      if (e && "deltaX" in e && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        return;
      }
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      virtualizerBridgeRef.current?.cancelScroll?.();
      programmaticJumpUntilRef.current = 0;
      programmaticBottomScrollUntilRef.current = 0;
      const el = timelineRef.current;
      if (!el) return;
      if (!isNearFeedBottom(el, FEED_BOTTOM_STICKY_PX)) {
        isNearBottomRef.current = false;
        setShowJumpBottom(shouldShowFeedJumpBottom(el, FEED_BOTTOM_STICKY_PX));
      }
    },
    [clearBottomSettleRaf, clearPendingJumpSettle]
  );

  const handleLoadMoreClick = useCallback(() => {
    if (!onLoadMore || loadingMore) return;
    clearPendingJumpSettle();
    programmaticJumpUntilRef.current = 0;
    const el = timelineRef.current;
    if (el) {
      const virtualAnchor = virtualizerBridgeRef.current?.getFirstVisibleAnchor() ?? null;
      prependAnchorRef.current = {
        roomId: activeRoomIdRef.current,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
        prevFirstId: messagesRef.current[0]?.id ?? null,
        anchorMsgId: virtualAnchor?.msgId,
        offsetInItem: virtualAnchor?.offsetInItem,
      };
    }
    onLoadMore();
  }, [clearPendingJumpSettle, onLoadMore, loadingMore]);

  const jumpToMessageById = useCallback(
    (targetId: number): boolean => {
      const targetIdx = messageIndexByIdRef.current.get(targetId);
      if (targetIdx === undefined) return false;
      const targetRoomId = activeRoomIdRef.current;
      const now = Date.now();
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      programmaticBottomScrollUntilRef.current = 0;
      programmaticJumpUntilRef.current = now + OWNER_JUMP_PROGRAMMATIC_LOCK_MS;

      clearHighlightTimer();
      setHighlightedOwnerMsgId(targetId);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) return;
        setHighlightedOwnerMsgId((prev) => (prev === targetId ? null : prev));
      }, OWNER_JUMP_HIGHLIGHT_MS);

      const bridge = virtualizerBridgeRef.current;
      const container = timelineRef.current;
      if (bridge) {
        pendingJumpSettleRef.current = {
          roomId: targetRoomId,
          targetId,
          until: now + OWNER_JUMP_SETTLE_MS,
          passes: 0,
        };
        bridge.cancelScroll?.();
        bridge.scrollToIndex(targetIdx, { align: "start" });
        // Synchronize virtualizer viewport immediately in the same click event turn
        // so WebKit/WKWebView never paints a 1-frame blank flash between `el.scrollTop`
        // mutation and the async `scroll` event.
        bridge.syncScrollOffset?.();
        const scheduleRefine = () => {
          if (typeof requestAnimationFrame !== "function") {
            alignJumpTargetToStart(targetId, targetRoomId);
            return;
          }
          jumpRefineRafRef.current = requestAnimationFrame(() => {
            jumpRefineRafRef.current = null;
            const settle = pendingJumpSettleRef.current;
            if (
              unmountedRef.current ||
              activeRoomIdRef.current !== targetRoomId ||
              !settle ||
              settle.roomId !== targetRoomId ||
              settle.targetId !== targetId
            ) {
              return;
            }
            settle.passes += 1;
            const hadNode =
              Boolean(timelineRef.current && msgNodeRefs.current.get(targetId)) &&
              (typeof timelineRef.current!.contains !== "function" ||
                timelineRef.current!.contains(msgNodeRefs.current.get(targetId)!));
            alignJumpTargetToStart(targetId, targetRoomId);
            if (!hadNode && settle.passes < MAX_JUMP_REFINE_PASSES && Date.now() < settle.until) {
              scheduleRefine();
            }
          });
        };
        scheduleRefine();
        return true;
      }

      const targetEl = msgNodeRefs.current.get(targetId);
      if (container && targetEl) {
        const containerRect = container.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const targetTop = computeScrollTopForTarget(
          container.scrollTop,
          containerRect.top,
          targetRect.top
        );
        scrollContainerTo(container, targetTop, "smooth");
        isNearBottomRef.current = isNearFeedBottom(
          {
            scrollHeight: container.scrollHeight,
            scrollTop: targetTop,
            clientHeight: container.clientHeight,
          },
          FEED_BOTTOM_STICKY_PX
        );
        setShowJumpBottom(
          shouldShowFeedJumpBottom(
            {
              scrollHeight: container.scrollHeight,
              scrollTop: targetTop,
              clientHeight: container.clientHeight,
            },
            FEED_BOTTOM_STICKY_PX
          )
        );
      }
      return true;
    },
    [alignJumpTargetToStart, clearBottomSettleRaf, clearHighlightTimer, clearPendingJumpSettle]
  );

  const jumpToOwnerMessage = useCallback(
    (direction: "prev" | "next") => {
      if (ownerMessageIds.length === 0) return;
      const container = timelineRef.current;
      const bridge = virtualizerBridgeRef.current;
      let viewport: ReturnType<typeof computeOwnerViewportState> = null;
      if (bridge) {
        const range = bridge.getVisibleIndexRange();
        if (range) {
          const idxMap = messageIndexByIdRef.current;
          const aboveIds: number[] = [];
          const visibleIds: number[] = [];
          const belowIds: number[] = [];
          for (let i = 0; i < ownerMessageIds.length; i++) {
            const id = ownerMessageIds[i]!;
            const idx = idxMap.get(id);
            if (idx === undefined) continue;
            if (idx < range.startIndex) {
              aboveIds.push(id);
            } else if (idx > range.endIndex) {
              belowIds.push(id);
            } else {
              visibleIds.push(id);
            }
          }
          viewport = { aboveIds, visibleIds, belowIds };
        }
      } else if (container) {
        viewport = computeOwnerViewportState(
          container.getBoundingClientRect(),
          ownerMessageIds,
          (id) => msgNodeRefs.current.get(id)?.getBoundingClientRect()
        );
      }
      const activeLocked = Date.now() < programmaticJumpUntilRef.current;
      const resolved = resolveNextOwnerJumpId({
        ownerMessageIds,
        direction,
        activeId: activeOwnerMsgId,
        viewport,
        activeLocked,
      });
      if (!resolved) return;
      setActiveOwnerMsgId(resolved.targetId);
      jumpToMessageById(resolved.targetId);
    },
    [ownerMessageIds, activeOwnerMsgId, jumpToMessageById]
  );

  const resetForHistoryCollapse = useCallback(() => {
    clearHighlightTimer();
    clearPendingJumpSettle();
    programmaticJumpUntilRef.current = 0;
    setHighlightedOwnerMsgId(null);
    setActiveOwnerMsgId(null);
    setShowJumpBottom(false);
    isNearBottomRef.current = true;
    prependAnchorRef.current = null;
    virtualizerBridgeRef.current?.measure();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!unmountedRef.current && effectiveVisibleRef.current) {
          virtualizerBridgeRef.current?.measure();
          scrollToBottom("instant");
        }
      });
    } else {
      scrollToBottom("instant");
    }
  }, [clearHighlightTimer, clearPendingJumpSettle, scrollToBottom]);

  useEffect(() => {
    if (!loadingMore && prependAnchorRef.current?.roomId === roomId) {
      // Clear stale anchor if load-more completed without prepending messages.
      if (messages[0]?.id === prependAnchorRef.current.prevFirstId) {
        prependAnchorRef.current = null;
      }
    }
  }, [loadingMore, messages, roomId]);

  useEffect(() => {
    if (activeOwnerMsgId !== null && !ownerMessageIds.includes(activeOwnerMsgId)) {
      setActiveOwnerMsgId(null);
    }
  }, [activeOwnerMsgId, ownerMessageIds]);

  useIsomorphicLayoutEffect(() => {
    const prev = prevScrollMetaRef.current;
    const firstId = messages[0]?.id ?? null;
    const lastId = messages[messages.length - 1]?.id ?? null;
    const el = timelineRef.current;
    const roomChanged = prev.roomId !== roomId;
    const messagesMatchRoom = doMessagesMatchWorkroom(messages, roomId);

    const epochAdvanced =
      prevEpochRef.current.roomId === roomId &&
      feedEpochMsgId > 0 &&
      feedEpochMsgId > prevEpochRef.current.epochMsgId;
    prevEpochRef.current = { roomId, epochMsgId: feedEpochMsgId };

    const filterChanged = prevFilterRef.current !== feedFilter;
    prevFilterRef.current = feedFilter;

    if (roomChanged || epochAdvanced || filterChanged) {
      clearHighlightTimer();
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      setHighlightedOwnerMsgId(null);
      setActiveOwnerMsgId(null);
      setShowJumpBottom(false);
      needsInitialScrollRef.current = true;
      isNearBottomRef.current = true;
      pendingOwnSendScrollRef.current = false;
      programmaticJumpUntilRef.current = 0;
      programmaticBottomScrollUntilRef.current = 0;
      prependAnchorRef.current = null;
      lastKnownMetricsRef.current = null;
      lastVisibleScrollTopRef.current = null;
      virtualizerBridgeRef.current?.measure();
    }

    if (!messagesMatchRoom) {
      // Transition frame while switching workrooms: messages still belong to the
      // previous room. Preserve needsInitialScrollRef and do not pollute prevScrollMetaRef.
      return;
    }

    if (!effectiveVisible) {
      // Keep-alive hidden tab (`display: none`): never read/write zeroed scrollHeight
      // or clobber sticky-bottom state; visibility restoration handles snapping on return.
      return;
    }

    if (el) {
      if (messages.length === 0) {
        setShowJumpBottom(false);
      } else if (needsInitialScrollRef.current) {
        scrollToBottom("instant");
        needsInitialScrollRef.current = false;
        syncViewportIndicators(true);
      } else {
        const isPrepend =
          !roomChanged &&
          !filterChanged &&
          prev.firstId !== null &&
          firstId !== null &&
          firstId !== prev.firstId &&
          lastId === prev.lastId &&
          messages.length > prev.count;
        const isAppend =
          !roomChanged && !filterChanged && lastId !== null && lastId !== prev.lastId;

        if (isPrepend) {
          const anchor =
            prependAnchorRef.current && prependAnchorRef.current.roomId === roomId
              ? prependAnchorRef.current
              : lastKnownMetricsRef.current &&
                  lastKnownMetricsRef.current.roomId === roomId
                ? {
                    prevScrollHeight: lastKnownMetricsRef.current.scrollHeight,
                    prevScrollTop: lastKnownMetricsRef.current.scrollTop,
                    anchorMsgId: undefined,
                    offsetInItem: undefined,
                  }
                : null;
          const bridge = virtualizerBridgeRef.current;
          if (bridge && anchor?.anchorMsgId !== undefined) {
            const targetIdx = messageIndexByIdRef.current.get(anchor.anchorMsgId);
            if (targetIdx !== undefined) {
              const offsetInItem = anchor.offsetInItem ?? 0;
              const alignAnchor = () => {
                bridge.scrollToIndex(targetIdx, { align: "start" });
                if (offsetInItem > 0 && timelineRef.current) {
                  timelineRef.current.scrollTop += offsetInItem;
                }
                bridge.syncScrollOffset?.();
              };
              alignAnchor();
              if (
                prependRefineRafRef.current !== null &&
                typeof cancelAnimationFrame === "function"
              ) {
                cancelAnimationFrame(prependRefineRafRef.current);
              }
              if (typeof requestAnimationFrame === "function") {
                prependRefineRafRef.current = requestAnimationFrame(() => {
                  prependRefineRafRef.current = null;
                  alignAnchor();
                  syncViewportIndicators(false);
                });
              }
            }
          } else if (anchor) {
            const nextTop = computePrependScrollTop(
              anchor.prevScrollTop,
              anchor.prevScrollHeight,
              el.scrollHeight
            );
            scrollContainerTo(el, nextTop, "instant");
            virtualizerBridgeRef.current?.syncScrollOffset?.();
          }
          prependAnchorRef.current = null;
          syncViewportIndicators(false);
        } else if (isAppend) {
          const lastMsg = messages[messages.length - 1];
          const shouldScroll =
            pendingOwnSendScrollRef.current ||
            lastMsg?.sender_type === "owner" ||
            isNearBottomRef.current;
          pendingOwnSendScrollRef.current = false;
          if (shouldScroll) {
            scrollToBottom("smooth");
          } else {
            setShowJumpBottom(
              shouldShowFeedJumpBottom(el, FEED_BOTTOM_STICKY_PX) ||
                el.scrollHeight > el.clientHeight + FEED_BOTTOM_STICKY_PX
            );
          }
        }
      }

      lastKnownMetricsRef.current = {
        roomId,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }

    prevScrollMetaRef.current = {
      roomId,
      count: messages.length,
      firstId,
      lastId,
    };
  }, [effectiveVisible, roomId, feedEpochMsgId, feedFilter, messages, clearBottomSettleRaf, clearHighlightTimer, clearPendingJumpSettle, scrollToBottom, syncViewportIndicators]);

  // Restore sticky bottom immediately when a keep-alive Workroom tab transitions hidden -> visible.
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = effectiveVisible;
    if (!effectiveVisible) {
      clearPendingJumpSettle();
      clearBottomSettleRaf();
      programmaticJumpUntilRef.current = 0;
      if (
        visibilityRestoreRafRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(visibilityRestoreRafRef.current);
        visibilityRestoreRafRef.current = null;
      }
      return;
    }
    if (!wasVisible) {
      const restore = () => {
        visibilityRestoreRafRef.current = null;
        if (!effectiveVisibleRef.current) return;
        if (isNearBottomRef.current || needsInitialScrollRef.current) {
          scrollToBottom("instant");
          needsInitialScrollRef.current = false;
          syncViewportIndicators(true);
          return;
        }
        restoreZeroedScrollTop(timelineRef.current, lastVisibleScrollTopRef.current);
        virtualizerBridgeRef.current?.syncScrollOffset?.();
        syncViewportIndicators(true);
      };
      if (typeof requestAnimationFrame === "function") {
        visibilityRestoreRafRef.current = requestAnimationFrame(restore);
      } else {
        restore();
      }
    }
  }, [effectiveVisible, clearBottomSettleRaf, clearPendingJumpSettle, scrollToBottom, syncViewportIndicators]);

  // Recover virtualizer & scroll position when a hidden timeline (clientHeight === 0)
  // becomes visible (clientHeight > 0) without yanking scrolled-up readers to the bottom.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = timelineRef.current;
    if (!el || typeof el.clientHeight !== "number") return;
    let prevClientHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextClientHeight = el.clientHeight;
      const becameVisible = prevClientHeight <= 0 && nextClientHeight > 0;
      const resizedWhileVisible =
        prevClientHeight > 0 && nextClientHeight > 0 && nextClientHeight !== prevClientHeight;
      prevClientHeight = nextClientHeight;
      if (!effectiveVisibleRef.current) return;
      if (becameVisible) {
        if (isNearBottomRef.current || needsInitialScrollRef.current) {
          scrollToBottom("instant");
          needsInitialScrollRef.current = false;
          syncViewportIndicators(true);
          return;
        }
        restoreZeroedScrollTop(el, lastVisibleScrollTopRef.current);
        virtualizerBridgeRef.current?.syncScrollOffset?.();
        syncViewportIndicators(true);
        return;
      }
      if (!resizedWhileVisible) return;
      if (
        isNearBottomRef.current &&
        Date.now() >= programmaticJumpUntilRef.current &&
        pendingJumpSettleRef.current === null &&
        prependAnchorRef.current === null
      ) {
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom > 1) {
          virtualizerBridgeRef.current?.cancelScroll?.();
          el.scrollTop = el.scrollHeight;
          virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
        }
      }
      syncViewportIndicators(false);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [roomId, scrollToBottom, syncViewportIndicators]);

  return {
    timelineRef,
    msgNodeRefs,
    virtualizerBridgeRef,
    showJumpBottom,
    activeOwnerMsgId,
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
  };
}
