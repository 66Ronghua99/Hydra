export interface ParsedFileLink {
  path: string;
  startLine?: number;
  endLine?: number;
  isHomeRelative?: boolean;
  isExternal?: boolean;
}

export type FileRefMediaKind = "pdf" | "image" | "video" | "markdown" | "code" | "text";

export interface ExtractedFileReference {
  link: ParsedFileLink;
  displayName: string;
  dirHint: string;
  mediaKind: FileRefMediaKind;
  isAbsolute: boolean;
  isHomeRelative?: boolean;
  isExternal?: boolean;
}

export interface InlineFileLinkOptions {
  /** When false, only absolute paths are accepted (for Workrooms with no mounted workspaces). Defaults to true. */
  allowRelative?: boolean;
  /** Maximum number of deduplicated references returned by extractMessageFileReferences. Defaults to 32. */
  maxRefs?: number;
}

const DEFAULT_MAX_EXTRACTED_REFS = 32;
const HARD_MAX_EXTRACTED_REFS = 128;
const MAX_EXTRACT_SCAN_CHARS = 64 * 1024;
const MAX_INLINE_TOKEN_CHARS = 512;

const BLOCKED_SCHEMES_RE =
  /^(https?|mailto|tel|javascript|data|vbscript|blob|about|ftp|ftps|ws|wss|ssh):/i;
