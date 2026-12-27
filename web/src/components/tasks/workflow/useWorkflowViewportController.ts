import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import {
  CANVAS_PAD,
  computeBoundsForFrame,
  computeBoundsForNodes,
  computeFitViewport,
  computeInitialViewport,
  panViewportToWorldPoint,
  pinchViewportTransform,
  zoomViewportAtPoint,
  type PinchPoint,
} from "./workflowViewport.js";
import type {
  ViewportTransform,
  WorkflowGraphBounds,
  WorkflowGroupFrame,
  WorkflowNode,
} from "./workflowTypes.js";

const DRAG_CLICK_THRESHOLD_PX = 5;
const DEFAULT_CONTAINER_W = 960;
const DEFAULT_CONTAINER_H = 560;

interface DragState {
  pointerId: number;
  pointerType: string;
  startClientX: number;
  startClientY: number;
  startViewportX: number;
  startViewportY: number;
  moved: boolean;
  captured: boolean;
}

interface TouchPointerEntry {
  clientX: number;
  clientY: number;
  captured: boolean;
}

interface PinchState {
  pointerIds: [number, number];
  startP1: PinchPoint;
  startP2: PinchPoint;
  startViewport: ViewportTransform;
}

function targetMatchesSelector(target: EventTarget | null, selector: string): boolean {
  if (!target) return false;
  const maybeEl = target as {
    closest?: (sel: string) => Element | null;
    parentElement?: { closest?: (sel: string) => Element | null } | null;
  };
  if (typeof maybeEl.closest === "function") return Boolean(maybeEl.closest(selector));
  if (typeof maybeEl.parentElement?.closest === "function") {
    return Boolean(maybeEl.parentElement.closest(selector));
  }
  return false;
}

