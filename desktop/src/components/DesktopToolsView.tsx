import React, { useCallback, useEffect, useRef, useState } from "react";
import { detectDefaultLocale, getMessages, type Locale } from "../i18n";
import type { DesktopMessages } from "../i18n/en";
import { copyTextWithFallback } from "../utils/clipboard";
import {
  getCompanionPreferences,
  getDesktopRuntimeState,
  getRedactedDiagnostics,
  openLogsFolder,
  saveCompanionPreferences,
  type CodingCliUpdatesSnapshot,
  type CompanionPreferences,
  type CompanionPreferencesPatch,
  type CompanionUpdateChannel,
  type DesktopRuntimeState,
  type LocalUninstallInspection,
} from "../utils/tauriApi";
import { CodingClisCard } from "./CodingClisCard";
import { LocalRuntimeUninstallCard } from "./LocalRuntimeUninstallCard";
import { UpdateCard } from "./UpdateCard";
import { redactProxyUrlForDisplay } from "./codingClisHelpers";

export function normalizeUpdateChannel(raw: string | undefined): CompanionUpdateChannel {
  if (raw === "release" || raw === "dev") {
    return raw;
  }
  return "auto";
}

export function formatRuntimePhaseLabel(phase: string, t: DesktopMessages): string {
  switch (phase) {
    case "ready":
      return t.tools.phaseReady;
    case "preparing_binaries":
    case "starting_agent":
    case "starting_gateway":
      return t.tools.phaseStarting;
    case "error":
      return t.tools.phaseError;
    default:
      return t.tools.phaseIdle;
  }
}

export function formatLocalAgentLabel(
  runtime: DesktopRuntimeState | null,
  t: DesktopMessages
): string {
  if (!runtime) return t.tools.agentNotRunning;
  if (runtime.managed_agent) return t.tools.agentManaged;
  if (runtime.external_agent_reused) return t.tools.agentExternalReused;
  return t.tools.agentNotRunning;
}

export function buildNetworkPreferencesPatch(input: {
  channel: CompanionUpdateChannel;
  mirrorUrl: string;
  proxyUrl: string;
}): CompanionPreferencesPatch {
  return {
    update_channel: input.channel,
    update_mirror_url: input.mirrorUrl.trim(),
    update_proxy_url: input.proxyUrl.trim(),
  };
}

export async function copyRedactedDiagnosticsAction(deps?: {
  fetchDiagnostics?: () => Promise<string>;
  writeClipboard?: (text: string) => Promise<void>;
  clipboardUnavailableError?: string;
}): Promise<string> {
  const fetchDiag = deps?.fetchDiagnostics ?? getRedactedDiagnostics;
  const diagText = await fetchDiag();
  if (deps?.writeClipboard) {
    await deps.writeClipboard(diagText);
    return diagText;
  }
  const copied = await copyTextWithFallback(diagText);
  if (copied) {
    return diagText;
  }
  throw new Error(deps?.clipboardUnavailableError ?? "Clipboard unavailable");
}

export interface DesktopToolsViewProps {
  initialLocale?: Locale;
  initialRuntime?: DesktopRuntimeState | null;
  initialPrefs?: CompanionPreferences | null;
  initialCliUpdates?: CodingCliUpdatesSnapshot | null;
  initialUninstallInspection?: LocalUninstallInspection | null;
  skipAutoLoad?: boolean;
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return typeof err === "string" ? err : String(err);
}

