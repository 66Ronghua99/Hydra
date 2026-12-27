import { useEffect, useRef, useState } from "react";

export interface MobileKeyboardState {
  isKeyboardOpen: boolean;
  viewportHeight: number;
}

const KEYBOARD_SHRINK_RATIO = 0.22;
const KEYBOARD_COMPACT_VIEWPORT_MAX_PX = 520;

function isTextInputElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return true;
  return (el as HTMLElement).isContentEditable === true;
}

export function detectMobileKeyboardOpen(params: {
  layoutHeight: number;
  visualHeight: number;
  baselineHeight: number;
  hasTextInputFocus: boolean;
}): boolean {
  const effectiveHeight =
    params.visualHeight > 0 ? params.visualHeight : params.layoutHeight;
  const refHeight = Math.max(params.baselineHeight, params.layoutHeight);
  if (refHeight > 0 && effectiveHeight > 0) {
    const shrinkRatio = (refHeight - effectiveHeight) / refHeight;
    if (shrinkRatio > KEYBOARD_SHRINK_RATIO) {
      return true;
    }
  }
  if (
    params.hasTextInputFocus &&
    effectiveHeight > 0 &&
    effectiveHeight <= KEYBOARD_COMPACT_VIEWPORT_MAX_PX
  ) {
    return true;
  }
  return false;
}

/**
 * Tracks mobile virtual keyboard open state via `window.visualViewport`
 * (height shrink > 22% OR focused text input with viewport height <= 520px).
 * SSR-safe and cleans up all listeners on unmount.
 */
export function useMobileKeyboard(): MobileKeyboardState {
  const [state, setState] = useState<MobileKeyboardState>(() => {
    if (typeof window === "undefined") {
      return { isKeyboardOpen: false, viewportHeight: 0 };
    }
    const vh = window.visualViewport?.height ?? window.innerHeight;
    return {
      isKeyboardOpen: vh > 0 && vh <= KEYBOARD_COMPACT_VIEWPORT_MAX_PX && isTextInputElement(document.activeElement),
      viewportHeight: vh,
    };
  });

  const baselineHeightRef = useRef<number>(
    typeof window !== "undefined" ? window.innerHeight : 0
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    baselineHeightRef.current = Math.max(baselineHeightRef.current, window.innerHeight);

    const evaluate = () => {
      const layoutHeight = window.innerHeight;
      const visualHeight = window.visualViewport?.height ?? layoutHeight;
      const hasFocus = isTextInputElement(document.activeElement);
      if (!hasFocus && layoutHeight > baselineHeightRef.current) {
        baselineHeightRef.current = layoutHeight;
      }
      const isKeyboardOpen = detectMobileKeyboardOpen({
        layoutHeight,
        visualHeight,
        baselineHeight: baselineHeightRef.current,
        hasTextInputFocus: hasFocus,
      });
      setState((prev) =>
        prev.isKeyboardOpen === isKeyboardOpen && prev.viewportHeight === visualHeight
          ? prev
          : { isKeyboardOpen, viewportHeight: visualHeight }
      );
    };

    evaluate();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", evaluate);
    window.addEventListener("resize", evaluate);
    document.addEventListener("focusin", evaluate);
    document.addEventListener("focusout", evaluate);

    return () => {
      vv?.removeEventListener("resize", evaluate);
      window.removeEventListener("resize", evaluate);
      document.removeEventListener("focusin", evaluate);
      document.removeEventListener("focusout", evaluate);
    };
  }, []);

  return state;
}
