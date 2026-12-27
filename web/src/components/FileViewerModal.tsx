import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Code2,
  Columns2,
  Eye,
  FilePlus2,
  FolderPlus,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import {
  ActionFileCreate,
  ActionFileDelete,
  ActionFileMkdir,
  ActionFileRename,
  ActionFileWrite,
  type FileCreateRequest,
  type FileDeleteRequest,
  type FileMkdirRequest,
  type FileRenameRequest,
  type FileTreeEntry,
  type FileWriteRequest,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type VaultKeyManager,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { FileTreeActionDialog, type FileTreeDialogState } from "./FileTreeActionDialogs.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MediaFilePreview } from "./MediaFilePreview.js";
import { VideoFilePreview, type VideoFileMetadata } from "./VideoFilePreview.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";
import {
  buildFileTargetKey,
  deriveFileViewerState,
  formatFileSize,
  isVideoMediaCandidatePath,
  type MediaPreviewKind,
  type ScopedFileContent,
} from "../utils/mediaPreview.js";
import {
  evictCachedFileAndDescendants,
  isNonEmptyDirDeleteError,
  joinRelPath,
  normalizeClientRelPath,
  parentRelDir,
  parseConflictCurrentSHA256,
  resolveFileWriteGate,
  type FileWriteDisabledReason,
} from "../utils/fileWriteOps.js";
import { loadViewerFile } from "../utils/loadViewerFile.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

const LazyCodeMirrorEditor = React.lazy(() => import("./editor/CodeMirrorEditor.js"));

type ModalEditorMode = "view" | "preview" | "split" | "edit";

const DISABLED_REASON_KEY: Record<FileWriteDisabledReason, MessageKey> = {
  offline: "files.editor.disabledOffline",
  readonly_machine: "files.editor.disabledReadonlyMachine",
  readonly_mount: "files.editor.disabledReadonlyMount",
  truncated: "files.editor.disabledTruncated",
  binary: "files.editor.disabledBinary",
  unavailable: "files.readOnlyBadge",
};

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
  const [treeMap, setTreeMap] = useState<Record<string, FileTreeEntry[]>>({});
  const [treeErr, setTreeErr] = useState("");
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ ".": true });
  const [filter, setFilter] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(!initialPath);
  const [selectedPath, setSelectedPath] = useState(initialPath ?? "");
  const [activeHighlight, setActiveHighlight] = useState<HighlightRange>({
    start: highlightStart,
    end: highlightEnd,
  });
  const [loadedFile, setLoadedFile] = useState<ScopedFileContent | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [loadedErr, setLoadedErr] = useState<{ key: string; message: string } | null>(null);
  const [videoMeta, setVideoMeta] = useState<(VideoFileMetadata & { key: string }) | null>(null);
  const [videoReloadToken, setVideoReloadToken] = useState(0);
  const [previewMode, setPreviewMode] = useState(highlightStart === undefined);
  const [editMode, setEditMode] = useState<ModalEditorMode>("view");
  const [draftContent, setDraftContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [expectedSHA256, setExpectedSHA256] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [conflictState, setConflictState] = useState<{
    message: string;
    currentSha256: string | null;
  } | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);
  const [dialog, setDialog] = useState<FileTreeDialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogErr, setDialogErr] = useState("");

  const lineRef = useRef<HTMLDivElement | null>(null);
  const fileReqSeqRef = useRef(0);
  const dirEpochRef = useRef(0);
  const activeTargetKeyRef = useRef("");
  const saveEpochRef = useRef(0);
  const unmountedRef = useRef(false);
  const savingRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingEditAfterLoadRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      fileReqSeqRef.current += 1;
      dirEpochRef.current += 1;
      saveEpochRef.current += 1;
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const loadDir = useCallback(
    async (relDir: string) => {
      const epoch = dirEpochRef.current;
      setLoadingDirs((prev) => ({ ...prev, [relDir]: true }));
      setTreeErr("");
      try {
        const resp = await client.rpc<{ entries: FileTreeEntry[] }>(machineId, "file_tree", {
          project_path: projectPath,
          rel_dir: relDir,
          include_ignored: false,
        });
        if (unmountedRef.current || epoch !== dirEpochRef.current) return;
        if (resp.error) {
          setTreeErr(`${resp.error.code}: ${resp.error.message}`);
        } else if (resp.payload?.entries) {
          setTreeMap((m) => ({ ...m, [relDir]: resp.payload!.entries }));
        }
      } catch (err) {
        if (unmountedRef.current || epoch !== dirEpochRef.current) return;
        setTreeErr(err instanceof Error ? err.message : t("files.loadDirTreeFailed"));
      } finally {
        if (!unmountedRef.current && epoch === dirEpochRef.current) {
          setLoadingDirs((prev) => ({ ...prev, [relDir]: false }));
        }
      }
    },
    [client, machineId, projectPath, t]
  );

  const openFileNow = useCallback(
    async (
      relPath: string,
      nextHighlight?: HighlightRange,
      force = false,
      enterEditMode = false
    ) => {
      const reqId = ++fileReqSeqRef.current;
      const reqKey = buildFileTargetKey(machineId, projectPath, relPath);
      const range = nextHighlight ?? {};
      pendingEditAfterLoadRef.current = enterEditMode;
      setSelectedPath(relPath);
      setActiveHighlight(range);
      setPreviewMode(range.start === undefined);
      setLoadedErr(null);
      setSaveErr("");
      setConflictState(null);
      setDrawerOpen(false);
      if (isVideoMediaCandidatePath(relPath)) {
        setLoadedFile(null);
        setLoadingFile(false);
        setDraftContent("");
        setSavedContent("");
        setExpectedSHA256("");
        setEditMode("view");
        if (force) {
          setVideoReloadToken((n) => n + 1);
        }
        return;
      }
      if (!force) {
        const cached = runtimeMemoryCache.getFile(reqKey);
        if (cached) {
          setLoadedFile({ key: reqKey, data: cached.data, blobUrl: cached.blobUrl });
          setDraftContent(cached.data.content);
          setSavedContent(cached.data.content);
          setExpectedSHA256(cached.data.sha256 ?? "");
          setEditMode(
            enterEditMode
              ? "edit"
              : relPath.toLowerCase().endsWith(".md") && range.start === undefined
                ? "preview"
                : "view"
          );
          setLoadingFile(false);
          return;
        }
      }
      setLoadingFile(true);
      try {
        const result = await loadViewerFile({
          client,
          machineId,
          projectPath,
          filePath: relPath,
          force,
          isStillActive: () => !unmountedRef.current && reqId === fileReqSeqRef.current,
          fallbackErrorText: t("files.readFileFailed"),
        });
        if (result.status === "aborted") {
          return;
        }
        if (result.status === "error") {
          setLoadedFile(null);
          setLoadedErr({ key: reqKey, message: result.message });
        } else {
          setLoadedFile({ key: reqKey, data: result.data, blobUrl: result.blobUrl });
          setDraftContent(result.data.content);
          setSavedContent(result.data.content);
          setExpectedSHA256(result.data.sha256 ?? "");
          const wantEdit = pendingEditAfterLoadRef.current;
          pendingEditAfterLoadRef.current = false;
          setEditMode(
            wantEdit
              ? "edit"
              : relPath.toLowerCase().endsWith(".md") && range.start === undefined
                ? "preview"
                : "view"
          );
        }
      } catch (err) {
        if (!unmountedRef.current && reqId === fileReqSeqRef.current) {
          setLoadedFile(null);
          setLoadedErr({
            key: reqKey,
            message: err instanceof Error ? err.message : t("files.readFileFailed"),
          });
        }
      } finally {
        if (!unmountedRef.current && reqId === fileReqSeqRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [client, machineId, projectPath, t]
  );

  useEffect(() => {
    dirEpochRef.current += 1;
    saveEpochRef.current += 1;
    setTreeMap({});
    setExpanded({ ".": true });
    void loadDir(".");
    if (initialPath) {
      void openFileNow(initialPath, { start: highlightStart, end: highlightEnd });
    } else {
      setSelectedPath("");
      setActiveHighlight({});
      setLoadedFile(null);
      setLoadedErr(null);
      setDraftContent("");
      setSavedContent("");
      setExpectedSHA256("");
      setEditMode("view");
      setDrawerOpen(true);
    }
  }, [machineId, projectPath, initialPath, highlightStart, highlightEnd, loadDir, openFileNow]);

  const {
    targetKey,
    activeFile,
    previewKind,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    showMediaPreview,
  } = deriveFileViewerState({
    loadedFile,
    machineId,
    projectPath,
    filePath: selectedPath,
    previewMode,
    suppressWhileLoading:
      loadingFile && loadedFile?.key !== buildFileTargetKey(machineId, projectPath, selectedPath),
  });
  const isVideoCandidate = Boolean(selectedPath) && isVideoMediaCandidatePath(selectedPath);
  const activeVideoMeta = videoMeta?.key === targetKey ? videoMeta : null;
  const activeFileErr = loadedErr?.key === targetKey ? loadedErr.message : "";
  const isMarkdown = !isVideoCandidate && previewKind === "markdown";
  if (activeTargetKeyRef.current !== targetKey) {
    activeTargetKeyRef.current = targetKey;
    saveEpochRef.current += 1;
  }

  const writeGate = useMemo(
    () =>
      resolveFileWriteGate({
        machine,
        mountAccess,
        file: activeFile,
        isBinaryMedia: isBinaryMedia || isVideoCandidate,
        isUnsupportedBinary,
        hasVault: Boolean(vault),
      }),
    [machine, mountAccess, activeFile, isBinaryMedia, isVideoCandidate, isUnsupportedBinary, vault]
  );

  const isEditing = !isVideoCandidate && (editMode === "edit" || editMode === "split");
  const isDirty = Boolean(
    activeFile && !isVideoCandidate && !isBinaryMedia && !isUnsupportedBinary && draftContent !== savedContent
  );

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
        setPendingDiscard({
          kind: "open_file",
          path: relPath,
          range,
          initialEditMode: enterEditMode,
        });
        return;
      }
      void openFileNow(relPath, range, false, enterEditMode);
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

  const handleBackDismissDiscard = useCallback(() => {
    setPendingDiscard(null);
  }, []);

  useMobileBackLayer({
    id: `file-viewer-modal-discard:${machineId}:${projectPath}`,
    active: isTabVisible && Boolean(pendingDiscard),
    priority: MOBILE_BACK_PRIORITY.sheet + 10,
    onBack: handleBackDismissDiscard,
  });

  const mediaPreviewKind: MediaPreviewKind | null =
    !isEditing && showMediaPreview
      ? previewKind === "svg"
        ? "svg"
        : previewKind === "pdf"
          ? "pdf"
          : "image"
      : null;

  const scopedBlobUrl = loadedFile?.key === targetKey ? loadedFile.blobUrl : undefined;

  const cachedMedia = useMemo(() => {
    if (!activeFile || !mediaPreviewKind) {
      return { url: null as string | null, error: "" };
    }
    if (activeFile.encoding === "raw" && scopedBlobUrl) {
      return { url: scopedBlobUrl, error: "" };
    }
    try {
      const url = runtimeMemoryCache.ensureMediaBlobUrl(
        targetKey,
        machineId,
        activeFile,
        mediaPreviewKind
      );
      return { url, error: "" };
    } catch (err) {
      return {
        url: null,
        error: err instanceof Error ? err.message : t("media.decodeFailed"),
      };
    }
  }, [activeFile, machineId, mediaPreviewKind, scopedBlobUrl, t, targetKey]);

  useEffect(() => {
    if (lineRef.current) {
      lineRef.current.scrollIntoView({ block: "center" });
    }
  }, [activeFile, activeHighlight.start, previewMode]);

  useEffect(() => {
    if (!isTabVisible || dialog || pendingDiscard) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTabVisible, dialog, pendingDiscard, requestClose]);

  const executeSave = useCallback(
    async (overrideExpectedSha?: string) => {
      if (!vault || !activeFile || !selectedPath || !writeGate.canEditFile) return;
      if (savingRef.current) return;
      if (!vault.isUnlocked()) {
        onRequestUnlock?.();
        return;
      }

      const saveTargetKey = targetKey;
      const saveEpoch = saveEpochRef.current;
      const isSaveStillCurrent = () =>
        !unmountedRef.current &&
        activeTargetKeyRef.current === saveTargetKey &&
        saveEpochRef.current === saveEpoch;

      savingRef.current = true;
      setSaving(true);
      setSaveErr("");

      try {
        let shaToUse = overrideExpectedSha ?? expectedSHA256;
        if (!shaToUse) {
          const fresh = await client.rpc<{ sha256?: string; content?: string }>(
            machineId,
            "file_read",
            {
              project_path: projectPath,
              rel_path: selectedPath,
            }
          );
          if (!isSaveStillCurrent()) return;
          if (fresh.error) {
            setSaveErr(`${fresh.error.code}: ${fresh.error.message}`);
            return;
          }
          const freshSha = fresh.payload?.sha256 ?? "";
          if (!freshSha || fresh.payload?.content !== savedContent) {
            setConflictState({
              message: "file was modified externally",
              currentSha256: freshSha || null,
            });
            return;
          }
          shaToUse = freshSha;
        }

        const payload: FileWriteRequest = {
          project_path: projectPath,
          path: selectedPath,
          content: draftContent,
          expected_sha256: shaToUse,
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileWrite, payload);
        const resp = await client.writeFile(machineId, env);

        if (!isSaveStillCurrent()) return;
        if (resp.error) {
          if (resp.error.code === "ERR_CONFLICT") {
            setConflictState({
              message: resp.error.message,
              currentSha256: parseConflictCurrentSHA256(resp.error.message),
            });
            return;
          }
          setSaveErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }

        const nextSha = resp.payload?.sha256 ?? shaToUse;
        const nextSize = resp.payload?.size_bytes ?? new TextEncoder().encode(draftContent).length;
        const nextData = {
          ...activeFile,
          content: draftContent,
          size: nextSize,
          sha256: nextSha,
          truncated: false,
        };
        runtimeMemoryCache.setFile(saveTargetKey, { machineId, data: nextData });
        setLoadedFile({ key: saveTargetKey, data: nextData });
        setSavedContent(draftContent);
        setExpectedSHA256(nextSha);
        setConflictState(null);
        setSaveErr("");
        setJustSaved(true);
        if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => {
          savedTimerRef.current = null;
          setJustSaved(false);
        }, 1800);
      } catch (err) {
        if (isSaveStillCurrent()) {
          setSaveErr(err instanceof Error ? err.message : t("files.editor.saveFailed"));
        }
      } finally {
        savingRef.current = false;
        if (!unmountedRef.current) {
          setSaving(false);
        }
      }
    },
    [
      vault,
      activeFile,
      selectedPath,
      writeGate.canEditFile,
      onRequestUnlock,
      expectedSHA256,
      client,
      machineId,
      projectPath,
      draftContent,
      savedContent,
      workroomId,
      targetKey,
      t,
    ]
  );

  const handleOverwriteConflict = useCallback(async () => {
    if (!conflictState || !selectedPath) return;
    let latestSha = conflictState.currentSha256;
    if (!latestSha) {
      const fresh = await client.rpc<{ sha256?: string }>(machineId, "file_read", {
        project_path: projectPath,
        rel_path: selectedPath,
      });
      if (fresh.error || !fresh.payload?.sha256) {
        setSaveErr(
          fresh.error
            ? `${fresh.error.code}: ${fresh.error.message}`
            : t("files.readFileFailed")
        );
        return;
      }
      latestSha = fresh.payload.sha256;
    }
    await executeSave(latestSha);
  }, [conflictState, selectedPath, client, machineId, projectPath, executeSave, t]);

  const ensureUnlocked = useCallback((): boolean => {
    if (!vault) return false;
    if (!vault.isUnlocked()) {
      onRequestUnlock?.();
      return false;
    }
    return true;
  }, [vault, onRequestUnlock]);

  const handleSubmitNewFile = useCallback(
    async (parentDir: string, name: string) => {
      if (!vault || !ensureUnlocked()) return;
      const targetPath = joinRelPath(parentDir, name);
      if (!targetPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileCreateRequest = {
          project_path: projectPath,
          path: targetPath,
          content: "",
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileCreate, payload);
        const resp = await client.createFile(machineId, env);
        if (resp.error) {
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setDialog(null);
        await loadDir(".");
        const pDir = parentRelDir(targetPath);
        if (pDir !== ".") {
          setExpanded((prev) => ({ ...prev, [pDir]: true }));
          await loadDir(pDir);
        }
        void openFileNow(targetPath, undefined, true, true);
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, ensureUnlocked, projectPath, workroomId, machineId, client, loadDir, openFileNow, t]
  );

  const handleSubmitNewFolder = useCallback(
    async (parentDir: string, name: string) => {
      if (!vault || !ensureUnlocked()) return;
      const targetPath = joinRelPath(parentDir, name);
      if (!targetPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileMkdirRequest = {
          project_path: projectPath,
          path: targetPath,
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileMkdir, payload);
        const resp = await client.mkdir(machineId, env);
        if (resp.error) {
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setDialog(null);
        await loadDir(".");
        const pDir = parentRelDir(targetPath);
        if (pDir !== ".") {
          setExpanded((prev) => ({ ...prev, [pDir]: true }));
          await loadDir(pDir);
        }
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, ensureUnlocked, projectPath, workroomId, machineId, client, loadDir, t]
  );

  const handleSubmitRename = useCallback(
    async (fromPath: string, rawTo: string) => {
      if (!vault || !ensureUnlocked()) return;
      const toPath = normalizeClientRelPath(rawTo);
      if (!toPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileRenameRequest = {
          project_path: projectPath,
          from_path: fromPath,
          to_path: toPath,
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileRename, payload);
        const resp = await client.renameFile(machineId, env);
        if (resp.error) {
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        evictCachedFileAndDescendants(machineId, projectPath, fromPath);
        evictCachedFileAndDescendants(machineId, projectPath, toPath);
        setDialog(null);
        for (const dir of Array.from(new Set([".", parentRelDir(fromPath), parentRelDir(toPath)]))) {
          await loadDir(dir);
        }
        if (selectedPath === fromPath) {
          void openFileNow(toPath, undefined, true, false);
        } else if (selectedPath.startsWith(`${fromPath}/`)) {
          const remapped = `${toPath}/${selectedPath.slice(fromPath.length + 1)}`;
          void openFileNow(remapped, undefined, true, false);
        }
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, ensureUnlocked, projectPath, workroomId, machineId, client, loadDir, selectedPath, openFileNow, t]
  );

  const handleSubmitDelete = useCallback(
    async (targetPath: string, recursive: boolean) => {
      if (!vault || !ensureUnlocked()) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileDeleteRequest = {
          project_path: projectPath,
          path: targetPath,
          recursive,
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileDelete, payload);
        const resp = await client.deleteFile(machineId, env);
        if (resp.error) {
          if (isNonEmptyDirDeleteError(resp.error) && !recursive && dialog?.kind === "delete" && dialog.isDir) {
            setDialog({ ...dialog, requireRecursiveConfirm: true });
            setDialogErr("");
            return;
          }
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        evictCachedFileAndDescendants(machineId, projectPath, targetPath);
        setDialog(null);
        await loadDir(".");
        if (selectedPath === targetPath || selectedPath.startsWith(`${targetPath}/`)) {
          setSelectedPath("");
          setLoadedFile(null);
          setDraftContent("");
          setSavedContent("");
        }
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, ensureUnlocked, projectPath, workroomId, machineId, client, dialog, loadDir, selectedPath, t]
  );

  const toggleDir = (path: string) => {
    const next = !expanded[path];
    setExpanded((e) => ({ ...e, [path]: next }));
    if (next && !treeMap[path]) {
      void loadDir(path);
    }
  };

  const handlePreviewFileLink = (link: ParsedFileLink) => {
    requestOpenFile(link.path, { start: link.startLine, end: link.endLine });
  };

  const renderTree = (dir: string, depth: number) => {
    const entries = (treeMap[dir] ?? []).filter(
      (e) => !filter || e.is_dir || e.name.toLowerCase().includes(filter.toLowerCase())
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
            onClick={() => (e.is_dir ? toggleDir(e.path) : requestOpenFile(e.path))}
            style={{ paddingLeft: `${depth * 12 + 10}px` }}
            className="flex-1 min-w-0 text-left py-1.5 pr-1 text-xs flex items-center gap-1.5"
          >
            <span className="opacity-60">{e.is_dir ? (expanded[e.path] ? "▾" : "▸") : "•"}</span>
            <span className="truncate font-mono">{e.name}</span>
            {e.is_dir && loadingDirs[e.path] && (
              <span className="ml-auto text-[10px] text-fg-muted">...</span>
            )}
          </button>
          {writeGate.canTreeMutate && (
            <div className="flex items-center gap-0.5 shrink-0 opacity-80 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
              <button
                type="button"
                onClick={() => {
                  setDialogErr("");
                  setDialog({ kind: "rename", fromPath: e.path, isDir: e.is_dir });
                }}
                aria-label={`${t("files.crud.rename")} ${e.name}`}
                className="p-1 rounded text-fg-muted hover:bg-hover hover:text-fg"
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setDialogErr("");
                  setDialog({
                    kind: "delete",
                    path: e.path,
                    name: e.name,
                    isDir: e.is_dir,
                    requireRecursiveConfirm: false,
                  });
                }}
                aria-label={`${t("files.crud.delete")} ${e.name}`}
                className="p-1 rounded text-fg-muted hover:bg-danger-subtle hover:text-danger"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
        {e.is_dir && expanded[e.path] && renderTree(e.path, depth + 1)}
      </div>
    ));
  };

  const displayedContent = isDirty ? draftContent : (activeFile?.content ?? "");
  const lines =
    activeFile && !isBinaryMedia && !isUnsupportedBinary ? displayedContent.split("\n") : [];

  const showMarkdownPreviewOnly =
    Boolean(activeFile) &&
    isMarkdown &&
    !isEditing &&
    (editMode === "preview" || (editMode === "view" && previewMode));

  const editDisabledReasonTitle =
    !writeGate.canEditFile && writeGate.editReason
      ? t(DISABLED_REASON_KEY[writeGate.editReason])
      : undefined;

  const canShowEditorControls = Boolean(
    vault && !loadingFile && activeFile && !isVideoCandidate && !isBinaryMedia && !isUnsupportedBinary
  );
  const vaultLocked = Boolean(vault && !vault.isUnlocked());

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
            !loadingFile && activeFile && (isBinaryMedia || isUnsupportedBinary) && (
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
              {canShowEditorControls && isMarkdown && (
                <div className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5">
                  <button
                    type="button"
                    data-testid="modal-file-mode-preview"
                    onClick={() => {
                      setPreviewMode(true);
                      setEditMode("preview");
                    }}
                    className={`h-6 inline-flex items-center gap-1 rounded-md px-2 text-xs transition ${
                      showMarkdownPreviewOnly ? "bg-active text-fg font-medium" : "text-fg-secondary"
                    }`}
                  >
                    <Eye className="h-3 w-3" />
                    <span>{t("files.editor.previewMode")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="modal-file-mode-split"
                    disabled={!writeGate.canEditFile}
                    title={editDisabledReasonTitle}
                    onClick={() => setEditMode("split")}
                    className={`hidden md:inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs transition disabled:opacity-40 ${
                      editMode === "split" ? "bg-active text-fg font-medium" : "text-fg-secondary"
                    }`}
                  >
                    <Columns2 className="h-3 w-3" />
                    <span>{t("files.editor.splitMode")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="modal-file-mode-edit"
                    disabled={!writeGate.canEditFile}
                    title={editDisabledReasonTitle}
                    onClick={() => setEditMode("edit")}
                    className={`h-6 inline-flex items-center gap-1 rounded-md px-2 text-xs transition disabled:opacity-40 ${
                      editMode === "edit" ? "bg-active text-fg font-medium" : "text-fg-secondary"
                    }`}
                  >
                    <Pencil className="h-3 w-3" />
                    <span>{t("files.editor.editMode")}</span>
                  </button>
                </div>
              )}

              {canShowEditorControls && !isMarkdown && (
                <div className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5">
                  <button
                    type="button"
                    data-testid="modal-file-mode-view"
                    onClick={() => setEditMode("view")}
                    className={`h-6 inline-flex items-center gap-1 rounded-md px-2 text-xs transition ${
                      !isEditing ? "bg-active text-fg font-medium" : "text-fg-secondary"
                    }`}
                  >
                    <Code2 className="h-3 w-3" />
                    <span>{t("files.editor.viewMode")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="modal-file-mode-edit"
                    disabled={!writeGate.canEditFile}
                    title={editDisabledReasonTitle}
                    onClick={() => setEditMode("edit")}
                    className={`h-6 inline-flex items-center gap-1 rounded-md px-2 text-xs transition disabled:opacity-40 ${
                      isEditing ? "bg-active text-fg font-medium" : "text-fg-secondary"
                    }`}
                  >
                    <Pencil className="h-3 w-3" />
                    <span>{t("files.editor.editMode")}</span>
                  </button>
                </div>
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
                <button
                  type="button"
                  data-testid="modal-file-save-btn"
                  disabled={saving || (!isDirty && !vaultLocked)}
                  onClick={() => void executeSave()}
                  className="h-7 inline-flex items-center gap-1 rounded-lg border border-transparent bg-accent hover:bg-accent-hover px-2.5 text-xs font-medium text-accent-fg disabled:opacity-40 transition"
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : vaultLocked ? (
                    <Lock className="h-3.5 w-3.5" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  <span>{saving ? t("files.editor.saving") : t("files.editor.save")}</span>
                </button>
              )}

              {selectedPath && (
                <button
                  type="button"
                  disabled={loadingFile}
                  onClick={() => {
                    if (isDirty) {
                      setPendingDiscard({ kind: "reload" });
                    } else {
                      void openFileNow(selectedPath, activeHighlight, true, isEditing);
                    }
                  }}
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
        {/* Mobile backdrop click-to-close */}
        {drawerOpen && (
          <div
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
            className="absolute inset-0 z-10 bg-overlay md:hidden"
          />
        )}

        {/* Desktop persistent sidebar + Mobile slide-over drawer */}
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
                  onClick={() => {
                    if (isDirty) {
                      setPendingDiscard({ kind: "new_file", parentDir: "." });
                      return;
                    }
                    setDialogErr("");
                    setDialog({ kind: "new_file", parentDir: "." });
                  }}
                  className="flex-1 h-7 inline-flex items-center justify-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                >
                  <FilePlus2 className="h-3 w-3" />
                  <span>{t("files.crud.newFile")}</span>
                </button>
                <button
                  type="button"
                  disabled={!writeGate.canTreeMutate}
                  onClick={() => {
                    setDialogErr("");
                    setDialog({ kind: "new_folder", parentDir: "." });
                  }}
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
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-full rounded-lg bg-input border border-line px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
            />
          </div>
          {treeErr && (
            <div
              role="alert"
              className="m-2 rounded border border-warning-line bg-warning-subtle px-2.5 py-2 text-[11px] text-warning"
            >
              {treeErr}
            </div>
          )}
          <div className="flex-1 overflow-y-auto py-1">
            {loadingDirs["."] && !treeMap["."] ? (
              <p className="px-3 py-2 text-xs text-fg-muted">{t("files.loadingProjectTree")}</p>
            ) : (
              renderTree(".", 0)
            )}
          </div>
        </aside>

        {/* File content / editor pane */}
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
            <div
              role="alert"
              data-testid="modal-file-conflict-banner"
              className="m-3 shrink-0 rounded-xl border border-warning-line bg-warning-subtle px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-warning"
            >
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold">{t("files.editor.conflictTitle")}</div>
                  <div className="text-[11px] opacity-90">{t("files.editor.conflictDesc")}</div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void openFileNow(selectedPath, activeHighlight, true, isEditing)}
                  className="h-7 rounded-lg border border-line bg-surface px-2.5 text-[11px] font-medium text-fg"
                >
                  {t("files.editor.conflictReload")}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleOverwriteConflict()}
                  className="h-7 rounded-lg border border-warning-line bg-surface px-2.5 text-[11px] font-semibold text-warning"
                >
                  {t("files.editor.conflictOverwrite")}
                </button>
              </div>
            </div>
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
                <div className="flex-1 min-h-0 flex overflow-hidden">
                  <div
                    className={
                      editMode === "split" && isMarkdown
                        ? "w-full md:w-1/2 min-w-0 h-full md:border-r border-line-subtle overflow-hidden"
                        : "w-full min-w-0 h-full overflow-hidden"
                    }
                  >
                    <React.Suspense
                      fallback={
                        <div className="h-full flex items-center justify-center gap-2 text-xs text-fg-muted">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>{t("files.editor.loadingEditor")}</span>
                        </div>
                      }
                    >
                      <LazyCodeMirrorEditor
                        value={draftContent}
                        filePath={selectedPath}
                        readOnly={!writeGate.canEditFile || saving}
                        autoFocus
                        onChange={setDraftContent}
                        onSave={() => void executeSave()}
                      />
                    </React.Suspense>
                  </div>
                  {editMode === "split" && isMarkdown && (
                    <div className="hidden md:block w-1/2 min-w-0 h-full overflow-auto bg-canvas p-5">
                      <div className="max-w-3xl">
                        <MarkdownContent
                          markdown={draftContent}
                          projectPath={projectPath}
                          onOpenFileLink={handlePreviewFileLink}
                        />
                      </div>
                    </div>
                  )}
                </div>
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
            void openFileNow(selectedPath, activeHighlight, true, isEditing);
          } else if (action.kind === "open_file") {
            void openFileNow(action.path, action.range, false, Boolean(action.initialEditMode));
          } else if (action.kind === "new_file") {
            setDialogErr("");
            setDialog({ kind: "new_file", parentDir: action.parentDir });
          }
        }}
        onCancel={() => setPendingDiscard(null)}
      />

      <FileTreeActionDialog
        dialog={dialog}
        busy={dialogBusy}
        error={dialogErr}
        onCancel={() => {
          setDialog(null);
          setDialogErr("");
        }}
        onSubmitNewFile={(pDir, name) => void handleSubmitNewFile(pDir, name)}
        onSubmitNewFolder={(pDir, name) => void handleSubmitNewFolder(pDir, name)}
        onSubmitRename={(from, to) => void handleSubmitRename(from, to)}
        onSubmitDelete={(target, recursive) => void handleSubmitDelete(target, recursive)}
      />
    </div>
  );
}
