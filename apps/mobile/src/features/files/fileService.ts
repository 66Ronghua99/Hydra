import {
  ActionFileRead,
  ActionFileTree,
  ActionGitDiff,
  DirectPeerRPCError,
  ErrNotSupported,
  ErrUnsupportedMedia,
  encodeBase64,
  type FileContentResponse,
  type FileTreeEntry,
  type GitDiffResponse,
} from "@hydra/protocol/p2p";
import type { MobilePeerBridge } from "../peerBridge";

/**
 * Matches `AGENTS.md` read-only file viewer guard: 1 MiB text preview cap.
 */
export const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;

/**
 * Strict safe image MIME allowlist for mobile `HYB1` binary previews.
 * Non-allowlisted binary types (including SVG, PDF, archives, executables) are
 * never rendered inside `<Image>` and surface a clear read-only notice instead.
 */
export const MOBILE_PREVIEWABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);

export type MobileFileViewResult =
  | {
      kind: "text";
      path: string;
      content: string;
      size: number;
      truncated: boolean;
      lineCount: number;
      mimeType: string;
    }
  | {
      kind: "image";
      path: string;
      mimeType: string;
      size: number;
      dataUri: string;
      etag: string;
    }
  | {
      kind: "unsupported_binary";
      path: string;
      mimeType: string;
      size: number;
      reason: string;
    };

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context";

export interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedDiffFile {
  path: string;
  header: string;
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

export interface MobileGitDiffResult {
  statusShort: string;
  diffStat: string;
  unifiedDiff: string;
  files: ParsedDiffFile[];
  isEmpty: boolean;
}

/**
 * Normalizes a project-relative path and fails closed on path traversal (`..`)
 * or control characters.
 */
export function normalizeProjectRelPath(raw: string): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new DirectPeerRPCError(
      "ERR_PATH_FORBIDDEN",
      `Invalid relative project path: ${raw}`
    );
  }
  const trimmed = raw.trim().replace(/\\/g, "/");
  const stripped = trimmed.replace(/^\/+|\/+$/g, "");
  if (!stripped || stripped === ".") {
    return "";
  }
  const segments = stripped.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === ".." || seg === ".") {
      throw new DirectPeerRPCError(
        "ERR_PATH_FORBIDDEN",
        `Invalid relative project path: ${raw}`
      );
    }
  }
  return segments.join("/");
}

export function isPreviewableImagePath(relPath: string): boolean {
  const lower = relPath.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(lower.slice(dot));
}

export function isAllowlistedMobileImageMime(mimeType: string): boolean {
  return MOBILE_PREVIEWABLE_IMAGE_MIMES.has(mimeType.trim().toLowerCase());
}

/**
 * Encodes allowlisted `HYB1` binary image bytes into a React Native data URI.
 * Fails closed for any MIME type outside `MOBILE_PREVIEWABLE_IMAGE_MIMES`.
 */
export function buildSafeImageDataUri(mimeType: string, bytes: Uint8Array): string {
  const normalizedMime = mimeType.trim().toLowerCase();
  if (!isAllowlistedMobileImageMime(normalizedMime)) {
    throw new DirectPeerRPCError(
      ErrUnsupportedMedia,
      `Binary MIME type "${mimeType || "unknown"}" is not allowlisted for mobile image preview`
    );
  }
  return `data:${normalizedMime};base64,${encodeBase64(bytes)}`;
}

/**
 * Formats byte sizes compactly for mobile file rows and headers.
 */
export function formatFileSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Parses a git unified diff into per-file sections with line numbers and
 * `+additions/-deletions` counts for mobile read-only rendering.
 */
export function parseUnifiedDiff(unifiedDiff: string): ParsedDiffFile[] {
  const trimmed = unifiedDiff.trim();
  if (!trimmed) return [];

  const rawLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldLineNum = 0;
  let newLineNum = 0;
  let inHunk = false;

  const startFile = (headerLine: string) => {
    const match = headerLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const path = match ? match[2] : headerLine.replace(/^diff --git\s+/, "").trim() || "unknown";
    current = {
      path,
      header: headerLine,
      additions: 0,
      deletions: 0,
      lines: [],
    };
    files.push(current);
    inHunk = false;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      startFile(line);
      continue;
    }

    if (!current) {
      // Tolerate raw diffs without `diff --git` prefix (e.g. `--- a/...` / `+++ b/...`).
      if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ ")) {
        current = {
          path: "diff",
          header: "",
          additions: 0,
          deletions: 0,
          lines: [],
        };
        files.push(current);
      } else {
        continue;
      }
    }

    if (line.startsWith("@@ ")) {
      const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLineNum = hunkMatch ? parseInt(hunkMatch[1], 10) : 1;
      newLineNum = hunkMatch ? parseInt(hunkMatch[2], 10) : 1;
      inHunk = true;
      current.lines.push({
        kind: "hunk",
        text: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("+++ b/")) {
        current.path = line.slice("+++ b/".length).trim() || current.path;
      }
      if (line.length > 0) {
        current.lines.push({
          kind: "meta",
          text: line,
          oldLine: null,
          newLine: null,
        });
      }
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.additions++;
      current.lines.push({
        kind: "add",
        text: line,
        oldLine: null,
        newLine: newLineNum++,
      });
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deletions++;
      current.lines.push({
        kind: "del",
        text: line,
        oldLine: oldLineNum++,
        newLine: null,
      });
    } else if (line.startsWith("\\ ")) {
      current.lines.push({
        kind: "meta",
        text: line,
        oldLine: null,
        newLine: null,
      });
    } else {
      current.lines.push({
        kind: "context",
        text: line,
        oldLine: oldLineNum++,
        newLine: newLineNum++,
      });
    }
  }

  return files;
}

