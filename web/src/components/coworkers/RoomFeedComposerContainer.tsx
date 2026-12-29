import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionPostWorkroomMessage,
  type EditWorkroomMessageResponse,
  type FileTreeEntry,
  type HydraClient,
  type PostWorkroomMessageRequest,
  type PostWorkroomMessageResponse,
  type VaultKeyManager,
  type WithdrawWorkroomMessageResponse,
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
  getQuoteForwardRecipients,
  reconcileComposerRecipients,
  resolveComposerRecipients,
} from "./roomFeedHelpers.js";
import { RoomFeedComposer } from "./RoomFeedComposer.js";
import { WorkroomQueuedMessagesDock } from "./WorkroomQueuedMessagesDock.js";
import { selectQueuedWorkroomMessages } from "./workroomQueuedMessages.js";
import { useWorkroomQueuedMessageActions } from "./useWorkroomQueuedMessageActions.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface RoomFeedComposerContainerProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  messages: ReadonlyArray<WorkroomMessage>;
  primaryPath: string;
  isArchived: boolean;
  writesDisabled: boolean;
  isMobile: boolean;
  t: TranslateFn;
  markPendingOwnSendScroll: () => void;
  onMessagePosted?: (resp: PostWorkroomMessageResponse) => void;
  onMessageUpdated?: (resp: EditWorkroomMessageResponse) => void;
  onMessageDeleted?: (resp: WithdrawWorkroomMessageResponse) => void;
  onWorkroomUpdated?: (room: WorkroomSummary) => void;
  onRequestUnlock: () => void;
  quoteHandlerRef: React.MutableRefObject<((msg: WorkroomMessage) => void) | null>;
  editQueuedHandlerRef: React.MutableRefObject<((msg: WorkroomMessage) => void) | null>;
  withdrawQueuedHandlerRef: React.MutableRefObject<((msg: WorkroomMessage) => void) | null>;
}

/**
 * Owns all high-frequency composer draft/attachment/popover state so typing in
 * the Workroom textarea NEVER re-renders `RoomFeedPanel` or its message cards.
 */
export function RoomFeedComposerContainer({
  client,
  vault,
  machineId,
  workroom,
  messages,
  primaryPath,
  isArchived,
  writesDisabled,
  isMobile,
  t,
  markPendingOwnSendScroll,
  onMessagePosted,
  onMessageUpdated,
  onMessageDeleted,
  onWorkroomUpdated,
  onRequestUnlock,
  quoteHandlerRef,
  editQueuedHandlerRef,
  withdrawQueuedHandlerRef,
}: RoomFeedComposerContainerProps) {
  const [recipients, setRecipients] = useState<string[]>(() =>
    getDefaultComposerRecipients(workroom)
  );
  const [recipientsManuallySet, setRecipientsManuallySet] = useState(false);
  const [quotedMsg, setQuotedMsg] = useState<WorkroomMessage | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const draftBodyRef = useRef(draftBody);
  draftBodyRef.current = draftBody;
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
      if (next.length === prev.length && next.every((id, idx) => id === prev[idx])) {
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
        if (limitErr) setError(limitErr);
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
          if (sentImageIds.has(img.id)) revokeImageDraft(img);
          else remainingImages.push(img);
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
        if (onMessagePosted) onMessagePosted(res.payload);
        else if (res.payload.workroom) onWorkroomUpdated?.(res.payload.workroom);
      }
    } finally {
      if (!unmountedRef.current && activeRoomIdRef.current === targetRoomId) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  };

  const queuedItems = useMemo(
    () => selectQueuedWorkroomMessages(messages, workroom),
    [messages, workroom]
  );

  const queuedActions = useWorkroomQueuedMessageActions({
    client,
    vault,
    machineId,
    workroom,
    queuedItems,
    writesDisabled,
    isArchived,
    draftBodyRef,
    textareaRef,
    onDraftBodyChange: setDraftBody,
    onMessageUpdated,
    onMessageDeleted,
    onRequestUnlock,
    t,
  });

  editQueuedHandlerRef.current = queuedActions.startEditMessage;
  withdrawQueuedHandlerRef.current = (msg: WorkroomMessage) => {
    void queuedActions.withdrawMessage(msg);
  };

  useEffect(() => {
    return () => {
      editQueuedHandlerRef.current = null;
      withdrawQueuedHandlerRef.current = null;
    };
  }, [editQueuedHandlerRef, withdrawQueuedHandlerRef]);

  const composerKeyboard = useChatComposerKeyboard({
    canSubmit: !isArchived && !writesDisabled && !sending && !processingImages && hasSendableContent,
    onSubmit: () => void handleSend(),
  });

  return (
    <>
      <WorkroomQueuedMessagesDock
        workroom={workroom}
        items={queuedItems}
        editingMessageId={queuedActions.editingMessageId}
        editingDraft={queuedActions.editingDraft}
        busyIds={queuedActions.busyIds}
        dockError={queuedActions.dockError}
        withdrawNotice={queuedActions.withdrawNotice}
        interruptConfirmItem={queuedActions.interruptConfirmItem}
        interruptBusy={queuedActions.interruptBusy}
        writesDisabled={writesDisabled}
        isMobile={isMobile}
        t={t}
        onEditingDraftChange={queuedActions.setEditingDraft}
        onStartEdit={queuedActions.startEditMessage}
        onCancelEdit={queuedActions.cancelEditMessage}
        onSaveEdit={(msg) => void queuedActions.saveEditMessage(msg)}
        onWithdraw={(msg) => void queuedActions.withdrawMessage(msg)}
        onRequestInterrupt={queuedActions.requestInterruptDeliver}
        onCancelInterrupt={queuedActions.cancelInterruptDeliver}
        onConfirmInterrupt={() => void queuedActions.confirmInterruptDeliver()}
        onDismissError={queuedActions.dismissDockError}
        onDismissNotice={queuedActions.dismissWithdrawNotice}
        onLoadWithdrawnIntoDraft={queuedActions.loadWithdrawnIntoDraft}
      />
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
    </>
  );
}
