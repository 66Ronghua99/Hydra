import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActionArchiveWorkroom,
  ActionUnarchiveWorkroom,
  ActionUpdateWorkroom,
  type CoworkerSummary,
  type HydraClient,
  type UpdateWorkroomResponse,
  type WorkroomActionResponse,
  type WorkroomSummary,
  type WriteSigner,
} from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import {
  appendWorkspaceMountDraft,
  normalizeWorkspacePath,
  probePathIsGitRepo,
  removeWorkspaceDraft,
  setPrimaryWorkspaceDraft,
  shouldShowSingleCwdHint,
  toggleWorkspaceDraftAccess,
  toggleWorkspaceDraftWorktree,
} from "./newWorkroomDraft.js";
import { utf8ByteLength } from "./workGroupHelpers.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import {
  buildInitialSettingsDraft,
  getRemovedManagedWorktrees,
  isAbsoluteWorkspacePath,
  parseAndValidateTurnFuse,
  validateAndBuildUpdateWorkroomPayload,
  type WorkroomSettingsFormDraft,
  type WorkroomSettingsSection,
} from "./workroomSettingsHelpers.js";
import {
  renderWorkroomSettingsBanners,
  renderWorkroomSettingsDangerSection,
  renderWorkroomSettingsFooter,
  renderWorkroomSettingsGeneralSection,
  renderWorkroomSettingsGuardrailsSection,
  renderWorkroomSettingsHeader,
  renderWorkroomSettingsTabs,
  renderWorkroomSettingsWorkspacesSection,
} from "./WorkroomSettingsSections.js";
import { WorkroomDeleteConfirmModal } from "./WorkroomDeleteConfirmModal.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

export type { WorkroomSettingsSection } from "./workroomSettingsHelpers.js";

export interface WorkroomSettingsModalProps {
  open: boolean;
  initialSection?: WorkroomSettingsSection;
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  coworkers?: ReadonlyArray<CoworkerSummary>;
  recentPaths?: string[];
  writesDisabled: boolean;
  onClose: () => void;
  onWorkroomUpdated: (updated: WorkroomSummary, notice?: string) => void;
  onWorkroomDeleted: (roomId: string) => void;
  onRequestUnlock: () => void;
}

