import React from "react";
import { Check, Cpu, Globe, KeyRound, Loader2, Pencil, Trash2 } from "lucide-react";
import type { ClaudeProviderProfileView } from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";

export function renderClaudeProfileCard(opts: {
  t: TranslateFn;
  profile: ClaudeProviderProfileView;
  isRO: boolean;
  busyKey: string | null;
  confirmDeleteId: string | null;
  onActivate: (profile: ClaudeProviderProfileView) => void;
  onEdit: (profile: ClaudeProviderProfileView) => void;
  onToggleDeleteConfirm: (profileId: string | null) => void;
  onConfirmDelete: (profile: ClaudeProviderProfileView) => void;
}) {
  const {
    t,
    profile,
    isRO,
    busyKey,
    confirmDeleteId,
    onActivate,
    onEdit,
    onToggleDeleteConfirm,
    onConfirmDelete,
  } = opts;

  const isBuiltIn = Boolean(profile.built_in || profile.id === "official");
  const isActivating = busyKey === `activate:${profile.id}`;
  const isDeleting = busyKey === `delete:${profile.id}`;
  const isConfirmingDelete = confirmDeleteId === profile.id;

  return (
    <div
      key={profile.id}
      data-testid={`claude-profile-card-${profile.id}`}
      className={`rounded-xl border p-3.5 space-y-2 transition min-w-0 ${
        profile.active
          ? "border-success-line bg-success-subtle/20"
          : "border-line bg-surface-subtle"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="text-xs font-semibold text-fg break-words">{profile.name}</span>
            {isBuiltIn && (
              <span
                data-testid={`claude-profile-builtin-${profile.id}`}
                className="rounded border border-line bg-hover px-1.5 py-0.25 text-[10px] font-medium text-fg-secondary shrink-0"
              >
                {t("accounts.claudeProviders.builtInBadge")}
              </span>
            )}
            {profile.active && (
              <span
                data-testid={`claude-profile-active-${profile.id}`}
                className="inline-flex items-center gap-1 rounded border border-success-line bg-success-subtle px-1.5 py-0.25 text-[10px] font-semibold text-success shrink-0"
              >
                <Check className="h-2.5 w-2.5 shrink-0" />
                <span>{t("accounts.claudeProviders.activeBadge")}</span>
              </span>
            )}
          </div>

          {isBuiltIn ? (
            <p className="text-[11px] text-fg-muted leading-snug">
              {t("accounts.claudeProviders.officialDesc")}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-fg-secondary min-w-0">
              {profile.base_url && (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] break-all min-w-0">
                  <Globe className="h-3 w-3 text-fg-muted shrink-0" />
                  <span>{profile.base_url}</span>
                </span>
              )}
              {profile.has_token && (
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-fg-muted shrink-0">
                  <KeyRound className="h-3 w-3 shrink-0" />
                  <span>{t("accounts.claudeProviders.tokenLabel")}</span>
                  <code
                    data-testid={`claude-profile-mask-${profile.id}`}
                    className="rounded bg-canvas border border-line-subtle px-1 py-0.25 text-fg"
                  >
                    {profile.token_masked || "••••"}
                  </code>
                </span>
              )}
            </div>
          )}

          {!isBuiltIn && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="rounded border border-line-subtle bg-canvas px-1.5 py-0.25 font-mono text-[10px] text-fg-muted">
                {profile.auth_mode === "api_key"
                  ? t("accounts.claudeProviders.authModeApiKey")
                  : t("accounts.claudeProviders.authModeAuthToken")}
              </span>
              {profile.model && (
                <span className="inline-flex items-center gap-1 rounded border border-line-subtle bg-canvas px-1.5 py-0.25 font-mono text-[10px] text-fg-secondary">
                  <Cpu className="h-2.5 w-2.5 shrink-0 text-fg-muted" />
                  <span>
                    {t("accounts.claudeProviders.modelBadge", {
                      model: profile.model,
                    })}
                  </span>
                </span>
              )}
              {profile.disable_nonessential_traffic && (
                <span className="rounded border border-line-subtle bg-canvas px-1.5 py-0.25 text-[10px] text-fg-muted">
                  {t("accounts.claudeProviders.nonEssentialOffBadge")}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Row Actions */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {!profile.active && (
            <button
              type="button"
              data-testid={`claude-profile-use-${profile.id}`}
              disabled={isRO || busyKey !== null}
              onClick={() => onActivate(profile)}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
            >
              {isActivating && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{t("accounts.claudeProviders.useBtn")}</span>
            </button>
          )}

          {!isBuiltIn && (
            <>
              <button
                type="button"
                data-testid={`claude-profile-edit-${profile.id}`}
                disabled={isRO || busyKey !== null}
                onClick={() => onEdit(profile)}
                className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
              >
                <Pencil className="h-3 w-3 shrink-0" />
                <span>{t("accounts.claudeProviders.editBtn")}</span>
              </button>

              <button
                type="button"
                data-testid={`claude-profile-delete-${profile.id}`}
                disabled={isRO || busyKey !== null}
                onClick={() => onToggleDeleteConfirm(isConfirmingDelete ? null : profile.id)}
                className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-danger-line/60 bg-danger-subtle/50 hover:bg-danger-subtle disabled:opacity-40 text-[11px] font-medium text-danger transition"
              >
                <Trash2 className="h-3 w-3 shrink-0" />
                <span>{t("accounts.claudeProviders.deleteBtn")}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Inline Delete Confirmation */}
      {isConfirmingDelete && !isBuiltIn && (
        <div
          role="alertdialog"
          data-testid={`claude-profile-delete-confirm-${profile.id}`}
          className="rounded-lg border border-danger-line bg-danger-subtle/70 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
        >
          <span className="text-danger leading-snug">
            {t("accounts.claudeProviders.deleteConfirmDesc", {
              name: profile.name,
            })}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isDeleting}
              onClick={() => onToggleDeleteConfirm(null)}
              className="h-6.5 px-2.5 rounded-md border border-line bg-surface hover:bg-hover text-[11px] font-medium text-fg-secondary transition"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              data-testid={`claude-profile-delete-confirm-btn-${profile.id}`}
              disabled={isRO || isDeleting}
              onClick={() => onConfirmDelete(profile)}
              className="h-6.5 px-2.5 inline-flex items-center gap-1 rounded-md bg-danger-solid hover:opacity-90 disabled:opacity-40 text-[11px] font-semibold text-white transition"
            >
              {isDeleting && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>{t("accounts.claudeProviders.deleteConfirmBtn")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
