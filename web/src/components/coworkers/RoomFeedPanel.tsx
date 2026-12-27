import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ChevronDown, ChevronUp, History, Loader2, RefreshCw, Users } from "lucide-react";
import {
  ActionAcknowledgeWorkroom,
  ActionArchiveWorkroom,
  ActionPostWorkroomMessage,
  ActionResumeWorkroom,
  ActionUnarchiveWorkroom,
  type FileTreeEntry,
  type HydraClient,
  type ParsedFileLink,
  type PostWorkroomMessageRequest,
  type PostWorkroomMessageResponse,
  type VaultKeyManager,
  type WorkroomActionResponse,
  type WorkroomMessage,
  type WorkroomSummary,
} from "@hydra/protocol";
import { useChatComposerKeyboard } from "../../utils/composerKeyboard.js";
import {
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  MAX_TOTAL_IMAGE_BYTES,
  fileDraftKey,
  processImageFile,
  revokeImageDraft,
  revokeImageDrafts,
  toProtocolAttachments,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import {
  getBusyTargetedMembers,
  getDefaultComposerRecipients,
  getPrimaryWorkspacePath,
  getQuoteForwardRecipients,
  reconcileComposerRecipients,
  resolveComposerRecipients,
  shouldShowWorkroomActionBanner,
} from "./roomFeedHelpers.js";
import {
  useRoomFeedScrollNavigation,
  type RoomFeedVirtualizerBridge,
} from "./useRoomFeedScrollNavigation.js";
import { RoomFeedBanners, type WorkroomBannerActionKind } from "./RoomFeedBanners.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { RoomFeedComposer } from "./RoomFeedComposer.js";
import { WorkroomRosterToast } from "./WorkroomRosterToast.js";
import { useIsMobile } from "../mobile/useIsMobile.js";
import {
  formatRosterDeltaCounts,
  getOutOfSyncLinkedGroups,
  isRosterSystemNoticeMessage,
} from "./workGroupHelpers.js";
import { useTranslation, type TranslateFn } from "../../i18n/index.js";

export interface RoomFeedPanelProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  messages: ReadonlyArray<WorkroomMessage>;
  referencedMessagesById?: Readonly<Record<number, WorkroomMessage>>;
  historyExpanded?: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  writesDisabled?: boolean;
  isMobileImmersive?: boolean;
  onLoadMore?: () => void;
  onCollapseHistory?: () => void;
  onMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onOpenGroupSync?: (groupId: string, groupName: string) => void;
  onOpenFileLink?: (link: ParsedFileLink, preferredWorkspaceId?: string) => void;
  onRequestUnlock: () => void;
}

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

interface VirtualizedRoomMessagesProps {
  messages: ReadonlyArray<WorkroomMessage>;
  timelineRef: React.MutableRefObject<HTMLDivElement | null>;
  virtualizerBridgeRef: React.MutableRefObject<RoomFeedVirtualizerBridge | null>;
  onVirtualSizeChange: () => void;
  renderCard: (msg: WorkroomMessage) => React.ReactNode;
}