const ANY_AUTHORITY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FILE_SCHEME_RE = /^file:\/\//i;
const ANY_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;
const ENCODED_TRAVERSAL_RE = /(^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?:[\\/]|%2f|%5c|$)/i;
const ENCODED_CONTROL_RE = /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i;
const INLINE_DISALLOWED_CHARS_RE = /[`|;&$><*?{}()[\]="'!]/;
const NUMERIC_VERSION_RE = /^v?\d+(?:\.\d+)*$/i;

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
]);

const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".mov"]);

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx"]);

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".go",
  ".rs",
  ".py",
  ".rb",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
  ".astro",
  ".tf",
  ".tfvars",
  ".hcl",
  ".gradle",
  ".diff",
  ".patch",
  ".lua",
  ".scala",
  ".ex",
  ".exs",
  ".erl",
  ".zig",
  ".dart",
  ".cmake",
  ".mk",
]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".log",
  ".csv",
  ".tsv",
  ".json",
  ".jsonc",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".xml",
  ".svg",
  ".lock",
  ".srt",
  ".vtt",
  ".mod",
  ".sum",
]);

const ALL_KNOWN_PATH_EXTENSIONS = new Set<string>([
  ".pdf",
  ...IMAGE_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...MARKDOWN_EXTENSIONS,
  ...CODE_EXTENSIONS,
  ...TEXT_EXTENSIONS,
]);

// High-confidence standalone filename extensions (Rule B).
const HIGH_CONFIDENCE_STANDALONE_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".mp4",
  ".m4v",
  ".webm",
  ".mov",
  ".md",
  ".mdx",
  ".tsx",
  ".jsx",
  ".ts",
  ".go",
  ".rs",
  ".py",
  ".yaml",
  ".yml",
  ".json",
  ".toml",
  ".sql",
  ".css",
  ".html",
  ".csv",
  ".txt",
  ".log",
]);

// Explicit multi-dot compound suffixes allowed for standalone filenames (Rule B).
const ALLOWED_MULTI_DOT_SUFFIXES = [
  ".test.tsx",
  ".test.jsx",
  ".test.ts",
  ".spec.tsx",
  ".spec.jsx",
  ".spec.ts",
  ".stories.tsx",
  ".stories.jsx",
  ".stories.ts",
  ".config.ts",
  ".config.json",
  ".config.yaml",
  ".config.yml",
  ".module.css",
  ".d.ts",
];

// Known extensionless project filenames allowed under Rule A.
const KNOWN_EXTENSIONLESS_PROJECT_FILES = new Set([
  "Dockerfile",
  "Makefile",
  "GNUmakefile",
  "Jenkinsfile",
  "Procfile",
  "Justfile",
  "README",
  "LICENSE",
  "CHANGELOG",
  "CONTRIBUTING",
  "CODEOWNERS",
]);

// Known root filenames allowed as standalone inline tokens under Rule B.
const KNOWN_ROOT_FILENAMES = new Set([
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "SOUL.md",
  "MEMORY.md",
  "ROOM_MEMORY.md",
  "CHANGELOG.md",
  "LICENSE",
  "Dockerfile",
  "Makefile",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "pyproject.toml",
  "requirements.txt",
  "docker-compose.yml",
  "docker-compose.yaml",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".kdbx",
  ".db",
  ".sqlite",
  ".sqlite3",
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  "authorized_keys",
  "known_hosts",
  "machine.key",
  "credentials.json",
  "secrets.yaml",
  "secrets.yml",
  ".npmrc",
  ".netrc",
  ".pypirc",
]);

const SAFE_ENV_TEMPLATE_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.schema",
]);

const CODE_EXTENSIONLESS_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "gnumakefile",
  "jenkinsfile",
  "justfile",
  "procfile",
]);

/**
 * Parses a trailing `:12` or `:12-34` anchor in strict O(1) time by scanning backward
 * from the end of `s` (zero regex backtracking).
 */
function splitTrailingColonLineAnchor(s: string): {
  base: string;
  startLine?: number;
  endLine?: number;
} {
  let i = s.length - 1;
  if (i < 1 || !isAsciiDigit(s.charCodeAt(i))) {
    return { base: s };
  }
  const endNumEnd = i + 1;
  while (i >= 0 && isAsciiDigit(s.charCodeAt(i))) i--;
  const endNumStart = i + 1;

  if (i >= 0 && s.charCodeAt(i) === 0x3a /* ':' */) {
    const line = parseInt(s.slice(endNumStart, endNumEnd), 10);
    return { base: s.slice(0, i), startLine: line, endLine: line };
  }

  if (i >= 1 && s.charCodeAt(i) === 0x2d /* '-' */ && isAsciiDigit(s.charCodeAt(i - 1))) {
    const startNumEnd = i;
    i--;
    while (i >= 0 && isAsciiDigit(s.charCodeAt(i))) i--;
    if (i >= 0 && s.charCodeAt(i) === 0x3a /* ':' */) {
      const startLine = parseInt(s.slice(i + 1, startNumEnd), 10);
      const endLine = parseInt(s.slice(endNumStart, endNumEnd), 10);
      return { base: s.slice(0, i), startLine, endLine };
    }
  }

  return { base: s };
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function stripLineAnchorForInspect(rawPath: string): string {
  let s = rawPath.trim();
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    const frag = s.slice(hashIdx + 1);
    if (/^L\d+(?:-L?\d+)?$/i.test(frag)) {
      s = s.slice(0, hashIdx);
    }
  }
  return splitTrailingColonLineAnchor(s).base;
}

function getBasename(rawPath: string): string {
  const cleaned = stripLineAnchorForInspect(rawPath)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!cleaned) return "";
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function getLowerExtension(basename: string): string {
  const dotIdx = basename.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === basename.length - 1) return "";
  return basename.slice(dotIdx).toLowerCase();
}

function stripProjectPrefix(rawPath: string, projectPath: string): string {
  const trimmedProj = projectPath.trim();
  if (!trimmedProj) return rawPath;

  if (WINDOWS_DRIVE_RE.test(rawPath) && WINDOWS_DRIVE_RE.test(trimmedProj)) {
    const rawSlash = rawPath.replace(/\\/g, "/");
    const projSlash = trimmedProj.replace(/\\/g, "/").replace(/\/+$/, "");
    if (
      projSlash &&
      rawSlash.toLowerCase().startsWith(projSlash.toLowerCase() + "/")
    ) {
      return rawSlash.slice(projSlash.length + 1);
    }
    return rawPath;
  }

  if (rawPath.startsWith("/")) {
    const normProj = trimmedProj.replace(/\/+$/, "");
    if (normProj && rawPath.startsWith(normProj + "/")) {
      return rawPath.slice(normProj.length + 1);
    }
  }
  return rawPath;
}

/**
 * Reports whether rawPath is an absolute Unix (/...) or Windows drive (C:\... / C:/...) path.
 */
export function isAbsoluteFilePath(rawPath: string): boolean {
  if (!rawPath) return false;
  const s = rawPath.trim();
  if (!s) return false;
  if (WINDOWS_DRIVE_RE.test(s)) return true;
  return s.startsWith("/") && !s.startsWith("//");
}

/**
 * Reports whether rawPath is a home-relative tilde path (`~/...` or `~\...`).
 */
export function isHomeRelativeFilePath(rawPath: string): boolean {
  if (!rawPath) return false;
  const s = rawPath.trim();
  return (s.startsWith("~/") || s.startsWith("~\\")) && s.length > 2;
}

/**
 * Reports whether rawPath points outside the active project root as either an
 * absolute filesystem path or a home-relative (`~/...`) path.
 */
export function isExternalFilePath(rawPath: string): boolean {
  return isAbsoluteFilePath(rawPath) || isHomeRelativeFilePath(rawPath);
}

/**
 * Frontend defense-in-depth mirror of backend secret deny patterns.
 * Sensitive files are never promoted as inline file chips or referenced-file chips.
 */
export function isLikelySensitiveFilePath(rawPath: string): boolean {
  if (!rawPath) return false;
  const base = getBasename(rawPath);
  if (!base) return false;
  const lower = base.toLowerCase();
  if (SAFE_ENV_TEMPLATE_BASENAMES.has(lower)) return false;
  if (SENSITIVE_BASENAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (
    lower.startsWith("id_rsa") ||
    lower.startsWith("id_ed25519") ||
    lower.startsWith("id_ecdsa")
  ) {
    return true;
  }
  const ext = getLowerExtension(base);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

/**
 * Classifies a file path into UI media/preview kind.
 * Strictly excludes .svg from "image" to stay aligned with backend 8-MIME safe media allowlist.
 */
export function classifyFileRefKind(rawPath: string): FileRefMediaKind {
  const base = getBasename(rawPath);
  if (!base) return "text";
  const lowerBase = base.toLowerCase();
  if (CODE_EXTENSIONLESS_BASENAMES.has(lowerBase)) return "code";
  const ext = getLowerExtension(base);
  if (ext === ".pdf") return "pdf";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  return "text";
}

/**
 * Intercepts file:// links, absolute Unix/Windows file paths, and relative project file links
 * (with optional #L10-L20 or :42 anchors).
 * Returns null for external/unsafe URLs, pure anchor links (#section), control characters,
 * or path traversal segments (..).
 */
export function parseProjectFileLink(
  href: string,
  projectPath: string
): ParsedFileLink | null {
  if (!href) return null;

  let raw = href.trim();
  if (!raw || raw.startsWith("#") || raw.startsWith("//")) return null;
  if (CONTROL_CHARS_RE.test(raw)) return null;
  if (BLOCKED_SCHEMES_RE.test(raw)) return null;
  if (ANY_AUTHORITY_SCHEME_RE.test(raw) && !FILE_SCHEME_RE.test(raw)) {
    return null;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashIdx = raw.indexOf("#");
  if (hashIdx >= 0) {
    const frag = raw.slice(hashIdx + 1);
    raw = raw.slice(0, hashIdx);
    const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(frag);
    if (m) {
      startLine = parseInt(m[1], 10);
      endLine = m[2] ? parseInt(m[2], 10) : startLine;
    }
  }

  if (!raw) return null;

  if (FILE_SCHEME_RE.test(raw)) {
    raw = raw.replace(FILE_SCHEME_RE, "");
    if (/^localhost\//i.test(raw)) {
      raw = raw.slice("localhost".length);
    } else if (!raw.startsWith("/")) {
      return null;
    }

    const colonParsed = splitTrailingColonLineAnchor(raw);
    if (colonParsed.startLine !== undefined) {
      if (startLine === undefined) {
        startLine = colonParsed.startLine;
        endLine = colonParsed.endLine;
      }
      raw = colonParsed.base;
    }

    try {
      raw = decodeURIComponent(raw);
    } catch {
      return null;
    }

    if (/^\/[a-zA-Z]:[\\/]/.test(raw)) {
      raw = raw.slice(1);
    }

    if (CONTROL_CHARS_RE.test(raw) || TRAVERSAL_SEGMENT_RE.test(raw)) {
      return null;
    }

    raw = stripProjectPrefix(raw, projectPath);
  } else {
    const colonParsed = splitTrailingColonLineAnchor(raw);
    if (colonParsed.startLine !== undefined) {
      if (startLine === undefined) {
        startLine = colonParsed.startLine;
        endLine = colonParsed.endLine;
      }
      raw = colonParsed.base;
    }

    const isWinDrive = WINDOWS_DRIVE_RE.test(raw);
    // Reject any remaining non-file URI scheme (e.g. custom:foo, urn:isbn:123),
    // while allowing Windows drive prefixes (C:\..., C:/...).
    if (!isWinDrive && ANY_URI_SCHEME_RE.test(raw)) {
      return null;
    }

    try {
      raw = decodeURIComponent(raw);
    } catch {
      return null;
    }

    if (CONTROL_CHARS_RE.test(raw) || TRAVERSAL_SEGMENT_RE.test(raw)) {
      return null;
    }

    if (isHomeRelativeFilePath(raw)) {
      raw = raw.replace(/^~\\/, "~/");
    } else if (isAbsoluteFilePath(raw)) {
      raw = stripProjectPrefix(raw, projectPath);
    } else {
      raw = raw.replace(/^(\.\/)+/, "");
    }
  }

  if (!raw || TRAVERSAL_SEGMENT_RE.test(raw)) return null;

  const isHomeRelative = isHomeRelativeFilePath(raw);
  const isExternal = isHomeRelative || isAbsoluteFilePath(raw);
  const link: ParsedFileLink = { path: raw };
  if (startLine !== undefined) {
    link.startLine = startLine;
    link.endLine = endLine ?? startLine;
  }
  if (isHomeRelative) {
    link.isHomeRelative = true;
  }
  if (isExternal) {
    link.isExternal = true;
  }
  return link;
}

function hasPathSeparator(p: string): boolean {
  return p.includes("/") || p.includes("\\");
}

function isSingleSegmentRootPath(p: string): boolean {
  if (WINDOWS_DRIVE_RE.test(p)) {
    const rest = p.slice(3).replace(/\\/g, "/");
    const segs = rest.split("/").filter(Boolean);
    return segs.length < 2;
  }
  if (p.startsWith("/")) {
    const segs = p.slice(1).split("/").filter(Boolean);
    return segs.length < 2;
  }
  return false;
}

function matchesRuleA(rawPath: string): boolean {
  if (rawPath.endsWith("/") || rawPath.endsWith("\\")) return false;
  if (isAbsoluteFilePath(rawPath) && isSingleSegmentRootPath(rawPath)) {
    return false;
  }
  const base = getBasename(rawPath);
  if (!base || base === "." || base === "..") return false;
  if (KNOWN_EXTENSIONLESS_PROJECT_FILES.has(base)) return true;
  const ext = getLowerExtension(base);
  if (!ext) return false;
  return ALL_KNOWN_PATH_EXTENSIONS.has(ext);
}

function matchesRuleB(filename: string): boolean {
  if (!filename || filename === "." || filename === "..") return false;
  if (KNOWN_ROOT_FILENAMES.has(filename)) return true;
  if (filename.startsWith(".")) return false;

  const lower = filename.toLowerCase();
  for (const suffix of ALLOWED_MULTI_DOT_SUFFIXES) {
    if (lower.endsWith(suffix) && filename.length > suffix.length) {
      const stem = filename.slice(0, filename.length - suffix.length);
      if (!stem || stem.includes(".") || NUMERIC_VERSION_RE.test(stem)) {
        return false;
      }
      return true;
    }
  }

  const ext = getLowerExtension(filename);
  if (!ext || !HIGH_CONFIDENCE_STANDALONE_EXTENSIONS.has(ext)) {
    return false;
  }
  const stem = filename.slice(0, filename.length - ext.length);
  if (!stem || stem.includes(".") || NUMERIC_VERSION_RE.test(stem)) {
    return false;
  }
  return true;
}

/**
 * Strictly parses an inline code token (e.g. `src/App.tsx:42-60`, `/Users/cory/report.pdf`,
 * `C:\work\README.md`, `package.json`) with high precision and near-zero false positives
 * on CLI commands, API routes, versions, domains, and code symbols.
 */
export function parseInlineCodeFileLink(
  text: string,
  projectPath: string,
  opts?: InlineFileLinkOptions
): ParsedFileLink | null {
  if (!text) return null;
  const raw = text.trim();
  if (!raw || raw.length > MAX_INLINE_TOKEN_CHARS) return null;
  if (/\s/.test(raw)) return null;
  if (CONTROL_CHARS_RE.test(raw)) return null;
  if (INLINE_DISALLOWED_CHARS_RE.test(raw)) return null;

  if (
    BLOCKED_SCHEMES_RE.test(raw) ||
    (ANY_AUTHORITY_SCHEME_RE.test(raw) && !FILE_SCHEME_RE.test(raw)) ||
    raw.startsWith("//") ||
    raw.startsWith("#") ||
    raw.startsWith("@") ||
    raw.startsWith("-")
  ) {
    return null;
  }

  let candidate = raw;
  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashIdx = candidate.indexOf("#");
  if (hashIdx >= 0) {
    const frag = candidate.slice(hashIdx + 1);
    const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(frag);
    if (!m) return null;
    startLine = parseInt(m[1], 10);
    endLine = m[2] ? parseInt(m[2], 10) : startLine;
    if (startLine < 1 || endLine < startLine) return null;
    candidate = candidate.slice(0, hashIdx);
  }

  if (!candidate) return null;

  if (FILE_SCHEME_RE.test(candidate)) {
    candidate = candidate.replace(FILE_SCHEME_RE, "");
    if (/^localhost\//i.test(candidate)) {
      candidate = candidate.slice("localhost".length);
    } else if (!candidate.startsWith("/")) {
      return null;
    }
    const colonParsed = splitTrailingColonLineAnchor(candidate);
    if (colonParsed.startLine !== undefined) {
      if (startLine === undefined) {
        startLine = colonParsed.startLine;
        endLine = colonParsed.endLine;
        if (startLine < 1 || (endLine ?? startLine) < startLine) return null;
      }
      candidate = colonParsed.base;
    }
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return null;
    }
    if (/^\/[a-zA-Z]:[\\/]/.test(candidate)) {
      candidate = candidate.slice(1);
    }
    if (CONTROL_CHARS_RE.test(candidate) || /\s/.test(candidate)) return null;
  } else {
    const colonParsed = splitTrailingColonLineAnchor(candidate);
    if (colonParsed.startLine !== undefined) {
      if (startLine === undefined) {
        startLine = colonParsed.startLine;
        endLine = colonParsed.endLine;
        if (startLine < 1 || (endLine ?? startLine) < startLine) return null;
      }
      candidate = colonParsed.base;
    }
    if (!WINDOWS_DRIVE_RE.test(candidate) && ANY_URI_SCHEME_RE.test(candidate)) {
      return null;
    }
  }

  if (!candidate) return null;
  if (candidate.includes("#")) return null;
  if (TRAVERSAL_SEGMENT_RE.test(candidate)) return null;
  if (isLikelySensitiveFilePath(candidate)) return null;

  // Defense-in-depth for non-file:// tokens containing '%': reject percent-encoded
  // traversal segments, control characters, or sensitive filenames without breaking
  // legitimate filenames that contain a literal '%' (e.g. `docs/100%_report.md`).
  if (candidate.includes("%")) {
    if (ENCODED_TRAVERSAL_RE.test(candidate) || ENCODED_CONTROL_RE.test(candidate)) {
      return null;
    }
    const decodedForCheck = decodePercentSequencesForValidation(candidate);
    if (
      CONTROL_CHARS_RE.test(decodedForCheck) ||
      TRAVERSAL_SEGMENT_RE.test(decodedForCheck) ||
      isLikelySensitiveFilePath(decodedForCheck)
    ) {
      return null;
    }
  }

  const allowRelative = opts?.allowRelative ?? true;
  const isAbs = isAbsoluteFilePath(candidate);
  const isHome = isHomeRelativeFilePath(candidate);
  const isExtInput = isAbs || isHome;
  if (!isExtInput && !allowRelative) return null;

  if (hasPathSeparator(candidate)) {
    if (!matchesRuleA(candidate)) return null;
  } else {
    if (!allowRelative) return null;
    if (!matchesRuleB(candidate)) return null;
  }

  let finalPath = candidate;
  if (isHome) {
    finalPath = finalPath.replace(/^~\\/, "~/");
  } else if (isAbs) {
    finalPath = stripProjectPrefix(finalPath, projectPath);
  } else {
    finalPath = finalPath.replace(/^(\.\/)+/, "");
  }
  if (!finalPath || TRAVERSAL_SEGMENT_RE.test(finalPath)) return null;

  const isHomeResult = isHomeRelativeFilePath(finalPath);
  const isExternalResult = isHomeResult || isAbsoluteFilePath(finalPath);
  const link: ParsedFileLink = { path: finalPath };
  if (startLine !== undefined) {
    link.startLine = startLine;
    link.endLine = endLine ?? startLine;
  }
  if (isHomeResult) {
    link.isHomeRelative = true;
  }
  if (isExternalResult) {
    link.isExternal = true;
  }
  return link;
}

function decodePercentSequencesForValidation(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16))
    );
  }
}

/**
 * Strips CommonMark fenced code blocks (``` and ~~~) in strict O(n) time without regex backtracking.
 */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = new Array(lines.length);
  let activeFenceChar = "";
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Count up to 3 leading spaces.
    let p = 0;
    while (p < line.length && p < 3 && line.charCodeAt(p) === 0x20) p++;
    const ch = p < line.length ? line[p] : "";
    let fenceLen = 0;
    if (ch === "`" || ch === "~") {
      while (p + fenceLen < line.length && line[p + fenceLen] === ch) {
        fenceLen++;
      }
    }

    if (!activeFenceChar) {
      if (fenceLen >= 3) {
        activeFenceChar = ch;
        activeFenceLen = fenceLen;
        out[i] = "";
        continue;
      }
      out[i] = line;
    } else {
      if (ch === activeFenceChar && fenceLen >= activeFenceLen) {
        // Closing fence must only be followed by spaces/tabs/CR.
        let q = p + fenceLen;
        let onlyWS = true;
        while (q < line.length) {
          const c = line.charCodeAt(q);
          if (c !== 0x20 && c !== 0x09 && c !== 0x0d) {
            onlyWS = false;
            break;
          }
          q++;
        }
        if (onlyWS) {
          activeFenceChar = "";
          activeFenceLen = 0;
        }
      }
      out[i] = "";
    }
  }
  return out.join("\n");
}

