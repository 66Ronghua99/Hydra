import React, { useEffect, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";

export interface CodeMirrorEditorProps {
  value: string;
  filePath: string;
  readOnly?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  onChange: (nextValue: string) => void;
  onSave?: () => void;
}

export type SupportedEditorLanguage =
  | "markdown"
  | "ts"
  | "tsx"
  | "js"
  | "jsx"
  | "go"
  | "rust"
  | "python"
  | "json"
  | "css"
  | "html"
  | "yaml"
  | "plain";

export function detectEditorLanguage(filePath: string): SupportedEditorLanguage {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx >= 0 ? base.slice(dotIdx + 1) : "";

  switch (ext) {
    case "md":
    case "markdown":
    case "mdx":
      return "markdown";
    case "ts":
      return "ts";
    case "tsx":
      return "tsx";
    case "js":
    case "mjs":
    case "cjs":
      return "js";
    case "jsx":
      return "jsx";
    case "go":
      return "go";
    case "rs":
      return "rust";
    case "py":
    case "pyi":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "css":
    case "scss":
      return "css";
    case "html":
    case "htm":
    case "svg":
    case "xml":
      return "html";
    case "yml":
    case "yaml":
      return "yaml";
    default:
      return "plain";
  }
}

export async function loadLanguageExtension(filePath: string): Promise<Extension> {
  const lang = detectEditorLanguage(filePath);
  switch (lang) {
    case "markdown": {
      const m = await import("@codemirror/lang-markdown");
      return m.markdown();
    }
    case "ts": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript({ typescript: true });
    }
    case "tsx": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript({ typescript: true, jsx: true });
    }
    case "js": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript();
    }
    case "jsx": {
      const m = await import("@codemirror/lang-javascript");
      return m.javascript({ jsx: true });
    }
    case "go": {
      const m = await import("@codemirror/lang-go");
      return m.go();
    }
    case "rust": {
      const m = await import("@codemirror/lang-rust");
      return m.rust();
    }
    case "python": {
      const m = await import("@codemirror/lang-python");
      return m.python();
    }
    case "json": {
      const m = await import("@codemirror/lang-json");
      return m.json();
    }
    case "css": {
      const m = await import("@codemirror/lang-css");
      return m.css();
    }
    case "html": {
      const m = await import("@codemirror/lang-html");
      return m.html();
    }
    case "yaml": {
      const m = await import("@codemirror/lang-yaml");
      return m.yaml();
    }
    case "plain":
    default:
      return [];
  }
}

const hydraHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--accent-text)", fontWeight: "600" },
  { tag: [tags.name, tags.deleted, tags.character, tags.macroName], color: "var(--code-fg)" },
  { tag: [tags.function(tags.variableName), tags.labelName], color: "var(--status-info-fg)" },
  { tag: [tags.color, tags.constant(tags.name), tags.standard(tags.name)], color: "var(--status-warning-fg)" },
  { tag: [tags.definition(tags.name), tags.separator], color: "var(--code-fg)" },
  { tag: [tags.typeName, tags.className, tags.number, tags.changed, tags.annotation, tags.modifier, tags.self, tags.namespace], color: "var(--status-warning-fg)" },
  { tag: [tags.operator, tags.operatorKeyword, tags.url, tags.escape, tags.regexp, tags.link, tags.special(tags.string)], color: "var(--status-info-fg)" },
  { tag: [tags.meta, tags.comment], color: "var(--text-muted)", fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "var(--accent-text)", textDecoration: "underline" },
  { tag: tags.heading, fontWeight: "700", color: "var(--accent-text)" },
  { tag: [tags.atom, tags.bool, tags.special(tags.variableName)], color: "var(--status-warning-fg)" },
  { tag: [tags.processingInstruction, tags.string, tags.inserted], color: "var(--status-success-fg)" },
  { tag: tags.invalid, color: "var(--status-danger-fg)" },
]);

const hydraEditorTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--code-bg)",
    color: "var(--code-fg)",
    fontFamily:
      'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: "13px",
    lineHeight: "1.55",
  },
  "@media (max-width: 767px)": {
    "&": {
      fontSize: "16px",
      lineHeight: "1.5",
    },
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "inherit",
  },
  ".cm-content": {
    padding: "12px 0",
    caretColor: "var(--accent-text)",
  },
  ".cm-line": {
    padding: "0 12px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg-surface-subtle)",
    color: "var(--text-faint)",
    borderRight: "1px solid var(--border-subtle)",
    userSelect: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--bg-hover)",
    color: "var(--text-secondary)",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--bg-hover) 55%, transparent)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent-text)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--accent-subtle)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in srgb, var(--accent-bg) 25%, transparent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-surface-subtle)",
    color: "var(--text-primary)",
    borderBottom: "1px solid var(--border-subtle)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border-subtle)",
    borderBottom: "none",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--status-warning-bg) 80%, transparent)",
    outline: "1px solid var(--status-warning-border)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--accent-subtle)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--bg-input)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "6px",
    padding: "2px 6px",
  },
  ".cm-button": {
    backgroundColor: "var(--bg-surface)",
    backgroundImage: "none",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "6px",
    padding: "2px 8px",
    cursor: "pointer",
  },
});

export function CodeMirrorEditor({
  value,
  filePath,
  readOnly = false,
  autoFocus = false,
  ariaLabel,
  onChange,
  onSave,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompRef = useRef(new Compartment());
  const readOnlyCompRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const applyingExternalRef = useRef(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
    ]);

    const updateListener = EditorView.updateListener.of((update) => {
      if (!update.docChanged || applyingExternalRef.current) return;
      onChangeRef.current(update.state.doc.toString());
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        search({ top: true }),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        syntaxHighlighting(hydraHighlightStyle),
        hydraEditorTheme,
        languageCompRef.current.of([]),
        readOnlyCompRef.current.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel ?? `Editor for ${filePath}`,
          "data-testid": "codemirror-content",
        }),
        saveKeymap,
        keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (autoFocus && !readOnly) {
      view.focus();
    }

    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // Intentionally recreate editor only on mount/unmount; prop updates are dispatched via compartments/transactions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    applyingExternalRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value]);

  useEffect(() => {
    let cancelled = false;
    void loadLanguageExtension(filePath).then((ext) => {
      if (cancelled || !viewRef.current) return;
      viewRef.current.dispatch({
        effects: languageCompRef.current.reconfigure(ext),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompRef.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  return (
    <div
      ref={hostRef}
      data-testid="codemirror-editor"
      className="h-full w-full min-h-0 overflow-hidden"
    />
  );
}

export default CodeMirrorEditor;
