import {
  isAbsoluteFilePath,
  isHomeRelativeFilePath,
  type ParsedFileLink,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import {
  getWorkroomPrimaryWorkspace,
  resolveEffectiveWorkspacePath,
} from "../../lib/workroomState.js";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import {
  splitExternalFileTarget,
  type SearchableFileRoot,
} from "../../utils/resolveProjectFileLink.js";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_ROOT_RE = /^[a-zA-Z]:[\\/]?$/;

export type ResolvedWorkroomFileTarget =
  | {
      ok: true;
      projectPath: string;
      filePath: string;
      projectName: string;
      workspaceId?: string;
      source: "workspace" | "absolute";
    }
  | {
      ok: false;
      reason: "no_workspace" | "filesystem_root" | "invalid_path";
    };

function toSlash(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isWindowsPath(p: string): boolean {
  return WINDOWS_DRIVE_RE.test(p.trim());
}

function splitAbsolutePath(absPath: string): { dir: string; base: string } {
  const winStyle = absPath.includes("\\") && !absPath.includes("/");
  const cleaned = absPath.trim().replace(/[\\/]+$/, "");
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (lastSep < 0) {
    return { dir: "", base: cleaned };
  }
  const base = cleaned.slice(lastSep + 1);
  if (lastSep === 0) {
    return { dir: "/", base };
  }
  const dirPart = cleaned.slice(0, lastSep);
  if (/^[a-zA-Z]:$/.test(dirPart)) {
    return { dir: winStyle ? `${dirPart}\\` : `${dirPart}/`, base };
  }
  return { dir: dirPart, base };
}

function isFilesystemRootDir(dir: string): boolean {
  const trimmed = dir.trim();
  if (!trimmed || trimmed === "/") return true;
  if (WINDOWS_ROOT_RE.test(trimmed)) return true;
  return false;
}

function workspaceDisplayName(ws: WorkroomWorkspaceMount, effectivePath: string): string {
  return ws.label?.trim() || pathBaseName(effectivePath, effectivePath) || effectivePath;
}

function stripPrefixRelative(absPath: string, rootPath: string): string | null {
  const absSlash = toSlash(absPath);
  const rootSlash = toSlash(rootPath);
  if (!rootSlash) return null;
  const caseInsensitive = isWindowsPath(absSlash) || isWindowsPath(rootSlash);
  const cmpAbs = caseInsensitive ? absSlash.toLowerCase() : absSlash;
  const cmpRoot = caseInsensitive ? rootSlash.toLowerCase() : rootSlash;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  if (!cmpAbs.startsWith(prefix)) return null;
  const rel = absSlash.slice(prefix.length).replace(/^\/+/, "");
  return rel || null;
}

/**
 * Resolves a clicked file reference from a Workroom Feed message against the
 * room's mounted workspaces (longest-prefix match for absolute paths, git
 * worktree effectivePath awareness, multi-workspace selector / prefix routing,
 * and unmounted absolute path dirname/basename splitting for backend guard verification).
 */
export function resolveWorkroomFileTarget(
  link: ParsedFileLink,
  workroom: Pick<WorkroomSummary, "title" | "workspaces">,
  preferredWorkspaceId?: string
): ResolvedWorkroomFileTarget {
  const rawPath = link.path?.trim() ?? "";
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath) || TRAVERSAL_RE.test(rawPath)) {
    return { ok: false, reason: "invalid_path" };
  }

  const workspaces = workroom.workspaces ?? [];

  // 1. Home-relative (`~/...`) external path resolution
  if (isHomeRelativeFilePath(rawPath)) {
    const split = splitExternalFileTarget(rawPath);
    if (!split) {
      return { ok: false, reason: "invalid_path" };
    }
    return {
      ok: true,
      projectPath: split.projectPath,
      filePath: split.filePath,
      projectName: split.projectName,
      source: "absolute",
    };
  }

  // 2. Absolute path resolution
  if (isAbsoluteFilePath(rawPath)) {
    interface CandidateRoot {
      root: string;
      effectivePath: string;
      ws: WorkroomWorkspaceMount;
    }
    const candidates: CandidateRoot[] = [];
    for (const ws of workspaces) {
      const effectivePath = normalizeDirPath(resolveEffectiveWorkspacePath(ws));
      const origPath = normalizeDirPath(ws.path);
      if (effectivePath) {
        candidates.push({ root: effectivePath, effectivePath, ws });
      }
      // Preserve explicit absolute paths pointing to the original repository instead of
      // silently rewriting them into the isolated git worktree path.
      if (origPath && origPath !== effectivePath) {
        candidates.push({
          root: origPath,
          effectivePath: origPath,
          ws,
        });
      }
    }
    // Longest prefix wins
    candidates.sort((a, b) => toSlash(b.root).length - toSlash(a.root).length);

    for (const c of candidates) {
      const rel = stripPrefixRelative(rawPath, c.root);
      if (rel) {
        return {
          ok: true,
          projectPath: c.effectivePath,
          filePath: rel,
          projectName: workspaceDisplayName(c.ws, c.effectivePath),
          workspaceId: c.ws.id,
          source: "workspace",
        };
      }
    }

    // Unmounted absolute path (including 0-workspace rooms): split dirname + basename
    const { dir, base } = splitAbsolutePath(rawPath);
    if (!base) {
      return { ok: false, reason: "invalid_path" };
    }
    if (isFilesystemRootDir(dir)) {
      return { ok: false, reason: "filesystem_root" };
    }
    return {
      ok: true,
      projectPath: dir,
      filePath: base,
      projectName: pathBaseName(dir, dir) || dir,
      source: "absolute",
    };
  }

  // 2. Relative path resolution
  const cleanedRel = rawPath.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (!cleanedRel || TRAVERSAL_RE.test(cleanedRel)) {
    return { ok: false, reason: "invalid_path" };
  }

  if (workspaces.length === 0) {
    return { ok: false, reason: "no_workspace" };
  }

  // 2a. Explicit preferred workspace selection
  if (preferredWorkspaceId) {
    const preferred = workspaces.find((ws) => ws.id === preferredWorkspaceId);
    if (preferred) {
      const effectivePath = resolveEffectiveWorkspacePath(preferred);
      if (effectivePath) {
        return {
          ok: true,
          projectPath: effectivePath,
          filePath: cleanedRel,
          projectName: workspaceDisplayName(preferred, effectivePath),
          workspaceId: preferred.id,
          source: "workspace",
        };
      }
    }
  }

  const primary = getWorkroomPrimaryWorkspace(workroom as WorkroomSummary);

  // 2b. Multi-workspace prefix match against non-primary workspace id / label / basename
  if (workspaces.length > 1) {
    const slashIdx = cleanedRel.indexOf("/");
    if (slashIdx > 0) {
      const firstSeg = cleanedRel.slice(0, slashIdx).toLowerCase();
      const rest = cleanedRel.slice(slashIdx + 1);
      if (rest) {
        for (const ws of workspaces) {
          if (primary && ws.id === primary.id) continue;
          const effectivePath = resolveEffectiveWorkspacePath(ws);
          if (!effectivePath) continue;
          const aliases = new Set(
            [
              ws.id,
              ws.label,
              pathBaseName(effectivePath, ""),
              pathBaseName(ws.path, ""),
            ]
              .map((s) => (s ?? "").trim().toLowerCase())
              .filter(Boolean)
          );
          if (aliases.has(firstSeg)) {
            return {
              ok: true,
              projectPath: effectivePath,
              filePath: rest,
              projectName: workspaceDisplayName(ws, effectivePath),
              workspaceId: ws.id,
              source: "workspace",
            };
          }
        }
      }
    }
  }

  // 2c. Default to Primary Workspace
  if (!primary) {
    return { ok: false, reason: "no_workspace" };
  }
  const primaryPath = resolveEffectiveWorkspacePath(primary);
  if (!primaryPath) {
    return { ok: false, reason: "no_workspace" };
  }
  return {
    ok: true,
    projectPath: primaryPath,
    filePath: cleanedRel,
    projectName: workspaceDisplayName(primary, primaryPath),
    workspaceId: primary.id,
    source: "workspace",
  };
}

