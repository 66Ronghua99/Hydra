import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Pencil,
  Play,
  Plus,
  Star,
  Trash2,
} from "lucide-react";
import type { WorkroomSchedule, WorkroomSummary } from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { Tooltip } from "../Tooltip.js";
import { formatNextRunCountdown } from "./cronPreview.js";
import { formatHumanScheduleSummary } from "./scheduleVisual.js";
import { formatRecipientBadge } from "./roomFeedHelpers.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export interface WorkroomSchedulesCardProps {
  workroom: WorkroomSummary;
  schedules: ReadonlyArray<WorkroomSchedule>;
  loading?: boolean;
  writesDisabled?: boolean;
  focusSeq?: number;
  onCreateClick: () => void;
  onEditClick: (schedule: WorkroomSchedule) => void;
  onToggleEnabled: (schedule: WorkroomSchedule, nextEnabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  onRunNow: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
  onDelete: (schedule: WorkroomSchedule) => Promise<{ ok: boolean; error?: string }>;
}

function lastStatusBadgeStyle(status: string | undefined): {
  className: string;
  labelKey:
    | "schedules.status.fired"
    | "schedules.status.skippedBusy"
    | "schedules.status.skippedInactive"
    | "schedules.status.skippedReadonly"
    | "schedules.status.error";
} | null {
  switch (status) {
    case "fired":
      return {
        className: "border-success-line bg-success-subtle text-success",
        labelKey: "schedules.status.fired",
      };
    case "skipped_busy":
      return {
        className: "border-warning-line bg-warning-subtle text-warning",
        labelKey: "schedules.status.skippedBusy",
      };
    case "skipped_inactive":
      return {
        className: "border-line bg-elevated text-fg-muted",
        labelKey: "schedules.status.skippedInactive",
      };
    case "skipped_readonly":
      return {
        className: "border-line bg-elevated text-fg-muted",
        labelKey: "schedules.status.skippedReadonly",
      };
    case "error":
      return {
        className: "border-danger-line bg-danger-subtle text-danger",
        labelKey: "schedules.status.error",
      };
    default:
      return null;
  }
}

