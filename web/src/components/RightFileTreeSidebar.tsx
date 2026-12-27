import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  FilePlus2,
  FileText,
  Film,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCompare,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  ActionFileCreate,
  ActionFileDelete,
  ActionFileMkdir,
  ActionFileRename,
  type FileCreateRequest,
  type FileDeleteRequest,
  type FileMkdirRequest,
  type FileRenameRequest,
  type FileTreeEntry,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
} from "@hydra/protocol";
import type {
  ActiveProjectContext,
  ResolvedRightFileTreeContext,
  RightFileTreeContextSource,
  RightFileTreeEmptyReason,
} from "../workbench/types.js";
import { projectContextFromWorkroomMount } from "../workbench/workbenchState.js";
import { attachPopoverDismissListeners } from "./WorkbenchPaneTabBar.js";
import { FileTreeActionDialog, type FileTreeDialogState } from "./FileTreeActionDialogs.js";
import { Tooltip } from "./Tooltip.js";
import { isVideoMediaCandidatePath } from "../utils/mediaPreview.js";
import { shortenPath } from "../views/sorting.js";
import {
  evictCachedFileAndDescendants,
  isNonEmptyDirDeleteError,
  joinRelPath,
  normalizeClientRelPath,
  parentRelDir,
  resolveFileWriteGate,
  type FileWriteDisabledReason,
} from "../utils/fileWriteOps.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

const TREE_DISABLED_REASON_KEY: Record<FileWriteDisabledReason, MessageKey> = {
  offline: "files.editor.disabledOffline",
  readonly_machine: "files.editor.disabledReadonlyMachine",
  readonly_mount: "files.editor.disabledReadonlyMount",
  truncated: "files.editor.disabledTruncated",
  binary: "files.editor.disabledBinary",
  unavailable: "files.readOnlyBadge",
};

export interface SwitcherWorkroomMountItem {
  mountId: string;
  context: ActiveProjectContext;
  isSelected: boolean;
}

export interface SwitcherOtherProjectItem {
  context: ActiveProjectContext;
  isSelected: boolean;
}

export interface RightFileTreeSwitcherGroups {
  workroomTitle: string | null;
  workroomId: string | null;
  workroomMounts: SwitcherWorkroomMountItem[];
  otherProjects: SwitcherOtherProjectItem[];
}

