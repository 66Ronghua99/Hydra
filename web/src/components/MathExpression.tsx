import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { KatexRenderer } from "./katexLoader.js";
import { BoundedLRUCache } from "./lruCache.js";
import { MarkdownStreamingContext } from "./markdownStreamingContext.js";

let loadedRenderer: KatexRenderer | null = null;
let loaderPromise: Promise<KatexRenderer> | null = null;

// Bounded LRU cache for compiled KaTeX HTML (max 512 formulas, 2 MiB total).
// Keyed strictly by (displayMode, trimmedTeX); KaTeX uses semantic CSS inheritance
// so output is independent of projectPath and appearance.
const MATH_HTML_LRU = new BoundedLRUCache<string, string>({
  maxEntries: 512,
  maxBytes: 2 * 1024 * 1024,
  sizeOf: (html) => html.length * 2,
});

export function clearMathHtmlCache(): void {
  MATH_HTML_LRU.clear();
}

export function getMathHtmlCacheSize(): number {
  return MATH_HTML_LRU.size;
}

function loadKatex(): Promise<KatexRenderer> {
  if (loadedRenderer) {
    return Promise.resolve(loadedRenderer);
  }
  loaderPromise ??= import("./katexLoader.js")
    .then((mod) => {
      loadedRenderer = mod.katexRenderer;
      return loadedRenderer;
    })
    .catch((err) => {
      loaderPromise = null;
      throw err;
    });
  return loaderPromise;
}

export type MathRenderResult = { ok: true; html: string } | { ok: false };

export function renderMathHtml(
  renderer: KatexRenderer,
  tex: string,
  displayMode: boolean,
  isStreaming: boolean
): MathRenderResult {
  const trimmed = tex.trim();
  if (!trimmed) {
    return { ok: false };
  }
  const cacheKey = `${displayMode ? "D" : "I"}\0${trimmed}`;
  const cached = MATH_HTML_LRU.get(cacheKey);
  if (cached !== undefined) {
    return { ok: true, html: cached };
  }
  try {
    const html = renderer.renderToString(trimmed, {
      displayMode,
      throwOnError: isStreaming,
    });
    // Never cache KaTeX error fallback HTML (produced when `throwOnError: false`
    // renders invalid TeX) so future streaming turns never inherit red error markup
    // instead of keeping their previous valid snapshot.
    if (!html.includes("katex-error")) {
      MATH_HTML_LRU.set(cacheKey, html);
    }
    return { ok: true, html };
  } catch {
    return { ok: false };
  }
}

interface Props {
  tex: string;
  displayMode: boolean;
  isStreaming?: boolean;
}

function MathExpressionInner({ tex, displayMode, isStreaming }: Props) {
  const ctxStreaming = useContext(MarkdownStreamingContext);
  const effectiveStreaming = isStreaming ?? ctxStreaming;
  const [renderer, setRenderer] = useState<KatexRenderer | null>(() => loadedRenderer);
  const lastValidHtmlRef = useRef<string>("");

  useEffect(() => {
    if (renderer) return;
    let cancelled = false;
    void loadKatex()
      .then((loaded) => {
        if (!cancelled) {
          setRenderer(loaded);
        }
      })
      .catch(() => {
        // Keep graceful raw-TeX fallback if dynamic chunk fails to load.
      });
    return () => {
      cancelled = true;
    };
  }, [renderer]);

  const result = useMemo<MathRenderResult | null>(() => {
    if (!renderer) return null;
    return renderMathHtml(renderer, tex, displayMode, effectiveStreaming);
  }, [renderer, tex, displayMode, effectiveStreaming]);

  let html = "";
  if (result?.ok) {
    html = result.html;
    lastValidHtmlRef.current = result.html;
  } else if (effectiveStreaming && lastValidHtmlRef.current) {
    html = lastValidHtmlRef.current;
  } else {
    lastValidHtmlRef.current = "";
  }

  if (displayMode) {
    if (html) {
      return (
        <div
          className="hydra-math-display my-2 overflow-x-auto overscroll-x-contain py-1"
          data-testid="math-display"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    }
    return (
      <div
        className="hydra-math-display my-2 overflow-x-auto overscroll-x-contain rounded-md bg-code-inline/60 border border-line-subtle px-3 py-2 font-mono text-xs text-fg-secondary whitespace-pre-wrap"
        data-testid="math-display-fallback"
      >
        {tex}
      </div>
    );
  }

  if (html) {
    return (
      <span
        className="hydra-math-inline"
        data-testid="math-inline"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <span
      className="hydra-math-inline font-mono text-[12px] text-fg-secondary"
      data-testid="math-inline-fallback"
    >
      {tex}
    </span>
  );
}

export const MathExpression = React.memo(MathExpressionInner);
