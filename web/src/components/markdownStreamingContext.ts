import React from "react";

/**
 * Carries `isStreaming` into `MathExpression` / `MermaidBlock` without forcing
 * `MarkdownContent`'s `components` object to depend on `[isStreaming]`.
 * Keeping `components` referentially static prevents React from unmounting and
 * remounting every CodeBlock / MathExpression / MermaidBlock when a turn finishes.
 */
export const MarkdownStreamingContext = React.createContext<boolean>(false);