export function buildRightFileTreeSwitcherGroups(
  activeWorkroom: ResolvedRightFileTreeContext["activeWorkroom"],
  availableProjects: ReadonlyArray<ActiveProjectContext>,
  currentProject: ActiveProjectContext | null
): RightFileTreeSwitcherGroups {
  const workroomMounts: SwitcherWorkroomMountItem[] = [];
  const seenKeys = new Set<string>();

  if (activeWorkroom && activeWorkroom.mounts.length > 0) {
    for (const mount of activeWorkroom.mounts) {
      const ctx = projectContextFromWorkroomMount(
        activeWorkroom.machineId,
        activeWorkroom.roomId,
        activeWorkroom.roomTitle,
        mount
      );
      if (!ctx) continue;
      const key = `${ctx.machineId}:${ctx.projectPath}`;
      seenKeys.add(key);
      const isSelected = Boolean(
        currentProject &&
          ((currentProject.roomId === activeWorkroom.roomId &&
            currentProject.mountId === mount.id) ||
            (currentProject.machineId === ctx.machineId &&
              currentProject.projectPath === ctx.projectPath))
      );
      workroomMounts.push({
        mountId: mount.id,
        context: ctx,
        isSelected,
      });
    }
  }

  const otherProjects: SwitcherOtherProjectItem[] = [];
  for (const proj of availableProjects) {
    const trimmedPath = proj.projectPath.trim();
    if (!proj.machineId || !trimmedPath) continue;
    const key = `${proj.machineId}:${trimmedPath}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const isSelected = Boolean(
      currentProject &&
        currentProject.machineId === proj.machineId &&
        currentProject.projectPath === trimmedPath
    );
    otherProjects.push({
      context: proj,
      isSelected,
    });
  }

  return {
    workroomTitle:
      activeWorkroom && workroomMounts.length > 0
        ? activeWorkroom.roomTitle
        : null,
    workroomId:
      activeWorkroom && workroomMounts.length > 0 ? activeWorkroom.roomId : null,
    workroomMounts,
    otherProjects,
  };
}

const SOURCE_LABEL_KEYS: Record<RightFileTreeContextSource, MessageKey> = {
  workroom: "files.source.workroom",
  session: "files.source.session",
  tab: "files.source.tab",
  manual: "files.source.manual",
};

function sourceBadgeClass(source: RightFileTreeContextSource): string {
  switch (source) {
    case "workroom":
      return "border-accent-line bg-accent-subtle text-accent-text";
    case "session":
      return "border-info-line bg-info-subtle text-info";
    case "manual":
      return "border-warning-line bg-warning-subtle text-warning";
    case "tab":
    default:
      return "border-line bg-elevated text-fg-secondary";
  }
}

const EMPTY_REASON_KEYS: Record<RightFileTreeEmptyReason, MessageKey> = {
  workroom_no_workspace: "files.empty.workroomNoWorkspace",
  roster_view: "files.empty.rosterView",
  no_focused_project: "files.empty.noFocusedProject",
};

export interface RightFileTreeSidebarProps {
  client: HydraClient;
  vault?: VaultKeyManager;
  machines?: MachineInfo[];
  resolvedContext: ResolvedRightFileTreeContext;
  availableProjects: ActiveProjectContext[];
  selectedFilePath: string | null;
  onSelectWorkroomMount?: (roomId: string, mountId: string) => void;
  onSelectProject: (proj: ActiveProjectContext) => void;
  onReturnToAuto?: () => void;
  onOpenFile: (
    filePath: string,
    target: "active" | "side",
    opts?: { initialEditMode?: boolean }
  ) => void;
  onAttachFile?: (filePath: string) => void;
  onOpenDiff: () => void;
  onClose: () => void;
  onRequestUnlock?: () => void;
  onPathRenamed?: (machineId: string, projectPath: string, fromPath: string, toPath: string) => void;
  onPathDeleted?: (machineId: string, projectPath: string, deletedPath: string) => void;
  initialSwitcherOpen?: boolean;
}

function RightFileTreeSidebarInner({
  client,
  vault,
  machines,
  resolvedContext,
  availableProjects,
  selectedFilePath,
  onSelectWorkroomMount,
  onSelectProject,
  onReturnToAuto,
  onOpenFile,
  onAttachFile,
  onOpenDiff,
  onClose,
  onRequestUnlock,
  onPathRenamed,
  onPathDeleted,
  initialSwitcherOpen = false,
}: RightFileTreeSidebarProps) {
  const { t } = useTranslation();
  const { project, source, autoProject, activeWorkroom, emptyReason } =
    resolvedContext;
  const [treeMap, setTreeMap] = useState<Record<string, FileTreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ ".": true });
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState("");
  const [err, setErr] = useState("");
  const [switcherOpen, setSwitcherOpen] = useState(initialSwitcherOpen);
  const [dialog, setDialog] = useState<FileTreeDialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogErr, setDialogErr] = useState("");
  const projectEpochRef = useRef(0);
  const switcherContainerRef = useRef<HTMLDivElement | null>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement | null>(null);

  const machineId = project?.machineId ?? "";
  const projectPath = project?.projectPath ?? "";
  const activeMachine = useMemo(
    () => machines?.find((m) => m.machine_id === machineId) ?? null,
    [machines, machineId]
  );

  const writeGate = useMemo(
    () =>
      resolveFileWriteGate({
        machine: activeMachine,
        mountAccess: project?.mountAccess,
        hasVault: Boolean(vault),
      }),
    [activeMachine, project?.mountAccess, vault]
  );

  const treeWriteDisabledTitle =
    !writeGate.canTreeMutate && writeGate.treeReason
      ? t(TREE_DISABLED_REASON_KEY[writeGate.treeReason])
      : undefined;

  const switcherGroups = useMemo(
    () =>
      buildRightFileTreeSwitcherGroups(
        activeWorkroom,
        availableProjects,
        project
      ),
    [activeWorkroom, availableProjects, project]
  );

  const loadDir = useCallback(
    async (relDir: string) => {
      if (!machineId || !projectPath) return;
      const epoch = projectEpochRef.current;
      setLoadingDirs((prev) => ({ ...prev, [relDir]: true }));
      setErr("");
      try {
        const resp = await client.rpc<{ entries: FileTreeEntry[] }>(
          machineId,
          "file_tree",
          {
            project_path: projectPath,
            rel_dir: relDir,
            include_ignored: false,
          }
        );
        if (epoch !== projectEpochRef.current) return;
        if (resp.error) {
          setErr(`${resp.error.code}: ${resp.error.message}`);
        } else if (resp.payload?.entries) {
          setTreeMap((m) => ({ ...m, [relDir]: resp.payload!.entries }));
        }
      } catch (e) {
        if (epoch !== projectEpochRef.current) return;
        setErr(e instanceof Error ? e.message : t("files.loadTreeFailed"));
      } finally {
        if (epoch === projectEpochRef.current) {
          setLoadingDirs((prev) => ({ ...prev, [relDir]: false }));
        }
      }
    },
    [client, machineId, projectPath, t]
  );

  const refreshDirs = useCallback(
    async (dirs: string[]) => {
      const unique = Array.from(new Set(dirs.filter(Boolean)));
      for (const dir of unique) {
        await loadDir(dir);
      }
    },
    [loadDir]
  );

  useEffect(() => {
    projectEpochRef.current += 1;
    setTreeMap({});
    setExpanded({ ".": true });
    setLoadingDirs({});
    setFilter("");
    setErr("");
    setDialog(null);
    setDialogErr("");
    if (machineId && projectPath) {
      void loadDir(".");
    }
  }, [machineId, projectPath, loadDir]);

  useEffect(() => {
    if (!switcherOpen) return;
    return attachPopoverDismissListeners(
      switcherContainerRef.current,
      (reason) => {
        setSwitcherOpen(false);
        if (reason === "escape") {
          switcherTriggerRef.current?.focus();
        }
      }
    );
  }, [switcherOpen]);

  const toggleDir = (path: string) => {
    const next = !expanded[path];
    setExpanded((e) => ({ ...e, [path]: next }));
    if (next && !treeMap[path]) {
      void loadDir(path);
    }
  };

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
      if (!vault || !machineId || !projectPath || !ensureUnlocked()) return;
      const targetPath = joinRelPath(parentDir, name);
      if (!targetPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileCreateRequest = {
          project_path: projectPath,
          path: targetPath,
          content: "",
          ...(project?.roomId ? { workroom_id: project.roomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileCreate, payload);
        const resp = await client.createFile(machineId, env);
        if (resp.error) {
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setDialog(null);
        const targetParent = parentRelDir(targetPath);
        if (targetParent !== ".") {
          setExpanded((prev) => ({ ...prev, [parentDir]: true, [targetParent]: true }));
        }
        await refreshDirs([".", parentDir, targetParent]);
        onOpenFile(targetPath, "active", { initialEditMode: true });
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, ensureUnlocked, project?.roomId, client, refreshDirs, onOpenFile, t]
  );

  const handleSubmitNewFolder = useCallback(
    async (parentDir: string, name: string) => {
      if (!vault || !machineId || !projectPath || !ensureUnlocked()) return;
      const targetPath = joinRelPath(parentDir, name);
      if (!targetPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileMkdirRequest = {
          project_path: projectPath,
          path: targetPath,
          ...(project?.roomId ? { workroom_id: project.roomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileMkdir, payload);
        const resp = await client.mkdir(machineId, env);
        if (resp.error) {
          setDialogErr(`${resp.error.code}: ${resp.error.message}`);
          return;
        }
        setDialog(null);
        const targetParent = parentRelDir(targetPath);
        setExpanded((prev) => ({ ...prev, [parentDir]: true, [targetParent]: true }));
        await refreshDirs([".", parentDir, targetParent]);
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, ensureUnlocked, project?.roomId, client, refreshDirs, t]
  );

  const handleSubmitRename = useCallback(
    async (fromPath: string, rawToPath: string) => {
      if (!vault || !machineId || !projectPath || !ensureUnlocked()) return;
      const toPath = normalizeClientRelPath(rawToPath);
      if (!toPath) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileRenameRequest = {
          project_path: projectPath,
          from_path: fromPath,
          to_path: toPath,
          ...(project?.roomId ? { workroom_id: project.roomId } : {}),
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
        await refreshDirs([".", parentRelDir(fromPath), parentRelDir(toPath)]);
        onPathRenamed?.(machineId, projectPath, fromPath, toPath);
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, ensureUnlocked, project?.roomId, client, refreshDirs, onPathRenamed, t]
  );

  const handleSubmitDelete = useCallback(
    async (targetPath: string, recursive: boolean) => {
      if (!vault || !machineId || !projectPath || !ensureUnlocked()) return;
      setDialogBusy(true);
      setDialogErr("");
      try {
        const payload: FileDeleteRequest = {
          project_path: projectPath,
          path: targetPath,
          recursive,
          ...(project?.roomId ? { workroom_id: project.roomId } : {}),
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
        await refreshDirs([".", parentRelDir(targetPath)]);
        onPathDeleted?.(machineId, projectPath, targetPath);
      } catch (e) {
        setDialogErr(e instanceof Error ? e.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, ensureUnlocked, project?.roomId, client, dialog, refreshDirs, onPathDeleted, t]
  );

  const renderTree = (dir: string, depth: number) => {
    const entries = (treeMap[dir] ?? []).filter(
      (e) => !filter || e.is_dir || e.name.toLowerCase().includes(filter.toLowerCase())
    );
    return entries.map((e) => {
      const isSelected = !e.is_dir && selectedFilePath === e.path;
      const isMd = !e.is_dir && e.name.toLowerCase().endsWith(".md");
      const isVideo = !e.is_dir && isVideoMediaCandidatePath(e.name);
      return (
        <div key={e.path}>
          <div
            data-testid={`tree-row-${e.path}`}
            className={`group flex items-center pr-1.5 transition ${
              isSelected
                ? "bg-active text-fg font-medium"
                : "text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            <button
              type="button"
              onClick={() => (e.is_dir ? toggleDir(e.path) : onOpenFile(e.path, "active"))}
              style={{ paddingLeft: `${depth * 12 + 10}px` }}
              className="flex-1 min-w-0 flex items-center gap-1.5 py-1.5 text-left text-xs"
            >
              {e.is_dir ? (
                <>
                  <span className="text-fg-faint shrink-0">
                    {expanded[e.path] ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                  </span>
                  {expanded[e.path] ? (
                    <FolderOpen className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 text-fg-faint shrink-0" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  {isVideo ? (
                    <Film className="h-3.5 w-3.5 text-accent-text shrink-0" />
                  ) : isMd ? (
                    <FileText className="h-3.5 w-3.5 text-accent-text shrink-0" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 text-fg-faint shrink-0" />
                  )}
                </>
              )}
              <span className="truncate font-mono text-[11.5px]">{e.name}</span>
              {e.is_dir && loadingDirs[e.path] && (
                <span className="ml-auto text-[10px] text-fg-muted">...</span>
              )}
            </button>
            {writeGate.canTreeMutate && e.is_dir && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setDialogErr("");
                    setDialog({ kind: "new_file", parentDir: e.path });
                  }}
                  title={t("files.crud.newFile")}
                  aria-label={`${t("files.crud.newFile")} (${e.path})`}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
                >
                  <FilePlus2 className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDialogErr("");
                    setDialog({ kind: "new_folder", parentDir: e.path });
                  }}
                  title={t("files.crud.newFolder")}
                  aria-label={`${t("files.crud.newFolder")} (${e.path})`}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
                >
                  <FolderPlus className="h-3 w-3" />
                </button>
              </>
            )}
            {writeGate.canTreeMutate && (
              <>
                <button
                  type="button"
                  data-testid={`tree-rename-${e.path}`}
                  onClick={() => {
                    setDialogErr("");
                    setDialog({ kind: "rename", fromPath: e.path, isDir: e.is_dir });
                  }}
                  title={t("files.crud.rename")}
                  aria-label={`${t("files.crud.rename")} ${e.name}`}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  data-testid={`tree-delete-${e.path}`}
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
                  title={t("files.crud.delete")}
                  aria-label={`${t("files.crud.delete")} ${e.name}`}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-fg-muted hover:bg-danger-subtle hover:text-danger transition shrink-0"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </>
            )}
            {!e.is_dir && onAttachFile && (
              <button
                type="button"
                onClick={() => onAttachFile(e.path)}
                title={t("files.addToChatContext")}
                aria-label={t("files.addNamedToChatAria", { name: e.name })}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-accent-text hover:bg-accent-subtle transition shrink-0"
              >
                <Plus className="h-3 w-3" />
              </button>
            )}
            {!e.is_dir && (
              <button
                type="button"
                onClick={() => onOpenFile(e.path, "side")}
                title={t("files.openInSidePane")}
                aria-label={t("files.openNamedToSideAria", { name: e.name })}
                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
              >
                <Columns2 className="h-3 w-3" />
              </button>
            )}
          </div>
          {e.is_dir && expanded[e.path] && renderTree(e.path, depth + 1)}
        </div>
      );
    });
  };

  const hasIsolatedWorktree = Boolean(
    project?.isIsolatedWorktree && project.sourcePath
  );
  const worktreeTooltipLine = hasIsolatedWorktree
    ? t("rightRail.worktreePathTooltip", { worktreePath: project!.projectPath })
    : "";
  const sourceTooltipLine = hasIsolatedWorktree
    ? t("rightRail.sourcePathTooltip", { sourcePath: project!.sourcePath! })
    : "";
  const worktreeAriaLabel = hasIsolatedWorktree
    ? `${worktreeTooltipLine} · ${sourceTooltipLine}`
    : undefined;
  const worktreeTooltipContent = hasIsolatedWorktree ? (
    <div
      data-testid="files-worktree-tooltip-content"
      className="space-y-0.5 font-mono text-[10.5px] break-all"
    >
      <div className="text-fg">{worktreeTooltipLine}</div>
      <div className="text-fg-muted">{sourceTooltipLine}</div>
    </div>
  ) : null;

  const canReturnToAuto = Boolean(
    source === "manual" && autoProject && onReturnToAuto
  );

  const resolvedEmptyKey: MessageKey =
    emptyReason && Object.hasOwn(EMPTY_REASON_KEYS, emptyReason)
      ? EMPTY_REASON_KEYS[emptyReason]
      : "files.empty.noFocusedProject";

  return (
    <aside
      aria-label={t("files.projectTreeAria")}
      className="w-64 lg:w-72 shrink-0 h-full border-l border-line-subtle bg-surface-subtle flex flex-col select-none"
    >
      {/* Top Bar */}
      <div className="h-9 px-3 flex items-center justify-between gap-2 border-b border-line-subtle shrink-0">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted truncate">
          {t("files.title")}
        </span>
        <div className="flex items-center gap-0.5 shrink-0">
          {project && (
            <>
              {vault && (
                <>
                  <Tooltip
                    content={treeWriteDisabledTitle ?? t("files.crud.newFile")}
                    side="bottom"
                  >
                    <button
                      type="button"
                      data-testid="tree-new-file-btn"
                      disabled={!writeGate.canTreeMutate}
                      onClick={() => {
                        setDialogErr("");
                        setDialog({ kind: "new_file", parentDir: "." });
                      }}
                      aria-label={t("files.crud.newFile")}
                      className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition"
                    >
                      <FilePlus2 className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                  <Tooltip
                    content={treeWriteDisabledTitle ?? t("files.crud.newFolder")}
                    side="bottom"
                  >
                    <button
                      type="button"
                      data-testid="tree-new-folder-btn"
                      disabled={!writeGate.canTreeMutate}
                      onClick={() => {
                        setDialogErr("");
                        setDialog({ kind: "new_folder", parentDir: "." });
                      }}
                      aria-label={t("files.crud.newFolder")}
                      className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </>
              )}
              <Tooltip content={t("files.openDiffTab")} side="bottom">
                <button
                  type="button"
                  onClick={onOpenDiff}
                  aria-label={t("files.openDiffTab")}
                  className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg transition"
                >
                  <GitCompare className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("files.refreshAria")} side="bottom">
                <button
                  type="button"
                  onClick={() => void loadDir(".")}
                  aria-label={t("files.refreshAria")}
                  className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg transition"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingDirs["."] ? "animate-spin" : ""}`} />
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={t("files.collapseSidebar")} shortcut="⌘⇧E" side="bottom">
            <button
              type="button"
              onClick={onClose}
              aria-label={t("files.closeTreeAria")}
              className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:bg-hover hover:text-fg transition"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>

      {!project ? (
        <div
          data-testid="files-empty-state"
          data-empty-reason={emptyReason ?? "no_focused_project"}
          className="p-3 space-y-2.5 flex-1 min-h-0 overflow-y-auto"
        >
          <p className="text-xs text-fg-muted leading-relaxed">
            {t(resolvedEmptyKey)}
          </p>
          {availableProjects.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-medium uppercase tracking-wider text-fg-faint">
                {t("files.empty.machineProjectsHeading")}
              </div>
              <div className="space-y-1">
                {availableProjects.map((p) => (
                  <button
                    key={`${p.machineId}:${p.projectPath}`}
                    type="button"
                    onClick={() => onSelectProject(p)}
                    className="w-full text-left rounded-lg border border-line-subtle bg-surface hover:bg-hover px-2.5 py-2 transition"
                  >
                    <div className="text-xs font-medium text-fg truncate">
                      {p.projectName}
                    </div>
                    <div className="text-[10.5px] font-mono text-fg-muted truncate">
                      {shortenPath(p.projectPath)}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Compact 2-Row Context Header + Filter */}
          <div className="px-2.5 py-2 border-b border-line-subtle space-y-1.5 shrink-0">
            {/* Row 1: Switcher Button + Source Pill (+ One-Click Back to Current) */}
            <div
              ref={switcherContainerRef}
              className="relative flex items-center justify-between gap-1.5 min-w-0"
            >
              <button
                ref={switcherTriggerRef}
                type="button"
                data-testid="files-context-switcher-btn"
                aria-label={t("files.switchContextAria")}
                aria-haspopup="menu"
                aria-expanded={switcherOpen}
                onClick={() => setSwitcherOpen((open) => !open)}
                className="min-w-0 flex-1 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 -ml-1 text-left hover:bg-hover transition focus:outline-none focus:ring-1 focus:ring-accent-line"
              >
                {hasIsolatedWorktree ? (
                  <FolderGit2 className="h-3.5 w-3.5 text-accent-text shrink-0" />
                ) : (
                  <Folder className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                )}
                <span className="truncate text-xs font-medium text-fg">
                  {project.projectName}
                </span>
                <ChevronDown className="h-3 w-3 text-fg-muted shrink-0" />
              </button>

              <div className="flex items-center gap-1 shrink-0">
                {source && (
                  <span
                    data-testid="files-context-source-badge"
                    data-source={source}
                    className={`rounded border px-1.5 py-0.25 text-[10px] font-medium leading-tight ${sourceBadgeClass(
                      source
                    )}`}
                  >
                    {t(SOURCE_LABEL_KEYS[source])}
                  </span>
                )}
                {canReturnToAuto && autoProject && (
                  <Tooltip
                    content={t("files.backToCurrentTitle", {
                      name: autoProject.projectName,
                    })}
                    side="bottom"
                  >
                    <button
                      type="button"
                      data-testid="files-return-to-auto-btn"
                      onClick={onReturnToAuto}
                      className="inline-flex items-center gap-0.5 rounded border border-line bg-surface hover:bg-hover px-1.5 py-0.25 text-[10px] font-medium text-fg-secondary hover:text-fg transition leading-tight"
                    >
                      <Undo2 className="h-2.5 w-2.5 shrink-0" />
                      <span>{t("files.backToCurrent")}</span>
                    </button>
                  </Tooltip>
                )}
              </div>

              {/* Multi-Workspace & Machine Projects Switcher Popover */}
              {switcherOpen && (
                <div
                  role="menu"
                  data-testid="files-context-switcher-menu"
                  aria-label={t("files.switcherMenuAria")}
                  className="absolute left-0 right-0 top-full mt-1 z-50 max-h-72 overflow-y-auto rounded-xl border border-line bg-surface p-1.5 shadow-2xl space-y-1.5"
                >
                  {switcherGroups.workroomMounts.length > 0 &&
                    switcherGroups.workroomId && (
                      <div data-testid="files-switcher-workroom-group" className="space-y-0.5">
                        <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-fg-muted truncate">
                          {t("files.switcherWorkroomGroup", {
                            title: switcherGroups.workroomTitle ?? "",
                          })}
                        </div>
                        {switcherGroups.workroomMounts.map((item) => {
                          const ctx = item.context;
                          return (
                            <button
                              key={item.mountId}
                              type="button"
                              role="menuitem"
                              data-testid={`files-switcher-mount-${item.mountId}`}
                              aria-current={item.isSelected ? "true" : undefined}
                              onClick={() => {
                                onSelectWorkroomMount?.(
                                  switcherGroups.workroomId!,
                                  item.mountId
                                );
                                setSwitcherOpen(false);
                              }}
                              className={`w-full text-left rounded-lg px-2 py-1.5 flex items-start gap-2 transition ${
                                item.isSelected
                                  ? "bg-active text-fg"
                                  : "text-fg-secondary hover:bg-hover hover:text-fg"
                              }`}
                            >
                              {ctx.isIsolatedWorktree ? (
                                <FolderGit2 className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5" />
                              ) : (
                                <Folder className="h-3.5 w-3.5 text-fg-muted shrink-0 mt-0.5" />
                              )}
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1 min-w-0">
                                  <span className="text-xs font-medium text-fg truncate">
                                    {ctx.projectName}
                                  </span>
                                  {ctx.isPrimaryMount && (
                                    <span className="rounded border border-accent-line bg-accent-subtle px-1 py-0.25 text-[9px] font-medium text-accent-text shrink-0">
                                      {t("rightRail.primaryBadge")}
                                    </span>
                                  )}
                                  {ctx.isIsolatedWorktree && (
                                    <span className="inline-flex items-center gap-0.5 rounded border border-accent-line/70 bg-accent-subtle/50 px-1 py-0.25 font-mono text-[9px] text-accent-text max-w-full truncate">
                                      <GitBranch className="h-2.5 w-2.5 shrink-0" />
                                      <span className="truncate">
                                        {t("files.switcherIsolatedBranch", {
                                          branch: ctx.branch || "worktree",
                                        })}
                                      </span>
                                    </span>
                                  )}
                                  {ctx.mountAccess === "ro" && (
                                    <span className="rounded border border-line bg-elevated px-1 py-0.25 font-mono text-[9px] text-fg-muted shrink-0">
                                      RO
                                    </span>
                                  )}
                                </div>
                                <div className="font-mono text-[10px] text-fg-muted truncate">
                                  {shortenPath(ctx.projectPath)}
                                </div>
                              </div>
                              {item.isSelected && (
                                <Check
                                  className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                  {switcherGroups.otherProjects.length > 0 && (
                    <div
                      data-testid="files-switcher-other-projects-group"
                      className={`space-y-0.5 ${
                        switcherGroups.workroomMounts.length > 0
                          ? "pt-1 border-t border-line-subtle"
                          : ""
                      }`}
                    >
                      <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-fg-muted truncate">
                        {t("files.switcherOtherProjectsGroup")}
                      </div>
                      {switcherGroups.otherProjects.map((item) => {
                        const ctx = item.context;
                        return (
                          <button
                            key={`${ctx.machineId}:${ctx.projectPath}`}
                            type="button"
                            role="menuitem"
                            data-testid={`files-switcher-project-${ctx.projectId || ctx.projectName}`}
                            aria-current={item.isSelected ? "true" : undefined}
                            onClick={() => {
                              onSelectProject(ctx);
                              setSwitcherOpen(false);
                            }}
                            className={`w-full text-left rounded-lg px-2 py-1.5 flex items-start gap-2 transition ${
                              item.isSelected
                                ? "bg-active text-fg"
                                : "text-fg-secondary hover:bg-hover hover:text-fg"
                            }`}
                          >
                            <Folder className="h-3.5 w-3.5 text-fg-muted shrink-0 mt-0.5" />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="text-xs font-medium text-fg truncate">
                                {ctx.projectName}
                              </div>
                              <div className="font-mono text-[10px] text-fg-muted truncate">
                                {shortenPath(ctx.projectPath)}
                              </div>
                            </div>
                            {item.isSelected && (
                              <Check
                                className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {switcherGroups.workroomMounts.length === 0 &&
                    switcherGroups.otherProjects.length === 0 && (
                      <div className="px-2 py-2 text-[11px] text-fg-muted text-center">
                        {t("files.switcherEmpty")}
                      </div>
                    )}
                </div>
              )}
            </div>

            {/* Row 2: Isolated Worktree Branch + Badge + Path (with dual-path Tooltip) OR Standard Shortened Path */}
            {hasIsolatedWorktree ? (
              <Tooltip
                content={worktreeTooltipContent}
                side="bottom"
                maxWidthClass="max-w-sm"
              >
                <div
                  data-testid="files-worktree-indicator"
                  aria-label={worktreeAriaLabel}
                  className="space-y-1"
                >
                  <div className="flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle/50 px-1.5 py-0.5 font-mono text-[10px] text-accent-text">
                    <GitBranch className="h-3 w-3 shrink-0" />
                    <span className="truncate flex-1 min-w-0">
                      {project.branch || "worktree"}
                    </span>
                    <span
                      data-testid="files-isolated-badge"
                      className="shrink-0 rounded border border-accent-line/70 bg-surface/60 px-1 py-0.25 font-sans text-[9px] font-medium text-accent-text"
                    >
                      {t("rightRail.isolatedBadge")}
                    </span>
                  </div>
                  <div
                    data-testid="files-context-path"
                    className="text-[10.5px] font-mono text-fg-muted truncate"
                  >
                    {shortenPath(project.projectPath)}
                  </div>
                </div>
              </Tooltip>
            ) : (
              <Tooltip content={project.projectPath} side="bottom" maxWidthClass="max-w-sm">
                <div
                  data-testid="files-context-path"
                  className="text-[10.5px] font-mono text-fg-muted truncate"
                >
                  {shortenPath(project.projectPath)}
                </div>
              </Tooltip>
            )}

            <input
              type="text"
              placeholder={t("files.filterPlaceholder")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-full rounded-md bg-input border border-line px-2 py-1 text-xs text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
            />
          </div>

          {err && (
            <div
              role="alert"
              className="m-2 rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-2 text-[11px] text-warning font-mono"
            >
              {err}
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-y-auto py-1">
            {loadingDirs["."] && !treeMap["."] ? (
              <p className="px-3 py-2 text-xs text-fg-muted">
                {t("files.loadingProjectFiles")}
              </p>
            ) : (
              renderTree(".", 0)
            )}
          </div>
        </>
      )}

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
    </aside>
  );
}

export const RightFileTreeSidebar = React.memo(RightFileTreeSidebarInner);
