import React, { useEffect, useRef, useState } from "react";
import { detectDefaultLocale, getMessages, type Locale } from "../i18n";
import {
  bootstrapDesktopWorkbench,
  isValidDesktopBootstrapUrl,
  listenDesktopPhase,
  openCompanionToolsWindow,
  openLogsFolder,
  retryDesktopWorkbench,
  type DesktopBootstrapResult,
  type DesktopRuntimePhase,
} from "../utils/tauriApi";

export type LauncherStageKey =
  | "preparing_binaries"
  | "starting_agent"
  | "starting_gateway"
  | "ready";

const LAUNCHER_STAGE_ORDER: readonly LauncherStageKey[] = [
  "preparing_binaries",
  "starting_agent",
  "starting_gateway",
  "ready",
];

export type LauncherStageStatus = "done" | "active" | "pending";

export function getLauncherStageStatus(
  currentPhase: string,
  stage: LauncherStageKey,
  lastActivePhase: LauncherStageKey = "preparing_binaries"
): LauncherStageStatus {
  const effectivePhase =
    currentPhase === "error" || currentPhase === "idle" ? lastActivePhase : currentPhase;
  const currentIdx = LAUNCHER_STAGE_ORDER.indexOf(effectivePhase as LauncherStageKey);
  const stageIdx = LAUNCHER_STAGE_ORDER.indexOf(stage);
  if (stageIdx < 0 || currentIdx < 0) {
    return "pending";
  }
  if (stageIdx < currentIdx) {
    return "done";
  }
  if (stageIdx === currentIdx) {
    return currentPhase === "error" ? "pending" : "active";
  }
  return "pending";
}

export interface DesktopBootstrapTracker {
  current: Promise<DesktopBootstrapResult> | null;
}

const defaultBootstrapTracker: DesktopBootstrapTracker = { current: null };

export interface ExecuteDesktopBootstrapOptions {
  retry?: boolean;
  bootstrapFn?: () => Promise<DesktopBootstrapResult>;
  retryFn?: () => Promise<DesktopBootstrapResult>;
  navigate: (url: string) => void;
  invalidUrlError: string;
  tracker?: DesktopBootstrapTracker;
  isCancelled?: () => boolean;
}

/**
 * Runs or coalesces desktop runtime bootstrap (React 18 StrictMode safe), validates
 * the loopback bootstrap URL strictly before navigation, and navigates once ready.
 */
export async function executeDesktopBootstrap(
  options: ExecuteDesktopBootstrapOptions
): Promise<DesktopBootstrapResult> {
  const tracker = options.tracker ?? defaultBootstrapTracker;
  const runFn = options.retry
    ? (options.retryFn ?? retryDesktopWorkbench)
    : (options.bootstrapFn ?? bootstrapDesktopWorkbench);

  let promise = !options.retry ? tracker.current : null;
  if (!promise) {
    const created = runFn();
    tracker.current = created;
    promise = created.finally(() => {
      if (tracker.current === created) {
        tracker.current = null;
      }
    });
  }

  const result = await promise;
  if (!isValidDesktopBootstrapUrl(result.bootstrap_url)) {
    throw new Error(options.invalidUrlError);
  }
  if (!options.isCancelled?.()) {
    options.navigate(result.bootstrap_url);
  }
  return result;
}

export interface DesktopLauncherViewProps {
  initialPhase?: DesktopRuntimePhase | string;
  initialError?: string | null;
  initialLocale?: Locale;
  autoStart?: boolean;
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return typeof err === "string" ? err : String(err);
}

