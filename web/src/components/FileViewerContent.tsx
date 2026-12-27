import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertTriangle,
  Check,
  Code2,
  Columns2,
  Copy,
  Eye,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Save,
} from "lucide-react";
import {
  ActionFileWrite,
  type FileWriteRequest,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type VaultKeyManager,
} from "@hydra/protocol";
import { ConfirmActionModal } from "./ConfirmActionModal.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { MediaFilePreview } from "./MediaFilePreview.js";
import { VideoFilePreview, type VideoFileMetadata } from "./VideoFilePreview.js";
import {
  buildFileTargetKey,
  deriveFileViewerState,
  formatFileSize,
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

const LazyCodeMirrorEditor = React.lazy(() => import("./editor/CodeMirrorEditor.js"));

type EditorViewMode = "view" | "preview" | "split" | "edit";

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
  filePath: string;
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
  const isVideoCandidate = Boolean(filePath) && isVideoMediaCandidatePath(filePath);
  const initialKey = buildFileTargetKey(machineId, projectPath, filePath);
  const [loadedFile, setLoadedFile] = useState<ScopedFileContent | null>(() => {
    if (isVideoCandidate) return null;
    const cached = runtimeMemoryCache.getFile(initialKey);
    return cached ? { key: initialKey, data: cached.data, blobUrl: cached.blobUrl } : null;
  });
  const [loading, setLoading] = useState<boolean>(() =>
    isVideoCandidate ? false : !runtimeMemoryCache.getFile(initialKey)
  );
  const [loadedErr, setLoadedErr] = useState<{ key: string; message: string } | null>(null);
  const [videoMeta, setVideoMeta] = useState<(VideoFileMetadata & { key: string }) | null>(null);
  const [videoReloadToken, setVideoReloadToken] = useState(0);
  const [previewMode, setPreviewMode] = useState(highlightStart === undefined);
  const [editMode, setEditMode] = useState<EditorViewMode>(() =>
    initialEditMode && !isVideoCandidate ? "edit" : "view"
  );
  const [draftContent, setDraftContent] = useState<string>("");
  const [savedContent, setSavedContent] = useState<string>("");
  const [expectedSHA256, setExpectedSHA256] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [conflictState, setConflictState] = useState<{
    message: string;
    currentSha256: string | null;
  } | null>(null);
  const [confirmReloadOpen, setConfirmReloadOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attached, setAttached] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const attachedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingRef = useRef(false);
  const initializedEditKeyRef = useRef<string>("");
  const expectedSHA256Ref = useRef(expectedSHA256);
  expectedSHA256Ref.current = expectedSHA256;
  const activeTargetKeyRef = useRef(initialKey);
  const saveEpochRef = useRef(0);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      reqSeqRef.current += 1;
      saveEpochRef.current += 1;
      if (attachedTimerRef.current !== null) {
        clearTimeout(attachedTimerRef.current);
      }
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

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
    filePath,
    previewMode,
  });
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
    activeFile && !isVideoCandidate && !isBinaryMedia && !isUnsupportedBinary && draftContent !== savedContent
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [isDirty, onDirtyChange]);

  // Synchronize draft/saved baseline when the target file loads or changes.
  useEffect(() => {
    if (!activeFile || isBinaryMedia || isUnsupportedBinary) return;
    if (initializedEditKeyRef.current !== targetKey) {
      initializedEditKeyRef.current = targetKey;
      setDraftContent(activeFile.content);
      setSavedContent(activeFile.content);
      setExpectedSHA256(activeFile.sha256 ?? "");
      setSaveErr("");
      setConflictState(null);
      if (initialEditMode && writeGate.canEditFile) {
        setEditMode(isMarkdown ? "split" : "edit");
      } else {
        setEditMode(isMarkdown && highlightStart === undefined ? "preview" : "view");
      }
    }
  }, [
    activeFile,
    targetKey,
    isBinaryMedia,
    isUnsupportedBinary,
    initialEditMode,
    writeGate.canEditFile,
    isMarkdown,
    highlightStart,
  ]);

  // Drop out of edit mode cleanly if machine transitions to readonly/offline while no unsaved draft.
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

  const loadFile = useCallback(
    async (force = false, resetDraft = false) => {
      if (isVideoCandidate) {
        reqSeqRef.current += 1;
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
      const reqKey = buildFileTargetKey(machineId, projectPath, filePath);
      if (!force) {
        const cached = runtimeMemoryCache.getFile(reqKey);
        if (cached) {
          setLoadedErr(null);
          setLoadedFile({ key: reqKey, data: cached.data, blobUrl: cached.blobUrl });
          if (resetDraft) {
            setDraftContent(cached.data.content);
            setSavedContent(cached.data.content);
            setExpectedSHA256(cached.data.sha256 ?? "");
            setConflictState(null);
            setSaveErr("");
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
          filePath,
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
            setDraftContent(result.data.content);
            setSavedContent(result.data.content);
            setExpectedSHA256(result.data.sha256 ?? "");
            setConflictState(null);
            setSaveErr("");
          } else if (
            initializedEditKeyRef.current === reqKey &&
            result.data.sha256 &&
            !expectedSHA256Ref.current
          ) {
            setExpectedSHA256(result.data.sha256);
          }
        }
      } finally {
        if (!unmountedRef.current && reqId === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [client, machineId, projectPath, filePath, isVideoCandidate, t]
  );

  useEffect(() => {
    setPreviewMode(highlightStart === undefined);
  }, [filePath, highlightStart]);

  useEffect(() => {
    void loadFile(false);
  }, [loadFile]);

  const executeSave = useCallback(
    async (overrideExpectedSha?: string) => {
      if (!vault || !activeFile || !writeGate.canEditFile) return;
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
          // Legacy cached read without sha256: verify disk content still matches our
          // baseline before adopting server sha256; never silently bypass CAS.
          const fresh = await client.rpc<{ sha256?: string; content?: string }>(
            machineId,
            "file_read",
            {
              project_path: projectPath,
              rel_path: filePath,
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
        runtimeMemoryCache.setFile(saveTargetKey, {
          machineId,
          data: nextFileData,
        });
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
      writeGate.canEditFile,
      onRequestUnlock,
      client,
      machineId,
      projectPath,
      filePath,
      draftContent,
      savedContent,
      workroomId,
      targetKey,
      onSaved,
      t,
    ]
  );

  const handleOverwriteConflict = useCallback(async () => {
    if (!conflictState) return;
    let latestSha = conflictState.currentSha256;
    if (!latestSha) {
      const fresh = await client.rpc<{ sha256?: string }>(machineId, "file_read", {
        project_path: projectPath,
        rel_path: filePath,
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
  }, [conflictState, client, machineId, projectPath, filePath, executeSave, t]);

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

  const showRawLines =
    Boolean(activeFile) &&
    !isUnsupportedBinary &&
    !showMediaPreview &&
    !isEditing &&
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

  const handleReloadClick = () => {
    if (isDirty) {
      setConfirmReloadOpen(true);
    } else {
      void loadFile(true, true);
    }
  };

  const editDisabledReasonTitle =
    !writeGate.canEditFile && writeGate.editReason
      ? t(DISABLED_REASON_KEY[writeGate.editReason])
      : undefined;

  const canShowEditorControls = Boolean(
    vault && activeFile && !isVideoCandidate && !isBinaryMedia && !isUnsupportedBinary
  );
  const vaultLocked = Boolean(vault && !vault.isUnlocked());

  return (
    <div className="flex flex-col h-full bg-canvas" data-testid="file-viewer-content">
      {/* Compact File Sub-Header */}
      <div className="h-9 shrink-0 flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-fg truncate" title={filePath}>
            {filePath}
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
                  : writeGate.canEditFile
                    ? t("files.editor.linesCount", { count: lines.length })
                    : t("files.linesReadOnly", { count: lines.length })}
              </span>
            )
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {/* Segmented Mode Switcher: Markdown (Preview | Split | Edit) or Text (View | Edit) */}
          {canShowEditorControls && isMarkdown && (
            <div
              role="group"
              aria-label="Markdown view mode"
              className="inline-flex items-center rounded-md border border-line bg-surface p-0.5"
            >
              <button
                type="button"
                data-testid="file-mode-preview"
                onClick={() => {
                  setPreviewMode(true);
                  setEditMode("preview");
                }}
                className={`h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] transition ${
                  showMarkdownPreviewOnly
                    ? "bg-active text-fg font-medium"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Eye className="h-3 w-3" />
                <span>{t("files.editor.previewMode")}</span>
              </button>
              <button
                type="button"
                data-testid="file-mode-split"
                disabled={!writeGate.canEditFile}
                title={editDisabledReasonTitle}
                onClick={() => setEditMode("split")}
                className={`hidden md:inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] transition disabled:opacity-40 ${
                  editMode === "split"
                    ? "bg-active text-fg font-medium"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Columns2 className="h-3 w-3" />
                <span>{t("files.editor.splitMode")}</span>
              </button>
              <button
                type="button"
                data-testid="file-mode-edit"
                disabled={!writeGate.canEditFile}
                title={editDisabledReasonTitle}
                onClick={() => setEditMode("edit")}
                className={`h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] transition disabled:opacity-40 ${
                  editMode === "edit"
                    ? "bg-active text-fg font-medium"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Pencil className="h-3 w-3" />
                <span>{t("files.editor.editMode")}</span>
              </button>
            </div>
          )}

          {canShowEditorControls && !isMarkdown && (
            <div
              role="group"
              aria-label="File view mode"
              className="inline-flex items-center rounded-md border border-line bg-surface p-0.5"
            >
              <button
                type="button"
                data-testid="file-mode-view"
                onClick={() => setEditMode("view")}
                className={`h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] transition ${
                  !isEditing ? "bg-active text-fg font-medium" : "text-fg-muted hover:text-fg"
                }`}
              >
                <Code2 className="h-3 w-3" />
                <span>{t("files.editor.viewMode")}</span>
              </button>
              <button
                type="button"
                data-testid="file-mode-edit"
                disabled={!writeGate.canEditFile}
                title={editDisabledReasonTitle}
                onClick={() => setEditMode("edit")}
                className={`h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] transition disabled:opacity-40 ${
                  isEditing ? "bg-active text-fg font-medium" : "text-fg-muted hover:text-fg"
                }`}
              >
                <Pencil className="h-3 w-3" />
                <span>{t("files.editor.editMode")}</span>
              </button>
            </div>
          )}

          {/* Save Button when editing or dirty */}
          {canShowEditorControls && (isEditing || isDirty) && writeGate.canEditFile && (
            <button
              type="button"
              data-testid="file-save-btn"
              disabled={saving || (!isDirty && !vaultLocked)}
              onClick={() => void executeSave()}
              title={
                vaultLocked
                  ? t("files.editor.unlockToSave")
                  : t("files.editor.saveShortcutTitle")
              }
              className="h-6 inline-flex items-center gap-1 rounded-md border border-transparent bg-accent hover:bg-accent-hover px-2 text-[11px] font-medium text-accent-fg disabled:opacity-40 transition"
            >
              {saving ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : vaultLocked ? (
                <Lock className="h-3 w-3" />
              ) : (
                <Save className="h-3 w-3" />
              )}
              <span>
                {saving
                  ? t("files.editor.saving")
                  : vaultLocked
                    ? t("files.editor.unlockToSave")
                    : t("files.editor.save")}
              </span>
            </button>
          )}

          {/* Legacy SVG / Read-only Preview toggle when no vault or SVG preview */}
          {isPreviewableText && activeFile && (!canShowEditorControls || (!isMarkdown && !isEditing)) && (
            <button
              type="button"
              onClick={() => setPreviewMode((p) => !p)}
              title={
                previewMode
                  ? t("files.viewRawTitle", {
                      kind: previewKind === "svg" ? "SVG" : "Markdown",
                    })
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
                if (attachedTimerRef.current !== null) {
                  clearTimeout(attachedTimerRef.current);
                }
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
          <button
            type="button"
            disabled={loading}
            onClick={handleReloadClick}
            title={t("files.reloadFile")}
            aria-label={t("files.reloadFile")}
            className="h-6 w-6 inline-flex items-center justify-center rounded-md border border-line bg-surface hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Conflict Banner (ERR_CONFLICT) */}
      {conflictState && (
        <div
          role="alert"
          data-testid="file-conflict-banner"
          className="mx-3 mt-2.5 shrink-0 rounded-xl border border-warning-line bg-warning-subtle px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-warning"
        >
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold">{t("files.editor.conflictTitle")}</div>
              <div className="text-[11px] opacity-90">{t("files.editor.conflictDesc")}</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="file-conflict-reload-btn"
              onClick={() => void loadFile(true, true)}
              className="h-7 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 text-[11px] font-medium text-fg transition"
            >
              {t("files.editor.conflictReload")}
            </button>
            <button
              type="button"
              data-testid="file-conflict-overwrite-btn"
              disabled={saving}
              onClick={() => void handleOverwriteConflict()}
              className="h-7 rounded-lg border border-warning-line bg-surface hover:bg-hover px-2.5 text-[11px] font-semibold text-warning disabled:opacity-40 transition"
            >
              {t("files.editor.conflictOverwrite")}
            </button>
          </div>
        </div>
      )}

      {/* Save Error Banner */}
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
          isVideoCandidate || showMediaPreview || isEditing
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
            <div
              role="alert"
              className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning font-mono"
            >
              {activeErr}
            </div>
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
                <div
                  role="alert"
                  className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning"
                >
                  {t("files.unsupportedBinary", {
                    mime: activeFile.mime_type || t("files.unknownMime"),
                    size: formatFileSize(activeFile.size),
                  })}
                </div>
              </div>
            ) : !isEditing && showMediaPreview && mediaPreviewKind ? (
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
                      filePath={filePath}
                      readOnly={!writeGate.canEditFile || saving}
                      autoFocus
                      onChange={setDraftContent}
                      onSave={() => void executeSave()}
                    />
                  </React.Suspense>
                </div>
                {editMode === "split" && isMarkdown && (
                  <div
                    data-testid="markdown-split-preview"
                    className="hidden md:block w-1/2 min-w-0 h-full overflow-auto bg-canvas px-5 py-6"
                  >
                    <div className="max-w-[68ch] mx-auto">
                      <MarkdownContent
                        markdown={draftContent}
                        projectPath={projectPath}
                        onOpenFileLink={onOpenFileLink}
                      />
                    </div>
                  </div>
                )}
              </div>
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
