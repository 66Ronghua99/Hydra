function execCommandCopyFallback(text: string): boolean {
  if (typeof document === "undefined" || typeof document.createElement !== "function" || !document.body) {
    return false;
  }

  const prevFocused = document.activeElement as HTMLElement | null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus?.();
    textarea.select();
    if (typeof textarea.setSelectionRange === "function") {
      textarea.setSelectionRange(0, text.length);
    }
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    try {
      prevFocused?.focus?.();
    } catch {
      // Ignore focus restore errors.
    }
  }
}

/**
 * Copies text to the system clipboard using the async Clipboard API first,
 * falling back to a hidden readonly `<textarea>` + `document.execCommand("copy")`
 * for LAN HTTP, WKWebView post-async callbacks, and Android WebView focus quirks.
 * Never throws; returns `true` when copy succeeded and `false` otherwise.
 */
export function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      return Promise.resolve(navigator.clipboard.writeText(text)).then(
        () => true,
        () => execCommandCopyFallback(text)
      );
    } catch {
      return Promise.resolve(execCommandCopyFallback(text));
    }
  }
  return Promise.resolve(execCommandCopyFallback(text));
}
