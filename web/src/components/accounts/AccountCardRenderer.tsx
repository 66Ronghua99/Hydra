import React from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import type {
  CLIAccountCLI,
  CLIAccountCLIStatus,
  CLIAccountSummary,
  ListCLIAccountsResponse,
  MachineInfo,
} from "@hydra/protocol";
import {
  AccountQuotaBadges,
  AccountStatusBadge,
  AccountTierChip,
  storageBackendLabel,
} from "./AccountQuotaBadges.js";
import { cliDisplayName, formatRelativeOrDate } from "./accountsHelpers.js";
import type { Locale, TranslateFn } from "../../i18n/index.js";

export interface OAuthLoginTarget {
  cli: CLIAccountCLI;
  accountId?: string;
  initialLabel?: string;
  activateOnSuccess: boolean;
}

export function renderOAuthCLITabsHeader(opts: {
  t: TranslateFn;
  locale: Locale;
  data: ListCLIAccountsResponse;
  activeCLIStatus: CLIAccountCLIStatus | null;
  onSelectCLI: (cli: CLIAccountCLI) => void;
}) {
  const { t, locale, data, activeCLIStatus, onSelectCLI } = opts;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label={t("accounts.section.providersAria")}
          className="inline-flex items-center gap-1 rounded-lg border border-line-subtle bg-surface-subtle p-1"
        >
          {data.clis.map((cliEntry) => {
            const active = activeCLIStatus?.cli === cliEntry.cli;
            return (
              <button
                key={cliEntry.cli}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectCLI(cliEntry.cli)}
                className={`h-7 inline-flex items-center gap-1.5 rounded-md px-3 text-xs font-medium transition ${
                  active
                    ? "bg-active text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg-secondary"
                }`}
              >
                <span>{cliDisplayName(cliEntry.cli)}</span>
                <span className="rounded bg-surface px-1.5 py-0.2 text-[10px] font-mono text-fg-muted">
                  {cliEntry.accounts.length}
                </span>
              </button>
            );
          })}
        </div>

        {activeCLIStatus && (
          <div className="flex items-center gap-2 text-[11px] text-fg-muted">
            <span className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle px-2 py-0.5 font-medium text-fg-secondary">
              {t("accounts.section.storageLabel", {
                backend: storageBackendLabel(activeCLIStatus.storage_backend, locale),
              })}
            </span>
            {data.keepalive_interval_sec > 0 && (
              <span className="hidden sm:inline-flex items-center gap-1 text-[10.5px] text-fg-muted">
                <Clock className="h-3 w-3" />
                {t("accounts.section.keepaliveEvery", {
                  minutes: Math.round(data.keepalive_interval_sec / 60),
                })}
              </span>
            )}
          </div>
        )}
      </div>

      {activeCLIStatus?.warning && (
        <div
          role="alert"
          className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 text-xs text-warning flex items-start gap-2"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{activeCLIStatus.warning}</span>
        </div>
      )}
    </>
  );
}

export function renderOAuthEmptyAccountsState(opts: {
  t: TranslateFn;
  machine: MachineInfo;
  data: ListCLIAccountsResponse;
  activeCLIStatus: CLIAccountCLIStatus;
  isRO: boolean;
  onStartLogin: (target: OAuthLoginTarget) => void;
}) {
  const { t, machine, data, activeCLIStatus, isRO, onStartLogin } = opts;
  return (
    <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-2.5">
      <div className="text-xs font-semibold text-fg">
        {t("accounts.section.noAccountsSaved", {
          cli: cliDisplayName(activeCLIStatus.cli),
        })}
      </div>
      <p className="text-[11.5px] text-fg-muted max-w-sm mx-auto">
        {t("accounts.section.noAccountsDesc", { name: machine.name })}
      </p>
      {data.allow_remote_login && (
        <button
          type="button"
          disabled={isRO}
          onClick={() =>
            onStartLogin({
              cli: activeCLIStatus.cli,
              activateOnSuccess: activeCLIStatus.accounts.length === 0,
            })
          }
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-semibold text-accent-fg transition"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>
            {t("accounts.section.addCliAccount", {
              cli: cliDisplayName(activeCLIStatus.cli),
            })}
          </span>
        </button>
      )}
    </div>
  );
}

