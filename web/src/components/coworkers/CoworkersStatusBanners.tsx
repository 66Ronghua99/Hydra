import React from "react";
import { CheckCircle2, ShieldAlert, Users, WifiOff, X } from "lucide-react";
import type { CoworkerSummary, MachineInfo, WorkroomSummary } from "@hydra/protocol";
import { TeamRosterPanel, type TeamRosterPanelProps } from "./TeamRosterPanel.js";
import { useTranslation, type TranslateFn } from "../../i18n/index.js";

export function formatMobileWorkroomSubtitle(
  workroom: WorkroomSummary | null,
  t: TranslateFn
): string {
  if (!workroom) return "";
  const statusText =
    workroom.needs_owner_attention && workroom.status !== "archived"
      ? t("workrooms.group.needsBoss")
      : workroom.status === "paused"
        ? t("workrooms.status.paused")
        : workroom.status === "completed"
          ? t("workrooms.status.completed")
          : workroom.status === "archived"
            ? t("workrooms.status.archived")
            : t("workrooms.status.active");
  return `${t("rightRail.members", { count: workroom.members.length })} · ${statusText}`;
}

export function renderCoworkersNoMachinesEmpty(t: TranslateFn) {
  return (
    <div
      data-testid="coworkers-no-machines"
      className="h-full min-h-0 flex items-center justify-center p-6"
    >
      <div className="max-w-md w-full rounded-2xl border border-line bg-surface p-6 text-center space-y-3">
        <div className="mx-auto h-10 w-10 rounded-xl border border-line bg-elevated flex items-center justify-center">
          <Users className="h-5 w-5 text-accent-text" />
        </div>
        <h1 className="text-base font-semibold text-fg">{t("coworkers.noMachinesTitle")}</h1>
        <p className="text-xs text-fg-muted leading-relaxed">
          {t("coworkers.noMachinesDesc")}
        </p>
      </div>
    </div>
  );
}

export function renderCoworkersRosterPane(
  opts: Omit<TeamRosterPanelProps, "hideHeaderRecruitButton"> & { isCompactMobile: boolean }
) {
  const { isCompactMobile, ...panelProps } = opts;
  return (
    <div
      className={
        isCompactMobile
          ? "flex-1 min-h-0 flex flex-col overflow-hidden"
          : "flex-1 min-h-0 overflow-y-auto p-3 sm:p-4"
      }
    >
      <div
        className={
          isCompactMobile ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "max-w-6xl mx-auto"
        }
      >
        <TeamRosterPanel {...panelProps} hideHeaderRecruitButton={isCompactMobile} />
      </div>
    </div>
  );
}

export interface CoworkersStatusBannersProps {
  activeMachine: MachineInfo | null;
  isOnline: boolean;
  isReadOnly: boolean;
  error: string;
  onDismissError: () => void;
  completedDraftToast: CoworkerSummary | null;
  onViewCompletedDraft: (coworker: CoworkerSummary) => void;
  onDismissCompletedDraft: () => void;
}

export function CoworkersStatusBanners({
  activeMachine,
  isOnline,
  isReadOnly,
  error,
  onDismissError,
  completedDraftToast,
  onViewCompletedDraft,
  onDismissCompletedDraft,
}: CoworkersStatusBannersProps) {
  const { t } = useTranslation();

  return (
    <>
      {!isOnline && activeMachine && (
        <div
          role="status"
          data-testid="coworkers-offline-banner"
          className="shrink-0 flex items-center gap-2 border-b border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t("coworkers.offlineBannerBefore")}
            <strong className="font-semibold">{activeMachine.name}</strong>
            {t("coworkers.offlineBannerAfter")}
          </span>
        </div>
      )}

      {isOnline && isReadOnly && activeMachine && (
        <div
          role="status"
          data-testid="coworkers-readonly-banner"
          className="shrink-0 flex items-center gap-2 border-b border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning"
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          <span>
            {t("coworkers.readOnlyBannerBefore")}
            <strong className="font-semibold">{activeMachine.name}</strong>
            {t("coworkers.readOnlyBannerAfter")}
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-2 border-b border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="text-danger hover:opacity-80"
            aria-label={t("coworkers.dismissErrorAria")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {completedDraftToast && (
        <div
          role="status"
          data-testid="coworker-draft-completed-toast"
          className="px-4 py-2 bg-success-subtle border-b border-success-line text-xs text-success flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {t("coworkers.draftReadyBefore")}
              <strong className="font-semibold">{completedDraftToast.name}</strong>
              {t("coworkers.draftReadyAfter")}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onViewCompletedDraft(completedDraftToast)}
              className="rounded-md border border-success-line bg-surface px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-hover transition"
            >
              {t("coworkers.viewProfile")}
            </button>
            <button
              type="button"
              onClick={onDismissCompletedDraft}
              aria-label={t("coworkers.dismissNotifAria")}
              className="text-success hover:opacity-80"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
