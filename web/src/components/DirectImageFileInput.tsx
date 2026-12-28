import React, { forwardRef, useCallback, useEffect, useRef, useState } from "react";
import { IMAGE_FILE_INPUT_ACCEPT } from "../utils/imageAttachment.js";

const FOCUS_RECOVERY_DELAY_MS = 400;
const IDLE_FALLBACK_DELAY_MS = 2500;
const MAX_PENDING_DELAY_MS = 20_000;

export interface FilePickerReentryEnv {
  addWindowListener: (type: "blur" | "focus" | "pageshow", fn: () => void) => void;
  removeWindowListener: (type: "blur" | "focus" | "pageshow", fn: () => void) => void;
  addDocumentVisibilityListener: (fn: () => void) => void;
  removeDocumentVisibilityListener: (fn: () => void) => void;
  getVisibilityState: () => DocumentVisibilityState;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface FilePickerReentryController {
  isPending: () => boolean;
  tryBegin: (inputEl: Pick<HTMLInputElement, "addEventListener" | "removeEventListener"> | null) => boolean;
  complete: () => void;
  dispose: () => void;
}

function createBrowserEnv(): FilePickerReentryEnv | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  return {
    addWindowListener: (type, fn) => window.addEventListener(type, fn),
    removeWindowListener: (type, fn) => window.removeEventListener(type, fn),
    addDocumentVisibilityListener: (fn) => document.addEventListener("visibilitychange", fn),
    removeDocumentVisibilityListener: (fn) => document.removeEventListener("visibilitychange", fn),
    getVisibilityState: () => document.visibilityState,
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

/**
 * Pure state machine guarding a native `<input type="file">` against rapid duplicate taps
 * while the OS photo picker is launching or open. Automatically releases on:
 *  - `change` (via `complete()`)
 *  - native `<input>` `cancel` event
 *  - `window` `focus` / `pageshow` / `document` `visibilitychange` (`visible`) after a short grace window
 *  - an idle fallback if the browser never blurs/hides (e.g. blocked picker)
 *  - a bounded max-pending ceiling (20s) so WebViews/tablets that omit both `cancel` and `focus`
 *    can NEVER deadlock permanently (late `change` events still deliver because `<input>` is never disabled).
 */
export function createFilePickerReentryController(
  onPendingChange: (pending: boolean) => void,
  opts?: {
    env?: FilePickerReentryEnv | null;
    focusRecoveryDelayMs?: number;
    idleFallbackDelayMs?: number;
    maxPendingDelayMs?: number;
  }
): FilePickerReentryController {
  const env = opts && "env" in opts ? opts.env : createBrowserEnv();
  const focusDelayMs = opts?.focusRecoveryDelayMs ?? FOCUS_RECOVERY_DELAY_MS;
  const idleDelayMs = opts?.idleFallbackDelayMs ?? IDLE_FALLBACK_DELAY_MS;
  const maxPendingDelayMs = opts?.maxPendingDelayMs ?? MAX_PENDING_DELAY_MS;

  let pending = false;
  let leftPage = false;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxPendingTimer: ReturnType<typeof setTimeout> | null = null;
  let activeInput: Pick<HTMLInputElement, "addEventListener" | "removeEventListener"> | null = null;

  const clearTimers = () => {
    if (env && focusTimer !== null) {
      env.clearTimeout(focusTimer);
    }
    if (env && idleTimer !== null) {
      env.clearTimeout(idleTimer);
    }
    if (env && maxPendingTimer !== null) {
      env.clearTimeout(maxPendingTimer);
    }
    focusTimer = null;
    idleTimer = null;
    maxPendingTimer = null;
  };

  const onCancel = () => {
    complete();
  };

  const onWindowBlur = () => {
    if (!pending) return;
    leftPage = true;
    if (env && idleTimer !== null) {
      env.clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleFocusRecovery = () => {
    if (!pending || !env) return;
    if (focusTimer !== null) {
      env.clearTimeout(focusTimer);
    }
    focusTimer = env.setTimeout(() => {
      focusTimer = null;
      if (pending) {
        complete();
      }
    }, focusDelayMs);
  };

  const onWindowFocus = () => {
    scheduleFocusRecovery();
  };

  const onPageShow = () => {
    scheduleFocusRecovery();
  };

  const onVisibilityChange = () => {
    if (!pending || !env) return;
    if (env.getVisibilityState() === "hidden") {
      onWindowBlur();
    } else if (env.getVisibilityState() === "visible") {
      scheduleFocusRecovery();
    }
  };

  const detachListeners = () => {
    clearTimers();
    if (activeInput) {
      activeInput.removeEventListener("cancel", onCancel);
      activeInput = null;
    }
    if (env) {
      env.removeWindowListener("blur", onWindowBlur);
      env.removeWindowListener("focus", onWindowFocus);
      env.removeWindowListener("pageshow", onPageShow);
      env.removeDocumentVisibilityListener(onVisibilityChange);
    }
  };

  const complete = () => {
    detachListeners();
    leftPage = false;
    if (pending) {
      pending = false;
      onPendingChange(false);
    }
  };

  const tryBegin = (
    inputEl: Pick<HTMLInputElement, "addEventListener" | "removeEventListener"> | null
  ): boolean => {
    if (pending) return false;
    detachListeners();
    pending = true;
    leftPage = false;
    onPendingChange(true);

    if (inputEl) {
      activeInput = inputEl;
      inputEl.addEventListener("cancel", onCancel);
    }
    if (env) {
      env.addWindowListener("blur", onWindowBlur);
      env.addWindowListener("focus", onWindowFocus);
      env.addWindowListener("pageshow", onPageShow);
      env.addDocumentVisibilityListener(onVisibilityChange);
      idleTimer = env.setTimeout(() => {
        idleTimer = null;
        if (pending && !leftPage) {
          complete();
        }
      }, idleDelayMs);
      maxPendingTimer = env.setTimeout(() => {
        maxPendingTimer = null;
        if (pending) {
          complete();
        }
      }, maxPendingDelayMs);
    }
    return true;
  };

  return {
    isPending: () => pending,
    tryBegin,
    complete,
    dispose: () => {
      detachListeners();
      leftPage = false;
      pending = false;
    },
  };
}

export interface DirectImageFileInputProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "children" | "onChange"> {
  disabled: boolean;
  ariaLabel: string;
  title?: string;
  containerTestId?: string;
  inputTestId?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  className?: string;
  onFilesSelected: (files: File[]) => void;
  children: (state: { pickerPending: boolean }) => React.ReactNode;
}

/**
 * Direct-hit transparent `<input type="file" accept="image/*">` overlay container.
 *
 * Eliminates cross-layer `<label htmlFor>` -> remote `sr-only`/`aria-hidden` forwarding
 * that drops touch activation or queues delayed/duplicate system photo pickers on mobile
 * and older tablet Chromium/WebView/Safari browsers (both portrait sheets and landscape
 * desktop-width toolbars).
 *
 * Important invariants:
 * - Never sets `aria-hidden="true"`, `display: none`, or `sr-only` on the input.
 * - Never sets `input.disabled = true` while `pickerPending` (would cause browsers to drop
 *   the pending `change` event when the OS gallery returns); blocks re-entrant taps via
 *   `e.preventDefault()` instead.
 * - Snapshots `Array.from(e.target.files)` before resetting `e.target.value = ""`.
 * - Forwards `ref` and container pointer/focus/ARIA props cleanly so `<Tooltip>` wraps it
 *   without interfering with direct `<input type="file">` clicks or keyboard accessibility;
 *   passes `title={title ?? ""}` to suppress native `"No file chosen"` hover tooltips and
 *   forwards `aria-describedby` onto the focusable `<input type="file">`.
 */
export const DirectImageFileInput = forwardRef<HTMLDivElement, DirectImageFileInputProps>(
  function DirectImageFileInput(
    {
      disabled,
      ariaLabel,
      title,
      containerTestId,
      inputTestId,
      inputRef,
      className = "",
      onFilesSelected,
      children,
      ...containerRest
    },
    ref
  ) {
    const { "aria-describedby": ariaDescribedBy, ...divRest } = containerRest;
    const [pickerPending, setPickerPending] = useState(false);
    const controllerRef = useRef<FilePickerReentryController | null>(null);
    if (!controllerRef.current) {
      controllerRef.current = createFilePickerReentryController(setPickerPending);
    }

    useEffect(() => {
      const controller = controllerRef.current;
      return () => {
        controller?.dispose();
      };
    }, []);

    useEffect(() => {
      if (disabled) {
        controllerRef.current?.complete();
      }
    }, [disabled]);

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLInputElement>) => {
        if (disabled) {
          e.preventDefault();
          return;
        }
        const allowed = controllerRef.current?.tryBegin(e.currentTarget) ?? true;
        if (!allowed) {
          e.preventDefault();
        }
      },
      [disabled]
    );

    const handleChange = useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => {
        controllerRef.current?.complete();
        const picked = e.target.files ? Array.from(e.target.files) : [];
        e.target.value = "";
        if (picked.length > 0) {
          onFilesSelected(picked);
        }
      },
      [onFilesSelected]
    );

    return (
      <div
        ref={ref}
        {...divRest}
        data-testid={containerTestId}
        aria-disabled={disabled || undefined}
        aria-busy={pickerPending || undefined}
        title={title}
        className={`relative overflow-hidden focus-within:ring-2 focus-within:ring-accent-line ${className}`}
      >
        {children({ pickerPending })}
        <input
          ref={inputRef}
          type="file"
          data-testid={inputTestId}
          accept={IMAGE_FILE_INPUT_ACCEPT}
          multiple
          disabled={disabled}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          title={title ?? ""}
          onClick={handleClick}
          onChange={handleChange}
          className={`absolute inset-0 z-10 h-full w-full opacity-0 text-transparent file:h-full file:w-full file:border-0 file:bg-transparent ${
            disabled
              ? "pointer-events-none cursor-not-allowed file:cursor-not-allowed"
              : pickerPending
                ? "cursor-wait file:cursor-wait"
                : "cursor-pointer file:cursor-pointer"
          }`}
        />
      </div>
    );
  }
);
