import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Info, Loader2, Shield } from "lucide-react";
import {
  ActionDeleteCLIAccount,
  ActionRefreshCLIAccount,
  ActionSwitchCLIAccount,
  ActionUpdateCLIAccount,
  EventCLIAccountUpdated,
  type CLIAccountCLI,
  type CLIAccountCLIStatus,
  type CLIAccountSummary,
  type CLIAccountUpdatedEvent,
  type HydraClient,
  type ListCLIAccountsResponse,
  type ListClaudeProfilesResponse,
  type MachineAPIKeyItem,
  type MachineInfo,
  type WriteSigner,
} from "@hydra/protocol";
import { isUnsupportedAccountsError } from "./AccountQuotaBadges.js";
import {
  renderOAuthAccountCard,
  renderOAuthCLITabsHeader,
  renderOAuthEmptyAccountsState,
  type OAuthLoginTarget,
} from "./AccountCardRenderer.js";
import {
  renderAccountsFooter,
  renderAccountsNoMachineState,
  renderAccountsSubHeader,
  renderAccountsSubtabBar,
  renderMobileOAuthActions,
  type AccountsSubTab,
} from "./AccountsHeaderBars.js";
import {
  cliDisplayName,
  mergeRefreshedAccounts,
  normalizeListAccountsResponse,
} from "./accountsHelpers.js";
import { ClaudeProvidersPanel } from "./ClaudeProvidersPanel.js";
import { HeadlessLoginModal } from "./HeadlessLoginModal.js";
import { OfficialAPIKeysPanel } from "./OfficialAPIKeysPanel.js";
import { useTranslation } from "../../i18n/index.js";

export type { AccountsSubTab } from "./AccountsHeaderBars.js";

export interface AccountsSettingsSectionProps {
  client: HydraClient;
  vault: WriteSigner;
  machine: MachineInfo | null;
  onRequestUnlock: () => void;
  initialData?: ListCLIAccountsResponse | null;
  initialSubtab?: AccountsSubTab;
  onSubTabChange?: (tab: AccountsSubTab) => void;
  initialAPIKeys?: MachineAPIKeyItem[] | null;
  initialClaudeProfiles?: ListClaudeProfilesResponse | null;
  compactMobileHeader?: boolean;
}

