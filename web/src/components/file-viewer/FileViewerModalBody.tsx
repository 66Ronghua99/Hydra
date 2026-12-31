import React, { useEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { HydraClient, MachineInfo, ParsedFileLink, WriteSigner } from "@hydra/protocol";
import {
  FileCodeMirrorSplitPane,
  FileConflictBanner,
  FileUnsupportedBinaryCard,
} from "../FileEditorSharedUI.js";
import { FileViewerErrorBanner } from "../FileViewerExternalGuard.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { MediaFilePreview } from "../MediaFilePreview.js";
import { VideoFilePreview } from "../VideoFilePreview.js";
import type { useFileEditorSession } from "../../hooks/useFileEditorSession.js";
import { isUnsupportedBinaryReadError } from "../../utils/mediaPreview.js";
import { useTranslation } from "../../i18n/index.js";

type EditorSession = ReturnType<typeof useFileEditorSession>;

interface FileViewerModalBodyProps {
  editor: EditorSession;
  client: HydraClient;
  vault?: WriteSigner;
  machine?: MachineInfo | null;
  machineId: string;
  activeProjectPath: string;
  selectedPath: string;
  effectiveIsEditing: boolean;
  effectiveCanEditFile: boolean;
  activeHighlight: { start?: number; end?: number };
  onReloadFile: () => void;
  onRequestUnlock?: () => void;
  onOpenFileLink: (link: ParsedFileLink) => void;
}

export function FileViewerModalBody({
  editor,
  client,
  vault,
  machine,
  machineId,
  activeProjectPath,
  selectedPath,
  effectiveIsEditing,
  effectiveCanEditFile,
  activeHighlight,
  onReloadFile,
  onRequestUnlock,
  onOpenFileLink,
}: FileViewerModalBodyProps) {
  const { t } = useTranslation();
  const mainScrollRef = useRef<HTMLElement | null>(null);

  const {
    targetKey,
    activeFile,
    activeErr: activeFileErr,
    loading: loadingFile,
    isVideoCandidate,
    setVideoMeta,
    videoReloadToken,
    isMarkdown,
    isUnsupportedBinary,
    showMediaPreview,
    mediaPreviewKind,
    cachedMedia,
    editMode,
    draftContent,
    setDraftContent,
    displayedContent,
    lines,
    showMarkdownPreviewOnly,
    saving,
    saveErr,
    conflictState,
    executeSave,
    handleOverwriteConflict,
  } = editor;

  const showRawLines =
    Boolean(activeFile) &&
    !isUnsupportedBinary &&
    !showMediaPreview &&
    !effectiveIsEditing &&
    !showMarkdownPreviewOnly;

  const lineVirtualizer = useVirtualizer({
    count: showRawLines ? lines.length : 0,
    getScrollElement: () => mainScrollRef.current,
    estimateSize: () => 20,
    overscan: 25,
    initialRect: { width: 640, height: 640 },
  });

  useEffect(() => {
    if (
      showRawLines &&
      activeHighlight.start !== undefined &&
      activeHighlight.start >= 1 &&
      activeHighlight.start <= lines.length
    ) {
      lineVirtualizer.scrollToIndex(activeHighlight.start - 1, { align: "center" });
    }
  }, [activeFile, activeHighlight.start, lines.length, lineVirtualizer, showRawLines]);

  return (
    <main
      ref={mainScrollRef}
      className={`flex-1 min-h-0 bg-canvas flex flex-col ${
        isVideoCandidate || showMediaPreview || effectiveIsEditing
          ? "overflow-hidden"
          : "overflow-auto p-3 md:p-5"
      }`}
    >
      {isVideoCandidate ? (
        <VideoFilePreview
          key={targetKey}
          client={client}
          machineId={machineId}
          projectPath={activeProjectPath}
          filePath={selectedPath}
          reloadToken={videoReloadToken}
          onMetadataLoaded={(meta) => setVideoMeta({ key: targetKey, ...meta })}
        />
      ) : (
        <>
          {conflictState && (
            <FileConflictBanner
              saving={saving}
              testIdPrefix="modal-file"
              className="m-3"
              onReload={onReloadFile}
              onOverwrite={() => void handleOverwriteConflict()}
            />
          )}
          {saveErr && (
            <div
              role="alert"
              className="m-3 shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-all"
            >
              {saveErr}
            </div>
          )}
          {activeFileErr &&
            (isUnsupportedBinaryReadError(activeFileErr) ? (
              <FileUnsupportedBinaryCard
                machineId={machineId}
                projectPath={activeProjectPath}
                filePath={selectedPath}
                message={activeFileErr}
              />
            ) : (
              <FileViewerErrorBanner
                client={client}
                vault={vault}
                machine={machine}
                machineId={machineId}
                projectPath={activeProjectPath}
                filePath={selectedPath}
                error={activeFileErr}
                errorTestId="file-viewer-error"
                onRequestUnlock={onRequestUnlock}
                onAllowedRootAdded={onReloadFile}
              />
            ))}
          {loadingFile && !activeFile && (
            <p className="text-xs text-fg-muted">
              {t("files.loadingFile", { path: selectedPath })}
            </p>
          )}
          {!loadingFile && !activeFile && !activeFileErr && (
            <p className="text-xs text-fg-muted">{t("files.selectFilePrompt")}</p>
          )}
          {activeFile && (
            <>
              {activeFile.truncated && (
                <div
                  className={`${
                    showMediaPreview ? "mx-3 mt-3 shrink-0" : "mb-3"
                  } rounded border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-warning`}
                >
                  {t("files.truncatedModal")}
                </div>
              )}
              {isUnsupportedBinary ? (
                <FileUnsupportedBinaryCard
                  machineId={machineId}
                  projectPath={activeProjectPath}
                  filePath={selectedPath}
                  mimeType={activeFile.mime_type}
                  size={activeFile.size}
                />
              ) : !effectiveIsEditing && showMediaPreview && mediaPreviewKind ? (
                <div className="flex-1 min-h-0 flex flex-col">
                  <MediaFilePreview
                    key={`${targetKey}:${mediaPreviewKind}`}
                    file={activeFile}
                    filePath={selectedPath}
                    kind={mediaPreviewKind}
                    cachedBlobUrl={cachedMedia.url}
                    cachedDecodeErr={cachedMedia.error}
                    machineId={machineId}
                  />
                </div>
              ) : effectiveIsEditing ? (
                <FileCodeMirrorSplitPane
                  value={draftContent}
                  filePath={selectedPath}
                  projectPath={activeProjectPath}
                  isMarkdown={isMarkdown}
                  isSplit={editMode === "split"}
                  readOnly={!effectiveCanEditFile || saving}
                  onChange={setDraftContent}
                  onSave={() => void executeSave()}
                  onOpenFileLink={onOpenFileLink}
                />
              ) : showMarkdownPreviewOnly ? (
                <div className="max-w-3xl">
                  <MarkdownContent
                    markdown={displayedContent}
                    projectPath={activeProjectPath}
                    onOpenFileLink={onOpenFileLink}
                  />
                </div>
              ) : (
                <div
                  data-testid="modal-virtualized-lines"
                  className="rounded-lg border border-line-subtle bg-code py-2 font-mono text-xs leading-5"
                >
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
                        activeHighlight.start !== undefined &&
                        num >= activeHighlight.start &&
                        num <= (activeHighlight.end ?? activeHighlight.start);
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
                          className={`flex gap-3 px-2 ${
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
    </main>
  );
}
