const POTENTIAL_MATH_RE = /\$|\\\(|\\\[/;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const INLINE_WS_RE = /^[ \t\r\n]$/;

export type MathDisplayMode = "inline" | "display";

export function hasPotentialMath(markdown: string): boolean {
  return POTENTIAL_MATH_RE.test(markdown);
}

export function getMathDisplayMode(className: string | undefined): MathDisplayMode | null {
  if (!className) return null;
  const tokens = className.trim().split(/\s+/);
  if (tokens.includes("math-display")) return "display";
  if (tokens.includes("math-inline")) return "inline";
  return null;
}

interface FenceInfo {
  char: "`" | "~";
  length: number;
  blockquoteDepth: number;
}

function parseLinePrefix(line: string): { prefix: string; blockquoteDepth: number; rest: string } {
  let pos = 0;
  let blockquoteDepth = 0;
  while (pos < line.length) {
    let spaces = 0;
    while (pos + spaces < line.length && line[pos + spaces] === " " && spaces < 3) {
      spaces++;
    }
    if (pos + spaces < line.length && line[pos + spaces] === ">") {
      blockquoteDepth++;
      pos += spaces + 1;
      if (pos < line.length && line[pos] === " ") {
        pos++;
      }
      continue;
    }
    break;
  }
  return {
    prefix: line.slice(0, pos),
    blockquoteDepth,
    rest: line.slice(pos),
  };
}

function matchFenceOpen(line: string): FenceInfo | null {
  const { blockquoteDepth, rest } = parseLinePrefix(line);
  const match = rest.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const marker = match[1];
  const info = match[2] ?? "";
  const char = marker[0] as "`" | "~";
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return {
    char,
    length: marker.length,
    blockquoteDepth,
  };
}

function isFenceClose(line: string, fence: FenceInfo): boolean {
  const { blockquoteDepth, rest } = parseLinePrefix(line);
  if (blockquoteDepth < fence.blockquoteDepth) return false;
  const match = rest.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  const marker = match[1];
  return marker[0] === fence.char && marker.length >= fence.length;
}

function findBlockClose(
  input: string,
  start: number,
  closeToken: "$$" | "\\]"
): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\n") {
      // Do not cross blank lines (invalid in LaTeX math mode and prevents runaway matching).
      let next = i + 1;
      while (next < input.length && (input[next] === " " || input[next] === "\t" || input[next] === ">")) {
        next++;
      }
      if (next < input.length && input[next] === "\n") {
        return -1;
      }
      i++;
      continue;
    }
    if (ch === "\\") {
      if (closeToken === "\\]" && input[i + 1] === "]") {
        return i;
      }
      i += 2;
      continue;
    }
    if (closeToken === "$$" && ch === "$" && input[i + 1] === "$") {
      return i;
    }
    i++;
  }
  return -1;
}

function findInlineParenClose(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\n" && input[i + 1] === "\n") {
      return -1;
    }
    if (ch === "\\") {
      if (input[i + 1] === ")") {
        return i;
      }
      i += 2;
      continue;
    }
    i++;
  }
  return -1;
}

