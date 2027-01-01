import React from "react";
import { AtSign, Info, Star, Users } from "lucide-react";
import type { WorkroomMemberRoleTag } from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  DEFAULT_MAX_CONCURRENT_MEMBER_TURNS,
  roleTagBadgeClass,
  type ComposerMentionMenuData,
  type ComposerMentionSelectableItem,
} from "./workroomOrgHelpers.js";

export interface RoomFeedMentionPopoverProps {
  data: ComposerMentionMenuData;
  activeIndex: number;
  t: TranslateFn;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: ComposerMentionSelectableItem) => void;
}

function roleLabel(role: WorkroomMemberRoleTag, t: TranslateFn): string {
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
}

export function RoomFeedMentionPopover({
  data,
  activeIndex,
  t,
  onActiveIndexChange,
  onSelect,
}: RoomFeedMentionPopoverProps) {
  const safeActive =
    data.items.length > 0 ? Math.min(Math.max(0, activeIndex), data.items.length - 1) : -1;

  return (
    <div
      data-testid="composer-mention-popover"
      role="listbox"
      aria-label={t("org.mention.popoverAria")}
      className="absolute bottom-full left-0 right-0 mb-1.5 z-30 max-w-md rounded-xl border border-line bg-surface shadow-xl overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle/60 px-2.5 py-1.5 text-[10.5px] text-fg-muted">
        <span className="inline-flex items-center gap-1 font-medium text-fg-secondary">
          <AtSign className="h-3 w-3 text-accent-text" />
          <span>{t("org.mention.popoverHeader")}</span>
        </span>
        <span className="font-mono text-[10px] text-fg-faint">↑↓ · Enter · Esc</span>
      </div>

      {data.items.length > 0 && (
        <div className="max-h-56 overflow-y-auto py-1">
          {data.items.map((item, idx) => {
            const isActive = idx === safeActive;
            const testId =
              item.kind === "all"
                ? "mention-option-all"
                : `mention-option-${item.token.slice(1)}`;
            return (
              <button
                key={item.token}
                type="button"
                role="option"
                aria-selected={isActive}
                data-testid={testId}
                onMouseEnter={() => onActiveIndexChange(idx)}
                onMouseDown={(e) => {
                  // Keep textarea focus so selection cleanly replaces the active @token
                  e.preventDefault();
                  onSelect(item);
                }}
                className={`w-full px-2.5 py-1.5 text-left transition flex items-center justify-between gap-2 ${
                  isActive ? "bg-accent-subtle/80 text-fg" : "hover:bg-hover text-fg"
                }`}
              >
                {item.kind === "member" ? (
                  <>
                    <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                      {item.roleTag === "lead" && (
                        <Star className="h-3 w-3 text-warning fill-current shrink-0" />
                      )}
                      <span className="font-mono text-[11.5px] font-semibold text-fg truncate">
                        {item.token}
                      </span>
                      {item.roleTag && (
                        <span
                          className={`rounded-full border px-1.5 py-0.5 text-[9.5px] font-medium shrink-0 ${roleTagBadgeClass(
                            item.roleTag
                          )}`}
                        >
                          {roleLabel(item.roleTag, t)}
                        </span>
                      )}
                      {item.label && item.label !== item.token.slice(1) && (
                        <span className="text-[11px] text-fg-muted truncate max-w-[120px]">
                          {item.label}
                        </span>
                      )}
                    </div>
                    {item.reportsTo && (
                      <span
                        data-testid={`mention-reports-to-${item.token.slice(1)}`}
                        className="font-mono text-[10px] text-fg-faint shrink-0"
                      >
                        → @{item.reportsTo}
                      </span>
                    )}
                  </>
                ) : (
                  <div className="min-w-0 flex items-center justify-between gap-2 w-full">
                    <div className="min-w-0 flex items-center gap-1.5">
                      <Users className="h-3 w-3 text-accent-text shrink-0" />
                      <span className="font-mono text-[11.5px] font-semibold text-fg">
                        @all
                      </span>
                    </div>
                    {item.showQueueHint ? (
                      <span
                        data-testid="mention-all-queue-hint"
                        className="text-[10px] text-warning text-right truncate"
                      >
                        {t("org.mention.allQueueHint", {
                          count: item.memberCount ?? 0,
                          max: item.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_MEMBER_TURNS,
                        })}
                      </span>
                    ) : (
                      <span className="text-[10px] text-fg-muted text-right truncate">
                        {t("org.mention.allSimpleHint", {
                          count: item.memberCount ?? 0,
                        })}
                      </span>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {data.aliasHints.length > 0 && (
        <div className="border-t border-line-subtle bg-surface-subtle/60 px-2.5 py-1.5 space-y-1">
          {data.aliasHints.map((alias) => (
            <div
              key={alias.token}
              role="note"
              aria-disabled="true"
              data-testid={`mention-alias-${alias.kind}`}
              className="flex items-start gap-1.5 text-[10.5px] text-fg-muted select-none"
            >
              <Info className="h-3 w-3 text-info shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono font-semibold text-fg-secondary">
                    {alias.token}
                  </span>
                  <span className="rounded-full border border-info-line bg-info-subtle px-1.5 py-0.25 text-[9.5px] font-medium text-info">
                    {t("org.mention.coworkerOnlyBadge")}
                  </span>
                </div>
                <p className="text-[10px] text-fg-faint leading-snug mt-0.5">
                  {alias.kind === "manager"
                    ? t("org.mention.aliasManagerDesc")
                    : t("org.mention.aliasReportsDesc")}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