export function WorkroomSchedulesCard({
  workroom,
  schedules,
  loading = false,
  writesDisabled = false,
  focusSeq = 0,
  onCreateClick,
  onEditClick,
  onToggleEnabled,
  onRunNow,
  onDelete,
}: WorkroomSchedulesCardProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const sectionRef = useRef<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(() => schedules.length > 0);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState("");
  const [pendingDelete, setPendingDelete] = useState<WorkroomSchedule | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevRoomIdRef = useRef(workroom.id);

  const isArchived = workroom.status === "archived";
  const isActiveRoom = workroom.status === "active";
  const activeCount = schedules.filter((s) => s.enabled).length;

  // Reset transient state when switching rooms.
  useEffect(() => {
    if (prevRoomIdRef.current !== workroom.id) {
      prevRoomIdRef.current = workroom.id;
      setBusyKey(null);
      setActionErr("");
      setPendingDelete(null);
    }
  }, [workroom.id]);

  // Auto-expand if schedules appear after initial mount.
  useEffect(() => {
    if (schedules.length > 0) {
      setExpanded(true);
    }
  }, [schedules.length]);

  // Expand & scroll smoothly when triggered from WorkroomStageHeader clock button.
  useEffect(() => {
    if (focusSeq <= 0) return;
    setExpanded(true);
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          })
        : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [focusSeq]);

  // Dismiss confirmation modal if tab becomes hidden or writes are disabled.
  useEffect(() => {
    if (!isTabVisible || writesDisabled) {
      setPendingDelete(null);
    }
  }, [isTabVisible, writesDisabled]);

  // Keep relative "Next: in Xm" countdown fresh every 30s while visible & expanded.
  useEffect(() => {
    if (!expanded || !isTabVisible || activeCount === 0) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [expanded, isTabVisible, activeCount]);

  const handleToggle = async (sch: WorkroomSchedule) => {
    if (busyKey !== null || writesDisabled || isArchived) return;
    setBusyKey(`toggle-${sch.id}`);
    setActionErr("");
    const res = await onToggleEnabled(sch, !sch.enabled);
    setBusyKey(null);
    if (!res.ok && res.error) {
      setActionErr(res.error);
    }
  };

  const handleRunNow = async (sch: WorkroomSchedule) => {
    if (busyKey !== null || writesDisabled || !isActiveRoom) return;
    setBusyKey(`run-${sch.id}`);
    setActionErr("");
    const res = await onRunNow(sch);
    setBusyKey(null);
    if (!res.ok && res.error) {
      setActionErr(res.error);
    }
  };

  const handleConfirmDelete = async () => {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    setBusyKey(`del-${target.id}`);
    setActionErr("");
    const res = await onDelete(target);
    setBusyKey(null);
    if (!res.ok && res.error) {
      setActionErr(res.error);
    }
  };

  return (
    <section
      ref={sectionRef}
      id="workroom-schedules-section"
      data-testid="workroom-schedules-card"
      className="shrink-0 flex flex-col gap-2 pt-2 border-t border-line-subtle"
    >
      {/* Collapsible Header */}
      <div className="flex items-center justify-between gap-1.5 min-w-0">
        <button
          type="button"
          data-testid="schedules-card-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left group"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-muted group-hover:text-fg" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-muted group-hover:text-fg" />
          )}
          <Clock className="h-3.5 w-3.5 shrink-0 text-info" />
          <h3 className="text-xs font-semibold text-fg truncate">
            {t("schedules.cardTitle")}
          </h3>
          {activeCount > 0 ? (
            <span
              data-testid="schedules-active-pill"
              className="shrink-0 rounded-full border border-info-line bg-info-subtle px-1.5 py-0.25 text-[9.5px] font-semibold text-info tabular-nums"
            >
              {t("schedules.activeBadge", { count: activeCount })}
            </span>
          ) : schedules.length > 0 ? (
            <span className="shrink-0 rounded-full border border-line bg-elevated px-1.5 py-0.25 text-[9.5px] font-medium text-fg-muted tabular-nums">
              {schedules.length}
            </span>
          ) : null}
        </button>

        {!isArchived && (
          <button
            type="button"
            data-testid="schedules-new-btn"
            disabled={writesDisabled}
            onClick={() => {
              setExpanded(true);
              onCreateClick();
            }}
            className="h-7 whitespace-nowrap inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-50 transition shrink-0"
          >
            <Plus className="h-3 w-3 shrink-0" />
            <span>{t("schedules.newBtn")}</span>
          </button>
        )}
      </div>

      {actionErr && (
        <div
          role="alert"
          data-testid="schedules-card-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger flex items-start gap-1.5"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0 break-words">{actionErr}</span>
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-2">
          {loading && schedules.length === 0 ? (
            <div className="rounded-xl border border-line-subtle bg-canvas px-3 py-4 flex items-center justify-center gap-1.5 text-[11px] text-fg-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t("schedules.loading")}</span>
            </div>
          ) : schedules.length === 0 ? (
            <div
              data-testid="schedules-empty-state"
              className="rounded-xl border border-dashed border-line bg-surface-subtle px-3 py-3.5 text-center space-y-1.5"
            >
              <Clock className="h-4 w-4 text-fg-muted mx-auto" />
              <p className="text-[11px] font-medium text-fg-secondary">
                {t("schedules.emptyTitle")}
              </p>
              <p className="text-[10.5px] text-fg-muted leading-relaxed">
                {t("schedules.emptyDesc")}
              </p>
            </div>
          ) : (
            schedules.map((sch) => {
              const statusSpec = lastStatusBadgeStyle(sch.last_status);
              const isToggling = busyKey === `toggle-${sch.id}`;
              const isRunning = busyKey === `run-${sch.id}`;
              const isDeleting = busyKey === `del-${sch.id}`;
              const humanDesc = formatHumanScheduleSummary(
                null,
                sch.cron_expr,
                sch.timezone || "UTC",
                locale
              );
              const statusTooltip = statusSpec
                ? [
                    t("schedules.runCountTooltip", { count: sch.run_count }),
                    sch.last_error ? sch.last_error : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : "";

              return (
                <div
                  key={sch.id}
                  data-testid={`schedule-item-${sch.id}`}
                  className={`rounded-xl border p-2.5 flex flex-col gap-1.5 transition ${
                    sch.enabled
                      ? "border-line bg-canvas"
                      : "border-line-subtle bg-surface-subtle/70 opacity-85"
                  }`}
                >
                  {/* Title + Creator + Enable Switch */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-fg truncate">
                          {sch.name}
                        </span>
                        {sch.created_by_type === "coworker" && sch.created_by_id && (
                          <span
                            data-testid={`schedule-creator-${sch.id}`}
                            className="shrink-0 rounded border border-accent-line/70 bg-accent-subtle px-1 py-0.25 font-mono text-[9.5px] font-medium text-accent-text"
                          >
                            {t("schedules.createdByCoworker", { id: sch.created_by_id })}
                          </span>
                        )}
                      </div>
                      <div
                        data-testid={`schedule-human-summary-${sch.id}`}
                        title={`${sch.cron_expr} · ${sch.timezone || "UTC"}`}
                        className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-secondary leading-snug mt-0.5"
                      >
                        <span className="font-medium text-fg-secondary">{humanDesc}</span>
                        <span className="text-[10px] text-fg-muted truncate">
                          · {sch.timezone || "UTC"}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={sch.enabled}
                      aria-label={t("schedules.toggleAria", { name: sch.name })}
                      data-testid={`schedule-toggle-${sch.id}`}
                      disabled={writesDisabled || isArchived || busyKey !== null}
                      onClick={() => void handleToggle(sch)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition disabled:opacity-40 ${
                        sch.enabled
                          ? "border-accent bg-accent"
                          : "border-line bg-elevated"
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-surface shadow-xs transition-transform ${
                          sch.enabled ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                      {isToggling && (
                        <Loader2 className="absolute inset-0 m-auto h-3 w-3 animate-spin text-accent-fg" />
                      )}
                    </button>
                  </div>

                  {/* Target Recipients */}
                  <div className="flex flex-wrap items-center gap-1">
                    {(sch.recipients && sch.recipients.length > 0 ? sch.recipients : ["all"]).map(
                      (r, idx) => {
                        const isLeadToken = r.trim().toLowerCase() === "lead" || r.trim().toLowerCase() === "@lead";
                        const formatted = isLeadToken
                          ? { label: "@lead", isLead: true }
                          : formatRecipientBadge(r, workroom);
                        return (
                          <span
                            key={`${r}-${idx}`}
                            className="inline-flex items-center gap-0.5 rounded border border-line-subtle bg-surface px-1.5 py-0.25 font-mono text-[10px] text-fg-secondary"
                          >
                            {formatted.isLead && (
                              <Star className="h-2.5 w-2.5 text-accent-text fill-current" />
                            )}
                            <span>{formatted.label}</span>
                          </span>
                        );
                      }
                    )}
                  </div>

                  {/* Next Run + Last Status */}
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
                    <span
                      data-testid={`schedule-next-run-${sch.id}`}
                      className={sch.enabled ? "text-fg-secondary" : "text-fg-muted italic"}
                    >
                      {sch.enabled
                        ? t("schedules.nextRunLabel", {
                            countdown: formatNextRunCountdown(sch.next_run_at, nowMs, locale),
                          })
                        : t("schedules.pausedLabel")}
                    </span>

                    {statusSpec && (
                      <Tooltip content={statusTooltip} side="top">
                        <span
                          data-testid={`schedule-last-status-${sch.id}`}
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.25 text-[9.5px] font-medium tabular-nums ${statusSpec.className}`}
                        >
                          <span>{t(statusSpec.labelKey)}</span>
                          {sch.run_count > 0 && <span>· ×{sch.run_count}</span>}
                        </span>
                      </Tooltip>
                    )}
                  </div>

                  {sch.last_status === "error" && sch.last_error && (
                    <div className="rounded-md border border-danger-line bg-danger-subtle px-2 py-1 text-[10px] text-danger line-clamp-2">
                      {sch.last_error}
                    </div>
                  )}

                  {/* Inline Actions: Run Now / Edit / Delete */}
                  <div className="flex items-center gap-1 pt-1 border-t border-line-subtle">
                    <button
                      type="button"
                      data-testid={`schedule-run-now-${sch.id}`}
                      disabled={writesDisabled || !isActiveRoom || busyKey !== null}
                      onClick={() => void handleRunNow(sch)}
                      title={
                        isActiveRoom
                          ? t("schedules.runNowTitle")
                          : t("schedules.runNowRequiresActive")
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle hover:opacity-90 px-2 py-1 text-[10.5px] font-medium text-info disabled:opacity-40 transition"
                    >
                      {isRunning ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Play className="h-3 w-3 fill-current" />
                      )}
                      <span>{t("schedules.runNowBtn")}</span>
                    </button>

                    {!isArchived && (
                      <button
                        type="button"
                        data-testid={`schedule-edit-${sch.id}`}
                        disabled={writesDisabled || busyKey !== null}
                        onClick={() => onEditClick(sch)}
                        title={t("schedules.editTitle")}
                        className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-2 py-1 text-[10.5px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                      >
                        <Pencil className="h-3 w-3" />
                        <span>{t("schedules.editBtn")}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-testid={`schedule-delete-${sch.id}`}
                      disabled={writesDisabled || busyKey !== null}
                      onClick={() => setPendingDelete(sch)}
                      title={t("schedules.deleteTitle")}
                      aria-label={t("schedules.deleteAria", { name: sch.name })}
                      className="ml-auto inline-flex items-center justify-center rounded-md border border-line-subtle bg-surface hover:bg-danger-subtle hover:border-danger-line hover:text-danger px-1.5 py-1 text-[10.5px] text-fg-muted disabled:opacity-40 transition"
                    >
                      {isDeleting ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {pendingDelete &&
        (() => {
          const spec = buildWorkroomConfirmation(
            { kind: "delete_schedule", scheduleName: pendingDelete.name },
            t
          );
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={busyKey !== null}
              onCancel={() => setPendingDelete(null)}
              onConfirm={() => void handleConfirmDelete()}
            />
          );
        })()}
    </section>
  );
}
