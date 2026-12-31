import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ContentMessage, LiveSegment } from "@hydra/protocol";
import { extractTurnJumpItems, type TurnJumpItem } from "../TurnJumpRail.js";
import type { Locale } from "../../i18n/index.js";
import type { OptimisticUserMessage } from "../../utils/optimisticMessages.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  restoreZeroedScrollTop,
  type BaseVirtualizerBridge,
} from "../../lib/useVirtualizerScrollSync.js";

export const BOTTOM_STICKY_PX = 100;
export const SMOOTH_SCROLL_LOCK_MS = 1000;
const TURN_JUMP_LOCK_MS = 450;
const MAX_BOTTOM_SETTLE_PASSES = 4;

export function reconcileChatBottomScrollState(params: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  nowMs: number;
  programmaticBottomScrollUntil: number;
  stickyPx?: number;
}): {
  nearBottom: boolean;
  nextLockUntil: number;
  nextIsNearBottom: boolean | null;
  nextShowJumpLatest: boolean | null;
} {
  const stickyPx = params.stickyPx ?? BOTTOM_STICKY_PX;
  const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight;
  const nearBottom = distanceFromBottom <= stickyPx;
  const bottomScrollLocked = params.nowMs < params.programmaticBottomScrollUntil;
  if (nearBottom) {
    return {
      nearBottom: true,
      nextLockUntil: 0,
      nextIsNearBottom: true,
      nextShowJumpLatest: false,
    };
  }
  if (bottomScrollLocked) {
    return {
      nearBottom: false,
      nextLockUntil: params.programmaticBottomScrollUntil,
      nextIsNearBottom: null,
      nextShowJumpLatest: null,
    };
  }
  return {
    nearBottom: false,
    nextLockUntil: 0,
    nextIsNearBottom: false,
    nextShowJumpLatest: params.scrollHeight > params.clientHeight + stickyPx,
  };
}

export interface UseSessionScrollNavigationParams {
  sessionKey: string;
  locale: Locale;
  messageState: { key: string; list: ContentMessage[] };
  messages: ContentMessage[];
  visibleOptimisticUserMsgs: OptimisticUserMessage[];
  displayTail: readonly Pick<LiveSegment, "segment_id" | "markdown">[];
  /** Optional visibility override (defaults to `useTabVisibility()`). */
  isVisible?: boolean;
}

export type SessionMessageVirtualizerBridge = BaseVirtualizerBridge;

export interface UseSessionScrollNavigationResult {
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  userMsgRefs: React.RefObject<Map<number, HTMLDivElement>>;
  virtualizerBridgeRef: React.RefObject<SessionMessageVirtualizerBridge | null>;
  turnJumpItems: TurnJumpItem[];
  activeTurnSeq: number | null;
  highlightedTurnSeq: number | null;
  showJumpLatest: boolean;
  scrollToBottom: (behavior?: ScrollBehavior, userTriggered?: boolean) => void;
  handleScroll: () => void;
  handleUserScrollInterrupt: (
    e?: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>
  ) => void;
  jumpToTurn: (seq: number) => void;
  jumpToTop: () => void;
  markOwnSendScroll: (scrollNow?: boolean) => void;
  notifyVirtualSizeChange: () => void;
  isStickyFollowingBottom: () => boolean;
}

