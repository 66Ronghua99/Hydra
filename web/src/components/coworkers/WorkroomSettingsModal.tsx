import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  FolderGit2,
  Info,
  Loader2,
  Plus,
  RotateCcw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  X,
} from "lucide-react";
import {
  ActionArchiveWorkroom,
  ActionUnarchiveWorkroom,
  ActionUpdateWorkroom,
  type CoworkerSummary,
  type HydraClient,
  type UpdateWorkroomRequest,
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
import { renderNewWorkroomWorkspacesSection } from "./NewWorkroomWorkspacesSection.js";
import {
  DEFAULT_STALL_HARD_MIN,
  DEFAULT_STALL_WARN_MIN,
  parseAndValidateStallMinutes,
  secondsToStallMinutes,
} from "./stallConfig.js";
import { utf8ByteLength } from "./workGroupHelpers.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { MAX_WORKROOM_CHARTER_BYTES } from "./workroomOrgHelpers.js";
import { WorkroomStaffingFields } from "./WorkroomStaffingBadges.js";
import {
  parseAndValidateMaxConcurrentTurns,
  resolveAllowLeadStaffing,
  resolveEffectiveMaxConcurrentTurns,
} from "./workroomStaffingConfig.js";
import {
  buildUpdatedWorkspaceMounts,
  getRemovedManagedWorktrees,
  hasWorkspaceDraftChanges,
  isAbsoluteWorkspacePath,
  parseAndValidateTurnFuse,
  resolveEffectiveMaxAutonomousTurns,
  resolveEffectiveSoftEscalateTurns,
  workroomMountsToDrafts,
  type SettingsWorkspaceDraft,
  type WorkroomSettingsSection,
} from "./workroomSettingsHelpers.js";
import { WorkroomDeleteConfirmModal } from "./WorkroomDeleteConfirmModal.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import { useTranslation } from "../../i18n/index.js";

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
  const [title, setTitle] = useState(workroom.title);
  const [goal, setGoal] = useState(workroom.goal ?? "");
  const [charter, setCharter] = useState(workroom.charter ?? "");
  const [autoRotate, setAutoRotate] = useState(Boolean(workroom.auto_rotate_on_idle));

  const [workspaces, setWorkspaces] = useState<SettingsWorkspaceDraft[]>(() =>
    workroomMountsToDrafts(workroom.workspaces)
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [probingPath, setProbingPath] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [removeRemovedWorktrees, setRemoveRemovedWorktrees] = useState(false);

  const [allowLeadStaffing, setAllowLeadStaffing] = useState(() =>
    resolveAllowLeadStaffing(workroom.allow_lead_staffing)
  );
  const [maxConcurrentTurns, setMaxConcurrentTurns] = useState(() =>
    String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns))
  );
  const [softTurns, setSoftTurns] = useState(() =>
    String(resolveEffectiveSoftEscalateTurns(workroom.soft_escalate_turns))
  );
  const [maxTurns, setMaxTurns] = useState(() =>
    String(resolveEffectiveMaxAutonomousTurns(workroom.max_autonomous_turns))
  );
  const [stallWarnMin, setStallWarnMin] = useState(() =>
    secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN)
  );
  const [stallHardMin, setStallHardMin] = useState(() =>
    secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN)
  );

  const [saving, setSaving] = useState(false);
  const [dangerBusy, setDangerBusy] = useState<"archive" | "unarchive" | null>(null);
  const [error, setError] = useState("");
  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Re-initialize form drafts when opened or switched to another room.
  useEffect(() => {
    if (!open) return;
    setSection(initialSection);
    setTitle(workroom.title);
    setGoal(workroom.goal ?? "");
    setCharter(workroom.charter ?? "");
    setAutoRotate(Boolean(workroom.auto_rotate_on_idle));
    setWorkspaces(workroomMountsToDrafts(workroom.workspaces));
    setPickerOpen(false);
    setProbingPath(false);
    setManualPath("");
    setRemoveRemovedWorktrees(false);
    setAllowLeadStaffing(resolveAllowLeadStaffing(workroom.allow_lead_staffing));
    setMaxConcurrentTurns(
      String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns))
    );
    setSoftTurns(String(resolveEffectiveSoftEscalateTurns(workroom.soft_escalate_turns)));
    setMaxTurns(String(resolveEffectiveMaxAutonomousTurns(workroom.max_autonomous_turns)));
    setStallWarnMin(
      secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN)
    );
    setStallHardMin(
      secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN)
    );
    setError("");
    setSaving(false);
    setDangerBusy(null);
    setConfirmArchiveOpen(false);
    setConfirmDeleteOpen(false);
    // Deliberately keyed on open, workroom.id, machineId, initialSection so live WS ticks do not wipe user edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, workroom.id, machineId, initialSection]);

  // Escape closes settings modal when no child confirmation dialog is open and not busy.
  useEffect(() => {
    if (
      !open ||
      !isTabVisible ||
      saving ||
      dangerBusy !== null ||
      confirmArchiveOpen ||
      confirmDeleteOpen
    ) {
      return;
    }
    if (typeof window === "undefined") return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, isTabVisible, saving, dangerBusy, confirmArchiveOpen, confirmDeleteOpen]);

  const turnFuseValidation = useMemo(
    () => parseAndValidateTurnFuse(softTurns, maxTurns),
    [softTurns, maxTurns]
  );

  const charterBytes = useMemo(() => utf8ByteLength(charter), [charter]);

  const memberCoworkers = useMemo(() => {
    const ids = new Set(workroom.members.map((m) => m.coworker_id));
    return coworkers.filter((c) => ids.has(c.id));
  }, [coworkers, workroom.members]);

  const showSingleCwdHint = useMemo(
    () => shouldShowSingleCwdHint(memberCoworkers, workspaces.length),
    [memberCoworkers, workspaces.length]
  );

  const removedManagedWorktrees = useMemo(
    () => getRemovedManagedWorktrees(workroom.workspaces, workspaces),
    [workroom.workspaces, workspaces]
  );

  const workspacesChanged = useMemo(
    () => hasWorkspaceDraftChanges(workroom.workspaces, workspaces),
    [workroom.workspaces, workspaces]
  );

  if (!open || !isTabVisible) return null;

  const editsDisabled = isArchived || writesDisabled || saving;

  const handleAddWorkspacePath = async (rawPath: string) => {
    const cleaned = normalizeWorkspacePath(rawPath);
    if (!cleaned) return;
    if (workspaces.some((w) => normalizeWorkspacePath(w.path) === cleaned)) {
      setPickerOpen(false);
      setManualPath("");
      return;
    }
    setProbingPath(true);
    setError("");
    const isGitRepo = await probePathIsGitRepo(client, machineId, cleaned);
    if (!mountedRef.current) return;
    setProbingPath(false);
    setWorkspaces((prev) => appendWorkspaceMountDraft(prev, cleaned, isGitRepo));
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

  const handleSetPrimaryWorkspace = (id: string) => {
    setWorkspaces((prev) => setPrimaryWorkspaceDraft(prev, id));
  };

  const handleToggleWorkspaceAccess = (id: string) => {
    setWorkspaces((prev) => toggleWorkspaceDraftAccess(prev, id));
  };

  const handleToggleWorkspaceWorktree = (id: string) => {
    setWorkspaces((prev) => toggleWorkspaceDraftWorktree(prev, id));
  };

  const handleRemoveWorkspace = (id: string) => {
    setWorkspaces((prev) => removeWorkspaceDraft(prev, id));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!machineId || editsDisabled) return;

    if (charterBytes > MAX_WORKROOM_CHARTER_BYTES) {
      setError(t("groups.errCharterTooLong"));
      setSection("general");
      return;
    }
    if (!turnFuseValidation.ok) {
      setError(t(turnFuseValidation.errorKey));
      setSection("guardrails");
      return;
    }
    const stallValidation = parseAndValidateStallMinutes(stallWarnMin, stallHardMin);
    if (!stallValidation.ok) {
      setError(t(stallValidation.errorKey));
      setSection("guardrails");
      return;
    }
    const maxConcurrentValidation = parseAndValidateMaxConcurrentTurns(maxConcurrentTurns);
    if (!maxConcurrentValidation.ok) {
      setError(t(maxConcurrentValidation.errorKey));
      setSection("guardrails");
      return;
    }

    setSaving(true);
    setError("");
    const payload: UpdateWorkroomRequest = {
      room_id: workroom.id,
      title: title.trim() || workroom.title,
      goal: goal.trim(),
      charter,
      max_autonomous_turns: turnFuseValidation.maxTurns,
      soft_escalate_turns: turnFuseValidation.softTurns,
      turn_stall_warn_sec: stallValidation.warnSec,
      turn_stall_hard_sec: stallValidation.hardSec,
      allow_lead_staffing: allowLeadStaffing,
      max_concurrent_turns: maxConcurrentValidation.value,
      auto_rotate_on_idle: autoRotate,
      ...(workspacesChanged
        ? {
            workspaces: buildUpdatedWorkspaceMounts(workspaces, workroom.workspaces),
            ...(removedManagedWorktrees.length > 0 && removeRemovedWorktrees
              ? { remove_removed_worktrees: true }
              : {}),
          }
        : {}),
    };

    const res = await dispatchSignedCoworkerAction<UpdateWorkroomResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroom,
      payload,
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
    const action = kind === "archive" ? ActionArchiveWorkroom : ActionUnarchiveWorkroom;
    const res = await dispatchSignedCoworkerAction<WorkroomActionResponse>({
      client,
      vault,
      machineId,
      action,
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

  const tabs: ReadonlyArray<{
    id: WorkroomSettingsSection;
    label: string;
    icon: React.ReactNode;
    badge?: number;
    danger?: boolean;
  }> = [
    {
      id: "general",
      label: t("workroom.settings.tabGeneral"),
      icon: <Settings2 className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      id: "workspaces",
      label: t("workroom.settings.tabWorkspaces"),
      icon: <FolderGit2 className="h-3.5 w-3.5 shrink-0" />,
      badge: workspaces.length > 0 ? workspaces.length : undefined,
    },
    {
      id: "guardrails",
      label: t("workroom.settings.tabGuardrails"),
      icon: <Sliders className="h-3.5 w-3.5 shrink-0" />,
    },
    {
      id: "danger",
      label: t("workroom.settings.tabDanger"),
      icon: <ShieldAlert className="h-3.5 w-3.5 shrink-0" />,
      danger: true,
    },
  ];

  return (
    <>
      <div
        data-testid="workroom-settings-backdrop"
        className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center bg-overlay sm:p-4"
        onClick={(e) => {
          if (
            e.target === e.currentTarget &&
            !saving &&
            dangerBusy === null &&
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
        {/* Sticky Header */}
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Settings2 className="h-4 w-4 text-accent-text shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg truncate">
                {t("workroom.settings.title")}
              </h2>
              <p className="text-[11px] text-fg-muted truncate">{workroom.title}</p>
            </div>
          </div>
          <button
            type="button"
            data-testid="workroom-settings-close-btn"
            disabled={saving || dangerBusy !== null}
            onClick={onClose}
            aria-label={t("workroom.settings.closeAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Sticky Section Tabs */}
        <div
          role="tablist"
          aria-label={t("workroom.settings.sectionsAria")}
          className="shrink-0 border-b border-line-subtle bg-surface px-3 sm:px-4 py-2 flex items-center gap-1 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const active = section === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`workroom-settings-tab-${tab.id}`}
                onClick={() => setSection(tab.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition shrink-0 ${
                  active
                    ? tab.danger
                      ? "bg-danger-subtle text-danger border border-danger-line"
                      : "bg-active text-fg border border-accent-line/60"
                    : tab.danger
                      ? "text-danger/80 hover:text-danger hover:bg-danger-subtle/50 border border-transparent"
                      : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span className="rounded-full bg-surface-subtle border border-line-subtle px-1.5 py-0.25 text-[10px] tabular-nums text-fg-secondary">
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {error && (
            <div
              role="alert"
              data-testid="workroom-settings-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start justify-between gap-2"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span className="break-words">{error}</span>
              </div>
              <button
                type="button"
                onClick={() => setError("")}
                aria-label={t("workroom.dismissErrorAria")}
                className="shrink-0 text-danger/80 hover:text-danger"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {isArchived && section !== "danger" && (
            <div
              role="status"
              data-testid="workroom-settings-archived-notice"
              className="rounded-xl border border-line bg-surface-subtle px-3 py-2.5 text-xs text-fg-secondary flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <Archive className="h-4 w-4 text-fg-muted shrink-0 mt-0.5" />
                <span className="leading-snug">{t("workroom.settings.archivedReadOnlyNotice")}</span>
              </div>
              <button
                type="button"
                onClick={() => setSection("danger")}
                className="rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg shrink-0 transition"
              >
                {t("workroom.settings.goToDangerZone")}
              </button>
            </div>
          )}

          {section === "general" && (
            <div className="space-y-4" data-testid="workroom-settings-panel-general">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("workroom.settings.fieldTitle")}
                </span>
                <input
                  type="text"
                  data-testid="workroom-settings-title"
                  disabled={editsDisabled}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("workroom.settings.fieldGoal")}
                </span>
                <textarea
                  rows={3}
                  data-testid="workroom-settings-goal"
                  disabled={editsDisabled}
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg focus:outline-none focus:border-accent-line resize-y disabled:opacity-50"
                />
              </label>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="workroom-settings-charter-input"
                    className="text-[11px] font-medium text-fg-secondary"
                  >
                    {t("org.charterHeading")}
                  </label>
                  <span
                    className={`text-[10px] font-mono tabular-nums ${
                      charterBytes > MAX_WORKROOM_CHARTER_BYTES ? "text-danger" : "text-fg-muted"
                    }`}
                  >
                    {charterBytes}/{MAX_WORKROOM_CHARTER_BYTES}B
                  </span>
                </div>
                <textarea
                  id="workroom-settings-charter-input"
                  data-testid="workroom-settings-charter"
                  rows={4}
                  disabled={editsDisabled}
                  value={charter}
                  onChange={(e) => {
                    setCharter(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder={t("org.charterPlaceholder")}
                  className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs font-mono text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y disabled:opacity-50"
                />
                <div className="rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 text-[10.5px] text-fg-muted flex items-start gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />
                  <span>{t("org.authorityPrecedenceHint")}</span>
                </div>
              </div>

              <label className="flex items-start gap-2 rounded-xl border border-line bg-canvas px-3 py-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="workroom-settings-auto-rotate"
                  disabled={editsDisabled}
                  checked={autoRotate}
                  onChange={(e) => setAutoRotate(e.target.checked)}
                  className="mt-0.5 rounded border-line accent-accent shrink-0"
                />
                <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <span className="text-xs font-medium text-fg">
                    {t("workroom.settings.autoRotateLabel")}
                  </span>
                  <span className="text-[11px] text-fg-muted leading-snug">
                    {t("workroom.settings.autoRotateHint")}
                  </span>
                </span>
              </label>
            </div>
          )}

          {section === "workspaces" && (
            <div className="space-y-3" data-testid="workroom-settings-panel-workspaces">
              <div className="rounded-lg border border-info-line/70 bg-info-subtle/50 px-3 py-2 text-[11px] text-info flex items-start gap-2">
                <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug">{t("workroom.settings.workspacesResetHint")}</span>
              </div>

              <div className={editsDisabled ? "pointer-events-none opacity-60" : ""}>
                {renderNewWorkroomWorkspacesSection({
                  t,
                  client,
                  vault,
                  machineId,
                  recentPaths,
                  machineReadOnly: writesDisabled,
                  workspaces,
                  pickerOpen: !editsDisabled && pickerOpen,
                  probingPath,
                  showSingleCwdHint,
                  onTogglePicker: () => setPickerOpen((o) => !o),
                  onClosePicker: () => setPickerOpen(false),
                  onSelectWorkspacePath: (p) => void handleAddWorkspacePath(p),
                  onGitInitWarning: (warn) => setError(warn),
                  onSetPrimaryWorkspace: handleSetPrimaryWorkspace,
                  onToggleWorkspaceAccess: handleToggleWorkspaceAccess,
                  onToggleWorkspaceWorktree: handleToggleWorkspaceWorktree,
                  onUpdateWorkspaceBaseRef: (id, baseRef) =>
                    setWorkspaces((prev) =>
                      prev.map((item) => (item.id === id ? { ...item, gitBaseRef: baseRef } : item))
                    ),
                  onRemoveWorkspace: handleRemoveWorkspace,
                  onRequestUnlock,
                })}
              </div>

              {!editsDisabled && (
                <div className="rounded-xl border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5">
                  <label
                    htmlFor="workroom-settings-manual-path"
                    className="text-[11px] font-medium text-fg-secondary block"
                  >
                    {t("workroom.settings.manualPathLabel")}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="workroom-settings-manual-path"
                      type="text"
                      data-testid="workroom-settings-manual-path-input"
                      value={manualPath}
                      onChange={(e) => {
                        setManualPath(e.target.value);
                        if (error) setError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddManualPath();
                        }
                      }}
                      placeholder={t("workroom.settings.manualPathPlaceholder")}
                      className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                    />
                    <button
                      type="button"
                      data-testid="workroom-settings-manual-path-add-btn"
                      disabled={!manualPath.trim() || probingPath}
                      onClick={handleAddManualPath}
                      className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-xs font-medium text-fg shrink-0 transition"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t("workroom.settings.manualPathAddBtn")}</span>
                    </button>
                  </div>
                </div>
              )}

              {removedManagedWorktrees.length > 0 && !editsDisabled && (
                <label className="flex items-start gap-2 rounded-xl border border-warning-line bg-warning-subtle/50 px-3 py-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="workroom-settings-remove-worktrees"
                    checked={removeRemovedWorktrees}
                    onChange={(e) => setRemoveRemovedWorktrees(e.target.checked)}
                    className="mt-0.5 rounded border-line accent-warning shrink-0"
                  />
                  <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                    <span className="text-xs font-medium text-fg">
                      {t("workroom.settings.removeRemovedWorktreesLabel", {
                        count: removedManagedWorktrees.length,
                      })}
                    </span>
                    <span className="text-[11px] text-fg-muted leading-snug">
                      {t("workroom.settings.removeRemovedWorktreesHint")}
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}

          {section === "guardrails" && (
            <div className="space-y-4" data-testid="workroom-settings-panel-guardrails">
              <div className={editsDisabled ? "pointer-events-none opacity-60" : ""}>
                <WorkroomStaffingFields
                  allowLeadStaffing={allowLeadStaffing}
                  onAllowLeadStaffingChange={setAllowLeadStaffing}
                  maxConcurrentTurns={maxConcurrentTurns}
                  onMaxConcurrentTurnsChange={setMaxConcurrentTurns}
                  allowTestId="workroom-settings-allow-lead-staffing"
                  maxConcurrentTestId="workroom-settings-max-concurrent-turns"
                  t={t}
                />
              </div>

              <section className="rounded-xl border border-line bg-canvas p-3 space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("workroom.settings.fieldSoftTurns")}
                    </span>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      data-testid="workroom-settings-soft-turns"
                      disabled={editsDisabled}
                      value={softTurns}
                      onChange={(e) => setSoftTurns(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong disabled:opacity-50"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-fg-secondary">
                      {t("workroom.settings.fieldMaxTurns")}
                    </span>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      data-testid="workroom-settings-max-turns"
                      disabled={editsDisabled}
                      value={maxTurns}
                      onChange={(e) => setMaxTurns(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong disabled:opacity-50"
                    />
                  </label>
                </div>
                {!turnFuseValidation.ok && (
                  <p
                    role="alert"
                    data-testid="workroom-settings-turn-fuse-error"
                    className="text-[11px] text-danger flex items-center gap-1.5"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{t(turnFuseValidation.errorKey)}</span>
                  </p>
                )}
              </section>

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
                      data-testid="workroom-settings-stall-warn-min"
                      disabled={editsDisabled}
                      value={stallWarnMin}
                      onChange={(e) => setStallWarnMin(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong disabled:opacity-50"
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
                      data-testid="workroom-settings-stall-hard-min"
                      disabled={editsDisabled}
                      value={stallHardMin}
                      onChange={(e) => setStallHardMin(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong disabled:opacity-50"
                    />
                  </label>
                </div>
                <p className="text-[11px] text-fg-muted leading-snug">
                  {t("workroom.settings.stallHint")}
                </p>
              </section>
            </div>
          )}

          {section === "danger" && (
            <div className="space-y-3" data-testid="workroom-settings-panel-danger">
              {/* Archive / Unarchive Card */}
              <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="text-xs font-semibold text-fg">
                    {isArchived
                      ? t("workroom.settings.dangerUnarchiveTitle")
                      : t("workroom.settings.dangerArchiveTitle")}
                  </div>
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    {isArchived
                      ? t("workroom.settings.dangerUnarchiveDesc")
                      : t("workroom.settings.dangerArchiveDesc")}
                  </p>
                </div>
                {isArchived ? (
                  <button
                    type="button"
                    data-testid="workroom-settings-unarchive-btn"
                    disabled={writesDisabled || dangerBusy !== null}
                    onClick={() => void handleDangerArchiveToggle("unarchive")}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-fg shrink-0 transition"
                  >
                    {dangerBusy === "unarchive" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" />
                    )}
                    <span>{t("workroom.action.unarchive")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="workroom-settings-archive-btn"
                    disabled={writesDisabled || dangerBusy !== null}
                    onClick={() => setConfirmArchiveOpen(true)}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-warning-line bg-warning-subtle hover:opacity-90 disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-warning shrink-0 transition"
                  >
                    {dangerBusy === "archive" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" />
                    )}
                    <span>{t("workroom.action.archive")}</span>
                  </button>
                )}
              </div>

              {/* Permanent Delete Card */}
              <div className="rounded-xl border border-danger-line bg-danger-subtle/35 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="text-xs font-semibold text-danger">
                    {t("workroom.settings.dangerDeleteTitle")}
                  </div>
                  <p className="text-[11px] text-fg-secondary leading-relaxed">
                    {t("workroom.settings.dangerDeleteDesc")}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="workroom-settings-delete-btn"
                  disabled={writesDisabled || dangerBusy !== null}
                  onClick={() => setConfirmDeleteOpen(true)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-3 py-1.5 text-xs font-semibold text-danger shrink-0 transition"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t("workroom.action.deletePermanently")}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Sticky Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving || dangerBusy !== null}
            onClick={onClose}
            className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover disabled:opacity-40 transition"
          >
            {section === "danger" || isArchived ? t("common.close") : t("common.cancel")}
          </button>
          {section !== "danger" && (
            <button
              type="submit"
              data-testid="workroom-settings-save-btn"
              disabled={editsDisabled || !turnFuseValidation.ok}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 py-1.5 text-xs font-medium text-accent-fg transition"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t("workroom.settings.save")}</span>
            </button>
          )}
        </div>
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
