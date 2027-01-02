import React from "react";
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
import type { WorkroomWorkspaceMount } from "@hydra/protocol";
import { renderNewWorkroomWorkspacesSection } from "./NewWorkroomWorkspacesSection.js";
import { MAX_WORKROOM_CHARTER_BYTES } from "./workroomOrgHelpers.js";
import { WorkroomStaffingFields } from "./WorkroomStaffingBadges.js";
import type {
  SettingsWorkspaceDraft,
  TurnFuseParseResult,
  WorkroomSettingsSection,
} from "./workroomSettingsHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

type NewWorkroomWorkspacesOpts = Parameters<typeof renderNewWorkroomWorkspacesSection>[0];

export function renderWorkroomSettingsHeader(opts: {
  t: TranslateFn;
  workroomTitle: string;
  closeDisabled: boolean;
  onClose: () => void;
}) {
  const { t, workroomTitle, closeDisabled, onClose } = opts;
  return (
    <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0">
        <Settings2 className="h-4 w-4 text-accent-text shrink-0" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-fg truncate">
            {t("workroom.settings.title")}
          </h2>
          <p className="text-[11px] text-fg-muted truncate">{workroomTitle}</p>
        </div>
      </div>
      <button
        type="button"
        data-testid="workroom-settings-close-btn"
        disabled={closeDisabled}
        onClick={onClose}
        aria-label={t("workroom.settings.closeAria")}
        className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 shrink-0"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

export function renderWorkroomSettingsTabs(opts: {
  t: TranslateFn;
  section: WorkroomSettingsSection;
  workspacesCount: number;
  onSelectSection: (next: WorkroomSettingsSection) => void;
}) {
  const { t, section, workspacesCount, onSelectSection } = opts;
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
      badge: workspacesCount > 0 ? workspacesCount : undefined,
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
            onClick={() => onSelectSection(tab.id)}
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
  );
}

export function renderWorkroomSettingsBanners(opts: {
  t: TranslateFn;
  error: string;
  onDismissError: () => void;
  isArchived: boolean;
  section: WorkroomSettingsSection;
  onGoToDanger: () => void;
}) {
  const { t, error, onDismissError, isArchived, section, onGoToDanger } = opts;
  return (
    <>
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
            onClick={onDismissError}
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
            <span className="leading-snug">
              {t("workroom.settings.archivedReadOnlyNotice")}
            </span>
          </div>
          <button
            type="button"
            onClick={onGoToDanger}
            className="rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg shrink-0 transition"
          >
            {t("workroom.settings.goToDangerZone")}
          </button>
        </div>
      )}
    </>
  );
}

export function renderWorkroomSettingsFooter(opts: {
  t: TranslateFn;
  section: WorkroomSettingsSection;
  isArchived: boolean;
  saving: boolean;
  closeDisabled: boolean;
  saveDisabled: boolean;
  onClose: () => void;
}) {
  const { t, section, isArchived, saving, closeDisabled, saveDisabled, onClose } = opts;
  return (
    <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-end gap-2">
      <button
        type="button"
        disabled={closeDisabled}
        onClick={onClose}
        className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover disabled:opacity-40 transition"
      >
        {section === "danger" || isArchived ? t("common.close") : t("common.cancel")}
      </button>
      {section !== "danger" && (
        <button
          type="submit"
          data-testid="workroom-settings-save-btn"
          disabled={saveDisabled}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 py-1.5 text-xs font-medium text-accent-fg transition"
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{t("workroom.settings.save")}</span>
        </button>
      )}
    </div>
  );
}

export function renderWorkroomSettingsGeneralSection(opts: {
  t: TranslateFn;
  title: string;
  onTitleChange: (next: string) => void;
  goal: string;
  onGoalChange: (next: string) => void;
  charter: string;
  charterBytes: number;
  onCharterChange: (next: string) => void;
  autoRotate: boolean;
  onAutoRotateChange: (next: boolean) => void;
  editsDisabled: boolean;
}) {
  const {
    t,
    title,
    onTitleChange,
    goal,
    onGoalChange,
    charter,
    charterBytes,
    onCharterChange,
    autoRotate,
    onAutoRotateChange,
    editsDisabled,
  } = opts;

  return (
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
          onChange={(e) => onTitleChange(e.target.value)}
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
          onChange={(e) => onGoalChange(e.target.value)}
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
          onChange={(e) => onCharterChange(e.target.value)}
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
          onChange={(e) => onAutoRotateChange(e.target.checked)}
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
  );
}

