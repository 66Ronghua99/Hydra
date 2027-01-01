import React from "react";
import {
  AlertTriangle,
  Check,
  Cpu,
  FolderGit2,
  Globe,
  Loader2,
  MessageSquareCode,
  MessageSquarePlus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import type { CoworkerDraftJob, CoworkerSummary } from "@hydra/protocol";
import {
  coworkerPermissionBadgeClass,
  coworkerTrustBadgeClass,
  formatCoworkerScopeLabel,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { MemberOriginBadge } from "./WorkroomStaffingBadges.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

export interface RosterDraftJobCardProps {
  t: TranslateFn;
  locale: Locale;
  job: CoworkerDraftJob;
  onCancelDraftJob?: (jobId: string) => void;
  onDismissDraftJob?: (jobId: string) => void;
  onRetryDraftJob?: (job: CoworkerDraftJob) => void;
}

export function renderRosterDraftJobCard({
  t,
  locale,
  job,
  onCancelDraftJob,
  onDismissDraftJob,
  onRetryDraftJob,
}: RosterDraftJobCardProps) {
  const isFailed = job.status === "failed";

  return (
    <div
      key={job.job_id}
      data-testid={`draft-job-card-${job.job_id}`}
      className={`rounded-xl border p-3.5 flex flex-col gap-2 bg-canvas ${
        isFailed
          ? "border-danger-line bg-danger-subtle/30"
          : "border-accent-line/70 bg-accent-subtle/20"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          {isFailed ? (
            <AlertTriangle className="h-4 w-4 text-danger shrink-0" />
          ) : (
            <Loader2 className="h-4 w-4 text-accent-text animate-spin shrink-0" />
          )}
          <span
            className={`text-xs font-semibold whitespace-nowrap ${
              isFailed ? "text-danger" : "text-accent-text"
            }`}
          >
            {isFailed ? t("roster.generationFailed") : t("roster.generatingCoworker")}
          </span>
        </div>
        <span
          title={`${job.cli}${job.model ? `/${job.model}` : ""}${job.effort ? ` · ${job.effort}` : ""}`}
          className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary min-w-0 max-w-full"
        >
          <Cpu className="h-2.5 w-2.5 text-fg-faint shrink-0" />
          <span className="truncate">
            {job.cli}
            {job.model ? `/${job.model}` : ""}
            {job.effort ? ` · ${job.effort}` : ""}
          </span>
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span
          data-testid={`draft-job-scope-${job.job_id}`}
          title={job.scope_root || "~/.hydra/coworkers"}
          className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-secondary max-w-full"
        >
          {job.scope_root ? (
            <FolderGit2 className="h-2.5 w-2.5 text-fg-muted shrink-0" />
          ) : (
            <Globe className="h-2.5 w-2.5 text-fg-muted shrink-0" />
          )}
          <span className="truncate">
            {formatCoworkerScopeLabel(job.scope_root ?? "", locale)}
          </span>
        </span>
      </div>

      <p className="text-[11px] text-fg-secondary line-clamp-2">{job.prompt}</p>

      {isFailed && job.error && (
        <p className="text-[11px] text-danger line-clamp-2">{job.error}</p>
      )}

      <div className="mt-auto pt-1 flex items-center justify-end gap-1.5">
        {isFailed ? (
          <>
            {onRetryDraftJob && (
              <button
                type="button"
                onClick={() => onRetryDraftJob(job)}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg transition"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t("common.retry")}</span>
              </button>
            )}
            {onDismissDraftJob && (
              <button
                type="button"
                onClick={() => onDismissDraftJob(job.job_id)}
                className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
              >
                <X className="h-3 w-3" />
                <span>{t("common.dismiss")}</span>
              </button>
            )}
          </>
        ) : (
          onCancelDraftJob && (
            <button
              type="button"
              onClick={() => onCancelDraftJob(job.job_id)}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
            >
              <X className="h-3 w-3" />
              <span>{t("common.cancel")}</span>
            </button>
          )
        )}
      </div>
    </div>
  );
}

export interface RosterCoworkerCardProps {
  t: TranslateFn;
  locale: Locale;
  coworker: CoworkerSummary;
  compositeKey: string;
  selectMode: boolean;
  selected: boolean;
  onToggleCheckedKey: (key: string) => void;
  onSelectCoworker: (
    coworker: CoworkerSummary,
    opts?: { initialDoc?: "soul" | "memory" | "skills" | "setup" }
  ) => void;
  onStartWorkroomWith?: (coworker: CoworkerSummary) => void;
}

export function renderRosterCoworkerCard({
  t,
  locale,
  coworker,
  compositeKey,
  selectMode,
  selected,
  onToggleCheckedKey,
  onSelectCoworker,
  onStartWorkroomWith,
}: RosterCoworkerCardProps) {
  const colorToken = getCoworkerColorToken(coworker.color, coworker.id);
  const isRepoLocal = Boolean(coworker.scope_root);
  const needsTrust = coworker.trust_status !== "trusted";
  const pendingMemoryCount = coworker.pending_memory_candidates ?? 0;
  const privateSkillCount = coworker.private_skill_count ?? 0;
  const skills = coworker.skills ?? [];

  return (
    <div
      key={compositeKey}
      data-testid={`coworker-card-${coworker.id}`}
      className={`group rounded-xl border p-3.5 transition flex flex-col gap-2.5 bg-canvas ${
        selected
          ? "border-accent-line ring-1 ring-accent-line"
          : needsTrust || pendingMemoryCount > 0
            ? "border-warning-line hover:bg-hover"
            : "border-line hover:border-line-strong hover:bg-hover"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => (selectMode ? onToggleCheckedKey(compositeKey) : onSelectCoworker(coworker))}
          className="flex items-start gap-2.5 min-w-0 text-left flex-1"
        >
          {selectMode && (
            <span
              aria-hidden="true"
              className={`mt-1 h-4 w-4 rounded border flex items-center justify-center shrink-0 transition ${
                selected
                  ? "border-accent bg-accent text-accent-fg"
                  : "border-line bg-surface"
              }`}
            >
              {selected && <Check className="h-3 w-3" />}
            </span>
          )}
          <div
            className={`h-9 w-9 rounded-xl border flex items-center justify-center text-sm font-semibold shrink-0 ${colorToken.avatar}`}
          >
            {coworker.avatar?.trim() || getCoworkerInitials(coworker.name, coworker.id)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-xs font-semibold text-fg truncate">{coworker.name}</span>
              <span className="font-mono text-[10px] text-fg-faint truncate">@{coworker.id}</span>
            </div>
            <p className="text-[11px] text-fg-secondary truncate">{coworker.title}</p>
          </div>
        </button>

        {!selectMode && (
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid={`coworker-setup-chat-btn-${coworker.id}`}
              title={t("roster.openSetupChatTitle", { name: coworker.name })}
              aria-label={t("roster.openSetupChatAria", { name: coworker.name })}
              onClick={(e) => {
                e.stopPropagation();
                onSelectCoworker(coworker, { initialDoc: "setup" });
              }}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line-subtle bg-surface text-fg-muted hover:text-accent-text hover:border-accent-line hover:bg-accent-subtle/40 transition shrink-0"
            >
              <MessageSquareCode className="h-3.5 w-3.5" />
            </button>

            {onStartWorkroomWith && !needsTrust && (
              <button
                type="button"
                title={t("roster.startWorkroomWith", { name: coworker.name })}
                aria-label={t("roster.startWorkroomWith", { name: coworker.name })}
                onClick={() => onStartWorkroomWith(coworker)}
                className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line-subtle bg-surface text-fg-muted hover:text-fg hover:bg-elevated transition shrink-0"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {coworker.description && (
        <p className="text-[11px] text-fg-muted line-clamp-2 leading-relaxed">
          {coworker.description}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-secondary">
          {isRepoLocal ? (
            <FolderGit2 className="h-2.5 w-2.5 text-fg-muted" />
          ) : (
            <Globe className="h-2.5 w-2.5 text-fg-muted" />
          )}
          <span className="truncate max-w-[110px]">
            {formatCoworkerScopeLabel(coworker.scope_root, locale)}
          </span>
        </span>

        <MemberOriginBadge
          ephemeral={coworker.ephemeral}
          createdBy={coworker.created_by}
          testId={`coworker-origin-badge-${coworker.id}`}
          className="rounded-md px-1.5 py-0.5 text-[10px]"
          t={t}
        />

        <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
          <Cpu className="h-2.5 w-2.5 text-fg-muted" />
          <span>
            {coworker.runtime.cli}
            {coworker.runtime.model ? ` · ${coworker.runtime.model}` : ""}
          </span>
        </span>

        <span
          className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${coworkerPermissionBadgeClass(
            coworker.permissions.cli_permission
          )}`}
        >
          {coworker.permissions.cli_permission}
        </span>

        {needsTrust ? (
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${coworkerTrustBadgeClass(
              coworker.trust_status
            )}`}
          >
            <ShieldAlert className="h-2.5 w-2.5" />
            <span>
              {coworker.trust_status === "modified"
                ? t("roster.needsReTrust")
                : t("roster.needsTrust")}
            </span>
          </span>
        ) : (
          isRepoLocal && (
            <span className="inline-flex items-center gap-1 rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success">
              <ShieldCheck className="h-2.5 w-2.5" />
              <span>{t("roster.trusted")}</span>
            </span>
          )
        )}

        {privateSkillCount > 0 && (
          <button
            type="button"
            data-testid={`coworker-private-skills-badge-${coworker.id}`}
            aria-label={t("roster.privateSkillCountBadgeAria", {
              count: privateSkillCount,
              name: coworker.name,
            })}
            onClick={(e) => {
              e.stopPropagation();
              if (selectMode) {
                onToggleCheckedKey(compositeKey);
              } else {
                onSelectCoworker(coworker, { initialDoc: "skills" });
              }
            }}
            className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle hover:opacity-90 px-1.5 py-0.5 text-[10px] font-medium text-info transition cursor-pointer"
          >
            <Wrench className="h-2.5 w-2.5" />
            <span>
              {privateSkillCount === 1
                ? t("roster.privateSkillCountBadge", { count: privateSkillCount })
                : t("roster.privateSkillCountBadgePlural", { count: privateSkillCount })}
            </span>
          </button>
        )}

        {pendingMemoryCount > 0 && (
          <button
            type="button"
            data-testid={`coworker-pending-memory-badge-${coworker.id}`}
            aria-label={t("roster.pendingMemoryBadgeAria", {
              count: pendingMemoryCount,
              name: coworker.name,
            })}
            onClick={(e) => {
              e.stopPropagation();
              if (selectMode) {
                onToggleCheckedKey(compositeKey);
              } else {
                onSelectCoworker(coworker, { initialDoc: "memory" });
              }
            }}
            className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle hover:opacity-90 px-1.5 py-0.5 text-[10px] font-medium text-warning transition cursor-pointer"
          >
            <ShieldAlert className="h-2.5 w-2.5" />
            <span>{t("roster.pendingMemoryBadge", { count: pendingMemoryCount })}</span>
          </button>
        )}
      </div>

      {skills.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {skills.slice(0, 4).map((skill) => (
            <span
              key={skill}
              className="rounded-full border border-line-subtle bg-surface px-2 py-0.5 text-[10px] text-fg-muted"
            >
              {skill}
            </span>
          ))}
          {skills.length > 4 && (
            <span className="text-[10px] text-fg-faint">+{skills.length - 4}</span>
          )}
        </div>
      )}

      {coworker.validation_error && (
        <div className="flex items-start gap-1.5 rounded-lg border border-danger-line bg-danger-subtle px-2 py-1.5 text-[10.5px] text-danger">
          <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
          <span className="line-clamp-2">{coworker.validation_error}</span>
        </div>
      )}
    </div>
  );
}
