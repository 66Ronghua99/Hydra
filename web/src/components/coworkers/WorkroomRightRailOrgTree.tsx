import React from "react";
import { ChevronDown, ChevronRight, ScrollText, Star } from "lucide-react";
import type { WorkroomMember } from "@hydra/protocol";
import { roleTagBadgeClass, type OrgTreeRow } from "./workroomOrgHelpers.js";
import { MemberOriginBadge } from "./WorkroomStaffingBadges.js";
import {
  formatWorkroomMemberStatus,
  getCoworkerColorToken,
  getCoworkerInitials,
  workroomMemberStatusDotClass,
} from "./coworkerUtils.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

export interface WorkroomRightRailOrgTreeProps {
  charter?: string;
  charterExpanded: boolean;
  onToggleCharterExpanded: () => void;
  isArchived: boolean;
  writesDisabled: boolean;
  onOpenOrgModal?: () => void;
  orgTreeRows: ReadonlyArray<OrgTreeRow>;
  onInspectMember: (member: WorkroomMember) => void;
  locale: Locale;
  t: TranslateFn;
}

export function WorkroomRightRailOrgTree({
  charter,
  charterExpanded,
  onToggleCharterExpanded,
  isArchived,
  writesDisabled,
  onOpenOrgModal,
  orgTreeRows,
  onInspectMember,
  locale,
  t,
}: WorkroomRightRailOrgTreeProps) {
  const roleBadgeLabel = (
    role: "lead" | "sub_lead" | "assistant" | "member"
  ): string => {
    switch (role) {
      case "lead":
        return t("org.role.lead");
      case "sub_lead":
        return t("org.role.subLead");
      case "assistant":
        return t("org.role.assistant");
      default:
        return t("org.role.member");
    }
  };

  return (
    <div data-testid="right-rail-org-tree" className="flex flex-col gap-1.5">
      {charter?.trim() && (
        <div
          data-testid="right-rail-charter-capsule"
          className="rounded-xl border border-line-subtle bg-surface-subtle p-2 space-y-1"
        >
          <div className="flex items-center justify-between gap-1.5">
            <button
              type="button"
              aria-expanded={charterExpanded}
              onClick={onToggleCharterExpanded}
              className="inline-flex items-center gap-1 text-[10.5px] font-medium text-fg-secondary hover:text-fg min-w-0"
            >
              {charterExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )}
              <ScrollText className="h-3 w-3 text-accent-text shrink-0" />
              <span className="truncate">{t("org.charterCapsuleLabel")}</span>
            </button>
            {!isArchived && onOpenOrgModal && (
              <button
                type="button"
                disabled={writesDisabled}
                onClick={onOpenOrgModal}
                className="text-[10px] font-medium text-accent-text hover:underline disabled:opacity-40 shrink-0"
              >
                {t("org.editOrgShort")}
              </button>
            )}
          </div>
          {charterExpanded ? (
            <p className="text-[11px] text-fg-secondary whitespace-pre-wrap break-words leading-relaxed">
              {charter}
            </p>
          ) : (
            <p className="text-[10.5px] text-fg-muted truncate" title={charter}>
              {charter}
            </p>
          )}
        </div>
      )}

      {orgTreeRows.map((row) => {
        const member = row.member;
        const token = getCoworkerColorToken(member.color, member.coworker_id);
        const indentClass =
          row.depth === 0
            ? ""
            : row.depth === 1
              ? "ml-3 pl-2 border-l-2 border-line-subtle"
              : "ml-6 pl-2 border-l-2 border-line-subtle";
        const mandate = (member.room_mandate ?? "").trim();

        return (
          <div
            key={member.coworker_id}
            data-testid={`org-tree-node-${member.coworker_id}`}
            data-org-depth={row.depth}
            data-org-role={row.effectiveRole}
            className={indentClass}
          >
            <button
              type="button"
              onClick={() => onInspectMember(member)}
              className="w-full rounded-xl border border-line bg-canvas hover:bg-hover px-2.5 py-2 text-left flex flex-col gap-1 transition"
            >
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <div
                    className={`h-5 w-5 rounded-md border flex items-center justify-center text-[10px] font-semibold shrink-0 ${token.avatar}`}
                  >
                    {member.avatar?.trim() ||
                      getCoworkerInitials(member.display_name, member.coworker_id)}
                  </div>
                  <span className="text-xs font-medium text-fg truncate">
                    {member.display_name || member.coworker_id}
                  </span>
                  {row.effectiveRole !== "member" && (
                    <span
                      data-testid={`org-tree-role-${member.coworker_id}`}
                      className={`inline-flex items-center gap-0.5 rounded border px-1 py-0.25 text-[9.5px] font-medium shrink-0 ${roleTagBadgeClass(
                        row.effectiveRole
                      )}`}
                    >
                      {row.effectiveRole === "lead" && (
                        <Star className="h-2.5 w-2.5 fill-current shrink-0" />
                      )}
                      <span>{roleBadgeLabel(row.effectiveRole)}</span>
                    </span>
                  )}
                  <MemberOriginBadge
                    ephemeral={member.ephemeral}
                    createdBy={member.created_by}
                    testId={`org-tree-origin-badge-${member.coworker_id}`}
                    t={t}
                  />
                </div>
                <span
                  title={formatWorkroomMemberStatus(member.status, locale)}
                  className={`h-2 w-2 rounded-full shrink-0 ${workroomMemberStatusDotClass(
                    member.status
                  )}`}
                />
              </div>
              {mandate && (
                <p
                  data-testid={`org-tree-mandate-${member.coworker_id}`}
                  title={mandate}
                  className="text-[10.5px] text-fg-muted truncate pl-6"
                >
                  {mandate}
                </p>
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}
