import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Shield,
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
import {
  DEFAULT_CLAUDE_PROVIDER_PRESETS,
  isUnsupportedClaudeProfilesError,
  normalizeClaudeAuthMode,
  sortClaudeProfiles,
  validateClaudeBaseURL,
  validateClaudeModelOverride,
  validateClaudeProfileName,
} from "./claudeProviderHelpers.js";
import { renderClaudeProfileCard } from "./ClaudeProfileCardRenderer.js";
import { renderClaudeProfileForm } from "./ClaudeProfileFormRenderer.js";
import { validateAPIKeyDraft } from "./OfficialAPIKeysPanel.js";
import { useTranslation } from "../../i18n/index.js";

export {
  DEFAULT_CLAUDE_PROVIDER_PRESETS,
  getActiveClaudeProviderDisplayName,
  isUnsupportedClaudeProfilesError,
  sortClaudeProfiles,
  validateClaudeBaseURL,
  validateClaudeModelOverride,
  validateClaudeProfileName,
} from "./claudeProviderHelpers.js";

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
    if (!editingProfile && (!name.trim() || presetNamesSet.has(name.trim().toLowerCase()))) {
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
      setNotice(t("accounts.claudeProviders.noticeActivated", { name: profile.name }));
    } catch (err) {
      if (!mountedRef.current || activeMachineIdRef.current !== targetMachineId) return;
      setActionErr(err instanceof Error ? err.message : t("accounts.claudeProviders.errActivate"));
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

      {formOpen &&
        renderClaudeProfileForm({
          t,
          editingProfile,
          presets,
          presetId,
          name,
          baseUrl,
          authMode,
          authToken,
          modelHint,
          model,
          sonnetModel,
          opusModel,
          haikuModel,
          disableTraffic,
          activateNow,
          advancedOpen,
          isRO,
          busyKey,
          onApplyPreset: applyPreset,
          onNameChange: setName,
          onAuthModeChange: setAuthMode,
          onBaseUrlChange: setBaseUrl,
          onAuthTokenChange: setAuthToken,
          onToggleAdvanced: () => setAdvancedOpen((v) => !v),
          onModelChange: setModel,
          onSonnetModelChange: setSonnetModel,
          onOpusModelChange: setOpusModel,
          onHaikuModelChange: setHaikuModel,
          onDisableTrafficChange: setDisableTraffic,
          onActivateNowChange: setActivateNow,
          onCancel: resetForm,
          onSubmit: (e) => void handleSave(e),
        })}

      {loading && !profiles ? (
        <div className="flex items-center gap-2 py-6 text-xs text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("accounts.claudeProviders.loading")}</span>
        </div>
      ) : (
        <div className="space-y-2.5">
          {(profiles ?? []).map((profile) =>
            renderClaudeProfileCard({
              t,
              profile,
              isRO,
              busyKey,
              confirmDeleteId,
              onActivate: (p) => void handleActivate(p),
              onEdit: openEditForm,
              onToggleDeleteConfirm: setConfirmDeleteId,
              onConfirmDelete: (p) => void handleDelete(p),
            })
          )}
        </div>
      )}
    </div>
  );
}
