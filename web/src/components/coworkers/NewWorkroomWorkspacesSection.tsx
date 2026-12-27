import React from "react";
import { Folder, FolderGit2, FolderPlus, GitBranch, Info, Loader2, Trash2 } from "lucide-react";
import type { HydraClient, VaultKeyManager } from "@hydra/protocol";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { shortenPathLabel } from "./coworkerUtils.js";
import type { WorkspaceMountDraft } from "./newWorkroomDraft.js";
import type { TranslateFn } from "../../i18n/index.js";

export function renderNewWorkroomWorkspacesSection(opts: {
  t: TranslateFn;
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  recentPaths: string[];
  machineReadOnly: boolean;
  workspaces: ReadonlyArray<WorkspaceMountDraft>;
  pickerOpen: boolean;
  probingPath: boolean;
  showSingleCwdHint: boolean;
  onTogglePicker: () => void;
  onClosePicker: () => void;
  onSelectWorkspacePath: (path: string) => void;
  onGitInitWarning: (warn: string) => void;
  onSetPrimaryWorkspace: (id: string) => void;
  onToggleWorkspaceAccess: (id: string) => void;
  onToggleWorkspaceWorktree: (id: string) => void;
  onUpdateWorkspaceBaseRef: (id: string, baseRef: string) => void;
  onRemoveWorkspace: (id: string) => void;
  onRequestUnlock: () => void;
}) {
  const {
    t,
    client,
    vault,
    machineId,
    recentPaths,
    machineReadOnly,
    workspaces,
    pickerOpen,
    probingPath,
    showSingleCwdHint,
    onTogglePicker,
    onClosePicker,
    onSelectWorkspacePath,
    onGitInitWarning,
    onSetPrimaryWorkspace,
    onToggleWorkspaceAccess,
    onToggleWorkspaceWorktree,
    onUpdateWorkspaceBaseRef,
    onRemoveWorkspace,
    onRequestUnlock,
  } = opts;

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-fg">
            {t("newWorkroom.workspacesHeading", { count: workspaces.length })}
          </h3>
          <p className="text-[11px] text-fg-muted">{t("newWorkroom.workspacesDesc")}</p>
        </div>
        <button
          type="button"
          onClick={onTogglePicker}
          className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          <span>{t("newWorkroom.mountDir")}</span>
        </button>
      </div>

      {probingPath && (
        <div className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>{t("newWorkroom.checkingDir")}</span>
        </div>
      )}

      {pickerOpen && (
        <DirectoryPicker
          client={client}
          machineId={machineId}
          selectedPath={workspaces[workspaces.length - 1]?.path ?? ""}
          recentPaths={recentPaths}
          vault={vault}
          onRequestUnlock={onRequestUnlock}
          machineReadOnly={machineReadOnly}
          allowCreateProject={true}
          onGitInitWarning={onGitInitWarning}
          onSelectPath={onSelectWorkspacePath}
          onClose={onClosePicker}
        />
      )}

      {showSingleCwdHint && (
        <div
          data-testid="single-cwd-cli-hint"
          className="rounded-lg border border-info-line bg-info-subtle px-3 py-2 text-[11px] text-info flex items-start gap-2"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{t("newWorkroom.singleCwdHint")}</span>
        </div>
      )}

      {workspaces.length > 0 && (
        <div className="flex flex-col gap-2">
          {workspaces.map((ws) => (
            <div
              key={ws.id}
              data-testid={`workspace-mount-${ws.id}`}
              className="rounded-xl border border-line bg-canvas p-3 flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {ws.isGitRepo ? (
                    <FolderGit2 className="h-4 w-4 text-accent-text shrink-0" />
                  ) : (
                    <Folder className="h-4 w-4 text-fg-muted shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-fg truncate">{ws.label}</span>
                      {ws.is_primary && (
                        <span className="rounded border border-accent-line bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                          {t("rightRail.primaryBadge")}
                        </span>
                      )}
                    </div>
                    <div
                      title={ws.path}
                      className="font-mono text-[10.5px] text-fg-muted truncate"
                    >
                      {shortenPathLabel(ws.path)}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {!ws.is_primary && (
                    <button
                      type="button"
                      onClick={() => onSetPrimaryWorkspace(ws.id)}
                      className="rounded border border-line bg-surface hover:bg-hover px-1.5 py-0.5 text-[10px] text-fg-secondary"
                    >
                      {t("newWorkroom.setPrimary")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onToggleWorkspaceAccess(ws.id)}
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                      ws.access === "rw"
                        ? "border-info-line bg-info-subtle text-info"
                        : "border-line bg-elevated text-fg-secondary"
                    }`}
                  >
                    {ws.access.toUpperCase()}
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemoveWorkspace(ws.id)}
                    aria-label={t("newWorkroom.removeWorkspaceAria", { label: ws.label })}
                    className="h-6 w-6 inline-flex items-center justify-center rounded text-fg-muted hover:text-danger hover:bg-danger-subtle transition"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {ws.isGitRepo && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-line-subtle">
                  <label className="inline-flex items-center gap-2 text-[11px] text-fg-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ws.gitWorktreeEnabled}
                      onChange={() => onToggleWorkspaceWorktree(ws.id)}
                      className="rounded border-line accent-accent"
                    />
                    <GitBranch className="h-3 w-3 text-fg-muted" />
                    <span>{t("newWorkroom.isolateWorktree")}</span>
                  </label>

                  {ws.gitWorktreeEnabled && (
                    <input
                      type="text"
                      value={ws.gitBaseRef}
                      onChange={(e) => onUpdateWorkspaceBaseRef(ws.id, e.target.value)}
                      placeholder={t("newWorkroom.baseRefPlaceholder")}
                      className="rounded-md border border-line bg-input px-2 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line w-44"
                    />
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
