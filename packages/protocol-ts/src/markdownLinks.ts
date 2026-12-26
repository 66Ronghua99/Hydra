export interface ParsedFileLink {
  path: string;
  startLine?: number;
  endLine?: number;
}

export type FileRefMediaKind = "pdf" | "image" | "markdown" | "code" | "text";

export interface ExtractedFileReference {
  link: ParsedFileLink;
  displayName: string;
  dirHint: string;
  mediaKind: FileRefMediaKind;
  isAbsolute: boolean;
}

export interface InlineFileLinkOptions {
  /** When false, only absolute paths are accepted (for Workrooms with no mounted workspaces). Defaults to true. */
  allowRelative?: boolean;
}

const BLOCKED_SCHEMES_RE =
  /^(https?|mailto|tel|javascript|data|vbscript|blob|about|ftp|ftps|ws|wss|ssh):/i;
const ANY_AUTHORITY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const FILE_SCHEME_RE = /^file:\/\//i;
const ANY_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;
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

const CODE_EXTENSIONLESS_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "gnumakefile",
  "jenkinsfile",
  "justfile",
  "procfile",
]);

function stripLineAnchorForInspect(rawPath: string): string {
  let s = rawPath.trim();
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    const frag = s.slice(hashIdx + 1);
    if (/^L\d+(?:-L?\d+)?$/i.test(frag)) {
      s = s.slice(0, hashIdx);
    }
  }
  const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(s);
  if (colonMatch) {
    s = s.slice(0, colonMatch.index);
  }
  return s;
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
 * Frontend defense-in-depth mirror of backend secret deny patterns.
 * Sensitive files are never promoted as inline file chips or referenced-file chips.
 */
export function isLikelySensitiveFilePath(rawPath: string): boolean {
  if (!rawPath) return false;
  const base = getBasename(rawPath);
  if (!base) return false;
  const lower = base.toLowerCase();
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

    const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(raw);
    if (colonMatch) {
      if (startLine === undefined) {
        startLine = parseInt(colonMatch[1], 10);
        endLine = colonMatch[2] ? parseInt(colonMatch[2], 10) : startLine;
      }
      raw = raw.slice(0, colonMatch.index);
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
    const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(raw);
    if (colonMatch) {
      if (startLine === undefined) {
        startLine = parseInt(colonMatch[1], 10);
        endLine = colonMatch[2] ? parseInt(colonMatch[2], 10) : startLine;
      }
      raw = raw.slice(0, colonMatch.index);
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

    if (isAbsoluteFilePath(raw)) {
      raw = stripProjectPrefix(raw, projectPath);
    } else {
      raw = raw.replace(/^(\.\/)+/, "");
    }
  }

  if (!raw || TRAVERSAL_SEGMENT_RE.test(raw)) return null;

  if (startLine !== undefined) {
    return { path: raw, startLine, endLine: endLine ?? startLine };
  }
  return { path: raw };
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
  if (!raw || raw.length > 512) return null;
  if (/\s/.test(raw)) return null;
  if (CONTROL_CHARS_RE.test(raw)) return null;
  if (INLINE_DISALLOWED_CHARS_RE.test(raw)) return null;

  if (
    BLOCKED_SCHEMES_RE.test(raw) ||
    (ANY_AUTHORITY_SCHEME_RE.test(raw) && !FILE_SCHEME_RE.test(raw)) ||
    raw.startsWith("//") ||
    raw.startsWith("#") ||
    raw.startsWith("@") ||
    raw.startsWith("-") ||
    raw.startsWith("~/")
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
    const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(candidate);
    if (colonMatch) {
      if (startLine === undefined) {
        startLine = parseInt(colonMatch[1], 10);
        endLine = colonMatch[2] ? parseInt(colonMatch[2], 10) : startLine;
        if (startLine < 1 || endLine < startLine) return null;
      }
      candidate = candidate.slice(0, colonMatch.index);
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
    const colonMatch = /:(\d+)(?:-(\d+))?$/.exec(candidate);
    if (colonMatch) {
      if (startLine === undefined) {
        startLine = parseInt(colonMatch[1], 10);
        endLine = colonMatch[2] ? parseInt(colonMatch[2], 10) : startLine;
        if (startLine < 1 || endLine < startLine) return null;
      }
      candidate = candidate.slice(0, colonMatch.index);
    }
    if (!WINDOWS_DRIVE_RE.test(candidate) && ANY_URI_SCHEME_RE.test(candidate)) {
      return null;
    }
  }

  if (!candidate) return null;
  if (candidate.includes("#")) return null;
  if (TRAVERSAL_SEGMENT_RE.test(candidate)) return null;
  if (isLikelySensitiveFilePath(candidate)) return null;

  const allowRelative = opts?.allowRelative ?? true;
  const isAbs = isAbsoluteFilePath(candidate);
  if (!isAbs && !allowRelative) return null;

  if (hasPathSeparator(candidate)) {
    if (!matchesRuleA(candidate)) return null;
  } else {
    if (!allowRelative) return null;
    if (!matchesRuleB(candidate)) return null;
  }

  let finalPath = candidate;
  if (isAbs) {
    finalPath = stripProjectPrefix(finalPath, projectPath);
  } else {
    finalPath = finalPath.replace(/^(\.\/)+/, "");
  }
  if (!finalPath || TRAVERSAL_SEGMENT_RE.test(finalPath)) return null;

  if (startLine !== undefined) {
    return { path: finalPath, startLine, endLine: endLine ?? startLine };
  }
  return { path: finalPath };
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = new Array(lines.length);
  let activeFenceChar = "";
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!activeFenceChar) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        activeFenceChar = openMatch[1][0];
        activeFenceLen = openMatch[1].length;
        out[i] = "";
        continue;
      }
      out[i] = line;
    } else {
      const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = "";
        activeFenceLen = 0;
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

function overlapsAny(start: number, end: number, spans: TextSpan[]): boolean {
  for (const s of spans) {
    if (start < s.end && end > s.start) return true;
  }
  return false;
}

function formatDirHint(rawPath: string, isAbs: boolean): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash < 0) return "";
  const parent = normalized.slice(0, lastSlash);
  if (!parent) return "";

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

