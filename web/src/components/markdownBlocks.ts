/**
 * O(N) linear-time Markdown block splitter for incremental streaming rendering.
 *
 * Design invariants:
 * - Zero backtracking regexes (ReDoS-safe, strictly O(N) over input length).
 * - Respects CommonMark code fences (``` / ~~~, >=3 chars, blockquote depth),
 *   multiline display math blocks ($$...$$ and \[...\]), GFM tables,
 *   and loose lists (keeps ordered/unordered list items separated by blank lines
 *   in the same block so numbering and loose-list HTML match full-document parse).
 * - Detects reference-style link definitions (`[id]: url`) and footnote
 *   definitions (`[^id]: text`) outside fences/math and falls back to a single
 *   document block so cross-block references never break.
 */

export interface SplitMarkdownBlocksResult {
  blocks: string[];
  fallbackWholeDoc: boolean;
}

interface FenceState {
  char: "`" | "~";
  length: number;
  blockquoteDepth: number;
}

function stripBlockquotePrefix(line: string): { blockquoteDepth: number; rest: string } {
  let pos = 0;
  let blockquoteDepth = 0;
  const len = line.length;
  while (pos < len) {
    let spaces = 0;
    while (pos + spaces < len && line[pos + spaces] === " " && spaces < 3) {
      spaces++;
    }
    if (pos + spaces < len && line[pos + spaces] === ">") {
      blockquoteDepth++;
      pos += spaces + 1;
      if (pos < len && line[pos] === " ") {
        pos++;
      }
      continue;
    }
    break;
  }
  return { blockquoteDepth, rest: line.slice(pos) };
}

function countLeadingSpaces(s: string, max: number): number {
  let n = 0;
  while (n < s.length && n < max && s[n] === " ") {
    n++;
  }
  return n;
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      return false;
    }
  }
  return true;
}

function matchFenceOpen(line: string): FenceState | null {
  const { blockquoteDepth, rest } = stripBlockquotePrefix(line);
  const spaces = countLeadingSpaces(rest, 4);
  if (spaces > 3 || spaces >= rest.length) return null;
  const ch = rest[spaces];
  if (ch !== "`" && ch !== "~") return null;
  let count = 0;
  while (spaces + count < rest.length && rest[spaces + count] === ch) {
    count++;
  }
  if (count < 3) return null;
  // CommonMark: backtick fence info string cannot contain backticks.
  if (ch === "`") {
    for (let i = spaces + count; i < rest.length; i++) {
      if (rest[i] === "`") return null;
    }
  }
  return { char: ch, length: count, blockquoteDepth };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const { blockquoteDepth, rest } = stripBlockquotePrefix(line);
  if (blockquoteDepth < fence.blockquoteDepth) return false;
  const spaces = countLeadingSpaces(rest, 4);
  if (spaces > 3 || spaces >= rest.length) return false;
  if (rest[spaces] !== fence.char) return false;
  let count = 0;
  while (spaces + count < rest.length && rest[spaces + count] === fence.char) {
    count++;
  }
  if (count < fence.length) return false;
  for (let i = spaces + count; i < rest.length; i++) {
    const c = rest[i];
    if (c !== " " && c !== "\t" && c !== "\r") return false;
  }
  return true;
}

function matchMathBlockOpen(line: string): "$$" | "\\[" | null {
  const { rest } = stripBlockquotePrefix(line);
  const trimmed = rest.trim();
  if (trimmed.startsWith("$$")) {
    // Single-line `$$ ... $$` opens and closes on the same line.
    if (trimmed.length >= 4 && trimmed.endsWith("$$")) {
      return null;
    }
    // Check if there's another `$$` after index 2 on the same line.
    if (trimmed.indexOf("$$", 2) !== -1) {
      return null;
    }
    return "$$";
  }
  if (trimmed.startsWith("\\[")) {
    if (trimmed.indexOf("\\]", 2) !== -1) {
      return null;
    }
    return "\\[";
  }
  return null;
}

function isMathBlockClose(line: string, mathKind: "$$" | "\\["): boolean {
  const { rest } = stripBlockquotePrefix(line);
  const trimmed = rest.trim();
  if (mathKind === "$$") {
    return trimmed.includes("$$");
  }
  return trimmed.includes("\\]");
}

/**
 * Linear-time detection of CommonMark link reference definitions (`[label]: url`)
 * and GFM footnote definitions (`[^label]: text`).
 */
function isReferenceOrFootnoteDefinition(line: string): boolean {
  const { rest } = stripBlockquotePrefix(line);
  const spaces = countLeadingSpaces(rest, 4);
  if (spaces > 3 || spaces >= rest.length) return false;
  if (rest[spaces] !== "[") return false;

  // Scan forward for unescaped `]:`
  for (let i = spaces + 1; i < rest.length - 1; i++) {
    const ch = rest[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      return false;
    }
    if (ch === "]") {
      if (rest[i + 1] === ":" && i > spaces + 1) {
        return true;
      }
      return false;
    }
  }
  return false;
}

type ListKind = "ul" | "ol" | null;