function findInlineDollarClose(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\n" || ch === "\r" || ch === "`") {
      return -1;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$") {
      if (input[i + 1] === "$") {
        return -1;
      }
      if (i === start) {
        return -1;
      }
      const prev = input[i - 1];
      const next = input[i + 1];
      if (INLINE_WS_RE.test(prev)) {
        return -1;
      }
      if (next !== undefined && (ASCII_ALNUM_RE.test(next) || next === "$")) {
        return -1;
      }
      return i;
    }
    i++;
  }
  return -1;
}

function formatBlockMath(
  innerRaw: string,
  linePrefix: string,
  hasLeadingContent: boolean,
  hasTrailingContent: boolean
): string {
  const trimmed = innerRaw.replace(/^\r?\n/, "").replace(/\r?\n[ \t>]*$/, "").trim();
  const normalizedLines = trimmed
    .split(/\r?\n/)
    .map((line) => {
      if (!linePrefix) return line;
      if (line.startsWith(linePrefix)) return line;
      return `${linePrefix}${line.trimStart()}`;
    })
    .join("\n");

  const lead = hasLeadingContent ? `\n${linePrefix}` : "";
  const trail = hasTrailingContent ? `\n${linePrefix}` : "";
  return `${lead}$$\n${normalizedLines}\n${linePrefix}$$${trail}`;
}

function getLineContext(input: string, pos: number): {
  linePrefix: string;
  hasLeadingContent: boolean;
} {
  const lineStart = input.lastIndexOf("\n", pos - 1) + 1;
  const before = input.slice(lineStart, pos);
  const { prefix, rest } = parseLinePrefix(before);
  const indentMatch = rest.match(/^[ \t]*/);
  const indent = indentMatch ? indentMatch[0] : "";
  const hasLeadingContent = rest.trim().length > 0;
  return {
    linePrefix: prefix + (hasLeadingContent ? "" : indent),
    hasLeadingContent,
  };
}

function hasTrailingNonSpaceOnLine(input: string, posAfterClose: number): boolean {
  let i = posAfterClose;
  while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
    if (input[i] !== " " && input[i] !== "\t") {
      return true;
    }
    i++;
  }
  return false;
}

function isInsideTableRow(input: string, openPos: number, closeEnd: number): boolean {
  if (input.slice(openPos, closeEnd).includes("\n")) {
    return false;
  }
  const lineStart = input.lastIndexOf("\n", openPos - 1) + 1;
  const nlIdx = input.indexOf("\n", closeEnd);
  const lineEnd = nlIdx === -1 ? input.length : nlIdx;
  const before = input.slice(lineStart, openPos);
  const after = input.slice(closeEnd, lineEnd);
  return before.includes("|") && after.includes("|");
}

function skipHorizontalSpaces(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) {
    i++;
  }
  return i;
}

/**
 * Normalizes LaTeX math delimiters in Markdown before `remark-math` runs:
 * - Preserves fenced code blocks and inline code spans verbatim.
 * - Converts `\[...\]` and single-line `$$...$$` into multiline `$$` display blocks.
 * - Converts `\(...\)` into inline `$...$` (or `$$ ... $$` if it contains `\$`).
 * - Applies Pandoc/coding-agent-safe boundary checks to single `$...$` so currency
 *   (`$5 and $10`) and shell variables (`$HOME/$USER`) are escaped as `\$` instead of
 *   being misparsed as math.
 */
export function preprocessMarkdownMath(markdown: string): string {
  if (!hasPotentialMath(markdown)) {
    return markdown;
  }

  const out: string[] = [];
  let i = 0;
  let activeFence: FenceInfo | null = null;
  let atLineStart = true;

  while (i < markdown.length) {
    if (atLineStart) {
      const nlIdx = markdown.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? markdown.length : nlIdx;
      const line = markdown.slice(i, lineEnd);

      if (activeFence) {
        out.push(line);
        if (nlIdx !== -1) out.push("\n");
        if (isFenceClose(line, activeFence)) {
          activeFence = null;
        }
        i = nlIdx === -1 ? markdown.length : nlIdx + 1;
        atLineStart = true;
        continue;
      }

      const opened = matchFenceOpen(line);
      if (opened) {
        activeFence = opened;
        out.push(line);
        if (nlIdx !== -1) out.push("\n");
        i = nlIdx === -1 ? markdown.length : nlIdx + 1;
        atLineStart = true;
        continue;
      }
    }

    const ch = markdown[i];

    if (ch === "\n") {
      out.push("\n");
      i++;
      atLineStart = true;
      continue;
    }

    atLineStart = false;

    // Inline code spans (`...`, ``...``, etc.) — preserve verbatim.
    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < markdown.length && markdown[i + tickCount] === "`") {
        tickCount++;
      }
      let search = i + tickCount;
      let closePos = -1;
      while (search < markdown.length) {
        if (markdown[search] === "`") {
          let run = 0;
          while (search + run < markdown.length && markdown[search + run] === "`") {
            run++;
          }
          if (run === tickCount) {
            closePos = search + run;
            break;
          }
          search += run;
          continue;
        }
        search++;
      }
      if (closePos !== -1) {
        out.push(markdown.slice(i, closePos));
        i = closePos;
      } else {
        out.push(markdown.slice(i, i + tickCount));
        i += tickCount;
      }
      continue;
    }

    // Backslash escapes and `\(...\)` / `\[...\]`.
    if (ch === "\\") {
      const next = markdown[i + 1];
      if (next === "\\" || next === "$") {
        out.push(ch, next);
        i += 2;
        continue;
      }
      if (next === "[") {
        const closeIdx = findBlockClose(markdown, i + 2, "\\]");
        if (closeIdx !== -1) {
          const inner = markdown.slice(i + 2, closeIdx);
          if (inner.trim().length > 0) {
            if (isInsideTableRow(markdown, i, closeIdx + 2)) {
              const trimmed = inner.trim();
              out.push(trimmed.includes("$") ? `$$ ${trimmed} $$` : `$${trimmed}$`);
              i = closeIdx + 2;
              continue;
            }
            const { linePrefix, hasLeadingContent } = getLineContext(markdown, i);
            const hasTrailing = hasTrailingNonSpaceOnLine(markdown, closeIdx + 2);
            out.push(formatBlockMath(inner, linePrefix, hasLeadingContent, hasTrailing));
            i = hasTrailing ? skipHorizontalSpaces(markdown, closeIdx + 2) : closeIdx + 2;
            continue;
          }
        }
      }
      if (next === "(") {
        const closeIdx = findInlineParenClose(markdown, i + 2);
        if (closeIdx !== -1) {
          const inner = markdown.slice(i + 2, closeIdx).trim();
          if (inner.length > 0) {
            out.push(inner.includes("$") ? `$$ ${inner} $$` : `$${inner}$`);
            i = closeIdx + 2;
            continue;
          }
        }
      }
      out.push(ch);
      i++;
      continue;
    }

    // Dollar-delimited math (`$$...$$` and `$...$`).
    if (ch === "$") {
      let run = 0;
      while (i + run < markdown.length && markdown[i + run] === "$") {
        run++;
      }

      if (run >= 3) {
        out.push("\\$".repeat(run));
        i += run;
        continue;
      }

      if (run === 2) {
        const closeIdx = findBlockClose(markdown, i + 2, "$$");
        if (closeIdx !== -1) {
          const inner = markdown.slice(i + 2, closeIdx);
          if (inner.trim().length > 0) {
            if (isInsideTableRow(markdown, i, closeIdx + 2)) {
              const trimmed = inner.trim();
              out.push(trimmed.includes("$") ? `$$ ${trimmed} $$` : `$${trimmed}$`);
              i = closeIdx + 2;
              continue;
            }
            const { linePrefix, hasLeadingContent } = getLineContext(markdown, i);
            const hasTrailing = hasTrailingNonSpaceOnLine(markdown, closeIdx + 2);
            out.push(formatBlockMath(inner, linePrefix, hasLeadingContent, hasTrailing));
            i = hasTrailing ? skipHorizontalSpaces(markdown, closeIdx + 2) : closeIdx + 2;
            continue;
          }
        }
        // Unclosed or empty `$$` — escape so remark-math does not pair it with a later `$`.
        out.push("\\$\\$");
        i += 2;
        continue;
      }

      // Single `$` inline math candidate.
      const prev = i > 0 ? markdown[i - 1] : undefined;
      const next = markdown[i + 1];
      const validOpen =
        (prev === undefined || !ASCII_ALNUM_RE.test(prev)) &&
        next !== undefined &&
        !INLINE_WS_RE.test(next);

      if (validOpen) {
        const closeIdx = findInlineDollarClose(markdown, i + 1);
        if (closeIdx !== -1) {
          const inner = markdown.slice(i + 1, closeIdx);
          out.push(inner.includes("$") ? `$$ ${inner} $$` : `$${inner}$`);
          i = closeIdx + 1;
          continue;
        }
      }

      // Not a valid inline math span — escape as `\$` so CommonMark renders literal `$`.
      out.push("\\$");
      i++;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}
