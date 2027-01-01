import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Loader2,
  MessageSquareCode,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type {
  CoworkerDetail,
  CoworkerSetupSessionState,
  CoworkerSummary,
  HydraClient,
  MachineInfo,
  WriteSigner,
} from "@hydra/protocol";
import { CoworkerSkillsTab } from "./CoworkerSkillsTab.js";
import { CoworkerSetupChatPanel } from "./CoworkerSetupChatPanel.js";
import {
  CoworkerProfileTransferMenu,
  useTransferMenu,
} from "./CoworkerProfileTransferMenu.js";
import { CoworkerProfileTrustPanels } from "./CoworkerProfileTrustPanels.js";
import { CoworkerProfileEditorForm } from "./CoworkerProfileEditorForm.js";
import { CoworkerSetupCloseGuardModal } from "./CoworkerSetupCloseGuardModal.js";
import { MemberOriginBadge } from "./WorkroomStaffingBadges.js";
import {
  buildTrustCoworkerPayload,
  buildUpdateCoworkerPayload,
  canSaveCoworkerProfile,
  resolveTrustPreviewSoul,
  useCoworkerProfileState,
} from "./useCoworkerProfileState.js";
import { useCoworkerSetupLifecycle } from "./useCoworkerSetupLifecycle.js";
import {
  formatCoworkerScopeLabel,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export {
  buildTrustCoworkerPayload,
  buildUpdateCoworkerPayload,
  canSaveCoworkerProfile,
  resolveTrustPreviewSoul,
};

export type CoworkerProfileDocTab = "soul" | "memory" | "skills" | "setup";

export interface CoworkerProfileDrawerProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  coworker: CoworkerSummary;
  initialDetail?: CoworkerDetail | null;
  initialDoc?: CoworkerProfileDocTab;
  initialSetupSession?: CoworkerSetupSessionState | null;
  reloadTrigger?: number;
  writableOtherMachines?: ReadonlyArray<MachineInfo>;
  onClose: () => void;
  onUpdated: (detail: CoworkerDetail) => void;
  onSummaryUpdated?: (summary: CoworkerSummary) => void;
  onDeleted: (coworkerId: string, scopeRoot: string) => void;
  onTrusted?: (summary: CoworkerSummary) => void;
  onPendingMemoryCountChanged?: (
    coworkerId: string,
    scopeRoot: string,
    count: number
  ) => void;
  onOverwriteFromBundle?: (coworker: CoworkerSummary) => void;
  onPushToMachine?: (detail: CoworkerDetail, targetMachine: MachineInfo) => void;
  writesDisabled?: boolean;
  onRequestUnlock: () => void;
}

