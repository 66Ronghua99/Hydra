export interface PathBreadcrumb {
  label: string;
  path: string;
}

const WIN_DRIVE_PREFIX_RE = /^([A-Za-z]):([\\/])(.*)$/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]*$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Returns true if `p` starts with a Windows drive prefix (`C:\...` or `C:/...`).
 */
export function isWindowsDrivePath(p: string): boolean {
  return WIN_DRIVE_PREFIX_RE.test(p.trim());
}

/**
 * Returns true if `p` is a Windows volume root such as `C:\`, `C:/`, or `C:`.
 */
export function isWindowsDriveRoot(p: string): boolean {
  return WIN_DRIVE_ROOT_RE.test(p.trim());
}

/**
 * Returns true if `rawPath` is a valid Unix (`/foo`) or Windows local drive (`C:\foo`, `C:/foo`)
 * absolute path. Rejects empty strings, control chars, relative paths, and UNC/namespace paths
 * (`\\host\share`, `//host/share`, `\/...`, `/\...`, `\??\...`).
 */
export function isAbsolutePath(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\/") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("\\??\\") ||
    trimmed.startsWith("/??/")
  ) {
    return false;
  }
  if (WIN_DRIVE_PREFIX_RE.test(trimmed)) {
    return true;
  }
  return trimmed.startsWith("/");
}

/**
 * Normalizes trailing slashes/backslashes while preserving Unix `/` and Windows drive roots `C:\`.
 */
export function normalizeDirPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const winMatch = trimmed.match(WIN_DRIVE_PREFIX_RE);
  if (winMatch) {
    const drive = winMatch[1]!;
    const rest = winMatch[3]!.replace(/\//g, "\\").replace(/\\+$/, "");
    if (!rest) return `${drive}:\\`;
    const segments = rest.split("\\").filter(Boolean);
    return segments.length === 0 ? `${drive}:\\` : `${drive}:\\${segments.join("\\")}`;
  }
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || (trimmed.startsWith("/") ? "/" : "");
}

/**
 * Splits a Unix or Windows path into non-empty path segments (excluding the root slash or drive prefix).
 */
export function splitPathSegments(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const winMatch = trimmed.match(WIN_DRIVE_PREFIX_RE);
  const body = winMatch ? winMatch[3]! : trimmed;
  return body.split(/[/\\]+/).filter(Boolean);
}

/**
 * Extracts the final path component for both Unix (`/a/b/c` -> `c`) and Windows (`C:\a\b\c` -> `c`).
 * Preserves `/` and `C:\` for root paths.
 */
export function pathBaseName(rawPath: string, fallback = ""): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return fallback;
  const winMatch = trimmed.match(WIN_DRIVE_PREFIX_RE);
  if (winMatch) {
    const drive = winMatch[1]!;
    const segments = winMatch[3]!.split(/[/\\]+/).filter(Boolean);
    if (segments.length === 0) return `${drive}:\\`;
    return segments[segments.length - 1]!;
  }
  const cleaned = trimmed.replace(/[/\\]+$/, "");
  if (!cleaned) return trimmed.startsWith("/") ? "/" : fallback;
  const segments = cleaned.split(/[/\\]+/).filter(Boolean);
  return segments[segments.length - 1] || fallback;
}

/**
 * Computes the parent directory for both Unix and Windows paths.
 * Never returns `"/"` for a Windows drive path (`C:\Users` -> `C:\`, `C:\` -> `C:\`).
 */
export function pathParentDir(rawPath: string): string {
  const norm = normalizeDirPath(rawPath);
  if (!norm) return "";
  const winMatch = norm.match(WIN_DRIVE_PREFIX_RE);
  if (winMatch) {
    const drive = winMatch[1]!;
    const segments = winMatch[3]!.split("\\").filter(Boolean);
    if (segments.length <= 1) return `${drive}:\\`;
    return `${drive}:\\${segments.slice(0, -1).join("\\")}`;
  }
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  return norm.slice(0, idx);
}

/**
 * Builds interactive directory breadcrumbs for Unix (`/a/b`) and Windows (`C:\a\b`).
 * Windows paths start at `{ label: "C:\\", path: "C:\\" }` and NEVER prepend `"/"`.
 */
export function buildPathBreadcrumbs(fullPath: string): PathBreadcrumb[] {
  const cleaned = fullPath.trim();
  if (!cleaned) return [];
  const winMatch = cleaned.match(WIN_DRIVE_PREFIX_RE);
  if (winMatch) {
    const driveRoot = `${winMatch[1]!}:\\`;
    const parts = winMatch[3]!.split(/[/\\]+/).filter(Boolean);
    const crumbs: PathBreadcrumb[] = [{ label: driveRoot, path: driveRoot }];
    let acc = driveRoot;
    for (const part of parts) {
      acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  if (cleaned === "/") {
    return [{ label: "/", path: "/" }];
  }
  const parts = cleaned.split("/").filter(Boolean);
  const crumbs: PathBreadcrumb[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc += `/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

/**
 * Checks whether `candidatePath` equals or is a descendant of `rawRoot`.
 * Handles Windows `\`/`/` separator equivalence and case-insensitive drive/folder matching.
 */
export function isPathWithinRoot(candidatePath: string, rawRoot: string): boolean {
  const p = normalizeDirPath(candidatePath);
  const root = normalizeDirPath(rawRoot);
  if (!p || !root) return false;

  const pWin = isWindowsDrivePath(p);
  const rWin = isWindowsDrivePath(root);
  if (pWin || rWin) {
    if (!pWin || !rWin) return false;
    const pLower = p.toLowerCase();
    const rLower = root.toLowerCase();
    if (pLower === rLower) return true;
    const prefix = rLower.endsWith("\\") ? rLower : `${rLower}\\`;
    return pLower.startsWith(prefix);
  }

  if (root === "/") {
    return p.startsWith("/");
  }
  return p === root || p.startsWith(`${root}/`);
}

export function isPathWithinAnyRoot(candidatePath: string, roots: ReadonlyArray<string>): boolean {
  if (!candidatePath || roots.length === 0) return false;
  return roots.some((root) => isPathWithinRoot(candidatePath, root));
}

/**
 * Replaces the user's home directory prefix with `~` on macOS, Linux, and Windows.
 */
export function shortenHomePath(fullPath: string): string {
  if (!fullPath) return "";
  const unixMatch = fullPath.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (unixMatch) {
    return `~${unixMatch[1] || ""}`;
  }
  const winMatch = fullPath.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+([\\/].*)?$/i);
  if (winMatch) {
    return `~${winMatch[1] || ""}`;
  }
  return fullPath;
}

/**
 * Shortens long Unix or Windows paths to `…/<parent>/<leaf>` for compact display.
 */
export function shortenPathTail(fullPath: string): string {
  const norm = normalizeDirPath(fullPath);
  if (!norm) return "/";
  const isWin = isWindowsDrivePath(norm);
  const parts = splitPathSegments(norm);
  if (parts.length <= 2) return norm;
  const sep = isWin ? "\\" : "/";
  return `…${sep}${parts[parts.length - 2]}${sep}${parts[parts.length - 1]}`;
}