function detectListMarker(line: string): ListKind {
  let pos = 0;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    pos++;
  }
  if (pos >= line.length) return null;
  const ch = line[pos];
  // Unordered list: `- `, `* `, `+ ` (or marker alone at EOL)
  if (ch === "-" || ch === "*" || ch === "+") {
    const next = line[pos + 1];
    if (next === " " || next === "\t") {
      // Avoid confusing thematic break `---` / `***` / `- - -` with list items.
      let allMarkerOrSpace = true;
      let markerCount = 0;
      for (let i = pos; i < line.length; i++) {
        const c = line[i];
        if (c === ch) {
          markerCount++;
        } else if (c !== " " && c !== "\t" && c !== "\r") {
          allMarkerOrSpace = false;
          break;
        }
      }
      if (allMarkerOrSpace && markerCount >= 3) {
        return null;
      }
      return "ul";
    }
    return null;
  }
  // Ordered list: 1..9 digits followed by `.` or `)` and space/tab
  if (ch >= "0" && ch <= "9") {
    let digits = 0;
    while (pos + digits < line.length && digits < 9) {
      const c = line[pos + digits]!;
      if (c >= "0" && c <= "9") {
        digits++;
      } else {
        break;
      }
    }
    const delim = line[pos + digits];
    const after = line[pos + digits + 1];
    if ((delim === "." || delim === ")") && (after === " " || after === "\t")) {
      return "ol";
    }
  }
  return null;
}

function isIndentedContinuation(line: string): boolean {
  if (line.length === 0) return false;
  if (line[0] === "\t") return true;
  return line.length >= 2 && line[0] === " " && line[1] === " ";
}

function isFourSpaceIndented(line: string): boolean {
  if (line.length === 0) return false;
  if (line[0] === "\t") return true;
  return (
    line.length >= 4 &&
    line[0] === " " &&
    line[1] === " " &&
    line[2] === " " &&
    line[3] === " "
  );
}

/**
 * Splits `markdown` into independent top-level blocks in O(N) time.
 * Every block except the final block (while streaming) is immutable ("sealed")
 * and safe to memoize independently.
 */
export function splitMarkdownBlocks(
  markdown: string,
  _isStreaming = false
): SplitMarkdownBlocksResult {
  if (!markdown) {
    return { blocks: [], fallbackWholeDoc: false };
  }

  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let blockListKind: ListKind = null;
  let activeFence: FenceState | null = null;
  let activeMath: "$$" | "\\[" | null = null;

  const flush = () => {
    if (buf.length > 0) {
      blocks.push(buf.join("\n"));
      buf = [];
      blockListKind = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (activeFence) {
      buf.push(line);
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }

    if (activeMath) {
      if (isBlankLine(line)) {
        // markdownMath.ts terminates block math search on blank lines; reset safely.
        activeMath = null;
      } else {
        buf.push(line);
        if (isMathBlockClose(line, activeMath)) {
          activeMath = null;
        }
        continue;
      }
    }

    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      activeFence = fenceOpen;
      buf.push(line);
      continue;
    }

    const mathOpen = matchMathBlockOpen(line);
    if (mathOpen) {
      activeMath = mathOpen;
      buf.push(line);
      continue;
    }

    if (isReferenceOrFootnoteDefinition(line)) {
      return { blocks: [markdown], fallbackWholeDoc: true };
    }

    if (isBlankLine(line)) {
      if (buf.length === 0) {
        continue;
      }
      // Look ahead past consecutive blank lines to see if a loose list continues.
      let nextIdx = i + 1;
      while (nextIdx < lines.length && isBlankLine(lines[nextIdx]!)) {
        nextIdx++;
      }
      if (nextIdx >= lines.length) {
        // Trailing blank lines at EOF: stop without appending them to buf so a
        // block's text stays identical when the next block starts streaming.
        break;
      }
      const nextLine = lines[nextIdx]!;
      const nextListKind = detectListMarker(nextLine);
      // Keep ordered loose lists in one block so numbering never resets, and keep
      // indented continuations (nested lists / paragraphs / code blocks) attached
      // to their parent bullet. Independent top-level unordered bullets separated
      // by blank lines can safely seal individually so long bulleted LLM streams
      // parse in O(1) per bullet.
      const continuesLooseList =
        blockListKind === "ol"
          ? nextListKind === "ol" || isIndentedContinuation(nextLine)
          : blockListKind === "ul"
            ? isIndentedContinuation(nextLine)
            : false;
      const continuesIndentedCode =
        blockListKind === null &&
        isFourSpaceIndented(buf[0]!) &&
        isFourSpaceIndented(nextLine);
      if (continuesLooseList || continuesIndentedCode) {
        // Loose list or indented code block continuation: keep in the same block!
        for (let k = i; k < nextIdx; k++) {
          buf.push(lines[k]!);
        }
        i = nextIdx - 1;
        continue;
      }

      // Safe top-level boundary: seal current block.
      flush();
      i = nextIdx - 1;
      continue;
    }

    if (buf.length === 0) {
      blockListKind = detectListMarker(line);
    } else if (blockListKind === null) {
      // A paragraph immediately followed by a list (tight) can stay together;
      // mark list kind so a subsequent loose list item stays attached.
      const marker = detectListMarker(line);
      if (marker !== null) {
        blockListKind = marker;
      }
    }
    buf.push(line);
  }

  flush();
  return { blocks, fallbackWholeDoc: false };
}
