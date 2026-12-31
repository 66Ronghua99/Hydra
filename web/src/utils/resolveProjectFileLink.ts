import {
  ActionFileSearch,
  extractMessageFileReferences,
  isAbsoluteFilePath,
  isHomeRelativeFilePath,
  type FileSearchResponse,
  type HydraClient,
  type ParsedFileLink,
} from "@hydra/protocol";
import { pathBaseName } from "./pathUtils.js";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_ROOT_RE = /^[a-zA-Z]:[\\/]?$/;

/** Sentinel `projectName` used on file tabs opened from outside any mounted project root. */
export const EXTERNAL_FILE_PROJECT_MARKER = "__hydra_external__";

const SAFE_ENV_TEMPLATE_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.schema",
]);

const SECRET_BASENAME_RES: ReadonlyArray<RegExp> = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|p8|jks|kdbx|tfvars)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\..+)?$/i,
  /^\.(npmrc|netrc|pgpass|my\.cnf|pypirc|git-credentials|vault-token|claude\.json|zsh_history|bash_history|sh_history)$/i,
  /^credentials(\.(json|toml|yaml|yml))?$/i,
  /credentials.*\.json$/i,
  /^config\.local\.yaml$/i,
  /^kubeconfig/i,
  /^terraform\.tfstate/i,
  /^ntuser\.dat/i,
];

const SECRET_SUBPATH_RES: ReadonlyArray<RegExp> = [
  /(^|\/)\.git\/config$/i,
];

const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".hydra",
  ".actrl",
  ".docker",
  ".azure",
  ".claude",
  ".codex",
  ".gemini",
  ".omp",
  ".kimi-code",
  ".qwen",
]);

export interface SplitExternalFileTarget {
  projectPath: string;
  filePath: string;
  fullPath: string;
  projectName: string;
  isHomeRelative: boolean;
}

/**
 * Splits an external absolute (`/abs/dir/file.md`, `C:\dir\file.md`) or home-relative
 * (`~/.gemini/plan.md`, `~/notes.md`) path into its real parent directory (`projectPath`)
 * and filename (`filePath`) so it is never crammed under the active session's project root.
 * Returns null for invalid paths, traversal segments, or bare filesystem roots (`/` / `C:\`).
 */
export function splitExternalFileTarget(rawPath: string): SplitExternalFileTarget | null {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || TRAVERSAL_RE.test(trimmed)) {
    return null;
  }

  if (isHomeRelativeFilePath(trimmed)) {
    const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
    const lastSep = normalized.lastIndexOf("/");
    if (lastSep < 1) return null;
    const dir = normalized.slice(0, lastSep);
    const base = normalized.slice(lastSep + 1);
    if (!dir || !base || base === "." || base === "..") return null;
    return {
      projectPath: dir,
      filePath: base,
      fullPath: normalized,
      projectName: dir === "~" ? "~" : pathBaseName(dir, dir) || dir,
      isHomeRelative: true,
    };
  }

  if (!isAbsoluteFilePath(trimmed)) {
    return null;
  }

  const winStyle = trimmed.includes("\\") && !trimmed.includes("/");
  const cleaned = trimmed.replace(/[\\/]+$/, "");
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  if (lastSep < 0) return null;
  const base = cleaned.slice(lastSep + 1);
  if (!base || base === "." || base === "..") return null;
  const dirPart = lastSep === 0 ? "/" : cleaned.slice(0, lastSep);
  const dir = /^[a-zA-Z]:$/.test(dirPart)
    ? (winStyle ? `${dirPart}\\` : `${dirPart}/`)
    : dirPart;
  if (!dir || dir === "/" || WINDOWS_ROOT_RE.test(dir)) {
    return null;
  }
  return {
    projectPath: dir,
    filePath: base,
    fullPath: cleaned,
    projectName: pathBaseName(dir, dir) || dir,
    isHomeRelative: false,
  };
}

/**
 * Formats the full display path for a file given its parent root (`projectPath`) and `filePath`.
 */
export function joinDisplayFilePath(projectPath: string, filePath: string): string {
  const cleanFile = filePath.trim();
  if (!cleanFile) return projectPath.trim();
  if (isAbsoluteFilePath(cleanFile) || isHomeRelativeFilePath(cleanFile)) {
    return cleanFile;
  }
  const cleanRoot = projectPath.trim();
  if (!cleanRoot) return cleanFile;
  const sep = cleanRoot.includes("\\") && !cleanRoot.includes("/") ? "\\" : "/";
  const trimmedRoot = cleanRoot.replace(/[\\/]+$/, "");
  const trimmedFile = cleanFile.replace(/^[\\/]+/, "");
  if (!trimmedRoot) return `${sep}${trimmedFile}`;
  return `${trimmedRoot}${sep}${trimmedFile}`;
}

