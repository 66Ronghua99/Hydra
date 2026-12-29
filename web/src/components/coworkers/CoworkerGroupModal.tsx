import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Info,
  Loader2,
  Users,
  X,
} from "lucide-react";
import {
  ActionCreateCoworkerGroup,
  ActionUpdateCoworkerGroup,
  type CoworkerGroup,
  type CoworkerGroupMemberSpec,
  type CoworkerSummary,
  type CreateCoworkerGroupRequest,
  type CreateCoworkerGroupResponse,
  type HydraClient,
  type UpdateCoworkerGroupRequest,
  type UpdateCoworkerGroupResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import { renderGroupMemberEditor } from "./CoworkerGroupMemberEditor.js";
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

          {renderGroupMemberEditor({
            t,
            coworkers,
            members,
            effectiveLeadId,
            orgNodesForValidation,
            writesDisabled,
            submitting,
            onToggleMember: toggleMember,
            onToggleMemberAccess: toggleMemberAccess,
            onMoveMember: moveMember,
            onRemoveMember: (coworkerId) =>
              setMembers((prev) =>
                prev
                  .filter((item) => item.coworker_id !== coworkerId)
                  .map((item) =>
                    item.default_reports_to === coworkerId
                      ? { ...item, default_reports_to: "" }
                      : item
                  )
              ),
            onUpdateMemberOrgField: updateMemberOrgField,
          })}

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
