import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BoundedLRUCache } from "./lruCache.js";
import { splitMarkdownBlocks } from "./markdownBlocks.js";
import { MarkdownContent, classifyMarkdownHref } from "./MarkdownContent.js";
import { preprocessMarkdownMath } from "./markdownMath.js";
import {
  clearMathHtmlCache,
  getMathHtmlCacheSize,
  renderMathHtml,
} from "./MathExpression.js";
import {
  buildMermaidConfig,
  clearMermaidSvgCache,
  getMermaidSvgCacheSize,
} from "./MermaidBlock.js";

describe("splitMarkdownBlocks", () => {
  it("keeps fenced code blocks intact across blank lines (backticks, tildes, 4+ backticks, blockquotes)", () => {
    const md = [
      "Intro paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "~~~~md",
      "```nested",
      "inner",
      "```",
      "~~~~",
      "",
      "````md",
      "```ts",
      "code()",
      "```",
      "",
      "still inside 4-backtick fence",
      "````",
      "",
      "> ```py",
      "> def f():",
      ">",
      ">     return 1",
      "> ```",
      "",
      "Final paragraph.",
    ].join("\n");

    const { blocks, fallbackWholeDoc } = splitMarkdownBlocks(md);
    expect(fallbackWholeDoc).toBe(false);
    expect(blocks).toHaveLength(6);
    expect(blocks[0]).toBe("Intro paragraph.");
    expect(blocks[1]).toContain("const a = 1;\n\nconst b = 2;");
    expect(blocks[2]).toContain("```nested");
    expect(blocks[3]).toContain("still inside 4-backtick fence");
    expect(blocks[4]).toContain(">     return 1");
    expect(blocks[5]).toBe("Final paragraph.");
  });

  it("keeps unclosed fences, tables, and display math blocks intact during streaming", () => {
    const unclosedFence = "Header\n\n```ts\nconst x = 1;\n\nconst y = 2;";
    const fenceRes = splitMarkdownBlocks(unclosedFence, true);
    expect(fenceRes.blocks).toEqual([
      "Header",
      "```ts\nconst x = 1;\n\nconst y = 2;",
    ]);

    const unclosedTable =
      "Summary\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n| 3 |";
    const tableRes = splitMarkdownBlocks(unclosedTable, true);
    expect(tableRes.blocks).toEqual([
      "Summary",
      "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n| 3 |",
    ]);

    const unclosedMath = "Formula:\n\n$$\n\\sum_{i=1}^{n} x_i\n+ y";
    const mathRes = splitMarkdownBlocks(unclosedMath, true);
    expect(mathRes.blocks).toEqual([
      "Formula:",
      "$$\n\\sum_{i=1}^{n} x_i\n+ y",
    ]);

    const bracketMath = "Before\n\n\\[\na^2 + b^2 = c^2\n\\]\n\nAfter";
    const bracketRes = splitMarkdownBlocks(bracketMath);
    expect(bracketRes.blocks).toEqual([
      "Before",
      "\\[\na^2 + b^2 = c^2\n\\]",
      "After",
    ]);
  });

  it("preserves loose ordered/unordered lists, nested fenced code, and 4-space indented code blocks", () => {
    const looseOrdered = [
      "1. First item",
      "",
      "   ```ts",
      "   const x = 1;",
      "   ```",
      "",
      "2. Second item",
      "",
      "3. Third item",
      "",
      "After list.",
    ].join("\n");
    const olRes = splitMarkdownBlocks(looseOrdered);
    expect(olRes.blocks).toHaveLength(2);
    expect(olRes.blocks[0]).toContain("1. First item");
    expect(olRes.blocks[0]).toContain("3. Third item");
    expect(olRes.blocks[1]).toBe("After list.");

    const ulWithContinuation =
      "- alpha\n\n  indented continuation paragraph\n\n- beta\n\nOutro";
    const ulRes = splitMarkdownBlocks(ulWithContinuation);
    expect(ulRes.blocks).toEqual([
      "- alpha\n\n  indented continuation paragraph",
      "- beta",
      "Outro",
    ]);

    const indentedCode = "    line1\n\n    line2\n\nParagraph";
    const indentRes = splitMarkdownBlocks(indentedCode);
    expect(indentRes.blocks).toEqual(["    line1\n\n    line2", "Paragraph"]);
  });

  it("falls back to whole-document mode for reference-style links and footnotes (including in blockquotes)", () => {
    const refDoc = "See [Hydra docs][hydra].\n\nMore text.\n\n[hydra]: https://example.com/hydra";
    const refRes = splitMarkdownBlocks(refDoc);
    expect(refRes.fallbackWholeDoc).toBe(true);
    expect(refRes.blocks).toEqual([refDoc]);

    const fnDoc = "Claim with note[^1].\n\nParagraph.\n\n[^1]: Footnote body.";
    const fnRes = splitMarkdownBlocks(fnDoc);
    expect(fnRes.fallbackWholeDoc).toBe(true);
    expect(fnRes.blocks).toEqual([fnDoc]);

    const bqRefDoc = "Quote ref [a][b].\n\n> [b]: https://example.com/b";
    const bqRefRes = splitMarkdownBlocks(bqRefDoc);
    expect(bqRefRes.fallbackWholeDoc).toBe(true);
    expect(bqRefRes.blocks).toEqual([bqRefDoc]);
  });

  it("does not misclassify currency, shell variables, or code-fenced ref definitions", () => {
    const md = [
      "Cost is $5 and $10; env is $HOME/$USER.",
      "",
      "```md",
      "[not-a-ref]: https://example.com",
      "```",
      "",
      "Done.",
    ].join("\n");
    const res = splitMarkdownBlocks(md);
    expect(res.fallbackWholeDoc).toBe(false);
    expect(res.blocks).toHaveLength(3);
    expect(res.blocks[0]).toBe("Cost is $5 and $10; env is $HOME/$USER.");
  });

  it("maintains strict byte-for-byte immutability of sealed prefix blocks across streaming chunks", () => {
    const full = [
      "## Section 1",
      "",
      "First paragraph with `code` and $x^2$.",
      "",
      "```ts",
      "export function add(a: number, b: number) {",
      "  return a + b;",
      "}",
      "```",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      "| Latency | 1.2ms |",
      "",
      "Closing paragraph.",
    ].join("\n");

    let prevBlocks: string[] = [];
    for (let cut = 10; cut <= full.length; cut += 17) {
      const slice = full.slice(0, cut);
      const { blocks } = splitMarkdownBlocks(slice, cut < full.length);
      // Every sealed block from the previous chunk (except the old tail) must remain identical.
      const sealedCount = Math.max(0, prevBlocks.length - 1);
      for (let i = 0; i < sealedCount; i++) {
        expect(blocks[i]).toBe(prevBlocks[i]);
      }
      prevBlocks = blocks;
    }
    expect(prevBlocks.length).toBeGreaterThanOrEqual(4);
  });

  it("runs in linear time on pathological 100KB adversarial inputs (ReDoS guard)", () => {
    const evil =
      `${"[".repeat(25_000)}\n\n` +
      `${"`".repeat(25_000)}\n\n` +
      `${"$".repeat(25_000)}\n\n` +
      `${"> ".repeat(12_500)}end`;
    const t0 = performance.now();
    const res = splitMarkdownBlocks(evil);
    const elapsedMs = performance.now() - t0;
    expect(res.blocks.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe("MarkdownContent equivalence and security invariants", () => {
  it("renders identical semantic structure to single-pass ReactMarkdown and neutralizes XSS href/src", () => {
    const doc = [
      "# Performance Report",
      "",
      "Check [safe link](https://example.com/docs) and [file link](src/app.ts#L10) and [xss](javascript:alert(1)).",
      "",
      "1. First loose item",
      "",
      "2. Second loose item",
      "",
      "| Col1 | Col2 |",
      "| --- | --- |",
      "| a | b |",
      "",
      "> Quoted line 1",
      ">",
      "> Quoted line 2",
      "",
      "![bad-img](javascript:alert(1)) ![ok-img](https://example.com/ok.png)",
    ].join("\n");

    const html = renderToStaticMarkup(
      <MarkdownContent
        markdown={doc}
        projectPath="/workspace/proj"
        isStreaming={false}
        onOpenFileLink={() => {}}
      />
    );

    // Loose ordered list stays a single <ol> with both items (no numbering reset).
    expect(html.match(/<ol\b/g)).toHaveLength(1);
    expect(html).toContain("First loose item");
    expect(html).toContain("Second loose item");
    // Table & blockquote preserved cleanly.
    expect(html).toContain("<table");
    expect(html.match(/<blockquote\b/g)).toHaveLength(1);
    // External link safe, file link becomes button, XSS javascript: href & img src neutralized.
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain("<button");
    expect(html).not.toContain("javascript:alert");
    expect(html).toContain('src="https://example.com/ok.png"');

    // Reference-style link resolves identically via whole-doc fallback.
    const refDoc = "Read [Ref Target][r1].\n\nOther block.\n\n[r1]: https://example.com/ref";
    const refHtml = renderToStaticMarkup(
      <MarkdownContent
        markdown={refDoc}
        projectPath="/workspace/proj"
        isStreaming={false}
        onOpenFileLink={() => {}}
      />
    );
    const singlePassRefHtml = renderToStaticMarkup(
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]}>
        {preprocessMarkdownMath(refDoc)}
      </ReactMarkdown>
    );
    expect(refHtml).toContain('href="https://example.com/ref"');
    expect(singlePassRefHtml).toContain('href="https://example.com/ref"');

    // Control characters remain inert.
    expect(classifyMarkdownHref("https://example.com/\u0000bad", "/workspace/proj")).toEqual({
      kind: "inert",
    });
  });
});

describe("BoundedLRUCache & Math/Mermaid caches", () => {
  beforeEach(() => {
    clearMathHtmlCache();
    clearMermaidSvgCache();
  });

  it("evicts least-recently-used entries by maxEntries and maxBytes and ignores oversized items", () => {
    const cache = new BoundedLRUCache<string, string>({
      maxEntries: 2,
      maxBytes: 10,
      sizeOf: (v) => v.length,
    });

    cache.set("a", "1234");
    cache.set("b", "5678");
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(8);

    // Access "a" so "b" becomes LRU.
    expect(cache.get("a")).toBe("1234");
    cache.set("c", "90");
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);

    // Byte cap eviction: adding 8-byte item evicts oldest to fit <= 10 bytes.
    cache.set("d", "abcdefgh");
    expect(cache.has("a")).toBe(false);
    expect(cache.has("c")).toBe(true);
    expect(cache.has("d")).toBe(true);
    expect(cache.byteSize).toBe(10);

    // Single item larger than maxBytes does not thrash cache.
    cache.set("huge", "12345678901");
    expect(cache.has("huge")).toBe(false);
    expect(cache.has("d")).toBe(true);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.byteSize).toBe(0);
  });

  it("caches KaTeX HTML by (displayMode, trimmedTeX) and skips redundant renders", () => {
    const renderToString = vi.fn((tex: string, opts: { displayMode: boolean }) => {
      return `<span data-mode="${opts.displayMode ? "D" : "I"}">${tex}</span>`;
    });
    const renderer = { renderToString };

    const r1 = renderMathHtml(renderer, " x^2 + y^2 ", false, false);
    const r2 = renderMathHtml(renderer, "x^2 + y^2", false, true);
    const r3 = renderMathHtml(renderer, "x^2 + y^2", true, false);

    expect(r1).toEqual({ ok: true, html: '<span data-mode="I">x^2 + y^2</span>' });
    expect(r2).toEqual(r1);
    expect(r3).toEqual({ ok: true, html: '<span data-mode="D">x^2 + y^2</span>' });
    // Inline repeat hit cache; display mode rendered separately.
    expect(renderToString).toHaveBeenCalledTimes(2);
    expect(getMathHtmlCacheSize()).toBe(2);
  });

  it("does not cache KaTeX error fallback HTML so streaming flicker protection is never poisoned", () => {
    const renderToString = vi.fn((tex: string, opts: { throwOnError: boolean }) => {
      if (opts.throwOnError) {
        throw new Error("KaTeX parse error");
      }
      return `<span class="katex-error" title="ParseError">${tex}</span>`;
    });
    const renderer = { renderToString };

    // Non-streaming render returns KaTeX red error fallback HTML, but MUST NOT cache it.
    const nonStreaming = renderMathHtml(renderer, "\\frac{1}{", false, false);
    expect(nonStreaming.ok).toBe(true);
    expect(getMathHtmlCacheSize()).toBe(0);

    // Subsequent streaming render with same partial TeX must miss cache and return { ok: false }.
    const streaming = renderMathHtml(renderer, "\\frac{1}{", false, true);
    expect(streaming).toEqual({ ok: false });
    expect(renderToString).toHaveBeenCalledTimes(2);
  });

  it("keeps Mermaid strict security config and theme isolation", () => {
    const darkCfg = buildMermaidConfig("dark");
    const lightCfg = buildMermaidConfig("light");
    expect(darkCfg.securityLevel).toBe("strict");
    expect(darkCfg.htmlLabels).toBe(false);
    expect(darkCfg.theme).toBe("dark");
    expect(lightCfg.securityLevel).toBe("strict");
    expect(lightCfg.htmlLabels).toBe(false);
    expect(lightCfg.theme).toBe("default");
    expect(getMermaidSvgCacheSize()).toBe(0);
  });
});
