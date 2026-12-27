import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionFileCreate,
  ActionFileDelete,
  ActionFileMkdir,
  ActionFileRename,
  ActionFileTree,
  type FileCreateRequest,
  type FileDeleteRequest,
  type FileMkdirRequest,
  type FileRenameRequest,
  type FileTreeEntry,
  type HydraClient,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { FileTreeDialogState } from "../components/FileTreeActionDialogs.js";
import {
  evictCachedFileAndDescendants,
  isNonEmptyDirDeleteError,
  joinRelPath,
  normalizeClientRelPath,
  parentRelDir,
} from "../utils/fileWriteOps.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

interface UseFileTreeCrudOptions {
  client: HydraClient;
  vault?: VaultKeyManager;
  machineId: string;
  projectPath: string;
  workroomId?: string;
  loadErrorKey?: MessageKey;
  onRequestUnlock?: () => void;
  onFileCreated?: (targetPath: string) => void;
  onPathRenamed?: (fromPath: string, toPath: string) => void;
  onPathDeleted?: (targetPath: string) => void;
}

export function useFileTreeCrud({
  client,
  vault,
  machineId,
  projectPath,
  workroomId,
  loadErrorKey = "files.loadTreeFailed",
  onRequestUnlock,
  onFileCreated,
  onPathRenamed,
  onPathDeleted,
}: UseFileTreeCrudOptions) {
  const { t } = useTranslation();
  const [treeMap, setTreeMap] = useState<Record<string, FileTreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ ".": true });
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState("");
  const [treeErr, setTreeErr] = useState("");
  const [dialog, setDialog] = useState<FileTreeDialogState | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogErr, setDialogErr] = useState("");

  const dirEpochRef = useRef(0);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      dirEpochRef.current += 1;
    };
  }, []);

  const loadDir = useCallback(
    async (relDir: string) => {
      if (!machineId || !projectPath) return;
      const epoch = dirEpochRef.current;
      setLoadingDirs((prev) => ({ ...prev, [relDir]: true }));
      setTreeErr("");
      try {
        const resp = await client.rpc<{ entries: FileTreeEntry[] }>(machineId, ActionFileTree, {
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
        setTreeErr(err instanceof Error ? err.message : t(loadErrorKey));
      } finally {
        if (!unmountedRef.current && epoch === dirEpochRef.current) {
          setLoadingDirs((prev) => ({ ...prev, [relDir]: false }));
        }
      }
    },
    [client, machineId, projectPath, loadErrorKey, t]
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
    dirEpochRef.current += 1;
    setTreeMap({});
    setExpanded({ ".": true });
    setLoadingDirs({});
    setFilter("");
    setTreeErr("");
    setDialog(null);
    setDialogErr("");
    if (machineId && projectPath) {
      void loadDir(".");
    }
  }, [machineId, projectPath, loadDir]);

  const toggleDir = useCallback(
    (path: string) => {
      setExpanded((prev) => {
        const next = !prev[path];
        if (next && !treeMap[path]) {
          void loadDir(path);
        }
        return { ...prev, [path]: next };
      });
    },
    [treeMap, loadDir]
  );

  const openDialog = useCallback((next: FileTreeDialogState) => {
    setDialogErr("");
    setDialog(next);
  }, []);

  const closeDialog = useCallback(() => {
    setDialog(null);
    setDialogErr("");
  }, []);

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
          ...(workroomId ? { workroom_id: workroomId } : {}),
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
        onFileCreated?.(targetPath);
      } catch (err) {
        setDialogErr(err instanceof Error ? err.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, workroomId, ensureUnlocked, client, refreshDirs, onFileCreated, t]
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
          ...(workroomId ? { workroom_id: workroomId } : {}),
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
      } catch (err) {
        setDialogErr(err instanceof Error ? err.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, workroomId, ensureUnlocked, client, refreshDirs, t]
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
        await refreshDirs([".", parentRelDir(fromPath), parentRelDir(toPath)]);
        onPathRenamed?.(fromPath, toPath);
      } catch (err) {
        setDialogErr(err instanceof Error ? err.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, workroomId, ensureUnlocked, client, refreshDirs, onPathRenamed, t]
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
          ...(workroomId ? { workroom_id: workroomId } : {}),
        };
        const env = await vault.signWriteEnvelope(machineId, ActionFileDelete, payload);
        const resp = await client.deleteFile(machineId, env);
        if (resp.error) {
          if (
            isNonEmptyDirDeleteError(resp.error) &&
            !recursive &&
            dialog?.kind === "delete" &&
            dialog.isDir
          ) {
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
        onPathDeleted?.(targetPath);
      } catch (err) {
        setDialogErr(err instanceof Error ? err.message : t("files.crud.actionFailed"));
      } finally {
        setDialogBusy(false);
      }
    },
    [vault, machineId, projectPath, workroomId, ensureUnlocked, client, dialog, refreshDirs, onPathDeleted, t]
  );

  return {
    treeMap,
    expanded,
    loadingDirs,
    filter,
    setFilter,
    treeErr,
    dialog,
    dialogBusy,
    dialogErr,
    openDialog,
    closeDialog,
    loadDir,
    refreshDirs,
    toggleDir,
    handleSubmitNewFile,
    handleSubmitNewFolder,
    handleSubmitRename,
    handleSubmitDelete,
  };
}
