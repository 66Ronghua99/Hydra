import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Code2,
  Columns2,
  Download,
  Eye,
  Link2,
  Loader2,
  Lock,
  Pencil,
  Save,
} from "lucide-react";
import type { ParsedFileLink } from "@hydra/protocol";
import { MarkdownContent } from "./MarkdownContent.js";
import type { FileEditorViewMode } from "../hooks/useFileEditorSession.js";
import { formatFileSize, triggerRawFileDownload } from "../utils/mediaPreview.js";
import { useTranslation } from "../i18n/index.js";

const LazyCodeMirrorEditor = React.lazy(() => import("./editor/CodeMirrorEditor.js"));

interface FileEditorModeButtonsProps {
  testIdPrefix: "file" | "modal-file";
  compact?: boolean;
  isMarkdown: boolean;
  showMarkdownPreviewOnly: boolean;
  isEditing: boolean;
  editMode: FileEditorViewMode;
  canEditFile: boolean;
  editDisabledReasonTitle?: string;
  onSelectPreview: () => void;
  onSelectMode: (mode: FileEditorViewMode) => void;
}

export function FileSymlinkBadge() {
  const { t } = useTranslation();
  return (
    <span
      data-testid="file-symlink-badge"
      title={t("files.symlinkReadOnlyHint")}
      className="inline-flex items-center gap-1 rounded border border-info-line bg-info-subtle px-1.5 py-0.25 text-[10px] font-medium text-info shrink-0"
    >
      <Link2 className="h-2.5 w-2.5 shrink-0" />
      <span>{t("files.symlinkReadOnlyBadge")}</span>
    </span>
  );
}

interface FileDownloadButtonProps {
  machineId: string;
  projectPath: string;
  filePath: string;
  compact?: boolean;
  prominent?: boolean;
}

export function FileDownloadButton({
  machineId,
  projectPath,
  filePath,
  compact = false,
  prominent = false,
}: FileDownloadButtonProps) {
  const { t } = useTranslation();
  const [downloading, setDownloading] = useState(false);
  const downloadingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleClick = async () => {
    if (downloadingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    try {
      await triggerRawFileDownload(machineId, projectPath, filePath);
    } catch {
      // Download errors fail cleanly without crashing the file viewer.
    } finally {
      downloadingRef.current = false;
      if (mountedRef.current) {
        setDownloading(false);
      }
    }
  };

  return (
    <button
      type="button"
      data-testid="file-download-btn"
      disabled={downloading}
      onClick={() => void handleClick()}
      title={t("files.downloadFileTitle", { path: filePath })}
      className={
        prominent
          ? "inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50 transition"
          : compact
            ? "h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-50 transition"
            : "h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2 text-xs text-fg-secondary hover:text-fg disabled:opacity-50 transition"
      }
    >
      {downloading ? (
        <Loader2 className={compact ? "h-3 w-3 animate-spin" : "h-3.5 w-3.5 animate-spin"} />
      ) : (
        <Download className={compact ? "h-3 w-3" : "h-3.5 w-3.5"} />
      )}
      <span>{prominent ? t("files.downloadFile") : t("media.download")}</span>
    </button>
  );
}

interface FileUnsupportedBinaryCardProps {
  machineId: string;
  projectPath: string;
  filePath: string;
  mimeType?: string;
  size?: number;
  message?: string;
}

export function FileUnsupportedBinaryCard({
  machineId,
  projectPath,
  filePath,
  mimeType,
  size,
  message,
}: FileUnsupportedBinaryCardProps) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      data-testid="file-unsupported-binary-card"
      className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning space-y-2.5"
    >
      <p>
        {message?.trim() ||
          t("files.unsupportedBinary", {
            mime: mimeType || t("files.unknownMime"),
            size: formatFileSize(size ?? 0),
          })}
      </p>
      <FileDownloadButton
        machineId={machineId}
        projectPath={projectPath}
        filePath={filePath}
        prominent
      />
    </div>
  );
}

