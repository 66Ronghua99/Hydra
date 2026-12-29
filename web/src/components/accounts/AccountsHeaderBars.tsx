import React from "react";
import { KeyRound, Plus, RefreshCw, Server } from "lucide-react";
import type {
  CLIAccountCLI,
  CLIAccountCLIStatus,
  ListCLIAccountsResponse,
  MachineInfo,
} from "@hydra/protocol";
import { cliDisplayName } from "./accountsHelpers.js";
import type { OAuthLoginTarget } from "./AccountCardRenderer.js";
import type { TranslateFn } from "../../i18n/index.js";

export type AccountsSubTab = "oauth" | "api_keys" | "claude_providers";

export function renderAccountsNoMachineState(t: TranslateFn) {
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-8 flex items-center justify-center">
        <div className="max-w-sm text-center space-y-2 rounded-xl border border-dashed border-line bg-surface-subtle p-6">
          <Server className="h-6 w-6 text-fg-muted mx-auto" />
          <div className="text-xs font-semibold text-fg">{t("accounts.section.noMachineTitle")}</div>
          <p className="text-[11.5px] text-fg-muted leading-relaxed">
            {t("accounts.section.noMachineDesc")}
          </p>
        </div>
      </div>
    </div>
  );
}

export function renderAccountsSubHeader(opts: {
  t: TranslateFn;
  machine: MachineInfo;
  subTab: AccountsSubTab;
  data: ListCLIAccountsResponse | null;
  activeCLIStatus: CLIAccountCLIStatus | null;
  isRO: boolean;
  busyKey: string | null;
  loading: boolean;
  onRefreshAll: (cli: CLIAccountCLI) => void;
  onStartLogin: (target: OAuthLoginTarget) => void;
}) {
  const {
    t,
    machine,
    subTab,
    data,
    activeCLIStatus,
    isRO,
    busyKey,
    loading,
    onRefreshAll,
    onStartLogin,
  } = opts;

  return (
    <div className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 border-b border-line-subtle px-5 py-3 bg-surface-subtle">
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          className={`h-2 w-2 rounded-full shrink-0 ${
            machine.online ? "bg-success-solid" : "bg-fg-faint"
          }`}
        />
        <KeyRound className="h-3.5 w-3.5 text-accent-text shrink-0" />
        <div className="min-w-0">
          <h3 className="text-xs font-semibold tracking-tight text-fg truncate">
            {t("accounts.section.heading", { name: machine.name })}
          </h3>
          <p className="text-[11px] text-fg-muted truncate">
            {t("accounts.section.subtitle", { name: machine.name })}
          </p>
        </div>
      </div>

      {subTab === "oauth" && machine.online && data?.enabled && activeCLIStatus?.supported && (
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={isRO || busyKey !== null || loading}
            title={
              isRO
                ? t("accounts.section.roRefreshTitle")
                : t("accounts.section.refreshAllTitle", {
                    cli: cliDisplayName(activeCLIStatus.cli),
                  })
            }
            onClick={() => onRefreshAll(activeCLIStatus.cli)}
            className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface text-[11px] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw
              className={`h-3 w-3 ${
                busyKey === `refresh-all:${activeCLIStatus.cli}` ? "animate-spin" : ""
              }`}
            />
            <span>{t("accounts.section.refreshAll")}</span>
          </button>

          {data.allow_remote_login && (
            <button
              type="button"
              disabled={isRO || busyKey !== null}
              title={
                isRO
                  ? t("accounts.section.roAddTitle")
                  : t("accounts.section.addAccountTitle", {
                      cli: cliDisplayName(activeCLIStatus.cli),
                    })
              }
              onClick={() =>
                onStartLogin({
                  cli: activeCLIStatus.cli,
                  activateOnSuccess: activeCLIStatus.accounts.length === 0,
                })
              }
              className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("accounts.section.addAccount")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function renderAccountsSubtabBar(opts: {
  t: TranslateFn;
  subTab: AccountsSubTab;
  compactMobileHeader: boolean;
  onSelectSubTab: (tab: AccountsSubTab) => void;
}) {
  const { t, subTab, compactMobileHeader, onSelectSubTab } = opts;
  return (
    <div
      className={`shrink-0 border-b border-line-subtle bg-surface ${
        compactMobileHeader ? "px-3 py-1.5 overflow-x-auto no-scrollbar" : "px-5 py-2"
      }`}
    >
      <div
        role="tablist"
        aria-label={t("accounts.subtabs.aria")}
        className={`inline-flex items-center gap-1 rounded-lg border border-line-subtle bg-surface-subtle p-1 ${
          compactMobileHeader ? "flex-nowrap whitespace-nowrap" : "flex-wrap max-w-full"
        }`}
      >
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "oauth"}
          data-testid="accounts-tab-oauth"
          onClick={() => onSelectSubTab("oauth")}
          className={`px-3 py-1 rounded-md text-xs font-medium transition ${
            subTab === "oauth"
              ? "bg-surface text-fg shadow-xs"
              : "text-fg-muted hover:text-fg-secondary"
          }`}
        >
          {t("accounts.subtabs.oauth")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "api_keys"}
          data-testid="accounts-tab-api-keys"
          onClick={() => onSelectSubTab("api_keys")}
          className={`px-3 py-1 rounded-md text-xs font-medium transition ${
            subTab === "api_keys"
              ? "bg-surface text-fg shadow-xs"
              : "text-fg-muted hover:text-fg-secondary"
          }`}
        >
          {t("accounts.subtabs.apiKeys")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "claude_providers"}
          data-testid="accounts-tab-claude-providers"
          onClick={() => onSelectSubTab("claude_providers")}
          className={`px-3 py-1 rounded-md text-xs font-medium transition ${
            subTab === "claude_providers"
              ? "bg-surface text-fg shadow-xs"
              : "text-fg-muted hover:text-fg-secondary"
          }`}
        >
          {t("accounts.subtabs.claudeProviders")}
        </button>
      </div>
    </div>
  );
}

export function renderMobileOAuthActions(opts: {
  t: TranslateFn;
  data: ListCLIAccountsResponse;
  activeCLIStatus: CLIAccountCLIStatus;
  isRO: boolean;
  busyKey: string | null;
  loading: boolean;
  onRefreshAll: (cli: CLIAccountCLI) => void;
  onStartLogin: (target: OAuthLoginTarget) => void;
}) {
  const { t, data, activeCLIStatus, isRO, busyKey, loading, onRefreshAll, onStartLogin } = opts;
  return (
    <div
      data-testid="mobile-accounts-oauth-actions"
      className="flex items-center justify-end gap-1.5"
    >
      <button
        type="button"
        data-testid="mobile-accounts-refresh-all-btn"
        disabled={isRO || busyKey !== null || loading}
        title={
          isRO
            ? t("accounts.section.roRefreshTitle")
            : t("accounts.section.refreshAllTitle", {
                cli: cliDisplayName(activeCLIStatus.cli),
              })
        }
        onClick={() => onRefreshAll(activeCLIStatus.cli)}
        className="h-7 px-2.5 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface text-[11px] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
      >
        <RefreshCw
          className={`h-3 w-3 shrink-0 ${
            busyKey === `refresh-all:${activeCLIStatus.cli}` ? "animate-spin" : ""
          }`}
        />
        <span>{t("accounts.section.refreshAll")}</span>
      </button>

      {data.allow_remote_login && (
        <button
          type="button"
          data-testid="mobile-accounts-add-btn"
          disabled={isRO || busyKey !== null}
          title={
            isRO
              ? t("accounts.section.roAddTitle")
              : t("accounts.section.addAccountTitle", {
                  cli: cliDisplayName(activeCLIStatus.cli),
                })
          }
          onClick={() =>
            onStartLogin({
              cli: activeCLIStatus.cli,
              activateOnSuccess: activeCLIStatus.accounts.length === 0,
            })
          }
          className="h-7 px-2.5 whitespace-nowrap shrink-0 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          <span>{t("accounts.section.addAccount")}</span>
        </button>
      )}
    </div>
  );
}

export function renderAccountsFooter(opts: {
  t: TranslateFn;
  machine: MachineInfo;
  subTab: AccountsSubTab;
  isRO: boolean;
  loading: boolean;
  compactMobileHeader: boolean;
  onReload: () => void;
}) {
  const { t, machine, subTab, isRO, loading, compactMobileHeader, onReload } = opts;
  return (
    <div
      className={`shrink-0 flex items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle text-[11px] text-fg-muted ${
        compactMobileHeader ? "px-3 py-2" : "px-5 py-2.5"
      }`}
    >
      <span className="min-w-0 leading-snug">
        {isRO ? t("accounts.section.footerRO") : t("accounts.section.footerControl")}
      </span>
      {subTab === "oauth" && machine.online && (
        <button
          type="button"
          disabled={loading}
          onClick={onReload}
          className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40"
        >
          <RefreshCw className={`h-3 w-3 shrink-0 ${loading ? "animate-spin" : ""}`} />
          <span>{t("accounts.section.reload")}</span>
        </button>
      )}
    </div>
  );
}
