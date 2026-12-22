import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, ChevronUp, Loader2 } from "lucide-react";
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
import { useRoomFeedScrollNavigation } from "./useRoomFeedScrollNavigation.js";
import { RoomFeedBanners, type WorkroomBannerActionKind } from "./RoomFeedBanners.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { RoomFeedComposer } from "./RoomFeedComposer.js";
import { useTranslation, type TranslateFn } from "../../i18n/index.js";

export interface RoomFeedPanelProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  messages: ReadonlyArray<WorkroomMessage>;
  hasMore?: boolean;
  loadingMore?: boolean;
  writesDisabled?: boolean;
  onLoadMore?: () => void;
  onMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onOpenFileLink?: (link: ParsedFileLink) => void;
  onRequestUnlock: () => void;
}

interface RoomFeedComposerContainerProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  primaryPath: string;
  isArchived: boolean;
  writesDisabled: boolean;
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
  hasMore = false,
  loadingMore = false,
  writesDisabled = false,
  onLoadMore,
  onMessagePosted,
  onWorkroomUpdated,
  onOpenFileLink,
  onRequestUnlock,
}: RoomFeedPanelProps) {
  const { t, locale } = useTranslation();
  const [expandedRefreshes, setExpandedRefreshes] = useState<Record<number, boolean>>({});
  const [bannerBusy, setBannerBusy] = useState<WorkroomBannerActionKind | null>(null);
  const [bannerError, setBannerError] = useState("");

  const activeRoomIdRef = useRef<string>(workroom.id);
  activeRoomIdRef.current = workroom.id;
  const unmountedRef = useRef<boolean>(false);
  const quoteHandlerRef = useRef<((msg: WorkroomMessage) => void) | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const {
    timelineRef,
    msgNodeRefs,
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
  } = useRoomFeedScrollNavigation({
    roomId: workroom.id,
    messages,
    loadingMore,
    onLoadMore,
  });

  useEffect(() => {
    setBannerBusy(null);
    setBannerError("");
    setExpandedRefreshes({});
  }, [workroom.id]);

  const messagesById = useMemo(() => {
    const map = new Map<number, WorkroomMessage>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  const primaryPath = useMemo(() => getPrimaryWorkspacePath(workroom), [workroom]);
  const showActionBanner = shouldShowWorkroomActionBanner(workroom);
  const isArchived = workroom.status === "archived";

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
      void handleBannerAction(kind);
    },
    [handleBannerAction]
  );

  return (
    <div className="flex flex-col h-full min-h-0 bg-canvas rounded-2xl border border-line overflow-hidden">
      <RoomFeedBanners
        workroom={workroom}
        showActionBanner={showActionBanner}
        isArchived={isArchived}
        writesDisabled={writesDisabled}
        bannerBusy={bannerBusy}
        bannerError={bannerError}
        t={t}
        onBannerAction={onBannerActionStable}
        onDismissBannerError={handleDismissBannerError}
      />

      {/* Message Timeline + Floating Jump Controls */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={timelineRef}
          data-testid="room-feed-timeline"
          onScroll={handleTimelineScroll}
          onWheel={handleUserScrollInterrupt}
          onTouchStart={handleUserScrollInterrupt}
          onTouchMove={handleUserScrollInterrupt}
          className="flex-1 overflow-y-auto p-4 pb-14 flex flex-col gap-3 min-h-0"
        >
          {hasMore && onLoadMore && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={handleLoadMoreClick}
                className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface hover:bg-hover px-3 py-1 text-[11px] text-fg-secondary disabled:opacity-50 transition"
              >
                {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>{t("feed.loadOlder")}</span>
              </button>
            </div>
          )}

          {messages.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center py-12 text-center gap-1.5">
              <p className="text-xs font-medium text-fg-secondary">{t("feed.emptyTitle")}</p>
              <p className="text-[11px] text-fg-muted max-w-sm">
                {t("feed.emptyDesc", {
                  target: workroom.lead_coworker_id
                    ? `@${workroom.lead_coworker_id}`
                    : t("feed.emptyTargetTeam"),
                })}
              </p>
            </div>
          ) : (
            messages.map((msg) => (
              <RoomFeedMessageCard
                key={msg.id}
                msg={msg}
                workroom={workroom}
                primaryPath={primaryPath}
                isArchived={isArchived}
                expanded={Boolean(expandedRefreshes[msg.id])}
                referencedMsg={msg.ref_msg_id ? messagesById.get(msg.ref_msg_id) : undefined}
                isJumpHighlighted={highlightedOwnerMsgId === msg.id}
                locale={locale}
                t={t}
                onToggleRefreshMarker={toggleRefreshMarker}
                onQuoteForward={handleQuoteForward}
                onOpenFileLink={onOpenFileLink}
                registerMessageNode={registerMessageNode}
              />
            ))
          )}
        </div>

        {/* Floating @owner Jump Navigation & Jump-to-Latest Pill Bar */}
        {(ownerMessageIds.length > 0 || showJumpBottom) && (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex items-center justify-end gap-2">
            {ownerMessageIds.length > 0 && (
              <div
                data-testid="owner-jump-nav"
                role="group"
                aria-label={t("feed.ownerJumpAria")}
                className="pointer-events-auto inline-flex items-center gap-0.5 rounded-full border border-info-line bg-elevated/95 backdrop-blur px-2 py-1 text-[11px] font-medium text-fg shadow-lg"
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
                className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-line bg-elevated/95 backdrop-blur px-3 py-1.5 text-[11px] font-medium text-fg shadow-lg hover:bg-active transition"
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
