import React from "react";
import { GitFork, LayoutList } from "lucide-react";
import { Tooltip } from "../Tooltip.js";
import { useTranslation } from "../../i18n/index.js";

export type TasksViewMode = "blocks" | "workflow";
export const TASKS_VIEW_MODE_STORAGE_KEY = "actrls.tasks.viewMode";

export function readStoredTasksViewMode(
  storage?: Pick<Storage, "getItem"> | null
): TasksViewMode {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!store) return "blocks";
    return store.getItem(TASKS_VIEW_MODE_STORAGE_KEY) === "workflow"
      ? "workflow"
      : "blocks";
  } catch {
    return "blocks";
  }
}

export function writeStoredTasksViewMode(
  mode: TasksViewMode,
  storage?: Pick<Storage, "setItem"> | null
): void {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    store?.setItem(TASKS_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted/unavailable storage (SSR, private mode, quota)
  }
}

export function TasksViewModeSwitcher({
  value,
  onChange,
}: {
  value: TasksViewMode;
  onChange: (mode: TasksViewMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="group"
      aria-label={t("tasks.viewMode.groupAria")}
      data-testid="tasks-view-mode-switcher"
      className="inline-flex items-center rounded-lg border border-line bg-surface p-0.5 shrink-0"
    >
      <Tooltip content={t("tasks.viewMode.blocksTooltip")} side="bottom">
        <button
          type="button"
          data-testid="tasks-view-mode-blocks"
          aria-pressed={value === "blocks"}
          onClick={() => onChange("blocks")}
          className={`h-6 inline-flex items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
            value === "blocks"
              ? "bg-accent-subtle text-accent-text border border-accent-line"
              : "text-fg-muted hover:text-fg-secondary border border-transparent"
          }`}
        >
          <LayoutList className="h-3.5 w-3.5 shrink-0" />
          <span>{t("tasks.viewMode.blocks")}</span>
        </button>
      </Tooltip>
      <Tooltip content={t("tasks.viewMode.graphTooltip")} side="bottom">
        <button
          type="button"
          data-testid="tasks-view-mode-workflow"
          aria-pressed={value === "workflow"}
          onClick={() => onChange("workflow")}
          className={`h-6 inline-flex items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
            value === "workflow"
              ? "bg-accent-subtle text-accent-text border border-accent-line"
              : "text-fg-muted hover:text-fg-secondary border border-transparent"
          }`}
        >
          <GitFork className="h-3.5 w-3.5 shrink-0" />
          <span>{t("tasks.viewMode.graph")}</span>
        </button>
      </Tooltip>
    </div>
  );
}
