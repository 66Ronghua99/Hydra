import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, FilePlus2, FolderPlus, Loader2, Pencil } from "lucide-react";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";

export type FileTreeDialogState =
  | {
      kind: "new_file";
      parentDir: string;
    }
  | {
      kind: "new_folder";
      parentDir: string;
    }
  | {
      kind: "rename";
      fromPath: string;
      isDir: boolean;
    }
  | {
      kind: "delete";
      path: string;
      name: string;
      isDir: boolean;
      requireRecursiveConfirm: boolean;
    };

export interface FileTreeActionDialogProps {
  dialog: FileTreeDialogState | null;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onSubmitNewFile: (parentDir: string, name: string) => void;
  onSubmitNewFolder: (parentDir: string, name: string) => void;
  onSubmitRename: (fromPath: string, toPath: string) => void;
  onSubmitDelete: (path: string, recursive: boolean) => void;
}

export function FileTreeActionDialog({
  dialog,
  busy = false,
  error = "",
  onCancel,
  onSubmitNewFile,
  onSubmitNewFolder,
  onSubmitRename,
  onSubmitDelete,
}: FileTreeActionDialogProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState("");
  const [confirmName, setConfirmName] = useState("");

  useEffect(() => {
    if (!dialog) return;
    setConfirmName("");
    if (dialog.kind === "rename") {
      setValue(dialog.fromPath);
    } else {
      setValue("");
    }
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      if (dialog.kind === "rename" && inputRef.current) {
        const slash = dialog.fromPath.lastIndexOf("/");
        inputRef.current.setSelectionRange(slash + 1, dialog.fromPath.length);
      }
    });
  }, [dialog]);

  useEffect(() => {
    if (!dialog || !isTabVisible || busy) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dialog, isTabVisible, busy, onCancel]);

  useMobileBackLayer({
    id: `file-tree-action-dialog:${titleId}`,
    active: Boolean(dialog && isTabVisible && !busy),
    priority: MOBILE_BACK_PRIORITY.sheet + 5,
    onBack: onCancel,
  });

  if (!dialog || !isTabVisible) return null;

  const isDelete = dialog.kind === "delete";
  const needsTypeConfirm = isDelete && dialog.isDir && dialog.requireRecursiveConfirm;
  const canSubmit = (() => {
    if (busy) return false;
    if (dialog.kind === "delete") {
      return !needsTypeConfirm || confirmName.trim() === dialog.name;
    }
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (dialog.kind === "rename" && trimmed === dialog.fromPath) return false;
    return true;
  })();

  const handleSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!canSubmit) return;
    if (dialog.kind === "new_file") {
      onSubmitNewFile(dialog.parentDir, value.trim());
    } else if (dialog.kind === "new_folder") {
      onSubmitNewFolder(dialog.parentDir, value.trim());
    } else if (dialog.kind === "rename") {
      onSubmitRename(dialog.fromPath, value.trim());
    } else if (dialog.kind === "delete") {
      onSubmitDelete(dialog.path, dialog.requireRecursiveConfirm);
    }
  };

  const title =
    dialog.kind === "new_file"
      ? t("files.crud.newFileTitle")
      : dialog.kind === "new_folder"
        ? t("files.crud.newFolderTitle")
        : dialog.kind === "rename"
          ? t("files.crud.renameTitle")
          : dialog.requireRecursiveConfirm
            ? t("files.crud.deleteRecursiveTitle")
            : t("files.crud.deleteTitle");

  const confirmLabel =
    dialog.kind === "new_file"
      ? t("files.crud.createBtn")
      : dialog.kind === "new_folder"
        ? t("files.crud.createBtn")
        : dialog.kind === "rename"
          ? t("files.crud.renameBtn")
          : dialog.requireRecursiveConfirm
            ? t("files.crud.deleteRecursiveBtn")
            : t("files.crud.deleteBtn");

  const node = (
    <div
      data-testid="file-tree-action-backdrop"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !busy) onCancel();
      }}
      className="fixed inset-0 z-[75] flex items-center justify-center bg-overlay/60 p-4"
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={`file-tree-dialog-${dialog.kind}`}
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-2xl border border-line bg-surface shadow-2xl p-5 flex flex-col gap-4"
      >
        <div className="flex items-start gap-3">
          <div
            aria-hidden="true"
            className={`h-8 w-8 rounded-lg border shrink-0 flex items-center justify-center ${
              isDelete
                ? "border-danger-line bg-danger-subtle text-danger"
                : "border-accent-line bg-accent-subtle text-accent-text"
            }`}
          >
            {dialog.kind === "new_file" ? (
              <FilePlus2 className="h-4 w-4" />
            ) : dialog.kind === "new_folder" ? (
              <FolderPlus className="h-4 w-4" />
            ) : dialog.kind === "rename" ? (
              <Pencil className="h-4 w-4" />
            ) : (
              <AlertTriangle className="h-4 w-4" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <h2 id={titleId} className="text-sm font-semibold text-fg leading-snug">
              {title}
            </h2>
            {(dialog.kind === "new_file" || dialog.kind === "new_folder") && (
              <p className="text-xs text-fg-secondary font-mono break-all">
                {dialog.parentDir === "." ? "/" : `${dialog.parentDir}/`}
              </p>
            )}
            {dialog.kind === "delete" && (
              <p className="text-xs text-fg-secondary leading-relaxed break-words">
                {dialog.requireRecursiveConfirm
                  ? t("files.crud.deleteRecursiveDesc", { path: dialog.path })
                  : t("files.crud.deleteDesc", { path: dialog.path })}
              </p>
            )}
          </div>
        </div>

        {!isDelete && (
          <input
            ref={inputRef}
            type="text"
            data-testid="file-tree-dialog-input"
            value={value}
            disabled={busy}
            onChange={(ev) => setValue(ev.target.value)}
            placeholder={
              dialog.kind === "new_file"
                ? t("files.crud.newFilePlaceholder")
                : dialog.kind === "new_folder"
                  ? t("files.crud.newFolderPlaceholder")
                  : t("files.crud.renamePlaceholder")
            }
            className="w-full rounded-lg border border-line bg-input px-3 py-2 text-base md:text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none"
          />
        )}

        {needsTypeConfirm && (
          <div className="space-y-1.5">
            <label className="block text-xs text-fg-secondary">
              {t("files.crud.typeFolderNameToConfirm", { name: dialog.name })}
            </label>
            <input
              ref={inputRef}
              type="text"
              data-testid="file-tree-delete-confirm-input"
              value={confirmName}
              disabled={busy}
              onChange={(ev) => setConfirmName(ev.target.value)}
              placeholder={dialog.name}
              className="w-full rounded-lg border border-danger-line bg-input px-3 py-2 text-base md:text-xs font-mono text-fg placeholder:text-fg-faint focus:outline-none"
            />
          </div>
        )}

        {error && (
          <div
            role="alert"
            data-testid="file-tree-dialog-error"
            className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger font-mono break-all"
          >
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="file-tree-dialog-cancel"
            disabled={busy}
            onClick={onCancel}
            className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            data-testid="file-tree-dialog-submit"
            disabled={!canSubmit}
            className={`h-8 inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs disabled:opacity-40 transition ${
              isDelete
                ? "border border-danger-line bg-danger-subtle text-danger font-semibold hover:opacity-90"
                : "border border-transparent bg-accent hover:bg-accent-hover text-accent-fg font-medium"
            }`}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </form>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(node, document.body);
  }
  return node;
}