export function CoworkerProfileDrawer({
  client,
  vault,
  machineId,
  coworker,
  initialDetail,
  initialDoc = "soul",
  initialSetupSession = null,
  reloadTrigger = 0,
  writableOtherMachines = [],
  onClose,
  onUpdated,
  onSummaryUpdated,
  onDeleted,
  onTrusted,
  onPendingMemoryCountChanged,
  onOverwriteFromBundle,
  onPushToMachine,
  writesDisabled = false,
  onRequestUnlock,
}: CoworkerProfileDrawerProps) {
  const { t, locale } = useTranslation();
  const [activeDoc, setActiveDoc] = useState<CoworkerProfileDocTab>(initialDoc);
  const [docMode, setDocMode] = useState<"edit" | "preview">("edit");

  useEffect(() => {
    setActiveDoc(initialDoc);
  }, [coworker.id, coworker.scope_root, initialDoc]);

  const profile = useCoworkerProfileState({
    client,
    vault,
    machineId,
    coworker,
    initialDetail,
    reloadTrigger,
    onUpdated,
    onSummaryUpdated,
    onDeleted,
    onTrusted,
    onPendingMemoryCountChanged,
    onRequestUnlock,
    t,
  });

  const setup = useCoworkerSetupLifecycle({
    client,
    vault,
    machineId,
    coworkerId: coworker.id,
    coworkerScopeRoot: coworker.scope_root,
    summaryId: profile.summary.id,
    summaryScopeRoot: profile.summary.scope_root,
    initialSetupSession,
    onClose,
    onRequestUnlock,
    onSetupSettled: profile.handleSetupSettled,
    onSetupDestroyed: profile.handleSetupDestroyedSummary,
    onSummaryUpdated: profile.applySummaryUpdate,
    onError: profile.setError,
    t,
  });

  const transferMenu = useTransferMenu();

  const handleOpenSetupTab = useCallback(() => {
    setActiveDoc("setup");
  }, []);

  const colorToken = getCoworkerColorToken(
    profile.fields.color || profile.summary.color,
    profile.summary.id
  );

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-overlay"
      onClick={setup.handleRequestClose}
    >
      <aside
        role="dialog"
        aria-label={t("profile.dialogAria", { name: profile.summary.name })}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl h-full border-l border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div
          data-testid="coworker-profile-drawer-header"
          className="shrink-0 px-4 py-3 border-b border-line-subtle flex items-center justify-between gap-3 bg-surface-subtle"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`h-9 w-9 rounded-xl border flex items-center justify-center text-sm font-semibold shrink-0 ${colorToken.avatar}`}
            >
              {profile.fields.avatar.trim() ||
                getCoworkerInitials(profile.fields.name, profile.summary.id)}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-fg truncate">
                  {profile.fields.name || profile.summary.name}
                </h2>
                <span className="font-mono text-[11px] text-fg-muted shrink-0">
                  @{profile.summary.id}
                </span>
                <span className="rounded-md border border-line-subtle bg-surface px-1.5 py-0.5 text-[10px] text-fg-secondary shrink-0">
                  {formatCoworkerScopeLabel(profile.summary.scope_root, locale)}
                </span>
                <MemberOriginBadge
                  ephemeral={profile.summary.ephemeral}
                  createdBy={profile.summary.created_by}
                  testId={`profile-origin-badge-${profile.summary.id}`}
                  t={t}
                />
              </div>
              <p className="text-[11px] text-fg-muted truncate">
                {profile.fields.title || profile.summary.title}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {profile.detailLoaded && (
              <CoworkerProfileTransferMenu
                open={transferMenu.transferMenuOpen}
                menuRef={transferMenu.transferMenuRef}
                summary={profile.summary}
                loadedSoulMd={profile.loadedSoulMd}
                loadedMemoryMd={profile.loadedMemoryMd}
                writableOtherMachines={writableOtherMachines}
                writesDisabled={writesDisabled}
                onToggle={transferMenu.toggleTransferMenu}
                onClose={transferMenu.closeTransferMenu}
                onOverwriteFromBundle={onOverwriteFromBundle}
                onPushToMachine={onPushToMachine}
                onNotice={profile.setNotice}
                onError={profile.setError}
                t={t}
              />
            )}

            <button
              type="button"
              onClick={setup.handleRequestClose}
              aria-label={t("profile.closeAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 4-Tab Drawer Navigation (SOUL.md | MEMORY.md | Skills | Setup Chat) */}
        <div
          data-testid="coworker-profile-tabs"
          role="tablist"
          className="shrink-0 px-3 py-2 border-b border-line-subtle bg-surface flex flex-wrap items-center gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "soul"}
            data-testid="profile-tab-soul"
            onClick={() => setActiveDoc("soul")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "soul"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>SOUL.md</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "memory"}
            data-testid="profile-tab-memory"
            onClick={() => setActiveDoc("memory")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "memory"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 text-success shrink-0" />
            <span>MEMORY.md</span>
            {profile.pendingCandidateCount > 0 && (
              <span
                data-testid="profile-memory-pending-badge"
                className="rounded-full bg-warning-subtle border border-warning-line px-1.5 py-0.25 text-[10px] font-semibold text-warning tabular-nums"
              >
                {profile.pendingCandidateCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "skills"}
            data-testid="profile-tab-skills"
            onClick={() => setActiveDoc("skills")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "skills"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <Wrench className="h-3.5 w-3.5 text-info shrink-0" />
            <span>{t("profile.tabSkills")}</span>
            {profile.privateSkillCount > 0 && (
              <span
                data-testid="profile-skills-count-badge"
                className="rounded-full bg-info-subtle border border-info-line px-1.5 py-0.25 text-[10px] font-semibold text-info tabular-nums"
              >
                {profile.privateSkillCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "setup"}
            data-testid="profile-tab-setup"
            onClick={() => setActiveDoc("setup")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "setup"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <MessageSquareCode className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("profile.tabSetupChat")}</span>
            {setup.hasActiveSetupSession && (
              <span
                data-testid="profile-setup-active-dot"
                data-setup-dot-tone={
                  setup.setupNeedsApproval ? "approval" : "active"
                }
                aria-label={
                  setup.setupNeedsApproval
                    ? t("profile.setupActiveDotApprovalAria")
                    : t("profile.setupActiveDotRunningAria")
                }
                className={`h-2 w-2 rounded-full animate-pulse shrink-0 ${
                  setup.setupNeedsApproval
                    ? "bg-warning-solid"
                    : "bg-success-solid"
                }`}
              />
            )}
          </button>
        </div>

        {/* Body */}
        <div
          data-testid="coworker-profile-drawer-body"
          className={
            activeDoc === "setup"
              ? "flex-1 min-h-0 flex flex-col overflow-hidden p-4 gap-3"
              : "flex-1 min-h-0 overflow-y-auto p-4 space-y-4"
          }
        >
          {profile.error && (
            <div
              role="alert"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{profile.error}</span>
            </div>
          )}

          {profile.notice && (
            <div className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center gap-2">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{profile.notice}</span>
            </div>
          )}

          <CoworkerProfileTrustPanels
            summary={profile.summary}
            needsTrust={profile.needsTrust}
            showScopeCard={activeDoc !== "setup"}
            loadedSoulMd={profile.loadedSoulMd}
            trusting={profile.trusting}
            onTrust={() => void profile.handleTrust()}
            t={t}
          />

          {activeDoc === "skills" ? (
            <CoworkerSkillsTab
              client={client}
              vault={vault}
              machineId={machineId}
              coworkerId={profile.summary.id}
              scopeRoot={profile.summary.scope_root}
              writesDisabled={writesDisabled}
              refreshSignal={profile.skillsRefreshSignal}
              onOpenSetupChat={handleOpenSetupTab}
              onSkillCountChanged={profile.handleSkillCountChanged}
              onCoworkerSummaryUpdated={profile.applySummaryUpdate}
              onRequestUnlock={onRequestUnlock}
            />
          ) : activeDoc === "setup" ? (
            <CoworkerSetupChatPanel
              client={client}
              vault={vault}
              machineId={machineId}
              coworker={profile.summary}
              session={setup.setupSession}
              loadingSession={setup.loadingSetupSession}
              writesDisabled={writesDisabled}
              onSessionChange={setup.handleSetupSessionChange}
              onDestroyed={setup.handleSetupDestroyed}
              onRequestUnlock={onRequestUnlock}
            />
          ) : profile.loading ? (
            <div className="flex items-center justify-center py-10 text-xs text-fg-muted gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("profile.loadingDocs")}</span>
            </div>
          ) : !profile.detailLoaded ? (
            <div
              data-testid="coworker-load-failed"
              className="rounded-xl border border-line bg-canvas p-6 flex flex-col items-center justify-center gap-3 text-center"
            >
              <p className="text-xs text-fg-secondary">
                {t("profile.loadFailedDesc")}
              </p>
              <button
                type="button"
                onClick={profile.triggerReload}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg transition"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("profile.retryLoad")}</span>
              </button>
            </div>
          ) : (
            <CoworkerProfileEditorForm
              client={client}
              vault={vault}
              machineId={machineId}
              summary={profile.summary}
              fields={profile.fields}
              activeDoc={activeDoc}
              docMode={docMode}
              saving={profile.saving}
              writesDisabled={writesDisabled}
              memoryRefreshSignal={profile.memoryRefreshSignal}
              catalog={profile.catalogState.catalog}
              catalogLoading={profile.catalogState.loading}
              catalogError={profile.catalogState.error}
              catalogReadyForCli={
                profile.catalogState.fetchedForCli === profile.fields.cli
              }
              onFieldsChange={profile.setFields}
              onActiveDocChange={setActiveDoc}
              onDocModeChange={setDocMode}
              onCliChange={profile.handleCliChange}
              onModelChange={profile.handleModelChange}
              onEffortChange={profile.handleEffortChange}
              onPermissionChange={profile.handlePermissionChange}
              onMemoryContentChanged={profile.handleMemoryContentChanged}
              onPendingCountChange={profile.handlePendingCountChange}
              onRequestUnlock={onRequestUnlock}
              t={t}
            />
          )}
        </div>

        {/* Footer */}
        <div
          data-testid="coworker-profile-drawer-footer"
          className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2"
        >
          <div>
            {profile.confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-danger font-medium">
                  {t("profile.deleteConfirmPrompt", { id: profile.summary.id })}
                </span>
                <button
                  type="button"
                  disabled={profile.deleting}
                  onClick={() => void profile.handleDelete()}
                  className="inline-flex items-center gap-1 rounded-lg bg-danger-solid px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                >
                  {profile.deleting && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  <span>{t("profile.confirmDelete")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => profile.setConfirmDelete(false)}
                  className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover"
                >
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => profile.setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-xs font-medium text-danger hover:opacity-90 transition"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("common.delete")}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={setup.handleRequestClose}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
            >
              {t("common.close")}
            </button>
            {(activeDoc === "soul" || activeDoc === "memory") && (
              <button
                type="button"
                disabled={!profile.saveAllowed}
                onClick={() => void profile.handleSave()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
              >
                {profile.saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>{t("profile.saveChanges")}</span>
              </button>
            )}
          </div>
        </div>
      </aside>

      <CoworkerSetupCloseGuardModal
        open={setup.showCloseGuard}
        destroyingOnClose={setup.destroyingOnClose}
        writesDisabled={writesDisabled}
        onCancel={() => setup.setShowCloseGuard(false)}
        onKeepRunning={setup.handleKeepRunningAndClose}
        onDestroyAndClose={() => void setup.handleDestroyAndClose()}
        t={t}
      />
    </div>
  );
}
