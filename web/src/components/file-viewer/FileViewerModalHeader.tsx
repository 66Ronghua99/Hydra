import React, { useEffect, useRef, useState } from "react";
import { Check, Plus, RefreshCw } from "lucide-react";
import {
  FileDownloadButton,
  FileEditorModeButtons,
  FileEditorSaveButton,
  FileSymlinkBadge,
} from "../FileEditorSharedUI.js";
import { FileViewerExternalBadge } from "../FileViewerExternalGuard.js";
import type { useFileEditorSession } from "../../hooks/useFileEditorSession.js";
import { canDownloadLoadedFile, formatFileSize } from "../../utils/mediaPreview.js";
import { joinDisplayFilePath } from "../../utils/resolveProjectFileLink.js";
import { useTranslation } from "../../i18n/index.js";

type EditorSession = ReturnType<typeof useFileEditorSession>;

interface FileViewerModalHeaderProps {
  editor: EditorSession;
  machineId: string;
  activeProjectPath: string;
  selectedPath: string;
  isExternal: boolean;
  isSymlink: boolean;
  effectiveIsEditing: boolean;
  effectiveCanEditFile: boolean;
  effectiveEditDisabledReasonTitle?: string;
  activeHighlight: { start?: number; end?: number };
  onToggleDrawer: () => void;
  onRequestClose: () => void;
  onAttachToChat?: (filePath: string, startLine?: number, endLine?: number) => void;
  onReload: () => void;
}

