import React from "react";
import { AtSign, ImagePlus, Loader2, Slash } from "lucide-react";
import type { HydraClient, SlashCommand } from "@hydra/protocol";
import { ComposerAttachmentBar } from "../ComposerAttachmentBar.js";
import { DirectImageFileInput } from "../DirectImageFileInput.js";
import { FileMentionPopover } from "../FileMentionPopover.js";
import { SlashCommandPopover } from "../SlashCommandPopover.js";
import { MAX_PROMPT_FILES, MAX_PROMPT_IMAGES } from "../../utils/imageAttachment.js";
import type { TranslateFn } from "../../i18n/index.js";
import type { NewSessionComposerState } from "./useNewSessionComposer.js";

export interface NewSessionPromptSectionProps {
  client: HydraClient;
  machineId: string;
  projectPath: string;
  busy: boolean;
  t: TranslateFn;
  supportsSlashCommands: boolean;
  allowDollarSkill: boolean;
  availableCommands: SlashCommand[];
  supportsImages: boolean;
  supportsFiles: boolean;
  composer: NewSessionComposerState;
}

export function NewSessionPromptSection({
  client,
  machineId,
  projectPath,
  busy,
  t,
  supportsSlashCommands,
  allowDollarSkill,
  availableCommands,
  supportsImages,
  supportsFiles,
  composer,
}: NewSessionPromptSectionProps) {
  const imageAttachDisabled =
    !supportsImages ||
    busy ||
    composer.processingImages ||
    composer.attachedImages.length >= MAX_PROMPT_IMAGES;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-fg-muted">
          {t("newSession.initialPrompt")}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!supportsSlashCommands || busy}
            onClick={composer.triggerSlashMenu}
            title={
              supportsSlashCommands
                ? allowDollarSkill
                  ? t("newSession.cmdTitleDollar")
                  : t("newSession.cmdTitle")
                : t("newSession.cmdNone")
            }
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle hover:bg-hover px-2 py-0.5 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            <Slash className="h-3 w-3" />
            <span>{t("newSession.cmdLabel")}</span>
          </button>
          <DirectImageFileInput
            disabled={imageAttachDisabled}
            ariaLabel={t("newSession.imageLabel")}
            title={t("newSession.attachImageTitle", {
              count: composer.attachedImages.length,
              max: MAX_PROMPT_IMAGES,
            })}
            containerTestId="new-session-attach-image-btn"
            inputTestId="new-session-image-input"
            inputRef={composer.imageInputRef}
            onFilesSelected={(files) => {
              void composer.addImageFiles(files);
            }}
            className={`inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle px-2 py-0.5 text-[11px] text-fg-secondary transition ${
              imageAttachDisabled
                ? "opacity-40 cursor-not-allowed"
                : "hover:bg-hover hover:text-fg"
            }`}
          >
            {({ pickerPending }) => (
              <>
                <span className="pointer-events-none inline-flex items-center">
                  {pickerPending || composer.processingImages ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ImagePlus className="h-3 w-3" />
                  )}
                </span>
                <span className="pointer-events-none">{t("newSession.imageLabel")}</span>
              </>
            )}
          </DirectImageFileInput>
          <button
            type="button"
            disabled={!supportsFiles || busy || composer.attachedFiles.length >= MAX_PROMPT_FILES}
            onClick={composer.triggerAtMention}
            title={
              supportsFiles
                ? t("newSession.attachFileTitle", {
                    count: composer.attachedFiles.length,
                    max: MAX_PROMPT_FILES,
                  })
                : t("newSession.selectFolderFirstTitle")
            }
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle hover:bg-hover px-2 py-0.5 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            <AtSign className="h-3 w-3" />
            <span>{t("newSession.fileLabel")}</span>
          </button>
        </div>
      </div>

      <ComposerAttachmentBar
        images={composer.attachedImages}
        files={composer.attachedFiles}
        disabled={busy}
        onRemoveImage={composer.removeImage}
        onRemoveFile={composer.removeFile}
      />

      <div className="relative">
        {composer.activeSlash && supportsSlashCommands && (
          <SlashCommandPopover
            ref={composer.slashPopoverRef}
            commands={availableCommands}
            trigger={composer.activeSlash.trigger}
            query={composer.activeSlash.query}
            onSelect={composer.handleSelectSlash}
            onClose={() => composer.setActiveSlash(null)}
          />
        )}
        {!composer.activeSlash && composer.activeMention && supportsFiles && (
          <FileMentionPopover
            ref={composer.mentionPopoverRef}
            client={client}
            machineId={machineId}
            projectPath={projectPath.trim()}
            query={composer.activeMention.query}
            attachedPaths={composer.attachedFilePathSet}
            onSelect={composer.handleSelectMention}
            onClose={() => composer.setActiveMention(null)}
          />
        )}
        <textarea
          ref={composer.promptRef}
          rows={3}
          value={composer.prompt}
          onChange={composer.handlePromptChange}
          onClick={composer.handlePromptClick}
          onKeyUp={composer.handlePromptKeyUp}
          onPaste={composer.handlePromptPaste}
          onCompositionStart={composer.promptIme.onCompositionStart}
          onCompositionEnd={composer.promptIme.onCompositionEnd}
          onBlur={composer.promptIme.onBlur}
          onKeyDown={composer.handlePromptKeyDown}
          placeholder={
            supportsSlashCommands
              ? t("newSession.promptPlaceholderSlash")
              : t("newSession.promptPlaceholderFiles")
          }
          className="w-full rounded-lg bg-input border border-line px-3 py-2 text-sm text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
        />
      </div>
    </div>
  );
}
