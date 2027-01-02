import React from "react";
import {
  FolderGit2,
  Network,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from "lucide-react";
import {
  DEFAULT_MAX_CONCURRENT_TURNS,
  MAX_CONCURRENT_TURNS_OPTIONS,
  resolveMemberOriginBadge,
} from "./workroomStaffingConfig.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface WorkroomStaffingFieldsProps {
  allowLeadStaffing: boolean;
  onAllowLeadStaffingChange: (next: boolean) => void;
  maxConcurrentTurns: string;
  onMaxConcurrentTurnsChange: (next: string) => void;
  allowTestId: string;
  maxConcurrentTestId: string;
  compact?: boolean;
  t: TranslateFn;
}

/**
 * Shared native controls for Workroom `allow_lead_staffing` and `max_concurrent_turns`
 * used in both NewWorkroomModal and WorkroomStageHeader settings drawer.
 */
export function WorkroomStaffingFields({
  allowLeadStaffing,
  onAllowLeadStaffingChange,
  maxConcurrentTurns,
  onMaxConcurrentTurnsChange,
  allowTestId,
  maxConcurrentTestId,
  compact = false,
  t,
}: WorkroomStaffingFieldsProps) {
  const hintSize = compact ? "text-[10.5px]" : "text-[11px]";
  const wrapperClass = compact
    ? "rounded-lg border border-line-subtle bg-canvas px-2.5 py-2 space-y-2"
    : "rounded-xl border border-line bg-canvas p-3 space-y-2.5";

  return (
    <div className={wrapperClass}>
      <label className="flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          data-testid={allowTestId}
          checked={allowLeadStaffing}
          onChange={(e) => onAllowLeadStaffingChange(e.target.checked)}
          className="mt-0.5 rounded border-line accent-accent shrink-0"
        />
        <span className="min-w-0 flex-1 flex flex-col gap-0.5">
          <span className="text-xs font-medium text-fg">
            {t("workroom.settings.allowLeadStaffingLabel")}
          </span>
          <span className={`${hintSize} text-fg-muted leading-snug`}>
            {t("workroom.settings.allowLeadStaffingHint")}
          </span>
        </span>
      </label>

      <div className="pt-2 border-t border-line-subtle flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={maxConcurrentTestId}
            className="text-[11px] font-medium text-fg-secondary"
          >
            {t("workroom.settings.fieldMaxConcurrentTurns")}
          </label>
          <select
            id={maxConcurrentTestId}
            data-testid={maxConcurrentTestId}
            value={maxConcurrentTurns}
            onChange={(e) => onMaxConcurrentTurnsChange(e.target.value)}
            className="rounded-lg border border-line bg-input px-2.5 py-1 text-xs text-fg focus:outline-none focus:border-line-strong shrink-0"
          >
            {MAX_CONCURRENT_TURNS_OPTIONS.map((n) => (
              <option key={n} value={String(n)}>
                {n === DEFAULT_MAX_CONCURRENT_TURNS
                  ? t("workroom.settings.maxConcurrentTurnsDefaultOption", { count: n })
                  : String(n)}
              </option>
            ))}
          </select>
        </div>
        <p className={`${hintSize} text-fg-muted leading-snug`}>
          {t("workroom.settings.maxConcurrentTurnsHint")}
        </p>
      </div>
    </div>
  );
}

export interface MemberOriginBadgeProps {
  ephemeral?: boolean;
  createdBy?: string;
  testId?: string;
  className?: string;
  t: TranslateFn;
}

/**
 * Restrained pill badge surfaced on Workroom members and Coworker cards
 * for room-scoped ephemeral teammates or Lead-recruited coworkers.
 */
export function MemberOriginBadge({
  ephemeral,
  createdBy,
  testId,
  className = "",
  t,
}: MemberOriginBadgeProps) {
  const info = resolveMemberOriginBadge({ ephemeral, created_by: createdBy });
  if (!info) return null;

  const isEphemeral = info.kind === "ephemeral";
  const label = isEphemeral
    ? t("staffing.badge.ephemeral")
    : t("staffing.badge.leadRecruited");
  const title = isEphemeral
    ? info.leadCreatorId
      ? t("staffing.badge.ephemeralByLeadTitle", { lead: `@${info.leadCreatorId}` })
      : t("staffing.badge.ephemeralTitle")
    : t("staffing.badge.leadRecruitedTitle", { lead: `@${info.leadCreatorId}` });

  return (
    <span
      data-testid={testId}
      data-origin-kind={info.kind}
      title={title}
      className={`inline-flex items-center rounded border px-1 py-0.25 text-[9.5px] font-medium shrink-0 ${
        isEphemeral
          ? "border-line bg-surface-subtle text-fg-secondary"
          : "border-info-line/70 bg-info-subtle/60 text-info"
      } ${className}`.trim()}
    >
      {label}
    </span>
  );
}

export function RosterEventIcon({
  kind,
  size = "sm",
}: {
  kind: string;
  size?: "sm" | "md";
}) {
  const cls = size === "md" ? "h-3.5 w-3.5 shrink-0" : "h-3 w-3 shrink-0";
  switch (kind) {
    case "member_spawned":
      return <Sparkles className={`${cls} text-accent-text`} />;
    case "member_destroyed":
      return <Trash2 className={`${cls} text-danger`} />;
    case "member_updated":
      return <SlidersHorizontal className={`${cls} text-info`} />;
    case "member_aborted":
      return <Square className={`${cls} text-warning`} />;
    case "member_refreshed":
      return <RefreshCw className={`${cls} text-info`} />;
    case "member_left":
      return <UserMinus className={`${cls} text-warning`} />;
    case "group_imported":
      return <Users className={`${cls} text-accent-text`} />;
    case "group_synced":
      return <RefreshCw className={`${cls} text-info`} />;
    case "lead_changed":
      return <Star className={`${cls} text-accent-text fill-current`} />;
    case "org_updated":
      return <Network className={`${cls} text-accent-text`} />;
    case "workspaces_updated":
      return <FolderGit2 className={`${cls} text-info`} />;
    default:
      return <UserPlus className={`${cls} text-success`} />;
  }
}
