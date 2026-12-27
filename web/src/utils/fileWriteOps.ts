import type { FileContentResponse, MachineInfo } from "@hydra/protocol";
import { buildFileTargetKey } from "./mediaPreview.js";
import { runtimeMemoryCache } from "../cache/memoryCache.js";

export type FileWriteDisabledReason =
  | "offline"
  | "readonly_machine"
  | "readonly_mount"
  | "truncated"
  | "binary"
  | "unavailable";

export interface FileWriteGate {
  canTreeMutate: boolean;
  canEditFile: boolean;
  treeReason?: FileWriteDisabledReason;
  editReason?: FileWriteDisabledReason;
}

export function resolveFileWriteGate(opts: {
  machine?: Pick<MachineInfo, "online" | "mode"> | null;
  mountAccess?: "rw" | "ro";
  file?: FileContentResponse | null;
  isBinaryMedia?: boolean;
  isUnsupportedBinary?: boolean;
  hasVault?: boolean;
}): FileWriteGate {
  if (!opts.hasVault) {
    return {
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "unavailable",
      editReason: "unavailable",
    };
  }
  if (opts.machine && !opts.machine.online) {
    return {
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "offline",
      editReason: "offline",
    };
  }
  if (opts.machine && opts.machine.mode === "readonly") {
    return {
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "readonly_machine",
      editReason: "readonly_machine",
    };
  }
  if (opts.mountAccess === "ro") {
    return {
      canTreeMutate: false,
      canEditFile: false,
      treeReason: "readonly_mount",
      editReason: "readonly_mount",
    };
  }
  if (!opts.file) {
    return {
      canTreeMutate: true,
      canEditFile: false,
      editReason: "unavailable",
    };
  }
  if (opts.file.truncated) {
    return {
      canTreeMutate: true,
      canEditFile: false,
      editReason: "truncated",
    };
  }
  if (
    opts.isBinaryMedia ||
    opts.isUnsupportedBinary ||
    opts.file.encoding === "base64" ||
    opts.file.encoding === "raw"
  ) {
    return {
      canTreeMutate: true,
      canEditFile: false,
      editReason: "binary",
    };
  }
  return {
    canTreeMutate: true,
    canEditFile: true,
  };
}

export function parseConflictCurrentSHA256(message: string | undefined): string | null {
  if (!message) return null;
  const match = message.match(/current_sha256=([0-9a-fA-F]{64})/);
  return match ? match[1].toLowerCase() : null;
}

export function isNonEmptyDirDeleteError(err: { code?: string; message?: string } | undefined): boolean {
  if (!err) return false;
  if (err.code === "ERR_CONFLICT") return true;
  return err.code === "ERR_BAD_REQUEST" && /not empty/i.test(err.message ?? "");
}

export function normalizeClientRelPath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  const segments = cleaned.split("/").filter((s) => s !== "" && s !== ".");
  return segments.join("/");
}

export function joinRelPath(parentDir: string, name: string): string {
  const cleanName = normalizeClientRelPath(name);
  if (!cleanName) return "";
  const cleanParent = parentDir === "." ? "" : normalizeClientRelPath(parentDir);
  return cleanParent ? `${cleanParent}/${cleanName}` : cleanName;
}

export function parentRelDir(relPath: string): string {
  const clean = normalizeClientRelPath(relPath);
  const idx = clean.lastIndexOf("/");
  return idx <= 0 ? "." : clean.slice(0, idx);
}

export function evictCachedFileAndDescendants(
  machineId: string,
  projectPath: string,
  relPath: string
): void {
  const exactKey = buildFileTargetKey(machineId, projectPath, relPath);
  runtimeMemoryCache.evictFile(exactKey);
  if (typeof runtimeMemoryCache.evictFilesByPrefix === "function") {
    const clean = normalizeClientRelPath(relPath);
    if (clean) {
      const dirPrefix = buildFileTargetKey(machineId, projectPath, `${clean}/`);
      runtimeMemoryCache.evictFilesByPrefix(dirPrefix);
    }
  }
}
