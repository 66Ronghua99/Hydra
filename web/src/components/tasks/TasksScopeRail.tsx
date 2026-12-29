import React from "react";
import { FolderGit2, Globe } from "lucide-react";
import type {
  ProjectScopeSummary,
  TaskAskItem,
  TaskGroupSummary,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { computeNeedsYouCount } from "./tasksUtils.js";

export interface TasksScopeRailProps {
  visibleScopes: ReadonlyArray<ProjectScopeSummary>;
  selectedScope: string;
  allTasksCount: number;
  allOpenAsks: ReadonlyArray<TaskAskItem>;
  taskGroups: ReadonlyArray<TaskGroupSummary>;
  taskCountByScope: ReadonlyMap<string, number>;
  pendingGroupsByScope: ReadonlyMap<string, number>;
  onSelectScope: (scopeRoot: string) => void;
}

export function TasksScopeRail({
  visibleScopes,
  selectedScope,
  allTasksCount,
  allOpenAsks,
  taskGroups,
  taskCountByScope,
  pendingGroupsByScope,
  onSelectScope,
}: TasksScopeRailProps) {
  const { t } = useTranslation();

  return (
    <aside
      aria-label={t("tasks.scopes.aria")}
      className="md:w-56 shrink-0 border-b md:border-b-0 md:border-r border-line-subtle bg-surface-subtle p-2 flex md:flex-col gap-1 overflow-x-auto md:overflow-y-auto"
    >
      {visibleScopes.map((sc) => {
        const active = selectedScope === sc.scope_root;
        const isGlob = sc.scope_root === "";
        const scopeNeedsYou = isGlob
          ? computeNeedsYouCount(allOpenAsks, taskGroups)
          : sc.needs_you_count + (pendingGroupsByScope.get(sc.scope_root) ?? 0);
        const scopeTaskCount = isGlob
          ? allTasksCount
          : (taskCountByScope.get(sc.scope_root) ?? 0);
        return (
          <button
            key={sc.scope_root || "__global"}
            type="button"
            title={t("tasks.scopes.tooltip", {
              tasks: scopeTaskCount,
              taskUnit:
                scopeTaskCount === 1
                  ? t("tasks.scopes.taskSingular")
                  : t("tasks.scopes.taskPlural"),
              bots: sc.bot_count,
              botUnit:
                sc.bot_count === 1
                  ? t("tasks.scopes.botSingular")
                  : t("tasks.scopes.botPlural"),
            })}
            onClick={() => onSelectScope(sc.scope_root)}
            className={`shrink-0 md:w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs transition ${
              active
                ? "bg-active text-fg font-medium"
                : "text-fg-muted hover:bg-hover hover:text-fg-secondary"
            }`}
          >
            <span className="flex items-center gap-2 min-w-0">
              {isGlob ? (
                <Globe className="h-3.5 w-3.5 text-accent-text shrink-0" />
              ) : (
                <FolderGit2 className="h-3.5 w-3.5 text-success shrink-0" />
              )}
              <span className="truncate">{isGlob ? t("common.global") : sc.name}</span>
            </span>
            <span className="flex items-center gap-1 shrink-0">
              {sc.running_tasks > 0 && (
                <span
                  title={t("tasks.scopes.runningTitle", { count: sc.running_tasks })}
                  className="h-1.5 w-1.5 rounded-full bg-info-solid animate-pulse"
                />
              )}
              {scopeNeedsYou > 0 && (
                <span className="rounded-full bg-warning-subtle border border-warning-line px-1.5 py-0.5 text-[10px] font-semibold text-warning tabular-nums">
                  {scopeNeedsYou}
                </span>
              )}
              <span className="text-[10px] text-fg-muted tabular-nums">{scopeTaskCount}</span>
            </span>
          </button>
        );
      })}
    </aside>
  );
}