function trimBarePathToken(rawToken: string): string {
  let token = rawToken;
  // Strip leading opening wrappers.
  token = token.replace(/^[([{<"'`（【「『《]+/, "");
  // Strip trailing English & Chinese punctuation.
  token = token.replace(/[.,;:)\]}>!?'"`。，；：！？）】』》」]+$/, "");
  return token;
}

const BARE_PATH_PRECEDING_FORBIDDEN_RE = /[a-zA-Z0-9_./\\:@-]/;
// Matches candidate tokens with at least one path separator (/ or \), stopping at whitespace
// or hard punctuation delimiters (including CJK punctuation).
const BARE_PATH_CANDIDATE_RE =
  /(?:[a-zA-Z]:[\\/]|\/|\.\.?\/|[a-zA-Z0-9_.-]+[\\/])[^\s`"'<>()[\]{}|;!?，。；：！？（）【】「」『』《》、]+/g;
const URL_SPAN_RE = /\b(?:https?|ftp|ftps|ws|wss|mailto|ssh):\/\/[^\s<>)\]"'`]+|\bmailto:[^\s<>)\]"'`]+/gi;

/**
 * Extracts deduplicated, document-ordered file references from a Markdown message:
 * 1) Explicit Markdown links `[label](href)`
 * 2) Inline code spans `` `...` ``
 * 3) Bare paths containing path separators in prose (excluding fenced code blocks and URLs)
 * Sensitive files and invalid paths are excluded.
 */
export function extractMessageFileReferences(
  markdown: string,
  projectPath: string,
  opts?: InlineFileLinkOptions
): ExtractedFileReference[] {
  if (!markdown) return [];

  const allowRelative = opts?.allowRelative ?? true;
  const cleaned = stripFencedCodeBlocks(markdown);

  interface RawCandidate {
    offset: number;
    link: ParsedFileLink;
  }

  const candidates: RawCandidate[] = [];
  const maskedSpans: TextSpan[] = [];

  // 1. Scan inline code spans (supporting single or multi-backtick fences).
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] !== "`") {
      i++;
      continue;
    }
    let tickCount = 0;
    const start = i;
    while (i < cleaned.length && cleaned[i] === "`") {
      tickCount++;
      i++;
    }
    const contentStart = i;
    let closeIdx = -1;
    let scan = i;
    while (scan < cleaned.length) {
      if (cleaned[scan] !== "`") {
        scan++;
        continue;
      }
      const runStart = scan;
      while (scan < cleaned.length && cleaned[scan] === "`") {
        scan++;
      }
      if (scan - runStart === tickCount) {
        closeIdx = runStart;
        i = scan;
        break;
      }
    }
    if (closeIdx < 0) {
      // Unclosed backtick sequence; treat as literal text.
      continue;
    }
    maskedSpans.push({ start, end: i });
    const inner = cleaned.slice(contentStart, closeIdx);
    const parsed = parseInlineCodeFileLink(inner, projectPath, opts);
    if (parsed) {
      candidates.push({ offset: start, link: parsed });
    }
  }

  // 2. Scan explicit Markdown links [label](href) outside inline code spans.
  // Skip image syntax ![alt](src) only? No: image syntax in markdown also references files,
  // but standard [label](href) (and ![alt](href)) both match `!?\[[^\]]*\]\(([^)]+)\)`.
  const mdLinkRe = /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = mdLinkRe.exec(cleaned)) !== null) {
    const start = linkMatch.index;
    const end = start + linkMatch[0].length;
    if (overlapsAny(start, end, maskedSpans)) continue;
    maskedSpans.push({ start, end });

    const href = (linkMatch[1] ?? linkMatch[2] ?? "").trim();
    const parsed = parseProjectFileLink(href, projectPath);
    if (!parsed) continue;
    if (isLikelySensitiveFilePath(parsed.path)) continue;
    if (!isAbsoluteFilePath(parsed.path) && !allowRelative) continue;
    candidates.push({ offset: start, link: parsed });
  }

  // 3. Mask external URLs so bare path regex never matches URL path segments.
  let urlMatch: RegExpExecArray | null;
  URL_SPAN_RE.lastIndex = 0;
  while ((urlMatch = URL_SPAN_RE.exec(cleaned)) !== null) {
    const start = urlMatch.index;
    const end = start + urlMatch[0].length;
    if (!overlapsAny(start, end, maskedSpans)) {
      maskedSpans.push({ start, end });
    }
  }

  // 4. Scan bare paths containing path separators outside all masked spans.
  BARE_PATH_CANDIDATE_RE.lastIndex = 0;
  let bareMatch: RegExpExecArray | null;
  while ((bareMatch = BARE_PATH_CANDIDATE_RE.exec(cleaned)) !== null) {
    const start = bareMatch.index;
    const end = start + bareMatch[0].length;
    if (overlapsAny(start, end, maskedSpans)) continue;
    if (start > 0 && BARE_PATH_PRECEDING_FORBIDDEN_RE.test(cleaned[start - 1])) {
      continue;
    }
    const token = trimBarePathToken(bareMatch[0]);
    if (!token || !hasPathSeparator(token)) continue;
    const parsed = parseInlineCodeFileLink(token, projectPath, opts);
    if (!parsed) continue;
    candidates.push({ offset: start, link: parsed });
  }

  // 5. Sort by document offset and deduplicate preserving first appearance
  //    (upgrading a no-line reference when a later occurrence includes line numbers).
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

    const isAbs = isAbsoluteFilePath(cand.link.path);
    const ref: ExtractedFileReference = {
      link: cand.link,
      displayName: getBasename(cand.link.path),
      dirHint: formatDirHint(cand.link.path, isAbs),
      mediaKind: classifyFileRefKind(cand.link.path),
      isAbsolute: isAbs,
    };
    indexByKey.set(key, out.length);
    out.push(ref);
  }

  return out;
}
