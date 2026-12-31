import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HydraClient,
  MachineInfo,
  ParsedFileLink,
  WriteSigner,
  WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { FileTreeActionDialog } from "./FileTreeActionDialogs.js";
import { FileViewerModalBody } from "./file-viewer/FileViewerModalBody.js";
import { FileViewerModalHeader } from "./file-viewer/FileViewerModalHeader.js";
import { FileViewerTreeDrawer, resolveMountPath } from "./file-viewer/FileViewerTreeDrawer.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";
import { useFileEditorSession } from "../hooks/useFileEditorSession.js";
import { useFileTreeCrud } from "../hooks/useFileTreeCrud.js";
import { isSymlinkFileContent } from "../utils/mediaPreview.js";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

interface Props {
  client: HydraClient;
  vault?: WriteSigner;
  machine?: MachineInfo | null;
  machineId: string;
  projectPath: string;
  isExternal?: boolean;
  workroomId?: string;
  workroomMounts?: ReadonlyArray<WorkroomWorkspaceMount>;
  workroomArchived?: boolean;
  mountAccess?: "rw" | "ro";
  initialPath?: string;
  highlightStart?: number;
  highlightEnd?: number;
  onAttachToChat?: (filePath: string, startLine?: number, endLine?: number) => void;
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
  | { kind: "new_file"; parentDir: string }
  | { kind: "switch_mount"; nextProjectPath: string };

export function FileViewerModal({
  client,
  vault,
  machine,
  machineId,
  projectPath,
  isExternal = false,
  workroomId,
  workroomMounts,
  workroomArchived = false,
  mountAccess,
  initialPath,
  highlightStart,
  highlightEnd,
  onAttachToChat,
  onRequestUnlock,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const [activeProjectPath, setActiveProjectPath] = useState(projectPath);
  const [drawerOpen, setDrawerOpen] = useState(!initialPath);
  const [selectedPath, setSelectedPath] = useState(initialPath ?? "");
  const [activeHighlight, setActiveHighlight] = useState<HighlightRange>({
    start: highlightStart,
    end: highlightEnd,
  });
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);

  useEffect(() => {
    setActiveProjectPath(projectPath);
  }, [projectPath]);

  const effectiveMountAccess = useMemo<"rw" | "ro" | undefined>(() => {
    if (!workroomMounts || workroomMounts.length === 0) return mountAccess;
    const matched = workroomMounts.find(
      (ws) => ws.path === activeProjectPath || resolveMountPath(ws) === activeProjectPath
    );
    if (!matched) return mountAccess;
    if (workroomArchived || matched.access === "ro") return "ro";
    return "rw";
  }, [activeProjectPath, mountAccess, workroomArchived, workroomMounts]);

  const editor = useFileEditorSession({
    client,
    vault,
    machine,
    machineId,
    projectPath: activeProjectPath,
    filePath: selectedPath,
    workroomId,
    mountAccess: effectiveMountAccess,
    highlightStart: activeHighlight.start,
    initialMarkdownEditMode: "edit",
    suppressWhileLoading: true,
    onRequestUnlock,
  });

  const { loadFile, resetEmpty, setPreviewMode } = editor;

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
    projectPath: activeProjectPath,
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

  const switchMountNow = useCallback(
    (nextProjectPath: string) => {
      setActiveProjectPath(nextProjectPath);
      setSelectedPath("");
      setActiveHighlight({});
      resetEmpty();
      setDrawerOpen(true);
    },
    [resetEmpty]
  );

  const requestSwitchMount = useCallback(
    (nextProjectPath: string) => {
      if (!nextProjectPath || nextProjectPath === activeProjectPath) return;
      if (editor.isDirty) {
        setPendingDiscard({ kind: "switch_mount", nextProjectPath });
        return;
      }
      switchMountNow(nextProjectPath);
    },
    [activeProjectPath, editor.isDirty, switchMountNow]
  );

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
    if (editor.isDirty) {
      setPendingDiscard({ kind: "close" });
      return;
    }
    onClose();
  }, [editor.isDirty, onClose]);

  const requestOpenFile = useCallback(
    (relPath: string, range?: HighlightRange, enterEditMode = false) => {
      if (editor.isDirty && relPath !== selectedPath) {
        setPendingDiscard({ kind: "open_file", path: relPath, range, initialEditMode: enterEditMode });
        return;
      }
      openFileNow(relPath, range, false, enterEditMode);
    },
    [editor.isDirty, selectedPath, openFileNow]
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

  const isSymlink = isSymlinkFileContent(editor.activeFile);
  const effectiveCanEditFile = editor.writeGate.canEditFile && !isSymlink;
  const effectiveEditDisabledReasonTitle = isSymlink
    ? t("files.symlinkReadOnlyHint")
    : editor.editDisabledReasonTitle;
  const effectiveIsEditing = editor.isEditing && !isSymlink;

  useEffect(() => {
    if (!isTabVisible || tree.dialog || pendingDiscard) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTabVisible, tree.dialog, pendingDiscard, requestClose]);

  const handlePreviewFileLink = (link: ParsedFileLink) =>
    requestOpenFile(link.path, { start: link.startLine, end: link.endLine });

  const handleReloadCurrentFile = () =>
    openFileNow(selectedPath, activeHighlight, true, editor.isEditing);

  const handleConfirmDiscard = () => {
    const action = pendingDiscard;
    setPendingDiscard(null);
    if (!action) return;
    if (action.kind === "close") onClose();
    else if (action.kind === "reload") handleReloadCurrentFile();
    else if (action.kind === "open_file") openFileNow(action.path, action.range, false, Boolean(action.initialEditMode));
    else if (action.kind === "new_file") tree.openDialog({ kind: "new_file", parentDir: action.parentDir });
    else if (action.kind === "switch_mount") switchMountNow(action.nextProjectPath);
  };

  return (
    <div
      data-testid="file-viewer-modal"
      className="fixed inset-0 z-50 flex flex-col bg-canvas"
      role="dialog"
      aria-modal="true"
      aria-label={t("files.projectViewerAria")}
    >
      <FileViewerModalHeader
        editor={editor}
        machineId={machineId}
        activeProjectPath={activeProjectPath}
        selectedPath={selectedPath}
        isExternal={isExternal}
        isSymlink={isSymlink}
        effectiveIsEditing={effectiveIsEditing}
        effectiveCanEditFile={effectiveCanEditFile}
        effectiveEditDisabledReasonTitle={effectiveEditDisabledReasonTitle}
        activeHighlight={activeHighlight}
        onToggleDrawer={() => setDrawerOpen((d) => !d)}
        onRequestClose={requestClose}
        onAttachToChat={onAttachToChat}
        onReload={() =>
          editor.isDirty ? setPendingDiscard({ kind: "reload" }) : handleReloadCurrentFile()
        }
      />

      <div className="relative flex-1 flex min-h-0">
        <FileViewerTreeDrawer
          tree={tree}
          drawerOpen={drawerOpen}
          isExternal={isExternal}
          workroomMounts={workroomMounts}
          activeProjectPath={activeProjectPath}
          selectedPath={selectedPath}
          hasVault={Boolean(vault)}
          canTreeMutate={editor.writeGate.canTreeMutate}
          onCloseDrawer={() => setDrawerOpen(false)}
          onSwitchMount={requestSwitchMount}
          onSelectFile={(path) => requestOpenFile(path)}
          onRequestNewFile={(parentDir) =>
            editor.isDirty
              ? setPendingDiscard({ kind: "new_file", parentDir })
              : tree.openDialog({ kind: "new_file", parentDir })
          }
        />

        <FileViewerModalBody
          editor={editor}
          client={client}
          vault={vault}
          machine={machine}
          machineId={machineId}
          activeProjectPath={activeProjectPath}
          selectedPath={selectedPath}
          effectiveIsEditing={effectiveIsEditing}
          effectiveCanEditFile={effectiveCanEditFile}
          activeHighlight={activeHighlight}
          onReloadFile={handleReloadCurrentFile}
          onRequestUnlock={onRequestUnlock}
          onOpenFileLink={handlePreviewFileLink}
        />
      </div>

      <ConfirmActionModal
        open={Boolean(pendingDiscard)}
        title={t("files.editor.unsavedTitle")}
        description={t("files.editor.unsavedDesc", { path: selectedPath })}
        confirmLabel={t("files.editor.unsavedDiscard")}
        cancelLabel={t("files.editor.unsavedKeepEditing")}
        tone="warning"
        onConfirm={handleConfirmDiscard}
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
