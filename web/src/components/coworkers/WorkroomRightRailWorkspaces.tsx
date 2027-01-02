import React from "react";
import {
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  Settings2,
} from "lucide-react";
import type { WorkroomWorkspaceMount } from "@hydra/protocol";
import { resolveEffectiveWorkspacePath } from "../../lib/workroomState.js";
import { Tooltip } from "../Tooltip.js";
import { shortenPathLabel } from "./coworkerUtils.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomRightRailWorkspacesProps {
  workspaces: ReadonlyArray<WorkroomWorkspaceMount>;
  activeWorkspaceMountId: string | null;
  isArchived?: boolean;
  writesDisabled?: boolean;
  onManageWorkspaces?: () => void;
  onBrowseWorkspace?: (mount: WorkroomWorkspaceMount) => void;
  onOpenWorkspaceDiff?: (mount: WorkroomWorkspaceMount) => void;
  t: TranslateFn;
}

export function WorkroomRightRailWorkspaces({
  workspaces,
  activeWorkspaceMountId,
  isArchived = false,
  writesDisabled = false,
  onManageWorkspaces,
  onBrowseWorkspace,
  onOpenWorkspaceDiff,
  t,
}: WorkroomRightRailWorkspacesProps) {
  return (
    <section className="shrink-0 flex flex-col gap-2 pt-2 border-t border-line-subtle">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-fg">
          {t("rightRail.workspaces", { count: workspaces.length })}
        </h3>
        {!isArchived && onManageWorkspaces && (
          <button
            type="button"
            data-testid="right-rail-manage-workspaces-btn"
            disabled={writesDisabled}
            onClick={onManageWorkspaces}
            className="h-6 whitespace-nowrap inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover disabled:opacity-45 px-1.5 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
          >
            {workspaces.length === 0 ? (
              <FolderPlus className="h-3 w-3 shrink-0" />
            ) : (
              <Settings2 className="h-3 w-3 shrink-0" />
            )}
            <span>
              {workspaces.length === 0
                ? t("rightRail.bindWorkspace")
                : t("rightRail.manageWorkspaces")}
            </span>
          </button>
        )}
      </div>

      {workspaces.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line bg-surface-subtle px-3 py-4 text-center text-[11px] text-fg-muted">
          {t("rightRail.noWorkspaces")}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {workspaces.map((mount) => {
            const hasWorktree = Boolean(mount.git_worktree?.enabled);
            const effectivePath = resolveEffectiveWorkspacePath(mount);
            const hasIsolatedWorktreePath = Boolean(
              hasWorktree &&
                mount.git_worktree?.worktree_path &&
                mount.git_worktree.worktree_path !== mount.path
            );
            const worktreeTooltipLine = hasIsolatedWorktreePath
              ? t("rightRail.worktreePathTooltip", { worktreePath: effectivePath })
              : "";
            const sourceTooltipLine = hasIsolatedWorktreePath
              ? t("rightRail.sourcePathTooltip", { sourcePath: mount.path })
              : "";
            const worktreeAriaLabel = hasIsolatedWorktreePath
              ? `${worktreeTooltipLine} · ${sourceTooltipLine}`
              : undefined;
            const worktreeTooltipContent = hasIsolatedWorktreePath ? (
              <div className="space-y-0.5 font-mono text-[10.5px] break-all">
                <div className="text-fg">{worktreeTooltipLine}</div>
                <div className="text-fg-muted">{sourceTooltipLine}</div>
              </div>
            ) : null;
            const isActiveMount = Boolean(
              activeWorkspaceMountId && activeWorkspaceMountId === mount.id
            );
            return (
              <div
                key={mount.id}
                data-testid={`rail-workspace-${mount.id}`}
                data-active-mount={isActiveMount ? "true" : undefined}
                className={`rounded-xl border bg-canvas p-2.5 flex flex-col gap-2 transition ${
                  isActiveMount ? "border-accent-line" : "border-line"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    {hasWorktree ? (
                      <FolderGit2 className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                    ) : (
                      <Folder className="h-4 w-4 text-fg-muted shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-fg truncate">
                          {mount.label}
                        </span>
                        {mount.is_primary && (
                          <span className="rounded border border-accent-line bg-accent-subtle px-1 py-0.25 text-[9.5px] font-medium text-accent-text">
                            {t("rightRail.primaryBadge")}
                          </span>
                        )}
                      </div>
                      {hasIsolatedWorktreePath ? (
                        <Tooltip
                          content={worktreeTooltipContent}
                          side="top"
                          maxWidthClass="max-w-sm"
                        >
                          <div
                            data-testid={`rail-workspace-path-${mount.id}`}
                            aria-label={worktreeAriaLabel}
                            className="font-mono text-[10px] text-fg-muted truncate"
                          >
                            {shortenPathLabel(effectivePath)}
                          </div>
                        </Tooltip>
                      ) : (
                        <div
                          data-testid={`rail-workspace-path-${mount.id}`}
                          title={mount.path}
                          className="font-mono text-[10px] text-fg-muted truncate"
                        >
                          {shortenPathLabel(mount.path)}
                        </div>
                      )}
                    </div>
                  </div>

                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium shrink-0 ${
                      mount.access === "rw"
                        ? "border-info-line bg-info-subtle text-info"
                        : "border-line bg-elevated text-fg-secondary"
                    }`}
                  >
                    {mount.access.toUpperCase()}
                  </span>
                </div>

                {hasWorktree &&
                  (hasIsolatedWorktreePath ? (
                    <Tooltip
                      content={worktreeTooltipContent}
                      side="top"
                      maxWidthClass="max-w-sm"
                    >
                      <div
                        data-testid={`rail-workspace-worktree-${mount.id}`}
                        aria-label={worktreeAriaLabel}
                        className="flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle/50 px-2 py-1 font-mono text-[10px] text-accent-text"
                      >
                        <GitBranch className="h-3 w-3 shrink-0" />
                        <span className="truncate flex-1 min-w-0">
                          {mount.git_worktree?.branch || "worktree"}
                        </span>
                        <span
                          data-testid={`rail-workspace-isolated-badge-${mount.id}`}
                          className="shrink-0 rounded border border-accent-line/70 bg-surface/60 px-1 py-0.25 font-sans text-[9px] font-medium text-accent-text"
                        >
                          {t("rightRail.isolatedBadge")}
                        </span>
                      </div>
                    </Tooltip>
                  ) : (
                    <div
                      data-testid={`rail-workspace-worktree-${mount.id}`}
                      className="flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle/50 px-2 py-1 font-mono text-[10px] text-accent-text"
                    >
                      <GitBranch className="h-3 w-3 shrink-0" />
                      <span className="truncate">
                        {mount.git_worktree?.branch || "worktree"}
                      </span>
                    </div>
                  ))}

                {(onBrowseWorkspace || onOpenWorkspaceDiff) && (
                  <div className="flex items-center gap-1.5 pt-1 border-t border-line-subtle">
                    {onBrowseWorkspace && (
                      <button
                        type="button"
                        onClick={() => onBrowseWorkspace(mount)}
                        className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                      >
                        <FolderOpen className="h-3 w-3" />
                        <span>{t("rightRail.browseFiles")}</span>
                      </button>
                    )}
                    {onOpenWorkspaceDiff && (
                      <button
                        type="button"
                        onClick={() => onOpenWorkspaceDiff(mount)}
                        className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                      >
                        <GitCompareArrows className="h-3 w-3" />
                        <span>{t("rightRail.gitDiff")}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
