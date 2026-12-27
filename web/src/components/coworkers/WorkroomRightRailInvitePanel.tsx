import React from "react";
import { Loader2 } from "lucide-react";
import type {
  CoworkerGroup,
  CoworkerSummary,
  WorkroomGroupSyncMode,
} from "@hydra/protocol";
import {
  coworkerCompositeKey,
  formatCoworkerScopeLabel,
} from "./coworkerUtils.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

export interface WorkroomRightRailInvitePanelProps {
  inviteMode: "individual" | "group";
  onInviteModeChange: (mode: "individual" | "group") => void;
  inviteId: string;
  onInviteIdChange: (id: string) => void;
  inviteAccess: "rw" | "ro";
  onToggleInviteAccess: () => void;
  inviteGroupId: string;
  onInviteGroupIdChange: (id: string) => void;
  inviteGroupSyncMode: WorkroomGroupSyncMode;
  onToggleInviteGroupSyncMode: () => void;
  inviteNotifyLead: boolean;
  onInviteNotifyLeadChange: (checked: boolean) => void;
  invitable: ReadonlyArray<CoworkerSummary>;
  importableGroups: ReadonlyArray<CoworkerGroup>;
  busyKey: string | null;
  onInvite: () => void;
  onImportGroup: () => void;
  locale: Locale;
  t: TranslateFn;
}

export function WorkroomRightRailInvitePanel({
  inviteMode,
  onInviteModeChange,
  inviteId,
  onInviteIdChange,
  inviteAccess,
  onToggleInviteAccess,
  inviteGroupId,
  onInviteGroupIdChange,
  inviteGroupSyncMode,
  onToggleInviteGroupSyncMode,
  inviteNotifyLead,
  onInviteNotifyLeadChange,
  invitable,
  importableGroups,
  busyKey,
  onInvite,
  onImportGroup,
  locale,
  t,
}: WorkroomRightRailInvitePanelProps) {
  return (
    <div
      data-testid="right-rail-invite-panel"
      className="rounded-xl border border-line bg-canvas p-2.5 flex flex-col gap-2"
    >
      {importableGroups.length > 0 && (
        <div className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5 self-start">
          <button
            type="button"
            data-testid="invite-mode-individual"
            onClick={() => onInviteModeChange("individual")}
            className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
              inviteMode === "individual"
                ? "bg-surface text-fg border border-line-subtle"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            {t("groups.inviteModeIndividual")}
          </button>
          <button
            type="button"
            data-testid="invite-mode-group"
            onClick={() => onInviteModeChange("group")}
            className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium transition ${
              inviteMode === "group"
                ? "bg-surface text-fg border border-line-subtle"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            {t("groups.inviteModeGroup")}
          </button>
        </div>
      )}

      {inviteMode === "group" && importableGroups.length > 0 ? (
        <>
          <select
            aria-label={t("groups.importGroupAria")}
            data-testid="invite-group-select"
            value={
              inviteGroupId && importableGroups.some((g) => g.id === inviteGroupId)
                ? inviteGroupId
                : (importableGroups[0]?.id ?? "")
            }
            onChange={(e) => onInviteGroupIdChange(e.target.value)}
            className="w-full rounded-lg border border-line bg-input px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
          >
            {importableGroups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.members.length})
                {g.default_lead_id ? ` · ★ @${g.default_lead_id}` : ""}
              </option>
            ))}
          </select>

          <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
            <input
              type="checkbox"
              data-testid="invite-notify-lead-checkbox"
              checked={inviteNotifyLead}
              onChange={(e) => onInviteNotifyLeadChange(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
            />
            <span>{t("groups.notifyLeadLabel")}</span>
          </label>

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              data-testid="invite-group-sync-mode"
              onClick={onToggleInviteGroupSyncMode}
              className={`rounded-md border px-2 py-1 text-[10.5px] font-medium ${
                inviteGroupSyncMode === "auto"
                  ? "border-info-line bg-info-subtle text-info"
                  : "border-line bg-elevated text-fg-secondary"
              }`}
            >
              {inviteGroupSyncMode === "auto"
                ? t("groups.syncModeAuto")
                : t("groups.syncModeManual")}
            </button>
            <button
              type="button"
              data-testid="invite-group-submit-btn"
              disabled={busyKey === "import-group"}
              onClick={onImportGroup}
              className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
            >
              {busyKey === "import-group" && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>{t("groups.importBtn")}</span>
            </button>
          </div>
        </>
      ) : invitable.length === 0 ? (
        <p className="text-[11px] text-fg-muted">{t("rightRail.allInvited")}</p>
      ) : (
        <>
          <select
            aria-label={t("rightRail.selectInviteAria")}
            value={
              inviteId &&
              invitable.some((c) => coworkerCompositeKey(c) === inviteId)
                ? inviteId
                : invitable[0]
                  ? coworkerCompositeKey(invitable[0])
                  : ""
            }
            onChange={(e) => onInviteIdChange(e.target.value)}
            className="w-full rounded-lg border border-line bg-input px-2 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
          >
            {invitable.map((c) => {
              const key = coworkerCompositeKey(c);
              const scopeSuffix = c.scope_root
                ? ` [${formatCoworkerScopeLabel(c.scope_root, locale)}]`
                : "";
              return (
                <option key={key} value={key}>
                  {c.name} (@{c.id}){scopeSuffix} · {c.runtime.cli}
                </option>
              );
            })}
          </select>
          <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
            <input
              type="checkbox"
              data-testid="invite-notify-lead-checkbox"
              checked={inviteNotifyLead}
              onChange={(e) => onInviteNotifyLeadChange(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
            />
            <span>{t("groups.notifyLeadLabel")}</span>
          </label>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={onToggleInviteAccess}
              className={`rounded-md border px-2 py-1 font-mono text-[10.5px] font-medium ${
                inviteAccess === "rw"
                  ? "border-info-line bg-info-subtle text-info"
                  : "border-line bg-elevated text-fg-secondary"
              }`}
            >
              {t("rightRail.accessLabel", { mode: inviteAccess.toUpperCase() })}
            </button>
            <button
              type="button"
              disabled={busyKey === "invite"}
              onClick={onInvite}
              className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
            >
              {busyKey === "invite" && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>{t("rightRail.addBtn")}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