function isFallbackEligibleRawError(err: unknown): boolean {
  if (!(err instanceof DirectPeerRPCError)) return false;
  return err.code === ErrNotSupported || err.code === ErrUnsupportedMedia;
}

/**
 * Strictly read-only project file explorer, Git diff, and `HYB1` binary image
 * service. Exposes zero write/delete/mutation capabilities.
 */
export class MobileFileService {
  constructor(private readonly bridge: MobilePeerBridge) {}

  async listTree(
    machineId: string,
    projectPath: string,
    relDir: string = "",
    includeIgnored: boolean = false
  ): Promise<FileTreeEntry[]> {
    const cleanProject = projectPath.trim();
    if (!cleanProject) {
      throw new DirectPeerRPCError("ERR_BAD_REQUEST", "project_path is required");
    }
    const cleanRelDir = normalizeProjectRelPath(relDir);
    const resp = await this.bridge.rpc<{ entries?: FileTreeEntry[] }>(
      machineId,
      ActionFileTree,
      {
        project_path: cleanProject,
        rel_dir: cleanRelDir,
        include_ignored: includeIgnored,
      }
    );
    const entries = Array.isArray(resp?.entries) ? resp.entries : [];
    return [...entries].sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  async readFileForViewer(
    machineId: string,
    projectPath: string,
    relPath: string
  ): Promise<MobileFileViewResult> {
    const cleanProject = projectPath.trim();
    if (!cleanProject) {
      throw new DirectPeerRPCError("ERR_BAD_REQUEST", "project_path is required");
    }
    const cleanPath = normalizeProjectRelPath(relPath);
    if (!cleanPath) {
      throw new DirectPeerRPCError("ERR_BAD_REQUEST", "file path is required");
    }

    if (isPreviewableImagePath(cleanPath)) {
      try {
        const rawRes = await this.bridge.requestRawFile(machineId, {
          project_path: cleanProject,
          path: cleanPath,
          chunked: true,
        });

        if (rawRes.status === "ok") {
          const mime = rawRes.mimeType.trim().toLowerCase();
          if (!isAllowlistedMobileImageMime(mime)) {
            return {
              kind: "unsupported_binary",
              path: rawRes.path || cleanPath,
              mimeType: mime || "application/octet-stream",
              size: rawRes.size,
              reason: `Preview is disabled for binary MIME type "${mime || "unknown"}". Only PNG, JPEG, WebP, and GIF images can be previewed on mobile.`,
            };
          }
          return {
            kind: "image",
            path: rawRes.path || cleanPath,
            mimeType: mime,
            size: rawRes.size,
            dataUri: buildSafeImageDataUri(mime, rawRes.bytes),
            etag: rawRes.etag,
          };
        }

        throw new DirectPeerRPCError(
          "ERR_INTERNAL",
          "Unexpected not_modified response for uncached HYB1 raw file request"
        );
      } catch (err) {
        // Fail-closed: ONLY fall back to `file_read` on ERR_NOT_SUPPORTED or
        // ERR_UNSUPPORTED_MEDIA (e.g. a plain text file with a `.png` extension).
        // Security/limit errors (ERR_PATH_FORBIDDEN, ERR_PAYLOAD_TOO_LARGE,
        // ERR_NOT_FOUND) MUST propagate immediately.
        if (!isFallbackEligibleRawError(err)) {
          throw err;
        }
      }
    }

    const resp = await this.bridge.rpc<FileContentResponse>(machineId, ActionFileRead, {
      project_path: cleanProject,
      path: cleanPath,
    });

    const mime = (resp.mime_type || "").trim().toLowerCase();
    if (resp.encoding === "base64") {
      if (isAllowlistedMobileImageMime(mime)) {
        return {
          kind: "image",
          path: resp.path || cleanPath,
          mimeType: mime,
          size: resp.size,
          dataUri: `data:${mime};base64,${resp.content}`,
          etag: "",
        };
      }
      return {
        kind: "unsupported_binary",
        path: resp.path || cleanPath,
        mimeType: mime || "application/octet-stream",
        size: resp.size,
        reason: `Binary file (${mime || "application/octet-stream"}) cannot be previewed on mobile.`,
      };
    }

    const content = typeof resp.content === "string" ? resp.content : "";
    const truncated = Boolean(resp.truncated) || resp.size > MAX_TEXT_PREVIEW_BYTES;
    const lineCount = content.length === 0 ? 0 : content.split("\n").length;

    return {
      kind: "text",
      path: resp.path || cleanPath,
      content,
      size: resp.size,
      truncated,
      lineCount,
      mimeType: mime || "text/plain",
    };
  }

  async loadGitDiff(
    machineId: string,
    projectPath: string
  ): Promise<MobileGitDiffResult> {
    const cleanProject = projectPath.trim();
    if (!cleanProject) {
      throw new DirectPeerRPCError("ERR_BAD_REQUEST", "project_path is required");
    }
    const resp = await this.bridge.rpc<GitDiffResponse>(machineId, ActionGitDiff, {
      project_path: cleanProject,
    });
    const statusShort = resp?.status_short ?? "";
    const diffStat = resp?.diff_stat ?? "";
    const unifiedDiff = resp?.unified_diff ?? "";
    const files = parseUnifiedDiff(unifiedDiff);
    const isEmpty = !statusShort.trim() && !unifiedDiff.trim();

    return {
      statusShort,
      diffStat,
      unifiedDiff,
      files,
      isEmpty,
    };
  }
}
