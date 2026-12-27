import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  Trash2,
} from "lucide-react";
import {
  ActionDeleteMachineAPIKey,
  ActionListMachineAPIKeys,
  ActionSetMachineAPIKey,
  type HydraClient,
  type ListMachineAPIKeysResponse,
  type MachineAPIKeyItem,
  type MachineInfo,
  type SetMachineAPIKeyResponse,
  type DeleteMachineAPIKeyResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { AgentBadge } from "../AgentBadge.js";
import { useTranslation } from "../../i18n/index.js";

export const API_KEY_MIN_BYTES = 8;
export const API_KEY_MAX_BYTES = 512;

export function isUnsupportedAPIKeysError(code?: string, message?: string): boolean {
  if (code === "ERR_NOT_SUPPORTED") return true;
  if (code === "ERR_BAD_REQUEST") {
    return /unknown action|not supported|unsupported/i.test(message ?? "");
  }
  return false;
}

export function validateAPIKeyDraft(
  raw: string
): "empty" | "too_short" | "too_long" | "control_chars" | null {
  const trimmed = raw.trim();
  if (!trimmed) return "empty";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "control_chars";
  const byteLen =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(trimmed).length
      : trimmed.length;
  if (byteLen < API_KEY_MIN_BYTES) return "too_short";
  if (byteLen > API_KEY_MAX_BYTES) return "too_long";
  return null;
}

export interface OfficialAPIKeysPanelProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo;
  onRequestUnlock: () => void;
  initialKeys?: MachineAPIKeyItem[] | null;
}