/**
 * Builds the priority-ordered list of searchable mounted workspace roots for
 * resolving a relative/bare file link across all workspaces in a Workroom.
 *
 * Priority order:
 *   1. Explicitly preferred workspace (from Referenced Files selector) or matched prefix workspace
 *   2. Primary workspace
 *   3. Remaining mounted workspaces
 */
export function buildWorkroomSearchableRoots(
  workroom: Pick<WorkroomSummary, "title" | "workspaces">,
  resolvedTarget: Extract<ResolvedWorkroomFileTarget, { ok: true }>,
  originalRelPath: string,
  preferredWorkspaceId?: string
): SearchableFileRoot[] {
  const workspaces = workroom.workspaces ?? [];
  if (workspaces.length === 0) return [];

  const primary = getWorkroomPrimaryWorkspace(workroom as WorkroomSummary);
  const ordered: WorkroomWorkspaceMount[] = [];
  const seenIds = new Set<string>();

  const pushMount = (ws: WorkroomWorkspaceMount | undefined | null) => {
    if (!ws || seenIds.has(ws.id)) return;
    seenIds.add(ws.id);
    ordered.push(ws);
  };

  if (preferredWorkspaceId) {
    pushMount(workspaces.find((ws) => ws.id === preferredWorkspaceId));
  }
  if (resolvedTarget.workspaceId) {
    pushMount(workspaces.find((ws) => ws.id === resolvedTarget.workspaceId));
  }
  pushMount(primary);
  for (const ws of workspaces) {
    pushMount(ws);
  }

  const cleanedOriginal = originalRelPath.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const roots: SearchableFileRoot[] = [];
  for (const ws of ordered) {
    const effectivePath = resolveEffectiveWorkspacePath(ws);
    if (!effectivePath) continue;
    const extraQuery =
      ws.id === resolvedTarget.workspaceId &&
      resolvedTarget.filePath &&
      resolvedTarget.filePath !== cleanedOriginal
        ? resolvedTarget.filePath
        : undefined;
    roots.push({
      projectPath: effectivePath,
      projectName: workspaceDisplayName(ws, effectivePath),
      workspaceId: ws.id,
      isPrimary: Boolean(primary && ws.id === primary.id),
      rawPath: ws.path,
      extraQuery,
    });
  }
  return roots;
}