export function WorkroomSettingsModal({
  open,
  initialSection = "general",
  client,
  vault,
  machineId,
  workroom,
  coworkers = [],
  recentPaths = [],
  writesDisabled,
  onClose,
  onWorkroomUpdated,
  onWorkroomDeleted,
  onRequestUnlock,
}: WorkroomSettingsModalProps) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const isArchived = workroom.status === "archived";

  const [section, setSection] = useState<WorkroomSettingsSection>(initialSection);
  const [draft, setDraft] = useState<WorkroomSettingsFormDraft>(() =>
    buildInitialSettingsDraft(workroom)
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [probingPath, setProbingPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [dangerBusy, setDangerBusy] = useState<"archive" | "unarchive" | null>(null);
  const [error, setError] = useState("");
  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const patchDraft = (patch: Partial<WorkroomSettingsFormDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Re-initialize drafts only when opened or switched to another room (live WS ticks must not wipe edits).
  useEffect(() => {
    if (!open) return;
    setSection(initialSection);
    setDraft(buildInitialSettingsDraft(workroom));
    setPickerOpen(false);
    setProbingPath(false);
    setManualPath("");
    setError("");
    setSaving(false);
    setDangerBusy(null);
    setConfirmArchiveOpen(false);
    setConfirmDeleteOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, workroom.id, machineId, initialSection]);

  useMobileBackLayer({
    id: "workroom-settings-modal",
    active: open && isTabVisible,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!saving && dangerBusy === null && !confirmArchiveOpen && !confirmDeleteOpen) {
        onCloseRef.current();
      }
    },
  });

  // Escape closes settings modal when no child confirmation dialog is open and not busy.
  useEffect(() => {
    if (
      !open ||
      !isTabVisible ||
      saving ||
      dangerBusy !== null ||
      confirmArchiveOpen ||
      confirmDeleteOpen ||
      typeof window === "undefined"
    ) {
      return;
    }
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, isTabVisible, saving, dangerBusy, confirmArchiveOpen, confirmDeleteOpen]);

  const turnFuseValidation = useMemo(
    () => parseAndValidateTurnFuse(draft.softTurns, draft.maxTurns),
    [draft.softTurns, draft.maxTurns]
  );
  const charterBytes = useMemo(() => utf8ByteLength(draft.charter), [draft.charter]);
  const memberCoworkers = useMemo(() => {
    const ids = new Set(workroom.members.map((m) => m.coworker_id));
    return coworkers.filter((c) => ids.has(c.id));
  }, [coworkers, workroom.members]);
  const showSingleCwdHint = useMemo(
    () => shouldShowSingleCwdHint(memberCoworkers, draft.workspaces.length),
    [memberCoworkers, draft.workspaces.length]
  );
  const removedManagedWorktrees = useMemo(
    () => getRemovedManagedWorktrees(workroom.workspaces, draft.workspaces),
    [workroom.workspaces, draft.workspaces]
  );

  if (!open || !isTabVisible) return null;

  const editsDisabled = isArchived || writesDisabled || saving;

  const handleAddWorkspacePath = async (rawPath: string) => {
    const cleaned = normalizeWorkspacePath(rawPath);
    if (!cleaned) return;
    if (draft.workspaces.some((w) => normalizeWorkspacePath(w.path) === cleaned)) {
      setPickerOpen(false);
      setManualPath("");
      return;
    }
    setProbingPath(true);
    setError("");
    const isGitRepo = await probePathIsGitRepo(client, machineId, cleaned);
    if (!mountedRef.current) return;
    setProbingPath(false);
    setDraft((prev) => ({
      ...prev,
      workspaces: appendWorkspaceMountDraft(prev.workspaces, cleaned, isGitRepo),
    }));
    setPickerOpen(false);
    setManualPath("");
  };

  const handleAddManualPath = () => {
    const trimmed = manualPath.trim();
    if (!trimmed) return;
    if (!isAbsoluteWorkspacePath(trimmed)) {
      setError(t("workroom.settings.errAbsolutePathRequired"));
      return;
    }
    void handleAddWorkspacePath(trimmed);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!machineId || editsDisabled) return;

    const built = validateAndBuildUpdateWorkroomPayload(workroom, draft);
    if (!built.ok) {
      setError(t(built.errorKey));
      setSection(built.section);
      return;
    }

    setSaving(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<UpdateWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroom,
      payload: built.payload,
      onRequestUnlock,
    });
    if (!mountedRef.current) return;
    setSaving(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("workroom.settings.errUpdate"));
      return;
    }
    if (res.payload?.workroom) {
      const resetMembers = res.payload.reset_members ?? [];
      const notice =
        resetMembers.length > 0
          ? t("workroom.settings.resetMembersNotice", {
              members: resetMembers.map((id) => `@${id}`).join(", "),
            })
          : undefined;
      onWorkroomUpdated(res.payload.workroom, notice);
    }
    onClose();
  };

  const handleDangerArchiveToggle = async (kind: "archive" | "unarchive") => {
    if (!machineId || writesDisabled || dangerBusy !== null) return;
    setDangerBusy(kind);
    setError("");
    const res = await dispatchSignedCoworkerAction<WorkroomActionResponse>({
      client,
      vault,
      machineId,
      action: kind === "archive" ? ActionArchiveWorkroom : ActionUnarchiveWorkroom,
      payload: { room_id: workroom.id },
      onRequestUnlock,
    });
    if (!mountedRef.current) return;
    setDangerBusy(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("feed.banner.errAction", { kind }));
      return;
    }
    if (res.payload?.workroom) {
      onWorkroomUpdated(res.payload.workroom);
    }
  };

  const archiveSpec = confirmArchiveOpen
    ? buildWorkroomConfirmation({ kind: "archive", workroomTitle: workroom.title }, t)
    : null;
  const closeDisabled = saving || dangerBusy !== null;

  return (
    <>
      <div
        data-testid="workroom-settings-backdrop"
        className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center bg-overlay sm:p-4"
        onClick={(e) => {
          if (
            e.target === e.currentTarget &&
            !closeDisabled &&
            !confirmArchiveOpen &&
            !confirmDeleteOpen
          ) {
            onClose();
          }
        }}
      >
        <form
          noValidate
          role="dialog"
          aria-modal="true"
          aria-label={t("workroom.settings.title")}
          data-testid="workroom-settings-modal"
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => void handleSave(e)}
          className="w-full h-full sm:h-auto sm:max-w-2xl sm:max-h-[90vh] sm:rounded-2xl sm:border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
        >
          {renderWorkroomSettingsHeader({
            t,
            workroomTitle: workroom.title,
            closeDisabled,
            onClose,
          })}

          {renderWorkroomSettingsTabs({
            t,
            section,
            workspacesCount: draft.workspaces.length,
            onSelectSection: setSection,
          })}

          {/* Scrollable Content Body */}
          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
            {renderWorkroomSettingsBanners({
              t,
              error,
              onDismissError: () => setError(""),
              isArchived,
              section,
              onGoToDanger: () => setSection("danger"),
            })}

            {section === "general" &&
              renderWorkroomSettingsGeneralSection({
                t,
                title: draft.title,
                onTitleChange: (next) => patchDraft({ title: next }),
                goal: draft.goal,
                onGoalChange: (next) => patchDraft({ goal: next }),
                charter: draft.charter,
                charterBytes,
                onCharterChange: (next) => {
                  patchDraft({ charter: next });
                  if (error) setError("");
                },
                autoRotate: draft.autoRotate,
                onAutoRotateChange: (next) => patchDraft({ autoRotate: next }),
                editsDisabled,
              })}

            {section === "workspaces" &&
              renderWorkroomSettingsWorkspacesSection({
                t,
                client,
                vault,
                machineId,
                recentPaths,
                writesDisabled,
                editsDisabled,
                workspaces: draft.workspaces,
                pickerOpen,
                probingPath,
                showSingleCwdHint,
                manualPath,
                removedManagedWorktrees,
                removeRemovedWorktrees: draft.removeRemovedWorktrees,
                onTogglePicker: () => setPickerOpen((o) => !o),
                onClosePicker: () => setPickerOpen(false),
                onSelectWorkspacePath: (p) => void handleAddWorkspacePath(p),
                onGitInitWarning: setError,
                onSetPrimaryWorkspace: (id) =>
                  setDraft((prev) => ({
                    ...prev,
                    workspaces: setPrimaryWorkspaceDraft(prev.workspaces, id),
                  })),
                onToggleWorkspaceAccess: (id) =>
                  setDraft((prev) => ({
                    ...prev,
                    workspaces: toggleWorkspaceDraftAccess(prev.workspaces, id),
                  })),
                onToggleWorkspaceWorktree: (id) =>
                  setDraft((prev) => ({
                    ...prev,
                    workspaces: toggleWorkspaceDraftWorktree(prev.workspaces, id),
                  })),
                onUpdateWorkspaceBaseRef: (id, baseRef) =>
                  setDraft((prev) => ({
                    ...prev,
                    workspaces: prev.workspaces.map((item) =>
                      item.id === id ? { ...item, gitBaseRef: baseRef } : item
                    ),
                  })),
                onRemoveWorkspace: (id) =>
                  setDraft((prev) => ({
                    ...prev,
                    workspaces: removeWorkspaceDraft(prev.workspaces, id),
                  })),
                onManualPathChange: (next) => {
                  setManualPath(next);
                  if (error) setError("");
                },
                onAddManualPath: handleAddManualPath,
                onRemoveRemovedWorktreesChange: (next) =>
                  patchDraft({ removeRemovedWorktrees: next }),
                onRequestUnlock,
              })}

            {section === "guardrails" &&
              renderWorkroomSettingsGuardrailsSection({
                t,
                editsDisabled,
                allowLeadStaffing: draft.allowLeadStaffing,
                onAllowLeadStaffingChange: (next) => patchDraft({ allowLeadStaffing: next }),
                maxConcurrentTurns: draft.maxConcurrentTurns,
                onMaxConcurrentTurnsChange: (next) => patchDraft({ maxConcurrentTurns: next }),
                softTurns: draft.softTurns,
                onSoftTurnsChange: (next) => patchDraft({ softTurns: next }),
                maxTurns: draft.maxTurns,
                onMaxTurnsChange: (next) => patchDraft({ maxTurns: next }),
                turnFuseValidation,
                stallWarnMin: draft.stallWarnMin,
                onStallWarnMinChange: (next) => patchDraft({ stallWarnMin: next }),
                stallHardMin: draft.stallHardMin,
                onStallHardMinChange: (next) => patchDraft({ stallHardMin: next }),
              })}

            {section === "danger" &&
              renderWorkroomSettingsDangerSection({
                t,
                isArchived,
                writesDisabled,
                dangerBusy,
                onUnarchive: () => void handleDangerArchiveToggle("unarchive"),
                onRequestArchive: () => setConfirmArchiveOpen(true),
                onRequestDelete: () => setConfirmDeleteOpen(true),
              })}
          </div>

          {renderWorkroomSettingsFooter({
            t,
            section,
            isArchived,
            saving,
            closeDisabled,
            saveDisabled: editsDisabled || !turnFuseValidation.ok,
            onClose,
          })}
        </form>
      </div>

      {archiveSpec && (
        <ConfirmActionModal
          open={true}
          title={archiveSpec.title}
          description={archiveSpec.description}
          confirmLabel={archiveSpec.confirmLabel}
          tone={archiveSpec.tone}
          busy={dangerBusy === "archive"}
          onCancel={() => setConfirmArchiveOpen(false)}
          onConfirm={() => {
            setConfirmArchiveOpen(false);
            void handleDangerArchiveToggle("archive");
          }}
        />
      )}

      <WorkroomDeleteConfirmModal
        open={confirmDeleteOpen}
        client={client}
        vault={vault}
        machineId={machineId}
        workroom={workroom}
        onCancel={() => setConfirmDeleteOpen(false)}
        onDeleted={(roomId) => {
          onWorkroomDeleted(roomId);
          onClose();
        }}
        onError={setError}
        onRequestUnlock={onRequestUnlock}
      />
    </>
  );
}
