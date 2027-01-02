import React, { useMemo, useState } from "react";
import { AlertTriangle, Loader2, Plus, Users, X } from "lucide-react";
import {
  ActionCreateWorkroom,
  type CoworkerGroup,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type CreateWorkroomResponse,
  type HydraClient,
  type WriteSigner,
} from "@hydra/protocol";
import {
  analyzeLinkedGroupsForCreate,
  type LinkedGroupDraft,
} from "./workGroupHelpers.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import {
  DEFAULT_STALL_HARD_MIN,
  DEFAULT_STALL_WARN_MIN,
  parseAndValidateStallMinutes,
} from "./stallConfig.js";
import {
  DEFAULT_ALLOW_LEAD_STAFFING,
  DEFAULT_MAX_CONCURRENT_TURNS,
  parseAndValidateMaxConcurrentTurns,
} from "./workroomStaffingConfig.js";
import { WorkroomStaffingFields } from "./WorkroomStaffingBadges.js";
import {
  appendWorkspaceMountDraft,
  buildCreateWorkroomPayload,
  buildInitialSelectedMembers,
  computeMissingBoundScopes,
  normalizeWorkspacePath,
  probePathIsGitRepo,
  reconcileLeadSelection,
  removeWorkspaceDraft,
  setPrimaryWorkspaceDraft,
  shouldShowSingleCwdHint,
  toggleWorkspaceDraftAccess,
  toggleWorkspaceDraftWorktree,
  type BoundProjectScopeHint,
  type SelectedMemberDraft,
  type WorkspaceMountDraft,
} from "./newWorkroomDraft.js";
import { renderNewWorkroomMembersSection } from "./NewWorkroomMembersSection.js";
import { renderNewWorkroomWorkspacesSection } from "./NewWorkroomWorkspacesSection.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

export {
  allocateUniqueWorkspaceId,
  appendWorkspaceMountDraft,
  buildCreateWorkroomPayload,
  computeMissingBoundScopes,
  normalizeWorkspaceMounts,
  normalizeWorkspacePath,
  reconcileLeadSelection,
  shouldShowSingleCwdHint,
  type BoundProjectScopeHint,
  type SelectedMemberDraft,
  type WorkspaceMountDraft,
} from "./newWorkroomDraft.js";

export interface NewWorkroomModalProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  coworkers: ReadonlyArray<CoworkerSummary>;
  groups?: ReadonlyArray<CoworkerGroup>;
  groupsSupported?: boolean;
  initialGroupId?: string | null;
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>;
  recentPaths?: string[];
  initialMemberIds?: string[];
  initialMemberKeys?: string[];
  initialWorkspaces?: WorkspaceMountDraft[];
  machineReadOnly?: boolean;
  onClose: () => void;
  onCreated: (resp: CreateWorkroomResponse) => void;
  onRequestUnlock: () => void;
}