export function FileEditorModeButtons({
  testIdPrefix,
  compact = false,
  isMarkdown,
  showMarkdownPreviewOnly,
  isEditing,
  editMode,
  canEditFile,
  editDisabledReasonTitle,
  onSelectPreview,
  onSelectMode,
}: FileEditorModeButtonsProps) {
  const { t } = useTranslation();
  const groupCls = compact
    ? "inline-flex items-center rounded-md border border-line bg-surface p-0.5"
    : "inline-flex items-center rounded-lg border border-line bg-surface p-0.5";
  const btnBase = compact
    ? "h-5 items-center gap-1 rounded px-1.5 text-[11px] transition"
    : "h-6 items-center gap-1 rounded-md px-2 text-xs transition";
  const inactiveCls = compact ? "text-fg-muted hover:text-fg" : "text-fg-secondary";

  if (isMarkdown) {
    return (
      <div role="group" aria-label="Markdown view mode" className={groupCls}>
        <button
          type="button"
          data-testid={`${testIdPrefix}-mode-preview`}
          onClick={onSelectPreview}
          className={`inline-flex ${btnBase} ${showMarkdownPreviewOnly ? "bg-active text-fg font-medium" : inactiveCls}`}
        >
          <Eye className="h-3 w-3" />
          <span>{t("files.editor.previewMode")}</span>
        </button>
        <button
          type="button"
          data-testid={`${testIdPrefix}-mode-split`}
          disabled={!canEditFile}
          title={editDisabledReasonTitle}
          onClick={() => onSelectMode("split")}
          className={`hidden md:inline-flex ${btnBase} disabled:opacity-40 ${
            editMode === "split" ? "bg-active text-fg font-medium" : inactiveCls
          }`}
        >
          <Columns2 className="h-3 w-3" />
          <span>{t("files.editor.splitMode")}</span>
        </button>
        <button
          type="button"
          data-testid={`${testIdPrefix}-mode-edit`}
          disabled={!canEditFile}
          title={editDisabledReasonTitle}
          onClick={() => onSelectMode("edit")}
          className={`inline-flex ${btnBase} disabled:opacity-40 ${
            editMode === "edit" ? "bg-active text-fg font-medium" : inactiveCls
          }`}
        >
          <Pencil className="h-3 w-3" />
          <span>{t("files.editor.editMode")}</span>
        </button>
      </div>
    );
  }

  return (
    <div role="group" aria-label="File view mode" className={groupCls}>
      <button
        type="button"
        data-testid={`${testIdPrefix}-mode-view`}
        onClick={() => onSelectMode("view")}
        className={`inline-flex ${btnBase} ${!isEditing ? "bg-active text-fg font-medium" : inactiveCls}`}
      >
        <Code2 className="h-3 w-3" />
        <span>{t("files.editor.viewMode")}</span>
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-mode-edit`}
        disabled={!canEditFile}
        title={editDisabledReasonTitle}
        onClick={() => onSelectMode("edit")}
        className={`inline-flex ${btnBase} disabled:opacity-40 ${
          isEditing ? "bg-active text-fg font-medium" : inactiveCls
        }`}
      >
        <Pencil className="h-3 w-3" />
        <span>{t("files.editor.editMode")}</span>
      </button>
    </div>
  );
}

interface FileEditorSaveButtonProps {
  testId: string;
  compact?: boolean;
  saving: boolean;
  isDirty: boolean;
  vaultLocked: boolean;
  onSave: () => void;
}

export function FileEditorSaveButton({
  testId,
  compact = false,
  saving,
  isDirty,
  vaultLocked,
  onSave,
}: FileEditorSaveButtonProps) {
  const { t } = useTranslation();
  const iconCls = compact ? "h-3 w-3" : "h-3.5 w-3.5";
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={saving || (!isDirty && !vaultLocked)}
      onClick={onSave}
      title={vaultLocked ? t("files.editor.unlockToSave") : t("files.editor.saveShortcutTitle")}
      className={
        compact
          ? "h-6 inline-flex items-center gap-1 rounded-md border border-transparent bg-accent hover:bg-accent-hover px-2 text-[11px] font-medium text-accent-fg disabled:opacity-40 transition"
          : "h-7 inline-flex items-center gap-1 rounded-lg border border-transparent bg-accent hover:bg-accent-hover px-2.5 text-xs font-medium text-accent-fg disabled:opacity-40 transition"
      }
    >
      {saving ? (
        <Loader2 className={`${iconCls} animate-spin`} />
      ) : vaultLocked ? (
        <Lock className={iconCls} />
      ) : (
        <Save className={iconCls} />
      )}
      <span>
        {saving
          ? t("files.editor.saving")
          : compact && vaultLocked
            ? t("files.editor.unlockToSave")
            : t("files.editor.save")}
      </span>
    </button>
  );
}

interface FileConflictBannerProps {
  saving: boolean;
  testIdPrefix: "file" | "modal-file";
  className?: string;
  onReload: () => void;
  onOverwrite: () => void;
}

export function FileConflictBanner({
  saving,
  testIdPrefix,
  className = "m-3",
  onReload,
  onOverwrite,
}: FileConflictBannerProps) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      data-testid={`${testIdPrefix}-conflict-banner`}
      className={`${className} shrink-0 rounded-xl border border-warning-line bg-warning-subtle px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-warning`}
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
          data-testid={testIdPrefix === "file" ? "file-conflict-reload-btn" : undefined}
          onClick={onReload}
          className="h-7 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 text-[11px] font-medium text-fg transition"
        >
          {t("files.editor.conflictReload")}
        </button>
        <button
          type="button"
          data-testid={testIdPrefix === "file" ? "file-conflict-overwrite-btn" : undefined}
          disabled={saving}
          onClick={onOverwrite}
          className="h-7 rounded-lg border border-warning-line bg-surface hover:bg-hover px-2.5 text-[11px] font-semibold text-warning disabled:opacity-40 transition"
        >
          {t("files.editor.conflictOverwrite")}
        </button>
      </div>
    </div>
  );
}

interface FileCodeMirrorSplitPaneProps {
  value: string;
  filePath: string;
  projectPath: string;
  isMarkdown: boolean;
  isSplit: boolean;
  readOnly: boolean;
  previewContainerClassName?: string;
  previewInnerClassName?: string;
  previewTestId?: string;
  onChange: (next: string) => void;
  onSave: () => void;
  onOpenFileLink: (link: ParsedFileLink) => void;
}

export function FileCodeMirrorSplitPane({
  value,
  filePath,
  projectPath,
  isMarkdown,
  isSplit,
  readOnly,
  previewContainerClassName = "hidden md:block w-1/2 min-w-0 h-full overflow-auto bg-canvas p-5",
  previewInnerClassName = "max-w-3xl",
  previewTestId,
  onChange,
  onSave,
  onOpenFileLink,
}: FileCodeMirrorSplitPaneProps) {
  const { t } = useTranslation();
  return (
    <div className="flex-1 min-h-0 flex overflow-hidden">
      <div
        className={
          isSplit && isMarkdown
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
            value={value}
            filePath={filePath}
            readOnly={readOnly}
            autoFocus
            onChange={onChange}
            onSave={onSave}
          />
        </React.Suspense>
      </div>
      {isSplit && isMarkdown && (
        <div data-testid={previewTestId} className={previewContainerClassName}>
          <div className={previewInnerClassName}>
            <MarkdownContent
              markdown={value}
              projectPath={projectPath}
              onOpenFileLink={onOpenFileLink}
            />
          </div>
        </div>
      )}
    </div>
  );
}