export function DesktopToolsView({
  initialLocale,
  initialRuntime = null,
  initialPrefs = null,
  initialCliUpdates = null,
  initialUninstallInspection = null,
  skipAutoLoad = false,
}: DesktopToolsViewProps): React.ReactElement {
  const [locale, setLocale] = useState<Locale>(() => {
    if (initialLocale) return initialLocale;
    if (initialPrefs?.locale === "en" || initialPrefs?.locale === "zh-CN") {
      return initialPrefs.locale;
    }
    return detectDefaultLocale();
  });
  const [runtime, setRuntime] = useState<DesktopRuntimeState | null>(initialRuntime);
  const [prefs, setPrefs] = useState<CompanionPreferences>(
    () =>
      initialPrefs ?? {
        locale: initialLocale ?? detectDefaultLocale(),
        update_channel: "auto",
      }
  );
  const [mirrorInput, setMirrorInput] = useState<string>(
    initialPrefs?.update_mirror_url ?? ""
  );
  const [proxyInput, setProxyInput] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(
    !skipAutoLoad && initialRuntime === null && initialPrefs === null
  );
  const [savingPrefs, setSavingPrefs] = useState<boolean>(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const mountedRef = useRef(true);
  const t = getMessages(locale);

  const showBanner = useCallback((kind: "ok" | "error", text: string) => {
    if (mountedRef.current) {
      setBanner({ kind, text });
    }
  }, []);

  const loadToolsState = useCallback(async () => {
    setLoading(true);
    try {
      const [rt, loadedPrefs] = await Promise.all([
        getDesktopRuntimeState(),
        getCompanionPreferences(),
      ]);
      if (!mountedRef.current) return;
      setRuntime(rt);
      setPrefs(loadedPrefs);
      setMirrorInput(loadedPrefs.update_mirror_url ?? "");
      if (loadedPrefs.locale === "en" || loadedPrefs.locale === "zh-CN") {
        setLocale(loadedPrefs.locale);
      }
    } catch (err) {
      showBanner("error", formatError(err));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [showBanner]);

  useEffect(() => {
    mountedRef.current = true;
    if (!skipAutoLoad) {
      void loadToolsState();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [skipAutoLoad, loadToolsState]);

  const channel = normalizeUpdateChannel(prefs.update_channel);
  const platform = runtime?.platform || "unknown";
  const currentVersion = runtime?.app_version || "0.1.0";
  const savedProxyRedacted = redactProxyUrlForDisplay(prefs.update_proxy_url);

  const handleToggleLocale = async () => {
    const nextLocale: Locale = locale === "en" ? "zh-CN" : "en";
    setLocale(nextLocale);
    try {
      const saved = await saveCompanionPreferences({ locale: nextLocale });
      if (mountedRef.current) {
        setPrefs(saved);
      }
    } catch {
      // Keep local UI toggle even if persisting preferences fails in non-Tauri preview
    }
  };

  const handleChannelChange = async (nextChannel: CompanionUpdateChannel) => {
    setPrefs((prev) => ({ ...prev, update_channel: nextChannel }));
    try {
      const saved = await saveCompanionPreferences({ update_channel: nextChannel });
      if (mountedRef.current) {
        setPrefs(saved);
      }
    } catch (err) {
      showBanner("error", formatError(err));
    }
  };

  const handleSaveNetworkPrefs = async () => {
    setSavingPrefs(true);
    try {
      const patch = buildNetworkPreferencesPatch({
        channel,
        mirrorUrl: mirrorInput,
        proxyUrl: proxyInput.trim() ? proxyInput : (prefs.update_proxy_url ?? ""),
      });
      const saved = await saveCompanionPreferences(patch);
      if (mountedRef.current) {
        setPrefs(saved);
        setMirrorInput(saved.update_mirror_url ?? "");
        setProxyInput("");
        showBanner("ok", t.tools.savedPrefsNotice);
      }
    } catch (err) {
      showBanner("error", formatError(err));
    } finally {
      if (mountedRef.current) {
        setSavingPrefs(false);
      }
    }
  };

  const handleClearProxy = async () => {
    setSavingPrefs(true);
    try {
      const saved = await saveCompanionPreferences({ update_proxy_url: "" });
      if (mountedRef.current) {
        setPrefs(saved);
        setProxyInput("");
        showBanner("ok", t.tools.savedPrefsNotice);
      }
    } catch (err) {
      showBanner("error", formatError(err));
    } finally {
      if (mountedRef.current) {
        setSavingPrefs(false);
      }
    }
  };

  const handleOpenLogs = async () => {
    try {
      await openLogsFolder();
    } catch (err) {
      showBanner("error", formatError(err));
    }
  };

  const handleCopyDiagnostics = async () => {
    try {
      await copyRedactedDiagnosticsAction({
        clipboardUnavailableError: t.tools.clipboardUnavailableError,
      });
      showBanner("ok", t.tools.diagnosticsCopiedNotice);
    } catch (err) {
      showBanner("error", formatError(err));
    }
  };

  const phaseLabel = formatRuntimePhaseLabel(runtime?.phase ?? "idle", t);
  const phasePillClass =
    runtime?.phase === "ready"
      ? "pill-ok"
      : runtime?.phase === "error"
        ? "pill-danger"
        : "pill-neutral";

  return (
    <div className="shell" data-testid="desktop-tools-view">
      <header className="topbar">
        <div>
          <h1>{t.tools.title}</h1>
          <p className="subtitle">{t.tools.subtitle}</p>
        </div>
        <div className="topbar-actions">
          <span className="pill pill-neutral" data-testid="tools-version-pill">
            v{currentVersion} · {platform}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={loading}
            onClick={() => void loadToolsState()}
            data-testid="tools-refresh-btn"
          >
            {t.refresh}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleToggleLocale()}
            data-testid="tools-lang-btn"
          >
            {t.langToggle}
          </button>
        </div>
      </header>

      {banner && (
        <div
          className={`alert ${banner.kind === "ok" ? "alert-ok" : "alert-danger"}`}
          role={banner.kind === "error" ? "alert" : "status"}
          data-testid="tools-banner"
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="btn-dismiss"
            aria-label="Dismiss"
            onClick={() => setBanner(null)}
          >
            ×
          </button>
        </div>
      )}

      {loading && !runtime ? (
        <section className="card">
          <p className="muted">{t.loading}</p>
        </section>
      ) : (
        <>
          {/* 1. Desktop App Updates + Mirror / Proxy Settings */}
          <UpdateCard
            currentVersion={currentVersion}
            channel={channel}
            mirrorUrl={prefs.update_mirror_url}
            proxyUrl={prefs.update_proxy_url}
            t={t}
            onChannelChange={(next) => void handleChannelChange(next)}
            onBanner={showBanner}
          />

          <section className="card" data-testid="tools-network-prefs-card">
            <details className="advanced-details">
              <summary>{t.tools.networkPrefsSummary}</summary>
              <div className="form-grid">
                <label>
                  <span>{t.tools.mirrorLabel}</span>
                  <input
                    type="url"
                    value={mirrorInput}
                    placeholder="https://mirror.example.com"
                    onChange={(e) => setMirrorInput(e.target.value)}
                    data-testid="tools-mirror-input"
                  />
                </label>
                <label>
                  <span>{t.tools.proxyLabel}</span>
                  <input
                    type="url"
                    value={proxyInput}
                    placeholder="http://127.0.0.1:7890"
                    onChange={(e) => setProxyInput(e.target.value)}
                    data-testid="tools-proxy-input"
                  />
                </label>
                {savedProxyRedacted && (
                  <div className="row-actions" data-testid="tools-saved-proxy-row">
                    <span className="muted">
                      {t.tools.currentProxyRedacted} <code>{savedProxyRedacted}</code>
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={savingPrefs}
                      onClick={() => void handleClearProxy()}
                      data-testid="tools-clear-proxy-btn"
                    >
                      {t.tools.clearProxyBtn}
                    </button>
                  </div>
                )}
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={savingPrefs}
                    onClick={() => void handleSaveNetworkPrefs()}
                    data-testid="tools-save-prefs-btn"
                  >
                    {savingPrefs ? t.tools.savingPrefsBtn : t.tools.savePrefsBtn}
                  </button>
                </div>
              </div>
            </details>
          </section>

          {/* 2. Coding CLIs */}
          <CodingClisCard
            platform={platform}
            proxyUrl={prefs.update_proxy_url}
            t={t}
            onBanner={showBanner}
            initialUpdatesSnapshot={initialCliUpdates}
            skipAutoCheck={skipAutoLoad}
          />

          {/* 3. Logs & Diagnostics */}
          <section className="card" data-testid="tools-diagnostics-card">
            <h2>{t.tools.diagnosticsTitle}</h2>
            <p className="muted">{t.tools.diagnosticsDesc}</p>

            <div className="grid-cards" style={{ marginTop: 10 }}>
              <div className="stat-card">
                <span className="label">{t.tools.runtimePhaseLabel}</span>
                <div>
                  <span className={`pill ${phasePillClass}`} data-testid="tools-runtime-phase">
                    {phaseLabel}
                  </span>
                </div>
              </div>
              <div className="stat-card">
                <span className="label">{t.tools.gatewayLabel}</span>
                <code className="code-inline" data-testid="tools-gateway-url">
                  {runtime?.gateway_url || t.tools.notStarted}
                </code>
              </div>
              <div className="stat-card">
                <span className="label">{t.tools.agentLabel}</span>
                <span data-testid="tools-agent-mode">{formatLocalAgentLabel(runtime, t)}</span>
              </div>
              <div className="stat-card">
                <span className="label">{t.tools.logsDirLabel}</span>
                <code className="code-inline" data-testid="tools-logs-dir">
                  {runtime?.logs_dir || "~/.hydra/logs"}
                </code>
              </div>
            </div>

            {runtime?.last_error && (
              <div className="alert alert-danger" role="alert" data-testid="tools-runtime-error">
                <span>{runtime.last_error}</span>
              </div>
            )}

            <div className="row-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleOpenLogs()}
                data-testid="tools-open-logs-btn"
              >
                {t.tools.openLogsBtn}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleCopyDiagnostics()}
                data-testid="tools-copy-diagnostics-btn"
              >
                {t.tools.copyDiagnosticsBtn}
              </button>
            </div>
          </section>

          {/* 4. Local Runtime Safe Cleanup / Uninstall */}
          <LocalRuntimeUninstallCard
            t={t}
            onBanner={showBanner}
            initialInspection={initialUninstallInspection}
            skipAutoLoad={skipAutoLoad}
          />
        </>
      )}
    </div>
  );
}