export const FILE_LINK_SEARCH_LIMIT = 50;

export interface SearchableFileRoot {
  projectPath: string;
  projectName: string;
  workspaceId?: string;
  isPrimary?: boolean;
  /** Optional un-worktreed workspace path for matching context hints. */
  rawPath?: string;
  /** Optional extra query string to search within this root (e.g. after stripping a workspace alias prefix). */
  extraQuery?: string;
}

export interface FileLinkCandidate {
  projectPath: string;
  projectName: string;
  filePath: string;
  workspaceId?: string;
  isPrimary?: boolean;
  size?: number;
  matchedContextHint?: boolean;
}

export type ResolvedFileLinkOutcome =
  | {
      kind: "open";
      candidate: FileLinkCandidate;
      link: ParsedFileLink;
    }
  | {
      kind: "ambiguous";
      requestedPath: string;
      link: ParsedFileLink;
      candidates: FileLinkCandidate[];
    }
  | {
      kind: "not_found";
      requestedPath: string;
      link: ParsedFileLink;
    };

export function normalizeRelativeQueryPath(rawPath: string): string | null {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || TRAVERSAL_RE.test(trimmed)) {
    return null;
  }
  const slash = trimmed.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!slash || slash === "." || TRAVERSAL_RE.test(slash)) {
    return null;
  }
  return slash;
}

/**
 * Conservative client-side hint for paths that match backend built-in secret
 * denylists (such as `.env`, `*.key`, `*.pem`, `id_rsa*`). Used strictly to
 * decide whether a 0-hit `file_search` should still pass the direct root path
 * to backend `file_read` so `ERR_PATH_FORBIDDEN` surfaces without leaking
 * whether a secret exists in any subdirectory.
 */
export function isLikelySecretRelativePath(relPath: string): boolean {
  const norm = normalizeRelativeQueryPath(relPath);
  if (!norm) return false;
  if (SECRET_SUBPATH_RES.some((re) => re.test(norm))) {
    return true;
  }
  const segments = norm.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const lowerSeg = seg.toLowerCase();
    if (SECRET_DIR_SEGMENTS.has(lowerSeg)) {
      return true;
    }
    if (i === segments.length - 1) {
      if (SAFE_ENV_TEMPLATE_BASENAMES.has(lowerSeg)) {
        return false;
      }
      if (SECRET_BASENAME_RES.some((re) => re.test(seg))) {
        return true;
      }
    }
  }
  return false;
}

export function matchesRelativePathSuffix(
  entryRelPath: string,
  queryRelPath: string,
  caseInsensitive = false
): boolean {
  const normEntry = normalizeRelativeQueryPath(entryRelPath);
  const normQuery = normalizeRelativeQueryPath(queryRelPath);
  if (!normEntry || !normQuery) return false;
  const e = caseInsensitive ? normEntry.toLowerCase() : normEntry;
  const q = caseInsensitive ? normQuery.toLowerCase() : normQuery;
  return e === q || e.endsWith(`/${q}`);
}

function normalizeRootKey(p: string): string {
  const s = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return WINDOWS_DRIVE_RE.test(s) ? s.toLowerCase() : s;
}

function isWindowsRootPath(p: string): boolean {
  return WINDOWS_DRIVE_RE.test(p.trim());
}

/**
 * Extracts more-specific (multi-segment) file paths mentioned in recent messages
 * so that when a bare filename like `script-v1.md` matches multiple files on disk,
 * candidates previously mentioned by full path can be boosted and labeled.
 */
export function extractContextHintPaths(
  markdowns: ReadonlyArray<string>,
  primaryPath: string,
  maxMessages = 20
): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];
  const slice = markdowns.length > maxMessages ? markdowns.slice(-maxMessages) : markdowns;
  for (let i = slice.length - 1; i >= 0; i--) {
    const md = slice[i];
    if (!md || !md.trim()) continue;
    const refs = extractMessageFileReferences(md, primaryPath, {
      allowRelative: true,
      maxRefs: 32,
    });
    for (const ref of refs) {
      const p = ref.link.path.trim().replace(/\\/g, "/");
      if (!p || !p.includes("/")) continue;
      const key = p.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push(p);
    }
  }
  return hints;
}

