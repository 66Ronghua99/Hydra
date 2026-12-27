import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, FilePlus2, FolderPlus, Pencil, RefreshCw, Trash2 } from "lucide-react";
import type {
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  VaultKeyManager,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import {
  FileCodeMirrorSplitPane,
  FileConflictBanner,
  FileEditorModeButtons,
  FileEditorSaveButton,
} from "./FileEditorSharedUI.js";
import { FileTreeActionDialog } from "./FileTreeActionDialogs.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MediaFilePreview } from "./MediaFilePreview.js";
import { VideoFilePreview } from "./VideoFilePreview.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";
import { useFileEditorSession } from "../hooks/useFileEditorSession.js";
import { useFileTreeCrud } from "../hooks/useFileTreeCrud.js";
import { formatFileSize } from "../utils/mediaPreview.js";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

interface Props {
  client: HydraClient;
  vault?: VaultKeyManager;
  machine?: MachineInfo | null;
  machineId: string;
  projectPath: string;
  workroomId?: string;
  mountAccess?: "rw" | "ro";
  initialPath?: string;
  highlightStart?: number;
  highlightEnd?: number;
  onRequestUnlock?: () => void;
  onClose: () => void;
}

interface HighlightRange {
  start?: number;
  end?: number;
}

type PendingDiscardAction =
  | { kind: "close" }
  | { kind: "open_file"; path: string; range?: HighlightRange; initialEditMode?: boolean }
  | { kind: "reload" }
  | { kind: "new_file"; parentDir: string };

export function FileViewerModal({
  client,
  vault,
  machine,
  machineId,
  projectPath,
  workroomId,
  mountAccess,
  initialPath,
  highlightStart,
  highlightEnd,
  onRequestUnlock,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [drawerOpen, setDrawerOpen] = useState(!initialPath);
  const [selectedPath, setSelectedPath] = useState(initialPath ?? "");
  const [activeHighlight, setActiveHighlight] = useState<HighlightRange>({
    start: highlightStart,
    end: highlightEnd,
  });
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);
  const lineRef = useRef<HTMLDivElement | null>(null);

  const editor = useFileEditorSession({
    client,
    vault,
    machine,
    machineId,
    projectPath,
    filePath: selectedPath,
    workroomId,
    mountAccess,
    highlightStart: activeHighlight.start,
    initialMarkdownEditMode: "edit",
    suppressWhileLoading: true,
    onRequestUnlock,
  });

  const {
    targetKey,
    activeFile,
    activeErr: activeFileErr,
    loading: loadingFile,
    isVideoCandidate,
    activeVideoMeta,
    setVideoMeta,
    videoReloadToken,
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
    justSaved,
    conflictState,
    loadFile,
    resetEmpty,
    executeSave,
    handleOverwriteConflict,
  } = editor;

  const openFileNow = useCallback(
    (relPath: string, nextHighlight?: HighlightRange, force = false, enterEditMode = false) => {
      const range = nextHighlight ?? {};
      setSelectedPath(relPath);
      setActiveHighlight(range);
      setPreviewMode(range.start === undefined);
      setDrawerOpen(false);
      void loadFile(force, true, { enterEditMode, relPathOverride: relPath });
    },
    [loadFile, setPreviewMode]
  );

  const tree = useFileTreeCrud({
    client,
    vault,
    machineId,
    projectPath,
    workroomId,
    loadErrorKey: "files.loadDirTreeFailed",
    onRequestUnlock,
    onFileCreated: (targetPath) => openFileNow(targetPath, undefined, true, true),
    onPathRenamed: (fromPath, toPath) => {
      if (selectedPath === fromPath) {
        openFileNow(toPath, undefined, true, false);
      } else if (selectedPath.startsWith(`${fromPath}/`)) {
        openFileNow(`${toPath}/${selectedPath.slice(fromPath.length + 1)}`, undefined, true, false);
      }
    },
    onPathDeleted: (targetPath) => {
      if (selectedPath === targetPath || selectedPath.startsWith(`${targetPath}/`)) {
        setSelectedPath("");
        resetEmpty();
      }
    },
  });

  useEffect(() => {
    if (initialPath) {
      setSelectedPath(initialPath);
      setActiveHighlight({ start: highlightStart, end: highlightEnd });
      setDrawerOpen(false);
    } else {
      setSelectedPath("");
      setActiveHighlight({});
      resetEmpty();
      setDrawerOpen(true);
    }
  }, [machineId, projectPath, initialPath, highlightStart, highlightEnd, resetEmpty]);

  const requestClose = useCallback(() => {
    if (isDirty) {
      setPendingDiscard({ kind: "close" });
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  const requestOpenFile = useCallback(
    (relPath: string, range?: HighlightRange, enterEditMode = false) => {
      if (isDirty && relPath !== selectedPath) {
        setPendingDiscard({ kind: "open_file", path: relPath, range, initialEditMode: enterEditMode });
        return;
      }
      openFileNow(relPath, range, false, enterEditMode);
    },
    [isDirty, selectedPath, openFileNow]
  );

  const isTabVisible = useTabVisibility();

  useMobileBackLayer({
    id: `file-viewer-modal:${machineId}:${projectPath}`,
    active: isTabVisible,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: requestClose,
  });

  const handleBackDismissDiscard = useCallback(() => setPendingDiscard(null), []);

  useMobileBackLayer({
    id: `file-viewer-modal-discard:${machineId}:${projectPath}`,
    active: isTabVisible && Boolean(pendingDiscard),
    priority: MOBILE_BACK_PRIORITY.sheet + 10,
    onBack: handleBackDismissDiscard,
  });

  useEffect(() => {
    if (lineRef.current) lineRef.current.scrollIntoView({ block: "center" });
  }, [activeFile, activeHighlight.start, previewMode]);

  useEffect(() => {
    if (!isTabVisible || tree.dialog || pendingDiscard) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTabVisible, tree.dialog, pendingDiscard, requestClose]);

  const handlePreviewFileLink = (link: ParsedFileLink) => {
    requestOpenFile(link.path, { start: link.startLine, end: link.endLine });
  };

  const renderTree = (dir: string, depth: number) => {
    const entries = (tree.treeMap[dir] ?? []).filter(
      (e) => !tree.filter || e.is_dir || e.name.toLowerCase().includes(tree.filter.toLowerCase())
    );
    return entries.map((e) => (
      <div key={e.path}>
        <div
          className={`group flex items-center pr-1.5 transition ${
            selectedPath === e.path
              ? "bg-accent-subtle text-accent-text font-medium"
              : "text-fg-secondary hover:bg-hover hover:text-fg"
          }`}
        >
          <button
            type="button"
            onClick={() => (e.is_dir ? tree.toggleDir(e.path) : requestOpenFile(e.path))}
            style={{ paddingLeft: `${depth * 12 + 10}px` }}
            className="flex-1 min-w-0 text-left py-1.5 pr-1 text-xs flex items-center gap-1.5"
          >
            <span className="opacity-60">
              {e.is_dir ? (tree.expanded[e.path] ? "▾" : "▸") : "•"}
            </span>
            <span className="truncate font-mono">{e.name}</span>
            {e.is_dir && tree.loadingDirs[e.path] && (
              <span className="ml-auto text-[10px] text-fg-muted">...</span>
            )}
          </button>
          {writeGate.canTreeMutate && (
            <div className="flex items-center gap-0.5 shrink-0 opacity-80 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
              <button
                type="button"
                onClick={() => tree.openDialog({ kind: "rename", fromPath: e.path, isDir: e.is_dir })}
                aria-label={`${t("files.crud.rename")} ${e.name}`}
                className="p-1 rounded text-fg-muted hover:bg-hover hover:text-fg"
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() =>
                  tree.openDialog({
                    kind: "delete",
                    path: e.path,
                    name: e.name,
                    isDir: e.is_dir,
                    requireRecursiveConfirm: false,
                  })
                }
                aria-label={`${t("files.crud.delete")} ${e.name}`}
                className="p-1 rounded text-fg-muted hover:bg-danger-subtle hover:text-danger"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
        {e.is_dir && tree.expanded[e.path] && renderTree(e.path, depth + 1)}
      </div>
    ));
  };

  return (
    <div
      data-testid="file-viewer-modal"
      className="fixed inset-0 z-50 flex flex-col bg-canvas"
      role="dialog"
      aria-modal="true"
      aria-label={t("files.projectViewerAria")}
    >
      <header className="flex flex-wrap md:flex-nowrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-line-subtle px-3 py-2 md:py-0 md:h-12 bg-surface-subtle shrink-0">
        <div className="order-1 flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setDrawerOpen((d) => !d)}
            className="md:hidden rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg hover:bg-hover shrink-0 transition"
          >
            {t("files.title")}
          </button>
          <span
            data-testid="modal-file-title"
            className="truncate font-mono text-xs text-fg min-w-0"
            title={selectedPath || projectPath}
          >
            {selectedPath || projectPath}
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
          onClick={requestClose}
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
                  isEditing={isEditing}
                  editMode={editMode}
                  canEditFile={writeGate.canEditFile}
                  editDisabledReasonTitle={editDisabledReasonTitle}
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
                (!canShowEditorControls || (!isMarkdown && !isEditing)) && (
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
              {canShowEditorControls && (isEditing || isDirty) && writeGate.canEditFile && (
                <FileEditorSaveButton
                  testId="modal-file-save-btn"
                  saving={saving}
                  isDirty={isDirty}
                  vaultLocked={vaultLocked}
                  onSave={() => void executeSave()}
                />
              )}

              {selectedPath && (
                <button
                  type="button"
                  disabled={loadingFile}
                  onClick={() =>
                    isDirty
                      ? setPendingDiscard({ kind: "reload" })
                      : openFileNow(selectedPath, activeHighlight, true, isEditing)
                  }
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

      <div className="relative flex-1 flex min-h-0">
        {drawerOpen && (
          <div
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
            className="absolute inset-0 z-10 bg-overlay md:hidden"
          />
        )}

        <aside
          className={`${
            drawerOpen ? "absolute inset-y-0 left-0 z-20 flex w-72 shadow-2xl" : "hidden"
          } md:static md:inset-auto md:z-auto md:flex md:w-64 border-r border-line-subtle bg-surface-subtle flex-col shrink-0`}
        >
          <div className="p-2 border-b border-line-subtle space-y-1.5">
            {vault && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={!writeGate.canTreeMutate}
                  onClick={() =>
                    isDirty
                      ? setPendingDiscard({ kind: "new_file", parentDir: "." })
                      : tree.openDialog({ kind: "new_file", parentDir: "." })
                  }
                  className="flex-1 h-7 inline-flex items-center justify-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                >
                  <FilePlus2 className="h-3 w-3" />
                  <span>{t("files.crud.newFile")}</span>
                </button>
                <button
                  type="button"
                  disabled={!writeGate.canTreeMutate}
                  onClick={() => tree.openDialog({ kind: "new_folder", parentDir: "." })}
                  className="flex-1 h-7 inline-flex items-center justify-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                >
                  <FolderPlus className="h-3 w-3" />
                  <span>{t("files.crud.newFolder")}</span>
                </button>
              </div>
            )}
            <input
              type="text"
              placeholder={t("files.filterPlaceholder")}
              value={tree.filter}
              onChange={(e) => tree.setFilter(e.target.value)}
              className="w-full rounded-lg bg-input border border-line px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
            />
          </div>
          {tree.treeErr && (
            <div
              role="alert"
              className="m-2 rounded border border-warning-line bg-warning-subtle px-2.5 py-2 text-[11px] text-warning"
            >
              {tree.treeErr}
            </div>
          )}
          <div className="flex-1 overflow-y-auto py-1">
            {tree.loadingDirs["."] && !tree.treeMap["."] ? (
              <p className="px-3 py-2 text-xs text-fg-muted">{t("files.loadingProjectTree")}</p>
            ) : (
              renderTree(".", 0)
            )}
          </div>
        </aside>

        <main
          className={`flex-1 min-h-0 bg-canvas flex flex-col ${
            isVideoCandidate || showMediaPreview || isEditing
              ? "overflow-hidden"
              : "overflow-auto p-3 md:p-5"
          }`}
        >
          {isVideoCandidate ? (
            <VideoFilePreview
              key={targetKey}
              client={client}
              machineId={machineId}
              projectPath={projectPath}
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
                  onReload={() => openFileNow(selectedPath, activeHighlight, true, isEditing)}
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
              {activeFileErr && (
                <div
                  role="alert"
                  data-testid="file-viewer-error"
                  className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
                >
                  {activeFileErr}
                </div>
              )}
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
                    <div
                      role="alert"
                      className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
                    >
                      {t("files.unsupportedBinary", {
                        mime: activeFile.mime_type || t("files.unknownMime"),
                        size: formatFileSize(activeFile.size),
                      })}
                    </div>
                  ) : !isEditing && showMediaPreview && mediaPreviewKind ? (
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
                  ) : isEditing ? (
                    <FileCodeMirrorSplitPane
                      value={draftContent}
                      filePath={selectedPath}
                      projectPath={projectPath}
                      isMarkdown={isMarkdown}
                      isSplit={editMode === "split"}
                      readOnly={!writeGate.canEditFile || saving}
                      onChange={setDraftContent}
                      onSave={() => void executeSave()}
                      onOpenFileLink={handlePreviewFileLink}
                    />
                  ) : showMarkdownPreviewOnly ? (
                    <div className="max-w-3xl">
                      <MarkdownContent
                        markdown={displayedContent}
                        projectPath={projectPath}
                        onOpenFileLink={handlePreviewFileLink}
                      />
                    </div>
                  ) : (
                    <div className="rounded-lg border border-line-subtle bg-code py-2 font-mono text-xs leading-5">
                      {lines.map((line, i) => {
                        const num = i + 1;
                        const highlighted =
                          activeHighlight.start !== undefined &&
                          num >= activeHighlight.start &&
                          num <= (activeHighlight.end ?? activeHighlight.start);
                        return (
                          <div
                            key={num}
                            ref={num === activeHighlight.start ? lineRef : undefined}
                            className={`flex gap-3 px-2 ${
                              highlighted ? "bg-accent-subtle border-l-2 border-accent" : ""
                            }`}
                          >
                            <span className="w-10 shrink-0 select-none text-right text-fg-faint">
                              {num}
                            </span>
                            <span className="whitespace-pre-wrap break-all text-code-fg">
                              {line || " "}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </main>
      </div>

      <ConfirmActionModal
        open={Boolean(pendingDiscard)}
        title={t("files.editor.unsavedTitle")}
        description={t("files.editor.unsavedDesc", { path: selectedPath })}
        confirmLabel={t("files.editor.unsavedDiscard")}
        cancelLabel={t("files.editor.unsavedKeepEditing")}
        tone="warning"
        onConfirm={() => {
          const action = pendingDiscard;
          setPendingDiscard(null);
          if (!action) return;
          if (action.kind === "close") {
            onClose();
          } else if (action.kind === "reload") {
            openFileNow(selectedPath, activeHighlight, true, isEditing);
          } else if (action.kind === "open_file") {
            openFileNow(action.path, action.range, false, Boolean(action.initialEditMode));
          } else if (action.kind === "new_file") {
            tree.openDialog({ kind: "new_file", parentDir: action.parentDir });
          }
        }}
        onCancel={() => setPendingDiscard(null)}
      />

      <FileTreeActionDialog
        dialog={tree.dialog}
        busy={tree.dialogBusy}
        error={tree.dialogErr}
        onCancel={tree.closeDialog}
        onSubmitNewFile={(pDir, name) => void tree.handleSubmitNewFile(pDir, name)}
        onSubmitNewFolder={(pDir, name) => void tree.handleSubmitNewFolder(pDir, name)}
        onSubmitRename={(from, to) => void tree.handleSubmitRename(from, to)}
        onSubmitDelete={(target, recursive) => void tree.handleSubmitDelete(target, recursive)}
      />
    </div>
  );
}
