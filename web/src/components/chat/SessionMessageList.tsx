import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, Check, Copy, GitBranch, History, Loader2, RotateCcw } from "lucide-react";
import type { ContentMessage, LiveSegment, ParsedFileLink } from "@hydra/protocol";
import { MarkdownContent } from "../MarkdownContent.js";
import { TurnJumpRail, type TurnJumpItem } from "../TurnJumpRail.js";
import { formatRelativeTime } from "../../views/sorting.js";
import type { OptimisticUserMessage } from "../../utils/optimisticMessages.js";
import {
  isSegmentActivelyStreaming,
  type LiveProjectionState,
} from "../../lib/conversationProjection.js";
import {
  cancelVirtualizerScroll,
  measureVisibleElement,
  syncVirtualizerViewport,
  useMeasuredScrollMargin,
  useVirtualizerScrollSync,
} from "../../lib/useVirtualizerScrollSync.js";
import { renderVirtualizedNormalFlowList } from "../../lib/virtualizedListLayout.js";
import type { SessionMessageVirtualizerBridge } from "./useSessionScrollNavigation.js";
import { useTranslation } from "../../i18n/index.js";

const SESSION_MESSAGE_GAP_PX = 20;

function estimateSessionMessageHeight(m: ContentMessage | undefined): number {
  if (!m) return 96;
  const len = m.markdown.length;
  if (m.role === "user") {
    return Math.min(320, Math.max(64, 52 + Math.ceil(len / 80) * 22));
  }
  return Math.min(640, Math.max(88, 64 + Math.ceil(len / 110) * 24));
}

interface VirtualizedSessionMessagesProps {
  messages: ContentMessage[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  virtualizerBridgeRef?: React.RefObject<SessionMessageVirtualizerBridge | null>;
  onVirtualSizeChange?: () => void;
  isStickyFollowingBottom?: () => boolean;
  renderItem: (m: ContentMessage, idx: number) => React.ReactNode;
}

function VirtualizedSessionMessages({
  messages,
  scrollContainerRef,
  virtualizerBridgeRef,
  onVirtualSizeChange,
  isStickyFollowingBottom,
  renderItem,
}: VirtualizedSessionMessagesProps) {
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const getScrollElement = useCallback(() => scrollContainerRef.current, [scrollContainerRef]);
  const getInitialOffset = useCallback(
    () => scrollContainerRef.current?.scrollTop ?? 0,
    [scrollContainerRef]
  );
  const estimateSize = useCallback(
    (index: number) => estimateSessionMessageHeight(messagesRef.current[index]),
    []
  );
  const getItemKey = useCallback(
    (index: number) => messagesRef.current[index]?.seq ?? index,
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
    gap: SESSION_MESSAGE_GAP_PX,
    scrollMargin,
    scrollPaddingStart: 16,
    initialRect: { width: 800, height: 700 },
  });

  const { syncScrollOffset } = useVirtualizerScrollSync({
    virtualizer,
    getScrollElement,
    count: messages.length,
  });