function candidateMatchesContextHints(
  candidate: FileLinkCandidate,
  root: SearchableFileRoot,
  hints: ReadonlyArray<string>
): boolean {
  if (hints.length === 0) return false;
  const relLower = candidate.filePath.replace(/\\/g, "/").toLowerCase();
  const rootSlash = root.projectPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const rawSlash = root.rawPath
    ? root.rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    : "";
  const fullEffective = rootSlash ? `${rootSlash}/${relLower}` : relLower;
  const fullRaw = rawSlash ? `${rawSlash}/${relLower}` : "";

  for (const hint of hints) {
    const h = hint.replace(/\\/g, "/").replace(/^(\.\/)+/, "").toLowerCase();
    if (!h) continue;
    if (h === relLower || h === fullEffective || (fullRaw && h === fullRaw)) {
      return true;
    }
    // Also match when hint has a workspace alias prefix like "docs/ep01/script-v1.md"
    if (h.endsWith(`/${relLower}`) && relLower.includes("/")) {
      return true;
    }
  }
  return false;
}

export interface ResolveProjectFileLinkParams {
  client: Pick<HydraClient, "rpc">;
  machineId: string;
  link: ParsedFileLink;
  roots: ReadonlyArray<SearchableFileRoot>;
  /** Direct fallback candidate to use if search is unavailable, truncated, or checking a secret filename. */
  directFallback?: FileLinkCandidate;
  /** Optional more-specific file paths mentioned in current/recent messages for candidate boosting. */
  contextHintPaths?: ReadonlyArray<string>;
}

/**
 * Resolves a relative or bare-filename file reference across one or more mounted
 * project roots using the read-only `file_search` RPC (strictly respecting backend
 * secret/symlink policies).
 *
 * - 1 exact/suffix match -> `{ kind: "open" }` with the real resolved `projectPath + filePath`.
 * - >1 matches -> `{ kind: "ambiguous" }` sorted by context-hint, workspace priority, exactness, and path length.
 * - 0 matches -> falls back to `directFallback` only when search failed/truncated or target looks like a secret
 *   (so backend `ERR_PATH_FORBIDDEN` surfaces without leaking subdir secrets); otherwise `{ kind: "not_found" }`.
 */
