import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface TooltipRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipViewport {
  width: number;
  height: number;
}

export interface TooltipPositionOptions {
  side?: TooltipSide;
  gap?: number;
  margin?: number;
}

export interface TooltipPosition {
  top: number;
  left: number;
  placedSide: TooltipSide;
}

export const TOOLTIP_DEFAULT_DELAY_MS = 200;
export const TOOLTIP_DEFAULT_GAP = 8;
export const TOOLTIP_VIEWPORT_MARGIN = 8;

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

// Ensure at most one tooltip portal is visible globally (prevents nested tab + close button overlap).
let activeTooltipClose: (() => void) | null = null;

export function shouldOpenTooltipOnPointerEnter(pointerType?: string): boolean {
  return pointerType !== "touch";
}

export function isFocusVisibleTarget(el: Element | null | undefined): boolean {
  if (!el || typeof el.matches !== "function") return false;
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function computeTooltipPosition(
  triggerRect: TooltipRect | null | undefined,
  tooltipSize: TooltipSize | null | undefined,
  viewport: TooltipViewport | null | undefined,
  opts: TooltipPositionOptions = {}
): TooltipPosition {
  const preferredSide = opts.side ?? "top";
  const gap = opts.gap ?? TOOLTIP_DEFAULT_GAP;
  const margin = opts.margin ?? TOOLTIP_VIEWPORT_MARGIN;

  if (
    !triggerRect ||
    !tooltipSize ||
    !viewport ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { top: margin, left: margin, placedSide: preferredSide };
  }

  const ttWidth = Math.max(0, tooltipSize.width);
  const ttHeight = Math.max(0, tooltipSize.height);

  const spaceTop = triggerRect.top - margin;
  const spaceBottom = viewport.height - triggerRect.bottom - margin;
  const spaceLeft = triggerRect.left - margin;
  const spaceRight = viewport.width - triggerRect.right - margin;

  let placedSide: TooltipSide = preferredSide;
  if (preferredSide === "top" && ttHeight + gap > spaceTop && spaceBottom > spaceTop) {
    placedSide = "bottom";
  } else if (preferredSide === "bottom" && ttHeight + gap > spaceBottom && spaceTop > spaceBottom) {
    placedSide = "top";
  } else if (preferredSide === "left" && ttWidth + gap > spaceLeft && spaceRight > spaceLeft) {
    placedSide = "right";
  } else if (preferredSide === "right" && ttWidth + gap > spaceRight && spaceLeft > spaceRight) {
    placedSide = "left";
  }

  let rawTop = margin;
  let rawLeft = margin;

  switch (placedSide) {
    case "top":
      rawTop = triggerRect.top - gap - ttHeight;
      rawLeft = triggerRect.left + triggerRect.width / 2 - ttWidth / 2;
      break;
    case "bottom":
      rawTop = triggerRect.bottom + gap;
      rawLeft = triggerRect.left + triggerRect.width / 2 - ttWidth / 2;
      break;
    case "left":
      rawTop = triggerRect.top + triggerRect.height / 2 - ttHeight / 2;
      rawLeft = triggerRect.left - gap - ttWidth;
      break;
    case "right":
      rawTop = triggerRect.top + triggerRect.height / 2 - ttHeight / 2;
      rawLeft = triggerRect.right + gap;
      break;
  }

  const maxLeft = Math.max(margin, viewport.width - margin - ttWidth);
  const maxTop = Math.max(margin, viewport.height - margin - ttHeight);

  const left = Math.min(Math.max(margin, rawLeft), maxLeft);
  const top = Math.min(Math.max(margin, rawTop), maxTop);

  return {
    top: Math.round(top),
    left: Math.round(left),
    placedSide,
  };
}

export function attachTooltipGlobalDismissListeners(
  onDismiss: () => void,
  onReposition: () => void,
  win: Pick<Window, "addEventListener" | "removeEventListener"> | undefined =
    typeof window !== "undefined" ? window : undefined,
  doc: Pick<Document, "addEventListener" | "removeEventListener"> | undefined =
    typeof document !== "undefined" ? document : undefined
): () => void {
  const onKeyDown = (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Escape") {
      onDismiss();
    }
  };
  const onScroll = () => onDismiss();
  const onPointerDown = () => onDismiss();
  const onDragStart = () => onDismiss();
  const onBlur = () => onDismiss();
  const onResize = () => onReposition();

  doc?.addEventListener("keydown", onKeyDown, true);
  doc?.addEventListener("pointerdown", onPointerDown, true);
  doc?.addEventListener("dragstart", onDragStart, true);
  win?.addEventListener("scroll", onScroll, { capture: true, passive: true });
  win?.addEventListener("blur", onBlur);
  win?.addEventListener("resize", onResize);

  return () => {
    doc?.removeEventListener("keydown", onKeyDown, true);
    doc?.removeEventListener("pointerdown", onPointerDown, true);
    doc?.removeEventListener("dragstart", onDragStart, true);
    win?.removeEventListener("scroll", onScroll, true);
    win?.removeEventListener("blur", onBlur);
    win?.removeEventListener("resize", onResize);
  };
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

export interface TooltipProps {
  content: React.ReactNode;
  shortcut?: string;
  side?: TooltipSide;
  delayMs?: number;
  disabled?: boolean;
  maxWidthClass?: string;
  wrapperClassName?: string;
  children: React.ReactElement<Record<string, unknown>>;
}

export function Tooltip({
  content,
  shortcut,
  side = "top",
  delayMs = TOOLTIP_DEFAULT_DELAY_MS,
  disabled = false,
  maxWidthClass = "max-w-xs",
  wrapperClassName,
  children,
}: TooltipProps) {
  const tooltipId = useId();
  const anchorRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);

  const hasContent =
    !disabled &&
    content !== null &&
    content !== undefined &&
    content !== false &&
    content !== "";

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const closeNow = useCallback(() => {
    clearOpenTimer();
    setOpen(false);
    setPosition(null);
  }, [clearOpenTimer]);

  const openNow = useCallback(() => {
    clearOpenTimer();
    if (!hasContent) return;
    if (activeTooltipClose && activeTooltipClose !== closeNow) {
      activeTooltipClose();
    }
    activeTooltipClose = closeNow;
    setOpen(true);
  }, [clearOpenTimer, closeNow, hasContent]);

  const scheduleOpen = useCallback(() => {
    clearOpenTimer();
    if (!hasContent) return;
    if (delayMs <= 0) {
      openNow();
      return;
    }
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      openNow();
    }, delayMs);
  }, [clearOpenTimer, delayMs, hasContent, openNow]);

  const reposition = useCallback(() => {
    if (typeof window === "undefined") return;
    const anchorEl = anchorRef.current;
    const tooltipEl = tooltipRef.current;
    if (!anchorEl || !tooltipEl) return;
    const triggerRect = anchorEl.getBoundingClientRect();
    const ttRect = tooltipEl.getBoundingClientRect();
    if (triggerRect.width === 0 && triggerRect.height === 0) return;
    const next = computeTooltipPosition(
      triggerRect,
      { width: ttRect.width, height: ttRect.height },
      { width: window.innerWidth, height: window.innerHeight },
      { side }
    );
    setPosition((prev) =>
      prev &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.placedSide === next.placedSide
        ? prev
        : next
    );
  }, [side]);

  useEffect(() => {
    if (!hasContent && open) {
      closeNow();
    }
  }, [hasContent, open, closeNow]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
      if (activeTooltipClose === closeNow) {
        activeTooltipClose = null;
      }
    };
  }, [clearOpenTimer, closeNow]);

  useEffect(() => {
    if (!open) {
      if (activeTooltipClose === closeNow) {
        activeTooltipClose = null;
      }
      return;
    }
    return attachTooltipGlobalDismissListeners(closeNow, reposition);
  }, [open, closeNow, reposition]);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, content, shortcut, side, reposition]);

  if (!hasContent) {
    return children;
  }

  const childProps = children.props as Record<string, unknown> & {
    ref?: React.Ref<HTMLElement>;
    disabled?: boolean;
    className?: string;
    "aria-describedby"?: string;
    onPointerEnter?: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerLeave?: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerDown?: (e: React.PointerEvent<HTMLElement>) => void;
    onFocus?: (e: React.FocusEvent<HTMLElement>) => void;
    onBlur?: (e: React.FocusEvent<HTMLElement>) => void;
    onKeyDown?: (e: React.KeyboardEvent<HTMLElement>) => void;
    onDragStart?: (e: React.DragEvent<HTMLElement>) => void;
  };

  const handlePointerEnter = (e: React.PointerEvent<HTMLElement>) => {
    childProps.onPointerEnter?.(e);
    if (shouldOpenTooltipOnPointerEnter(e.pointerType)) {
      scheduleOpen();
    }
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLElement>) => {
    childProps.onPointerLeave?.(e);
    closeNow();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    childProps.onPointerDown?.(e);
    closeNow();
  };

  const handleFocus = (e: React.FocusEvent<HTMLElement>) => {
    childProps.onFocus?.(e);
    if (isFocusVisibleTarget(e.currentTarget)) {
      openNow();
    }
  };

  const handleBlur = (e: React.FocusEvent<HTMLElement>) => {
    childProps.onBlur?.(e);
    closeNow();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    childProps.onKeyDown?.(e);
    if (e.key === "Escape") {
      closeNow();
    }
  };

  const handleDragStart = (e: React.DragEvent<HTMLElement>) => {
    childProps.onDragStart?.(e);
    closeNow();
  };

  const isDisabledTrigger = Boolean(childProps.disabled);
  const existingDescribedBy =
    typeof childProps["aria-describedby"] === "string"
      ? childProps["aria-describedby"]
      : undefined;
  const mergedDescribedBy = open
    ? existingDescribedBy
      ? `${existingDescribedBy} ${tooltipId}`
      : tooltipId
    : existingDescribedBy;
  const dataTooltip = typeof content === "string" ? content : undefined;

  let triggerNode: React.ReactElement;
  if (isDisabledTrigger) {
    const preserveFullHeight =
      typeof childProps.className === "string" && /\bh-full\b/.test(childProps.className);
    const resolvedWrapperClass =
      wrapperClassName ??
      (preserveFullHeight ? "inline-flex shrink-0 h-full" : "inline-flex shrink-0");
    triggerNode = (
      <span
        ref={anchorRef}
        data-tooltip={dataTooltip}
        aria-describedby={open ? tooltipId : undefined}
        onPointerEnter={(e) => {
          if (shouldOpenTooltipOnPointerEnter(e.pointerType)) {
            scheduleOpen();
          }
        }}
        onPointerLeave={closeNow}
        onPointerDown={closeNow}
        className={resolvedWrapperClass}
      >
        {children}
      </span>
    );
  } else {
    const childRef = childProps.ref;
    const mergedRef = (node: HTMLElement | null) => {
      anchorRef.current = node;
      assignRef(childRef, node);
    };
    triggerNode = React.cloneElement(children, {
      ref: mergedRef,
      "aria-describedby": mergedDescribedBy,
      ...(dataTooltip ? { "data-tooltip": dataTooltip } : {}),
      onPointerEnter: handlePointerEnter,
      onPointerLeave: handlePointerLeave,
      onPointerDown: handlePointerDown,
      onFocus: handleFocus,
      onBlur: handleBlur,
      onKeyDown: handleKeyDown,
      onDragStart: handleDragStart,
    });
  }

  const tooltipBody =
    typeof content === "string" ? (
      <div className="flex items-center gap-2">
        <span className="text-fg">{content}</span>
        {shortcut && (
          <kbd className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] font-medium text-fg-muted">
            {shortcut}
          </kbd>
        )}
      </div>
    ) : (
      content
    );

  const portalNode =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-tooltip-side={position?.placedSide ?? side}
            style={
              position
                ? { top: `${position.top}px`, left: `${position.left}px` }
                : { top: "-9999px", left: "-9999px" }
            }
            className={`fixed z-[100] pointer-events-none rounded-lg border border-line bg-elevated text-fg shadow-xl px-2.5 py-1.5 text-[11.5px] leading-snug ${maxWidthClass} ${
              position ? "opacity-100" : "opacity-0"
            }`}
          >
            {tooltipBody}
          </div>,
          document.body
        )
      : null;

  return (
    <>
      {triggerNode}
      {portalNode}
    </>
  );
}
