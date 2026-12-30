import React, { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import {
  inspectLocalUninstallTargets,
  runLocalUninstall,
  type LocalUninstallInspection,
  type LocalUninstallOptions,
  type LocalUninstallResult,
  type UninstallOutcomeEntry,
} from "../utils/tauriApi";

export const UNINSTALL_CONFIRM_PHRASE = "UNINSTALL";

export function canExecuteLocalUninstall(params: {
  removeServices: boolean;
  removeCliBinaries: boolean;
  removeDataDir: boolean;
  confirmPhrase: string;
}): boolean {
  if (!params.removeServices && !params.removeCliBinaries && !params.removeDataDir) {
    return false;
  }
  if (params.removeDataDir) {
    return params.confirmPhrase.trim() === UNINSTALL_CONFIRM_PHRASE;
  }
  return true;
}

export function buildLocalUninstallPayload(params: {
  removeServices: boolean;
  removeCliBinaries: boolean;
  removeDataDir: boolean;
  confirmPhrase: string;
}): LocalUninstallOptions {
  return {
    remove_services: params.removeServices,
    remove_cli_binaries: params.removeCliBinaries,
    remove_data_dir: params.removeDataDir,
    confirm_phrase: params.removeDataDir ? params.confirmPhrase.trim() : undefined,
  };
}

export async function runSingleFlightUninstall(params: {
  inFlightRef: { current: boolean };
  canExecute: boolean;
  payload: LocalUninstallOptions;
  executeFn: (opts: LocalUninstallOptions) => Promise<LocalUninstallResult>;
  onStart: () => void;
  onSuccess: (res: LocalUninstallResult) => Promise<void> | void;
  onError: (err: unknown) => void;
  onFinally: () => void;
}): Promise<boolean> {
  if (!params.canExecute || params.inFlightRef.current) {
    return false;
  }
  params.inFlightRef.current = true;
  params.onStart();
  try {
    const res = await params.executeFn(params.payload);
    await params.onSuccess(res);
    return true;
  } catch (err) {
    params.onError(err);
    return false;
  } finally {
    params.inFlightRef.current = false;
    params.onFinally();
  }
}

export function resolveLocalizedNextSteps(
  platform: string | undefined,
  fallbackSteps: string[],
  t: DesktopMessages
): string[] {
  switch (platform) {
    case "macos":
      return [t.uninstall.nextStepMacosQuit, t.uninstall.nextStepMacosApp];
    case "windows":
      return [t.uninstall.nextStepWindowsQuit, t.uninstall.nextStepWindowsApps];
    case "linux":
      return [t.uninstall.nextStepLinuxQuit, t.uninstall.nextStepLinuxPkg];
    default:
      return fallbackSteps.length > 0 ? fallbackSteps : [t.uninstall.nextStepGeneric];
  }
}

export interface LocalRuntimeUninstallCardProps {
  t: DesktopMessages;
  onBanner: (kind: "ok" | "error", text: string) => void;
  initialInspection?: LocalUninstallInspection | null;
  initialResult?: LocalUninstallResult | null;
  initialConfirming?: boolean;
  initialRemoveDataDir?: boolean;
  skipAutoLoad?: boolean;
}

function OutcomeGroup({
  title,
  pillClass,
  items,
  testId,
}: {
  title: string;
  pillClass: string;
  items: UninstallOutcomeEntry[];
  testId: string;
}): React.ReactElement | null {
  if (items.length === 0) return null;
  return (
    <div style={{ marginTop: 8 }} data-testid={testId}>
      <div className="row-actions" style={{ marginBottom: 4 }}>
        <span className={`pill ${pillClass}`}>
          {title} ({items.length})
        </span>
      </div>
      <ul className="check-list">
        {items.map((item, idx) => (
          <li key={`${item.kind}-${item.target}-${idx}`} className="muted">
            <code className="code-inline">{item.target}</code> — {item.detail}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LocalRuntimeUninstallCard({
  t,
  onBanner,
  initialInspection = null,
  initialResult = null,
  initialConfirming = false,
  initialRemoveDataDir = false,
  skipAutoLoad = false,
}: LocalRuntimeUninstallCardProps): React.ReactElement {
  const [inspection, setInspection] = useState<LocalUninstallInspection | null>(initialInspection);
  const [scanning, setScanning] = useState<boolean>(!skipAutoLoad && initialInspection === null);
  const [running, setRunning] = useState<boolean>(false);
  const [removeServices, setRemoveServices] = useState<boolean>(true);
  const [removeCliBinaries, setRemoveCliBinaries] = useState<boolean>(true);
  const [removeDataDir, setRemoveDataDir] = useState<boolean>(initialRemoveDataDir);
  const [confirming, setConfirming] = useState<boolean>(initialConfirming);
  const [confirmPhrase, setConfirmPhrase] = useState<string>("");
  const [result, setResult] = useState<LocalUninstallResult | null>(initialResult);
  const mountedRef = useRef(true);
  const runningRef = useRef(false);

  const loadInspection = useCallback(async () => {
    setScanning(true);
    try {
      const next = await inspectLocalUninstallTargets();
      if (mountedRef.current) {
        setInspection(next);
      }
    } catch (err) {
      onBanner("error", err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setScanning(false);
      }
    }
  }, [onBanner]);

  useEffect(() => {
    mountedRef.current = true;
    if (!skipAutoLoad) {
      void loadInspection();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [skipAutoLoad, loadInspection]);

  const anySelected = removeServices || removeCliBinaries || removeDataDir;
  const canExecute = canExecuteLocalUninstall({
    removeServices,
    removeCliBinaries,
    removeDataDir,
    confirmPhrase,
  });

  const handleToggleDataDir = (checked: boolean) => {
    setRemoveDataDir(checked);
    if (!checked) {
      setConfirmPhrase("");
    }
  };

  const handleExecute = async () => {
    if (!canExecute || running || runningRef.current) return;
    const payload = buildLocalUninstallPayload({
      removeServices,
      removeCliBinaries,
      removeDataDir,
      confirmPhrase,
    });
    await runSingleFlightUninstall({
      inFlightRef: runningRef,
      canExecute,
      payload,
      executeFn: runLocalUninstall,
      onStart: () => setRunning(true),
      onSuccess: async (res) => {
        if (!mountedRef.current) return;
        setResult(res);
        setConfirming(false);
        setConfirmPhrase("");
        setRemoveDataDir(false);
        onBanner(
          res.errors.length > 0 ? "error" : "ok",
          res.errors.length > 0 ? t.uninstall.doneWithErrorsNotice : t.uninstall.doneNotice
        );
        await loadInspection();
      },
      onError: (err) => {
        onBanner("error", err instanceof Error ? err.message : String(err));
      },
      onFinally: () => {
        if (mountedRef.current) {
          setRunning(false);
        }
      },
    });
  };

  const activePlatform = result?.platform ?? inspection?.platform;
  const fallbackNextSteps = result?.next_steps ?? inspection?.next_steps ?? [];
  const nextSteps =
    activePlatform || fallbackNextSteps.length > 0
      ? resolveLocalizedNextSteps(activePlatform, fallbackNextSteps, t)
      : [];

  return (
    <section className="card" data-testid="local-uninstall-card">
      <div className="update-row">
        <div>
          <h2>{t.uninstall.title}</h2>
          <p className="muted">{t.uninstall.desc}</p>
        </div>
        <div className="row-actions">
          {inspection?.sandboxed && (
            <span className="pill pill-warn" data-testid="uninstall-sandbox-badge">
              {t.uninstall.sandboxBadge}
            </span>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            disabled={scanning || running}
            onClick={() => void loadInspection()}
            data-testid="uninstall-rescan-btn"
          >
            {t.uninstall.rescanBtn}
          </button>
        </div>
      </div>

      {scanning && !inspection ? (
        <p className="muted">{t.uninstall.scanning}</p>
      ) : (
        <>
          <div className="uninstall-section" data-testid="uninstall-managed-targets">
            <strong>{t.uninstall.managedSectionTitle}</strong>
            <div style={{ marginTop: 8 }}>
              <span className="label">{t.uninstall.servicesLabel}</span>
              {inspection && inspection.services.length > 0 ? (
                <ul className="check-list" style={{ marginTop: 4 }}>
                  {inspection.services.map((svc) => (
                    <li key={svc.path} className="row-actions">
                      <span className={`pill ${svc.running ? "pill-ok" : "pill-neutral"}`}>
                        {svc.running ? t.uninstall.serviceRunning : t.uninstall.serviceStopped}
                      </span>
                      <span>
                        <strong>{svc.name}</strong> ({svc.manager}) —{" "}
                        <code className="code-inline">{svc.path}</code>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">{t.uninstall.noneDetected}</p>
              )}
            </div>

            <div style={{ marginTop: 8 }}>
              <span className="label">{t.uninstall.binariesLabel}</span>
              {inspection && inspection.cli_binaries.length > 0 ? (
                <ul className="check-list" style={{ marginTop: 4 }}>
                  {inspection.cli_binaries.map((bin) => (
                    <li key={bin.path} className="muted">
                      <strong>{bin.name}</strong> — <code className="code-inline">{bin.path}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">{t.uninstall.noneDetected}</p>
              )}
            </div>
          </div>

          <div className="uninstall-section" data-testid="uninstall-data-summary">
            <div className="row-actions">
              <strong>{t.uninstall.dataSectionTitle}</strong>
              <span className="pill pill-ok" data-testid="uninstall-preserved-badge">
                {t.uninstall.preservedByDefaultBadge}
              </span>
            </div>
            <p className="muted">
              <code className="code-inline">{inspection?.data_dir.path ?? "~/.hydra"}</code>
              {inspection?.data_dir.exists
                ? ` (${inspection.data_dir.item_count} ${t.uninstall.dataItemsCount})`
                : ` — ${t.uninstall.dataNotFound}`}
            </p>
            {inspection?.data_dir.notable_entries &&
              inspection.data_dir.notable_entries.length > 0 && (
                <div className="row-actions" style={{ marginBottom: 4 }}>
                  {inspection.data_dir.notable_entries.map((entry) => (
                    <span key={entry} className="pill pill-neutral">
                      {entry}
                    </span>
                  ))}
                </div>
              )}
            <p className="muted">{t.uninstall.dataPreservedHint}</p>
          </div>

          <div className="uninstall-options">
            <label className="uninstall-check-row">
              <input
                type="checkbox"
                checked={removeServices}
                disabled={running}
                onChange={(e) => setRemoveServices(e.target.checked)}
                data-testid="uninstall-opt-services"
              />
              <span>{t.uninstall.optionServices}</span>
            </label>
            <label className="uninstall-check-row">
              <input
                type="checkbox"
                checked={removeCliBinaries}
                disabled={running}
                onChange={(e) => setRemoveCliBinaries(e.target.checked)}
                data-testid="uninstall-opt-binaries"
              />
              <span>{t.uninstall.optionBinaries}</span>
            </label>
            <label className="uninstall-check-row">
              <input
                type="checkbox"
                checked={removeDataDir}
                disabled={running}
                onChange={(e) => handleToggleDataDir(e.target.checked)}
                data-testid="uninstall-opt-data-dir"
              />
              <span>{t.uninstall.optionDataDir}</span>
            </label>
          </div>

          {!confirming ? (
            <div className="row-actions" style={{ marginTop: 10 }}>
              <button
                type="button"
                className={removeDataDir ? "btn btn-danger" : "btn btn-secondary"}
                disabled={!anySelected || running}
                onClick={() => setConfirming(true)}
                data-testid="uninstall-review-btn"
              >
                {t.uninstall.reviewBtn}
              </button>
            </div>
          ) : (
            <div className="uninstall-confirm-box" data-testid="uninstall-confirm-box">
              <strong>{t.uninstall.confirmTitle}</strong>
              {removeDataDir ? (
                <>
                  <div
                    className="alert alert-danger"
                    role="alert"
                    style={{ marginBottom: 0 }}
                    data-testid="uninstall-danger-warning"
                  >
                    <span>{t.uninstall.confirmDangerWarning}</span>
                  </div>
                  <label className="form-grid" style={{ marginTop: 2 }}>
                    <span>{t.uninstall.confirmPhraseLabel}</span>
                    <input
                      type="text"
                      value={confirmPhrase}
                      placeholder={t.uninstall.confirmPhrasePlaceholder}
                      disabled={running}
                      onChange={(e) => setConfirmPhrase(e.target.value)}
                      data-testid="uninstall-confirm-phrase-input"
                    />
                  </label>
                </>
              ) : (
                <p className="muted">{t.uninstall.confirmSafeSummary}</p>
              )}

              <div className="row-actions">
                <button
                  type="button"
                  className={removeDataDir ? "btn btn-danger" : "btn btn-primary"}
                  disabled={!canExecute || running}
                  onClick={() => void handleExecute()}
                  data-testid="uninstall-execute-btn"
                >
                  {running
                    ? t.uninstall.executingBtn
                    : removeDataDir
                      ? t.uninstall.executeDangerBtn
                      : t.uninstall.executeBtn}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={running}
                  onClick={() => {
                    setConfirming(false);
                    setConfirmPhrase("");
                  }}
                  data-testid="uninstall-cancel-btn"
                >
                  {t.uninstall.cancelBtn}
                </button>
              </div>
            </div>
          )}

          {result && (
            <div className="cmd-box" style={{ marginTop: 12 }} data-testid="uninstall-result-box">
              <strong>{t.uninstall.resultTitle}</strong>
              <OutcomeGroup
                title={t.uninstall.resultRemoved}
                pillClass="pill-ok"
                items={result.removed}
                testId="uninstall-result-removed"
              />
              <OutcomeGroup
                title={t.uninstall.resultPreserved}
                pillClass="pill-info"
                items={result.preserved}
                testId="uninstall-result-preserved"
              />
              <OutcomeGroup
                title={t.uninstall.resultSkipped}
                pillClass="pill-neutral"
                items={result.skipped}
                testId="uninstall-result-skipped"
              />
              <OutcomeGroup
                title={t.uninstall.resultErrors}
                pillClass="pill-danger"
                items={result.errors}
                testId="uninstall-result-errors"
              />
            </div>
          )}

          {nextSteps.length > 0 && (
            <div className="uninstall-section" data-testid="uninstall-next-steps">
              <span className="label">{t.uninstall.nextStepsTitle}</span>
              <ol style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {nextSteps.map((step) => (
                  <li key={step} className="muted">
                    {step}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
    </section>
  );
}
