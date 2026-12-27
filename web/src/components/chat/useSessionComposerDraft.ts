import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileTreeEntry, SlashCommand } from "@hydra/protocol";
import type { FileMentionPopoverHandle } from "../FileMentionPopover.js";
import type {
  SlashCommandPopoverHandle,
  SlashSelectMode,
} from "../SlashCommandPopover.js";
import {
  isZeroArgControlCommand,
  parseControlSlashCommand,
  type ParsedControlSlashCommand,
} from "../../utils/controlSlashCommands.js";
import {
  detectActiveFileMention,
  removeMentionToken,
  type ActiveFileMention,
} from "../../utils/fileMention.js";
import {
  applySlashCommand,
  detectActiveSlashTrigger,
  type ActiveSlashTrigger,
} from "../../utils/slashCommand.js";
import {
  MAX_PROMPT_FILES,
  MAX_PROMPT_IMAGES,
  MAX_TOTAL_IMAGE_BYTES,
  fileDraftKey,
  processImageFile,
  revokeImageDraft,
  revokeImageDrafts,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import { useTranslation } from "../../i18n/index.js";

export const COMPOSER_TEXTAREA_MAX_HEIGHT = 112;

export function syncComposerTextareaSize(
  el: Pick<HTMLTextAreaElement, "style" | "scrollHeight">,
  maxHeight = COMPOSER_TEXTAREA_MAX_HEIGHT
): { height: number; overflowing: boolean } {
  el.style.height = "auto";
  el.style.overflowY = "hidden";
  const contentHeight = el.scrollHeight;
  if (contentHeight <= 0) {
    return { height: 0, overflowing: false };
  }
  const overflowing = contentHeight > maxHeight;
  const height = Math.min(contentHeight, maxHeight);
  el.style.height = `${height}px`;
  el.style.overflowY = overflowing ? "auto" : "hidden";
  return { height, overflowing };
}

export function canSubmitComposerDraft(opts: {
  hasSendableContent: boolean;
  sending: boolean;
  processingImages: boolean;
  queueActionsDisabled: boolean;
  isControlCommandInput: boolean;
  machineOffline: boolean;
  composerDisabled?: boolean;
  hasPendingInteractions: boolean;
}): boolean {
  return (
    opts.hasSendableContent &&
    !opts.sending &&
    !opts.processingImages &&
    (!opts.queueActionsDisabled || (opts.isControlCommandInput && !opts.machineOffline)) &&
    !opts.composerDisabled &&
    !opts.hasPendingInteractions
  );
}

export interface ExternalFileAttachmentRequest {
  id: number;
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface UseSessionComposerDraftParams {
  sessionKey: string;
  isNativeControl: boolean;
  supportsImages: boolean;
  supportsFileContext: boolean;
  supportsSlashCommands: boolean;
  allowDollarSkill: boolean;
  pendingExternalFile?: ExternalFileAttachmentRequest | null;
  onConsumeExternalFile?: (consumedId?: number) => void;
  onExecuteControlSlashCommand?: (
    parsed: ParsedControlSlashCommand
  ) => Promise<{ clearInput: boolean }>;
  onError: (msg: string) => void;
}

export interface UseSessionComposerDraftResult {
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  attachedImages: ComposerImageDraft[];
  attachedFiles: ComposerFileDraft[];
  attachedImagesRef: React.RefObject<ComposerImageDraft[]>;
  attachedFilesRef: React.RefObject<ComposerFileDraft[]>;
  attachedFilePathSet: Set<string>;
  processingImages: boolean;
  dragActive: boolean;
  setDragActive: React.Dispatch<React.SetStateAction<boolean>>;
  activeMention: ActiveFileMention | null;
  setActiveMention: React.Dispatch<React.SetStateAction<ActiveFileMention | null>>;
  activeSlash: ActiveSlashTrigger | null;
  setActiveSlash: React.Dispatch<React.SetStateAction<ActiveSlashTrigger | null>>;
  imageInputRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  mentionPopoverRef: React.RefObject<FileMentionPopoverHandle | null>;
  slashPopoverRef: React.RefObject<SlashCommandPopoverHandle | null>;
  addImageFiles: (rawFiles: FileList | File[]) => Promise<void>;
  addProjectFile: (path: string, startLine?: number, endLine?: number) => void;
  removeAttachedImage: (id: string) => void;
  removeAttachedFile: (id: string) => void;
  handleSelectMention: (entry: FileTreeEntry) => void;
  handleSelectSlash: (cmd: SlashCommand, mode?: SlashSelectMode) => void;
  isControlCommandInput: boolean;
  tryExecuteControlSlashCommand: (textToSend: string, hasAttachments: boolean) => Promise<boolean>;
  syncComposerTriggers: (value: string, caret: number | null) => void;
  triggerSlashMenu: () => void;
  triggerAtMention: () => void;
  clearSentDraft: (
    textToSend: string,
    sentImageIds: ReadonlySet<string>,
    sentFileIds: ReadonlySet<string>
  ) => void;
}

export function useSessionComposerDraft({
  sessionKey,
  isNativeControl,
  supportsImages,
  supportsFileContext,
  supportsSlashCommands,
  allowDollarSkill,
  pendingExternalFile,
  onConsumeExternalFile,
  onExecuteControlSlashCommand,
  onError,
}: UseSessionComposerDraftParams): UseSessionComposerDraftResult {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const [attachedImages, setAttachedImages] = useState<ComposerImageDraft[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<ComposerFileDraft[]>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [activeMention, setActiveMention] = useState<ActiveFileMention | null>(null);
  const [activeSlash, setActiveSlash] = useState<ActiveSlashTrigger | null>(null);

  const attachedImagesRef = useRef<ComposerImageDraft[]>([]);
  attachedImagesRef.current = attachedImages;
  const attachedFilesRef = useRef<ComposerFileDraft[]>([]);
  attachedFilesRef.current = attachedFiles;
  const attachmentGenRef = useRef<number>(0);
  const processingImagesCountRef = useRef<number>(0);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionPopoverRef = useRef<FileMentionPopoverHandle | null>(null);
  const slashPopoverRef = useRef<SlashCommandPopoverHandle | null>(null);
  const lastConsumedExtFileIdRef = useRef<number>(0);
  const unmountedRef = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const attachedFilePathSet = useMemo(
    () => new Set(attachedFiles.filter((f) => !f.startLine).map((f) => f.path)),
    [attachedFiles]
  );

  // Reset per-session attachment/trigger state when switching sessions.
  // Deliberately preserve `input` across `sessionKey` changes.
  useEffect(() => {
    setActiveSlash(null);
    attachmentGenRef.current += 1;
    processingImagesCountRef.current = 0;
    setProcessingImages(false);
    revokeImageDrafts(attachedImagesRef.current);
    attachedImagesRef.current = [];
    attachedFilesRef.current = [];
    setAttachedImages([]);
    setAttachedFiles([]);
    setActiveMention(null);
    setDragActive(false);
  }, [sessionKey]);

  // Revoke any remaining image object URLs on unmount and invalidate in-flight image work.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      attachmentGenRef.current += 1;
      revokeImageDrafts(attachedImagesRef.current);
    };
  }, []);

  // Auto-grow textarea up to 4 lines and only enable vertical scroll when overflowing.
  // Skip forced synchronous layout (`style.height = "auto"` + `scrollHeight`) when typing
  // short single-line input that cannot shrink or wrap beyond current height.
  const prevSizedInputRef = useRef<{ length: number; newlines: number; height: number }>({
    length: 0,
    newlines: 0,
    height: 0,
  });
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let newlines = 0;
    for (let i = 0; i < input.length; i++) {
      if (input.charCodeAt(i) === 10) newlines++;
    }
    const prev = prevSizedInputRef.current;
    const isShortSingleLineGrow =
      newlines === 0 &&
      prev.newlines === 0 &&
      prev.height > 0 &&
      prev.height < COMPOSER_TEXTAREA_MAX_HEIGHT &&
      input.length > prev.length &&
      input.length < 48;
    if (isShortSingleLineGrow) {
      prevSizedInputRef.current = { length: input.length, newlines, height: prev.height };
      return;
    }
    const measured = syncComposerTextareaSize(el);
    prevSizedInputRef.current = {
      length: input.length,
      newlines,
      height: measured.height,
    };
  }, [input]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.offsetWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = el.offsetWidth;
      if (nextWidth === 0) {
        lastWidth = 0;
        return;
      }
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      syncComposerTextareaSize(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const addImageFiles = useCallback(
    async (rawFiles: FileList | File[]) => {
      const list = Array.from(rawFiles);
      if (list.length === 0) return;
      if (!supportsImages) {
        onErrorRef.current(
          isNativeControl
            ? t("chat.view.errNoImageSupport")
            : t("chat.view.errImageNeedsNative")
        );
        return;
      }
      const gen = attachmentGenRef.current;
      processingImagesCountRef.current += 1;
      setProcessingImages(true);
      onErrorRef.current("");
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

        // Enforce count & total byte limits atomically against latest live attachments
        // right before committing state, revoking any overflow drafts immediately.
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
          onErrorRef.current(limitErr);
        }
        if (accepted.length > 0) {
          const next = [...current, ...accepted];
          attachedImagesRef.current = next;
          setAttachedImages(next);
        }
      } catch (e) {
        revokeImageDrafts(processed);
        if (!unmountedRef.current && gen === attachmentGenRef.current) {
          onErrorRef.current(e instanceof Error ? e.message : t("chat.view.errAttachImage"));
        }
      } finally {
        if (!unmountedRef.current && gen === attachmentGenRef.current) {
          processingImagesCountRef.current = Math.max(0, processingImagesCountRef.current - 1);
          setProcessingImages(processingImagesCountRef.current > 0);
        }
      }
    },
    [isNativeControl, supportsImages, t]
  );

  const addProjectFile = useCallback(
    (path: string, startLine?: number, endLine?: number) => {
      if (!supportsFileContext) {
        onErrorRef.current(t("chat.view.errFileNeedsNative"));
        return;
      }
      const cleanPath = path.trim();
      if (!cleanPath) return;
      const key = fileDraftKey(cleanPath, startLine, endLine);
      const current = attachedFilesRef.current;
      if (current.some((item) => item.id === key)) return;
      if (current.length >= MAX_PROMPT_FILES) {
        onErrorRef.current(t("chat.view.errMaxFiles", { max: MAX_PROMPT_FILES }));
        return;
      }
      const next = [...current, { id: key, path: cleanPath, startLine, endLine }];
      attachedFilesRef.current = next;
      setAttachedFiles(next);
    },
    [supportsFileContext, t]
  );

  useEffect(() => {
    if (!pendingExternalFile || pendingExternalFile.id === lastConsumedExtFileIdRef.current) {
      return;
    }
    lastConsumedExtFileIdRef.current = pendingExternalFile.id;
    addProjectFile(
      pendingExternalFile.path,
      pendingExternalFile.startLine,
      pendingExternalFile.endLine
    );
    onConsumeExternalFile?.(pendingExternalFile.id);
    textareaRef.current?.focus();
  }, [pendingExternalFile, addProjectFile, onConsumeExternalFile]);

  const removeAttachedImage = useCallback((id: string) => {
    const current = attachedImagesRef.current;
    const target = current.find((img) => img.id === id);
    if (target) revokeImageDraft(target);
    const next = current.filter((img) => img.id !== id);
    attachedImagesRef.current = next;
    setAttachedImages(next);
  }, []);

  const removeAttachedFile = useCallback((id: string) => {
    const next = attachedFilesRef.current.filter((f) => f.id !== id);
    attachedFilesRef.current = next;
    setAttachedFiles(next);
  }, []);

  const handleSelectMention = useCallback(
    (entry: FileTreeEntry) => {
      addProjectFile(entry.path);
      if (activeMention) {
        const next = removeMentionToken(input, activeMention);
        setInput(next.text);
        setActiveMention(null);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            if (el.value === next.text) {
              el.setSelectionRange(next.caret, next.caret);
            }
          }
        });
      } else {
        setActiveMention(null);
      }
    },
    [activeMention, addProjectFile, input]
  );

  const handleSelectSlash = useCallback(
    (cmd: SlashCommand, mode: SlashSelectMode = "execute") => {
      if (!activeSlash) return;
      if (mode === "execute" && onExecuteControlSlashCommand && isZeroArgControlCommand(cmd)) {
        const parsed = parseControlSlashCommand(`/${cmd.name}`);
        setActiveSlash(null);
        setActiveMention(null);
        if (parsed) {
          const prevInput = input;
          void onExecuteControlSlashCommand(parsed).then(({ clearInput }) => {
            if (clearInput && !unmountedRef.current) {
              setInput((curr) => (curr === prevInput ? "" : curr));
            }
          });
        }
        return;
      }
      const next = applySlashCommand(input, activeSlash, cmd);
      setInput(next.text);
      setActiveSlash(null);
      setActiveMention(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          if (el.value === next.text) {
            el.setSelectionRange(next.caret, next.caret);
          }
        }
      });
    },
    [activeSlash, input, onExecuteControlSlashCommand]
  );

  const isControlCommandInput = Boolean(
    onExecuteControlSlashCommand && parseControlSlashCommand(input) !== null
  );

  const tryExecuteControlSlashCommand = useCallback(
    async (textToSend: string, hasAttachments: boolean): Promise<boolean> => {
      if (!onExecuteControlSlashCommand || hasAttachments) return false;
      const trimmed = textToSend.trim();
      if (!trimmed) return false;
      const parsedControl = parseControlSlashCommand(trimmed);
      if (!parsedControl) return false;
      setActiveSlash(null);
      setActiveMention(null);
      const { clearInput } = await onExecuteControlSlashCommand(parsedControl);
      if (clearInput && !unmountedRef.current) {
        setInput((prev) => (prev === textToSend ? "" : prev));
      }
      return true;
    },
    [onExecuteControlSlashCommand]
  );

  const syncComposerTriggers = useCallback(
    (value: string, caret: number | null) => {
      if (caret === null) {
        setActiveSlash(null);
        setActiveMention(null);
        return;
      }
      if (supportsSlashCommands) {
        const slash = detectActiveSlashTrigger(value, caret, allowDollarSkill);
        if (slash) {
          setActiveSlash(slash);
          setActiveMention(null);
          return;
        }
      }
      setActiveSlash(null);
      if (!supportsFileContext) {
        setActiveMention(null);
        return;
      }
      setActiveMention(detectActiveFileMention(value, caret));
    },
    [allowDollarSkill, supportsFileContext, supportsSlashCommands]
  );

  const triggerSlashMenu = useCallback(() => {
    if (!supportsSlashCommands) return;
    const el = textareaRef.current;
    const trimmedStart = input.replace(/^\s+/, "");
    let nextVal = input;
    let nextCaret = 1;
    if (trimmedStart.startsWith("/")) {
      const leadLen = input.length - trimmedStart.length;
      const spaceIdx = trimmedStart.search(/\s/);
      nextCaret = leadLen + (spaceIdx < 0 ? trimmedStart.length : spaceIdx);
    } else {
      nextVal = `/${input}`;
      nextCaret = 1;
    }
    setInput(nextVal);
    setActiveMention(null);
    setActiveSlash(detectActiveSlashTrigger(nextVal, nextCaret, allowDollarSkill));
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        if (el.value === nextVal) {
          el.setSelectionRange(nextCaret, nextCaret);
        }
      }
    });
  }, [allowDollarSkill, input, supportsSlashCommands]);

  const triggerAtMention = useCallback(() => {
    if (!supportsFileContext) return;
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? input.length;
    const before = input.slice(0, caret);
    const after = input.slice(caret);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const insert = needsSpace ? " @" : "@";
    const nextVal = before + insert + after;
    const nextCaret = before.length + insert.length;
    setInput(nextVal);
    setActiveSlash(null);
    setActiveMention(detectActiveFileMention(nextVal, nextCaret));
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        if (el.value === nextVal) {
          el.setSelectionRange(nextCaret, nextCaret);
        }
      }
    });
  }, [input, supportsFileContext]);

  const clearSentDraft = useCallback(
    (
      textToSend: string,
      sentImageIds: ReadonlySet<string>,
      sentFileIds: ReadonlySet<string>
    ) => {
      setInput((prev) => (prev === textToSend ? "" : prev));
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
      setActiveMention(null);
      setActiveSlash(null);
    },
    []
  );

  return {
    input,
    setInput,
    attachedImages,
    attachedFiles,
    attachedImagesRef,
    attachedFilesRef,
    attachedFilePathSet,
    processingImages,
    dragActive,
    setDragActive,
    activeMention,
    setActiveMention,
    activeSlash,
    setActiveSlash,
    imageInputRef,
    textareaRef,
    mentionPopoverRef,
    slashPopoverRef,
    addImageFiles,
    addProjectFile,
    removeAttachedImage,
    removeAttachedFile,
    handleSelectMention,
    handleSelectSlash,
    isControlCommandInput,
    tryExecuteControlSlashCommand,
    syncComposerTriggers,
    triggerSlashMenu,
    triggerAtMention,
    clearSentDraft,
  };
}
