import React from "react";
import {
  AlertTriangle,
  Check,
  FolderGit2,
  FolderPlus,
  Plus,
  ShieldAlert,
  Star,
  Users,
  X,
} from "lucide-react";
import type { CoworkerGroup, CoworkerSummary } from "@hydra/protocol";
import type { LinkedGroupDraft } from "./workGroupHelpers.js";
import {
  coworkerCompositeKey,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import {
  normalizeWorkspacePath,
  workspaceBaseName,
  type BoundProjectScopeHint,
  type SelectedMemberDraft,
} from "./newWorkroomDraft.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface LinkedGroupAnalysis {
  conflictingLeadIds: Array<{ leadId: string; groupNames: string[] }>;
  skippedUntrustedNames: string[];
}

export function renderNewWorkroomMembersSection(opts: {
  t: TranslateFn;
  coworkers: ReadonlyArray<CoworkerSummary>;
  groups: ReadonlyArray<CoworkerGroup>;
  groupsSupported: boolean;
  selectedMembers: ReadonlyArray<SelectedMemberDraft>;
  effectiveLeadId: string;
  linkedGroups: ReadonlyArray<LinkedGroupDraft>;
  availableGroupsToImport: ReadonlyArray<CoworkerGroup>;
  importGroupSelectId: string;
  linkedGroupAnalysis: LinkedGroupAnalysis;
  missingBoundScopes: ReadonlyArray<BoundProjectScopeHint>;
  probingPath: boolean;
  onImportGroupSelectChange: (id: string) => void;
  onImportGroup: (groupId?: string) => void;
  onToggleLinkedGroupSyncMode: (groupId: string) => void;
  onRemoveLinkedGroup: (groupId: string) => void;
  onSetLeadCoworkerId: (id: string) => void;
  onToggleMember: (coworker: CoworkerSummary) => void;
  onToggleMemberAccess: (coworkerId: string) => void;
  onMountBoundScope: (hint: BoundProjectScopeHint) => void;
  onMountAllBoundScopes: () => void;
}) {
  const {
    t,
    coworkers,
    groups,
    groupsSupported,
    selectedMembers,
    effectiveLeadId,
    linkedGroups,
    availableGroupsToImport,
    importGroupSelectId,
    linkedGroupAnalysis,
    missingBoundScopes,
    probingPath,
    onImportGroupSelectChange,
    onImportGroup,
    onToggleLinkedGroupSyncMode,
    onRemoveLinkedGroup,
    onSetLeadCoworkerId,
    onToggleMember,
    onToggleMemberAccess,
    onMountBoundScope,
    onMountAllBoundScopes,
  } = opts;

  return (
    <>
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-fg">
            {t("newWorkroom.selectCoworkers", { count: selectedMembers.length })}
          </span>
          {selectedMembers.length > 1 && effectiveLeadId && (
            <span className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2 py-0.5 text-[10.5px] font-medium text-accent-text">
              <Star className="h-3 w-3 fill-current" />
              <span>{t("workrooms.leadPrefix", { name: `@${effectiveLeadId}` })}</span>
            </span>
          )}
        </div>

        {groupsSupported && groups.length > 0 && (
          <div
            data-testid="new-workroom-import-group-bar"
            className="rounded-xl border border-line-subtle bg-surface-subtle p-2.5 space-y-2"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-fg-secondary shrink-0">
                {t("groups.importGroupLabel")}
              </span>
              {availableGroupsToImport.length > 0 ? (
                <>
                  <select
                    data-testid="new-workroom-import-group-select"
                    aria-label={t("groups.importGroupAria")}
                    value={
                      importGroupSelectId &&
                      availableGroupsToImport.some((g) => g.id === importGroupSelectId)
                        ? importGroupSelectId
                        : (availableGroupsToImport[0]?.id ?? "")
                    }
                    onChange={(e) => onImportGroupSelectChange(e.target.value)}
                    className="flex-1 min-w-[140px] rounded-lg border border-line bg-input px-2 py-1 text-xs text-fg focus:outline-none focus:border-accent-line"
                  >
                    {availableGroupsToImport.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name} ({g.members.length})
                        {g.default_lead_id ? ` · ★ @${g.default_lead_id}` : ""}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="new-workroom-import-group-btn"
                    onClick={() => onImportGroup()}
                    className="h-7 inline-flex items-center gap-1 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 px-2.5 text-[11px] font-medium text-accent-text shrink-0 transition"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t("groups.importBtn")}</span>
                  </button>
                </>
              ) : (
                <span className="text-[11px] text-fg-muted">
                  {t("groups.allGroupsImported")}
                </span>
              )}
            </div>

            {linkedGroups.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {linkedGroups.map((lg) => (
                  <div
                    key={lg.group_id}
                    data-testid={`new-workroom-linked-group-${lg.group_id}`}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px]"
                  >
                    <Users className="h-3 w-3 text-accent-text shrink-0" />
                    <span className="font-medium text-fg">{lg.group_name}</span>
                    <button
                      type="button"
                      data-testid={`new-workroom-linked-group-mode-${lg.group_id}`}
                      title={t("groups.syncModeToggleTitle")}
                      onClick={() => onToggleLinkedGroupSyncMode(lg.group_id)}
                      className={`rounded border px-1.5 py-0.25 text-[10px] font-medium transition ${
                        lg.sync_mode === "auto"
                          ? "border-info-line bg-info-subtle text-info"
                          : "border-line bg-surface-subtle text-fg-secondary"
                      }`}
                    >
                      {lg.sync_mode === "auto"
                        ? t("groups.syncModeAuto")
                        : t("groups.syncModeManual")}
                    </button>
                    <button
                      type="button"
                      data-testid={`new-workroom-linked-group-remove-${lg.group_id}`}
                      aria-label={t("groups.removeLinkedGroupAria", { name: lg.group_name })}
                      onClick={() => onRemoveLinkedGroup(lg.group_id)}
                      className="text-fg-muted hover:text-danger"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {linkedGroupAnalysis.conflictingLeadIds.length > 1 && (
              <div
                role="status"
                data-testid="new-workroom-multi-lead-conflict"
                className="rounded-lg border border-warning-line bg-warning-subtle px-2.5 py-2 space-y-1.5"
              >
                <div className="flex items-start gap-1.5 text-[11px] font-medium text-warning">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{t("groups.multiLeadConflictDesc")}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pl-5">
                  {linkedGroupAnalysis.conflictingLeadIds.map((item) => {
                    const active = effectiveLeadId === item.leadId;
                    return (
                      <button
                        key={item.leadId}
                        type="button"
                        data-testid={`new-workroom-pick-lead-${item.leadId}`}
                        onClick={() => onSetLeadCoworkerId(item.leadId)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition ${
                          active
                            ? "border-accent-line bg-accent text-accent-fg"
                            : "border-warning-line bg-surface text-fg hover:bg-hover"
                        }`}
                      >
                        <Star className={`h-2.5 w-2.5 ${active ? "fill-current" : ""}`} />
                        <span>
                          @{item.leadId} ({item.groupNames.join(", ")})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {linkedGroupAnalysis.skippedUntrustedNames.length > 0 && (
              <div
                data-testid="new-workroom-group-untrusted-warning"
                className="rounded-lg border border-warning-line bg-warning-subtle/60 px-2.5 py-1.5 text-[10.5px] text-warning flex items-start gap-1.5"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>
                  {t("groups.importUntrustedSkippedHint", {
                    members: linkedGroupAnalysis.skippedUntrustedNames.join(", "),
                  })}
                </span>
              </div>
            )}
          </div>
        )}

        {coworkers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-4 text-center text-xs text-fg-muted">
            {t("newWorkroom.noCoworkers")}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {coworkers.map((c) => {
              const selected = selectedMembers.find(
                (m) =>
                  m.coworker_id === c.id &&
                  normalizeWorkspacePath(m.scope_root) ===
                    normalizeWorkspacePath(c.scope_root)
              );
              const isLead =
                selectedMembers.length > 1 && effectiveLeadId === c.id && Boolean(selected);
              const untrusted = c.trust_status !== "trusted";
              const isProjectLocal = Boolean(c.scope_root);
              const projectLabel = isProjectLocal ? workspaceBaseName(c.scope_root) : "";
              const token = getCoworkerColorToken(c.color, c.id);

              return (
                <div
                  key={coworkerCompositeKey(c)}
                  data-testid={`workroom-member-option-${c.id}`}
                  className={`rounded-xl border p-2.5 flex items-center justify-between gap-2 transition ${
                    selected
                      ? "border-accent-line bg-accent-subtle/40"
                      : untrusted
                        ? "border-warning-line/60 bg-surface-subtle opacity-70"
                        : "border-line bg-canvas hover:bg-hover"
                  }`}
                >
                  <button
                    type="button"
                    disabled={untrusted}
                    title={
                      untrusted
                        ? t("newWorkroom.untrustedMemberHint")
                        : isProjectLocal
                          ? c.scope_root
                          : undefined
                    }
                    onClick={() => onToggleMember(c)}
                    className="flex items-center gap-2 min-w-0 flex-1 text-left disabled:cursor-not-allowed"
                  >
                    <div
                      className={`h-7 w-7 rounded-lg border flex items-center justify-center text-xs font-semibold shrink-0 ${token.avatar}`}
                    >
                      {c.avatar?.trim() || getCoworkerInitials(c.name, c.id)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-xs font-medium text-fg truncate">{c.name}</span>
                        {selected && <Check className="h-3 w-3 text-accent-text shrink-0" />}
                      </div>
                      <div className="text-[10.5px] text-fg-muted truncate">
                        {c.runtime.cli} · {c.title}
                      </div>
                      {isProjectLocal && (
                        <div
                          data-testid={`workroom-member-scope-${c.id}`}
                          title={c.scope_root}
                          className="mt-0.5 inline-flex items-center gap-1 rounded border border-info-line/60 bg-info-subtle/60 px-1.5 py-0.25 text-[9.5px] font-medium text-info max-w-full"
                        >
                          <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">
                            {t("newWorkroom.memberProjectLocalBadge", { name: projectLabel })}
                          </span>
                        </div>
                      )}
                    </div>
                  </button>

                  {untrusted ? (
                    <span className="inline-flex items-center gap-1 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] text-warning shrink-0">
                      <ShieldAlert className="h-2.5 w-2.5" />
                      {c.trust_status === "modified"
                        ? t("roster.needsReTrust")
                        : t("roster.needsTrust")}
                    </span>
                  ) : (
                    selected && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => onToggleMemberAccess(c.id)}
                          title={t("newWorkroom.toggleAccessTitle")}
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium transition ${
                            selected.workspace_access === "rw"
                              ? "border-info-line bg-info-subtle text-info"
                              : "border-line bg-elevated text-fg-secondary"
                          }`}
                        >
                          {selected.workspace_access.toUpperCase()}
                        </button>
                        {selectedMembers.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onSetLeadCoworkerId(c.id)}
                            title={
                              isLead
                                ? t("newWorkroom.roomLeadTitle")
                                : t("newWorkroom.assignLeadTitle")
                            }
                            className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
                              isLead
                                ? "border-accent-line bg-accent-subtle text-accent-text"
                                : "border-line bg-surface text-fg-muted hover:text-fg"
                            }`}
                          >
                            <Star className={`h-2.5 w-2.5 ${isLead ? "fill-current" : ""}`} />
                            <span>
                              {isLead ? t("rightRail.leadBadge") : t("newWorkroom.setLead")}
                            </span>
                          </button>
                        )}
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {missingBoundScopes.length > 0 && (
        <section
          data-testid="workroom-mount-bound-projects-banner"
          className="rounded-xl border border-info-line bg-info-subtle/50 p-3 flex flex-col gap-2"
        >
          <div className="flex items-start gap-2">
            <FolderGit2 className="h-4 w-4 text-info shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-fg">
                {t("newWorkroom.mountBoundTitle")}
              </div>
              <p className="text-[11px] text-fg-secondary mt-0.5 leading-relaxed">
                {t("newWorkroom.mountBoundDesc")}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pl-6">
            {missingBoundScopes.map((hint, idx) => (
              <button
                key={hint.scopeRoot}
                type="button"
                disabled={probingPath}
                data-testid={`mount-bound-scope-btn-${idx}`}
                title={hint.scopeRoot}
                onClick={() => onMountBoundScope(hint)}
                className="inline-flex items-center gap-1 rounded-lg border border-info-line bg-surface hover:bg-hover disabled:opacity-50 px-2.5 py-1 text-[11px] font-medium text-info transition"
              >
                <Plus className="h-3 w-3 shrink-0" />
                <span>{t("newWorkroom.mountBoundBtn", { name: hint.name })}</span>
              </button>
            ))}
            {missingBoundScopes.length > 1 && (
              <button
                type="button"
                disabled={probingPath}
                data-testid="mount-all-bound-scopes-btn"
                onClick={onMountAllBoundScopes}
                className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-50 px-2.5 py-1 text-[11px] font-medium text-accent-fg transition"
              >
                <FolderPlus className="h-3 w-3 shrink-0" />
                <span>{t("newWorkroom.mountAllBoundBtn")}</span>
              </button>
            )}
          </div>
        </section>
      )}
    </>
  );
}