interface TextSpan {
  start: number;
  end: number;
}

/**
 * Merges overlapping or adjacent intervals into a sorted disjoint list in O(k log k).
 */
function mergeSpans(spans: TextSpan[]): TextSpan[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextSpan[] = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = spans[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Binary-search overlap check against sorted disjoint spans in O(log k).
 */
function overlapsSortedSpans(
  start: number,
  end: number,
  sortedSpans: TextSpan[]
): boolean {
  let lo = 0;
  let hi = sortedSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = sortedSpans[mid];
    if (end <= s.start) {
      hi = mid - 1;
    } else if (start >= s.end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function formatDirHint(rawPath: string, isAbs: boolean, isHome: boolean): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash < 0) return "";
  const parent = normalized.slice(0, lastSlash);
  if (!parent) return "";

  if (isHome) {
    if (parent === "~") return "~";
    const afterTilde = parent.slice(2).split("/").filter(Boolean);
    if (afterTilde.length === 0) return "~";
    if (afterTilde.length > 2) {
      return `~/.../${afterTilde.slice(-2).join("/")}`;
    }
    return `~/${afterTilde.join("/")}`;
  }

  if (isAbs) {
    if (WINDOWS_DRIVE_RE.test(normalized)) {
      const drive = normalized.slice(0, 2);
      const afterDrive = parent.slice(2).replace(/^\/+/, "");
      const segs = afterDrive.split("/").filter(Boolean);
      if (segs.length === 0) return "";
      if (segs.length > 2) {
        return `.../${segs.slice(-2).join("/")}`;
      }
      return `${drive}/${segs.join("/")}`;
    }
    const segs = parent.split("/").filter(Boolean);
    if (segs.length === 0) return "";
    if (segs.length > 2) {
      return `.../${segs.slice(-2).join("/")}`;
    }
    return `/${segs.join("/")}`;
  }

  const segs = parent.split("/").filter(Boolean);
  if (segs.length === 0) return "";
  if (segs.length > 3) {
    return `.../${segs.slice(-2).join("/")}`;
  }
  return segs.join("/");
}

function normalizeDedupKey(path: string): string {
  let norm = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (/^[a-zA-Z]:\//.test(norm)) {
    norm = norm[0].toLowerCase() + norm.slice(1);
  }
  return norm;
}

const BARE_HARD_DELIM_CHARS = new Set(
  " \t\r\n`\"'<>()[]{}|;!?，。；：！？（）【】「」『』《》、"
);
const BARE_TRAILING_TRIM_CHARS = new Set(".,;:)]}>!?'\"`。，；：！？）】』》」");

function trimTrailingBarePunct(token: string): string {
  let end = token.length;
  while (end > 0 && BARE_TRAILING_TRIM_CHARS.has(token[end - 1])) {
    end--;
  }
  return end === token.length ? token : token.slice(0, end);
}

/**
 * Strips a leading non-ASCII prose prefix directly attached to a path
 * (e.g. `详见/Users/cory/report.pdf`, `详见C:\work\spec.md`, `请看docs/spec.md`).
 * Runs in strict O(token.length).
 */
function stripAttachedNonAsciiPrefix(token: string): string {
  if (!token || token.charCodeAt(0) <= 0x7f) return token;
  let i = 0;
  while (i < token.length && token.charCodeAt(i) > 0x7f) {
    i++;
  }
  if (i === 0 || i >= token.length) return token;
  const rest = token.slice(i);
  if (
    rest.startsWith("/") ||
    rest.startsWith("./") ||
    rest.startsWith("~/") ||
    rest.startsWith("~\\") ||
    WINDOWS_DRIVE_RE.test(rest) ||
    hasPathSeparator(rest)
  ) {
    return rest;
  }
  return token;
}

/**
 * Strictly O(n) single-pass CommonMark inline backtick span scanner using
 * pre-indexed next-same-length run pointers (immune to adversarial backtick storms).
 */
function scanInlineCodeSpans(text: string): {
  spans: TextSpan[];
  contents: { start: number; inner: string }[];
} {
  const runs: { pos: number; len: number }[] = [];
  for (let i = 0; i < text.length; ) {
    if (text.charCodeAt(i) !== 0x60 /* '`' */) {
      i++;
      continue;
    }
    const pos = i;
    while (i < text.length && text.charCodeAt(i) === 0x60) i++;
    runs.push({ pos, len: i - pos });
  }
  if (runs.length < 2) {
    return { spans: [], contents: [] };
  }

  // Right-to-left map of next run index with identical backtick length: strictly O(runs).
  const nextSameLen = new Int32Array(runs.length).fill(-1);
  const lastByLen = new Map<number, number>();
  for (let r = runs.length - 1; r >= 0; r--) {
    const prev = lastByLen.get(runs[r].len);
    if (prev !== undefined) nextSameLen[r] = prev;
    lastByLen.set(runs[r].len, r);
  }

  const spans: TextSpan[] = [];
  const contents: { start: number; inner: string }[] = [];
  let r = 0;
  while (r < runs.length) {
    const closeIdx = nextSameLen[r];
    if (closeIdx < 0) {
      r++;
      continue;
    }
    const openRun = runs[r];
    const closeRun = runs[closeIdx];
    const spanStart = openRun.pos;
    const spanEnd = closeRun.pos + closeRun.len;
    const contentStart = openRun.pos + openRun.len;
    const contentEnd = closeRun.pos;
    spans.push({ start: spanStart, end: spanEnd });
    if (contentEnd - contentStart <= MAX_INLINE_TOKEN_CHARS + 16) {
      contents.push({
        start: spanStart,
        inner: text.slice(contentStart, contentEnd),
      });
    }
    r = closeIdx + 1;
  }
  return { spans, contents };
}

/**
 * Strictly O(n) Markdown link scanner anchored on `](` (immune to `[` repetition,
 * unclosed `)` line scans, and unclosed `<...` angle-destination storms).
 */
function scanMarkdownLinks(
  text: string,
  codeSpans: TextSpan[]
): { spans: TextSpan[]; links: { start: number; href: string }[] } {
  const spans: TextSpan[] = [];
  const links: { start: number; href: string }[] = [];
  let pos = 0;
  let curLineEnd = -1;
  let noCloseAngleLineEnd = -1;

  while (pos < text.length) {
    const mid = text.indexOf("](", pos);
    if (mid < 0) break;

    if (mid >= curLineEnd) {
      const nl = text.indexOf("\n", mid);
      curLineEnd = nl < 0 ? text.length : nl;
    }

    // Walk backward on the same line to find matching '['.
    let openBracket = -1;
    for (let k = mid - 1; k >= 0; k--) {
      const ch = text.charCodeAt(k);
      if (ch === 0x0a /* '\n' */ || ch === 0x5d /* ']' */) break;
      if (ch === 0x5b /* '[' */) {
        openBracket = k;
        break;
      }
    }
    if (openBracket < 0) {
      pos = mid + 2;
      continue;
    }
    const linkStart =
      openBracket > 0 && text.charCodeAt(openBracket - 1) === 0x21 /* '!' */
        ? openBracket - 1
        : openBracket;

    // Parse destination after `](` up to closing `)` on the same line.
    let p = mid + 2;
    while (p < curLineEnd && (text.charCodeAt(p) === 0x20 || text.charCodeAt(p) === 0x09)) {
      p++;
    }
    if (p >= curLineEnd) {
      pos = curLineEnd + 1;
      continue;
    }

    let href = "";
    let closeParen = -1;
    let noCloseParenToLineEnd = false;

    if (text.charCodeAt(p) === 0x3c /* '<' */) {
      if (noCloseAngleLineEnd === curLineEnd) {
        pos = mid + 2;
        continue;
      }
      const gt = text.indexOf(">", p + 1);
      if (gt < 0 || gt >= curLineEnd) {
        noCloseAngleLineEnd = curLineEnd;
        pos = mid + 2;
        continue;
      }
      href = text.slice(p + 1, gt);
      let q = gt + 1;
      while (q < curLineEnd && text.charCodeAt(q) !== 0x29) {
        q++;
      }
      if (q < curLineEnd && text.charCodeAt(q) === 0x29) {
        closeParen = q;
      } else {
        noCloseParenToLineEnd = true;
      }
    } else {
      const hrefStart = p;
      let depth = 0;
      let sawAnyCloseParen = false;
      while (p < curLineEnd) {
        const c = text.charCodeAt(p);
        if (c === 0x20 || c === 0x09) break;
        if (c === 0x28 /* '(' */) {
          depth++;
        } else if (c === 0x29 /* ')' */) {
          sawAnyCloseParen = true;
          if (depth === 0) {
            closeParen = p;
            break;
          }
          depth--;
        }
        p++;
      }
      href = text.slice(hrefStart, p);
      if (closeParen < 0) {
        if (p >= curLineEnd) {
          if (!sawAnyCloseParen) {
            noCloseParenToLineEnd = true;
          }
        } else {
          // Optional link title after whitespace before ')'.
          let q = p;
          while (q < curLineEnd && text.charCodeAt(q) !== 0x29) {
            q++;
          }
          if (q < curLineEnd && text.charCodeAt(q) === 0x29) {
            closeParen = q;
          } else {
            noCloseParenToLineEnd = true;
          }
        }
      }
    }

    if (closeParen < 0) {
      pos = noCloseParenToLineEnd ? curLineEnd + 1 : mid + 2;
      continue;
    }

    const linkEnd = closeParen + 1;
    pos = linkEnd;
    if (overlapsSortedSpans(linkStart, linkEnd, codeSpans)) {
      continue;
    }
    spans.push({ start: linkStart, end: linkEnd });
    if (href) {
      links.push({ start: linkStart, href });
    }
  }
  return { spans, links };
}

/**
 * Extracts deduplicated, document-ordered file references from a Markdown message:
 * 1) Explicit Markdown links `[label](href)`
 * 2) Inline code spans `` `...` ``
 * 3) Bare paths containing path separators in prose (excluding fenced code blocks and URLs)
 * Sensitive files and invalid paths are excluded.
 *
 * Strictly O(n) worst-case time with fast-path early exit and bounded scan/output limits.
 */
export function extractMessageFileReferences(
  markdown: string,
  projectPath: string,
  opts?: InlineFileLinkOptions
): ExtractedFileReference[] {
  if (!markdown) return [];

  // Fast-path early exit: messages without '/', '\', '.', or '](' cannot contain any file ref.
  if (
    !markdown.includes("/") &&
    !markdown.includes("\\") &&
    !markdown.includes(".") &&
    !markdown.includes("](")
  ) {
    return [];
  }

  const allowRelative = opts?.allowRelative ?? true;
  const maxRefsRaw = opts?.maxRefs ?? DEFAULT_MAX_EXTRACTED_REFS;
  const maxRefs = Math.max(
    1,
    Math.min(HARD_MAX_EXTRACTED_REFS, Math.floor(maxRefsRaw))
  );

  // Bound scan size so multi-hundred-KB pasted logs never stall the UI thread.
  let bounded = markdown;
  if (bounded.length > MAX_EXTRACT_SCAN_CHARS) {
    const nlIdx = bounded.lastIndexOf("\n", MAX_EXTRACT_SCAN_CHARS);
    bounded = bounded.slice(0, nlIdx > MAX_EXTRACT_SCAN_CHARS / 2 ? nlIdx : MAX_EXTRACT_SCAN_CHARS);
  }

  const cleaned = stripFencedCodeBlocks(bounded);

  interface RawCandidate {
    offset: number;
    link: ParsedFileLink;
  }

  const candidates: RawCandidate[] = [];

  // 1. O(n) inline code span scan.
  const { spans: codeSpansRaw, contents: codeContents } =
    scanInlineCodeSpans(cleaned);
  const codeSpans = mergeSpans(codeSpansRaw);
  for (const item of codeContents) {
    const parsed = parseInlineCodeFileLink(item.inner, projectPath, opts);
    if (parsed) {
      candidates.push({ offset: item.start, link: parsed });
    }
  }

  // 2. O(n) explicit Markdown link scan.
  const { spans: linkSpansRaw, links: mdLinks } = scanMarkdownLinks(
    cleaned,
    codeSpans
  );
  for (const item of mdLinks) {
    const parsed = parseProjectFileLink(item.href, projectPath);
    if (!parsed) continue;
    if (isLikelySensitiveFilePath(parsed.path)) continue;
    if (!isExternalFilePath(parsed.path) && !allowRelative) continue;
    candidates.push({ offset: item.start, link: parsed });
  }

  // Merge all masked spans (inline code + Markdown links) for O(n) two-pointer bare-path scan.
  const maskedSpans = mergeSpans([...codeSpans, ...linkSpansRaw]);

  // 3. O(n) single-pass delimiter scan for bare paths containing '/' or '\'.
  let spanIdx = 0;
  let idx = 0;
  const n = cleaned.length;
  while (idx < n) {
    // Advance past any masked spans before idx.
    while (spanIdx < maskedSpans.length && maskedSpans[spanIdx].end <= idx) {
      spanIdx++;
    }
    if (spanIdx < maskedSpans.length && idx >= maskedSpans[spanIdx].start) {
      idx = maskedSpans[spanIdx].end;
      continue;
    }

    if (BARE_HARD_DELIM_CHARS.has(cleaned[idx])) {
      idx++;
      continue;
    }

    const tokenStart = idx;
    const stopAt =
      spanIdx < maskedSpans.length ? maskedSpans[spanIdx].start : n;
    let sawSep = false;
    while (idx < stopAt && !BARE_HARD_DELIM_CHARS.has(cleaned[idx])) {
      const c = cleaned.charCodeAt(idx);
      if (c === 0x2f /* '/' */ || c === 0x5c /* '\\' */) {
        sawSep = true;
      }
      idx++;
    }

    if (!sawSep) continue;
    // Fast skip for huge unbroken non-space tokens (e.g. 100KB repeated '/').
    if (idx - tokenStart > MAX_INLINE_TOKEN_CHARS + 32) continue;

    let token = trimTrailingBarePunct(cleaned.slice(tokenStart, idx));
    if (!token || !hasPathSeparator(token)) continue;

    // Skip external URLs quickly before attempting attached CJK prefix stripping.
    if (
      BLOCKED_SCHEMES_RE.test(token) ||
      (ANY_AUTHORITY_SCHEME_RE.test(token) && !FILE_SCHEME_RE.test(token))
    ) {
      continue;
    }

    token = stripAttachedNonAsciiPrefix(token);
    if (!token || !hasPathSeparator(token)) continue;
    if (token.length > MAX_INLINE_TOKEN_CHARS) continue;

    // Reject tokens that begin with an ASCII word+colon that isn't a Windows drive or file://
    // (already checked inside parseInlineCodeFileLink, plus verify colon-prefixed CJK like `路径:src/a.ts`).
    const colonIdx = token.indexOf(":");
    if (
      colonIdx > 0 &&
      !(colonIdx === 1 && isAsciiLetter(token.charCodeAt(0)) && (token[2] === "/" || token[2] === "\\")) &&
      !FILE_SCHEME_RE.test(token) &&
      !isAsciiDigit(token.charCodeAt(colonIdx + 1))
    ) {
      continue;
    }

    const parsed = parseInlineCodeFileLink(token, projectPath, opts);
    if (!parsed) continue;
    candidates.push({ offset: tokenStart, link: parsed });
  }

  // 4. Sort by document offset and deduplicate preserving first appearance
  //    (upgrading a no-line reference when a later occurrence includes line numbers),
  //    capped at maxRefs.
  candidates.sort((a, b) => a.offset - b.offset);

  const out: ExtractedFileReference[] = [];
  const indexByKey = new Map<string, number>();

  for (const cand of candidates) {
    const key = normalizeDedupKey(cand.link.path);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      if (
        out[existingIdx].link.startLine === undefined &&
        cand.link.startLine !== undefined
      ) {
        out[existingIdx] = {
          ...out[existingIdx],
          link: cand.link,
        };
      }
      continue;
    }
    if (out.length >= maxRefs) {
      continue;
    }

    const isAbs = isAbsoluteFilePath(cand.link.path);
    const isHome = isHomeRelativeFilePath(cand.link.path);
    const isExt = isAbs || isHome;
    const ref: ExtractedFileReference = {
      link: cand.link,
      displayName: getBasename(cand.link.path),
      dirHint: formatDirHint(cand.link.path, isAbs, isHome),
      mediaKind: classifyFileRefKind(cand.link.path),
      isAbsolute: isAbs,
      ...(isHome ? { isHomeRelative: true } : {}),
      ...(isExt ? { isExternal: true } : {}),
    };
    indexByKey.set(key, out.length);
    out.push(ref);
  }

  return out;
}
