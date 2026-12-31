import React, { useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, Code2, Copy, Eye, Plus, RefreshCw } from "lucide-react";
import type {
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  WriteSigner,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import {
  FileCodeMirrorSplitPane,
  FileConflictBanner,
  FileDownloadButton,
  FileEditorModeButtons,
  FileEditorSaveButton,
  FileSymlinkBadge,
  FileUnsupportedBinaryCard,
} from "./FileEditorSharedUI.js";
import {
  FileViewerErrorBanner,
  FileViewerExternalBadge,
} from "./FileViewerExternalGuard.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MediaFilePreview } from "./MediaFilePreview.js";
import { VideoFilePreview } from "./VideoFilePreview.js";
import { useFileEditorSession } from "../hooks/useFileEditorSession.js";
import {
  canDownloadLoadedFile,
  formatFileSize,
  isSymlinkFileContent,
  isUnsupportedBinaryReadError,
} from "../utils/mediaPreview.js";
import { joinDisplayFilePath } from "../utils/resolveProjectFileLink.js";
import { useTranslation } from "../i18n/index.js";

interface Props {
  client: HydraClient;
  vault?: WriteSigner;
  machine?: MachineInfo | null;
  machineId: string;
  projectPath: string;
  filePath: string;
  isExternal?: boolean;
  workroomId?: string;
  mountAccess?: "rw" | "ro";
  highlightStart?: number;
  highlightEnd?: number;
  initialEditMode?: boolean;
  onOpenFileLink: (link: ParsedFileLink) => void;
  onAttachToChat?: (filePath: string, startLine?: number, endLine?: number) => void;
  onRequestUnlock?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (filePath: string) => void;
}

export function FileViewerContent({
  client,
  vault,
  machine,
  machineId,
  projectPath,
  filePath,
  isExternal = false,
  workroomId,
  mountAccess,
  highlightStart,
  highlightEnd,
  initialEditMode = false,
  onOpenFileLink,
  onAttachToChat,
  onRequestUnlock,
  onDirtyChange,
  onSaved,
}: Props) {
  const { t } = useTranslation();
  const [confirmReloadOpen, setConfirmReloadOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attached, setAttached] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const attachedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (attachedTimerRef.current !== null) clearTimeout(attachedTimerRef.current);
    };
  }, []);

  const editor = useFileEditorSession({
    client,
    vault,
    machine,
    machineId,
    projectPath,
    filePath,
    workroomId,
    mountAccess,
    highlightStart,
    initialEditMode,
    initialMarkdownEditMode: "split",
    onRequestUnlock,
    onDirtyChange,
    onSaved,
  });

  const {
    targetKey,
    activeFile,
    activeErr,
    loading,
    isVideoCandidate,
    activeVideoMeta,
    setVideoMeta,
    videoReloadToken,
    previewKind,
    isMarkdown,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    showMediaPreview,
    mediaPreviewKind,
    cachedMedia,
    writeGate,
    editDisabledReasonTitle,
    canShowEditorControls,
    vaultLocked,
    previewMode,
    setPreviewMode,
    editMode,
    setEditMode,
    isEditing,
    isDirty,
    draftContent,
    setDraftContent,
    displayedContent,
    lines,
    showMarkdownPreviewOnly,
    saving,
    saveErr,
    setSaveErr,
    justSaved,
    conflictState,
    loadFile,
    executeSave,
    handleOverwriteConflict,
  } = editor;

  const isSymlink = isSymlinkFileContent(activeFile);
  const effectiveCanEditFile = writeGate.canEditFile && !isSymlink;
  const effectiveEditDisabledReasonTitle = isSymlink
    ? t("files.symlinkReadOnlyHint")
    : editDisabledReasonTitle;
  const effectiveIsEditing = isEditing && !isSymlink;
  const canDownloadText =
    canDownloadLoadedFile(activeFile, activeErr) &&
    !isVideoCandidate &&
    !isBinaryMedia &&
    !isUnsupportedBinary;

  const showRawLines =
    Boolean(activeFile) &&
    !isUnsupportedBinary &&
    !showMediaPreview &&
    !effectiveIsEditing &&
    !showMarkdownPreviewOnly;

  const lineVirtualizer = useVirtualizer({
    count: showRawLines ? lines.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 20,
    overscan: 25,
    initialRect: { width: 900, height: 700 },
  });

  useEffect(() => {
    if (
      showRawLines &&
      highlightStart !== undefined &&
      highlightStart >= 1 &&
      highlightStart <= lines.length
    ) {
      lineVirtualizer.scrollToIndex(highlightStart - 1, { align: "center" });
    }
  }, [activeFile, highlightStart, lines.length, lineVirtualizer, showRawLines]);

  const copyContent = async () => {
    if (!activeFile || isBinaryMedia || isUnsupportedBinary) return;
    try {
      await navigator.clipboard.writeText(displayedContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="flex flex-col h-full bg-canvas" data-testid="file-viewer-content">
      {/* Compact File Sub-Header */}
      <div className="h-9 shrink-0 flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          {isExternal && <FileViewerExternalBadge />}
          {isSymlink && <FileSymlinkBadge />}
          <span
            className="font-mono text-fg truncate"
            title={isExternal ? joinDisplayFilePath(projectPath, filePath) : filePath}
          >
            {isExternal ? joinDisplayFilePath(projectPath, filePath) : filePath}
          </span>
          {isDirty && (
            <span
              data-testid="file-unsaved-badge"
              className="inline-flex items-center gap-1 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-medium text-warning shrink-0"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-warning-solid" />
              {t("files.editor.unsaved")}
            </span>
          )}
          {justSaved && !isDirty && (
            <span
              data-testid="file-saved-badge"
              className="inline-flex items-center gap-1 rounded border border-success-line bg-success-subtle px-1.5 py-0.25 text-[10px] font-medium text-success shrink-0"
            >
              <Check className="h-2.5 w-2.5" />
              {t("files.editor.saved")}
            </span>
          )}
          {isVideoCandidate && activeVideoMeta ? (
            <span className="text-fg-muted tabular-nums shrink-0 hidden sm:inline">
              {t("files.binaryMetaReadOnly", {
                mime: activeVideoMeta.mimeType,
                size: formatFileSize(activeVideoMeta.size),
              })}
            </span>
          ) : (
            activeFile && (
              <span className="text-fg-muted tabular-nums shrink-0 hidden sm:inline">
                {isBinaryMedia || isUnsupportedBinary
                  ? t("files.binaryMetaReadOnly", {
                      mime: activeFile.mime_type || "application/octet-stream",
                      size: formatFileSize(activeFile.size),
                    })
                  : effectiveCanEditFile
                    ? t("files.editor.linesCount", { count: lines.length })
                    : t("files.linesReadOnly", { count: lines.length })}
              </span>
            )
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {canShowEditorControls && (
            <FileEditorModeButtons
              testIdPrefix="file"
              compact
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

          {canShowEditorControls && (effectiveIsEditing || isDirty) && effectiveCanEditFile && (
            <FileEditorSaveButton
              testId="file-save-btn"
              compact
              saving={saving}
              isDirty={isDirty}
              vaultLocked={vaultLocked}
              onSave={() => void executeSave()}
            />
          )}

          {isPreviewableText && activeFile && (!canShowEditorControls || (!isMarkdown && !effectiveIsEditing)) && (
            <button
              type="button"
              onClick={() => setPreviewMode((p) => !p)}
              title={
                previewMode
                  ? t("files.viewRawTitle", { kind: previewKind === "svg" ? "SVG" : "Markdown" })
                  : t("files.previewRenderedTitle", {
                      kind: previewKind === "svg" ? "SVG" : "Markdown",
                    })
              }
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
            >
              {previewMode ? <Code2 className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              <span>{previewMode ? t("files.raw") : t("files.preview")}</span>
            </button>
          )}

          {activeFile && onAttachToChat && !isBinaryMedia && !isUnsupportedBinary && (
            <button
              type="button"
              onClick={() => {
                onAttachToChat(filePath, highlightStart, highlightEnd);
                setAttached(true);
                if (attachedTimerRef.current !== null) clearTimeout(attachedTimerRef.current);
                attachedTimerRef.current = setTimeout(() => {
                  attachedTimerRef.current = null;
                  setAttached(false);
                }, 1500);
              }}
              title={
                highlightStart
                  ? t("files.attachRangeToChat", {
                      path: filePath,
                      range: `${highlightStart}${highlightEnd && highlightEnd > highlightStart ? `-L${highlightEnd}` : ""}`,
                    })
                  : t("files.attachFileToChat", { path: filePath })
              }
              className="h-6 inline-flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle hover:bg-surface px-2 text-[11px] text-accent-text transition"
            >
              {attached ? <Check className="h-3 w-3 text-success" /> : <Plus className="h-3 w-3" />}
              <span>{attached ? t("files.added") : t("files.attach")}</span>
            </button>
          )}

          {activeFile && !isBinaryMedia && !isUnsupportedBinary && (
            <button
              type="button"
              onClick={() => void copyContent()}
              title={t("files.copyFileContent")}
              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition"
            >
              {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? t("files.copiedShort") : t("common.copy")}</span>
            </button>
          )}

          {canDownloadText && (
            <FileDownloadButton
              machineId={machineId}
              projectPath={projectPath}
              filePath={filePath}
              compact
            />
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => (isDirty ? setConfirmReloadOpen(true) : void loadFile(true, true))}
            title={t("files.reloadFile")}
            aria-label={t("files.reloadFile")}
            className="h-6 w-6 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {conflictState && (
        <FileConflictBanner
          saving={saving}
          testIdPrefix="file"
          className="mx-3 mt-2.5"
          onReload={() => void loadFile(true, true)}
          onOverwrite={() => void handleOverwriteConflict()}
        />
      )}

      {saveErr && (
        <div
          role="alert"
          data-testid="file-save-error"
          className="mx-3 mt-2.5 shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-3 py-1.5 text-xs text-danger font-mono break-all flex items-center justify-between gap-2"
        >
          <span>{saveErr}</span>
          <button
            type="button"
            onClick={() => setSaveErr("")}
            className="text-[11px] underline shrink-0"
          >
            {t("common.dismiss")}
          </button>
        </div>
      )}

      {activeFile?.truncated && (
        <div
          data-testid="file-truncated-banner"
          className="mx-4 mt-3 shrink-0 rounded-lg border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-warning"
        >
          {t("files.truncatedTab")}
        </div>
      )}

      {/* Scrollable File Body / Editor / Split View */}
      <div
        ref={scrollContainerRef}
        className={`flex-1 min-h-0 ${
          isVideoCandidate || showMediaPreview || effectiveIsEditing
            ? "flex flex-col overflow-hidden"
            : "overflow-auto"
        }`}
      >
        {isVideoCandidate ? (
          <VideoFilePreview
            key={targetKey}
            client={client}
            machineId={machineId}
            projectPath={projectPath}
            filePath={filePath}
            reloadToken={videoReloadToken}
            onMetadataLoaded={(meta) => setVideoMeta({ key: targetKey, ...meta })}
          />
        ) : (
          <>
            {activeErr && (
              <div className="p-4">
                {isUnsupportedBinaryReadError(activeErr) ? (
                  <FileUnsupportedBinaryCard
                    machineId={machineId}
                    projectPath={projectPath}
                    filePath={filePath}
                    message={activeErr}
                  />
                ) : (
                  <FileViewerErrorBanner
                    client={client}
                    vault={vault}
                    machine={machine}
                    machineId={machineId}
                    projectPath={projectPath}
                    filePath={filePath}
                    error={activeErr}
                    onRequestUnlock={onRequestUnlock}
                    onAllowedRootAdded={() => void loadFile(true, true)}
                  />
                )}
              </div>
            )}
            {loading && !activeFile && !activeErr && (
              <p className="p-5 text-xs text-fg-muted">
                {t("files.loadingFile", { path: filePath })}
              </p>
            )}
            {activeFile && (
              <>
                {isUnsupportedBinary ? (
                  <div className="p-4">
                    <FileUnsupportedBinaryCard
                      machineId={machineId}
                      projectPath={projectPath}
                      filePath={filePath}
                      mimeType={activeFile.mime_type}
                      size={activeFile.size}
                    />
                  </div>
                ) : !effectiveIsEditing && showMediaPreview && mediaPreviewKind ? (
                  <div className="flex-1 min-h-0 flex flex-col">
                    <MediaFilePreview
                      key={`${targetKey}:${mediaPreviewKind}`}
                      file={activeFile}
                      filePath={filePath}
                      kind={mediaPreviewKind}
                      cachedBlobUrl={cachedMedia.url}
                      cachedDecodeErr={cachedMedia.error}
                      machineId={machineId}
                    />
                  </div>
                ) : effectiveIsEditing ? (
                  <FileCodeMirrorSplitPane
                    value={draftContent}
                    filePath={filePath}
                    projectPath={projectPath}
                    isMarkdown={isMarkdown}
                    isSplit={editMode === "split"}
                    readOnly={!effectiveCanEditFile || saving}
                    previewContainerClassName="hidden md:block w-1/2 min-w-0 h-full overflow-auto bg-canvas px-5 py-6"
                    previewInnerClassName="max-w-[68ch] mx-auto"
                    previewTestId="markdown-split-preview"
                    onChange={setDraftContent}
                    onSave={() => void executeSave()}
                    onOpenFileLink={onOpenFileLink}
                  />
                ) : showMarkdownPreviewOnly ? (
                  <div className="max-w-[68ch] mx-auto px-5 py-6">
                    <MarkdownContent
                      markdown={displayedContent}
                      projectPath={projectPath}
                      onOpenFileLink={onOpenFileLink}
                    />
                  </div>
                ) : (
                  <div className="min-h-full bg-code py-3 font-mono text-xs leading-5">
                    <div
                      style={{
                        height: `${lineVirtualizer.getTotalSize()}px`,
                        width: "100%",
                        position: "relative",
                        flexShrink: 0,
                      }}
                    >
                      {lineVirtualizer.getVirtualItems().map((vRow) => {
                        const num = vRow.index + 1;
                        const line = lines[vRow.index] ?? "";
                        const highlighted =
                          highlightStart !== undefined &&
                          num >= highlightStart &&
                          num <= (highlightEnd ?? highlightStart);
                        return (
                          <div
                            key={vRow.key}
                            data-index={vRow.index}
                            ref={lineVirtualizer.measureElement}
                            style={{
                              position: "absolute",
                              top: 0,
                              left: 0,
                              width: "100%",
                              transform: `translateY(${vRow.start}px)`,
                            }}
                            className={`flex gap-4 px-3 ${
                              highlighted ? "bg-accent-subtle border-l-2 border-accent" : ""
                            }`}
                          >
                            <span className="w-10 shrink-0 select-none text-right tabular-nums text-fg-faint">
                              {num}
                            </span>
                            <span className="whitespace-pre-wrap break-all text-code-fg">
                              {line || " "}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      <ConfirmActionModal
        open={confirmReloadOpen}
        title={t("files.editor.unsavedTitle")}
        description={t("files.editor.unsavedDesc", { path: filePath })}
        confirmLabel={t("files.editor.unsavedDiscard")}
        cancelLabel={t("files.editor.unsavedKeepEditing")}
        tone="warning"
        onConfirm={() => {
          setConfirmReloadOpen(false);
          void loadFile(true, true);
        }}
        onCancel={() => setConfirmReloadOpen(false)}
      />
    </div>
  );
}