export function DesktopLauncherView({
  initialPhase = "preparing_binaries",
  initialError = null,
  initialLocale,
  autoStart = true,
}: DesktopLauncherViewProps): React.ReactElement {
  const [locale, setLocale] = useState<Locale>(() => initialLocale ?? detectDefaultLocale());
  const [phase, setPhase] = useState<string>(initialPhase);
  const [lastActivePhase, setLastActivePhase] = useState<LauncherStageKey>(
    LAUNCHER_STAGE_ORDER.includes(initialPhase as LauncherStageKey)
      ? (initialPhase as LauncherStageKey)
      : "preparing_binaries"
  );
  const [error, setError] = useState<string | null>(initialError);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const msg = getMessages(locale);
  const invalidUrlErrorRef = useRef(msg.launcher.invalidBootstrapUrlError);
  invalidUrlErrorRef.current = msg.launcher.invalidBootstrapUrlError;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!autoStart) {
      return () => {
        mountedRef.current = false;
      };
    }

    let cancelled = false;
    let unlisten: (() => void) | null = null;

    void listenDesktopPhase((state) => {
      if (cancelled || !state?.phase) return;
      setPhase(state.phase);
      if (LAUNCHER_STAGE_ORDER.includes(state.phase as LauncherStageKey)) {
        setLastActivePhase(state.phase as LauncherStageKey);
      }
      if (state.phase === "error" && state.last_error) {
        setError(state.last_error);
      }
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Non-Tauri preview or test environment.
      });

    void executeDesktopBootstrap({
      retry: false,
      invalidUrlError: invalidUrlErrorRef.current,
      isCancelled: () => cancelled,
      navigate: (url) => {
        window.location.replace(url);
      },
    })
      .then(() => {
        if (!cancelled) {
          setPhase("ready");
          setLastActivePhase("ready");
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPhase("error");
          setError(formatError(err));
        }
      });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (unlisten) {
        unlisten();
      }
    };
  }, [autoStart]);

  async function handleRetry() {
    setRetrying(true);
    setError(null);
    setActionNotice(null);
    setPhase("preparing_binaries");
    setLastActivePhase("preparing_binaries");
    try {
      await executeDesktopBootstrap({
        retry: true,
        invalidUrlError: invalidUrlErrorRef.current,
        isCancelled: () => !mountedRef.current,
        navigate: (url) => {
          window.location.replace(url);
        },
      });
      if (mountedRef.current) {
        setPhase("ready");
        setLastActivePhase("ready");
      }
    } catch (err) {
      if (mountedRef.current) {
        setPhase("error");
        setError(formatError(err));
      }
    } finally {
      if (mountedRef.current) {
        setRetrying(false);
      }
    }
  }

  async function handleOpenLogs() {
    setActionNotice(null);
    try {
      await openLogsFolder();
    } catch (err) {
      if (mountedRef.current) {
        setActionNotice(formatError(err));
      }
    }
  }

  async function handleOpenAdvancedTools() {
    setActionNotice(null);
    try {
      await openCompanionToolsWindow();
    } catch (err) {
      if (mountedRef.current) {
        setActionNotice(formatError(err));
      }
    }
  }

  const stageLabels: Record<LauncherStageKey, string> = {
    preparing_binaries: msg.launcher.stageBinaries,
    starting_agent: msg.launcher.stageAgent,
    starting_gateway: msg.launcher.stageGateway,
    ready: msg.launcher.stageReady,
  };

  return (
    <div className="launcher-shell" data-testid="desktop-launcher-view">
      <div className="launcher-topbar">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setLocale((prev) => (prev === "en" ? "zh-CN" : "en"))}
        >
          {msg.langToggle}
        </button>
      </div>

      <main className="launcher-card" aria-live="polite">
        <div className="launcher-header">
          <div className="launcher-mark" aria-hidden="true">
            H
          </div>
          <div>
            <h1 className="launcher-title">
              {error ? msg.launcher.errorTitle : msg.launcher.title}
            </h1>
            <p className="launcher-subtitle">
              {error ? msg.launcher.errorHint : msg.launcher.subtitle}
            </p>
          </div>
        </div>

        <ol className="launcher-steps">
          {LAUNCHER_STAGE_ORDER.map((stageKey, index) => {
            const status = getLauncherStageStatus(phase, stageKey, lastActivePhase);
            const itemClass =
              status === "done"
                ? "launcher-step launcher-step-done"
                : status === "active"
                  ? "launcher-step launcher-step-active"
                  : "launcher-step";
            return (
              <li
                key={stageKey}
                className={itemClass}
                data-stage={stageKey}
                data-status={status}
              >
                <span className="launcher-step-dot" aria-hidden="true">
                  {status === "done" ? "✓" : index + 1}
                </span>
                <span>{stageLabels[stageKey]}</span>
              </li>
            );
          })}
        </ol>

        {error && (
          <div className="launcher-error-box" role="alert">
            <div className="launcher-error-title">{msg.launcher.errorTitle}</div>
            <pre className="launcher-error-detail">{error}</pre>
          </div>
        )}

        {actionNotice && (
          <div className="alert alert-warn" role="status">
            <span>{actionNotice}</span>
          </div>
        )}

        {error && (
          <div className="launcher-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={retrying}
              onClick={handleRetry}
            >
              {retrying ? msg.launcher.retryingBtn : msg.launcher.retryBtn}
            </button>
            <button type="button" className="btn btn-secondary" onClick={handleOpenLogs}>
              {msg.launcher.openLogsBtn}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleOpenAdvancedTools}
            >
              {msg.launcher.openAdvancedBtn}
            </button>
          </div>
        )}

        <p className="launcher-footer-note">{msg.launcher.trayKeepAliveHint}</p>
      </main>
    </div>
  );
}
