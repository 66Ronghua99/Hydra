import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  Info,
  Loader2,
  ShieldAlert,
  Star,
  Users,
  X,
} from "lucide-react";
import {
  ActionCreateCoworkerGroup,
  ActionUpdateCoworkerGroup,
  type CoworkerGroup,
  type CoworkerGroupMemberSpec,
  type WorkroomMemberRoleTag,
  type CoworkerSummary,
  type CreateCoworkerGroupRequest,
  type CreateCoworkerGroupResponse,
  type HydraClient,
  type UpdateCoworkerGroupRequest,
  type UpdateCoworkerGroupResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import {
  coworkerCompositeKey,
  dispatchSignedCoworkerAction,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import {
  MAX_GROUP_CHARTER_BYTES,
  MAX_GROUP_DESC_BYTES,
  MAX_GROUP_NAME_RUNES,
  MAX_MEMBERS_PER_GROUP,
  runeLength,
  utf8ByteLength,
  validateCoworkerGroupDraft,
} from "./workGroupHelpers.js";
import {
  MAX_ROOM_MANDATE_BYTES,
  getAllowedReportsToCandidates,
  normalizeOrgRoleTag,
  reconcileOrgDraftOnLeadChange,
  validateOrgHierarchy,
} from "./workroomOrgHelpers.js";
import { useTranslation } from "../../i18n/index.js";

export interface CoworkerGroupModalProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworkers: ReadonlyArray<CoworkerSummary>;
  group?: CoworkerGroup | null;
  writesDisabled?: boolean;
  onClose: () => void;
  onSaved: (group: CoworkerGroup) => void;
  onRequestUnlock: () => void;
}

export function CoworkerGroupModal({
  client,
  vault,
  machineId,
  coworkers,
  group = null,
  writesDisabled = false,
  onClose,
  onSaved,
  onRequestUnlock,
}: CoworkerGroupModalProps) {
  const { t } = useTranslation();
  const isEdit = Boolean(group);

  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [members, setMembers] = useState<CoworkerGroupMemberSpec[]>(() =>
    (group?.members ?? []).map((m) => {
      const isLead = Boolean(group?.default_lead_id && m.coworker_id === group.default_lead_id);
      return {
        coworker_id: m.coworker_id,
        scope_root: m.scope_root || undefined,
        default_access: m.default_access === "rw" ? "rw" : "ro",
        role_tag: normalizeOrgRoleTag(m.role_tag, isLead),
        default_reports_to: isLead ? "" : (m.default_reports_to ?? ""),
        default_mandate: m.default_mandate ?? "",
      };
    })
  );
  const [defaultLeadId, setDefaultLeadId] = useState(group?.default_lead_id ?? "");
  const [defaultCharter, setDefaultCharter] = useState(group?.default_charter ?? "");
  const [charterOpen, setCharterOpen] = useState(Boolean(group?.default_charter?.trim()));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveLeadId = useMemo(() => {
    if (!defaultLeadId) return "";
    return members.some((m) => m.coworker_id === defaultLeadId) ? defaultLeadId : "";
  }, [defaultLeadId, members]);

  const toggleMember = (c: CoworkerSummary) => {
    setError("");
    setMembers((prev) => {
      const exactIdx = prev.findIndex(
        (m) =>
          m.coworker_id === c.id &&
          normalizeDirPath(m.scope_root ?? "") === normalizeDirPath(c.scope_root)
      );
      if (exactIdx >= 0) {
        const removedId = c.id;
        return prev
          .filter((_, i) => i !== exactIdx)
          .map((item) =>
            item.default_reports_to === removedId
              ? { ...item, default_reports_to: "" }
              : item
          );
      }
      // Replace any same-id member from another scope (unique coworker_id per group)
      const withoutSameId = prev.filter((m) => m.coworker_id !== c.id);
      if (withoutSameId.length >= MAX_MEMBERS_PER_GROUP) {
        setError(t("groups.errMembersTooMany", { max: MAX_MEMBERS_PER_GROUP }));
        return prev;
      }
      return [
        ...withoutSameId,
        {
          coworker_id: c.id,
          scope_root: c.scope_root || undefined,
          default_access: "ro",
          role_tag: "member",
          default_reports_to: "",
          default_mandate: "",
        },
      ];
    });
  };

  const toggleMemberAccess = (coworkerId: string) => {
    setMembers((prev) =>
      prev.map((m) =>
        m.coworker_id === coworkerId
          ? { ...m, default_access: m.default_access === "rw" ? "ro" : "rw" }
          : m
      )
    );
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    setMembers((prev) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      if (!item) return prev;
      copy.splice(nextIndex, 0, item);
      return copy;
    });
  };

  const updateMemberOrgField = (
    coworkerId: string,
    patch: Partial<Pick<CoworkerGroupMemberSpec, "role_tag" | "default_reports_to" | "default_mandate">>
  ) => {
    setError("");
    setMembers((prev) =>
      prev.map((m) => (m.coworker_id === coworkerId ? { ...m, ...patch } : m))
    );
  };

  const handleDefaultLeadChange = (nextLeadId: string) => {
    setError("");
    const prevLeadId = effectiveLeadId;
    setDefaultLeadId(nextLeadId);
    setMembers((prev) => {
      const normalized = prev.map((m) => ({
        ...m,
        role_tag: normalizeOrgRoleTag(m.role_tag, m.coworker_id === prevLeadId),
        reports_to: m.default_reports_to ?? "",
      }));
      const reconciled = reconcileOrgDraftOnLeadChange(normalized, prevLeadId, nextLeadId);
      return reconciled.map(({ reports_to, ...rest }) => ({
        ...rest,
        default_reports_to: reports_to,
      }));
    });
  };

  const orgNodesForValidation = useMemo(
    () =>
      members.map((m) => {
        const isLead = Boolean(effectiveLeadId && m.coworker_id === effectiveLeadId);
        return {
          coworker_id: m.coworker_id,
          role_tag: normalizeOrgRoleTag(m.role_tag, isLead),
          reports_to: isLead ? "" : (m.default_reports_to ?? ""),
          mandate: m.default_mandate ?? "",
        };
      }),
    [members, effectiveLeadId]
  );

  const handleSubmit = async () => {
    if (writesDisabled || submitting) return;
    const normalizedMembers: CoworkerGroupMemberSpec[] = members.map((m) => {
      const isLead = Boolean(effectiveLeadId && m.coworker_id === effectiveLeadId);
      const roleTag = normalizeOrgRoleTag(m.role_tag, isLead);
      const reportsTo = isLead ? "" : (m.default_reports_to ?? "").trim();
      const mandate = (m.default_mandate ?? "").trim();
      return {
        coworker_id: m.coworker_id,
        scope_root: m.scope_root || undefined,
        default_access: m.default_access === "rw" ? "rw" : "ro",
        role_tag: roleTag,
        ...(reportsTo ? { default_reports_to: reportsTo } : {}),
        ...(mandate ? { default_mandate: mandate } : {}),
      };
    });
    const validationErr = validateCoworkerGroupDraft({
      name,
      description,
      defaultCharter,
      defaultLeadId: effectiveLeadId,
      members: normalizedMembers,
    });
    if (validationErr) {
      const msgMap: Record<typeof validationErr, string> = {
        name_required: t("groups.errNameRequired"),
        name_control_chars: t("groups.errNameControlChars"),
        name_too_long: t("groups.errNameTooLong", { max: MAX_GROUP_NAME_RUNES }),
        desc_too_long: t("groups.errDescTooLong", { max: MAX_GROUP_DESC_BYTES }),
        charter_too_long: t("groups.errCharterTooLong"),
        members_empty: t("groups.errMembersEmpty"),
        members_too_many: t("groups.errMembersTooMany", { max: MAX_MEMBERS_PER_GROUP }),
        members_duplicate_id: t("groups.errDuplicateMemberId"),
        lead_not_in_members: t("groups.errLeadNotInMembers"),
      };
      setError(msgMap[validationErr]);
      return;
    }

    const orgErr = validateOrgHierarchy(orgNodesForValidation, effectiveLeadId, defaultCharter);
    if (orgErr) {
      const errText =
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
      setError(errText);
      return;
    }

    setSubmitting(true);
    setError("");

    try {
      if (isEdit && group) {
        const payload: UpdateCoworkerGroupRequest = {
          group_id: group.id,
          name: name.trim(),
          description: description.trim(),
          default_lead_id: effectiveLeadId,
          default_charter: defaultCharter,
          members: normalizedMembers,
        };
        const res = await dispatchSignedCoworkerAction<UpdateCoworkerGroupResponse>({
          client,
          vault,
          machineId,
          action: ActionUpdateCoworkerGroup,
          payload,
          onRequestUnlock,
        });
        if (!mountedRef.current) return;
        if (res.locked) return;
        if (!res.ok) {
          setError(res.error ?? t("groups.errSave"));
          return;
        }
        if (res.payload?.group) {
          onSaved(res.payload.group);
        }
        onClose();
        return;
      }

      const payload: CreateCoworkerGroupRequest = {
        name: name.trim(),
        description: description.trim() || undefined,
        default_lead_id: effectiveLeadId || undefined,
        default_charter: defaultCharter.trim() || undefined,
        members: normalizedMembers,
      };
      const res = await dispatchSignedCoworkerAction<CreateCoworkerGroupResponse>({
        client,
        vault,
        machineId,
        action: ActionCreateCoworkerGroup,
        payload,
        onRequestUnlock,
      });
      if (!mountedRef.current) return;
      if (res.locked) return;
      if (!res.ok) {
        setError(res.error ?? t("groups.errCreate"));
        return;
      }
      if (res.payload?.group) {
        onSaved(res.payload.group);
      }
      onClose();
    } catch (e) {
      if (!mountedRef.current) return;
      setError(
        e instanceof Error
          ? e.message
          : isEdit
            ? t("groups.errSave")
            : t("groups.errCreate")
      );
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const nameRunes = runeLength(name.trim());
  const descBytes = utf8ByteLength(description);
  const charterBytes = utf8ByteLength(defaultCharter);

  return (
    <div
      data-testid="coworker-group-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? t("groups.modalEditTitle") : t("groups.modalCreateTitle")}
        data-testid="coworker-group-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[90vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Users className="h-4 w-4 text-accent-text shrink-0" />
            <h2 className="text-sm font-semibold text-fg truncate">
              {isEdit ? t("groups.modalEditTitle") : t("groups.modalCreateTitle")}
            </h2>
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
          {error && (
            <div
              role="alert"
              data-testid="group-modal-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{error}</span>
            </div>
          )}

          {/* Group Name & Description */}
          <div className="space-y-3">
            <label className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("groups.fieldName")}
                </span>
                <span
                  className={`text-[10px] font-mono ${
                    nameRunes > MAX_GROUP_NAME_RUNES ? "text-danger" : "text-fg-muted"
                  }`}
                >
                  {nameRunes}/{MAX_GROUP_NAME_RUNES}
                </span>
              </div>
              <input
                type="text"
                data-testid="group-modal-name-input"
                value={name}
                disabled={writesDisabled || submitting}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError("");
                }}
                placeholder={t("groups.fieldNamePlaceholder")}
                className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-50"
              />
            </label>

            <label className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-fg-secondary">
                  {t("groups.fieldDesc")}
                </span>
                <span
                  className={`text-[10px] font-mono ${
                    descBytes > MAX_GROUP_DESC_BYTES ? "text-danger" : "text-fg-muted"
                  }`}
                >
                  {descBytes}/{MAX_GROUP_DESC_BYTES}B
                </span>
              </div>
              <input
                type="text"
                data-testid="group-modal-desc-input"
                value={description}
                disabled={writesDisabled || submitting}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t("groups.fieldDescPlaceholder")}
                className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-50"
              />
            </label>
          </div>

          {/* Selected Members Order & Access */}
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
                            onClick={() => toggleMemberAccess(m.coworker_id)}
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
                            onClick={() => moveMember(idx, -1)}
                            aria-label={t("groups.moveUpAria", { id: m.coworker_id })}
                            className="h-6 w-6 inline-flex items-center justify-center rounded border border-line bg-surface hover:bg-hover disabled:opacity-35 text-fg-secondary"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            data-testid={`group-member-down-${m.coworker_id}`}
                            disabled={idx === members.length - 1 || writesDisabled || submitting}
                            onClick={() => moveMember(idx, 1)}
                            aria-label={t("groups.moveDownAria", { id: m.coworker_id })}
                            className="h-6 w-6 inline-flex items-center justify-center rounded border border-line bg-surface hover:bg-hover disabled:opacity-35 text-fg-secondary"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={writesDisabled || submitting}
                            onClick={() =>
                              setMembers((prev) =>
                                prev
                                  .filter((item) => item.coworker_id !== m.coworker_id)
                                  .map((item) =>
                                    item.default_reports_to === m.coworker_id
                                      ? { ...item, default_reports_to: "" }
                                      : item
                                  )
                              )
                            }
                            aria-label={t("groups.removeMemberAria", { id: m.coworker_id })}
                            className="h-6 w-6 inline-flex items-center justify-center rounded border border-transparent hover:border-danger-line hover:bg-danger-subtle text-fg-muted hover:text-danger"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>

                      {/* Phase B: Default Role Tag, Reports To & Room Mandate */}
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
                                updateMemberOrgField(m.coworker_id, {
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
                                updateMemberOrgField(m.coworker_id, {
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
                            data-testid={`group-member-mandate-${m.coworker_id}`}
                            aria-label={t("org.fieldDefaultMandateAria", { id: m.coworker_id })}
                            disabled={writesDisabled || submitting}
                            value={m.default_mandate ?? ""}
                            onChange={(e) =>
                              updateMemberOrgField(m.coworker_id, {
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

          {/* Available Coworkers Picker */}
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
                      onClick={() => toggleMember(c)}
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
                            <span className="text-xs font-medium text-fg truncate">
                              {c.name}
                            </span>
                            {selected && (
                              <Check className="h-3 w-3 text-accent-text shrink-0" />
                            )}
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

          {/* Default Lead Select */}
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("groups.fieldDefaultLead")}
            </span>
            <select
              data-testid="group-modal-lead-select"
              disabled={writesDisabled || submitting || members.length === 0}
              value={effectiveLeadId}
              onChange={(e) => handleDefaultLeadChange(e.target.value)}
              className="rounded-lg border border-line bg-input px-3 py-2 text-xs text-fg focus:outline-none focus:border-accent-line disabled:opacity-50"
            >
              <option value="">{t("groups.noDefaultLead")}</option>
              {members.map((m) => {
                const live = coworkers.find((c) => c.id === m.coworker_id);
                return (
                  <option key={m.coworker_id} value={m.coworker_id}>
                    {live ? `${live.name} (@${m.coworker_id})` : `@${m.coworker_id}`}
                  </option>
                );
              })}
            </select>
          </label>

          {/* Collapsible Optional Default Charter */}
          <section className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2">
            <button
              type="button"
              data-testid="group-modal-charter-toggle"
              aria-expanded={charterOpen}
              onClick={() => setCharterOpen((o) => !o)}
              className="w-full flex items-center justify-between gap-2 text-xs font-medium text-fg-secondary hover:text-fg"
            >
              <span className="inline-flex items-center gap-1.5">
                {charterOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>{t("groups.fieldCharter")}</span>
              </span>
              <span
                className={`text-[10px] font-mono ${
                  charterBytes > MAX_GROUP_CHARTER_BYTES ? "text-danger" : "text-fg-muted"
                }`}
              >
                {charterBytes}/{MAX_GROUP_CHARTER_BYTES}B
              </span>
            </button>
            {charterOpen && (
              <textarea
                data-testid="group-modal-charter-input"
                rows={4}
                disabled={writesDisabled || submitting}
                value={defaultCharter}
                onChange={(e) => setDefaultCharter(e.target.value)}
                placeholder={t("groups.fieldCharterPlaceholder")}
                className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs font-mono text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y disabled:opacity-50"
              />
            )}
          </section>

          {/* Linked rooms propagation notice when editing */}
          {isEdit && (group?.linked_room_count ?? 0) > 0 && (
            <div
              data-testid="group-modal-linked-notice"
              className="rounded-xl border border-info-line bg-info-subtle/40 px-3 py-2 text-[11px] text-info flex items-start gap-2"
            >
              <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>
                {t("groups.editLinkedRoomsNotice", {
                  count: group?.linked_room_count ?? 0,
                })}
              </span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="group-modal-submit-btn"
            disabled={writesDisabled || submitting}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{isEdit ? t("groups.saveBtn") : t("groups.createBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