  // Preserve viewport stability when items strictly above the visible viewport
  // (`item.end <= scrollOffset`) expand/collapse while reading scrolled-up history.
  // Never adjust for fold-spanning items or while sticky-following / jumping.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (isStickyFollowingBottom?.()) return false;
    return item.end <= (instance.scrollOffset ?? 0);
  };

  if (virtualizerBridgeRef) {
    virtualizerBridgeRef.current = {
      getVisibleIndexRange: () => {
        const items = virtualizer.getVirtualItems();
        if (items.length === 0) return null;
        const scrollTop = scrollContainerRef.current?.scrollTop ?? 0;
        const threshold = scrollTop + 80;
        let firstIdx = items[0]!.index;
        for (let i = 0; i < items.length; i++) {
          if (items[i]!.start <= threshold) {
            firstIdx = items[i]!.index;
          } else {
            break;
          }
        }
        return {
          startIndex: firstIdx,
          endIndex: items[items.length - 1]!.index,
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
  }

  useEffect(() => {
    return () => {
      if (virtualizerBridgeRef) {
        virtualizerBridgeRef.current = null;
      }
    };
  }, [virtualizerBridgeRef]);

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  useLayoutEffect(() => {
    onVirtualSizeChange?.();
    syncVirtualizerViewport(virtualizer, getScrollElement(), messagesRef.current.length);
  }, [totalSize, onVirtualSizeChange, virtualizer, getScrollElement]);

  return renderVirtualizedNormalFlowList({
    listContainerRef,
    virtualizer,
    virtualItems,
    totalSize,
    gapPx: SESSION_MESSAGE_GAP_PX,
    renderRow: (vItem) => {
      const m = messages[vItem.index];
      return m ? renderItem(m, vItem.index) : null;
    },
  });
}

export interface OptimisticUserMessageBubbleProps {
  message: OptimisticUserMessage;
  projectPath: string;
  isNativeControl: boolean;
  isCopied: boolean;
  onCopy: (id: string, markdown: string) => void;
  onOpenFileLink: (link: ParsedFileLink) => void;
}

function OptimisticUserMessageBubbleInner({
  message,
  projectPath,
  isNativeControl,
  isCopied,
  onCopy,
  onOpenFileLink,
}: OptimisticUserMessageBubbleProps) {
  const { t, locale } = useTranslation();
  const rel = formatRelativeTime(message.timestamp, Date.now(), locale);
  return (
    <div data-testid="optimistic-user-message" className="group flex justify-end">
      <div className="max-w-[88%] md:max-w-[78%] rounded-2xl rounded-br-md border border-line-subtle bg-elevated px-3.5 py-2.5 space-y-1 transition">
        <MarkdownContent
          markdown={message.markdown}
          projectPath={projectPath}
          onOpenFileLink={onOpenFileLink}
        />
        <div className="flex items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={() => onCopy(message.id, message.markdown)}
              title={isCopied ? t("chat.messages.copied") : t("chat.messages.copyMessage")}
              aria-label={isCopied ? t("chat.messages.copiedMessage") : t("chat.messages.copyMessage")}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:text-fg transition"
            >
              {isCopied ? (
                <Check className="h-2.5 w-2.5 text-success" />
              ) : (
                <Copy className="h-2.5 w-2.5" />
              )}
              <span>{isCopied ? t("chat.messages.copied") : t("common.copy")}</span>
            </button>
            <button
              type="button"
              disabled
              title={t("chat.messages.waitRecorded")}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface disabled:opacity-40 px-1.5 py-0.5 text-[10.5px] text-fg-secondary transition"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              <span>{t("common.back")}</span>
            </button>
            {isNativeControl && (
              <button
                type="button"
                disabled
                title={t("chat.messages.waitRecorded")}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface disabled:opacity-40 px-1.5 py-0.5 text-[10.5px] text-fg-secondary transition"
              >
                <GitBranch className="h-2.5 w-2.5" />
                <span>{t("chat.header.fork")}</span>
              </button>
            )}
          </div>
          <div className="flex items-center justify-end gap-1.5 text-[10px] text-fg-muted tabular-nums">
            <span>{t("chat.messages.remoteOrigin")}</span>
            {rel && <span>{rel}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

export const OptimisticUserMessageBubble = React.memo(OptimisticUserMessageBubbleInner);

export interface LiveStreamTailProps {
  segments: LiveSegment[];
  projection: Pick<LiveProjectionState, "status">;
  isActiveTurn: boolean;
  projectPath: string;
  onOpenFileLink: (link: ParsedFileLink) => void;
}

function LiveStreamTailInner({
  segments,
  projection,
  isActiveTurn,
  projectPath,
  onOpenFileLink,
}: LiveStreamTailProps) {
  const { t } = useTranslation();
  if (segments.length === 0) return null;
  return (
    <>
      {segments.map((seg) => {
        const streaming = isSegmentActivelyStreaming(projection, seg);
        return (
          <div
            key={seg.segment_id}
            data-testid="live-segment"
            data-segment-id={seg.segment_id}
            data-segment-status={streaming ? "streaming" : "sealed"}
            className={`space-y-1.5 px-0.5 ${streaming ? "opacity-95" : ""}`}
          >
            <MarkdownContent
              markdown={seg.markdown}
              projectPath={projectPath}
              isStreaming={streaming}
              onOpenFileLink={onOpenFileLink}
            />
            {streaming ? (
              <div
                data-testid="live-segment-streaming-indicator"
                className="inline-flex items-center gap-1.5 text-[11px] text-info"
              >
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>{t("chat.messages.streaming")}</span>
              </div>
            ) : !isActiveTurn ? (
              <div
                data-testid="unpersisted-partial-badge"
                className="inline-flex items-center gap-1.5 text-[10.5px] text-fg-muted"
              >
                <span>{t("chat.messages.partialOutput")}</span>
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

export const LiveStreamTail = React.memo(LiveStreamTailInner);

export interface SessionMessageListProps {
  sessionKey: string;
  projectPath: string;
  messages: ContentMessage[];
  visibleOptimisticUserMsgs: OptimisticUserMessage[];
  displayTail: LiveSegment[];
  projection: Pick<LiveProjectionState, "status">;
  loadingMessages: boolean;
  isActiveTurn: boolean;
  isNativeControl: boolean;
  rewindBusy: boolean;
  forkBusySeq: number | null;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  userMsgRefs: React.MutableRefObject<Map<number, HTMLDivElement>>;
  virtualizerBridgeRef?: React.RefObject<SessionMessageVirtualizerBridge | null>;
  onVirtualSizeChange?: () => void;
  isStickyFollowingBottom?: () => boolean;
  turnJumpItems: TurnJumpItem[];
  activeTurnSeq: number | null;
  highlightedTurnSeq: number | null;
  showJumpLatest: boolean;
  onScroll: () => void;
  onUserScrollInterrupt: (
    e?: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>
  ) => void;
  onOpenFileLink: (link: ParsedFileLink) => void;
  onSelectRewindTarget: (message: ContentMessage) => void;
  onForkFrom: (seq: number) => void;
  onJumpToTurn: (seq: number) => void;
  onJumpTop: () => void;
  onJumpBottom: () => void;
}

function SessionMessageListInner({
  sessionKey,
  projectPath,
  messages,
  visibleOptimisticUserMsgs,
  displayTail,
  projection,
  loadingMessages,
  isActiveTurn,
  isNativeControl,
  rewindBusy,
  forkBusySeq,
  scrollContainerRef,
  userMsgRefs,
  virtualizerBridgeRef,
  onVirtualSizeChange,
  isStickyFollowingBottom,
  turnJumpItems,
  activeTurnSeq,
  highlightedTurnSeq,
  showJumpLatest,
  onScroll,
  onUserScrollInterrupt,
  onOpenFileLink,
  onSelectRewindTarget,
  onForkFrom,
  onJumpToTurn,
  onJumpTop,
  onJumpBottom,
}: SessionMessageListProps) {
  const { t, locale } = useTranslation();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const userMsgRefCallbacksRef = useRef<Map<number, (el: HTMLDivElement | null) => void>>(
    new Map()
  );

  const getUserMsgRefCallback = useCallback(
    (seq: number) => {
      let cb = userMsgRefCallbacksRef.current.get(seq);
      if (!cb) {
        cb = (el: HTMLDivElement | null) => {
          if (el) {
            userMsgRefs.current.set(seq, el);
          } else {
            userMsgRefs.current.delete(seq);
          }
        };
        userMsgRefCallbacksRef.current.set(seq, cb);
      }
      return cb;
    },
    [userMsgRefs]
  );

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      userMsgRefCallbacksRef.current.clear();
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  const prevSessionKeyRef = useRef(sessionKey);

  useEffect(() => {
    setCopiedKey(null);
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      userMsgRefCallbacksRef.current.clear();
    }
    clearCopyTimer();
  }, [clearCopyTimer, sessionKey]);

  const copyMessageText = useCallback(
    async (key: string, markdown: string) => {
      const capturedSessionKey = sessionKeyRef.current;
      let ok = false;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(markdown);
          ok = true;
        } catch {
          ok = false;
        }
      }
      if (!ok && typeof document !== "undefined") {
        const prevFocused = document.activeElement as HTMLElement | null;
        const ta = document.createElement("textarea");
        ta.value = markdown;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        try {
          ta.select();
          ok = document.execCommand("copy");
        } catch {
          ok = false;
        } finally {
          if (ta.parentNode) {
            ta.parentNode.removeChild(ta);
          }
          prevFocused?.focus?.();
        }
      }
      if (!ok || unmountedRef.current || sessionKeyRef.current !== capturedSessionKey) return;
      setCopiedKey(key);
      clearCopyTimer();
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (!unmountedRef.current && sessionKeyRef.current === capturedSessionKey) {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }
      }, 1500);
    },
    [clearCopyTimer]
  );

  const useVirtualized =
    typeof window !== "undefined" && typeof ResizeObserver !== "undefined";

  const renderMessageItem = (m: ContentMessage, idx: number) => {
    const rel = formatRelativeTime(m.timestamp, Date.now(), locale);
    const subsequentCount = messages.length - 1 - idx;
    const isPendingMsg = Boolean(m.pending);
    const actionDisabled =
      isActiveTurn || rewindBusy || forkBusySeq !== null || isPendingMsg;
    const msgCopyKey = String(m.seq);
    const isCopied = copiedKey === msgCopyKey;
    if (m.role === "user") {
      return (
        <div
          key={m.seq}
          data-turn-seq={m.seq}
          ref={getUserMsgRefCallback(m.seq)}
          className="hydra-card-contain group flex justify-end"
        >
          <div
            className={`max-w-[88%] md:max-w-[78%] rounded-2xl rounded-br-md border bg-elevated px-3.5 py-2.5 space-y-1 transition ${
              highlightedTurnSeq === m.seq
                ? "border-accent ring-2 ring-accent-line"
                : "border-line-subtle"
            }`}
          >
            <MarkdownContent
              markdown={m.markdown}
              projectPath={projectPath}
              onOpenFileLink={onOpenFileLink}
            />
            <div className="flex items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity">
                <button
                  type="button"
                  onClick={() => void copyMessageText(msgCopyKey, m.markdown)}
                  title={isCopied ? t("chat.messages.copied") : t("chat.messages.copyMessage")}
                  aria-label={
                    isCopied
                      ? t("chat.messages.copiedMessage")
                      : t("chat.messages.copyMessage")
                  }
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:text-fg transition"
                >
                  {isCopied ? (
                    <Check className="h-2.5 w-2.5 text-success" />
                  ) : (
                    <Copy className="h-2.5 w-2.5" />
                  )}
                  <span>{isCopied ? t("chat.messages.copied") : t("common.copy")}</span>
                </button>
                <button
                  type="button"
                  disabled={actionDisabled}
                  onClick={() => onSelectRewindTarget(m)}
                  title={
                    isPendingMsg
                      ? t("chat.messages.waitRecorded")
                      : isActiveTurn
                        ? t("chat.messages.waitTurnFinish")
                        : t("chat.messages.backToMessageTitle")
                  }
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:text-fg transition"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  <span>{t("common.back")}</span>
                </button>
                {isNativeControl && (
                  <button
                    type="button"
                    disabled={actionDisabled}
                    onClick={() => onForkFrom(m.seq)}
                    title={
                      isPendingMsg
                        ? t("chat.messages.waitRecorded")
                        : t("chat.messages.forkFromTurnTitle")
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:text-fg transition"
                  >
                    {forkBusySeq === m.seq ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <GitBranch className="h-2.5 w-2.5" />
                    )}
                    <span>{t("chat.header.fork")}</span>
                  </button>
                )}
              </div>
              <div className="flex items-center justify-end gap-1.5 text-[10px] text-fg-muted tabular-nums">
                {m.has_checkpoint && (
                  <span
                    title={t("chat.messages.checkpointRecordedTitle")}
                    className="inline-flex items-center text-warning"
                  >
                    <History className="h-2.5 w-2.5" />
                  </span>
                )}
                {m.origin === "remote" && <span>{t("chat.messages.remoteOrigin")}</span>}
                {rel && <span>{rel}</span>}
              </div>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div key={m.seq} className="hydra-card-contain group space-y-1.5 px-0.5">
        <MarkdownContent
          markdown={m.markdown}
          projectPath={projectPath}
          onOpenFileLink={onOpenFileLink}
        />
        <div className="flex items-center gap-1.5 text-[11px] text-fg-muted tabular-nums">
          {rel && <span>{rel}</span>}
          <button
            type="button"
            onClick={() => void copyMessageText(msgCopyKey, m.markdown)}
            title={isCopied ? t("chat.messages.copied") : t("chat.messages.copyReply")}
            aria-label={
              isCopied ? t("chat.messages.copiedReply") : t("chat.messages.copyReply")
            }
            className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-1.5 py-0.5 text-[10.5px] text-fg-muted hover:text-fg opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition"
          >
            {isCopied ? (
              <Check className="h-2.5 w-2.5 text-success" />
            ) : (
              <Copy className="h-2.5 w-2.5" />
            )}
            <span>{isCopied ? t("chat.messages.copied") : t("common.copy")}</span>
          </button>
          {isNativeControl && (
            <button
              type="button"
              disabled={actionDisabled}
              onClick={() => onForkFrom(m.seq)}
              title={
                subsequentCount === 0
                  ? t("chat.messages.forkFromHereTitle")
                  : t("chat.messages.forkFromReplyTitle")
              }
              className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover disabled:opacity-40 px-1.5 py-0.5 text-[10.5px] text-fg-muted hover:text-fg opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition"
            >
              {forkBusySeq === m.seq ? (
                <Loader2 className="h-2.5 w-2.5 animate-spin" />
              ) : (
                <GitBranch className="h-2.5 w-2.5" />
              )}
              <span>{t("chat.header.fork")}</span>
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={scrollContainerRef}
        data-testid="session-message-timeline"
        onScroll={onScroll}
        onWheel={onUserScrollInterrupt}
        onTouchMove={onUserScrollInterrupt}
        style={{ overflowAnchor: "none" }}
        className={`h-full overflow-y-auto px-3 py-4 md:px-6 md:py-6 ${
          turnJumpItems.length >= 2 ? "pr-8 md:pr-10" : ""
        }`}
      >
        <div className="max-w-3xl mx-auto space-y-5">
          {loadingMessages &&
            messages.length === 0 &&
            visibleOptimisticUserMsgs.length === 0 &&
            displayTail.length === 0 && (
              <p className="text-xs text-fg-muted text-center py-8">{t("chat.messages.loading")}</p>
            )}
          {!loadingMessages &&
            messages.length === 0 &&
            visibleOptimisticUserMsgs.length === 0 &&
            displayTail.length === 0 && (
              <p className="text-xs text-fg-muted text-center py-8">{t("chat.messages.empty")}</p>
            )}
          {messages.length > 0 &&
            (useVirtualized ? (
              <VirtualizedSessionMessages
                messages={messages}
                scrollContainerRef={scrollContainerRef}
                virtualizerBridgeRef={virtualizerBridgeRef}
                onVirtualSizeChange={onVirtualSizeChange}
                isStickyFollowingBottom={isStickyFollowingBottom}
                renderItem={renderMessageItem}
              />
            ) : (
              messages.map((m, idx) => renderMessageItem(m, idx))
            ))}

          {/* Session-scoped optimistic user bubbles shown immediately while waiting for read_messages */}
          {visibleOptimisticUserMsgs.map((opt) => (
            <OptimisticUserMessageBubble
              key={opt.id}
              message={opt}
              projectPath={projectPath}
              isNativeControl={isNativeControl}
              isCopied={copiedKey === opt.id}
              onCopy={(id, markdown) => void copyMessageText(id, markdown)}
              onOpenFileLink={onOpenFileLink}
            />
          ))}

          {/* Segmented live streaming bubbles / read-only unpersisted partial output */}
          <LiveStreamTail
            segments={displayTail}
            projection={projection}
            isActiveTurn={isActiveTurn}
            projectPath={projectPath}
            onOpenFileLink={onOpenFileLink}
          />
        </div>
      </div>

      {/* Floating right-edge Turn Jump Rail (collapsed ticks -> expandable turn list) */}
      <TurnJumpRail
        turns={turnJumpItems}
        activeTurnSeq={activeTurnSeq}
        onJumpToTurn={onJumpToTurn}
        onJumpTop={onJumpTop}
        onJumpBottom={onJumpBottom}
      />

      {/* Floating Jump to Latest button when user scrolled up */}
      {showJumpLatest && (
        <button
          type="button"
          onClick={onJumpBottom}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full border border-line bg-elevated px-3.5 py-2 text-xs font-medium text-fg shadow-lg hover:bg-active transition"
        >
          <ArrowDown className="h-3.5 w-3.5" />
          <span>{t("chat.messages.latest")}</span>
        </button>
      )}
    </div>
  );
}

export const SessionMessageList = React.memo(SessionMessageListInner);
