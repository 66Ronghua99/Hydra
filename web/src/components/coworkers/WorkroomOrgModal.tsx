import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Info,
  Loader2,
  Network,
  ShieldCheck,
  Star,
  X,
} from "lucide-react";
import {
  ActionUpdateWorkroomOrg,
  type WorkroomMemberRoleTag,
  type HydraClient,
  type UpdateWorkroomOrgRequest,
  type UpdateWorkroomOrgResponse,
  type WriteSigner,
  type WorkroomMemberOrgPatch,
  type WorkroomSummary,
} from "@hydra/protocol";
import {
  dispatchSignedCoworkerAction,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { isGroupsUnsupportedError, utf8ByteLength } from "./workGroupHelpers.js";
import {
  MAX_ROOM_MANDATE_BYTES,
  MAX_WORKROOM_CHARTER_BYTES,
  getAllowedReportsToCandidates,
  normalizeOrgRoleTag,
  reconcileOrgDraftOnLeadChange,
  validateOrgHierarchy,
} from "./workroomOrgHelpers.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

interface MemberOrgDraftRow {
  coworker_id: string;
  display_name: string;
  title?: string;
  avatar?: string;
  color?: string;
  role_tag: WorkroomMemberRoleTag;
  reports_to: string;
  room_mandate: string;
}

function buildInitialMemberDrafts(workroom: WorkroomSummary): MemberOrgDraftRow[] {
  const leadId = workroom.lead_coworker_id ?? "";
  return workroom.members.map((m) => {
    const isLead = Boolean(leadId && m.coworker_id === leadId);
    return {
      coworker_id: m.coworker_id,
      display_name: m.display_name || m.coworker_id,
      title: m.title,
      avatar: m.avatar,
      color: m.color,
      role_tag: normalizeOrgRoleTag(m.role_tag, isLead),
      reports_to: isLead ? "" : (m.reports_to ?? ""),
      room_mandate: m.room_mandate ?? "",
    };
  });
}

export interface WorkroomOrgModalProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  workroom: WorkroomSummary;
  writesDisabled?: boolean;
  onClose: () => void;
  onUpdated: (workroom: WorkroomSummary) => void;
  onRequestUnlock: () => void;
}

