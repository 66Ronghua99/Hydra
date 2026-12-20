import React, { useEffect, useMemo, useRef, useState } from "react";
import type { KatexRenderer } from "./katexLoader.js";

let loadedRenderer: KatexRenderer | null = null;
let loaderPromise: Promise<KatexRenderer> | null = null;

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
  try {
    const html = renderer.renderToString(trimmed, {
      displayMode,
      throwOnError: isStreaming,
    });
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

export function MathExpression({ tex, displayMode, isStreaming = false }: Props) {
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
    return renderMathHtml(renderer, tex, displayMode, isStreaming);
  }, [renderer, tex, displayMode, isStreaming]);

  let html = "";
  if (result?.ok) {
    html = result.html;
    lastValidHtmlRef.current = result.html;
  } else if (isStreaming && lastValidHtmlRef.current) {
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
