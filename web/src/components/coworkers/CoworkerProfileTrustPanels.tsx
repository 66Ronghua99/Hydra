import React from "react";
import {
  FolderGit2,
  Globe,
  Loader2,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type { CoworkerSummary } from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import { pathBaseName } from "../../utils/pathUtils.js";
import { buildScopeDiskPathPreview } from "./CoworkerScopeSelector.js";
import { coworkerPermissionBadgeClass } from "./coworkerUtils.js";
import { resolveTrustPreviewSoul } from "./useCoworkerProfileState.js";
import { parseLeadCreatorId } from "./workroomStaffingConfig.js";

export interface CoworkerProfileTrustPanelsProps {
  summary: CoworkerSummary;
  needsTrust: boolean;
  showScopeCard: boolean;
  loadedSoulMd: string;
  trusting: boolean;
  onTrust: () => void;
  t: TranslateFn;
}

export function CoworkerProfileTrustPanels({
  summary,
  needsTrust,
  showScopeCard,
  loadedSoulMd,
  trusting,
  onTrust,
  t,
}: CoworkerProfileTrustPanelsProps) {
  return (
    <>
      {/* Scope & Trust Overview Card (hidden in Setup Chat to maximize chat height) */}
      {showScopeCard && (
        <section
          data-testid="coworker-profile-scope-card"
          className="shrink-0 rounded-xl border border-line bg-canvas p-3 flex flex-col gap-1.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {summary.scope_root ? (
                <FolderGit2 className="h-3.5 w-3.5 text-info shrink-0" />
              ) : (
                <Globe className="h-3.5 w-3.5 text-accent-text shrink-0" />
              )}
              <span className="text-xs font-semibold text-fg">
                {summary.scope_root
                  ? t("profile.scopeProjectLocalTitle", {
                      name:
                        pathBaseName(summary.scope_root, summary.scope_root) ||
                        summary.scope_root,
                    })
                  : t("profile.scopeGlobalTitle")}
              </span>
            </div>

            {needsTrust ? (
              <span
                data-testid="profile-scope-trust-badge"
                className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-medium text-warning"
              >
                <ShieldAlert className="h-2.5 w-2.5" />
                <span>
                  {summary.trust_status === "modified"
                    ? t("roster.needsReTrust")
                    : t("roster.needsTrust")}
                </span>
              </span>
            ) : (
              <span
                data-testid="profile-scope-trust-badge"
                className="inline-flex items-center gap-1 rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success"
              >
                <ShieldCheck className="h-2.5 w-2.5" />
                <span>{t("roster.trusted")}</span>
              </span>
            )}
          </div>

          <div
            data-testid="profile-scope-full-path"
            title={buildScopeDiskPathPreview(
              summary.scope_root ? "project" : "global",
              summary.scope_root,
              summary.id
            )}
            className="font-mono text-[10.5px] text-fg-muted break-all"
          >
            {buildScopeDiskPathPreview(
              summary.scope_root ? "project" : "global",
              summary.scope_root,
              summary.id
            )}
          </div>
          {(() => {
            const leadCreator = parseLeadCreatorId(summary.created_by);
            const originRoomId = (summary.origin_room_id ?? "").trim();
            if (!leadCreator && !originRoomId) return null;
            return (
              <div
                data-testid="profile-scope-origin-meta"
                className="flex flex-wrap items-center gap-2 text-[10.5px] text-fg-muted"
              >
                {leadCreator && (
                  <span>{t("staffing.originMeta", { lead: `@${leadCreator}` })}</span>
                )}
                {originRoomId && (
                  <span className="font-mono">
                    {t("staffing.originRoomMeta", { roomId: originRoomId })}
                  </span>
                )}
              </div>
            );
          })()}
        </section>
      )}

      {/* Repo-local Trust / Re-Trust Review Panel */}
      {needsTrust && (
        <section
          data-testid="coworker-trust-review"
          className="shrink-0 rounded-xl border border-warning-line bg-warning-subtle p-3.5 flex flex-col gap-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <ShieldAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h3 className="text-xs font-semibold text-warning">
                  {summary.trust_status === "modified"
                    ? t("profile.reTrustHeading")
                    : t("profile.untrustedHeading")}
                </h3>
                <p className="text-[11px] text-fg-secondary mt-0.5">
                  {t("profile.trustReviewDesc")}
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-fg-secondary">
              cli: {summary.runtime.cli}
            </span>
            <span
              className={`rounded-md border px-2 py-0.5 font-medium ${coworkerPermissionBadgeClass(
                summary.permissions.cli_permission
              )}`}
            >
              permission: {summary.permissions.cli_permission}
            </span>
            <span className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[10px] text-fg-muted">
              hash: {summary.config_hash.slice(0, 12)}
            </span>
          </div>

          <div className="shrink-0 rounded-lg border border-line bg-canvas p-2.5 max-h-36 overflow-y-auto">
            <div className="text-[10px] font-medium uppercase tracking-wide text-fg-muted mb-1">
              {t("profile.soulPreviewHeading")}
            </div>
            <pre className="whitespace-pre-wrap font-mono text-[11px] text-fg-secondary leading-relaxed">
              {resolveTrustPreviewSoul(loadedSoulMd, summary.soul_preview)}
            </pre>
          </div>

          <div className="flex items-center justify-end">
            <button
              type="button"
              disabled={trusting}
              onClick={onTrust}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
            >
              {trusting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              <span>
                {summary.trust_status === "modified"
                  ? t("profile.reTrustBtn")
                  : t("profile.trustBtn")}
              </span>
            </button>
          </div>
        </section>
      )}
    </>
  );
}
