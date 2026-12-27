import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionFileRead,
  ActionFileWrite,
  type FileWriteRequest,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { VideoFileMetadata } from "../components/VideoFilePreview.js";
import {
  buildFileTargetKey,
  deriveFileViewerState,
  isVideoMediaCandidatePath,
  type MediaPreviewKind,
  type ScopedFileContent,
} from "../utils/mediaPreview.js";
import {
  parseConflictCurrentSHA256,
  resolveFileWriteGate,
  type FileWriteDisabledReason,
} from "../utils/fileWriteOps.js";
import { loadViewerFile } from "../utils/loadViewerFile.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

export type FileEditorViewMode = "view" | "preview" | "split" | "edit";

export const FILE_WRITE_DISABLED_REASON_KEY: Record<FileWriteDisabledReason, MessageKey> = {
  offline: "files.editor.disabledOffline",
  readonly_machine: "files.editor.disabledReadonlyMachine",
  readonly_mount: "files.editor.disabledReadonlyMount",
  truncated: "files.editor.disabledTruncated",
  binary: "files.editor.disabledBinary",
  unavailable: "files.readOnlyBadge",
};

interface FileConflictState {
  message: string;
  currentSha256: string | null;
}

interface UseFileEditorSessionOptions {
  client: HydraClient;
  vault?: VaultKeyManager;
  machine?: MachineInfo | null;
  machineId: string;
  projectPath: string;
  filePath: string;
  workroomId?: string;
  mountAccess?: "rw" | "ro";
  highlightStart?: number;
  initialEditMode?: boolean;
  initialMarkdownEditMode?: "split" | "edit";
  suppressWhileLoading?: boolean;
  onRequestUnlock?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (filePath: string) => void;
}