function VirtualizedRoomMessages({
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

interface RoomFeedComposerContainerProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  primaryPath: string;
  isArchived: boolean;
  writesDisabled: boolean;
  isMobile: boolean;
  t: TranslateFn;
  markPendingOwnSendScroll: () => void;
  onMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onRequestUnlock: () => void;
  quoteHandlerRef: React.MutableRefObject<((msg: WorkroomMessage) => void) | null>;
}

/**
 * Owns all high-frequency composer draft/attachment/popover state so typing in
 * the Workroom textarea NEVER re-renders `RoomFeedPanel` or its message cards.
 */
function RoomFeedComposerContainer({
  client,
  vault,
  machineId,
  workroom,
  primaryPath,
  isArchived,
  writesDisabled,
  isMobile,
  t,
  markPendingOwnSendScroll,
  onMessagePosted,
  onWorkroomUpdated,
  onRequestUnlock,
  quoteHandlerRef,
}: RoomFeedComposerContainerProps) {
  const [recipients, setRecipients] = useState<string[]>(() =>
    getDefaultComposerRecipients(workroom)
  );
  const [recipientsManuallySet, setRecipientsManuallySet] = useState(false);
  const [quotedMsg, setQuotedMsg] = useState<WorkroomMessage | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [attachedImages, setAttachedImages] = useState<ComposerImageDraft[]>([]);
  const attachedImagesRef = useRef<ComposerImageDraft[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<ComposerFileDraft[]>([]);
  const attachedFilesRef = useRef<ComposerFileDraft[]>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const processingImagesCountRef = useRef<number>(0);
  const attachmentGenRef = useRef<number>(0);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [error, setError] = useState("");

  const activeRoomIdRef = useRef<string>(workroom.id);
  activeRoomIdRef.current = workroom.id;
  const workroomRef = useRef<WorkroomSummary>(workroom);
  workroomRef.current = workroom;
  const unmountedRef = useRef<boolean>(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      attachmentGenRef.current += 1;
      revokeImageDrafts(attachedImagesRef.current);
      attachedImagesRef.current = [];
      attachedFilesRef.current = [];
    };
  }, []);

  useEffect(() => {
    setRecipients(getDefaultComposerRecipients(workroom));
    setRecipientsManuallySet(false);
    setQuotedMsg(null);
    setDraftBody("");
    attachmentGenRef.current += 1;
    processingImagesCountRef.current = 0;
    setProcessingImages(false);
    revokeImageDrafts(attachedImagesRef.current);
    attachedImagesRef.current = [];
    attachedFilesRef.current = [];
    setAttachedImages([]);
    setAttachedFiles([]);
    setFilePickerOpen(false);
    setDragActive(false);
    sendingRef.current = false;
    setSending(false);
    setError("");
  }, [workroom.id]);

  useEffect(() => {
    setRecipients((prev) => {
      const next = reconcileComposerRecipients(prev, workroom);
      if (
        next.length === prev.length &&
        next.every((id, idx) => id === prev[idx])
      ) {
        return prev;
      }
      return next;
    });
  }, [workroom.members, workroom.lead_coworker_id]);

  quoteHandlerRef.current = (msg: WorkroomMessage) => {
    setQuotedMsg(msg);
    setRecipients(getQuoteForwardRecipients(msg, workroomRef.current));
    setRecipientsManuallySet(true);
  };

  useEffect(() => {
    return () => {
      quoteHandlerRef.current = null;
    };
  }, [quoteHandlerRef]);

  const attachedFilePathSet = useMemo(
    () => new Set(attachedFiles.filter((f) => !f.startLine).map((f) => f.path)),
    [attachedFiles]
  );
  const hasAttachments = attachedImages.length > 0 || attachedFiles.length > 0;
  const hasSendableContent = draftBody.trim().length > 0 || hasAttachments;

  const { recipients: effectiveRecipients, fromMention: recipientsFromMention } = useMemo(
    () =>
      resolveComposerRecipients({
        draftBody,
        selectedRecipients: recipients,
        manuallySet: recipientsManuallySet,
        room: workroom,
      }),
    [draftBody, recipients, recipientsManuallySet, workroom]
  );

  const busyTargetedMembers = useMemo(
    () =>
      getBusyTargetedMembers({
        draftBody,
        hasAttachments,
        effectiveRecipients,
        room: workroom,
      }),
    [draftBody, hasAttachments, effectiveRecipients, workroom]
  );

  const addImageFiles = useCallback(
    async (rawFiles: FileList | File[]) => {
      const list = Array.from(rawFiles);
      if (list.length === 0) return;
      const gen = attachmentGenRef.current;
      processingImagesCountRef.current += 1;
      setProcessingImages(true);
      setError("");
      const processed: ComposerImageDraft[] = [];
      try {
        for (const file of list) {
          if (gen !== attachmentGenRef.current || unmountedRef.current) {
            revokeImageDrafts(processed);
            return;
          }
          const draft = await processImageFile(file);
          if (gen !== attachmentGenRef.current || unmountedRef.current) {
            revokeImageDraft(draft);
            revokeImageDrafts(processed);
            return;
          }
          processed.push(draft);
        }

        const current = attachedImagesRef.current;
        let currentCount = current.length;
        let currentBytes = current.reduce((sum, img) => sum + img.sizeBytes, 0);
        const accepted: ComposerImageDraft[] = [];
        let limitErr = "";

        for (const draft of processed) {
          if (currentCount >= MAX_PROMPT_IMAGES) {
            revokeImageDraft(draft);
            if (!limitErr) {
              limitErr = t("chat.view.errMaxImages", { max: MAX_PROMPT_IMAGES });
            }
            continue;
          }
          if (currentBytes + draft.sizeBytes > MAX_TOTAL_IMAGE_BYTES) {
            revokeImageDraft(draft);
            if (!limitErr) {
              limitErr = t("chat.view.errImageBytesLimit");
            }
            continue;
          }
          accepted.push(draft);
          currentCount += 1;
          currentBytes += draft.sizeBytes;
        }
        if (limitErr) {
          setError(limitErr);
        }
        if (accepted.length > 0) {
          const next = [...current, ...accepted];
          attachedImagesRef.current = next;
          setAttachedImages(next);
        }
      } catch (e) {
        revokeImageDrafts(processed);
        if (!unmountedRef.current && gen === attachmentGenRef.current) {
          setError(e instanceof Error ? e.message : t("chat.view.errAttachImage"));
        }
      } finally {
        if (!unmountedRef.current && gen === attachmentGenRef.current) {
          processingImagesCountRef.current = Math.max(0, processingImagesCountRef.current - 1);
          setProcessingImages(processingImagesCountRef.current > 0);
        }
      }
    },
    [t]
  );

  const removeAttachedImage = useCallback((id: string) => {
    const next = attachedImagesRef.current.filter((img) => {
      if (img.id === id) {
        revokeImageDraft(img);
        return false;
      }
      return true;
    });
    attachedImagesRef.current = next;
    setAttachedImages(next);
  }, []);

  const addProjectFile = useCallback(
    (entry: FileTreeEntry) => {
      const cleanPath = entry.path.trim();
      if (!cleanPath) return;
      const key = fileDraftKey(cleanPath);
      const current = attachedFilesRef.current;
      if (current.some((f) => fileDraftKey(f.path, f.startLine, f.endLine) === key)) {
        setFilePickerOpen(false);
        return;
      }
      if (current.length >= MAX_PROMPT_FILES) {
        setError(t("chat.view.errMaxFiles", { max: MAX_PROMPT_FILES }));
        setFilePickerOpen(false);
        return;
      }
      const next: ComposerFileDraft[] = [
        ...current,
        {
          id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          path: cleanPath,
        },
      ];
      attachedFilesRef.current = next;
      setAttachedFiles(next);
      setFilePickerOpen(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [t]
  );

  const removeAttachedFile = useCallback((id: string) => {
    const next = attachedFilesRef.current.filter((f) => f.id !== id);
    attachedFilesRef.current = next;
    setAttachedFiles(next);
  }, []);

  const toggleRecipient = useCallback(
    (id: string) => {
      setRecipientsManuallySet(true);
      if (id === "all") {
        setRecipients(["all"]);
        return;
      }
      const base = effectiveRecipients.filter((r) => r !== "all");
      if (base.includes(id)) {
        const next = base.filter((r) => r !== id);
        setRecipients(next.length > 0 ? next : getDefaultComposerRecipients(workroom));
      } else {
        setRecipients([...base, id]);
      }
    },
    [effectiveRecipients, workroom]
  );

  const handleSend = async () => {
    const rawDraft = draftBody;
    const body = rawDraft.trim();
    const sentImages = attachedImagesRef.current;
    const sentFiles = attachedFilesRef.current;
    const attachments = toProtocolAttachments(sentImages, sentFiles);
    if (
      (!body && attachments.length === 0) ||
      isArchived ||
      writesDisabled ||
      sendingRef.current ||
      processingImages
    ) {
      return;
    }
    const targetRoomId = workroom.id;
    const sentImageIds = new Set(sentImages.map((img) => img.id));
    const sentFileIds = new Set(sentFiles.map((f) => f.id));
    sendingRef.current = true;
    setSending(true);
    setError("");
    try {
      // Fresh Ed25519 signing at send time from the atomic targetRoomId/machineId snapshot.
      const payload: PostWorkroomMessageRequest = {
        room_id: targetRoomId,
        recipients: effectiveRecipients,
        body_md: body,
        ref_msg_id: quotedMsg?.id,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      const res = await dispatchSignedCoworkerAction<PostWorkroomMessageResponse>({
        client,
        vault,
        machineId,
        action: ActionPostWorkroomMessage,
        payload,
        onRequestUnlock,
      });
      if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) {
        return;
      }
      if (res.locked) return;
      if (!res.ok) {
        setError(res.error ?? t("feed.errSendMessage"));
        return;
      }
      markPendingOwnSendScroll();
      setDraftBody((prev) => (prev === rawDraft ? "" : prev));
      if (sentImageIds.size > 0) {
        const remainingImages: ComposerImageDraft[] = [];
        for (const img of attachedImagesRef.current) {
          if (sentImageIds.has(img.id)) {
            revokeImageDraft(img);
          } else {
            remainingImages.push(img);
          }
        }
        attachedImagesRef.current = remainingImages;
        setAttachedImages(remainingImages);
      }
      if (sentFileIds.size > 0) {
        const remainingFiles = attachedFilesRef.current.filter((f) => !sentFileIds.has(f.id));
        attachedFilesRef.current = remainingFiles;
        setAttachedFiles(remainingFiles);
      }
      setFilePickerOpen(false);
      setQuotedMsg(null);
      setRecipientsManuallySet(false);
      setRecipients(getDefaultComposerRecipients(workroom));
      if (res.payload) {
        if (onMessagePosted) {
          onMessagePosted(res.payload);
        } else if (res.payload.workroom) {
          onWorkroomUpdated?.(res.payload.workroom);
        }
      }
    } finally {
      if (!unmountedRef.current && activeRoomIdRef.current === targetRoomId) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const composerKeyboard = useChatComposerKeyboard({
    canSubmit: !isArchived && !writesDisabled && !sending && !processingImages && hasSendableContent,
    onSubmit: () => void handleSend(),
  });

  return (
    <RoomFeedComposer
      client={client}
      machineId={machineId}
      workroom={workroom}
      primaryPath={primaryPath}
      isArchived={isArchived}
      writesDisabled={writesDisabled}
      sending={sending}
      processingImages={processingImages}
      error={error}
      quotedMsg={quotedMsg}
      draftBody={draftBody}
      attachedImages={attachedImages}
      attachedFiles={attachedFiles}
      attachedFilePathSet={attachedFilePathSet}
      filePickerOpen={filePickerOpen}
      dragActive={dragActive}
      hasSendableContent={hasSendableContent}
      effectiveRecipients={effectiveRecipients}
      recipientsFromMention={recipientsFromMention}
      busyTargetedMembers={busyTargetedMembers}
      composerKeyboard={composerKeyboard}
      imageInputRef={imageInputRef}
      textareaRef={textareaRef}
      isMobile={isMobile}
      t={t}
      onDraftBodyChange={setDraftBody}
      onClearQuote={() => setQuotedMsg(null)}
      onToggleRecipient={toggleRecipient}
      onAddImageFiles={(files) => void addImageFiles(files)}
      onRemoveAttachedImage={removeAttachedImage}
      onAddProjectFile={addProjectFile}
      onRemoveAttachedFile={removeAttachedFile}
      onToggleFilePicker={() => setFilePickerOpen((v) => !v)}
      onCloseFilePicker={() => {
        setFilePickerOpen(false);
        requestAnimationFrame(() => textareaRef.current?.focus());
      }}
      onDragActiveChange={setDragActive}
      onDropNonImageError={() => setError(t("chat.view.errOnlyImagesDrop"))}
      onSend={() => void handleSend()}
    />
  );
}

function RoomFeedPanelInner({
  client,
  vault,
  machineId,
  workroom,
  messages,
  referencedMessagesById,
  historyExpanded = false,
  hasMore = false,
  loadingMore = false,
  writesDisabled = false,
  isMobileImmersive = false,
  onLoadMore,
  onCollapseHistory,
  onMessagePosted,
  onWorkroomUpdated,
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
  const pendingJumpRefIdRef = useRef<number | null>(null);
  const refNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
  } = useRoomFeedScrollNavigation({
    roomId: workroom.id,
    feedEpochMsgId,
    messages,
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
  }, [workroom.id, machineId]);

  const messagesById = useMemo(() => {
    const map = new Map<number, WorkroomMessage>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const cycleNumberByMarkerId = useMemo(() => {
    const map = new Map<number, number>();
    let cycleNum = currentCycleNum;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.sender_type === "system" && m.kind === "context_refresh") {
        map.set(m.id, Math.max(2, cycleNum));
        cycleNum -= 1;
      }
    }
    return map;
  }, [messages, currentCycleNum]);

  const showRefNotLoadedNotice = useCallback(
    (refId: number) => {
      setRefNotice(t("feed.epoch.refNotLoaded", { id: refId }));
      if (refNoticeTimerRef.current !== null) {
        clearTimeout(refNoticeTimerRef.current);
      }
      refNoticeTimerRef.current = setTimeout(() => {
        refNoticeTimerRef.current = null;
        setRefNotice("");
      }, 4000);
    },
    [t]
  );

  // Complete deferred cross-epoch #id jump after upward load settles.
  useEffect(() => {
    const pendingId = pendingJumpRefIdRef.current;
    if (pendingId === null || loadingMore) return;
    pendingJumpRefIdRef.current = null;
    if (!jumpToMessageById(pendingId)) {
      showRefNotLoadedNotice(pendingId);
    }
  }, [loadingMore, messages, jumpToMessageById, showRefNotLoadedNotice]);

  const showEarlierEpochBar =
    !hasMore &&
    !historyExpanded &&
    feedEpochMsgId > 0 &&
    earlierMessageCount > 0 &&
    Boolean(onLoadMore);

  const canLoadAnyEarlier = Boolean(onLoadMore) && (hasMore || showEarlierEpochBar);

  const handleJumpToRef = useCallback(
    (refMsgId: number) => {
      setRefNotice("");
      if (jumpToMessageById(refMsgId)) {
        return;
      }
      if (canLoadAnyEarlier && !loadingMore) {
        pendingJumpRefIdRef.current = refMsgId;
        handleLoadMoreClick();
        return;
      }
      showRefNotLoadedNotice(refMsgId);
    },
    [canLoadAnyEarlier, handleLoadMoreClick, jumpToMessageById, loadingMore, showRefNotLoadedNotice]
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
    feedEpochMsgId > 0 && messages.some((m) => m.id === feedEpochMsgId);
  const showTrailingBoundaryDivider =
    historyExpanded &&
    feedEpochMsgId > 0 &&
    messages.length > 0 &&
    !hasCurrentEpochMarkerInMessages &&
    messages[messages.length - 1]!.id < feedEpochMsgId;

  const primaryPath = useMemo(() => getPrimaryWorkspacePath(workroom), [workroom]);
  const showActionBanner = shouldShowWorkroomActionBanner(workroom);
  const isArchived = workroom.status === "archived";

  useEffect(() => {
    if (!isTabVisible || isArchived || writesDisabled) {
      setConfirmArchiveOpen(false);
    }
  }, [isTabVisible, isArchived, writesDisabled]);

  const registerMessageNode = useCallback(
    (msgId: number, node: HTMLElement | null) => {
      if (node) {
        msgNodeRefs.current.set(msgId, node);
      } else {
        msgNodeRefs.current.delete(msgId);
      }
    },
    [msgNodeRefs]
  );

  const toggleRefreshMarker = useCallback((msgId: number) => {
    setExpandedRefreshes((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);

  const handleQuoteForward = useCallback((msg: WorkroomMessage) => {
    quoteHandlerRef.current?.(msg);
  }, []);

  const handleDismissBannerError = useCallback(() => {
    setBannerError("");
  }, []);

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
      if (unmountedRef.current || activeRoomIdRef.current !== targetRoomId) {
        return;
      }
      setBannerBusy(null);
      if (res.locked) return;
      if (!res.ok) {
        setBannerError(res.error ?? t("feed.banner.errAction", { kind }));
        return;
      }
      if (res.payload?.workroom) {
        onWorkroomUpdated?.(res.payload.workroom);
      }
    },
    [client, machineId, onRequestUnlock, onWorkroomUpdated, t, vault, workroom.id, writesDisabled]
  );

  const onBannerActionStable = useCallback(
    (kind: WorkroomBannerActionKind) => {
      if (kind === "archive") {
        setConfirmArchiveOpen(true);
        return;
      }
      void handleBannerAction(kind);
    },
    [handleBannerAction]
  );

  const archiveConfirmSpec = confirmArchiveOpen
    ? buildWorkroomConfirmation({ kind: "archive", workroomTitle: workroom.title }, t)
    : null;

  const outOfSyncGroups = useMemo(() => getOutOfSyncLinkedGroups(workroom), [workroom]);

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

      {/* Out-of-Sync Linked Work Group Banner */}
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

      {/* Message Timeline + Floating Jump Controls + Non-Blocking 6s Roster Toast */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <WorkroomRosterToast
          client={client}
          machineId={machineId}
          roomId={workroom.id}
        />
        <div
          ref={timelineRef}
          data-testid="room-feed-timeline"
          onScroll={handleTimelineScroll}
          onWheel={handleUserScrollInterrupt}
          onTouchStart={handleUserScrollInterrupt}
          onTouchMove={handleUserScrollInterrupt}
          className={`flex-1 overflow-y-auto flex flex-col min-h-0 ${
            isMobile ? "p-2.5 pb-12 gap-2.5" : "p-4 pb-14 gap-3"
          }`}
        >
          {/* Non-sticky top history controls: Load older / Earlier epoch bar / Collapse history */}
          {(hasMore || showEarlierEpochBar || (historyExpanded && feedEpochMsgId > 0 && onCollapseHistory)) && (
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

          {messages.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-12 text-center gap-1.5">
              {feedEpochMsgId > 0 ? (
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
              messages={messages}
              timelineRef={timelineRef}
              virtualizerBridgeRef={virtualizerBridgeRef}
              onVirtualSizeChange={notifyVirtualSizeChange}
              renderCard={(msg) => (
                <RoomFeedMessageCard
                  key={msg.id}
                  msg={msg}
                  workroom={workroom}
                  primaryPath={primaryPath}
                  isArchived={isArchived}
                  expanded={Boolean(expandedRefreshes[msg.id])}
                  cycleNumber={cycleNumberByMarkerId.get(msg.id)}
                  referencedMsg={
                    msg.ref_msg_id
                      ? (messagesById.get(msg.ref_msg_id) ??
                        referencedMessagesById?.[msg.ref_msg_id])
                      : undefined
                  }
                  isJumpHighlighted={highlightedOwnerMsgId === msg.id}
                  locale={locale}
                  t={t}
                  onToggleRefreshMarker={toggleRefreshMarker}
                  onQuoteForward={handleQuoteForward}
                  onJumpToRef={handleJumpToRef}
                  onOpenFileLink={onOpenFileLink}
                  registerMessageNode={registerMessageNode}
                />
              )}
            />
          ) : (
            messages.map((msg) => (
              <RoomFeedMessageCard
                key={msg.id}
                msg={msg}
                workroom={workroom}
                primaryPath={primaryPath}
                isArchived={isArchived}
                expanded={Boolean(expandedRefreshes[msg.id])}
                cycleNumber={cycleNumberByMarkerId.get(msg.id)}
                referencedMsg={
                  msg.ref_msg_id
                    ? (messagesById.get(msg.ref_msg_id) ??
                      referencedMessagesById?.[msg.ref_msg_id])
                    : undefined
                }
                isJumpHighlighted={highlightedOwnerMsgId === msg.id}
                locale={locale}
                t={t}
                onToggleRefreshMarker={toggleRefreshMarker}
                onQuoteForward={handleQuoteForward}
                onJumpToRef={handleJumpToRef}
                onOpenFileLink={onOpenFileLink}
                registerMessageNode={registerMessageNode}
              />
            ))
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

        {/* Floating @owner Jump Navigation & Jump-to-Latest Pill Bar */}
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
        primaryPath={primaryPath}
        isArchived={isArchived}
        writesDisabled={writesDisabled}
        isMobile={isMobile}
        t={t}
        markPendingOwnSendScroll={markPendingOwnSendScroll}
        onMessagePosted={onMessagePosted}
        onWorkroomUpdated={onWorkroomUpdated}
        onRequestUnlock={onRequestUnlock}
        quoteHandlerRef={quoteHandlerRef}
      />
    </div>
  );
}

export const RoomFeedPanel = React.memo(RoomFeedPanelInner);
