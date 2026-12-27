import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent, classifyMarkdownHref } from "./MarkdownContent.js";

describe("MarkdownContent", () => {
  it("is memoized to prevent parent re-renders from remounting horizontal scroll containers", () => {
    const memoSymbol = Symbol.for("react.memo");
    expect((MarkdownContent as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
  });

  it("renders horizontally scrollable code blocks and tables with overscroll-x-contain", () => {
    const md = [
      "```ts",
      "const veryLongLine = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';",
      "```",
      "",
      "| ColA | ColB |",
      "| --- | --- |",
      "| val1 | val2 |",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/tmp/proj",
        onOpenFileLink: () => {},
      })
    );

    expect(html).toContain("overflow-x-auto overscroll-x-contain");
    expect(html).toContain("<pre");
    expect(html).toContain("<table");
  });

  it("renders mermaid fenced blocks with diagram toolbar and raw fallback without affecting other code blocks", () => {
    const md = [
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "Inline `mermaid` stays inline.",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/tmp/proj",
        isStreaming: true,
        onOpenFileLink: () => {},
      })
    );

    expect(html).toContain(">mermaid</span>");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Diagram");
    expect(html).toContain("Source");
    expect(html).toContain("Copy");
    expect(html).toContain("Expand");
    expect(html).toContain("overflow-x-auto overscroll-x-contain");
    expect(html).toContain("graph TD");
    expect(html).toContain("ts (1 lines)");
    expect(html).not.toContain("mermaid-parse-error");
  });

  it("classifies file links, external links, and rejects unsafe schemes", () => {
    expect(classifyMarkdownHref("https://example.com", "/tmp/proj")).toEqual({
      kind: "external",
      href: "https://example.com",
    });
    expect(classifyMarkdownHref("javascript:alert(1)", "/tmp/proj")).toEqual({
      kind: "inert",
    });
    expect(classifyMarkdownHref("https://example.com/\u0007bad", "/tmp/proj")).toEqual({
      kind: "inert",
    });
    const fileRes = classifyMarkdownHref("file:///tmp/proj/src/app.ts#L10-L20", "/tmp/proj");
    expect(fileRes.kind).toBe("file");
  });

  it("uses semantic theme tokens across headings, code, blockquotes, tables, and links", () => {
    const md = [
      "# Heading",
      "",
      "> Quote text",
      "",
      "Inline `code` and [docs](https://example.com) and [app](file:///tmp/proj/src/app.ts#L5)",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| H |",
      "| - |",
      "| V |",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/tmp/proj",
        onOpenFileLink: () => {},
      })
    );

    expect(html).toContain("bg-code");
    expect(html).toContain("bg-code-header");
    expect(html).toContain("bg-code-inline");
    expect(html).toContain("text-code-fg");
    expect(html).toContain("text-accent-text");
    expect(html).toContain("border-line-strong");
    expect(html).not.toMatch(/bg-\[#[0-9a-fA-F]+\]|border-white\/|bg-white\//);
  });

  it("parses inline and display LaTeX delimiters while keeping currency and fenced math code blocks intact", () => {
    const md = [
      "Energy is $E = mc^2$ and angle is \\(\\alpha + \\beta\\).",
      "",
      "Costs $5 and $10, shell var $HOME/$USER, inline `$x + y$`.",
      "",
      "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$",
      "",
      "\\[\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\\]",
      "",
      "```math",
      "raw fenced code block",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/tmp/proj",
        onOpenFileLink: () => {},
      })
    );

    expect(html).toContain("hydra-math-inline");
    expect(html).toContain("hydra-math-display");
    expect(html).toContain("overflow-x-auto overscroll-x-contain");
    expect(html).toContain("Costs $5 and $10, shell var $HOME/$USER");
    expect(html).toContain(
      "<code>$x + y$</code>".replace(
        "<code>",
        '<code class="rounded bg-code-inline border border-line-subtle px-1.5 py-0.5 font-mono text-[12px] text-code-fg break-words [overflow-wrap:anywhere]">'
      )
    );
    expect(html).toContain("math (1 lines)");
    expect(html).toContain("raw fenced code block");
  });

  it("renders clickable inline file chips with select-text for valid file paths while leaving CLI commands, symbols, and secrets as plain code", () => {
    const md = [
      "Open `src/App.tsx:42-60`, `docs/report.pdf`, `assets/logo.png`, and `README.md`.",
      "Do NOT link `go test ./...`, `git status -sb`, `m.roster.Create`, `v1.2.3`, `.env`, or `certs/server.key`.",
    ].join("\n\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/tmp/proj",
        onOpenFileLink: () => {},
      })
    );

    expect(html).toContain('data-testid="inline-file-link"');
    expect(html).toContain('data-file-kind="code"');
    expect(html).toContain('data-file-kind="pdf"');
    expect(html).toContain('data-file-kind="image"');
    expect(html).toContain('data-file-kind="markdown"');
    expect(html).toContain("select-text");
    expect(html).toContain('title="src/App.tsx:L42-L60"');

    // Negative items stay plain <code> (never turned into inline-file-link buttons)
    expect(html).not.toContain('title="go test ./..."');
    expect(html).not.toContain('title=".env"');
    expect(html).not.toContain('title="certs/server.key"');
    expect(html).not.toContain('title="m.roster.Create"');
    expect(html).not.toContain('title="v1.2.3"');

    // When allowRelativeFileLinks is false (0-workspace room), relative paths stay plain code
    // while absolute paths still render as clickable inline file chips.
    const noWsHtml = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: "Relative `README.md` vs absolute `/Users/dev/demo/report.pdf`.",
        projectPath: "",
        allowRelativeFileLinks: false,
        onOpenFileLink: () => {},
      })
    );
    expect(noWsHtml).toContain('title="/Users/dev/demo/report.pdf"');
    expect(noWsHtml).not.toContain('title="README.md"');
  });

  it("clamps long absolute inline-file-link chips and wraps long inline code tokens for narrow mobile cards", () => {
    const longPath = "/Users/cory/Movies/Temp/measure_ab_tokens.py";
    const longToken = "sha256_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const md = `Inspect \`${longPath}\` and hash \`${longToken}\`.`;

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        markdown: md,
        projectPath: "/Users/cory/codes/ACtrls",
        onOpenFileLink: () => {},
      })
    );

    // Inline file link chip must stay bounded within narrow mobile cards and truncate inner path text
    expect(html).toMatch(
      new RegExp(
        `<button[^>]*data-testid="inline-file-link"[^>]*title="${longPath}"[^>]*class="[^"]*max-w-full[^"]*min-w-0[^"]*"[^>]*>[\\s\\S]*?<span class="truncate min-w-0">${longPath}</span></button>`
      )
    );

    // Plain inline <code> must allow wrapping super-long unbroken tokens/hashes
    expect(html).toMatch(
      new RegExp(
        `<code class="[^"]*break-words \\[overflow-wrap:anywhere\\][^"]*">${longToken}</code>`
      )
    );
  });
});