export function useSessionScrollNavigation({
  sessionKey,
  locale,
  messageState,
  messages,
  visibleOptimisticUserMsgs,
  displayTail,
  isVisible,
}: UseSessionScrollNavigationParams): UseSessionScrollNavigationResult {
  const tabVisible = useTabVisibility();
  const effectiveVisible = isVisible ?? tabVisible;
  const effectiveVisibleRef = useRef(effectiveVisible);
  effectiveVisibleRef.current = effectiveVisible;
  const wasVisibleRef = useRef(effectiveVisible);
  const visibilityRestoreRafRef = useRef<number | null>(null);
  const [activeTurnSeq, setActiveTurnSeq] = useState<number | null>(null);
  const [highlightedTurnSeq, setHighlightedTurnSeq] = useState<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpRefineRafRef = useRef<number | null>(null);
  const bottomSettleRafRef = useRef<number | null>(null);
  const programmaticJumpUntilRef = useRef<number>(0);
  const userMsgRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const virtualizerBridgeRef = useRef<SessionMessageVirtualizerBridge | null>(null);
  const messagesRef = useRef<ContentMessage[]>(messages);
  messagesRef.current = messages;

  // Smart scroll tracking: instant jump on initial load, smooth follow only when near bottom.
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const initialScrolledKeyRef = useRef<string>("");
  const lastAutoFollowSigRef = useRef<string>("");
  const isNearBottomRef = useRef<boolean>(true);
  const lastVisibleScrollTopRef = useRef<number | null>(null);
  const programmaticBottomScrollUntilRef = useRef<number>(0);
  const pendingOwnSendScrollRef = useRef<boolean>(false);
  const streamScrollRafRef = useRef<number | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const clearBottomSettleRaf = useCallback(() => {
    if (bottomSettleRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(bottomSettleRafRef.current);
      bottomSettleRafRef.current = null;
    }
  }, []);

  const scheduleBottomSettlePass = useCallback(
    (remainingPasses: number) => {
      if (remainingPasses <= 0 || typeof requestAnimationFrame !== "function") {
        return;
      }
      clearBottomSettleRaf();
      bottomSettleRafRef.current = requestAnimationFrame(() => {
        bottomSettleRafRef.current = null;
        if (!effectiveVisibleRef.current || !isNearBottomRef.current) return;
        const el = scrollContainerRef.current;
        if (!el || el.clientHeight <= 0) return;
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom > 1) {
          virtualizerBridgeRef.current?.cancelScroll?.();
          el.scrollTop = el.scrollHeight;
          virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
          scheduleBottomSettlePass(remainingPasses - 1);
          return;
        }
        virtualizerBridgeRef.current?.syncScrollOffset?.();
      });
    },
    [clearBottomSettleRaf]
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "instant", userTriggered = false) => {
      const el = scrollContainerRef.current;
      if (!el || !effectiveVisibleRef.current) return;
      clearBottomSettleRaf();
      if (userTriggered) {
        programmaticJumpUntilRef.current = 0;
      }
      const bridge = virtualizerBridgeRef.current;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const useDeterministicVirtualizedJump =
        Boolean(bridge) &&
        messagesRef.current.length > 0 &&
        (behavior === "instant" || userTriggered || distanceFromBottom > el.clientHeight * 1.5);

      if (behavior === "instant" || useDeterministicVirtualizedJump) {
        programmaticBottomScrollUntilRef.current = bridge
          ? Date.now() + (userTriggered ? SMOOTH_SCROLL_LOCK_MS : 180)
          : 0;
        if (bridge && messagesRef.current.length > 0) {
          bridge.cancelScroll?.();
          if (bridge.scrollToEnd) {
            bridge.scrollToEnd({ behavior: "auto" });
          } else {
            bridge.scrollToIndex(messagesRef.current.length - 1, { align: "end" });
          }
        }
        el.scrollTop = el.scrollHeight;
        bridge?.syncScrollOffset?.({ cancelInFlightScroll: true });
        if (bridge && messagesRef.current.length > 0) {
          scheduleBottomSettlePass(MAX_BOTTOM_SETTLE_PASSES);
        }
        isNearBottomRef.current = true;
        setShowJumpLatest((prev) => (prev ? false : prev));
        return;
      }
      if (userTriggered || isNearBottomRef.current) {
        isNearBottomRef.current = true;
        setShowJumpLatest((prev) => (prev ? false : prev));
      }
      // Avoid restarting WebKit/WKWebView native smooth-scroll animation when already at bottom.
      if (distanceFromBottom <= 1) {
        programmaticBottomScrollUntilRef.current = 0;
        return;
      }
      programmaticBottomScrollUntilRef.current = Date.now() + SMOOTH_SCROLL_LOCK_MS;
      el.scrollTo({ top: el.scrollHeight, behavior });
    },
    [clearBottomSettleRaf, scheduleBottomSettlePass]
  );

  const notifyVirtualSizeChange = useCallback(() => {
    if (!effectiveVisibleRef.current || !isNearBottomRef.current) return;
    if (Date.now() < programmaticJumpUntilRef.current) return;
    const el = scrollContainerRef.current;
    if (!el || (el.clientHeight === 0 && el.scrollHeight === 0)) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 1) {
      programmaticBottomScrollUntilRef.current = Math.max(
        programmaticBottomScrollUntilRef.current,
        Date.now() + 180
      );
      virtualizerBridgeRef.current?.cancelScroll?.();
      el.scrollTop = el.scrollHeight;
      virtualizerBridgeRef.current?.syncScrollOffset?.({ cancelInFlightScroll: true });
    }
  }, []);

  const isStickyFollowingBottom = useCallback(
    () =>
      isNearBottomRef.current ||
      pendingOwnSendScrollRef.current ||
      Date.now() < programmaticBottomScrollUntilRef.current ||
      Date.now() < programmaticJumpUntilRef.current,
    []
  );

  const handleUserScrollInterrupt = useCallback(
    (e?: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
      if (e && "deltaX" in e && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        return;
      }
      clearBottomSettleRaf();
      if (jumpRefineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(jumpRefineRafRef.current);
        jumpRefineRafRef.current = null;
      }
      virtualizerBridgeRef.current?.cancelScroll?.();
      programmaticJumpUntilRef.current = 0;
      programmaticBottomScrollUntilRef.current = 0;
      pendingOwnSendScrollRef.current = false;
      const el = scrollContainerRef.current;
      if (!el) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom > BOTTOM_STICKY_PX) {
        isNearBottomRef.current = false;
        setShowJumpLatest(true);
      }
    },
    [clearBottomSettleRaf]
  );

  const turnJumpItems = useMemo(
    () => extractTurnJumpItems(messages, locale),
    [messages, locale]
  );

  const turnMessageIndexBySeq = useMemo(() => {
    const map = new Map<number, number>();
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "user") {
        map.set(m.seq, i);
      }
    }
    return map;
  }, [messages]);
  const turnMessageIndexBySeqRef = useRef(turnMessageIndexBySeq);
  turnMessageIndexBySeqRef.current = turnMessageIndexBySeq;

  const updateActiveTurnFromScroll = useCallback(() => {
    if (!effectiveVisibleRef.current) return;
    const container = scrollContainerRef.current;
    if (!container || turnJumpItems.length === 0) {
      setActiveTurnSeq(null);
      return;
    }
    if (container.clientHeight === 0 && container.scrollHeight === 0) {
      return;
    }
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom <= 24) {
      const lastSeq = turnJumpItems[turnJumpItems.length - 1].seq;
      setActiveTurnSeq((prev) => (prev === lastSeq ? prev : lastSeq));
      return;
    }

    // O(1) virtualizer path: zero `getBoundingClientRect()` DOM reflows during scrolling.
    const bridge = virtualizerBridgeRef.current;
    if (bridge) {
      const range = bridge.getVisibleIndexRange();
      if (range) {
        const indexMap = turnMessageIndexBySeqRef.current;
        let activeSeq = turnJumpItems[0].seq;
        for (let i = 0; i < turnJumpItems.length; i++) {
          const turn = turnJumpItems[i]!;
          const msgIdx = indexMap.get(turn.seq);
          if (msgIdx !== undefined && msgIdx <= range.startIndex) {
            activeSeq = turn.seq;
          } else if (msgIdx !== undefined) {
            break;
          }
        }
        setActiveTurnSeq((prev) => (prev === activeSeq ? prev : activeSeq));
        return;
      }
    }

    // Non-virtualized fallback (Node unit tests).
    const containerRect = container.getBoundingClientRect();
    const thresholdY = containerRect.top + 80;
    let activeSeq = turnJumpItems[0].seq;
    for (const turn of turnJumpItems) {
      const el = userMsgRefs.current.get(turn.seq);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top <= thresholdY) {
        activeSeq = turn.seq;
      } else {
        break;
      }
    }
    setActiveTurnSeq((prev) => (prev === activeSeq ? prev : activeSeq));
  }, [turnJumpItems]);

  const handleScroll = useCallback(() => {
    if (!effectiveVisibleRef.current) return;
    const el = scrollContainerRef.current;
    if (!el || (el.clientHeight === 0 && el.scrollHeight === 0)) return;
    if (el.clientHeight > 0) {
      lastVisibleScrollTopRef.current = el.scrollTop;
    }
    const next = reconcileChatBottomScrollState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      nowMs: Date.now(),
      programmaticBottomScrollUntil: programmaticBottomScrollUntilRef.current,
    });
    programmaticBottomScrollUntilRef.current = next.nextLockUntil;
    if (next.nextIsNearBottom !== null) {
      isNearBottomRef.current = next.nextIsNearBottom;
    }
    if (next.nextShowJumpLatest !== null) {
      const nextVal = next.nextShowJumpLatest;
      setShowJumpLatest((prev) => (prev === nextVal ? prev : nextVal));
    }
    updateActiveTurnFromScroll();
  }, [updateActiveTurnFromScroll]);

  useEffect(() => {
    updateActiveTurnFromScroll();
  }, [updateActiveTurnFromScroll]);

  const jumpToTurn = useCallback(
    (seq: number) => {
      const container = scrollContainerRef.current;
      if (!container) return;
      clearBottomSettleRaf();
      programmaticBottomScrollUntilRef.current = 0;
      programmaticJumpUntilRef.current = Date.now() + TURN_JUMP_LOCK_MS;
      pendingOwnSendScrollRef.current = false;
      isNearBottomRef.current = false;

      const bridge = virtualizerBridgeRef.current;
      const msgIdx = turnMessageIndexBySeqRef.current.get(seq);
      if (bridge && msgIdx !== undefined) {
        // Cancel any prior jump's reconcile loop before starting the new target jump,
        // and sync virtualizer viewport in the same click turn to avoid WebKit 1-frame blank paint.
        bridge.cancelScroll?.();
        bridge.scrollToIndex(msgIdx, { align: "start" });
        bridge.syncScrollOffset?.();
        if (jumpRefineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(jumpRefineRafRef.current);
        }
        if (typeof requestAnimationFrame === "function") {
          jumpRefineRafRef.current = requestAnimationFrame(() => {
            jumpRefineRafRef.current = null;
            const curContainer = scrollContainerRef.current;
            const curBridge = virtualizerBridgeRef.current;
            const targetEl = userMsgRefs.current.get(seq);
            if (
              curContainer &&
              targetEl &&
              (typeof curContainer.contains !== "function" || curContainer.contains(targetEl)) &&
              typeof curContainer.getBoundingClientRect === "function" &&
              typeof targetEl.getBoundingClientRect === "function"
            ) {
              const cRect = curContainer.getBoundingClientRect();
              const tRect = targetEl.getBoundingClientRect();
              const rawTop = Math.max(0, curContainer.scrollTop + (tRect.top - cRect.top) - 16);
              const maxTop = Math.max(0, curContainer.scrollHeight - curContainer.clientHeight);
              const targetTop =
                curContainer.scrollHeight > 0 && curContainer.clientHeight > 0
                  ? Math.min(rawTop, maxTop)
                  : rawTop;
              curBridge?.cancelScroll?.();
              curContainer.scrollTop = targetTop;
              curBridge?.syncScrollOffset?.({ cancelInFlightScroll: true });
            } else {
              curBridge?.cancelScroll?.();
              curBridge?.scrollToIndex(msgIdx, { align: "start" });
              curBridge?.syncScrollOffset?.();
            }
          });
        }
      } else {
        const el = userMsgRefs.current.get(seq);
        if (!el) return;
        const containerRect = container.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const targetTop = Math.max(0, container.scrollTop + (elRect.top - containerRect.top) - 16);
        container.scrollTo({ top: targetTop, behavior: "smooth" });
      }

      setActiveTurnSeq(seq);
      setHighlightedTurnSeq(seq);
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightedTurnSeq((prev) => (prev === seq ? null : prev));
      }, 1200);
    },
    [clearBottomSettleRaf]
  );

  const jumpToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    clearBottomSettleRaf();
    programmaticBottomScrollUntilRef.current = 0;
    programmaticJumpUntilRef.current = 0;
    pendingOwnSendScrollRef.current = false;
    isNearBottomRef.current = false;
    if (virtualizerBridgeRef.current) {
      virtualizerBridgeRef.current.cancelScroll?.();
      container.scrollTop = 0;
      virtualizerBridgeRef.current.syncScrollOffset?.({ cancelInFlightScroll: true });
    } else {
      container.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [clearBottomSettleRaf]);

  const markOwnSendScroll = useCallback(
    (scrollNow = false) => {
      pendingOwnSendScrollRef.current = true;
      isNearBottomRef.current = true;
      if (scrollNow) {
        setShowJumpLatest(false);
        scrollToBottom("smooth", true);
      }
    },
    [scrollToBottom]
  );

  // Reset per-session scroll & turn-jump state when switching sessions.
  useEffect(() => {
    setShowJumpLatest(false);
    setActiveTurnSeq(null);
    setHighlightedTurnSeq(null);
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    userMsgRefs.current.clear();
    initialScrolledKeyRef.current = "";
    lastAutoFollowSigRef.current = "";
    isNearBottomRef.current = true;
    lastVisibleScrollTopRef.current = null;
    programmaticJumpUntilRef.current = 0;
    programmaticBottomScrollUntilRef.current = 0;
    pendingOwnSendScrollRef.current = false;
    clearBottomSettleRaf();
    virtualizerBridgeRef.current?.measure();
  }, [clearBottomSettleRaf, sessionKey]);

  // Clear highlight timer and pending streaming scroll rAF on unmount.
  useEffect(() => {
    return () => {
      clearBottomSettleRaf();
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (streamScrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(streamScrollRafRef.current);
        streamScrollRafRef.current = null;
      }
      if (
        visibilityRestoreRafRef.current !== null &&
        typeof cancelAnimationFrame === "function"
      ) {
        cancelAnimationFrame(visibilityRestoreRafRef.current);
        visibilityRestoreRafRef.current = null;
      }
      if (jumpRefineRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(jumpRefineRafRef.current);
        jumpRefineRafRef.current = null;
      }
    };
  }, [clearBottomSettleRaf]);

  // Restore sticky bottom immediately when a keep-alive tab transitions hidden -> visible.
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = effectiveVisible;
    if (!effectiveVisible) {
      if (streamScrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(streamScrollRafRef.current);
        streamScrollRafRef.current = null;
      }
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
        if (isNearBottomRef.current) {
          scrollToBottom("instant");
          return;
        }
        restoreZeroedScrollTop(scrollContainerRef.current, lastVisibleScrollTopRef.current);
        virtualizerBridgeRef.current?.syncScrollOffset?.();
      };
      if (typeof requestAnimationFrame === "function") {
        visibilityRestoreRafRef.current = requestAnimationFrame(restore);
      } else {
        restore();
      }
    }
  }, [effectiveVisible, scrollToBottom]);

  // Keep sticky-bottom pinned when the scroll container shrinks vertically (e.g. when
  // the bottom "Thinking..." / alert banner mounts), preventing false "Latest" button flashes,
  // and recover virtualizer state when a hidden container (clientHeight === 0) becomes visible.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = scrollContainerRef.current;
    if (!el || typeof el.clientHeight !== "number") return;
    let prevClientHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextClientHeight = el.clientHeight;
      const becameVisible = prevClientHeight <= 0 && nextClientHeight > 0;
      const shrank = prevClientHeight > 0 && nextClientHeight > 0 && nextClientHeight < prevClientHeight;
      prevClientHeight = nextClientHeight;
      if (becameVisible && effectiveVisibleRef.current) {
        if (isNearBottomRef.current) {
          scrollToBottom("instant");
        } else {
          restoreZeroedScrollTop(el, lastVisibleScrollTopRef.current);
          virtualizerBridgeRef.current?.syncScrollOffset?.();
        }
        return;
      }
      if (!shrank || !effectiveVisibleRef.current || !isNearBottomRef.current) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - nextClientHeight;
      if (distanceFromBottom > 1) {
        programmaticBottomScrollUntilRef.current = Math.max(
          programmaticBottomScrollUntilRef.current,
          Date.now() + 180
        );
        el.scrollTop = el.scrollHeight;
        virtualizerBridgeRef.current?.syncScrollOffset?.();
      }
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [sessionKey, scrollToBottom]);

  // Auto-scroll to bottom on initial load (instant) and on new messages / streaming updates (if near bottom).
  useLayoutEffect(() => {
    if (!effectiveVisible) return;
    if (messageState.key !== sessionKey) return;
    if (
      messageState.list.length === 0 &&
      visibleOptimisticUserMsgs.length === 0 &&
      displayTail.length === 0
    ) {
      return;
    }
    const lastMsg = messageState.list[messageState.list.length - 1];
    const lastOpt = visibleOptimisticUserMsgs[visibleOptimisticUserMsgs.length - 1];
    const tailSig =
      displayTail.length > 0
        ? displayTail.map((seg) => `${seg.segment_id}:${seg.markdown.length}`).join(",")
        : "0";
    const contentSig = [
      sessionKey,
      messageState.list.length,
      lastMsg?.seq ?? 0,
      lastMsg?.markdown.length ?? 0,
      visibleOptimisticUserMsgs.length,
      lastOpt?.id ?? "",
      tailSig,
    ].join("\0");

    if (initialScrolledKeyRef.current !== sessionKey) {
      initialScrolledKeyRef.current = sessionKey;
      lastAutoFollowSigRef.current = contentSig;
      pendingOwnSendScrollRef.current = false;
      scrollToBottom("instant");
      return;
    }
    if (pendingOwnSendScrollRef.current) {
      lastAutoFollowSigRef.current = contentSig;
      pendingOwnSendScrollRef.current = false;
      scrollToBottom("smooth", true);
      return;
    }
    if (lastAutoFollowSigRef.current === contentSig) {
      return;
    }
    lastAutoFollowSigRef.current = contentSig;
    if (isNearBottomRef.current) {
      // Coalesce high-frequency streaming auto-follow scrolls into one rAF to avoid
      // forcing synchronous `scrollHeight` layout reads on every single chunk commit.
      if (displayTail.length > 0 && typeof requestAnimationFrame === "function") {
        if (streamScrollRafRef.current === null) {
          streamScrollRafRef.current = requestAnimationFrame(() => {
            streamScrollRafRef.current = null;
            if (effectiveVisibleRef.current && isNearBottomRef.current) {
              scrollToBottom("instant");
            }
          });
        }
      } else {
        scrollToBottom("smooth");
      }
    } else {
      setShowJumpLatest(true);
    }
  }, [effectiveVisible, messageState, visibleOptimisticUserMsgs, displayTail, sessionKey, scrollToBottom]);

  return {
    scrollContainerRef,
    userMsgRefs,
    virtualizerBridgeRef,
    turnJumpItems,
    activeTurnSeq,
    highlightedTurnSeq,
    showJumpLatest,
    scrollToBottom,
    handleScroll,
    handleUserScrollInterrupt,
    jumpToTurn,
    jumpToTop,
    markOwnSendScroll,
    notifyVirtualSizeChange,
    isStickyFollowingBottom,
  };
}
