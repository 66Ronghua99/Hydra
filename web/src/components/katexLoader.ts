import katex from "katex";
import "katex/dist/katex.min.css";

export interface KatexRenderer {
  renderToString: (
    tex: string,
    opts: { displayMode: boolean; throwOnError: boolean }
  ) => string;
}

export const katexRenderer: KatexRenderer = {
  renderToString(tex, { displayMode, throwOnError }) {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError,
      strict: false,
      trust: false,
    });
  },
};