export function WorkroomOrgModal({
  client,
  vault,
  machineId,
  workroom,
  writesDisabled = false,
  onClose,
  onUpdated,
  onRequestUnlock,
}: WorkroomOrgModalProps) {
  const { t } = useTranslation();
  const [leadCoworkerId, setLeadCoworkerId] = useState<string>(
    workroom.lead_coworker_id ?? ""
  );
  const [charter, setCharter] = useState<string>(workroom.charter ?? "");
  const [memberDrafts, setMemberDrafts] = useState<MemberOrgDraftRow[]>(() =>
    buildInitialMemberDrafts(workroom)
  );
  const [notifyLeadDoubleCheck, setNotifyLeadDoubleCheck] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [legacyUnsupported, setLegacyUnsupported] = useState(false);

  const mountedRef = useRef(true);
  const lastInitKeyRef = useRef<string>(`${machineId}::${workroom.id}`);

  useMobileBackLayer({
    id: "workroom-org-modal",
    active: true,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!submitting) {
        onClose();
      }
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Re-initialize only when machineId or workroom.id changes (live WS ticks must not wipe in-progress edits)
  useEffect(() => {
    const nextKey = `${machineId}::${workroom.id}`;
    if (lastInitKeyRef.current === nextKey) return;
    lastInitKeyRef.current = nextKey;
    setLeadCoworkerId(workroom.lead_coworker_id ?? "");
    setCharter(workroom.charter ?? "");
    setMemberDrafts(buildInitialMemberDrafts(workroom));
    setNotifyLeadDoubleCheck(true);
    setError("");
    setLegacyUnsupported(false);
  }, [machineId, workroom]);

  const effectiveLeadId = useMemo(() => {
    if (!leadCoworkerId) return "";
    return memberDrafts.some((m) => m.coworker_id === leadCoworkerId) ? leadCoworkerId : "";
  }, [leadCoworkerId, memberDrafts]);

  const validationNodes = useMemo(
    () =>
      memberDrafts.map((m) => {
        const isLead = Boolean(effectiveLeadId && m.coworker_id === effectiveLeadId);
        return {
          coworker_id: m.coworker_id,
          role_tag: normalizeOrgRoleTag(m.role_tag, isLead),
          reports_to: isLead ? "" : m.reports_to,
          mandate: m.room_mandate,
        };
      }),
    [memberDrafts, effectiveLeadId]
  );

  const handleLeadChange = (nextLead: string) => {
    setError("");
    const prevLead = effectiveLeadId;
    setLeadCoworkerId(nextLead);
    setMemberDrafts((prev) => reconcileOrgDraftOnLeadChange(prev, prevLead, nextLead));
  };

  const updateMemberRow = (
    coworkerId: string,
    patch: Partial<Pick<MemberOrgDraftRow, "role_tag" | "reports_to" | "room_mandate">>
  ) => {
    setError("");
    setMemberDrafts((prev) =>
      prev.map((m) => (m.coworker_id === coworkerId ? { ...m, ...patch } : m))
    );
  };

  const handleSave = async () => {
    if (writesDisabled || submitting) return;
    const orgErr = validateOrgHierarchy(validationNodes, effectiveLeadId, charter);
    if (orgErr) {
      const msg =
        orgErr.code === "cycle"
          ? t("org.errCycle")
          : orgErr.code === "depth_exceeded"
            ? t("org.errDepthExceeded")
            : orgErr.code === "mandate_too_long"
              ? t("org.errMandateTooLong", { id: orgErr.coworkerId })
              : orgErr.code === "mandate_null_byte"
                ? t("org.errMandateInvalid", { id: orgErr.coworkerId })
                : orgErr.code === "charter_too_long"
                  ? t("groups.errCharterTooLong")
                  : t("org.errInvalidHierarchy");
      setError(msg);
      return;
    }

    const memberPatches: WorkroomMemberOrgPatch[] = memberDrafts.map((m) => {
      const isLead = Boolean(effectiveLeadId && m.coworker_id === effectiveLeadId);
      return {
        coworker_id: m.coworker_id,
        role_tag: normalizeOrgRoleTag(m.role_tag, isLead),
        reports_to: isLead ? "" : m.reports_to.trim(),
        room_mandate: m.room_mandate.trim(),
      };
    });

    const payload: UpdateWorkroomOrgRequest = {
      room_id: workroom.id,
      lead_coworker_id: effectiveLeadId,
      charter,
      members: memberPatches,
      notify_lead_double_check: Boolean(notifyLeadDoubleCheck && effectiveLeadId),
    };

    setSubmitting(true);
    setError("");
    setLegacyUnsupported(false);
    try {
      const res = await dispatchSignedCoworkerAction<UpdateWorkroomOrgResponse>({
        client,
        vault,
        machineId,
        action: ActionUpdateWorkroomOrg,
        payload,
        onRequestUnlock,
      });
      if (!mountedRef.current) return;
      if (res.locked) return;
      if (!res.ok) {
        if (isGroupsUnsupportedError(res.code, res.error)) {
          setLegacyUnsupported(true);
        } else {
          setError(res.error ?? t("org.errSave"));
        }
        return;
      }
      if (res.payload?.workroom) {
        onUpdated(res.payload.workroom);
      }
      onClose();
    } catch (e) {
      if (!mountedRef.current) return;
      setError(e instanceof Error ? e.message : t("org.errSave"));
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const charterBytes = utf8ByteLength(charter);

  return (
    <div
      data-testid="workroom-org-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("org.modalTitle")}
        data-testid="workroom-org-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[90vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Network className="h-4 w-4 text-accent-text shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg truncate">
                {t("org.modalTitle")}
              </h2>
              <p className="text-[11px] text-fg-muted truncate">
                {t("org.modalSubtitle", { room: workroom.title })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {legacyUnsupported && (
            <div
              role="status"
              data-testid="org-modal-legacy-unsupported"
              className="rounded-xl border border-info-line bg-info-subtle/50 px-3 py-2.5 text-xs text-info flex items-start gap-2"
            >
              <Info className="h-4 w-4 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{t("org.legacyUnsupportedNotice")}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              data-testid="org-modal-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {/* 1. Top Room Lead */}
          <label className="flex flex-col gap-1">
            <span className="text-xs font-semibold text-fg">
              {t("org.topLeadHeading")}
            </span>
            <select
              data-testid="org-modal-lead-select"
              disabled={writesDisabled || submitting || memberDrafts.length === 0}
              value={effectiveLeadId}
              onChange={(e) => handleLeadChange(e.target.value)}
              className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
            >
              <option value="">{t("org.noTopLead")}</option>
              {memberDrafts.map((m) => (
                <option key={m.coworker_id} value={m.coworker_id}>
                  {m.display_name} (@{m.coworker_id})
                </option>
              ))}
            </select>
          </label>

          {/* 2. Room Charter */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="hydra-workroom-org-charter"
                className="text-xs font-semibold text-fg"
              >
                {t("org.charterHeading")}
              </label>
              <span
                className={`text-[10px] font-mono ${
                  charterBytes > MAX_WORKROOM_CHARTER_BYTES ? "text-danger" : "text-fg-muted"
                }`}
              >
                {charterBytes}/{MAX_WORKROOM_CHARTER_BYTES}B
              </span>
            </div>
            <textarea
              id="hydra-workroom-org-charter"
              data-testid="org-modal-charter-input"
              rows={3}
              disabled={writesDisabled || submitting}
              value={charter}
              onChange={(e) => {
                setCharter(e.target.value);
                if (error) setError("");
              }}
              placeholder={t("org.charterPlaceholder")}
              className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs font-mono text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y disabled:opacity-50"
            />
            <div className="rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 text-[10.5px] text-fg-muted flex items-start gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-success shrink-0 mt-0.5" />
              <span>{t("org.authorityPrecedenceHint")}</span>
            </div>
          </section>

          {/* 3. Team Reporting & Mandates */}
          <section className="space-y-2">
            <div>
              <h3 className="text-xs font-semibold text-fg">
                {t("org.teamReportingHeading", { count: memberDrafts.length })}
              </h3>
              <p className="text-[10.5px] text-fg-muted mt-0.5">
                {t("org.teamReportingDesc")}
              </p>
            </div>

            <div className="rounded-xl border border-line bg-canvas divide-y divide-line-subtle">
              {memberDrafts.map((m) => {
                const isLead = Boolean(effectiveLeadId && m.coworker_id === effectiveLeadId);
                const token = getCoworkerColorToken(m.color, m.coworker_id);
                const allowedManagers = getAllowedReportsToCandidates(
                  m.coworker_id,
                  validationNodes,
                  effectiveLeadId
                );
                const mandateBytes = utf8ByteLength(m.room_mandate);

                return (
                  <div
                    key={m.coworker_id}
                    data-testid={`org-modal-member-${m.coworker_id}`}
                    className="p-3 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className={`h-6 w-6 rounded-md border flex items-center justify-center text-[10px] font-semibold shrink-0 ${token.avatar}`}
                        >
                          {m.avatar?.trim() || getCoworkerInitials(m.display_name, m.coworker_id)}
                        </div>
                        <span className="text-xs font-semibold text-fg truncate">
                          {m.display_name}
                        </span>
                        <span className="text-[10.5px] font-mono text-fg-muted truncate">
                          @{m.coworker_id}
                        </span>
                      </div>
                      {m.title && (
                        <span className="text-[10.5px] text-fg-muted truncate max-w-[180px]">
                          {m.title}
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary min-w-0">
                        <span className="shrink-0 text-fg-muted">{t("org.fieldRoleTag")}</span>
                        {isLead ? (
                          <span
                            data-testid={`org-modal-role-${m.coworker_id}`}
                            className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[10.5px] font-medium text-warning"
                          >
                            <Star className="h-2.5 w-2.5 fill-current" />
                            <span>{t("org.role.lead")}</span>
                          </span>
                        ) : (
                          <select
                            data-testid={`org-modal-role-${m.coworker_id}`}
                            aria-label={t("org.fieldRoleTagAria", { id: m.coworker_id })}
                            disabled={writesDisabled || submitting}
                            value={m.role_tag}
                            onChange={(e) =>
                              updateMemberRow(m.coworker_id, {
                                role_tag: e.target.value as WorkroomMemberRoleTag,
                              })
                            }
                            className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2 py-1 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
                          >
                            <option value="member">{t("org.role.member")}</option>
                            <option value="sub_lead">{t("org.role.subLead")}</option>
                            <option value="assistant">{t("org.role.assistant")}</option>
                          </select>
                        )}
                      </label>

                      <label className="flex items-center gap-1.5 text-[11px] text-fg-secondary min-w-0">
                        <span className="shrink-0 text-fg-muted">{t("org.fieldReportsTo")}</span>
                        {isLead ? (
                          <span className="text-[11px] font-mono text-fg-muted truncate">
                            {t("org.reportsToOwner")}
                          </span>
                        ) : (
                          <select
                            data-testid={`org-modal-reports-to-${m.coworker_id}`}
                            aria-label={t("org.fieldReportsToAria", { id: m.coworker_id })}
                            disabled={writesDisabled || submitting}
                            value={m.reports_to}
                            onChange={(e) =>
                              updateMemberRow(m.coworker_id, {
                                reports_to: e.target.value,
                              })
                            }
                            className="flex-1 min-w-0 rounded-lg border border-line bg-input px-2 py-1 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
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

                      <div className="sm:col-span-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10.5px] text-fg-muted">
                            {t("org.fieldRoomMandateLabel")}
                          </span>
                          <span
                            className={`text-[9.5px] font-mono ${
                              mandateBytes > MAX_ROOM_MANDATE_BYTES
                                ? "text-danger"
                                : "text-fg-faint"
                            }`}
                          >
                            {mandateBytes}/{MAX_ROOM_MANDATE_BYTES}B
                          </span>
                        </div>
                        <input
                          type="text"
                          data-testid={`org-modal-mandate-${m.coworker_id}`}
                          aria-label={t("org.fieldRoomMandateAria", { id: m.coworker_id })}
                          disabled={writesDisabled || submitting}
                          value={m.room_mandate}
                          onChange={(e) =>
                            updateMemberRow(m.coworker_id, {
                              room_mandate: e.target.value,
                            })
                          }
                          placeholder={t("org.fieldMandatePlaceholder")}
                          className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-50"
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
            <input
              type="checkbox"
              data-testid="org-notify-lead-checkbox"
              checked={notifyLeadDoubleCheck}
              disabled={writesDisabled || submitting || !effectiveLeadId}
              onChange={(e) => setNotifyLeadDoubleCheck(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-line-strong accent-accent shrink-0"
            />
            <span>{t("org.notifyLeadDoubleCheckLabel")}</span>
          </label>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              data-testid="org-modal-save-btn"
              disabled={writesDisabled || submitting}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t("org.saveBtn")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
