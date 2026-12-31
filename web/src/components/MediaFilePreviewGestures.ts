export interface TouchPointLike {
  clientX: number;
  clientY: number;
}

export function computeTouchDistance(a: TouchPointLike, b: TouchPointLike): number {
  const dx = a.clientX - b.clientX;
  const dy = a.clientY - b.clientY;
  return Math.hypot(dx, dy);
}

export function computePinchZoomScale(opts: {
  startZoom: number;
  startDistance: number;
  currentDistance: number;
  minZoom: number;
  maxZoom: number;
}): number {
  const { startZoom, startDistance, currentDistance, minZoom, maxZoom } = opts;
  if (
    !Number.isFinite(startZoom) ||
    !Number.isFinite(startDistance) ||
    !Number.isFinite(currentDistance) ||
    startDistance <= 0 ||
    currentDistance <= 0
  ) {
    return Math.min(maxZoom, Math.max(minZoom, Number.isFinite(startZoom) ? startZoom : 1));
  }
  const raw = startZoom * (currentDistance / startDistance);
  const clamped = Math.min(maxZoom, Math.max(minZoom, raw));
  return Math.round(clamped * 100) / 100;
}

export interface PinchZoomAndPanOptions {
  minZoom: number;
  maxZoom: number;
  getZoom: () => number;
  setZoom: (nextZoom: number) => void;
  /** Whether single-pointer drag panning should scroll the container. */
  canPan?: () => boolean;
}

/**
 * Attaches two-finger pinch-to-zoom and smooth drag-to-pan listeners to a scrollable
 * media/PDF container element. Returns an idempotent teardown cleanup function.
 */
export function attachPinchZoomAndPan(
  container: HTMLElement,
  opts: PinchZoomAndPanOptions
): () => void {
  let pinching = false;
  let startDistance = 0;
  let startZoom = 1;

  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragScrollLeft = 0;
  let dragScrollTop = 0;

  const isPanEnabled = () => (opts.canPan ? opts.canPan() : opts.getZoom() > 1);

  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length === 2) {
      const dist = computeTouchDistance(ev.touches[0]!, ev.touches[1]!);
      if (dist > 0) {
        pinching = true;
        dragging = false;
        startDistance = dist;
        startZoom = opts.getZoom();
      }
      return;
    }
    if (ev.touches.length === 1 && isPanEnabled()) {
      pinching = false;
      dragging = true;
      dragStartX = ev.touches[0]!.clientX;
      dragStartY = ev.touches[0]!.clientY;
      dragScrollLeft = container.scrollLeft;
      dragScrollTop = container.scrollTop;
    }
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (pinching && ev.touches.length === 2) {
      ev.preventDefault();
      const dist = computeTouchDistance(ev.touches[0]!, ev.touches[1]!);
      const next = computePinchZoomScale({
        startZoom,
        startDistance,
        currentDistance: dist,
        minZoom: opts.minZoom,
        maxZoom: opts.maxZoom,
      });
      opts.setZoom(next);
      return;
    }
    if (dragging && ev.touches.length === 1) {
      const dx = ev.touches[0]!.clientX - dragStartX;
      const dy = ev.touches[0]!.clientY - dragStartY;
      container.scrollLeft = dragScrollLeft - dx;
      container.scrollTop = dragScrollTop - dy;
    }
  };

  const onTouchEnd = (ev: TouchEvent) => {
    if (ev.touches.length < 2) {
      pinching = false;
    }
    if (ev.touches.length === 0) {
      dragging = false;
    }
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button !== 0 || !isPanEnabled()) return;
    dragging = true;
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    dragScrollLeft = container.scrollLeft;
    dragScrollTop = container.scrollTop;
    container.style.cursor = "grabbing";
  };

  const onMouseMove = (ev: MouseEvent) => {
    if (!dragging) return;
    ev.preventDefault();
    container.scrollLeft = dragScrollLeft - (ev.clientX - dragStartX);
    container.scrollTop = dragScrollTop - (ev.clientY - dragStartY);
  };

  const stopMouseDrag = () => {
    if (!dragging) return;
    dragging = false;
    container.style.cursor = "";
  };

  container.addEventListener("touchstart", onTouchStart, { passive: true });
  container.addEventListener("touchmove", onTouchMove, { passive: false });
  container.addEventListener("touchend", onTouchEnd, { passive: true });
  container.addEventListener("touchcancel", onTouchEnd, { passive: true });
  container.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", stopMouseDrag);

  return () => {
    container.style.cursor = "";
    container.removeEventListener("touchstart", onTouchStart);
    container.removeEventListener("touchmove", onTouchMove);
    container.removeEventListener("touchend", onTouchEnd);
    container.removeEventListener("touchcancel", onTouchEnd);
    container.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", stopMouseDrag);
  };
}