export function renderWorkroomSettingsWorkspacesSection(
  opts: Omit<NewWorkroomWorkspacesOpts, "machineReadOnly" | "workspaces"> & {
    writesDisabled: boolean;
    editsDisabled: boolean;
    workspaces: ReadonlyArray<SettingsWorkspaceDraft>;
    manualPath: string;
    removedManagedWorktrees: ReadonlyArray<WorkroomWorkspaceMount>;
    removeRemovedWorktrees: boolean;
    onManualPathChange: (next: string) => void;
    onAddManualPath: () => void;
    onRemoveRemovedWorktreesChange: (next: boolean) => void;
  }
) {
  const {
    writesDisabled,
    editsDisabled,
    workspaces,
    pickerOpen,
    probingPath,
    manualPath,
    removedManagedWorktrees,
    removeRemovedWorktrees,
    onManualPathChange,
    onAddManualPath,
    onRemoveRemovedWorktreesChange,
    ...pickerProps
  } = opts;
  const { t } = pickerProps;

  return (
    <div className="space-y-3" data-testid="workroom-settings-panel-workspaces">
      <div className="rounded-lg border border-info-line/70 bg-info-subtle/50 px-3 py-2 text-[11px] text-info flex items-start gap-2">
        <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <span className="leading-snug">{t("workroom.settings.workspacesResetHint")}</span>
      </div>

      <div className={editsDisabled ? "pointer-events-none opacity-60" : ""}>
        {renderNewWorkroomWorkspacesSection({
          ...pickerProps,
          machineReadOnly: writesDisabled,
          workspaces,
          pickerOpen: !editsDisabled && pickerOpen,
          probingPath,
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
              onChange={(e) => onManualPathChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onAddManualPath();
                }
              }}
              placeholder={t("workroom.settings.manualPathPlaceholder")}
              className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
            <button
              type="button"
              data-testid="workroom-settings-manual-path-add-btn"
              disabled={!manualPath.trim() || probingPath}
              onClick={onAddManualPath}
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
            onChange={(e) => onRemoveRemovedWorktreesChange(e.target.checked)}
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
  );
}

export function renderWorkroomSettingsGuardrailsSection(opts: {
  t: TranslateFn;
  editsDisabled: boolean;
  allowLeadStaffing: boolean;
  onAllowLeadStaffingChange: (next: boolean) => void;
  maxConcurrentTurns: string;
  onMaxConcurrentTurnsChange: (next: string) => void;
  softTurns: string;
  onSoftTurnsChange: (next: string) => void;
  maxTurns: string;
  onMaxTurnsChange: (next: string) => void;
  turnFuseValidation: TurnFuseParseResult;
  stallWarnMin: string;
  onStallWarnMinChange: (next: string) => void;
  stallHardMin: string;
  onStallHardMinChange: (next: string) => void;
}) {
  const {
    t,
    editsDisabled,
    allowLeadStaffing,
    onAllowLeadStaffingChange,
    maxConcurrentTurns,
    onMaxConcurrentTurnsChange,
    softTurns,
    onSoftTurnsChange,
    maxTurns,
    onMaxTurnsChange,
    turnFuseValidation,
    stallWarnMin,
    onStallWarnMinChange,
    stallHardMin,
    onStallHardMinChange,
  } = opts;

  return (
    <div className="space-y-4" data-testid="workroom-settings-panel-guardrails">
      <div className={editsDisabled ? "pointer-events-none opacity-60" : ""}>
        <WorkroomStaffingFields
          allowLeadStaffing={allowLeadStaffing}
          onAllowLeadStaffingChange={onAllowLeadStaffingChange}
          maxConcurrentTurns={maxConcurrentTurns}
          onMaxConcurrentTurnsChange={onMaxConcurrentTurnsChange}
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
              onChange={(e) => onSoftTurnsChange(e.target.value)}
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
              onChange={(e) => onMaxTurnsChange(e.target.value)}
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
              onChange={(e) => onStallWarnMinChange(e.target.value)}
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
              onChange={(e) => onStallHardMinChange(e.target.value)}
              className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong disabled:opacity-50"
            />
          </label>
        </div>
        <p className="text-[11px] text-fg-muted leading-snug">
          {t("workroom.settings.stallHint")}
        </p>
      </section>
    </div>
  );
}

export function renderWorkroomSettingsDangerSection(opts: {
  t: TranslateFn;
  isArchived: boolean;
  writesDisabled: boolean;
  dangerBusy: "archive" | "unarchive" | null;
  onUnarchive: () => void;
  onRequestArchive: () => void;
  onRequestDelete: () => void;
}) {
  const {
    t,
    isArchived,
    writesDisabled,
    dangerBusy,
    onUnarchive,
    onRequestArchive,
    onRequestDelete,
  } = opts;

  return (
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
            onClick={onUnarchive}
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
            onClick={onRequestArchive}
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
          onClick={onRequestDelete}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-3 py-1.5 text-xs font-semibold text-danger shrink-0 transition"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>{t("workroom.action.deletePermanently")}</span>
        </button>
      </div>
    </div>
  );
}
