import type { MachineInfo, SessionSummary } from "@hydra/protocol";
import type { PaneId, WorkbenchTab } from "../workbench/types.js";
import { isExternalFileTab } from "../workbench/workbenchState.js";
import { joinDisplayFilePath } from "../utils/resolveProjectFileLink.js";
import { translate, type Locale, type MessageKey } from "../i18n/index.js";

const PANE_LABEL_KEYS: Record<PaneId, MessageKey> = {
  primary: "workbench.pane.primary",
  secondary: "workbench.pane.secondary",
};

export function resolvePaneLabel(paneId: PaneId, locale: Locale = "en"): string {
  if (Object.hasOwn(PANE_LABEL_KEYS, paneId)) {
    return translate(locale, PANE_LABEL_KEYS[paneId]);
  }
  return paneId;
}

export const TAB_DRAG_MIME = "application/x-hydra-tab";
export const TAB_OVERFLOW_EPSILON = 1;

export function parseTabDragData(
  dataTransfer: Pick<DataTransfer, "getData"> | null | undefined
): { paneId: PaneId; tabId: string } | null {
  if (!dataTransfer || typeof dataTransfer.getData !== "function") return null;
  try {
    const raw = dataTransfer.getData(TAB_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { paneId?: unknown; tabId?: unknown };
    if (
      (parsed.paneId === "primary" || parsed.paneId === "secondary") &&
      typeof parsed.tabId === "string" &&
      parsed.tabId.length > 0
    ) {
      return { paneId: parsed.paneId, tabId: parsed.tabId };
    }
  } catch {
    // Ignore malformed or restricted drag payload.
  }
  return null;
}

export interface TabOverflowState {
  hasOverflow: boolean;
  canScrollLeft: boolean;
  canScrollRight: boolean;
}

export type TabDropIndicatorState = {
  paneId: PaneId;
  index: number;
  edge?: "split-right";
};

export interface WheelScrollTarget {
  scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

export interface WheelLikeEvent {
  deltaX: number;
  deltaY: number;
  deltaMode?: number;
  ctrlKey?: boolean;
  preventDefault: () => void;
}

export const EMPTY_OVERFLOW: TabOverflowState = {
  hasOverflow: false,
  canScrollLeft: false,
  canScrollRight: false,
};

export function computeTabOverflowState(metrics: {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}): TabOverflowState {
  if (metrics.clientWidth <= 0) return EMPTY_OVERFLOW;
  const maxScrollLeft = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  if (maxScrollLeft <= TAB_OVERFLOW_EPSILON) return EMPTY_OVERFLOW;
  return {
    hasOverflow: true,
    canScrollLeft: metrics.scrollLeft > TAB_OVERFLOW_EPSILON,
    canScrollRight: metrics.scrollLeft < maxScrollLeft - TAB_OVERFLOW_EPSILON,
  };
}

export function normalizeWheelDeltaY(
  event: Pick<WheelLikeEvent, "deltaY" | "deltaMode">,
  clientWidth: number
): number {
  const mode = event.deltaMode ?? 0;
  if (mode === 1) return event.deltaY * 24;
  if (mode === 2) return event.deltaY * Math.max(clientWidth, 100);
  return event.deltaY;
}

export function handleTabStripWheelEvent(
  el: WheelScrollTarget,
  event: WheelLikeEvent
): boolean {
  if (event.ctrlKey) return false;
  if (event.deltaY === 0 || event.deltaX !== 0) return false;
  if (el.clientWidth <= 0) return false;

  const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  if (maxScrollLeft <= TAB_OVERFLOW_EPSILON) return false;

  const delta = normalizeWheelDeltaY(event, el.clientWidth);
  if (delta === 0) return false;

  const canScrollInDirection =
    delta > 0
      ? el.scrollLeft < maxScrollLeft - TAB_OVERFLOW_EPSILON
      : el.scrollLeft > TAB_OVERFLOW_EPSILON;
  if (!canScrollInDirection) return false;

  el.scrollLeft = Math.max(0, Math.min(maxScrollLeft, el.scrollLeft + delta));
  event.preventDefault();
  return true;
}

export function computeTabScrollStep(clientWidth: number): number {
  return Math.max(120, Math.round(clientWidth * 0.7));
}

export function scrollTabStripByDirection(
  el: WheelScrollTarget & { scrollBy?: (options: ScrollToOptions) => void },
  direction: "left" | "right"
): number {
  const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const step = computeTabScrollStep(el.clientWidth);
  const delta = direction === "left" ? -step : step;
  const target = Math.max(0, Math.min(maxScrollLeft, el.scrollLeft + delta));

  if (typeof el.scrollBy === "function") {
    try {
      el.scrollBy({ left: delta, behavior: "smooth" });
      return target;
    } catch {
      // Fallback for environments where scrollBy does not support options object
    }
  }
  el.scrollLeft = target;
  return target;
}

export function scrollActiveTabIntoView(
  tabElement: { scrollIntoView?: (options?: ScrollIntoViewOptions) => void } | null | undefined
): boolean {
  if (!tabElement || typeof tabElement.scrollIntoView !== "function") return false;
  tabElement.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
}

export interface ResizeObserverLike {
  observe: (target: Element) => void;
  disconnect: () => void;
}

export type ResizeObserverCtorLike = new (
  callback: ResizeObserverCallback
) => ResizeObserverLike;

export function attachTabStripObservers(
  el: HTMLElement,
  callbacks: { onOverflowChange: () => void },
  ResizeObserverCtor: ResizeObserverCtorLike | undefined =
    typeof ResizeObserver !== "undefined" ? ResizeObserver : undefined,
  win: Pick<Window, "addEventListener" | "removeEventListener"> | undefined =
    typeof window !== "undefined" ? window : undefined
): () => void {
  const onScroll = () => callbacks.onOverflowChange();
  const onWheel = (event: WheelEvent) => {
    if (handleTabStripWheelEvent(el, event)) callbacks.onOverflowChange();
  };

  el.addEventListener("scroll", onScroll, { passive: true });
  el.addEventListener("wheel", onWheel, { passive: false });

  let ro: ResizeObserverLike | null = null;
  let usingWindowResize = false;

  if (ResizeObserverCtor) {
    ro = new ResizeObserverCtor(() => callbacks.onOverflowChange());
    ro.observe(el);
  } else if (win) {
    usingWindowResize = true;
    win.addEventListener("resize", onScroll);
  }

  return () => {
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", onWheel);
    ro?.disconnect();
    if (usingWindowResize && win) win.removeEventListener("resize", onScroll);
  };
}

export type PopoverDismissReason = "outside" | "escape";

export function attachPopoverDismissListeners(
  container: Pick<HTMLElement, "contains"> | null,
  onDismiss: (reason: PopoverDismissReason) => void,
  onKeyDownExtra?: (event: KeyboardEvent) => void,
  doc: Pick<Document, "addEventListener" | "removeEventListener"> | undefined =
    typeof document !== "undefined" ? document : undefined
): () => void {
  if (!doc) return () => {};

  const onPointerDown = (event: Event) => {
    const target = (event as PointerEvent).target as Node | null;
    if (container && target && !container.contains(target)) onDismiss("outside");
  };

  const onKeyDown = (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      onDismiss("escape");
      return;
    }
    onKeyDownExtra?.(keyEvent);
  };

  doc.addEventListener("pointerdown", onPointerDown);
  doc.addEventListener("keydown", onKeyDown);

  return () => {
    doc.removeEventListener("pointerdown", onPointerDown);
    doc.removeEventListener("keydown", onKeyDown);
  };
}

export function resolveTabMachineName(
  tab: WorkbenchTab,
  machines: ReadonlyArray<MachineInfo> = []
): string | undefined {
  if (!("machineId" in tab) || !tab.machineId) return undefined;
  const machine = machines.find((m) => m.machine_id === tab.machineId);
  if (machine?.name?.trim()) return machine.name.trim();
  if ("machineName" in tab && tab.machineName?.trim()) return tab.machineName.trim();
  return tab.machineId;
}

export function resolveSectionTabMachineBadge(
  tab: WorkbenchTab,
  machines: ReadonlyArray<MachineInfo> = []
): string | undefined {
  if (tab.kind !== "inbox" && tab.kind !== "tasks" && tab.kind !== "coworkers") {
    return undefined;
  }
  return resolveTabMachineName(tab, machines);
}

export function resolveTabDisplayTitle(
  tab: WorkbenchTab,
  sessions: SessionSummary[],
  locale: Locale = "en"
): string {
  if (tab.kind === "inbox") return translate(locale, "nav.inbox");
  if (tab.kind === "tasks") return translate(locale, "nav.workflow");
  if (tab.kind === "coworkers") return translate(locale, "nav.coworkers");
  if (tab.kind === "diff") {
    return translate(locale, "workbench.tabDiffPrefix", { name: tab.projectName });
  }
  if (tab.kind !== "session") return tab.title;
  return (
    sessions.find(
      (s) =>
        s.machine_id === tab.machineId &&
        s.agent_type === tab.agentType &&
        s.session_id === tab.sessionId
    )?.title || tab.title
  );
}

export type MachineTooltipStatus = "online" | "offline" | "readonly";

export interface WorkbenchTabTooltipData {
  kind: WorkbenchTab["kind"];
  title: string;
  subtitle?: string;
  machineName?: string;
  machineOs?: string;
  machineStatus?: MachineTooltipStatus;
  machineStatusLabel?: string;
  agentType?: string;
  projectName?: string;
  projectPath?: string;
  filePath?: string;
  dragHint: string;
}

function buildMachineTooltipMeta(
  machineId: string,
  fallbackName: string | undefined,
  machines: ReadonlyArray<MachineInfo>,
  locale: Locale
): {
  machineName: string;
  machineOs?: string;
  machineStatus: MachineTooltipStatus;
  machineStatusLabel: string;
} {
  const machine = machines.find((m) => m.machine_id === machineId);
  const machineName =
    machine?.name?.trim() ||
    fallbackName?.trim() ||
    machineId ||
    translate(locale, "workbench.tooltip.unknownMachine");
  let machineStatus: MachineTooltipStatus = "offline";
  let machineStatusLabel = translate(locale, "workbench.tooltip.statusOffline");
  if (machine?.online) {
    if (machine.mode === "readonly") {
      machineStatus = "readonly";
      machineStatusLabel = translate(locale, "workbench.tooltip.statusReadOnly");
    } else {
      machineStatus = "online";
      machineStatusLabel = translate(locale, "workbench.tooltip.statusOnline");
    }
  }
  return {
    machineName,
    machineOs: machine?.os || undefined,
    machineStatus,
    machineStatusLabel,
  };
}

export function buildWorkbenchTabTooltipData(
  tab: WorkbenchTab,
  sessions: ReadonlyArray<SessionSummary>,
  machines: ReadonlyArray<MachineInfo> = [],
  locale: Locale = "en"
): WorkbenchTabTooltipData {
  const title = resolveTabDisplayTitle(tab, sessions as SessionSummary[], locale);
  const dragHint = translate(locale, "workbench.tooltip.dragHint");

  if (tab.kind === "inbox" || tab.kind === "tasks" || tab.kind === "coworkers") {
    const subtitleKey: MessageKey =
      tab.kind === "inbox"
        ? "workbench.tooltip.inboxDesc"
        : tab.kind === "tasks"
          ? "workbench.tooltip.tasksDesc"
          : "workbench.tooltip.coworkersDesc";
    const machineMeta = tab.machineId
      ? buildMachineTooltipMeta(tab.machineId, tab.machineName, machines, locale)
      : {};
    return {
      kind: tab.kind,
      title,
      subtitle: translate(locale, subtitleKey),
      ...machineMeta,
      dragHint,
    };
  }

  const baseMachine = buildMachineTooltipMeta(tab.machineId, undefined, machines, locale);

  if (tab.kind === "session") {
    return {
      kind: tab.kind,
      title,
      ...baseMachine,
      agentType: tab.agentType,
      projectName: tab.projectName || undefined,
      projectPath: tab.projectPath || undefined,
      dragHint,
    };
  }

  if (tab.kind === "file") {
    const isExt = isExternalFileTab(tab);
    const displayBasePath = isExt
      ? joinDisplayFilePath(tab.projectPath, tab.filePath)
      : tab.filePath;
    let formattedFilePath = displayBasePath;
    if (tab.highlightStart !== undefined) {
      formattedFilePath =
        tab.highlightEnd !== undefined && tab.highlightEnd !== tab.highlightStart
          ? `${displayBasePath}:L${tab.highlightStart}-L${tab.highlightEnd}`
          : `${displayBasePath}:L${tab.highlightStart}`;
    }
    return {
      kind: tab.kind,
      title,
      ...baseMachine,
      projectName: isExt
        ? translate(locale, "files.externalPathBadge")
        : tab.projectName || undefined,
      projectPath: tab.projectPath || undefined,
      filePath: formattedFilePath,
      dragHint,
    };
  }

  return {
    kind: tab.kind,
    title,
    ...baseMachine,
    projectName: tab.projectName || undefined,
    projectPath: tab.projectPath || undefined,
    dragHint,
  };
}