export function useWorkflowViewportController(opts: {
  machineId: string;
  isEmpty: boolean;
  bounds: WorkflowGraphBounds;
  frames: WorkflowGroupFrame[];
  nodesCount: number;
  activeNodes: WorkflowNode[];
  onMachineReset: () => void;
}) {
  const { machineId, isEmpty, bounds, frames, nodesCount, activeNodes, onMachineReset } = opts;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: DEFAULT_CONTAINER_W,
    height: DEFAULT_CONTAINER_H,
  });
  const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, scale: 1 });
  const [selectedGroupId, setSelectedGroupId] = useState<string>("all");
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const hasAutoFitRef = useRef(false);
  const lastMachineIdRef = useRef(machineId);
  const viewportRef = useRef<ViewportTransform>(viewport);
  viewportRef.current = viewport;
  const dragRef = useRef<DragState | null>(null);
  const activeTouchPointersRef = useRef<Map<number, TouchPointerEntry>>(new Map());
  const pinchRef = useRef<PinchState | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (suppressTimerRef.current !== null) {
        clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
    };
  }, []);

  const measureContainer = useCallback((): { width: number; height: number } => {
    const el = containerRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height };
      }
    }
    return containerSize;
  }, [containerSize]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: rect.width, height: rect.height }
        );
      }
    };

    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (lastMachineIdRef.current !== machineId) {
      lastMachineIdRef.current = machineId;
      hasAutoFitRef.current = false;
      setSelectedGroupId("all");
      onMachineReset();
    }

    if (hasAutoFitRef.current || nodesCount === 0) return;
    const { width, height } = measureContainer();
    if (width <= 0 || height <= 0) return;

    const initial = computeInitialViewport(bounds, width, height, CANVAS_PAD);
    viewportRef.current = initial;
    setViewport(initial);
    hasAutoFitRef.current = true;
  }, [machineId, nodesCount, bounds, measureContainer, onMachineReset]);

  useEffect(() => {
    if (isEmpty) return;
    const el = containerRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (targetMatchesSelector(e.target, '[data-wf-no-wheel="true"]')) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      const sensitivity = e.ctrlKey ? 0.01 : 0.0015;
      const factor = Math.exp(-e.deltaY * sensitivity);
      setViewport((prev) => {
        const next = zoomViewportAtPoint(prev, offsetX, offsetY, prev.scale * factor);
        viewportRef.current = next;
        return next;
      });
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length < 2) return;
      if (targetMatchesSelector(e.target, '[data-wf-interactive="true"]')) return;
      e.preventDefault();
    };

    const handleGesture = (e: Event) => {
      if (targetMatchesSelector(e.target, '[data-wf-interactive="true"]')) return;
      e.preventDefault();
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    el.addEventListener("touchmove", handleTouchMove, { passive: false });
    el.addEventListener("gesturestart", handleGesture, { passive: false });
    el.addEventListener("gesturechange", handleGesture, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("gesturestart", handleGesture);
      el.removeEventListener("gesturechange", handleGesture);
    };
  }, [isEmpty]);

  const scheduleClearSuppressClick = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
    if (typeof window !== "undefined") {
      suppressTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false;
        suppressTimerRef.current = null;
      }, 0);
    } else {
      suppressClickRef.current = false;
    }
  }, []);

  const releaseCaptureSafe = useCallback(
    (pointerId: number, captureEl?: HTMLDivElement | null) => {
      const el = captureEl ?? containerRef.current;
      if (el && typeof el.releasePointerCapture === "function") {
        try {
          el.releasePointerCapture(pointerId);
        } catch {
          // Ignore if not captured
        }
      }
    },
    []
  );

  const startPinchFromActiveTouches = useCallback((el: HTMLDivElement) => {
    const entries = Array.from(activeTouchPointersRef.current.entries());
    if (entries.length < 2) return;
    const [[id1, p1], [id2, p2]] = entries;

    if (typeof el.setPointerCapture === "function") {
      for (const [pid, entry] of [
        [id1, p1],
        [id2, p2],
      ] as const) {
        if (!entry.captured) {
          try {
            el.setPointerCapture(pid);
            entry.captured = true;
          } catch {
            // Ignore synthetic events
          }
        }
      }
    }

    dragRef.current = null;
    suppressClickRef.current = true;
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
    setIsDragging(true);

    const rect = el.getBoundingClientRect();
    pinchRef.current = {
      pointerIds: [id1, id2],
      startP1: { x: p1.clientX - rect.left, y: p1.clientY - rect.top },
      startP2: { x: p2.clientX - rect.left, y: p2.clientY - rect.top },
      startViewport: { ...viewportRef.current },
    };
  }, []);

  const resetDragState = useCallback(() => {
    const el = containerRef.current;
    const drag = dragRef.current;
    if (drag) {
      if (drag.captured) releaseCaptureSafe(drag.pointerId, el);
      dragRef.current = null;
    }
    for (const [pid, entry] of activeTouchPointersRef.current.entries()) {
      if (entry.captured) releaseCaptureSafe(pid, el);
    }
    activeTouchPointersRef.current.clear();
    pinchRef.current = null;
    setIsDragging(false);
    suppressClickRef.current = false;
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
  }, [releaseCaptureSafe]);

  useEffect(() => {
    if (isEmpty) resetDragState();
  }, [isEmpty, resetDragState]);

  const endDragForPointer = useCallback(
    (pointerId: number, releaseCapture: boolean, captureEl?: HTMLDivElement | null) => {
      const el = captureEl ?? containerRef.current;
      const touchEntry = activeTouchPointersRef.current.get(pointerId);
      if (touchEntry) {
        if (touchEntry.captured && releaseCapture) releaseCaptureSafe(pointerId, el);
        activeTouchPointersRef.current.delete(pointerId);
      }

      const pinch = pinchRef.current;
      if (pinch && (pinch.pointerIds[0] === pointerId || pinch.pointerIds[1] === pointerId)) {
        pinchRef.current = null;
        if (activeTouchPointersRef.current.size >= 2 && el) {
          startPinchFromActiveTouches(el);
          return;
        }
        if (activeTouchPointersRef.current.size === 1) {
          const [[remId, remEntry]] = Array.from(activeTouchPointersRef.current.entries());
          dragRef.current = {
            pointerId: remId,
            pointerType: "touch",
            startClientX: remEntry.clientX,
            startClientY: remEntry.clientY,
            startViewportX: viewportRef.current.x,
            startViewportY: viewportRef.current.y,
            moved: true,
            captured: remEntry.captured,
          };
          suppressClickRef.current = true;
          return;
        }
        dragRef.current = null;
        setIsDragging(false);
        scheduleClearSuppressClick();
        return;
      }

      const drag = dragRef.current;
      if (!drag || drag.pointerId !== pointerId) return;
      if (drag.captured && releaseCapture && !touchEntry) releaseCaptureSafe(pointerId, el);
      dragRef.current = null;
      if (drag.moved) {
        setIsDragging(false);
        scheduleClearSuppressClick();
      }
    },
    [releaseCaptureSafe, scheduleClearSuppressClick, startPinchFromActiveTouches]
  );

  useEffect(() => {
    if (isEmpty || typeof window === "undefined") return;
    const handleWindowPointerEnd = (e: PointerEvent) => endDragForPointer(e.pointerId, true);
    window.addEventListener("pointerup", handleWindowPointerEnd);
    window.addEventListener("pointercancel", handleWindowPointerEnd);
    return () => {
      window.removeEventListener("pointerup", handleWindowPointerEnd);
      window.removeEventListener("pointercancel", handleWindowPointerEnd);
    };
  }, [isEmpty, endDragForPointer]);

  const fitBounds = useCallback(
    (targetBounds: WorkflowGraphBounds) => {
      const { width, height } = measureContainer();
      const fitted = computeFitViewport(targetBounds, width, height, CANVAS_PAD);
      viewportRef.current = fitted;
      setViewport(fitted);
      hasAutoFitRef.current = true;
    },
    [measureContainer]
  );

  const handleFitView = useCallback(() => {
    if (bounds.width <= 0 || bounds.height <= 0) return;
    setSelectedGroupId("all");
    fitBounds(bounds);
  }, [fitBounds, bounds]);

  const handleFocusFrame = useCallback(
    (frame: WorkflowGroupFrame) => {
      setSelectedGroupId(frame.id);
      fitBounds(computeBoundsForFrame(frame));
    },
    [fitBounds]
  );

  const handleFocusGroupSelect = useCallback(
    (groupId: string) => {
      setSelectedGroupId(groupId);
      if (groupId === "all") {
        if (bounds.width > 0 && bounds.height > 0) fitBounds(bounds);
        return;
      }
      const target = frames.find((f) => f.id === groupId);
      if (target) fitBounds(computeBoundsForFrame(target));
    },
    [fitBounds, bounds, frames]
  );

  const handleFocusActive = useCallback(() => {
    const activeBounds = computeBoundsForNodes(activeNodes);
    if (!activeBounds) return;
    fitBounds(activeBounds);
  }, [activeNodes, fitBounds]);

  const handleZoomBy = useCallback(
    (factor: number) => {
      const { width, height } = measureContainer();
      setViewport((prev) => {
        const next = zoomViewportAtPoint(prev, width / 2, height / 2, prev.scale * factor);
        viewportRef.current = next;
        return next;
      });
    },
    [measureContainer]
  );

  const handleResetZoom = useCallback(() => {
    const { width, height } = measureContainer();
    setViewport((prev) => {
      const next = zoomViewportAtPoint(prev, width / 2, height / 2, 1);
      viewportRef.current = next;
      return next;
    });
  }, [measureContainer]);

  const handlePanToWorldPoint = useCallback(
    (worldX: number, worldY: number) => {
      const { width, height } = measureContainer();
      setViewport((prev) => {
        const next = panViewportToWorldPoint(prev, worldX, worldY, width, height);
        viewportRef.current = next;
        return next;
      });
    },
    [measureContainer]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (targetMatchesSelector(e.target, '[data-wf-interactive="true"]')) return;

    if (e.pointerType === "touch") {
      if (activeTouchPointersRef.current.has(e.pointerId)) return;
      if (dragRef.current && dragRef.current.pointerType !== "touch") return;

      const startedOnNode = targetMatchesSelector(e.target, "[data-node-id]");
      const willPinch = activeTouchPointersRef.current.size >= 1;
      let captured = false;
      if ((willPinch || !startedOnNode) && typeof e.currentTarget.setPointerCapture === "function") {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          captured = true;
        } catch {
          // Ignore synthetic events
        }
      }

      activeTouchPointersRef.current.set(e.pointerId, {
        clientX: e.clientX,
        clientY: e.clientY,
        captured,
      });

      if (activeTouchPointersRef.current.size >= 2) {
        if (!pinchRef.current) startPinchFromActiveTouches(e.currentTarget);
        return;
      }

      suppressClickRef.current = false;
      if (suppressTimerRef.current !== null) {
        clearTimeout(suppressTimerRef.current);
        suppressTimerRef.current = null;
      }
      dragRef.current = {
        pointerId: e.pointerId,
        pointerType: "touch",
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewportX: viewportRef.current.x,
        startViewportY: viewportRef.current.y,
        moved: false,
        captured,
      };
      return;
    }

    if (dragRef.current || pinchRef.current) return;
    suppressClickRef.current = false;
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
    const startedOnNode = targetMatchesSelector(e.target, "[data-node-id]");
    let captured = false;
    if (!startedOnNode && typeof e.currentTarget.setPointerCapture === "function") {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
        captured = true;
      } catch {
        // Ignore synthetic events
      }
    }

    dragRef.current = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewportX: viewportRef.current.x,
      startViewportY: viewportRef.current.y,
      moved: false,
      captured,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const touchEntry = activeTouchPointersRef.current.get(e.pointerId);
    if (touchEntry) {
      touchEntry.clientX = e.clientX;
      touchEntry.clientY = e.clientY;
    }

    const pinch = pinchRef.current;
    if (pinch) {
      if (e.pointerId !== pinch.pointerIds[0] && e.pointerId !== pinch.pointerIds[1]) return;
      const p1 = activeTouchPointersRef.current.get(pinch.pointerIds[0]);
      const p2 = activeTouchPointersRef.current.get(pinch.pointerIds[1]);
      if (!p1 || !p2) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const next = pinchViewportTransform(
        pinch.startViewport,
        pinch.startP1,
        pinch.startP2,
        { x: p1.clientX - rect.left, y: p1.clientY - rect.top },
        { x: p2.clientX - rect.left, y: p2.clientY - rect.top }
      );
      viewportRef.current = next;
      setViewport(next);
      return;
    }

    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;

    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD_PX) return;
      drag.moved = true;
      suppressClickRef.current = true;
      setIsDragging(true);
      if (!drag.captured && typeof e.currentTarget.setPointerCapture === "function") {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.captured = true;
          if (touchEntry) touchEntry.captured = true;
        } catch {
          // Ignore synthetic events
        }
      }
    }

    const next: ViewportTransform = {
      ...viewportRef.current,
      x: Math.round((drag.startViewportX + dx) * 100) / 100,
      y: Math.round((drag.startViewportY + dy) * 100) / 100,
    };
    viewportRef.current = next;
    setViewport(next);
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    endDragForPointer(e.pointerId, e.type !== "lostpointercapture", e.currentTarget);
  };

  const shouldSuppressClick = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return true;
    }
    return false;
  }, []);

  return {
    containerRef,
    containerSize,
    viewport,
    selectedGroupId,
    isDragging,
    handleFitView,
    handleFocusFrame,
    handleFocusGroupSelect,
    handleFocusActive,
    handleZoomBy,
    handleResetZoom,
    handlePanToWorldPoint,
    handlePointerDown,
    handlePointerMove,
    finishDrag,
    shouldSuppressClick,
  };
}
