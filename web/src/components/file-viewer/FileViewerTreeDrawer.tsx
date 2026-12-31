import React from "react";
import { FilePlus2, FolderPlus, Pencil, Trash2 } from "lucide-react";
import type { WorkroomWorkspaceMount } from "@hydra/protocol";
import type { useFileTreeCrud } from "../../hooks/useFileTreeCrud.js";
import { useTranslation } from "../../i18n/index.js";

export function resolveMountPath(ws: WorkroomWorkspaceMount): string {
  if (ws.git_worktree?.enabled && ws.git_worktree.worktree_path?.trim()) {
    return ws.git_worktree.worktree_path.trim();
  }
  return ws.path.trim();
}

type TreeCrudState = ReturnType<typeof useFileTreeCrud>;

interface FileViewerTreeDrawerProps {
  tree: TreeCrudState;
  drawerOpen: boolean;
  isExternal: boolean;
  workroomMounts?: ReadonlyArray<WorkroomWorkspaceMount>;
  activeProjectPath: string;
  selectedPath: string;
  hasVault: boolean;
  canTreeMutate: boolean;
  onCloseDrawer: () => void;
  onSwitchMount: (nextProjectPath: string) => void;
  onSelectFile: (filePath: string) => void;
  onRequestNewFile: (parentDir: string) => void;
}

export function FileViewerTreeDrawer({
  tree,
  drawerOpen,
  isExternal,
  workroomMounts,
  activeProjectPath,
  selectedPath,
  hasVault,
  canTreeMutate,
  onCloseDrawer,
  onSwitchMount,
  onSelectFile,
  onRequestNewFile,
}: FileViewerTreeDrawerProps) {
  const { t } = useTranslation();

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
            onClick={() => (e.is_dir ? tree.toggleDir(e.path) : onSelectFile(e.path))}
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
          {canTreeMutate && (
            <div className="flex items-center gap-0.5 shrink-0 opacity-80 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
              {e.is_dir && (
                <>
                  <button
                    type="button"
                    data-testid={`modal-tree-new-file-${e.path}`}
                    onClick={() => onRequestNewFile(e.path)}
                    title={t("files.crud.newFile")}
                    aria-label={`${t("files.crud.newFile")} (${e.path})`}
                    className="p-1 rounded text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    <FilePlus2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    data-testid={`modal-tree-new-folder-${e.path}`}
                    onClick={() => tree.openDialog({ kind: "new_folder", parentDir: e.path })}
                    title={t("files.crud.newFolder")}
                    aria-label={`${t("files.crud.newFolder")} (${e.path})`}
                    className="p-1 rounded text-fg-muted hover:bg-hover hover:text-fg"
                  >
                    <FolderPlus className="h-3 w-3" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() =>
                  tree.openDialog({ kind: "rename", fromPath: e.path, isDir: e.is_dir })
                }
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
    <>
      {drawerOpen && (
        <div
          onClick={onCloseDrawer}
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
          {!isExternal && workroomMounts && workroomMounts.length > 1 && (
            <select
              data-testid="modal-workroom-mount-select"
              aria-label={t("files.switchWorkroomMountAria")}
              value={activeProjectPath}
              onChange={(e) => onSwitchMount(e.target.value)}
              className="w-full rounded-lg bg-input border border-line px-2 py-1.5 text-xs text-fg focus:border-line-strong focus:outline-none"
            >
              {workroomMounts.map((ws) => {
                const targetPath = resolveMountPath(ws);
                return (
                  <option key={ws.id} value={targetPath}>
                    {ws.label || ws.id}
                  </option>
                );
              })}
            </select>
          )}
          {hasVault && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!canTreeMutate}
                onClick={() => onRequestNewFile(".")}
                className="flex-1 h-7 inline-flex items-center justify-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
              >
                <FilePlus2 className="h-3 w-3" />
                <span>{t("files.crud.newFile")}</span>
              </button>
              <button
                type="button"
                disabled={!canTreeMutate}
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
    </>
  );
}
