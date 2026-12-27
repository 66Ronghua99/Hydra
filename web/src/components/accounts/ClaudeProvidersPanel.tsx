import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  ActionActivateClaudeProfile,
  ActionDeleteClaudeProfile,
  ActionListClaudeProfiles,
  ActionUpsertClaudeProfile,
  type ActivateClaudeProfileResponse,
  type ClaudeProviderAuthMode,
  type ClaudeProviderPreset,
  type ClaudeProviderProfileView,
  type DeleteClaudeProfileResponse,
  type HydraClient,
  type ListClaudeProfilesResponse,
  type MachineInfo,
  type UpsertClaudeProfilePayload,
  type UpsertClaudeProfileResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { validateAPIKeyDraft } from "./OfficialAPIKeysPanel.js";
import { useTranslation } from "../../i18n/index.js";

export const CLAUDE_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export const CLAUDE_BASE_URL_MAX_BYTES = 256;

export const DEFAULT_CLAUDE_PROVIDER_PRESETS: ReadonlyArray<ClaudeProviderPreset> = [
  {
    preset_id: "anthropic_api",
    name: "Anthropic Official API",
    base_url: "https://api.anthropic.com",
    auth_mode: "api_key",
    disable_nonessential_traffic: false,
  },
  {
    preset_id: "minimax",
    name: "MiniMax",
    base_url: "https://api.minimaxi.com/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "qwen_dashscope",
    name: "Qwen / DashScope",
    base_url: "https://dashscope.aliyuncs.com/apps/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "kimi",
    name: "Kimi for Coding",
    base_url: "https://api.kimi.com/coding",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "deepseek",
    name: "DeepSeek",
    base_url: "https://api.deepseek.com/anthropic",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
  {
    preset_id: "custom",
    name: "Custom Anthropic-Compatible",
    base_url: "",
    auth_mode: "auth_token",
    disable_nonessential_traffic: true,
  },
];

export function isUnsupportedClaudeProfilesError(code?: string, message?: string): boolean {
  if (code === "ERR_NOT_SUPPORTED") return true;
  if (code === "ERR_BAD_REQUEST") {
    return /unknown action|not supported|unsupported/i.test(message ?? "");
  }
  return false;
}

function isBlockedSSRFHost(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "metadata" ||
    host === "instance-data"
  ) {
    return true;
  }
  if (host === "0.0.0.0" || host === "::" || host === "::0") return true;
  if (
    host.startsWith("169.254.") ||
    host.startsWith("0.") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:a9fe:") ||
    host.startsWith("::ffff:0.") ||
    host === "::ffff:0:0"
  ) {
    return true;
  }
  // IPv6 link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

export function validateClaudeBaseURL(
  raw: string
): "empty" | "invalid_https" | "blocked_host" | null {
  const trimmed = raw.trim();
  if (!trimmed) return "empty";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return "invalid_https";
  const byteLen =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(trimmed).length
      : trimmed.length;
  if (byteLen > CLAUDE_BASE_URL_MAX_BYTES) return "invalid_https";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "invalid_https";
  }
  if (parsed.protocol !== "https:") return "invalid_https";
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return "invalid_https";
  }
  if (isBlockedSSRFHost(parsed.hostname)) return "blocked_host";
  return null;
}

export function validateClaudeModelOverride(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return CLAUDE_MODEL_NAME_RE.test(trimmed);
}

export function normalizeClaudeAuthMode(raw?: string): ClaudeProviderAuthMode {
  return raw === "api_key" ? "api_key" : "auth_token";
}

export function validateClaudeProfileName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return Array.from(trimmed).length <= 64;
}

export function sortClaudeProfiles(
  profiles: ReadonlyArray<ClaudeProviderProfileView>
): ClaudeProviderProfileView[] {
  return [...profiles].sort((a, b) => {
    const aBuiltIn = Boolean(a.built_in || a.id === "official");
    const bBuiltIn = Boolean(b.built_in || b.id === "official");
    if (aBuiltIn !== bBuiltIn) return aBuiltIn ? -1 : 1;
    return 0;
  });
}