export function NewWorkroomModal({
  client,
  vault,
  machineId,
  coworkers,
  groups = [],
  groupsSupported = true,
  initialGroupId = null,
  knownScopes = [],
  recentPaths = [],
  initialMemberIds = [],
  initialMemberKeys = [],
  initialWorkspaces = [],
  machineReadOnly = false,
  onClose,
  onCreated,
  onRequestUnlock,
}: NewWorkroomModalProps) {
  const { t } = useTranslation();
  const initialGroup = useMemo(
    () => (initialGroupId ? (groups.find((g) => g.id === initialGroupId) ?? null) : null),
    [groups, initialGroupId]
  );

  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [linkedGroups, setLinkedGroups] = useState<LinkedGroupDraft[]>(() =>
    initialGroup
      ? [
          {
            group_id: initialGroup.id,
            group_name: initialGroup.name,
            sync_mode: "manual",
            default_lead_id: initialGroup.default_lead_id,
          },
        ]
      : []
  );
  const [importGroupSelectId, setImportGroupSelectId] = useState("");
  const [selectedMembers, setSelectedMembers] = useState<SelectedMemberDraft[]>(() =>
    buildInitialSelectedMembers({
      initialGroup,
      coworkers,
      initialMemberKeys,
      initialMemberIds,
    })
  );
  const [leadCoworkerId, setLeadCoworkerId] = useState<string>(() =>
    reconcileLeadSelection(
      selectedMembers.map((m) => m.coworker_id),
      initialGroup?.default_lead_id ?? ""
    )
  );
  const [workspaces, setWorkspaces] = useState<WorkspaceMountDraft[]>(initialWorkspaces);
  const [stallWarnMin, setStallWarnMin] = useState(String(DEFAULT_STALL_WARN_MIN));
  const [stallHardMin, setStallHardMin] = useState(String(DEFAULT_STALL_HARD_MIN));
  const [allowLeadStaffing, setAllowLeadStaffing] = useState(DEFAULT_ALLOW_LEAD_STAFFING);
  const [maxConcurrentTurns, setMaxConcurrentTurns] = useState(
    String(DEFAULT_MAX_CONCURRENT_TURNS)
  );
  const [autoRotateOnIdle, setAutoRotateOnIdle] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [probingPath, setProbingPath] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useMobileBackLayer({
    id: "new-workroom-modal",
    active: true,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!submitting) {
        onClose();
      }
    },
  });

  const selectedCoworkerObjects = useMemo(
    () =>
      selectedMembers
        .map((m) =>
          coworkers.find((c) => c.id === m.coworker_id && c.scope_root === m.scope_root)
        )
        .filter((c): c is CoworkerSummary => Boolean(c)),
    [selectedMembers, coworkers]
  );

  const effectiveLeadId = useMemo(
    () =>
      reconcileLeadSelection(
        selectedMembers.map((m) => m.coworker_id),
        leadCoworkerId
      ),
    [selectedMembers, leadCoworkerId]
  );

  const showSingleCwdHint = useMemo(
    () => shouldShowSingleCwdHint(selectedCoworkerObjects, workspaces.length),
    [selectedCoworkerObjects, workspaces.length]
  );

  const missingBoundScopes = useMemo(
    () => computeMissingBoundScopes(selectedMembers, workspaces, knownScopes),
    [selectedMembers, workspaces, knownScopes]
  );

  const availableGroupsToImport = useMemo(() => {
    const linkedSet = new Set(linkedGroups.map((lg) => lg.group_id));
    return groups.filter((g) => !linkedSet.has(g.id));
  }, [groups, linkedGroups]);

  const linkedGroupAnalysis = useMemo(
    () =>
      analyzeLinkedGroupsForCreate(
        linkedGroups,
        groups,
        coworkers,
        selectedMembers.map((m) => m.coworker_id)
      ),
    [linkedGroups, groups, coworkers, selectedMembers]
  );

  const handleImportGroup = (groupId?: string) => {
    const targetId = groupId || importGroupSelectId || availableGroupsToImport[0]?.id || "";
    const group = groups.find((g) => g.id === targetId);
    if (!group || linkedGroups.some((lg) => lg.group_id === group.id)) return;

    setLinkedGroups((prev) => [
      ...prev,
      {
        group_id: group.id,
        group_name: group.name,
        sync_mode: "manual",
        default_lead_id: group.default_lead_id,
      },
    ]);
    setImportGroupSelectId("");

    setSelectedMembers((prev) => {
      const seenIds = new Set(prev.map((m) => m.coworker_id));
      const next = [...prev];
      for (const gm of group.members) {
        if (seenIds.has(gm.coworker_id)) continue;
        const live = coworkers.find(
          (c) =>
            c.id === gm.coworker_id &&
            normalizeWorkspacePath(c.scope_root) ===
              normalizeWorkspacePath(gm.scope_root ?? "") &&
            c.trust_status === "trusted"
        );
        if (live) {
          seenIds.add(live.id);
          next.push({
            coworker_id: live.id,
            scope_root: live.scope_root,
            workspace_access: gm.default_access === "rw" ? "rw" : "ro",
          });
        }
      }
      return next;
    });

    if (linkedGroups.length === 0 && !leadCoworkerId && group.default_lead_id) {
      setLeadCoworkerId(group.default_lead_id);
    }
  };

  const toggleLinkedGroupSyncMode = (groupId: string) => {
    setLinkedGroups((prev) =>
      prev.map((lg) =>
        lg.group_id === groupId
          ? { ...lg, sync_mode: lg.sync_mode === "auto" ? "manual" : "auto" }
          : lg
      )
    );
  };

  const removeLinkedGroup = (groupId: string) => {
    setLinkedGroups((prev) => prev.filter((lg) => lg.group_id !== groupId));
  };

  const toggleMember = (coworker: CoworkerSummary) => {
    if (coworker.trust_status !== "trusted") return;
    setSelectedMembers((prev) => {
      const sameExact = prev.some(
        (m) =>
          m.coworker_id === coworker.id &&
          normalizeWorkspacePath(m.scope_root) === normalizeWorkspacePath(coworker.scope_root)
      );
      if (sameExact) {
        return prev.filter(
          (m) =>
            !(
              m.coworker_id === coworker.id &&
              normalizeWorkspacePath(m.scope_root) ===
                normalizeWorkspacePath(coworker.scope_root)
            )
        );
      }
      const withoutSameId = prev.filter((m) => m.coworker_id !== coworker.id);
      return [
        ...withoutSameId,
        {
          coworker_id: coworker.id,
          scope_root: coworker.scope_root,
          workspace_access: "rw" as const,
        },
      ];
    });
  };

  const handleMountBoundScope = async (hint: BoundProjectScopeHint) => {
    const cleaned = normalizeWorkspacePath(hint.scopeRoot);
    if (!cleaned || workspaces.some((w) => normalizeWorkspacePath(w.path) === cleaned)) return;
    setProbingPath(true);
    const isGitRepo =
      hint.isGitRepo !== undefined
        ? hint.isGitRepo
        : await probePathIsGitRepo(client, machineId, cleaned);
    setProbingPath(false);
    setWorkspaces((prev) => appendWorkspaceMountDraft(prev, cleaned, isGitRepo));
  };

  const handleMountAllBoundScopes = async () => {
    if (missingBoundScopes.length === 0) return;
    setProbingPath(true);
    const resolved = await Promise.all(
      missingBoundScopes.map(async (hint) => {
        const isGitRepo =
          hint.isGitRepo !== undefined
            ? hint.isGitRepo
            : await probePathIsGitRepo(client, machineId, hint.scopeRoot);
        return { path: hint.scopeRoot, isGitRepo };
      })
    );
    setProbingPath(false);
    setWorkspaces((prev) => {
      let next = [...prev];
      for (const item of resolved) {
        next = appendWorkspaceMountDraft(next, item.path, item.isGitRepo);
      }
      return next;
    });
  };

  const toggleMemberAccess = (coworkerId: string) => {
    setSelectedMembers((prev) =>
      prev.map((m) =>
        m.coworker_id === coworkerId
          ? { ...m, workspace_access: m.workspace_access === "rw" ? "ro" : "rw" }
          : m
      )
    );
  };

  const handleAddWorkspacePath = async (selectedPath: string) => {
    const cleaned = normalizeWorkspacePath(selectedPath);
    if (!cleaned) return;
    if (workspaces.some((w) => normalizeWorkspacePath(w.path) === cleaned)) {
      setPickerOpen(false);
      return;
    }
    setProbingPath(true);
    const isGitRepo = await probePathIsGitRepo(client, machineId, cleaned);
    setProbingPath(false);
    setWorkspaces((prev) => appendWorkspaceMountDraft(prev, cleaned, isGitRepo));
    setPickerOpen(false);
  };

  const setPrimaryWorkspace = (id: string) => {
    setWorkspaces((prev) => setPrimaryWorkspaceDraft(prev, id));
  };

  const toggleWorkspaceAccess = (id: string) => {
    setWorkspaces((prev) => toggleWorkspaceDraftAccess(prev, id));
  };

  const toggleWorkspaceWorktree = (id: string) => {
    setWorkspaces((prev) => toggleWorkspaceDraftWorktree(prev, id));
  };

  const removeWorkspace = (id: string) => {
    setWorkspaces((prev) => removeWorkspaceDraft(prev, id));
  };

  const handleCreate = async () => {
    if (!title.trim()) {
      setError(t("newWorkroom.errTitleRequired"));
      return;
    }
    if (selectedMembers.length === 0) {
      setError(t("newWorkroom.errSelectMember"));
      return;
    }
    const stallValidation = parseAndValidateStallMinutes(stallWarnMin, stallHardMin);
    if (!stallValidation.ok) {
      setError(t(stallValidation.errorKey));
      return;
    }
    const maxConcurrentValidation = parseAndValidateMaxConcurrentTurns(maxConcurrentTurns);
    if (!maxConcurrentValidation.ok) {
      setError(t(maxConcurrentValidation.errorKey));
      return;
    }
    setSubmitting(true);
    setError("");
    const payload = buildCreateWorkroomPayload({
      title,
      goal,
      members: selectedMembers,
      leadCoworkerId: effectiveLeadId,
      workspaces,
      linkedGroups: linkedGroups.map((lg) => ({
        group_id: lg.group_id,
        sync_mode: lg.sync_mode,
      })),
      autoRotateOnIdle,
      allowLeadStaffing,
      maxConcurrentTurns: maxConcurrentValidation.value,
      turnStallWarnSec: stallValidation.warnSec,
      turnStallHardSec: stallValidation.hardSec,
    });
    const res = await dispatchSignedCoworkerAction<CreateWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionCreateWorkroom,
      payload,
      onRequestUnlock,
    });
    setSubmitting(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("newWorkroom.errCreate"));
      return;
    }
    if (res.payload) onCreated(res.payload);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={t("newWorkroom.title")}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[90vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-accent-text" />
            <h2 className="text-sm font-semibold text-fg">{t("newWorkroom.title")}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("newWorkroom.closeAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-fg-secondary">
                {t("newWorkroom.fieldTitle")}
              </span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("newWorkroom.fieldTitlePlaceholder")}
                className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium text-fg-secondary">
                {t("newWorkroom.fieldGoal")}
              </span>
              <textarea
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                rows={3}
                placeholder={t("newWorkroom.fieldGoalPlaceholder")}
                className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
              />
            </label>
          </div>

          {renderNewWorkroomMembersSection({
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
            onImportGroupSelectChange: setImportGroupSelectId,
            onImportGroup: handleImportGroup,
            onToggleLinkedGroupSyncMode: toggleLinkedGroupSyncMode,
            onRemoveLinkedGroup: removeLinkedGroup,
            onSetLeadCoworkerId: setLeadCoworkerId,
            onToggleMember: toggleMember,
            onToggleMemberAccess: toggleMemberAccess,
            onMountBoundScope: (hint) => void handleMountBoundScope(hint),
            onMountAllBoundScopes: () => void handleMountAllBoundScopes(),
          })}

          {renderNewWorkroomWorkspacesSection({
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
            onTogglePicker: () => setPickerOpen((o) => !o),
            onClosePicker: () => setPickerOpen(false),
            onSelectWorkspacePath: (p) => void handleAddWorkspacePath(p),
            onGitInitWarning: (warn) => setError(warn),
            onSetPrimaryWorkspace: setPrimaryWorkspace,
            onToggleWorkspaceAccess: toggleWorkspaceAccess,
            onToggleWorkspaceWorktree: toggleWorkspaceWorktree,
            onUpdateWorkspaceBaseRef: (id, baseRef) =>
              setWorkspaces((prev) =>
                prev.map((item) => (item.id === id ? { ...item, gitBaseRef: baseRef } : item))
              ),
            onRemoveWorkspace: removeWorkspace,
            onRequestUnlock,
          })}

          <section className="rounded-xl border border-line bg-canvas p-3 space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("workroom.settings.fieldStallWarnMin")}
                </span>
                <input
                  type="number"
                  min={0}
                  max={59}
                  step={1}
                  data-testid="new-workroom-stall-warn-min"
                  value={stallWarnMin}
                  onChange={(e) => setStallWarnMin(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("workroom.settings.fieldStallHardMin")}
                </span>
                <input
                  type="number"
                  min={1}
                  max={60}
                  step={1}
                  data-testid="new-workroom-stall-hard-min"
                  value={stallHardMin}
                  onChange={(e) => setStallHardMin(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
                />
              </label>
            </div>
            <p className="text-[11px] text-fg-muted leading-snug">
              {t("workroom.settings.stallHint")}
            </p>
          </section>

          <WorkroomStaffingFields
            allowLeadStaffing={allowLeadStaffing}
            onAllowLeadStaffingChange={setAllowLeadStaffing}
            maxConcurrentTurns={maxConcurrentTurns}
            onMaxConcurrentTurnsChange={setMaxConcurrentTurns}
            allowTestId="new-workroom-allow-lead-staffing"
            maxConcurrentTestId="new-workroom-max-concurrent-turns"
            t={t}
          />

          <label className="flex items-start gap-2 rounded-xl border border-line bg-canvas px-3 py-2.5 cursor-pointer">
            <input
              type="checkbox"
              data-testid="new-workroom-auto-rotate"
              checked={autoRotateOnIdle}
              onChange={(e) => setAutoRotateOnIdle(e.target.checked)}
              className="mt-0.5 rounded border-line accent-accent shrink-0"
            />
            <span className="min-w-0 flex-1 flex flex-col gap-0.5">
              <span className="text-xs font-medium text-fg">
                {t("newWorkroom.autoRotateLabel")}
              </span>
              <span className="text-[11px] text-fg-muted leading-snug">
                {t("newWorkroom.autoRotateHint")}
              </span>
            </span>
          </label>
        </div>

        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleCreate()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            <span>{t("newWorkroom.create")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
