import React from "react";
import { Star, Users } from "lucide-react";
import type { WorkroomSummary } from "@hydra/protocol";
import { getCoworkerColorToken, getCoworkerInitials } from "./coworkerUtils.js";
import type { TranslateFn } from "../../i18n/index.js";

export function renderScheduleRecipientsSection(opts: {
  t: TranslateFn;
  workroom: WorkroomSummary;
  recipients: ReadonlyArray<string>;
  onToggleRecipient: (token: string) => void;
}) {
  const { t, workroom, recipients, onToggleRecipient } = opts;
  const hasLead = Boolean(workroom.lead_coworker_id);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg flex items-center gap-1.5">
          <Users className="h-3.5 w-3.5 text-accent-text" />
          <span>{t("schedules.modal.recipientsLabel")}</span>
        </span>
        {recipients.length === 0 && (
          <span className="text-[10.5px] text-danger">
            {t("schedules.modal.errRecipientsEmpty")}
          </span>
        )}
      </div>
      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label={t("schedules.modal.recipientsLabel")}
      >
        <button
          type="button"
          data-testid="schedule-recipient-all"
          aria-pressed={recipients.includes("all")}
          onClick={() => onToggleRecipient("all")}
          className={`min-h-8 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
            recipients.includes("all")
              ? "border-accent-line bg-accent-subtle text-accent-text"
              : "border-line bg-canvas hover:bg-hover text-fg-secondary"
          }`}
        >
          <span className="font-mono">@all</span>
          <span className="text-[10.5px] opacity-80">({t("schedules.modal.allMembers")})</span>
        </button>

        {hasLead && (
          <button
            type="button"
            data-testid="schedule-recipient-lead"
            aria-pressed={recipients.includes("lead")}
            onClick={() => onToggleRecipient("lead")}
            className={`min-h-8 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
              recipients.includes("lead")
                ? "border-accent-line bg-accent-subtle text-accent-text"
                : "border-line bg-canvas hover:bg-hover text-fg-secondary"
            }`}
          >
            <Star className="h-3 w-3 fill-current shrink-0" />
            <span className="font-mono">@lead</span>
          </button>
        )}

        {workroom.members.map((member) => {
          const selected = recipients.includes(member.coworker_id.toLowerCase());
          const token = getCoworkerColorToken(member.color, member.coworker_id);
          return (
            <button
              key={member.coworker_id}
              type="button"
              data-testid={`schedule-recipient-${member.coworker_id}`}
              aria-pressed={selected}
              onClick={() => onToggleRecipient(member.coworker_id)}
              className={`min-h-8 inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                selected
                  ? "border-accent-line bg-accent-subtle text-accent-text"
                  : "border-line bg-canvas hover:bg-hover text-fg-secondary"
              }`}
            >
              <span
                className={`h-4 w-4 rounded text-[9.5px] font-semibold border inline-flex items-center justify-center shrink-0 ${token.avatar}`}
              >
                {member.avatar?.trim() ||
                  getCoworkerInitials(member.display_name, member.coworker_id)}
              </span>
              <span className="truncate max-w-[120px]">{member.display_name}</span>
              <span className="font-mono text-[10.5px] opacity-75">@{member.coworker_id}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