export function useFileEditorSession({
  client,
  vault,
  machine,
  machineId,
  projectPath,
  filePath,
  workroomId,
  mountAccess,
  highlightStart,
  initialEditMode = false,
  initialMarkdownEditMode = "split",
  suppressWhileLoading = false,
  onRequestUnlock,
  onDirtyChange,
  onSaved,
}: UseFileEditorSessionOptions) {
  const { t } = useTranslation();
  const isVideoCandidate = Boolean(filePath) && isVideoMediaCandidatePath(filePath);
  const initialKey = filePath ? buildFileTargetKey(machineId, projectPath, filePath) : "";

  const [loadedFile, setLoadedFile] = useState<ScopedFileContent | null>(() => {
    if (!filePath || isVideoCandidate) return null;
    const cached = runtimeMemoryCache.getFile(initialKey);
    return cached ? { key: initialKey, data: cached.data, blobUrl: cached.blobUrl } : null;
  });
  const [loading, setLoading] = useState<boolean>(() =>
    !filePath || isVideoCandidate ? false : !runtimeMemoryCache.getFile(initialKey)
  );
  const [loadedErr, setLoadedErr] = useState<{ key: string; message: string } | null>(null);
  const [videoMeta, setVideoMeta] = useState<(VideoFileMetadata & { key: string }) | null>(null);
  const [videoReloadToken, setVideoReloadToken] = useState(0);
  const [previewMode, setPreviewMode] = useState(highlightStart === undefined);
  const [editMode, setEditMode] = useState<FileEditorViewMode>(() =>
    initialEditMode && !isVideoCandidate ? "edit" : "view"
  );
  const [draftContent, setDraftContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [expectedSHA256, setExpectedSHA256] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [conflictState, setConflictState] = useState<FileConflictState | null>(null);

  const reqSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingRef = useRef(false);
  const initializedEditKeyRef = useRef("");
  const expectedSHA256Ref = useRef(expectedSHA256);
  expectedSHA256Ref.current = expectedSHA256;
  const activeTargetKeyRef = useRef(initialKey);
  const saveEpochRef = useRef(0);
  const pendingEditModeRef = useRef<boolean | null>(null);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      reqSeqRef.current += 1;
      saveEpochRef.current += 1;
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const derived = deriveFileViewerState({
    loadedFile,
    machineId,
    projectPath,
    filePath,
    previewMode,
    suppressWhileLoading:
      suppressWhileLoading &&
      loading &&
      loadedFile?.key !== buildFileTargetKey(machineId, projectPath, filePath),
  });
  const {
    targetKey,
    activeFile,
    previewKind,
    isBinaryMedia,
    isUnsupportedBinary,
    isPreviewableText,
    showMediaPreview,
  } = derived;

  const activeErr = loadedErr?.key === targetKey ? loadedErr.message : "";
  const activeVideoMeta = videoMeta?.key === targetKey ? videoMeta : null;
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
    activeFile &&
      !isVideoCandidate &&
      !isBinaryMedia &&
      !isUnsupportedBinary &&
      draftContent !== savedContent
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  const resolveModeForLoadedFile = useCallback(
    (relPath: string, wantEdit: boolean, canEdit: boolean, hlStart?: number): FileEditorViewMode => {
      const md = relPath.toLowerCase().endsWith(".md") || relPath.toLowerCase().endsWith(".markdown");
      if (wantEdit && canEdit) {
        return md ? initialMarkdownEditMode : "edit";
      }
      return md && hlStart === undefined ? "preview" : "view";
    },
    [initialMarkdownEditMode]
  );

  useEffect(() => {
    if (!activeFile || isBinaryMedia || isUnsupportedBinary) return;
    if (initializedEditKeyRef.current !== targetKey) {
      initializedEditKeyRef.current = targetKey;
      setDraftContent(activeFile.content);
      setSavedContent(activeFile.content);
      setExpectedSHA256(activeFile.sha256 ?? "");
      setSaveErr("");
      setConflictState(null);
      const wantEdit = pendingEditModeRef.current ?? initialEditMode;
      pendingEditModeRef.current = null;
      setEditMode(resolveModeForLoadedFile(filePath, wantEdit, writeGate.canEditFile, highlightStart));
    }
  }, [
    activeFile,
    targetKey,
    isBinaryMedia,
    isUnsupportedBinary,
    initialEditMode,
    writeGate.canEditFile,
    filePath,
    highlightStart,
    resolveModeForLoadedFile,
  ]);

  useEffect(() => {
    if (!writeGate.canEditFile && isEditing && !isDirty) {
      setEditMode(isMarkdown ? "preview" : "view");
    }
  }, [writeGate.canEditFile, isEditing, isDirty, isMarkdown]);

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

  const resetEmpty = useCallback(() => {
    reqSeqRef.current += 1;
    saveEpochRef.current += 1;
    initializedEditKeyRef.current = "";
    pendingEditModeRef.current = null;
    setLoadedFile(null);
    setLoadedErr(null);
    setLoading(false);
    setDraftContent("");
    setSavedContent("");
    setExpectedSHA256("");
    setSaveErr("");
    setConflictState(null);
    setEditMode("view");
  }, []);

  const loadFile = useCallback(
    async (
      force = false,
      resetDraft = false,
      opts?: { enterEditMode?: boolean; relPathOverride?: string }
    ) => {
      const relPath = opts?.relPathOverride ?? filePath;
      if (!relPath) {
        resetEmpty();
        return;
      }
      if (opts?.enterEditMode !== undefined) {
        pendingEditModeRef.current = opts.enterEditMode;
      }
      if (isVideoMediaCandidatePath(relPath)) {
        reqSeqRef.current += 1;
        initializedEditKeyRef.current = "";
        setLoadedFile(null);
        setLoadedErr(null);
        setDraftContent("");
        setSavedContent("");
        setExpectedSHA256("");
        setConflictState(null);
        setSaveErr("");
        setEditMode("view");
        setLoading(false);
        if (force) {
          setVideoReloadToken((n) => n + 1);
        }
        return;
      }

      const reqId = ++reqSeqRef.current;
      const reqKey = buildFileTargetKey(machineId, projectPath, relPath);
      if (!force) {
        const cached = runtimeMemoryCache.getFile(reqKey);
        if (cached) {
          setLoadedErr(null);
          setLoadedFile({ key: reqKey, data: cached.data, blobUrl: cached.blobUrl });
          if (resetDraft) {
            saveEpochRef.current += 1;
            initializedEditKeyRef.current = reqKey;
            setDraftContent(cached.data.content);
            setSavedContent(cached.data.content);
            setExpectedSHA256(cached.data.sha256 ?? "");
            setConflictState(null);
            setSaveErr("");
            if (opts?.enterEditMode !== undefined) {
              setEditMode(
                opts.enterEditMode
                  ? "edit"
                  : relPath.toLowerCase().endsWith(".md") && highlightStart === undefined
                    ? "preview"
                    : "view"
              );
              pendingEditModeRef.current = null;
            }
          }
          setLoading(false);
          return;
        }
      }

      setLoading(true);
      setLoadedErr(null);
      try {
        const result = await loadViewerFile({
          client,
          machineId,
          projectPath,
          filePath: relPath,
          force,
          isStillActive: () => !unmountedRef.current && reqId === reqSeqRef.current,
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
          if (resetDraft) {
            saveEpochRef.current += 1;
            initializedEditKeyRef.current = reqKey;
            setDraftContent(result.data.content);
            setSavedContent(result.data.content);
            setExpectedSHA256(result.data.sha256 ?? "");
            setConflictState(null);
            setSaveErr("");
            if (opts?.enterEditMode !== undefined) {
              setEditMode(
                opts.enterEditMode
                  ? "edit"
                  : relPath.toLowerCase().endsWith(".md") && highlightStart === undefined
                    ? "preview"
                    : "view"
              );
              pendingEditModeRef.current = null;
            }
          } else if (
            initializedEditKeyRef.current === reqKey &&
            result.data.sha256 &&
            !expectedSHA256Ref.current
          ) {
            setExpectedSHA256(result.data.sha256);
          }
        }
      } catch (err) {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          setLoadedFile(null);
          setLoadedErr({
            key: reqKey,
            message: err instanceof Error ? err.message : t("files.readFileFailed"),
          });
        }
      } finally {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [client, machineId, projectPath, filePath, highlightStart, resetEmpty, t]
  );

  useEffect(() => {
    setPreviewMode(highlightStart === undefined);
  }, [filePath, highlightStart]);

  useEffect(() => {
    void loadFile(false);
  }, [loadFile]);

  const fetchFreshFileRead = useCallback(
    (relPath: string) =>
      client.rpc<{ sha256?: string; content?: string }>(machineId, ActionFileRead, {
        project_path: projectPath,
        rel_path: relPath,
      }),
    [client, machineId, projectPath]
  );

  const executeSave = useCallback(
    async (overrideExpectedSha?: string) => {
      if (!vault || !activeFile || !filePath || !writeGate.canEditFile) return;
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
        let shaToUse = overrideExpectedSha ?? expectedSHA256Ref.current;
        if (!shaToUse) {
          const fresh = await fetchFreshFileRead(filePath);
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
          path: filePath,
          content: draftContent,
          expected_sha256: shaToUse,
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const envelope = await vault.signWriteEnvelope(machineId, ActionFileWrite, payload);
        const resp = await client.writeFile(machineId, envelope);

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
        const nextFileData = {
          ...activeFile,
          content: draftContent,
          size: nextSize,
          sha256: nextSha,
          truncated: false,
        };
        runtimeMemoryCache.setFile(saveTargetKey, { machineId, data: nextFileData });
        setLoadedFile({ key: saveTargetKey, data: nextFileData });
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
        onSaved?.(filePath);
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
      filePath,
      writeGate.canEditFile,
      onRequestUnlock,
      fetchFreshFileRead,
      savedContent,
      projectPath,
      draftContent,
      workroomId,
      machineId,
      client,
      targetKey,
      onSaved,
      t,
    ]
  );

  const handleOverwriteConflict = useCallback(async () => {
    if (!conflictState || !filePath) return;
    let latestSha = conflictState.currentSha256;
    if (!latestSha) {
      const fresh = await fetchFreshFileRead(filePath);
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
  }, [conflictState, filePath, fetchFreshFileRead, executeSave, t]);

  const displayedContent = isDirty ? draftContent : (activeFile?.content ?? "");
  const lines = useMemo(
    () =>
      activeFile && !isBinaryMedia && !isUnsupportedBinary
        ? displayedContent.split("\n")
        : [],
    [activeFile, isBinaryMedia, isUnsupportedBinary, displayedContent]
  );

  const showMarkdownPreviewOnly =
    Boolean(activeFile) &&
    isMarkdown &&
    !isEditing &&
    (editMode === "preview" || (editMode === "view" && previewMode));

  const editDisabledReasonTitle =
    !writeGate.canEditFile && writeGate.editReason
      ? t(FILE_WRITE_DISABLED_REASON_KEY[writeGate.editReason])
      : undefined;

  const canShowEditorControls = Boolean(
    vault &&
      (!suppressWhileLoading || !loading) &&
      activeFile &&
      !isVideoCandidate &&
      !isBinaryMedia &&
      !isUnsupportedBinary
  );
  const vaultLocked = Boolean(vault && !vault.isUnlocked());

  return {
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
    resetEmpty,
    executeSave,
    handleOverwriteConflict,
  };
}