export function OfficialAPIKeysPanel({
  client,
  vault,
  machine,
  onRequestUnlock,
  initialKeys = null,
}: OfficialAPIKeysPanelProps) {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<MachineAPIKeyItem[] | null>(
    () => (initialKeys ? [...initialKeys] : null)
  );
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [actionErr, setActionErr] = useState("");
  const [notice, setNotice] = useState("");
  const [busyEnvKey, setBusyEnvKey] = useState<string | null>(null);

  // Write-only inline editor state (cleared immediately on submit, cancel, machine change, unmount)
  const [editingEnvKey, setEditingEnvKey] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [confirmClearEnvKey, setConfirmClearEnvKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeMachineIdRef = useRef(machine.machine_id);
  activeMachineIdRef.current = machine.machine_id;
  const loadSeqRef = useRef(0);

  const isRO = machine.mode === "readonly";

  const clearSecretEditor = useCallback(() => {
    setDraftValue("");
    setEditingEnvKey(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setDraftValue("");
    };
  }, []);

  // Reset all state & wipe any typed secret immediately on machine switch
  useEffect(() => {
    loadSeqRef.current += 1;
    setDraftValue("");
    setEditingEnvKey(null);
    setConfirmClearEnvKey(null);
    setActionErr("");
    setNotice("");
    setBusyEnvKey(null);
    setLoadErr("");
    setUnsupported(false);
    if (!initialKeys) {
      setKeys(null);
    }
  }, [machine.machine_id, initialKeys]);

  const loadKeys = useCallback(async () => {
    if (!machine.online || !machine.machine_id) return;
    const targetMachineId = machine.machine_id;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadErr("");
    setUnsupported(false);
    try {
      const resp = await client.rpc<ListMachineAPIKeysResponse>(
        targetMachineId,
        ActionListMachineAPIKeys,
        {}
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId || loadSeqRef.current !== seq) {
        return;
      }
      if (resp.error) {
        if (isUnsupportedAPIKeysError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
          setKeys(null);
        } else {
          setLoadErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      const nextKeys = Array.isArray(resp.payload?.keys) ? resp.payload!.keys : [];
      setKeys(nextKeys);
    } catch (e) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId || loadSeqRef.current !== seq) {
        return;
      }
      setLoadErr(e instanceof Error ? e.message : t("accounts.apiKeys.errLoad"));
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [client, machine.machine_id, machine.online, t]);

  useEffect(() => {
    if (initialKeys !== null) return;
    if (!machine.online) return;
    void loadKeys();
  }, [initialKeys, machine.online, machine.machine_id, loadKeys]);

  const ensureWriteReady = (): boolean => {
    if (!machine.online || isRO) return false;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    return true;
  };

  const applyUpdatedItem = (updated: MachineAPIKeyItem) => {
    setKeys((prev) => {
      if (!prev) return [updated];
      const idx = prev.findIndex((item) => item.env_key === updated.env_key);
      if (idx === -1) return [...prev, updated];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  };

  const handleSaveKey = async (item: MachineAPIKeyItem) => {
    if (!ensureWriteReady()) return;
    const validationErr = validateAPIKeyDraft(draftValue);
    if (validationErr) {
      const errKey =
        validationErr === "too_short"
          ? "accounts.apiKeys.errTooShort"
          : validationErr === "too_long"
            ? "accounts.apiKeys.errTooLong"
            : validationErr === "control_chars"
              ? "accounts.apiKeys.errControlChars"
              : "accounts.apiKeys.errEmpty";
      setActionErr(t(errKey));
      return;
    }

    const targetMachineId = machine.machine_id;
    const secretToSubmit = draftValue.trim();
    // Immediately wipe secret from React state before async IPC completes
    setDraftValue("");
    setBusyEnvKey(item.env_key);
    setActionErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionSetMachineAPIKey, {
        env_key: item.env_key,
        value: secretToSubmit,
      });
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      const resp = await client.rpc<SetMachineAPIKeyResponse>(
        targetMachineId,
        ActionSetMachineAPIKey,
        env
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      if (resp.error) {
        if (isUnsupportedAPIKeysError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
        } else {
          setActionErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      if (resp.payload?.item) {
        applyUpdatedItem(resp.payload.item);
        setNotice(
          t("accounts.apiKeys.noticeSaved", {
            provider: resp.payload.item.display_name || item.display_name,
            mask: resp.payload.item.masked_hint || "••••",
          })
        );
      }
      setEditingEnvKey(null);
    } catch (e) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(e instanceof Error ? e.message : t("accounts.apiKeys.errSave"));
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId) {
        setBusyEnvKey(null);
      }
    }
  };

  const handleClearKey = async (item: MachineAPIKeyItem) => {
    if (!ensureWriteReady()) return;
    const targetMachineId = machine.machine_id;
    setBusyEnvKey(item.env_key);
    setActionErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(targetMachineId, ActionDeleteMachineAPIKey, {
        env_key: item.env_key,
      });
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      const resp = await client.rpc<DeleteMachineAPIKeyResponse>(
        targetMachineId,
        ActionDeleteMachineAPIKey,
        env
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      if (resp.error) {
        if (isUnsupportedAPIKeysError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
        } else {
          setActionErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      setConfirmClearEnvKey(null);
      if (resp.payload?.item) {
        applyUpdatedItem(resp.payload.item);
        setNotice(
          resp.payload.item.source === "host_env"
            ? t("accounts.apiKeys.noticeClearedFallbackHost", {
                provider: item.display_name,
              })
            : t("accounts.apiKeys.noticeCleared", {
                provider: item.display_name,
              })
        );
      }
    } catch (e) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(e instanceof Error ? e.message : t("accounts.apiKeys.errClear"));
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId) {
        setBusyEnvKey(null);
      }
    }
  };

  if (!machine.online) {
    return (
      <div
        data-testid="api-keys-offline-card"
        className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted"
      >
        {t("accounts.apiKeys.offlineHint", { name: machine.name })}
      </div>
    );
  }

  if (unsupported) {
    return (
      <div
        data-testid="api-keys-legacy-unsupported"
        className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-1.5"
      >
        <div className="text-xs font-semibold text-fg">
          {t("accounts.apiKeys.unsupportedTitle")}
        </div>
        <p className="text-[11.5px] text-fg-muted max-w-md mx-auto">
          {t("accounts.apiKeys.unsupportedDesc", { name: machine.name })}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="official-api-keys-panel" className="space-y-3.5">
      {/* Write-Only Local Vault Security Notice */}
      <div
        data-testid="api-keys-security-banner"
        className="rounded-xl border border-info-line/70 bg-info-subtle/35 px-3.5 py-2.5 flex items-start justify-between gap-3"
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <Lock className="h-3.5 w-3.5 text-info shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-semibold text-fg">
              {t("accounts.apiKeys.securityTitle")}
            </div>
            <p className="text-[11px] text-fg-secondary leading-relaxed">
              {t("accounts.apiKeys.securityDesc", { name: machine.name })}
            </p>
          </div>
        </div>
        <button
          type="button"
          data-testid="api-keys-refresh-btn"
          disabled={loading || busyEnvKey !== null}
          onClick={() => void loadKeys()}
          title={t("common.refresh")}
          className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface text-[11px] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          <span className="hidden sm:inline">{t("common.refresh")}</span>
        </button>
      </div>

      {isRO && (
        <div
          data-testid="api-keys-readonly-banner"
          className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 text-xs text-warning flex items-center gap-2"
        >
          <Shield className="h-3.5 w-3.5 shrink-0" />
          <span>{t("accounts.apiKeys.roBanner")}</span>
        </div>
      )}

      {(loadErr || actionErr) && (
        <div
          role="alert"
          data-testid="api-keys-error-banner"
          className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger flex items-start gap-2 break-words"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0">{actionErr || loadErr}</span>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="api-keys-notice-banner"
          className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {loading && !keys ? (
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-6 text-center text-xs text-fg-muted flex items-center justify-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{t("accounts.apiKeys.loading")}</span>
        </div>
      ) : keys && keys.length > 0 ? (
        <div className="space-y-2.5">
          {keys.map((item) => {
            const isEditing = editingEnvKey === item.env_key;
            const isConfirmingClear = confirmClearEnvKey === item.env_key;
            const isBusy = busyEnvKey === item.env_key;
            const statusTone =
              item.source === "hydra_secret"
                ? {
                    cls: "border-success-line bg-success-subtle text-success",
                    label: t("accounts.apiKeys.sourceHydra"),
                  }
                : item.source === "host_env"
                  ? {
                      cls: "border-info-line bg-info-subtle text-info",
                      label: t("accounts.apiKeys.sourceHostEnv"),
                    }
                  : {
                      cls: "border-line bg-elevated text-fg-muted",
                      label: t("accounts.apiKeys.sourceUnset"),
                    };

            return (
              <div
                key={item.env_key}
                data-testid={`api-key-row-${item.env_key}`}
                className="rounded-xl border border-line bg-canvas p-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <KeyRound className="h-3.5 w-3.5 text-accent-text shrink-0" />
                      <span className="text-xs font-semibold text-fg">
                        {item.display_name}
                      </span>
                      <code className="rounded border border-line-subtle bg-surface px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                        {item.env_key}
                      </code>
                      <span
                        data-testid={`api-key-status-${item.env_key}`}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusTone.cls}`}
                      >
                        {statusTone.label}
                      </span>
                      {item.masked_hint && (
                        <code
                          data-testid={`api-key-mask-${item.env_key}`}
                          className="rounded border border-line-subtle bg-surface-subtle px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-fg-secondary tabular-nums"
                        >
                          {item.masked_hint}
                        </code>
                      )}
                    </div>

                    {/* Consumer CLI Badges */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-muted">
                      <span>{t("accounts.apiKeys.consumersLabel")}</span>
                      {item.consumers && item.consumers.length > 0 ? (
                        item.consumers.map((cliId) => (
                          <AgentBadge key={cliId} agent={cliId} compact />
                        ))
                      ) : (
                        <span
                          data-testid={`api-key-reserved-${item.env_key}`}
                          className="italic text-fg-faint"
                        >
                          {t("accounts.apiKeys.reservedConsumersHint")}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Row Actions */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!isEditing && (
                      <button
                        type="button"
                        data-testid={`api-key-edit-btn-${item.env_key}`}
                        disabled={isRO || busyEnvKey !== null}
                        onClick={() => {
                          setActionErr("");
                          setNotice("");
                          setConfirmClearEnvKey(null);
                          setDraftValue("");
                          setEditingEnvKey(item.env_key);
                        }}
                        className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover text-[11px] font-medium text-fg disabled:opacity-40 transition"
                      >
                        <span>
                          {item.source === "hydra_secret"
                            ? t("accounts.apiKeys.updateBtn")
                            : t("accounts.apiKeys.setKeyBtn")}
                        </span>
                      </button>
                    )}

                    {item.source === "hydra_secret" && !isConfirmingClear && (
                      <button
                        type="button"
                        data-testid={`api-key-clear-btn-${item.env_key}`}
                        disabled={isRO || busyEnvKey !== null}
                        onClick={() => {
                          setActionErr("");
                          setNotice("");
                          clearSecretEditor();
                          setConfirmClearEnvKey(item.env_key);
                        }}
                        className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-danger-line bg-danger-subtle text-[11px] font-medium text-danger hover:opacity-90 disabled:opacity-40 transition"
                      >
                        <Trash2 className="h-3 w-3 shrink-0" />
                        <span>{t("accounts.apiKeys.clearBtn")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Inline Write-Only Password Editor */}
                {isEditing && (
                  <div
                    data-testid={`api-key-editor-${item.env_key}`}
                    className="pt-2 border-t border-line-subtle flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
                  >
                    <input
                      type="password"
                      autoComplete="new-password"
                      spellCheck={false}
                      data-testid={`api-key-input-${item.env_key}`}
                      aria-label={t("accounts.apiKeys.inputAria", {
                        provider: item.display_name,
                        envKey: item.env_key,
                      })}
                      disabled={isRO || isBusy}
                      value={draftValue}
                      onChange={(e) => setDraftValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveKey(item);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          clearSecretEditor();
                        }
                      }}
                      placeholder={t("accounts.apiKeys.inputPlaceholder", {
                        envKey: item.env_key,
                      })}
                      className="flex-1 min-w-0 min-h-9 rounded-lg border border-line bg-input px-3 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                    />
                    <div className="flex items-center justify-end gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`api-key-cancel-btn-${item.env_key}`}
                        disabled={isBusy}
                        onClick={clearSecretEditor}
                        className="h-8 px-2.5 rounded-lg border border-line bg-surface hover:bg-hover text-xs text-fg-secondary disabled:opacity-40 transition"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        data-testid={`api-key-save-btn-${item.env_key}`}
                        disabled={isRO || isBusy || draftValue.trim().length === 0}
                        onClick={() => void handleSaveKey(item)}
                        className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover text-xs font-semibold text-accent-fg disabled:opacity-40 transition"
                      >
                        {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>{t("common.save")}</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Clear Confirmation */}
                {isConfirmingClear && (
                  <div
                    data-testid={`api-key-confirm-clear-${item.env_key}`}
                    className="pt-2 border-t border-line-subtle flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="text-danger">
                      {t("accounts.apiKeys.clearConfirmDesc", {
                        provider: item.display_name,
                      })}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`api-key-clear-cancel-${item.env_key}`}
                        disabled={isBusy}
                        onClick={() => setConfirmClearEnvKey(null)}
                        className="h-7 px-2.5 rounded-md border border-line bg-surface text-fg-secondary hover:bg-hover disabled:opacity-40 transition"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        data-testid={`api-key-clear-confirm-${item.env_key}`}
                        disabled={isRO || isBusy}
                        onClick={() => void handleClearKey(item)}
                        className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md bg-danger-solid text-white font-medium hover:opacity-90 disabled:opacity-40 transition"
                      >
                        {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>{t("accounts.apiKeys.clearConfirmBtn")}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted">
          {t("accounts.apiKeys.emptyHint")}
        </div>
      )}
    </div>
  );
}
