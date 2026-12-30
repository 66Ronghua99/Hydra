/**
 * Pure, Hermes-safe Markdown block & inline parser for native mobile rendering.
 *
 * Splits fenced code blocks cleanly (including unclosed fences during live
 * token streaming) so `MobileMarkdownView` can render every code block inside
 * an independent horizontal `ScrollView` without overflowing the phone width.
 */

export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "link"; label: string; url: string };

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3; spans: InlineSpan[] }
  | { kind: "code"; language: string; code: string; streaming?: boolean }
  | { kind: "blockquote"; spans: InlineSpan[] }
  | { kind: "list"; ordered: boolean; items: InlineSpan[][] }
  | { kind: "hr" }
  | { kind: "paragraph"; spans: InlineSpan[] };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const HEADING_RE = /^ {0,3}(#{1,3})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^ {0,3}(?:[-*_]\s*){3,}$/;
const BULLET_RE = /^ {0,3}[-*+]\s+(.*)$/;
const ORDERED_RE = /^ {0,3}(\d+)\.\s+(.*)$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;

function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mailto:")
  );
}

export function parseInlineMarkdown(input: string): InlineSpan[] {
  if (!input) return [];
  const spans: InlineSpan[] = [];
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      spans.push({ kind: "text", text: input.slice(plainStart, end) });
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Inline code: `...`
    if (ch === "`") {
      const close = input.indexOf("`", i + 1);
      if (close > i + 1) {
        flushPlain(i);
        spans.push({ kind: "code", text: input.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    // Bold: **...**
    if (ch === "*" && input[i + 1] === "*") {
      const close = input.indexOf("**", i + 2);
      if (close > i + 2) {
        flushPlain(i);
        spans.push({ kind: "bold", text: input.slice(i + 2, close) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    }

    // Italic: *...* (single asterisk, not followed by space)
    if (ch === "*" && input[i + 1] && input[i + 1] !== "*" && input[i + 1] !== " ") {
      const close = input.indexOf("*", i + 1);
      if (close > i + 1 && input[close - 1] !== " ") {
        flushPlain(i);
        spans.push({ kind: "italic", text: input.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }

    // Link: [label](url)
    if (ch === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = input.slice(i + 1, closeBracket);
          const url = input.slice(closeBracket + 2, closeParen).trim();
          if (isSafeLinkUrl(url)) {
            flushPlain(i);
            spans.push({ kind: "link", label, url });
            i = closeParen + 1;
            plainStart = i;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  flushPlain(input.length);
  return spans;
}

export function parseMobileMarkdown(markdown: string): MarkdownBlock[] {
  if (!markdown || !markdown.trim()) return [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (!line.trim()) {
      idx += 1;
      continue;
    }

    // Fenced code block (supports streaming unclosed fences gracefully)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1]!;
      const fenceChar = fenceChars[0]!;
      const fenceLen = fenceChars.length;
      const language = (fenceMatch[2] ?? "").trim();
      const codeLines: string[] = [];
      idx += 1;
      let closed = false;
      while (idx < lines.length) {
        const cur = lines[idx]!;
        const trimmed = cur.trim();
        if (
          trimmed.length >= fenceLen &&
          [...trimmed].every((c) => c === fenceChar) &&
          cur.length - cur.trimStart().length <= 3
        ) {
          closed = true;
          idx += 1;
          break;
        }
        codeLines.push(cur);
        idx += 1;
      }
      blocks.push({
        kind: "code",
        language,
        code: codeLines.join("\n"),
        streaming: !closed,
      });
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: "hr" });
      idx += 1;
      continue;
    }

    // Heading (# / ## / ###)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(3, Math.max(1, headingMatch[1]!.length)) as 1 | 2 | 3;
      blocks.push({
        kind: "heading",
        level,
        spans: parseInlineMarkdown(headingMatch[2]!),
      });
      idx += 1;
      continue;
    }

    // Blockquote
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (idx < lines.length) {
        const m = QUOTE_RE.exec(lines[idx]!);
        if (!m) break;
        quoteLines.push(m[1]!);
        idx += 1;
      }
      blocks.push({
        kind: "blockquote",
        spans: parseInlineMarkdown(quoteLines.join("\n")),
      });
      continue;
    }

    // Unordered or ordered list
    const bulletMatch = BULLET_RE.exec(line);
    const orderedMatch = !bulletMatch ? ORDERED_RE.exec(line) : null;
    if (bulletMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const items: InlineSpan[][] = [];
      while (idx < lines.length) {
        const cur = lines[idx]!;
        const m = ordered ? ORDERED_RE.exec(cur) : BULLET_RE.exec(cur);
        if (!m) break;
        const itemText = ordered ? m[2]! : m[1]!;
        items.push(parseInlineMarkdown(itemText));
        idx += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph (accumulate lines until next block boundary or empty line)
    const paraLines: string[] = [line];
    idx += 1;
    while (idx < lines.length) {
      const cur = lines[idx]!;
      if (
        !cur.trim() ||
        FENCE_OPEN_RE.test(cur) ||
        HR_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        QUOTE_RE.test(cur) ||
        BULLET_RE.test(cur) ||
        ORDERED_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      idx += 1;
    }
    blocks.push({
      kind: "paragraph",
      spans: parseInlineMarkdown(paraLines.join("\n")),
    });
  }

  return blocks;
}
