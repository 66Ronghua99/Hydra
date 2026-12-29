import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  ActionPreviewWorkroomGroupSync,
  ActionSyncWorkroomGroup,
  type GroupSyncReport,
  type HydraClient,
  type PreviewWorkroomGroupSyncResponse,
  type SyncWorkroomGroupRequest,
  type SyncWorkroomGroupResponse,
  type VaultKeyManager,
  type WorkroomSummary,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export interface WorkroomGroupSyncModalProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  groupId: string;
  groupName: string;
  writesDisabled?: boolean;
  initialReport?: GroupSyncReport | null;
  onClose: () => void;
  onSynced: (workroom: WorkroomSummary, report: GroupSyncReport) => void;
  onRequestUnlock: () => void;
}

export function WorkroomGroupSyncModal({
  client,
  vault,
  machineId,
  workroom,
  groupId,
  groupName,
  writesDisabled = false,
  initialReport = null,
  onClose,
  onSynced,
  onRequestUnlock,
}: WorkroomGroupSyncModalProps) {
  const { t } = useTranslation();
  const [report, setReport] = useState<GroupSyncReport | null>(initialReport);
  const [loading, setLoading] = useState(!initialReport);
  const [loadError, setLoadError] = useState("");
  const [applyRemovals, setApplyRemovals] = useState(true);
  const [forceRemoveRunning, setForceRemoveRunning] = useState(false);
  const [notifyLead, setNotifyLead] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const initialReportRef = useRef(initialReport);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (initialReportRef.current) {
      initialReportRef.current = null;
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError("");
    setReport(null);
    void (async () => {
      try {
        const resp = await client.rpc<PreviewWorkroomGroupSyncResponse>(
          machineId,
          ActionPreviewWorkroomGroupSync,
          { room_id: workroom.id, group_id: groupId }
        );
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        if (resp.error) {
          setLoadError(resp.error.message || t("groups.sync.errPreview"));
          return;
        }
        if (resp.payload?.report) {
          setReport(resp.payload.report);
        }
      } catch (e) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : t("groups.sync.errPreview"));
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    })();
  }, [client, machineId, workroom.id, groupId, t]);

  const handleConfirmSync = async () => {
    if (writesDisabled || submitting || loading) return;
    setSubmitting(true);
    setSubmitError("");
    const payload: SyncWorkroomGroupRequest = {
      room_id: workroom.id,
      group_id: groupId,
      apply_removals: applyRemovals,
      force_remove_running: applyRemovals && forceRemoveRunning,
      notify_lead: notifyLead,
    };
    try {
      const res = await dispatchSignedCoworkerAction<SyncWorkroomGroupResponse>({
        client,
        vault,
        machineId,
        action: ActionSyncWorkroomGroup,
        payload,
        onRequestUnlock,
      });
      if (!mountedRef.current) return;
      if (res.locked) return;
      if (!res.ok) {
        setSubmitError(res.error ?? t("groups.sync.errApply"));
        return;
      }
      if (res.payload?.workroom && res.payload.report) {
        onSynced(res.payload.workroom, res.payload.report);
      }
      onClose();
    } catch (e) {
      if (!mountedRef.current) return;
      setSubmitError(e instanceof Error ? e.message : t("groups.sync.errApply"));
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const added = report?.added ?? [];
  const removed = report?.removed ?? [];
  const runningRemovals = report?.pending_removals_running ?? [];
  const skippedUntrusted = report?.skipped_untrusted ?? [];
  const skippedScopeMismatch = report?.skipped_scope_mismatch ?? [];
  const skippedConflict = report?.skipped_conflict ?? [];
  const skippedCapacity = report?.skipped_capacity ?? [];
  const skippedExisting = report?.skipped_existing ?? [];
  const hasAnyRemovals = removed.length > 0 || runningRemovals.length > 0;
  const hasAnyEffectiveChange =
    added.length > 0 ||
    (applyRemovals && (removed.length > 0 || (forceRemoveRunning && runningRemovals.length > 0)));

  return (
    <div
      data-testid="workroom-group-sync-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("groups.sync.modalTitle", { name: groupName })}
        data-testid="workroom-group-sync-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl max-h-[88vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <RefreshCw className="h-4 w-4 text-accent-text shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg truncate">
                {t("groups.sync.modalTitle", { name: report?.group_name || groupName })}
              </h2>
              <p className="text-[11px] text-fg-muted truncate">
                {t("groups.sync.modalSubtitle", { room: workroom.title })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
          {loadError && (
            <div
              role="alert"
              data-testid="group-sync-load-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{loadError}</span>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              data-testid="group-sync-submit-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{submitError}</span>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-muted">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("groups.sync.loadingPreview")}</span>
            </div>
          ) : report ? (
            <div className="space-y-3">
              {/* Will Add */}
              {added.length > 0 && (
                <section
                  data-testid="group-sync-section-added"
                  className="rounded-xl border border-success-line bg-success-subtle/35 p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-success">
                    <UserPlus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("groups.sync.willAddHeading", { count: added.length })}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {added.map((id) => (
                      <span
                        key={id}
                        className="rounded-md border border-success-line bg-surface px-2 py-0.5 font-mono text-[11px] text-success"
                      >
                        +@{id}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {/* Will Remove (Idle) */}
              {removed.length > 0 && (
                <section
                  data-testid="group-sync-section-removed"
                  className="rounded-xl border border-warning-line bg-warning-subtle/35 p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                    <UserMinus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("groups.sync.willRemoveIdleHeading", { count: removed.length })}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {removed.map((id) => (
                      <span
                        key={id}
                        className="rounded-md border border-warning-line bg-surface px-2 py-0.5 font-mono text-[11px] text-warning"
                      >
                        -@{id}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {/* Pending Removals — Running Members (Requires Explicit Force Remove) */}
              {runningRemovals.length > 0 && (
                <section
                  data-testid="group-sync-section-running"
                  className="rounded-xl border border-danger-line bg-danger-subtle/35 p-3 space-y-2"
                >
                  <div className="flex items-start gap-1.5 text-xs font-semibold text-danger">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    <span>
                      {t("groups.sync.runningRemovalsHeading", {
                        count: runningRemovals.length,
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {runningRemovals.map((id) => (
                      <span
                        key={id}
                        className="rounded-md border border-danger-line bg-surface px-2 py-0.5 font-mono text-[11px] text-danger"
                      >
                        @{id}
                      </span>
                    ))}
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      data-testid="group-sync-force-remove-checkbox"
                      checked={forceRemoveRunning}
                      disabled={!applyRemovals || submitting}
                      onChange={(e) => setForceRemoveRunning(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong accent-danger shrink-0"
                    />
                    <span className="text-[11px] text-fg-secondary leading-snug">
                      {t("groups.sync.forceRemoveRunningLabel")}
                    </span>
                  </label>
                </section>
              )}

              {/* Skipped: Untrusted / Modified / Missing */}
              {skippedUntrusted.length > 0 && (
                <section
                  data-testid="group-sync-section-untrusted"
                  className="rounded-xl border border-warning-line bg-surface-subtle p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("groups.sync.skippedUntrustedHeading", {
                        count: skippedUntrusted.length,
                      })}
                    </span>
                  </div>
                  <ul className="space-y-1 text-[11px] text-fg-secondary">
                    {skippedUntrusted.map((item) => (
                      <li
                        key={`${item.scope_root ?? ""}::${item.coworker_id}`}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <span className="font-mono text-fg">@{item.coworker_id}</span>
                        <span className="text-fg-muted">— {item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* Skipped: Scope Mismatch */}
              {skippedScopeMismatch.length > 0 && (
                <section
                  data-testid="group-sync-section-scope-mismatch"
                  className="rounded-xl border border-warning-line bg-surface-subtle p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-warning">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("groups.sync.skippedScopeHeading", {
                        count: skippedScopeMismatch.length,
                      })}
                    </span>
                  </div>
                  <ul className="space-y-1 text-[11px] text-fg-secondary">
                    {skippedScopeMismatch.map((item) => (
                      <li
                        key={`${item.scope_root ?? ""}::${item.coworker_id}`}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <span className="font-mono text-fg">@{item.coworker_id}</span>
                        <span className="text-fg-muted break-all">— {item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* Skipped: ID Conflict */}
              {skippedConflict.length > 0 && (
                <section
                  data-testid="group-sync-section-conflict"
                  className="rounded-xl border border-line bg-surface-subtle p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-fg-secondary">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning" />
                    <span>
                      {t("groups.sync.skippedConflictHeading", {
                        count: skippedConflict.length,
                      })}
                    </span>
                  </div>
                  <ul className="space-y-1 text-[11px] text-fg-secondary">
                    {skippedConflict.map((item) => (
                      <li
                        key={`${item.scope_root ?? ""}::${item.coworker_id}`}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <span className="font-mono text-fg">@{item.coworker_id}</span>
                        <span className="text-fg-muted">— {item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* Skipped: Capacity Cap */}
              {skippedCapacity.length > 0 && (
                <section
                  data-testid="group-sync-section-capacity"
                  className="rounded-xl border border-line bg-surface-subtle p-3 space-y-1.5"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-fg-secondary">
                    <Users className="h-3.5 w-3.5 shrink-0 text-warning" />
                    <span>
                      {t("groups.sync.skippedCapacityHeading", {
                        count: skippedCapacity.length,
                      })}
                    </span>
                  </div>
                  <ul className="space-y-1 text-[11px] text-fg-secondary">
                    {skippedCapacity.map((item) => (
                      <li
                        key={`${item.scope_root ?? ""}::${item.coworker_id}`}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <span className="font-mono text-fg">@{item.coworker_id}</span>
                        <span className="text-fg-muted">— {item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* Existing / No-op info */}
              {skippedExisting.length > 0 && (
                <div
                  data-testid="group-sync-section-existing"
                  className="text-[11px] text-fg-muted"
                >
                  {t("groups.sync.alreadyInRoom", {
                    members: skippedExisting.map((id) => `@${id}`).join(", "),
                  })}
                </div>
              )}

              {!hasAnyEffectiveChange &&
                skippedUntrusted.length === 0 &&
                skippedScopeMismatch.length === 0 &&
                skippedConflict.length === 0 &&
                skippedCapacity.length === 0 && (
                  <div className="rounded-xl border border-line-subtle bg-surface-subtle p-4 flex items-center gap-2 text-xs text-fg-secondary">
                    <CheckCircle2 className="h-4 w-4 text-success shrink-0" />
                    <span>{t("groups.sync.alreadyInSync")}</span>
                  </div>
                )}

              {/* Sync options */}
              <div className="pt-2 border-t border-line-subtle space-y-2">
                {hasAnyRemovals && (
                  <label className="flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      data-testid="group-sync-apply-removals-checkbox"
                      checked={applyRemovals}
                      disabled={submitting}
                      onChange={(e) => {
                        setApplyRemovals(e.target.checked);
                        if (!e.target.checked) setForceRemoveRunning(false);
                      }}
                      className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
                    />
                    <span>{t("groups.sync.applyRemovalsLabel")}</span>
                  </label>
                )}

                <label className="flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="group-sync-notify-lead-checkbox"
                    checked={notifyLead}
                    disabled={submitting}
                    onChange={(e) => setNotifyLead(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
                  />
                  <span>{t("groups.notifyLeadLabel")}</span>
                </label>
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer */}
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
            data-testid="group-sync-confirm-btn"
            disabled={writesDisabled || submitting || loading || !report}
            onClick={() => void handleConfirmSync()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>{t("groups.sync.confirmBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