export async function resolveProjectFileLink({
  client,
  machineId,
  link,
  roots,
  directFallback,
  contextHintPaths = [],
}: ResolveProjectFileLinkParams): Promise<ResolvedFileLinkOutcome> {
  const cleanedQuery = normalizeRelativeQueryPath(link.path);
  if (!cleanedQuery) {
    return { kind: "not_found", requestedPath: link.path, link };
  }

  // Deduplicate roots while preserving priority order (preferred -> primary -> secondary).
  const dedupedRoots: SearchableFileRoot[] = [];
  const seenRootKeys = new Set<string>();
  for (const root of roots) {
    const key = normalizeRootKey(root.projectPath);
    if (!key || seenRootKeys.has(key)) continue;
    seenRootKeys.add(key);
    dedupedRoots.push(root);
  }

  if (dedupedRoots.length === 0) {
    return { kind: "not_found", requestedPath: link.path, link };
  }

  if (typeof client?.rpc !== "function") {
    if (directFallback) {
      return {
        kind: "open",
        candidate: directFallback,
        link: { ...link, path: directFallback.filePath },
      };
    }
    return { kind: "not_found", requestedPath: link.path, link };
  }

  interface SearchTask {
    rootIndex: number;
    root: SearchableFileRoot;
    query: string;
  }

  const tasks: SearchTask[] = [];
  for (let i = 0; i < dedupedRoots.length; i++) {
    const root = dedupedRoots[i]!;
    const queries = new Set<string>([cleanedQuery]);
    if (root.extraQuery) {
      const extraNorm = normalizeRelativeQueryPath(root.extraQuery);
      if (extraNorm) queries.add(extraNorm);
    }
    for (const q of queries) {
      tasks.push({ rootIndex: i, root, query: q });
    }
  }

  let anyRpcFailedOrUnsupported = false;
  let anyTruncated = false;

  const taskResults = await Promise.all(
    tasks.map(async (task) => {
      try {
        const resp = await client.rpc<FileSearchResponse>(machineId, ActionFileSearch, {
          project_path: task.root.projectPath,
          query: task.query,
          limit: FILE_LINK_SEARCH_LIMIT,
        });
        if (resp.error || !resp.payload || !Array.isArray(resp.payload.entries)) {
          anyRpcFailedOrUnsupported = true;
          return { task, entries: [] as FileSearchResponse["entries"] };
        }
        if (resp.payload.truncated) {
          anyTruncated = true;
        }
        return { task, entries: resp.payload.entries };
      } catch {
        anyRpcFailedOrUnsupported = true;
        return { task, entries: [] as FileSearchResponse["entries"] };
      }
    })
  );

  interface ScoredCandidate {
    candidate: FileLinkCandidate;
    rootIndex: number;
    exactCase: boolean;
    exactPath: boolean;
  }

  const byKey = new Map<string, ScoredCandidate>();

  for (const { task, entries } of taskResults) {
    const rootKey = normalizeRootKey(task.root.projectPath);
    const winRoot = isWindowsRootPath(task.root.projectPath);

    for (const entry of entries) {
      if (entry.is_dir) continue;
      const entryRel = normalizeRelativeQueryPath(entry.path);
      if (!entryRel) continue;

      const exactCaseMatch = matchesRelativePathSuffix(entryRel, task.query, false);
      const ciMatch = exactCaseMatch || matchesRelativePathSuffix(entryRel, task.query, true);
      if (!ciMatch) continue;

      const dedupeKey = `${rootKey}::${winRoot ? entryRel.toLowerCase() : entryRel}`;
      const exactPath =
        (winRoot ? entryRel.toLowerCase() : entryRel) ===
        (winRoot ? task.query.toLowerCase() : task.query);

      const candidate: FileLinkCandidate = {
        projectPath: task.root.projectPath,
        projectName: task.root.projectName,
        filePath: entryRel,
        workspaceId: task.root.workspaceId,
        isPrimary: task.root.isPrimary,
        size: entry.size,
      };
      candidate.matchedContextHint = candidateMatchesContextHints(
        candidate,
        task.root,
        contextHintPaths
      );

      const prev = byKey.get(dedupeKey);
      if (
        !prev ||
        (exactCaseMatch && !prev.exactCase) ||
        (exactPath && !prev.exactPath) ||
        task.rootIndex < prev.rootIndex
      ) {
        byKey.set(dedupeKey, {
          candidate,
          rootIndex: task.rootIndex,
          exactCase: exactCaseMatch,
          exactPath,
        });
      }
    }
  }

  let scored = Array.from(byKey.values());
  // Prefer exact-case matches when at least one exists on case-sensitive paths.
  const exactCaseOnly = scored.filter((s) => s.exactCase);
  if (exactCaseOnly.length > 0 && exactCaseOnly.length < scored.length) {
    scored = exactCaseOnly;
  }

  scored.sort((a, b) => {
    const hintDiff =
      Number(Boolean(b.candidate.matchedContextHint)) -
      Number(Boolean(a.candidate.matchedContextHint));
    if (hintDiff !== 0) return hintDiff;

    if (a.rootIndex !== b.rootIndex) return a.rootIndex - b.rootIndex;

    const exactDiff = Number(b.exactPath) - Number(a.exactPath);
    if (exactDiff !== 0) return exactDiff;

    if (a.candidate.filePath.length !== b.candidate.filePath.length) {
      return a.candidate.filePath.length - b.candidate.filePath.length;
    }

    const la = a.candidate.filePath.toLowerCase();
    const lb = b.candidate.filePath.toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
    return a.candidate.filePath < b.candidate.filePath ? -1 : 1;
  });

  if (scored.length === 1) {
    const only = scored[0]!.candidate;
    return {
      kind: "open",
      candidate: only,
      link: { ...link, path: only.filePath },
    };
  }

  if (scored.length > 1) {
    return {
      kind: "ambiguous",
      requestedPath: link.path,
      link,
      candidates: scored.map((s) => s.candidate),
    };
  }

  // Zero matches: fall back to direct opening only when search could not definitively
  // prove absence (RPC failure/unsupported, truncated scan, or secret filename so backend
  // returns ERR_PATH_FORBIDDEN without disclosing subdirectory secrets).
  if (
    directFallback &&
    (anyRpcFailedOrUnsupported || anyTruncated || isLikelySecretRelativePath(cleanedQuery))
  ) {
    return {
      kind: "open",
      candidate: directFallback,
      link: { ...link, path: directFallback.filePath },
    };
  }

  return {
    kind: "not_found",
    requestedPath: link.path,
    link,
  };
}