export function renderOAuthAccountCard(opts: {
  t: TranslateFn;
  locale: Locale;
  acc: CLIAccountSummary;
  cli: CLIAccountCLI;
  activeAccountId?: string;
  allowRemoteLogin: boolean;
  isRO: boolean;
  busyKey: string | null;
  renamingId: string | null;
  renameValue: string;
  confirmDeleteId: string | null;
  onRenameValueChange: (val: string) => void;
  onStartRename: (acc: CLIAccountSummary) => void;
  onSaveRename: (cli: CLIAccountCLI, accountId: string) => void;
  onCancelRename: () => void;
  onSwitch: (cli: CLIAccountCLI, accountId: string) => void;
  onRefresh: (cli: CLIAccountCLI, accountId: string) => void;
  onRelogin: (target: OAuthLoginTarget) => void;
  onToggleKeepalive: (cli: CLIAccountCLI, acc: CLIAccountSummary) => void;
  onRequestDelete: (accountId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (cli: CLIAccountCLI, acc: CLIAccountSummary, isActive: boolean) => void;
}) {
  const {
    t,
    locale,
    acc,
    cli,
    activeAccountId,
    allowRemoteLogin,
    isRO,
    busyKey,
    renamingId,
    renameValue,
    confirmDeleteId,
    onRenameValueChange,
    onStartRename,
    onSaveRename,
    onCancelRename,
    onSwitch,
    onRefresh,
    onRelogin,
    onToggleKeepalive,
    onRequestDelete,
    onCancelDelete,
    onConfirmDelete,
  } = opts;

  const isActive = acc.active || acc.account_id === activeAccountId;
  const isRenaming = renamingId === acc.account_id;
  const isConfirmingDelete = confirmDeleteId === acc.account_id;
  const needsRelogin = acc.status === "expired" || acc.status === "error";
  const rowBusy = busyKey !== null;

  return (
    <div
      key={acc.account_id}
      data-testid={`account-card-${acc.account_id}`}
      className={`rounded-xl border p-3.5 space-y-2.5 transition ${
        isActive ? "border-accent-line bg-accent-subtle/40" : "border-line-subtle bg-surface-subtle"
      }`}
    >
      {/* Top row: identity + status + primary actions */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {isRenaming ? (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  aria-label={t("accounts.section.labelAria")}
                  value={renameValue}
                  onChange={(e) => onRenameValueChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onSaveRename(cli, acc.account_id);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      onCancelRename();
                    }
                  }}
                  className="rounded-md bg-input border border-line-strong px-2 py-0.5 text-xs text-fg focus:outline-none"
                />
                <button
                  type="button"
                  disabled={rowBusy}
                  onClick={() => onSaveRename(cli, acc.account_id)}
                  aria-label={t("accounts.section.saveLabelAria")}
                  className="h-6 px-2 inline-flex items-center rounded-md bg-accent text-accent-fg text-[11px] font-medium disabled:opacity-40"
                >
                  <Check className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={onCancelRename}
                  aria-label={t("accounts.section.cancelRenameAria")}
                  className="h-6 px-1.5 inline-flex items-center rounded-md border border-line text-fg-muted hover:text-fg text-[11px]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ) : (
              <span className="text-xs font-semibold text-fg truncate max-w-full">
                {acc.label || acc.email || acc.account_id}
              </span>
            )}

            {isActive && (
              <span className="inline-flex items-center gap-1 rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-semibold text-success">
                <CheckCircle2 className="h-2.5 w-2.5" />
                <span>{t("common.active")}</span>
              </span>
            )}
            <AccountTierChip tier={acc.tier} />
            <AccountStatusBadge status={acc.status} message={acc.status_message} />
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-fg-muted">
            {acc.email && <span className="font-mono truncate max-w-full">{acc.email}</span>}
            {acc.auth_method && (
              <span className="text-[10.5px] text-fg-faint">{acc.auth_method}</span>
            )}
            {acc.last_refreshed_at ? (
              <span className="text-[10.5px] text-fg-faint">
                {t("accounts.section.refreshedAt", {
                  time: formatRelativeOrDate(acc.last_refreshed_at, locale),
                })}
              </span>
            ) : acc.last_checked_at ? (
              <span className="text-[10.5px] text-fg-faint">
                {t("accounts.section.checkedAt", {
                  time: formatRelativeOrDate(acc.last_checked_at, locale),
                })}
              </span>
            ) : null}
          </div>

          {acc.status_message && (
            <p className="text-[11px] text-danger break-words">{acc.status_message}</p>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
          {!isActive && (
            <button
              type="button"
              disabled={isRO || rowBusy}
              title={isRO ? t("accounts.section.roTitle") : t("accounts.section.switchTitle")}
              onClick={() => onSwitch(cli, acc.account_id)}
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
            >
              {busyKey === `switch:${acc.account_id}` && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>{t("accounts.section.use")}</span>
            </button>
          )}

          <button
            type="button"
            disabled={isRO || rowBusy}
            title={isRO ? t("accounts.section.roTitle") : t("accounts.section.refreshTitle")}
            onClick={() => onRefresh(cli, acc.account_id)}
            className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] text-fg-secondary hover:text-fg transition"
          >
            <RefreshCw
              className={`h-3 w-3 ${busyKey === `refresh:${acc.account_id}` ? "animate-spin" : ""}`}
            />
            <span>{t("common.refresh")}</span>
          </button>

          {allowRemoteLogin && (
            <button
              type="button"
              disabled={isRO || rowBusy}
              title={isRO ? t("accounts.section.roTitle") : t("accounts.section.reauthTitle")}
              onClick={() =>
                onRelogin({
                  cli,
                  accountId: acc.account_id,
                  initialLabel: acc.label,
                  activateOnSuccess: isActive,
                })
              }
              className={`h-7 px-2 inline-flex items-center gap-1 rounded-lg border disabled:opacity-40 text-[11px] font-medium transition ${
                needsRelogin
                  ? "border-warning-line bg-warning-subtle text-warning hover:opacity-90"
                  : "border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <KeyRound className="h-3 w-3" />
              <span>{t("accounts.section.relogin")}</span>
            </button>
          )}

          {!isRenaming && (
            <button
              type="button"
              disabled={isRO || rowBusy}
              title={isRO ? t("accounts.section.roTitle") : t("accounts.section.renameTitle")}
              aria-label={t("accounts.section.renameAria", {
                name: acc.label || acc.account_id,
              })}
              onClick={() => onStartRename(acc)}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-fg-muted hover:text-fg transition"
            >
              <Pencil className="h-3 w-3" />
            </button>
          )}

          {!isConfirmingDelete && (
            <button
              type="button"
              disabled={isRO || rowBusy}
              title={isRO ? t("accounts.section.roTitle") : t("accounts.section.deleteTitle")}
              aria-label={t("accounts.section.deleteAria", {
                name: acc.label || acc.account_id,
              })}
              onClick={() => onRequestDelete(acc.account_id)}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 text-danger transition"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Quota section */}
      {acc.quota && (
        <div className="pt-1 border-t border-line-subtle/70">
          <AccountQuotaBadges quota={acc.quota} />
        </div>
      )}

      {/* Keep-Alive toggle row */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-subtle/70">
        <label className="inline-flex items-center gap-2 text-[11px] text-fg-secondary cursor-pointer select-none">
          <input
            type="checkbox"
            checked={acc.keepalive_enabled}
            disabled={isRO || rowBusy}
            onChange={() => onToggleKeepalive(cli, acc)}
            className="h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent disabled:opacity-40"
          />
          <span>{t("accounts.section.backgroundKeepalive")}</span>
        </label>
        <span className="text-[10.5px] font-mono text-fg-faint">{acc.storage_format}</span>
      </div>

      {/* Inline delete confirmation */}
      {isConfirmingDelete && (
        <div className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-danger">
          <span>
            {isActive
              ? t("accounts.section.deleteActiveConfirm")
              : t("accounts.section.deleteConfirm")}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={rowBusy}
              onClick={onCancelDelete}
              className="rounded-md border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={rowBusy}
              onClick={() => onConfirmDelete(cli, acc, isActive)}
              className="inline-flex items-center gap-1 rounded-md bg-danger-solid px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-40"
            >
              {busyKey === `delete:${acc.account_id}` && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              <span>{t("accounts.section.confirmDelete")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