export function FileViewerModalHeader({
  editor,
  machineId,
  activeProjectPath,
  selectedPath,
  isExternal,
  isSymlink,
  effectiveIsEditing,
  effectiveCanEditFile,
  effectiveEditDisabledReasonTitle,
  activeHighlight,
  onToggleDrawer,
  onRequestClose,
  onAttachToChat,
  onReload,
}: FileViewerModalHeaderProps) {
  const { t } = useTranslation();
  const [attached, setAttached] = useState(false);
  const attachedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (attachedTimerRef.current !== null) clearTimeout(attachedTimerRef.current);
    };
  }, []);

  const {
    activeFile,
    activeErr: activeFileErr,
    loading: loadingFile,
    isVideoCandidate,
    activeVideoMeta,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    isMarkdown,
    canShowEditorControls,
    showMarkdownPreviewOnly,
    previewMode,
    setPreviewMode,
    editMode,
    setEditMode,
    isDirty,
    justSaved,
    saving,
    vaultLocked,
    executeSave,
  } = editor;

  const canDownloadText =
    canDownloadLoadedFile(activeFile, activeFileErr) &&
    !loadingFile &&
    !isVideoCandidate &&
    !isBinaryMedia &&
    !isUnsupportedBinary;

  const displayTitle =
    isExternal && selectedPath
      ? joinDisplayFilePath(activeProjectPath, selectedPath)
      : selectedPath || activeProjectPath;

  return (
    <header className="flex flex-wrap md:flex-nowrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-line-subtle px-3 py-2 md:py-0 md:h-12 bg-surface-subtle shrink-0">
      <div className="order-1 flex items-center gap-2 min-w-0 flex-1">
        <button
          type="button"
          onClick={onToggleDrawer}
          className="md:hidden rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg hover:bg-hover shrink-0 transition"
        >
          {t("files.title")}
        </button>
        {isExternal && <FileViewerExternalBadge />}
        {isSymlink && <FileSymlinkBadge />}
        <span
          data-testid="modal-file-title"
          className="truncate font-mono text-xs text-fg min-w-0"
          title={displayTitle}
        >
          {displayTitle}
        </span>
        {isDirty && (
          <span
            data-testid="modal-file-unsaved-badge"
            className="inline-flex items-center gap-1 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-medium text-warning shrink-0"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-warning-solid" />
            {t("files.editor.unsaved")}
          </span>
        )}
        {justSaved && !isDirty && (
          <span
            data-testid="modal-file-saved-badge"
            className="inline-flex items-center gap-1 rounded border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success shrink-0"
          >
            <Check className="h-2.5 w-2.5" />
            {t("files.editor.saved")}
          </span>
        )}
        {isVideoCandidate && activeVideoMeta ? (
          <span className="hidden sm:inline text-[11px] text-fg-muted tabular-nums shrink-0">
            {t("files.binaryMetaReadOnly", {
              mime: activeVideoMeta.mimeType,
              size: formatFileSize(activeVideoMeta.size),
            })}
          </span>
        ) : (
          !loadingFile &&
          activeFile &&
          (isBinaryMedia || isUnsupportedBinary) && (
            <span className="hidden sm:inline text-[11px] text-fg-muted tabular-nums shrink-0">
              {t("files.binaryMetaReadOnly", {
                mime: activeFile.mime_type || "application/octet-stream",
                size: formatFileSize(activeFile.size),
              })}
            </span>
          )
        )}
      </div>

      <button
        type="button"
        onClick={onRequestClose}
        className="order-2 md:order-3 rounded-lg border border-line bg-elevated px-2.5 py-1 text-xs text-fg hover:bg-active shrink-0 transition"
      >
        {t("common.close")}
      </button>

      {(canShowEditorControls || (!loadingFile && isPreviewableText && activeFile) || selectedPath) && (
        <div className="order-3 md:order-2 w-full md:w-auto flex items-center justify-between md:justify-end gap-1.5 pt-1.5 md:pt-0 border-t border-line-subtle/60 md:border-t-0 shrink-0">
          <div className="flex items-center gap-1.5">
            {canShowEditorControls && (
              <FileEditorModeButtons
                testIdPrefix="modal-file"
                isMarkdown={isMarkdown}
                showMarkdownPreviewOnly={showMarkdownPreviewOnly}
                isEditing={effectiveIsEditing}
                editMode={effectiveIsEditing ? editMode : isMarkdown ? "preview" : "view"}
                canEditFile={effectiveCanEditFile}
                editDisabledReasonTitle={effectiveEditDisabledReasonTitle}
                onSelectPreview={() => {
                  setPreviewMode(true);
                  setEditMode("preview");
                }}
                onSelectMode={setEditMode}
              />
            )}

            {!loadingFile &&
              isPreviewableText &&
              activeFile &&
              (!canShowEditorControls || (!isMarkdown && !effectiveIsEditing)) && (
                <button
                  type="button"
                  onClick={() => setPreviewMode((p) => !p)}
                  className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg transition"
                >
                  {previewMode ? t("files.raw") : t("files.preview")}
                </button>
              )}
          </div>

          <div className="flex items-center gap-1.5">
            {activeFile &&
              onAttachToChat &&
              !isExternal &&
              !isBinaryMedia &&
              !isUnsupportedBinary && (
                <button
                  type="button"
                  data-testid="modal-file-attach-btn"
                  onClick={() => {
                    onAttachToChat(selectedPath, activeHighlight.start, activeHighlight.end);
                    setAttached(true);
                    if (attachedTimerRef.current !== null) clearTimeout(attachedTimerRef.current);
                    attachedTimerRef.current = setTimeout(() => {
                      attachedTimerRef.current = null;
                      setAttached(false);
                    }, 1500);
                  }}
                  title={t("files.attachFileToChat", { path: selectedPath })}
                  className="h-7 inline-flex items-center gap-1 rounded-lg border border-accent-line bg-accent-subtle hover:bg-surface px-2 text-xs text-accent-text transition"
                >
                  {attached ? (
                    <Check className="h-3 w-3 text-success" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  <span>{attached ? t("files.added") : t("files.attach")}</span>
                </button>
              )}

            {canShowEditorControls && (effectiveIsEditing || isDirty) && effectiveCanEditFile && (
              <FileEditorSaveButton
                testId="modal-file-save-btn"
                saving={saving}
                isDirty={isDirty}
                vaultLocked={vaultLocked}
                onSave={() => void executeSave()}
              />
            )}

            {canDownloadText && selectedPath && (
              <FileDownloadButton
                machineId={machineId}
                projectPath={activeProjectPath}
                filePath={selectedPath}
              />
            )}

            {selectedPath && (
              <button
                type="button"
                disabled={loadingFile}
                onClick={onReload}
                title={t("files.reloadFile")}
                aria-label={t("files.reloadFile")}
                className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingFile ? "animate-spin" : ""}`} />
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