export function getActiveClaudeProviderDisplayName(
  resp: ListClaudeProfilesResponse | null | undefined,
  officialLabel: string
): string | null {
  if (!resp || !Array.isArray(resp.profiles) || resp.profiles.length === 0) return null;
  const active =
    resp.profiles.find((p) => p.active || p.id === resp.active_profile_id) ??
    resp.profiles.find((p) => p.id === "official");
  if (!active) return null;
  if (active.built_in || active.id === "official") return officialLabel;
  return active.name || active.id;
}

export interface ClaudeProvidersPanelProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machine: MachineInfo;
  onRequestUnlock: () => void;
  initialData?: ListClaudeProfilesResponse | null;
}

export function ClaudeProvidersPanel({
  client,
  vault,
  machine,
  onRequestUnlock,
  initialData = null,
}: ClaudeProvidersPanelProps) {
  const { t } = useTranslation();

  const [profiles, setProfiles] = useState<ClaudeProviderProfileView[] | null>(() =>
    initialData ? sortClaudeProfiles(initialData.profiles ?? []) : null
  );
  const [presets, setPresets] = useState<ClaudeProviderPreset[]>(() =>
    initialData && Array.isArray(initialData.presets) && initialData.presets.length > 0
      ? [...initialData.presets]
      : [...DEFAULT_CLAUDE_PROVIDER_PRESETS]
  );
  const [loading, setLoading] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [actionErr, setActionErr] = useState("");
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Add / Edit form state (authToken is strictly RAM-only & wiped before RPC / on cancel / switch / unmount)
  const [formOpen, setFormOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<ClaudeProviderProfileView | null>(null);
  const [presetId, setPresetId] = useState("");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [authMode, setAuthMode] = useState<ClaudeProviderAuthMode>("auth_token");
  const [authToken, setAuthToken] = useState("");
  const [modelHint, setModelHint] = useState("");
  const [model, setModel] = useState("");
  const [sonnetModel, setSonnetModel] = useState("");
  const [opusModel, setOpusModel] = useState("");
  const [haikuModel, setHaikuModel] = useState("");
  const [disableTraffic, setDisableTraffic] = useState(true);
  const [activateNow, setActivateNow] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const mountedRef = useRef(true);
  const activeMachineIdRef = useRef(machine.machine_id);
  activeMachineIdRef.current = machine.machine_id;
  const prevMachineIdRef = useRef(machine.machine_id);
  const initialDataRef = useRef(initialData);
  const loadSeqRef = useRef(0);

  const isRO = machine.mode === "readonly";

  const resetForm = useCallback(() => {
    setAuthToken("");
    setFormOpen(false);
    setEditingProfile(null);
    setPresetId("");
    setName("");
    setBaseUrl("");
    setAuthMode("auth_token");
    setModelHint("");
    setModel("");
    setSonnetModel("");
    setOpusModel("");
    setHaikuModel("");
    setDisableTraffic(true);
    setActivateNow(false);
    setAdvancedOpen(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setAuthToken("");
    };
  }, []);

  // Wipe typed secret and reset machine-scoped state immediately when switching machines
  useEffect(() => {
    if (prevMachineIdRef.current === machine.machine_id) return;
    prevMachineIdRef.current = machine.machine_id;
    initialDataRef.current = null;
    loadSeqRef.current += 1;
    setAuthToken("");
    setFormOpen(false);
    setEditingProfile(null);
    setPresetId("");
    setName("");
    setBaseUrl("");
    setAuthMode("auth_token");
    setModelHint("");
    setModel("");
    setSonnetModel("");
    setOpusModel("");
    setHaikuModel("");
    setDisableTraffic(true);
    setActivateNow(false);
    setAdvancedOpen(false);
    setConfirmDeleteId(null);
    setActionErr("");
    setNotice("");
    setBusyKey(null);
    setLoadErr("");
    setUnsupported(false);
    setProfiles(null);
    setPresets([...DEFAULT_CLAUDE_PROVIDER_PRESETS]);
  }, [machine.machine_id]);

  const loadProfiles = useCallback(async () => {
    if (!machine.online || !machine.machine_id) return;
    const targetMachineId = machine.machine_id;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadErr("");
    setUnsupported(false);
    try {
      const resp = await client.rpc<ListClaudeProfilesResponse>(
        targetMachineId,
        ActionListClaudeProfiles,
        {}
      );
      if (
        !mountedRef.current ||
        activeMachineIdRef.current !== targetMachineId ||
        loadSeqRef.current !== seq
      ) {
        return;
      }
      if (resp.error) {
        if (isUnsupportedClaudeProfilesError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
          setProfiles(null);
        } else {
          setLoadErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      const nextProfiles = Array.isArray(resp.payload?.profiles)
        ? sortClaudeProfiles(resp.payload!.profiles)
        : [];
      setProfiles(nextProfiles);
      if (Array.isArray(resp.payload?.presets) && resp.payload!.presets.length > 0) {
        setPresets([...resp.payload!.presets]);
      }
    } catch (e) {
      if (
        !mountedRef.current ||
        activeMachineIdRef.current !== targetMachineId ||
        loadSeqRef.current !== seq
      ) {
        return;
      }
      setLoadErr(e instanceof Error ? e.message : t("accounts.claudeProviders.errLoad"));
    } finally {
      if (
        mountedRef.current &&
        activeMachineIdRef.current === targetMachineId &&
        loadSeqRef.current === seq
      ) {
        setLoading(false);
      }
    }
  }, [client, machine.machine_id, machine.online, t]);

  const loadProfilesRef = useRef(loadProfiles);
  loadProfilesRef.current = loadProfiles;

  useEffect(() => {
    if (initialDataRef.current !== null) return;
    if (!machine.online) return;
    void loadProfilesRef.current();
  }, [machine.online, machine.machine_id]);

  const ensureWriteReady = (): boolean => {
    if (!machine.online || isRO) return false;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return false;
    }
    return true;
  };

  const openCreateForm = () => {
    setActionErr("");
    setNotice("");
    setConfirmDeleteId(null);
    setEditingProfile(null);
    setPresetId("");
    setName("");
    setBaseUrl("");
    setAuthMode("auth_token");
    setAuthToken("");
    setModelHint("");
    setModel("");
    setSonnetModel("");
    setOpusModel("");
    setHaikuModel("");
    setDisableTraffic(true);
    setActivateNow(false);
    setAdvancedOpen(false);
    setFormOpen(true);
  };

  const openEditForm = (profile: ClaudeProviderProfileView) => {
    if (profile.built_in || profile.id === "official") return;
    setActionErr("");
    setNotice("");
    setConfirmDeleteId(null);
    setEditingProfile(profile);
    setPresetId(profile.preset_id ?? "");
    setName(profile.name);
    setBaseUrl(profile.base_url ?? "");
    setAuthMode(normalizeClaudeAuthMode(profile.auth_mode));
    setAuthToken("");
    setModelHint("");
    setModel(profile.model ?? "");
    setSonnetModel(profile.sonnet_model ?? "");
    setOpusModel(profile.opus_model ?? "");
    setHaikuModel(profile.haiku_model ?? "");
    setDisableTraffic(Boolean(profile.disable_nonessential_traffic));
    setActivateNow(false);
    setAdvancedOpen(
      Boolean(profile.model || profile.sonnet_model || profile.opus_model || profile.haiku_model)
    );
    setFormOpen(true);
  };

  const presetNamesSet = useMemo(
    () => new Set(presets.map((p) => p.name.trim().toLowerCase())),
    [presets]
  );

  const applyPreset = (preset: ClaudeProviderPreset) => {
    setPresetId(preset.preset_id);
    if (
      !editingProfile &&
      (!name.trim() || presetNamesSet.has(name.trim().toLowerCase()))
    ) {
      setName(preset.preset_id === "custom" ? "" : preset.name);
    }
    setBaseUrl(preset.base_url ?? "");
    setAuthMode(normalizeClaudeAuthMode(preset.auth_mode));
    setDisableTraffic(Boolean(preset.disable_nonessential_traffic));
    setModelHint(preset.default_model_hint ?? "");
    setActionErr("");
  };

  const handleSave = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!ensureWriteReady()) return;

    if (!validateClaudeProfileName(name)) {
      setActionErr(t("accounts.claudeProviders.errNameRequired"));
      return;
    }

    const urlErr = validateClaudeBaseURL(baseUrl);
    if (urlErr) {
      setActionErr(
        t(
          urlErr === "empty"
            ? "accounts.claudeProviders.errBaseUrlRequired"
            : urlErr === "blocked_host"
              ? "accounts.claudeProviders.errBaseUrlBlocked"
              : "accounts.claudeProviders.errBaseUrlHttps"
        )
      );
      return;
    }

    const isEditing = Boolean(editingProfile);
    const trimmedToken = authToken.trim();
    const preserveToken = isEditing && trimmedToken === "";
    if (!preserveToken) {
      const tokenErr = validateAPIKeyDraft(trimmedToken);
      if (tokenErr) {
        const errKey =
          tokenErr === "too_short"
            ? "accounts.apiKeys.errTooShort"
            : tokenErr === "too_long"
              ? "accounts.apiKeys.errTooLong"
              : tokenErr === "control_chars"
                ? "accounts.apiKeys.errControlChars"
                : "accounts.apiKeys.errEmpty";
        setActionErr(t(errKey));
        return;
      }
    }

    const modelFields = [model, sonnetModel, opusModel, haikuModel];
    if (modelFields.some((val) => !validateClaudeModelOverride(val))) {
      setActionErr(t("accounts.claudeProviders.errModelInvalid"));
      return;
    }

    const payload: UpsertClaudeProfilePayload = {
      ...(editingProfile ? { id: editingProfile.id } : {}),
      name: name.trim(),
      ...(presetId ? { preset_id: presetId } : {}),
      base_url: baseUrl.trim().replace(/\/+$/, ""),
      auth_mode: authMode,
      ...(preserveToken ? { preserve_token: true } : { auth_token: trimmedToken }),
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(sonnetModel.trim() ? { sonnet_model: sonnetModel.trim() } : {}),
      ...(opusModel.trim() ? { opus_model: opusModel.trim() } : {}),
      ...(haikuModel.trim() ? { haiku_model: haikuModel.trim() } : {}),
      disable_nonessential_traffic: disableTraffic,
      activate: activateNow,
    };

    const targetMachineId = machine.machine_id;
    // Immediately wipe secret token from React state BEFORE async signing/RPC
    setAuthToken("");
    setBusyKey("save");
    setActionErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionUpsertClaudeProfile,
        payload
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      const resp = await client.rpc<UpsertClaudeProfileResponse>(
        targetMachineId,
        ActionUpsertClaudeProfile,
        env
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      if (resp.error) {
        if (isUnsupportedClaudeProfilesError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
        } else {
          setActionErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      if (Array.isArray(resp.payload?.profiles)) {
        setProfiles(sortClaudeProfiles(resp.payload.profiles));
      }
      const savedName = resp.payload?.profile?.name || payload.name;
      const wasActivated = Boolean(
        activateNow || resp.payload?.active_profile_id === resp.payload?.profile?.id
      );
      resetForm();
      setNotice(
        wasActivated
          ? t("accounts.claudeProviders.noticeActivated", { name: savedName })
          : t("accounts.claudeProviders.noticeSaved", { name: savedName })
      );
    } catch (err) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(err instanceof Error ? err.message : t("accounts.claudeProviders.errSave"));
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId) {
        setBusyKey(null);
      }
    }
  };

  const handleActivate = async (profile: ClaudeProviderProfileView) => {
    if (!ensureWriteReady()) return;
    const targetMachineId = machine.machine_id;
    setBusyKey(`activate:${profile.id}`);
    setActionErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionActivateClaudeProfile,
        { id: profile.id }
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      const resp = await client.rpc<ActivateClaudeProfileResponse>(
        targetMachineId,
        ActionActivateClaudeProfile,
        env
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      if (resp.error) {
        if (isUnsupportedClaudeProfilesError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
        } else {
          setActionErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      if (Array.isArray(resp.payload?.profiles)) {
        setProfiles(sortClaudeProfiles(resp.payload.profiles));
      }
      setNotice(
        t("accounts.claudeProviders.noticeActivated", {
          name: profile.name,
        })
      );
    } catch (err) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(
        err instanceof Error ? err.message : t("accounts.claudeProviders.errActivate")
      );
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId) {
        setBusyKey(null);
      }
    }
  };

  const handleDelete = async (profile: ClaudeProviderProfileView) => {
    if (profile.built_in || profile.id === "official") return;
    if (!ensureWriteReady()) return;
    const targetMachineId = machine.machine_id;
    const wasActive = profile.active;
    setBusyKey(`delete:${profile.id}`);
    setActionErr("");
    setNotice("");
    try {
      const env = await vault.signWriteEnvelope(
        targetMachineId,
        ActionDeleteClaudeProfile,
        { id: profile.id }
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      const resp = await client.rpc<DeleteClaudeProfileResponse>(
        targetMachineId,
        ActionDeleteClaudeProfile,
        env
      );
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      if (resp.error) {
        if (isUnsupportedClaudeProfilesError(resp.error.code, resp.error.message)) {
          setUnsupported(true);
        } else {
          setActionErr(`${resp.error.code}: ${resp.error.message}`);
        }
        return;
      }
      setConfirmDeleteId(null);
      if (editingProfile?.id === profile.id) {
        resetForm();
      }
      if (Array.isArray(resp.payload?.profiles)) {
        setProfiles(sortClaudeProfiles(resp.payload.profiles));
      }
      setNotice(
        wasActive
          ? t("accounts.claudeProviders.noticeDeletedFallback", { name: profile.name })
          : t("accounts.claudeProviders.noticeDeleted", { name: profile.name })
      );
    } catch (err) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(err instanceof Error ? err.message : t("accounts.claudeProviders.errDelete"));
    } finally {
      if (mountedRef.current && activeMachineIdRef.current === targetMachineId) {
        setBusyKey(null);
      }
    }
  };

  if (!machine.online) {
    return (
      <div
        data-testid="claude-providers-offline-card"
        className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted"
      >
        {t("accounts.claudeProviders.offlineHint", { name: machine.name })}
      </div>
    );
  }

  if (unsupported) {
    return (
      <div
        data-testid="claude-providers-legacy-unsupported"
        className="rounded-xl border border-dashed border-line bg-surface-subtle p-6 text-center space-y-1.5"
      >
        <div className="text-xs font-semibold text-fg">
          {t("accounts.claudeProviders.unsupportedTitle")}
        </div>
        <p className="text-[11.5px] text-fg-muted max-w-md mx-auto">
          {t("accounts.claudeProviders.unsupportedDesc", { name: machine.name })}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="claude-providers-panel" className="space-y-3.5 min-w-0">
      {/* Zero-Pollution Local Security Notice */}
      <div
        data-testid="claude-providers-security-banner"
        className="rounded-xl border border-info-line/70 bg-info-subtle/35 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <Lock className="h-3.5 w-3.5 text-info shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-semibold text-fg">
              {t("accounts.claudeProviders.securityTitle")}
            </div>
            <p className="text-[11px] text-fg-secondary leading-relaxed break-words">
              {t("accounts.claudeProviders.securityDesc", { name: machine.name })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="claude-providers-refresh-btn"
            disabled={loading || busyKey !== null}
            onClick={() => void loadProfiles()}
            title={t("common.refresh")}
            className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface text-[11px] font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline">{t("common.refresh")}</span>
          </button>
          <button
            type="button"
            data-testid="claude-profile-add-btn"
            disabled={isRO || busyKey !== null}
            onClick={openCreateForm}
            className="h-7 px-2.5 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-[11px] font-semibold text-accent-fg transition"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>{t("accounts.claudeProviders.addBtn")}</span>
          </button>
        </div>
      </div>

      {isRO && (
        <div
          data-testid="claude-providers-ro-banner"
          className="rounded-xl border border-warning-line bg-warning-subtle px-3.5 py-2.5 text-xs text-warning flex items-center gap-2"
        >
          <Shield className="h-3.5 w-3.5 shrink-0" />
          <span>{t("accounts.claudeProviders.roBanner")}</span>
        </div>
      )}

      {loadErr && (
        <div
          role="alert"
          data-testid="claude-providers-load-error"
          className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
        >
          {loadErr}
        </div>
      )}

      {actionErr && (
        <div
          role="alert"
          data-testid="claude-providers-action-error"
          className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger break-words flex items-start gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{actionErr}</span>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="claude-providers-notice"
          className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-start gap-2"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {/* Add / Edit Form */}
      {formOpen && (
        <form
          data-testid="claude-profile-form"
          onSubmit={(e) => void handleSave(e)}
          className="rounded-xl border border-accent-line/60 bg-surface-subtle p-4 space-y-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-fg min-w-0">
              <Sparkles className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">
                {editingProfile
                  ? t("accounts.claudeProviders.formEditTitle", { name: editingProfile.name })
                  : t("accounts.claudeProviders.formCreateTitle")}
              </span>
            </div>
            <button
              type="button"
              onClick={resetForm}
              aria-label={t("common.close")}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md text-fg-muted hover:text-fg hover:bg-hover transition shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* 6 Quick Preset Chips */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-fg-muted">
              {t("accounts.claudeProviders.presetsLabel")}
            </div>
            <div className="flex flex-wrap gap-1.5" data-testid="claude-preset-chips">
              {presets.map((preset) => {
                const selected = presetId === preset.preset_id;
                return (
                  <button
                    key={preset.preset_id}
                    type="button"
                    data-testid={`claude-preset-btn-${preset.preset_id}`}
                    onClick={() => applyPreset(preset)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                      selected
                        ? "border-accent-line bg-accent/15 text-accent-text"
                        : "border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg"
                    }`}
                  >
                    {preset.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-fg-secondary">
                {t("accounts.claudeProviders.nameLabel")}
              </span>
              <input
                type="text"
                data-testid="claude-profile-name-input"
                maxLength={64}
                disabled={busyKey === "save"}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("accounts.claudeProviders.namePlaceholder")}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-fg-secondary">
                {t("accounts.claudeProviders.authModeLabel")}
              </span>
              <select
                data-testid="claude-profile-authmode-select"
                disabled={busyKey === "save"}
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as ClaudeProviderAuthMode)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:border-accent-line focus:outline-none disabled:opacity-50"
              >
                <option value="auth_token">
                  {t("accounts.claudeProviders.authModeTokenOption")}
                </option>
                <option value="api_key">
                  {t("accounts.claudeProviders.authModeApiKeyOption")}
                </option>
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("accounts.claudeProviders.baseUrlLabel")}
            </span>
            <input
              type="url"
              data-testid="claude-profile-baseurl-input"
              maxLength={256}
              disabled={busyKey === "save"}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={t("accounts.claudeProviders.baseUrlPlaceholder")}
              className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
            />
            <span className="block text-[10.5px] text-fg-muted leading-snug">
              {t("accounts.claudeProviders.baseUrlHint")}
            </span>
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("accounts.claudeProviders.tokenInputLabel")}
            </span>
            <input
              type="password"
              autoComplete="new-password"
              data-testid="claude-profile-token-input"
              disabled={busyKey === "save"}
              value={authToken}
              onChange={(e) => setAuthToken(e.target.value)}
              placeholder={
                editingProfile
                  ? t("accounts.claudeProviders.tokenPlaceholderEdit", {
                      mask: editingProfile.token_masked || "••••",
                    })
                  : t("accounts.claudeProviders.tokenPlaceholderNew")
              }
              className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
            />
            {editingProfile && (
              <span className="block text-[10.5px] text-fg-muted leading-snug">
                {t("accounts.claudeProviders.tokenEditHint", {
                  mask: editingProfile.token_masked || "••••",
                })}
              </span>
            )}
          </label>

          {/* Collapsible Advanced Model Overrides */}
          <div className="border-t border-line-subtle pt-2.5 space-y-2.5">
            <button
              type="button"
              data-testid="claude-profile-advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
            >
              {advancedOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <span>{t("accounts.claudeProviders.advancedToggle")}</span>
            </button>

            {advancedOpen && (
              <div
                data-testid="claude-profile-advanced-section"
                className="space-y-2.5 rounded-lg border border-line-subtle bg-canvas p-3"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <label className="block space-y-1">
                    <span className="text-[10.5px] font-medium text-fg-muted">
                      {t("accounts.claudeProviders.modelLabel")}
                    </span>
                    <input
                      type="text"
                      data-testid="claude-profile-model-input"
                      disabled={busyKey === "save"}
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={modelHint || "e.g. MiniMax-M2.5"}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[10.5px] font-medium text-fg-muted">
                      {t("accounts.claudeProviders.sonnetLabel")}
                    </span>
                    <input
                      type="text"
                      data-testid="claude-profile-sonnet-input"
                      disabled={busyKey === "save"}
                      value={sonnetModel}
                      onChange={(e) => setSonnetModel(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[10.5px] font-medium text-fg-muted">
                      {t("accounts.claudeProviders.opusLabel")}
                    </span>
                    <input
                      type="text"
                      data-testid="claude-profile-opus-input"
                      disabled={busyKey === "save"}
                      value={opusModel}
                      onChange={(e) => setOpusModel(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[10.5px] font-medium text-fg-muted">
                      {t("accounts.claudeProviders.haikuLabel")}
                    </span>
                    <input
                      type="text"
                      data-testid="claude-profile-haiku-input"
                      disabled={busyKey === "save"}
                      value={haikuModel}
                      onChange={(e) => setHaikuModel(e.target.value)}
                      className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none disabled:opacity-50"
                    />
                  </label>
                </div>

                <label className="flex items-start gap-2 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    data-testid="claude-profile-disable-traffic"
                    disabled={busyKey === "save"}
                    checked={disableTraffic}
                    onChange={(e) => setDisableTraffic(e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-fg">
                      {t("accounts.claudeProviders.disableTrafficLabel")}
                    </div>
                    <p className="text-[10.5px] text-fg-muted leading-snug">
                      {t("accounts.claudeProviders.disableTrafficHint")}
                    </p>
                  </div>
                </label>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line-subtle">
            <label className="inline-flex items-center gap-2 text-xs text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                data-testid="claude-profile-activate-checkbox"
                disabled={busyKey === "save"}
                checked={activateNow}
                onChange={(e) => setActivateNow(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
              />
              <span>{t("accounts.claudeProviders.activateNowLabel")}</span>
            </label>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                data-testid="claude-profile-cancel-btn"
                disabled={busyKey === "save"}
                onClick={resetForm}
                className="h-7 px-3 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-xs font-medium text-fg-secondary transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                data-testid="claude-profile-save-btn"
                disabled={isRO || busyKey !== null}
                className="h-7 px-3 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 text-xs font-semibold text-accent-fg transition"
              >
                {busyKey === "save" && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>
                  {busyKey === "save"
                    ? t("accounts.claudeProviders.savingBtn")
                    : t("accounts.claudeProviders.saveBtn")}
                </span>
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Profiles List */}
      {loading && !profiles ? (
        <div className="flex items-center gap-2 py-6 text-xs text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("accounts.claudeProviders.loading")}</span>
        </div>
      ) : (
        <div className="space-y-2.5">
          {(profiles ?? []).map((profile) => {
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
                      <span className="text-xs font-semibold text-fg break-words">
                        {profile.name}
                      </span>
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
                        onClick={() => void handleActivate(profile)}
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
                          onClick={() => openEditForm(profile)}
                          className="h-7 px-2 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                        >
                          <Pencil className="h-3 w-3 shrink-0" />
                          <span>{t("accounts.claudeProviders.editBtn")}</span>
                        </button>

                        <button
                          type="button"
                          data-testid={`claude-profile-delete-${profile.id}`}
                          disabled={isRO || busyKey !== null}
                          onClick={() =>
                            setConfirmDeleteId(isConfirmingDelete ? null : profile.id)
                          }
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
                        onClick={() => setConfirmDeleteId(null)}
                        className="h-6.5 px-2.5 rounded-md border border-line bg-surface hover:bg-hover text-[11px] font-medium text-fg-secondary transition"
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        data-testid={`claude-profile-delete-confirm-btn-${profile.id}`}
                        disabled={isRO || isDeleting}
                        onClick={() => void handleDelete(profile)}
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
          })}
        </div>
      )}
    </div>
  );
}
