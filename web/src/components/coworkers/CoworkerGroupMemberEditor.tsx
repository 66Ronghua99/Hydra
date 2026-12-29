import React from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  FolderGit2,
  ShieldAlert,
  Star,
  X,
} from "lucide-react";
import type {
  CoworkerGroupMemberSpec,
  CoworkerSummary,
  WorkroomMemberRoleTag,
} from "@hydra/protocol";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import {
  coworkerCompositeKey,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { MAX_MEMBERS_PER_GROUP, utf8ByteLength } from "./workGroupHelpers.js";
import {
  MAX_ROOM_MANDATE_BYTES,
  getAllowedReportsToCandidates,
  normalizeOrgRoleTag,
} from "./workroomOrgHelpers.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface OrgValidationNode {
  coworker_id: string;
  role_tag: WorkroomMemberRoleTag;
  reports_to: string;
  mandate: string;
}

export function renderGroupMemberEditor(opts: {
  t: TranslateFn;
  coworkers: ReadonlyArray<CoworkerSummary>;
  members: ReadonlyArray<CoworkerGroupMemberSpec>;
  effectiveLeadId: string;
  orgNodesForValidation: ReadonlyArray<OrgValidationNode>;
  writesDisabled: boolean;
  submitting: boolean;
  onToggleMember: (c: CoworkerSummary) => void;
  onToggleMemberAccess: (coworkerId: string) => void;
  onMoveMember: (index: number, delta: -1 | 1) => void;
  onRemoveMember: (coworkerId: string) => void;
  onUpdateMemberOrgField: (
    coworkerId: string,
    patch: Partial<Pick<CoworkerGroupMemberSpec, "role_tag" | "default_reports_to" | "default_mandate">>
  ) => void;
}) {
  const {
    t,
    coworkers,
    members,
    effectiveLeadId,
    orgNodesForValidation,
    writesDisabled,
    submitting,
    onToggleMember,
    onToggleMemberAccess,
    onMoveMember,
    onRemoveMember,
    onUpdateMemberOrgField,
  } = opts;

  return (
    <>
      {members.length > 0 && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">
              {t("groups.selectedMembersHeading", {
                count: members.length,
                max: MAX_MEMBERS_PER_GROUP,
              })}
            </span>
            <span className="text-[10.5px] text-fg-muted">
              {t("groups.selectedMembersOrderHint")}
            </span>
          </div>
          <div
            data-testid="group-modal-selected-list"
            className="rounded-xl border border-line bg-canvas divide-y divide-line-subtle"
          >
            {members.map((m, idx) => {
              const live = coworkers.find(
                (c) =>
                  c.id === m.coworker_id &&
                  normalizeDirPath(c.scope_root) === normalizeDirPath(m.scope_root ?? "")
              );
              const isMissing = !live;
              const isUntrusted = live && live.trust_status !== "trusted";
              const isLead = effectiveLeadId === m.coworker_id;
              const effectiveRole = normalizeOrgRoleTag(m.role_tag, isLead);
              const allowedManagers = getAllowedReportsToCandidates(
                m.coworker_id,
                orgNodesForValidation,
                effectiveLeadId
              );
              const mandateBytes = utf8ByteLength(m.default_mandate ?? "");

              return (
                <div
                  key={`${m.scope_root ?? ""}::${m.coworker_id}`}
                  data-testid={`group-selected-member-${m.coworker_id}`}
                  className="px-2.5 py-2 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="text-[10px] font-mono text-fg-faint w-4 shrink-0">
                        {idx + 1}.
                      </span>
                      <span className="text-xs font-medium text-fg truncate">
                        {live?.name ?? `@${m.coworker_id}`}
                      </span>
                      <span className="text-[10.5px] font-mono text-fg-muted truncate">
                        @{m.coworker_id}
                      </span>
                      {isLead && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-medium text-warning shrink-0">
                          <Star className="h-2.5 w-2.5 fill-current" />
                          <span>{t("org.role.lead")}</span>
                        </span>
                      )}
                      {(isMissing || isUntrusted) && (
                        <span className="inline-flex items-center gap-0.5 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] text-warning shrink-0">
                          <ShieldAlert className="h-2.5 w-2.5" />
                          <span>
                            {isMissing ? t("groups.memberMissing") : t("roster.needsTrust")}
                          </span>
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid={`group-member-access-${m.coworker_id}`}
                        disabled={writesDisabled || submitting}
                        onClick={() => onToggleMemberAccess(m.coworker_id)}
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium transition ${
                          m.default_access === "rw"
                            ? "border-info-line bg-info-subtle text-info"
                            : "border-line bg-elevated text-fg-secondary"
                        }`}
                      >
                        {(m.default_access ?? "ro").toUpperCase()}
                      </button>
                      <button
                        type="button"
                        data-testid={`group-member-up-${m.coworker_id}`}
                        disabled={idx === 0 || writesDisabled || submitting}
                        onClick={() => onMoveMember(idx, -1)}
                        aria-label={t("groups.moveUpAria", { id: m.coworker_id })}
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-line bg-surface hover:bg-hover disabled:opacity-35 text-fg-secondary"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        data-testid={`group-member-down-${m.coworker_id}`}
                        disabled={idx === members.length - 1 || writesDisabled || submitting}
                        onClick={() => onMoveMember(idx, 1)}
                        aria-label={t("groups.moveDownAria", { id: m.coworker_id })}
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-line bg-surface hover:bg-hover disabled:opacity-35 text-fg-secondary"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={writesDisabled || submitting}
                        onClick={() => onRemoveMember(m.coworker_id)}
                        aria-label={t("groups.removeMemberAria", { id: m.coworker_id })}
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-transparent hover:border-danger-line hover:bg-danger-subtle text-fg-muted hover:text-danger"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  <div className="pl-5 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    <label className="flex items-center gap-1.5 text-[10.5px] text-fg-muted min-w-0">
                      <span className="shrink-0">{t("org.fieldRoleTag")}</span>
                      {isLead ? (
                        <span
                          data-testid={`group-member-role-${m.coworker_id}`}
                          className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[10.5px] font-medium text-warning"
                        >
                          <Star className="h-2.5 w-2.5 fill-current" />
                          <span>{t("org.role.lead")}</span>
                        </span>
                      ) : (
                        <select
                          data-testid={`group-member-role-${m.coworker_id}`}
                          aria-label={t("org.fieldRoleTagAria", { id: m.coworker_id })}
                          disabled={writesDisabled || submitting}
                          value={effectiveRole}
                          onChange={(e) =>
                            onUpdateMemberOrgField(m.coworker_id, {
                              role_tag: e.target.value as WorkroomMemberRoleTag,
                            })
                          }
                          className="flex-1 min-w-0 rounded-md border border-line bg-input px-2 py-0.5 text-[11px] text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
                        >
                          <option value="member">{t("org.role.member")}</option>
                          <option value="sub_lead">{t("org.role.subLead")}</option>
                          <option value="assistant">{t("org.role.assistant")}</option>
                        </select>
                      )}
                    </label>

                    <label className="flex items-center gap-1.5 text-[10.5px] text-fg-muted min-w-0">
                      <span className="shrink-0">{t("org.fieldReportsTo")}</span>
                      {isLead ? (
                        <span className="text-[10.5px] font-mono text-fg-secondary truncate">
                          {t("org.reportsToOwner")}
                        </span>
                      ) : (
                        <select
                          data-testid={`group-member-reports-to-${m.coworker_id}`}
                          aria-label={t("org.fieldReportsToAria", { id: m.coworker_id })}
                          disabled={writesDisabled || submitting}
                          value={m.default_reports_to ?? ""}
                          onChange={(e) =>
                            onUpdateMemberOrgField(m.coworker_id, {
                              default_reports_to: e.target.value,
                            })
                          }
                          className="flex-1 min-w-0 rounded-md border border-line bg-input px-2 py-0.5 text-[11px] text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
                        >
                          <option value="">
                            {effectiveLeadId
                              ? t("org.reportsToDefaultLead", { lead: `@${effectiveLeadId}` })
                              : t("org.reportsToNone")}
                          </option>
                          {allowedManagers.map((mgrId) => (
                            <option key={mgrId} value={mgrId}>
                              @{mgrId}
                            </option>
                          ))}
                        </select>
                      )}
                    </label>

                    <div className="sm:col-span-2 flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] text-fg-muted">
                          {t("org.fieldDefaultMandateHint")}
                        </span>
                        <span
                          className={`text-[9.5px] font-mono ${
                            mandateBytes > MAX_ROOM_MANDATE_BYTES ? "text-danger" : "text-fg-faint"
                          }`}
                        >
                          {mandateBytes}/{MAX_ROOM_MANDATE_BYTES}B
                        </span>
                      </div>
                      <input
                        type="text"
                        data-testid={`group-member-mandate-${m.coworker_id}`}
                        aria-label={t("org.fieldDefaultMandateAria", { id: m.coworker_id })}
                        disabled={writesDisabled || submitting}
                        value={m.default_mandate ?? ""}
                        onChange={(e) =>
                          onUpdateMemberOrgField(m.coworker_id, {
                            default_mandate: e.target.value,
                          })
                        }
                        placeholder={t("org.fieldMandatePlaceholder")}
                        className="w-full rounded-md border border-line bg-input px-2 py-1 text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-50"
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-fg">
            {t("groups.pickMembersHeading", {
              count: members.length,
              max: MAX_MEMBERS_PER_GROUP,
            })}
          </span>
        </div>

        {coworkers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-4 text-center text-xs text-fg-muted">
            {t("groups.noCoworkersAvailable")}
          </div>
        ) : (
          <div
            data-testid="group-modal-members-list"
            className="grid grid-cols-1 sm:grid-cols-2 gap-2"
          >
            {coworkers.map((c) => {
              const selected = members.some(
                (m) =>
                  m.coworker_id === c.id &&
                  normalizeDirPath(m.scope_root ?? "") === normalizeDirPath(c.scope_root)
              );
              const untrusted = c.trust_status !== "trusted";
              const isProjectLocal = Boolean(c.scope_root);
              const token = getCoworkerColorToken(c.color, c.id);

              return (
                <button
                  key={coworkerCompositeKey(c)}
                  type="button"
                  data-testid={`group-member-option-${c.id}`}
                  disabled={writesDisabled || submitting}
                  onClick={() => onToggleMember(c)}
                  className={`rounded-xl border p-2.5 flex items-center justify-between gap-2 text-left transition ${
                    selected
                      ? "border-accent-line bg-accent-subtle/40"
                      : untrusted
                        ? "border-warning-line/60 bg-surface-subtle"
                        : "border-line bg-canvas hover:bg-hover"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <div
                      className={`h-7 w-7 rounded-lg border flex items-center justify-center text-xs font-semibold shrink-0 ${token.avatar}`}
                    >
                      {c.avatar?.trim() || getCoworkerInitials(c.name, c.id)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-xs font-medium text-fg truncate">{c.name}</span>
                        {selected && <Check className="h-3 w-3 text-accent-text shrink-0" />}
                      </div>
                      <div className="text-[10.5px] text-fg-muted truncate">
                        @{c.id} · {c.runtime.cli}
                      </div>
                      {isProjectLocal && (
                        <div
                          title={c.scope_root}
                          className="mt-0.5 inline-flex items-center gap-1 rounded border border-info-line/60 bg-info-subtle/60 px-1.5 py-0.25 text-[9.5px] font-medium text-info max-w-full"
                        >
                          <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                          <span className="truncate">
                            {pathBaseName(c.scope_root, c.scope_root)}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {untrusted && (
                    <span className="inline-flex items-center gap-0.5 rounded border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] text-warning shrink-0">
                      <ShieldAlert className="h-2.5 w-2.5" />
                      <span>{t("roster.needsTrust")}</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
