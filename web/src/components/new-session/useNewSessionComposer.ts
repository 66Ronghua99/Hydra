import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileTreeEntry, SlashCommand } from "@hydra/protocol";
import type { FileMentionPopoverHandle } from "../FileMentionPopover.js";
import type { SlashCommandPopoverHandle } from "../SlashCommandPopover.js";
import {
  detectActiveFileMention,
  removeMentionToken,
  type ActiveFileMention,
} from "../../utils/fileMention.js";
import { useImeCompositionGuard } from "../../utils/composerKeyboard.js";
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
  isSelectableImageFile,
  processImageFile,
  revokeImageDraft,
  revokeImageDrafts,
  toProtocolAttachments,
  type ComposerFileDraft,
  type ComposerImageDraft,
} from "../../utils/imageAttachment.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface UseNewSessionComposerParams {
  machineId: string;
  projectPath: string;
  nativeSupported: boolean;
  supportsImages: boolean;
  supportsFiles: boolean;
  supportsSlashCommands: boolean;
  allowDollarSkill: boolean;
  t: TranslateFn;
  onError: (message: string) => void;
}

export function useNewSessionComposer({
  machineId,
  projectPath,
  nativeSupported,
  supportsImages,
  supportsFiles,
  supportsSlashCommands,
  allowDollarSkill,
  t,
  onError,
}: UseNewSessionComposerParams) {
  const [prompt, setPrompt] = useState("");
  const [attachedImages, setAttachedImages] = useState<ComposerImageDraft[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<ComposerFileDraft[]>([]);
  const [processingImages, setProcessingImages] = useState(false);
  const [activeMention, setActiveMention] = useState<ActiveFileMention | null>(null);
  const [activeSlash, setActiveSlash] = useState<ActiveSlashTrigger | null>(null);

  const attachedImagesRef = useRef<ComposerImageDraft[]>([]);
  attachedImagesRef.current = attachedImages;
  const attachedFilesRef = useRef<ComposerFileDraft[]>([]);
  attachedFilesRef.current = attachedFiles;
  const unmountedRef = useRef(false);
  const processingImagesCountRef = useRef(0);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const mentionPopoverRef = useRef<FileMentionPopoverHandle | null>(null);
  const slashPopoverRef = useRef<SlashCommandPopoverHandle | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const promptIme = useImeCompositionGuard();

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      revokeImageDrafts(attachedImagesRef.current);
    };
  }, []);

  useEffect(() => {
    // Clear attached project files when machine or project folder changes.
    attachedFilesRef.current = [];
    setAttachedFiles([]);
    setActiveMention(null);
    setActiveSlash(null);
  }, [machineId, projectPath]);

  useEffect(() => {
    if (!supportsImages && attachedImagesRef.current.length > 0) {
      revokeImageDrafts(attachedImagesRef.current);
      attachedImagesRef.current = [];
      setAttachedImages([]);
    }
    if (!nativeSupported && attachedFilesRef.current.length > 0) {
      attachedFilesRef.current = [];
      setAttachedFiles([]);
      setActiveMention(null);
    }
  }, [supportsImages, nativeSupported]);

  const attachedFilePathSet = useMemo(
    () => new Set(attachedFiles.filter((f) => !f.startLine).map((f) => f.path)),
    [attachedFiles]
  );

  const syncTriggers = useCallback(
    (val: string, caret: number) => {
      const slash = supportsSlashCommands
        ? detectActiveSlashTrigger(val, caret, allowDollarSkill)
        : null;
      if (slash) {
        setActiveSlash(slash);
        setActiveMention(null);
      } else {
        setActiveSlash(null);
        setActiveMention(supportsFiles ? detectActiveFileMention(val, caret) : null);
      }
    },
    [supportsSlashCommands, allowDollarSkill, supportsFiles]
  );

  const addImageFiles = useCallback(
    async (rawFiles: FileList | File[]) => {
      const list = Array.from(rawFiles);
      if (list.length === 0) return;
      if (!supportsImages) {
        onErrorRef.current(t("newSession.errNoImageSupport"));
        return;
      }
      processingImagesCountRef.current += 1;
      setProcessingImages(true);
      onErrorRef.current("");
      const processed: ComposerImageDraft[] = [];
      try {
        for (const file of list) {
          if (unmountedRef.current) {
            revokeImageDrafts(processed);
            return;
          }
          const draft = await processImageFile(file);
          if (unmountedRef.current) {
            revokeImageDraft(draft);
            revokeImageDrafts(processed);
            return;
          }
          processed.push(draft);
        }

        const current = attachedImagesRef.current;
        let count = current.length;
        let total = current.reduce((s, img) => s + img.sizeBytes, 0);
        const accepted: ComposerImageDraft[] = [];
        let limitErr = "";
        for (const draft of processed) {
          if (count >= MAX_PROMPT_IMAGES) {
            revokeImageDraft(draft);
            if (!limitErr) {
              limitErr = t("newSession.errMaxImages", { max: MAX_PROMPT_IMAGES });
            }
            continue;
          }
          if (total + draft.sizeBytes > MAX_TOTAL_IMAGE_BYTES) {
            revokeImageDraft(draft);
            if (!limitErr) limitErr = t("newSession.errTotalImageBytes");
            continue;
          }
          accepted.push(draft);
          count += 1;
          total += draft.sizeBytes;
        }
        if (limitErr) onErrorRef.current(limitErr);
        if (accepted.length > 0) {
          const next = [...current, ...accepted];
          attachedImagesRef.current = next;
          setAttachedImages(next);
        }
      } catch (e2) {
        revokeImageDrafts(processed);
        if (!unmountedRef.current) {
          onErrorRef.current(e2 instanceof Error ? e2.message : t("newSession.errAttachImage"));
        }
      } finally {
        if (!unmountedRef.current) {
          processingImagesCountRef.current = Math.max(0, processingImagesCountRef.current - 1);
          setProcessingImages(processingImagesCountRef.current > 0);
        }
      }
    },
    [supportsImages, t]
  );

  const removeImage = useCallback((id: string) => {
    const current = attachedImagesRef.current;
    const target = current.find((img) => img.id === id);
    if (target) revokeImageDraft(target);
    const next = current.filter((img) => img.id !== id);
    attachedImagesRef.current = next;
    setAttachedImages(next);
  }, []);

  const removeFile = useCallback((id: string) => {
    const next = attachedFilesRef.current.filter((f) => f.id !== id);
    attachedFilesRef.current = next;
    setAttachedFiles(next);
  }, []);

  const handleSelectMention = useCallback(
    (entry: FileTreeEntry) => {
      const key = fileDraftKey(entry.path);
      const current = attachedFilesRef.current;
      if (!current.some((f) => f.id === key) && current.length < MAX_PROMPT_FILES) {
        const nextFiles = [...current, { id: key, path: entry.path }];
        attachedFilesRef.current = nextFiles;
        setAttachedFiles(nextFiles);
      }
      if (activeMention) {
        const next = removeMentionToken(prompt, activeMention);
        setPrompt(next.text);
        setActiveMention(null);
        requestAnimationFrame(() => {
          const el = promptRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(next.caret, next.caret);
          }
        });
      } else {
        setActiveMention(null);
      }
    },
    [activeMention, prompt]
  );

  const handleSelectSlash = useCallback(
    (cmd: SlashCommand) => {
      if (!activeSlash) return;
      const next = applySlashCommand(prompt, activeSlash, cmd);
      setPrompt(next.text);
      setActiveSlash(null);
      setActiveMention(null);
      requestAnimationFrame(() => {
        const el = promptRef.current;
        el?.focus();
        el?.setSelectionRange(next.caret, next.caret);
      });
    },
    [activeSlash, prompt]
  );

  const triggerSlashMenu = useCallback(() => {
    const el = promptRef.current;
    const trimmedStart = prompt.replace(/^\s+/, "");
    let nextVal = prompt;
    let nextCaret = 1;
    if (trimmedStart.startsWith("/")) {
      const leadLen = prompt.length - trimmedStart.length;
      const spaceIdx = trimmedStart.search(/\s/);
      nextCaret = leadLen + (spaceIdx < 0 ? trimmedStart.length : spaceIdx);
    } else {
      nextVal = `/${prompt}`;
      nextCaret = 1;
    }
    setPrompt(nextVal);
    setActiveMention(null);
    setActiveSlash(detectActiveSlashTrigger(nextVal, nextCaret, allowDollarSkill));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [prompt, allowDollarSkill]);

  const triggerAtMention = useCallback(() => {
    const el = promptRef.current;
    const caret = el?.selectionStart ?? prompt.length;
    const before = prompt.slice(0, caret);
    const after = prompt.slice(caret);
    const insert = before.length > 0 && !/\s$/.test(before) ? " @" : "@";
    const nextVal = before + insert + after;
    const nextCaret = before.length + insert.length;
    setPrompt(nextVal);
    setActiveSlash(null);
    setActiveMention(detectActiveFileMention(nextVal, nextCaret));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCaret, nextCaret);
    });
  }, [prompt]);

  const handlePromptChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const val = e.target.value;
      const caret = e.target.selectionStart ?? 0;
      setPrompt(val);
      syncTriggers(val, caret);
    },
    [syncTriggers]
  );

  const handlePromptClick = useCallback(
    (e: React.MouseEvent<HTMLTextAreaElement>) => {
      syncTriggers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
    },
    [syncTriggers]
  );

  const handlePromptKeyUp = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        syncTriggers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
      }
    },
    [syncTriggers]
  );

  const handlePromptPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(e.clipboardData?.files ?? []).filter((f) =>
        isSelectableImageFile(f)
      );
      if (items.length > 0) {
        e.preventDefault();
        void addImageFiles(items);
      }
    },
    [addImageFiles]
  );

  const handlePromptKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (promptIme.isComposingKeyDown(e)) return;
      if (activeSlash && slashPopoverRef.current?.handleKeyDown(e)) {
        return;
      }
      if (activeMention && mentionPopoverRef.current?.handleKeyDown(e)) {
        return;
      }
    },
    [promptIme, activeSlash, activeMention]
  );

  const hasPromptOrAttachments =
    prompt.trim().length > 0 || attachedImages.length > 0 || attachedFiles.length > 0;

  const getProtocolAttachments = useCallback(
    () => toProtocolAttachments(attachedImages, attachedFiles),
    [attachedImages, attachedFiles]
  );

  const revokeAttachedImages = useCallback(() => {
    revokeImageDrafts(attachedImagesRef.current);
  }, []);

  return {
    prompt,
    attachedImages,
    attachedFiles,
    attachedFilePathSet,
    processingImages,
    activeMention,
    activeSlash,
    setActiveMention,
    setActiveSlash,
    promptRef,
    imageInputRef,
    mentionPopoverRef,
    slashPopoverRef,
    promptIme,
    hasPromptOrAttachments,
    syncTriggers,
    addImageFiles,
    removeImage,
    removeFile,
    handleSelectMention,
    handleSelectSlash,
    triggerSlashMenu,
    triggerAtMention,
    handlePromptChange,
    handlePromptClick,
    handlePromptKeyUp,
    handlePromptPaste,
    handlePromptKeyDown,
    getProtocolAttachments,
    revokeAttachedImages,
  };
}

export type NewSessionComposerState = ReturnType<typeof useNewSessionComposer>;