export function AccountsSettingsSection({
  client,
  vault,
  machine,
  onRequestUnlock,
  initialData = null,
  initialSubtab = "oauth",
  onSubTabChange,
  initialAPIKeys = null,
  initialClaudeProfiles = null,
  compactMobileHeader = false,
}: AccountsSettingsSectionProps) {
  const { t, locale } = useTranslation();
  const [subTab, setSubTab] = useState<AccountsSubTab>(initialSubtab);
  useEffect(() => {
    setSubTab(initialSubtab);
  }, [initialSubtab]);
  const selectSubTab = useCallback(
    (next: AccountsSubTab) => {
      setSubTab(next);
      onSubTabChange?.(next);
    },
    [onSubTabChange]
  );
  const [data, setData] = useState<ListCLIAccountsResponse | null>(() =>
    normalizeListAccountsResponse(initialData)
  );
  const [selectedCLI, setSelectedCLI] = useState<CLIAccountCLI>(
    () => normalizeListAccountsResponse(initialData)?.clis[0]?.cli ?? "codex"
  );
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [loginTarget, setLoginTarget] = useState<OAuthLoginTarget | null>(null);

  const reqSeqRef = useRef(0);
  const initialDataRef = useRef(normalizeListAccountsResponse(initialData));
  const mountedRef = useRef(true);

  const machineId = machine?.machine_id ?? null;
  const machineOnline = Boolean(machine?.online);
  const isRO = machine?.mode === "readonly";

  const machineIdRef = useRef<string | null>(machineId);
  machineIdRef.current = machineId;

  const isCurrentMachine = useCallback(
    (targetMachineId: string) => mountedRef.current && machineIdRef.current === targetMachineId,
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  const loadAccounts = useCallback(async () => {
    if (!machineId || !machineOnline) return;
    const targetMachineId = machineId;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const resp = await client.listCLIAccounts(targetMachineId, {});
      if (seq !== reqSeqRef.current || !isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        if (isUnsupportedAccountsError(resp.error)) {
          setUnsupported(true);
          setData(null);
          return;
        }
        setErr(resp.error.message);
        return;
      }
      if (resp.payload) {
        const loaded = normalizeListAccountsResponse(resp.payload);
        if (!loaded) return;
        setUnsupported(false);
        setData(loaded);
        if (loaded.clis.length > 0) {
          setSelectedCLI((prev) =>
            loaded.clis.some((c) => c.cli === prev) ? prev : loaded.clis[0].cli
          );
        }
      }
    } catch (e) {
      if (seq !== reqSeqRef.current || !isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errLoad"));
    } finally {
      if (seq === reqSeqRef.current && isCurrentMachine(targetMachineId)) {
        setLoading(false);
      }
    }
  }, [client, isCurrentMachine, machineId, machineOnline, t]);

  useEffect(() => {
    reqSeqRef.current += 1;
    setRenamingId(null);
    setConfirmDeleteId(null);
    setLoginTarget(null);
    setBusyKey(null);
    setNotice("");
    setErr("");
    if (!machineId || !machineOnline) {
      setLoading(false);
      if (!machineId) {
        setData(null);
        setUnsupported(false);
      }
      return () => {
        reqSeqRef.current += 1;
      };
    }
    if (initialDataRef.current) {
      const preset = initialDataRef.current;
      initialDataRef.current = null;
      setData(preset);
      if (preset.clis.length > 0) {
        setSelectedCLI(preset.clis[0].cli);
      }
      return () => {
        reqSeqRef.current += 1;
      };
    }
    setData(null);
    setUnsupported(false);
    void loadAccounts();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [machineId, machineOnline, loadAccounts]);

  useEffect(() => {
    if (!machineId || !machineOnline) return;
    return client.subscribeEvent((frame) => {
      if (frame.type !== "event" || frame.action !== EventCLIAccountUpdated) return;
      const payload = frame.payload as CLIAccountUpdatedEvent | undefined;
      if (!payload || payload.machine_id !== machineId) return;
      const nextAccounts = Array.isArray(payload.accounts) ? payload.accounts : [];
      setData((prev) => {
        if (!prev) return prev;
        const exists = prev.clis.some((c) => c.cli === payload.cli);
        if (!exists) return prev;
        return {
          ...prev,
          clis: prev.clis.map((c) =>
            c.cli === payload.cli
              ? {
                  ...c,
                  active_account_id: payload.active_account_id,
                  accounts: nextAccounts,
                }
              : c
          ),
        };
      });
    });
  }, [client, machineId, machineOnline]);

  const activeCLIStatus: CLIAccountCLIStatus | null = useMemo(() => {
    if (!data || data.clis.length === 0) return null;
    return data.clis.find((c) => c.cli === selectedCLI) ?? data.clis[0] ?? null;
  }, [data, selectedCLI]);

  const ensureWriteReady = (): boolean => {
    if (!machine || !machine.online) return false;
    if (isRO) {
      setErr(t("accounts.section.errReadOnly"));
      return false;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    return true;
  };

  const handleSwitch = async (cli: CLIAccountCLI, accountId: string) => {
    if (!ensureWriteReady() || !machineId) return;
    const targetMachineId = machineId;
    setBusyKey(`switch:${accountId}`);
    setErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionSwitchCLIAccount, {
        cli,
        account_id: accountId,
      });
      if (!isCurrentMachine(targetMachineId)) return;
      const resp = await client.switchCLIAccount(targetMachineId, env);
      if (!isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      if (resp.payload) {
        const switched = resp.payload.account;
        setData((prev) =>
          prev
            ? {
                ...prev,
                clis: prev.clis.map((c) =>
                  c.cli === cli
                    ? {
                        ...c,
                        active_account_id: switched.account_id,
                        accounts: c.accounts.map((a) =>
                          a.account_id === switched.account_id
                            ? { ...switched, active: true }
                            : { ...a, active: false }
                        ),
                      }
                    : c
                ),
              }
            : prev
        );
        if (resp.payload.deferred_until_idle) {
          setNotice(resp.payload.notice || t("accounts.section.noticeDeferred"));
        } else {
          setNotice(
            resp.payload.notice ||
              t("accounts.section.noticeSwitched", {
                cli: cliDisplayName(cli),
                account: switched.label || switched.email || switched.account_id,
              })
          );
        }
      }
    } catch (e) {
      if (!isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errSwitch"));
    } finally {
      if (isCurrentMachine(targetMachineId)) {
        setBusyKey(null);
      }
    }
  };

  const handleRefresh = async (cli: CLIAccountCLI, accountId?: string) => {
    if (!ensureWriteReady() || !machineId) return;
    const targetMachineId = machineId;
    setBusyKey(accountId ? `refresh:${accountId}` : `refresh-all:${cli}`);
    setErr("");
    setNotice("");
    try {
      const payload = accountId ? { cli, account_id: accountId } : { cli };
      const env = await vault.signWriteEnvelope(targetMachineId, ActionRefreshCLIAccount, payload);
      if (!isCurrentMachine(targetMachineId)) return;
      const resp = await client.refreshCLIAccount(targetMachineId, env);
      if (!isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      if (resp.payload) {
        const updatedAccounts = Array.isArray(resp.payload.accounts) ? resp.payload.accounts : [];
        setData((prev) =>
          prev
            ? {
                ...prev,
                clis: prev.clis.map((c) =>
                  c.cli === cli
                    ? {
                        ...c,
                        accounts: mergeRefreshedAccounts(c.accounts, updatedAccounts, accountId),
                      }
                    : c
                ),
              }
            : prev
        );
        setNotice(
          accountId
            ? t("accounts.section.noticeRefreshedOne")
            : t("accounts.section.noticeRefreshedMany", {
                count: updatedAccounts.length,
                cli: cliDisplayName(cli),
              })
        );
      }
    } catch (e) {
      if (!isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errRefresh"));
    } finally {
      if (isCurrentMachine(targetMachineId)) {
        setBusyKey(null);
      }
    }
  };

  const handleToggleKeepalive = async (cli: CLIAccountCLI, acc: CLIAccountSummary) => {
    if (!ensureWriteReady() || !machineId) return;
    const targetMachineId = machineId;
    setBusyKey(`keepalive:${acc.account_id}`);
    setErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionUpdateCLIAccount, {
        cli,
        account_id: acc.account_id,
        keepalive_enabled: !acc.keepalive_enabled,
      });
      if (!isCurrentMachine(targetMachineId)) return;
      const resp = await client.updateCLIAccount(targetMachineId, env);
      if (!isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      if (resp.payload?.account) {
        const updated = resp.payload.account;
        setData((prev) =>
          prev
            ? {
                ...prev,
                clis: prev.clis.map((c) =>
                  c.cli === cli
                    ? {
                        ...c,
                        accounts: c.accounts.map((a) =>
                          a.account_id === updated.account_id ? updated : a
                        ),
                      }
                    : c
                ),
              }
            : prev
        );
      }
    } catch (e) {
      if (!isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errKeepalive"));
    } finally {
      if (isCurrentMachine(targetMachineId)) {
        setBusyKey(null);
      }
    }
  };

  const handleSaveRename = async (cli: CLIAccountCLI, accountId: string) => {
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setErr(t("accounts.section.errEmptyLabel"));
      return;
    }
    if (!ensureWriteReady() || !machineId) return;
    const targetMachineId = machineId;
    setBusyKey(`rename:${accountId}`);
    setErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionUpdateCLIAccount, {
        cli,
        account_id: accountId,
        label: trimmed,
      });
      if (!isCurrentMachine(targetMachineId)) return;
      const resp = await client.updateCLIAccount(targetMachineId, env);
      if (!isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      if (resp.payload?.account) {
        const updated = resp.payload.account;
        setData((prev) =>
          prev
            ? {
                ...prev,
                clis: prev.clis.map((c) =>
                  c.cli === cli
                    ? {
                        ...c,
                        accounts: c.accounts.map((a) =>
                          a.account_id === updated.account_id ? updated : a
                        ),
                      }
                    : c
                ),
              }
            : prev
        );
        setRenamingId(null);
        setRenameValue("");
        setNotice(t("accounts.section.noticeRenamed"));
      }
    } catch (e) {
      if (!isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errRename"));
    } finally {
      if (isCurrentMachine(targetMachineId)) {
        setBusyKey(null);
      }
    }
  };

  const handleDelete = async (cli: CLIAccountCLI, acc: CLIAccountSummary, isActive: boolean) => {
    if (!ensureWriteReady() || !machineId) return;
    const targetMachineId = machineId;
    setBusyKey(`delete:${acc.account_id}`);
    setErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionDeleteCLIAccount, {
        cli,
        account_id: acc.account_id,
        force: isActive ? true : undefined,
      });
      if (!isCurrentMachine(targetMachineId)) return;
      const resp = await client.deleteCLIAccount(targetMachineId, env);
      if (!isCurrentMachine(targetMachineId)) return;
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
        return;
      }
      setConfirmDeleteId(null);
      setData((prev) =>
        prev
          ? {
              ...prev,
              clis: prev.clis.map((c) =>
                c.cli === cli
                  ? {
                      ...c,
                      active_account_id:
                        c.active_account_id === acc.account_id
                          ? undefined
                          : c.active_account_id,
                      accounts: c.accounts.filter((a) => a.account_id !== acc.account_id),
                    }
                  : c
              ),
            }
          : prev
      );
      setNotice(
        t("accounts.section.noticeDeleted", {
          account: acc.label || acc.email || acc.account_id,
        })
      );
    } catch (e) {
      if (!isCurrentMachine(targetMachineId)) return;
      setErr(e instanceof Error ? e.message : t("accounts.section.errDelete"));
    } finally {
      if (isCurrentMachine(targetMachineId)) {
        setBusyKey(null);
      }
    }
  };

  if (!machine) {
    return renderAccountsNoMachineState(t);
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="accounts-settings-section">
      {!compactMobileHeader &&
        renderAccountsSubHeader({
          t,
          machine,
          subTab,
          data,
          activeCLIStatus,
          isRO,
          busyKey,
          loading,
          onRefreshAll: (cli) => void handleRefresh(cli),
          onStartLogin: setLoginTarget,
        })}

      {renderAccountsSubtabBar({
        t,
        subTab,
        compactMobileHeader,
        onSelectSubTab: selectSubTab,
      })}

      {/* Scrollable Body */}
      <div
        data-testid="accounts-settings-body"
        className={`flex-1 min-h-0 overflow-y-auto space-y-4 ${
          compactMobileHeader ? "px-3 py-3" : "px-5 py-4"
        }`}
      >
        {subTab === "api_keys" ? (
          <OfficialAPIKeysPanel
            client={client}
            vault={vault}
            machine={machine}
            onRequestUnlock={onRequestUnlock}
            initialKeys={initialAPIKeys}
          />
        ) : subTab === "claude_providers" ? (
          <ClaudeProvidersPanel
            client={client}
            vault={vault}
            machine={machine}
            onRequestUnlock={onRequestUnlock}
            initialData={initialClaudeProfiles}
          />
        ) : (
          <>
            {compactMobileHeader &&
              machine.online &&
              data?.enabled &&
              activeCLIStatus?.supported &&
              renderMobileOAuthActions({
                t,
                data,
                activeCLIStatus,
                isRO,
                busyKey,
                loading,
                onRefreshAll: (cli) => void handleRefresh(cli),
                onStartLogin: setLoginTarget,
              })}

            {isRO && machine.online && (
              <div className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 text-xs text-warning flex items-center gap-2">
                <Shield className="h-3.5 w-3.5 shrink-0" />
                <span>{t("accounts.section.roBanner")}</span>
              </div>
            )}

            {err && (
              <div
                role="alert"
                className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger break-words"
              >
                {err}
              </div>
            )}

            {notice && (
              <div
                role="status"
                className="rounded-xl border border-info-line bg-info-subtle px-3.5 py-2.5 text-xs text-info flex items-center gap-2"
              >
                <Info className="h-3.5 w-3.5 shrink-0" />
                <span>{notice}</span>
              </div>
            )}

            {!machine.online ? (
              <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted">
                {t("accounts.section.offlinePromptPrefix")}
                <strong>{machine.name}</strong>
                {t("accounts.section.offlinePromptSuffix")}
              </div>
            ) : unsupported ? (
              <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-1.5">
                <div className="text-xs font-semibold text-fg">
                  {t("accounts.section.unsupportedTitle")}
                </div>
                <p className="text-[11.5px] text-fg-muted max-w-md mx-auto">
                  {t("accounts.section.unsupportedPrefix")}
                  <code className="font-mono">agent-server</code>
                  {t("accounts.section.unsupportedMid1")}
                  <code className="font-mono">list_cli_accounts</code>
                  {t("accounts.section.unsupportedMid2")}
                  <strong>{machine.name}</strong>
                  {t("accounts.section.unsupportedSuffix")}
                </p>
              </div>
            ) : !data ? (
              <div className="rounded-xl border border-line-subtle bg-surface-subtle p-6 text-center text-xs text-fg-muted flex items-center justify-center gap-2">
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{loading ? t("accounts.section.loading") : t("accounts.section.noData")}</span>
              </div>
            ) : !data.enabled ? (
              <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-1.5">
                <div className="text-xs font-semibold text-fg">
                  {t("accounts.section.disabledTitle")}
                </div>
                <p className="text-[11.5px] text-fg-muted max-w-md mx-auto">
                  {t("accounts.section.disabledPrefix")}
                  <code className="font-mono">~/.hydra/config.yaml</code>
                  {t("accounts.section.disabledMid")}
                  <strong>{machine.name}</strong>
                  {t("accounts.section.disabledSuffix")}
                </p>
              </div>
            ) : (
              <>
                {renderOAuthCLITabsHeader({
                  t,
                  locale,
                  data,
                  activeCLIStatus,
                  onSelectCLI: (cli) => {
                    setSelectedCLI(cli);
                    setRenamingId(null);
                    setConfirmDeleteId(null);
                    setNotice("");
                    setErr("");
                  },
                })}

                {activeCLIStatus && !activeCLIStatus.supported ? (
                  <div className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center text-xs text-fg-muted">
                    {t("accounts.section.cliUnsupported", {
                      cli: cliDisplayName(activeCLIStatus.cli),
                    })}
                  </div>
                ) : activeCLIStatus && activeCLIStatus.accounts.length === 0 ? (
                  renderOAuthEmptyAccountsState({
                    t,
                    machine,
                    data,
                    activeCLIStatus,
                    isRO,
                    onStartLogin: setLoginTarget,
                  })
                ) : (
                  <div className="space-y-2.5">
                    {(activeCLIStatus?.accounts ?? []).map((acc) =>
                      renderOAuthAccountCard({
                        t,
                        locale,
                        acc,
                        cli: activeCLIStatus!.cli,
                        activeAccountId: activeCLIStatus?.active_account_id,
                        allowRemoteLogin: data.allow_remote_login,
                        isRO,
                        busyKey,
                        renamingId,
                        renameValue,
                        confirmDeleteId,
                        onRenameValueChange: setRenameValue,
                        onStartRename: (target) => {
                          setRenamingId(target.account_id);
                          setRenameValue(target.label || "");
                        },
                        onSaveRename: (cli, accountId) => void handleSaveRename(cli, accountId),
                        onCancelRename: () => {
                          setRenamingId(null);
                          setRenameValue("");
                        },
                        onSwitch: (cli, accountId) => void handleSwitch(cli, accountId),
                        onRefresh: (cli, accountId) => void handleRefresh(cli, accountId),
                        onRelogin: setLoginTarget,
                        onToggleKeepalive: (cli, target) => void handleToggleKeepalive(cli, target),
                        onRequestDelete: setConfirmDeleteId,
                        onCancelDelete: () => setConfirmDeleteId(null),
                        onConfirmDelete: (cli, target, isActive) =>
                          void handleDelete(cli, target, isActive),
                      })
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {renderAccountsFooter({
        t,
        machine,
        subTab,
        isRO,
        loading,
        compactMobileHeader,
        onReload: () => void loadAccounts(),
      })}

      {loginTarget && machineId && (
        <HeadlessLoginModal
          client={client}
          vault={vault}
          machineId={machineId}
          cli={loginTarget.cli}
          accountId={loginTarget.accountId}
          initialLabel={loginTarget.initialLabel ?? ""}
          activateOnSuccess={loginTarget.activateOnSuccess}
          readonly={isRO}
          onRequestUnlock={onRequestUnlock}
          onCompleted={() => {
            void loadAccounts();
          }}
          onClose={() => setLoginTarget(null)}
        />
      )}
    </div>
  );
}
