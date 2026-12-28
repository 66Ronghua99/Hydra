import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { allCodingClisMissing } from "../utils/companionHelpers";
import {
  cancelCodingCliInstall,
  checkCodingCliUpdates,
  installOrUpdateCodingCli,
  listenCodingCliInstallProgress,
  type CodingCliInstallProgressEvent,
  type CodingCliUpdateItem,
  type CodingCliUpdatesSnapshot,
  type EnvironmentSnapshot,
} from "../utils/tauriApi";
import {
  buildFallbackCodingClisSnapshot,
  countCompanionSkippedMajor,
  formatCliVersionBadge,
  formatCompanionRelativeChecked,
  selectSafeCompanionUpdateAll,
  type CompanionBatchUpdateState,
  type WindowsCliInstallGuideItem,
} from "./codingClisHelpers";
import { CodingCliRow } from "./CodingCliRow";
import {
  CodingCliLogPanel,
  CodingCliMajorConfirmModal,
  CodingCliWindowsGuides,
} from "./CodingCliAuxPanels";

export {
  buildFallbackCodingClisSnapshot,
  countCompanionSkippedMajor,
  formatCliVersionBadge,
  formatCompanionRelativeChecked,
  sanitizeSafeHttpsUrl,
  selectSafeCompanionUpdateAll,
  type CompanionBatchUpdateState,
  type WindowsCliInstallGuideItem,
} from "./codingClisHelpers";

export interface CodingClisCardProps {
  snapshot: EnvironmentSnapshot;
  isManaged: boolean;
  windowsInstallGuides: WindowsCliInstallGuideItem[];
  t: DesktopMessages;
  onBanner: (kind: "ok" | "error", text: string) => void;
  onRefresh: () => Promise<void>;
  initialUpdatesSnapshot?: CodingCliUpdatesSnapshot | null;
  skipAutoCheck?: boolean;
}

export function CodingClisCard({
  snapshot,
  isManaged,
  windowsInstallGuides,
  t,
  onBanner,
  onRefresh,
  initialUpdatesSnapshot = null,
  skipAutoCheck = false,
}: CodingClisCardProps) {
  const fallbackSnap = useMemo(() => buildFallbackCodingClisSnapshot(snapshot), [snapshot]);

  const [updatesSnap, setUpdatesSnap] = useState<CodingCliUpdatesSnapshot | null>(
    initialUpdatesSnapshot
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [runningCli, setRunningCli] = useState<string | null>(null);
  const [runningAction, setRunningAction] = useState<"install" | "update" | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [batchState, setBatchState] = useState<CompanionBatchUpdateState | null>(null);
  const [confirmMajorItem, setConfirmMajorItem] = useState<CodingCliUpdateItem | null>(null);
  const [progressEvent, setProgressEvent] = useState<CodingCliInstallProgressEvent | null>(null);
  const [logExpanded, setLogExpanded] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const batchCancelRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialProvidedRef = useRef(initialUpdatesSnapshot !== null || skipAutoCheck);

  const activeSnap = updatesSnap ?? fallbackSnap;
  const activeSnapRef = useRef(activeSnap);
  activeSnapRef.current = activeSnap;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batchCancelRef.current = true;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Subscribe to Tauri "coding-cli-install-progress" streaming events
  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void listenCodingCliInstallProgress((ev) => {
      if (!active || !mountedRef.current) return;
      setProgressEvent(ev);
      if (ev.status === "running" || ev.status === "failed") {
        setLogExpanded(true);
      }
    })
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Non-Tauri / test environment without event bridge
      });

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const fetchUpdates = useCallback(
    async (forceRefresh: boolean, silent = false) => {
      setChecking(true);
      try {
        const res = await checkCodingCliUpdates(forceRefresh);
        if (!mountedRef.current) return;
        setLoadError(null);
        setUpdatesSnap(res);
      } catch (err) {
        if (!mountedRef.current) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        setLoadError(errMsg);
        if (!silent) {
          onBanner("error", errMsg);
        }
      } finally {
        if (mountedRef.current) {
          setChecking(false);
        }
      }
    },
    [onBanner]
  );

  // Auto-load cached 24h update status on mount; surface errors inline with retry
  // rather than silently degrading every CLI to guided_copy.
  useEffect(() => {
    if (initialProvidedRef.current) return;
    initialProvidedRef.current = true;
    void fetchUpdates(false, true);
  }, [fetchUpdates]);

  // Escape closes Major confirmation dialog
  useEffect(() => {
    if (!confirmMajorItem || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setConfirmMajorItem(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmMajorItem]);

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedKey(null);
      }, 1800);
    } catch {
      // Clipboard unavailable in headless environments
    }
  };

  const runSingleCliAction = async (
    item: CodingCliUpdateItem,
    action: "install" | "update"
  ) => {
    if (runningCli || batchState?.running) return;
    setRunningCli(item.cli);
    setRunningAction(action);
    setLogExpanded(true);
    setProgressEvent({
      cli: item.cli,
      action,
      status: "running",
      log_tail: "",
    });
    try {
      const res = await installOrUpdateCodingCli({
        cli: item.cli,
        action,
        useProxy: activeSnapRef.current.proxy_active,
      });
      if (!mountedRef.current) return;
      setProgressEvent({
        cli: res.cli || item.cli,
        action: res.action || action,
        status: res.status,
        log_tail: res.log_tail ?? "",
        error: res.error,
        exit_code: res.exit_code,
      });
      if (res.snapshot) {
        setLoadError(null);
        setUpdatesSnap(res.snapshot);
      } else if (res.ok) {
        await fetchUpdates(false, true);
      }
      if (res.ok) {
        await onRefresh();
      } else if (res.status === "failed" && res.error) {
        onBanner("error", res.error);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setProgressEvent((prev) => ({
        cli: item.cli,
        action,
        status: "failed",
        log_tail: prev?.log_tail ?? "",
        error: msg,
      }));
      onBanner("error", msg);
    } finally {
      if (mountedRef.current) {
        setRunningCli(null);
        setRunningAction(null);
      }
    }
  };

  const handleCliActionClick = (item: CodingCliUpdateItem) => {
    if (runningCli || batchState?.running) return;
    const action: "install" | "update" = item.installed ? "update" : "install";
    if (action === "update" && item.update_available && item.bump_kind === "major") {
      setConfirmMajorItem(item);
      return;
    }
    void runSingleCliAction(item, action);
  };

  const handleUpdateAll = async () => {
    if (runningCli || batchState?.running) return;
    const snap = activeSnapRef.current;
    const targets = selectSafeCompanionUpdateAll(snap.clis);
    if (targets.length === 0) return;

    const skippedMajorCount = countCompanionSkippedMajor(snap.clis);
    batchCancelRef.current = false;
    const succeeded: string[] = [];
    const failed: Array<{ cli: string; error: string }> = [];
    let cancelled = false;

    setLogExpanded(true);
    setBatchState({
      running: true,
      total: targets.length,
      currentIndex: 0,
      currentCli: targets[0]!.cli,
      succeeded: [],
      failed: [],
      cancelled: false,
      skippedMajorCount,
      finished: false,
    });

    for (let i = 0; i < targets.length; i++) {
      if (!mountedRef.current || batchCancelRef.current) {
        cancelled = true;
        break;
      }
      const item = targets[i]!;
      setRunningCli(item.cli);
      setRunningAction("update");
      setBatchState({
        running: true,
        total: targets.length,
        currentIndex: i,
        currentCli: item.cli,
        succeeded: [...succeeded],
        failed: [...failed],
        cancelled: false,
        skippedMajorCount,
        finished: false,
      });
      setProgressEvent({
        cli: item.cli,
        action: "update",
        status: "running",
        log_tail: "",
      });

      try {
        const res = await installOrUpdateCodingCli({
          cli: item.cli,
          action: "update",
          useProxy: activeSnapRef.current.proxy_active,
        });
        if (!mountedRef.current) return;
        setProgressEvent({
          cli: res.cli || item.cli,
          action: "update",
          status: res.status,
          log_tail: res.log_tail ?? "",
          error: res.error,
          exit_code: res.exit_code,
        });
        if (res.snapshot) {
          setLoadError(null);
          setUpdatesSnap(res.snapshot);
        }
        if (res.status === "canceled" || batchCancelRef.current) {
          cancelled = true;
          break;
        }
        if (res.ok && res.status === "succeeded") {
          succeeded.push(item.cli);
        } else {
          failed.push({
            cli: item.cli,
            error: res.error || t.codingClis.logFailedStatus,
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (batchCancelRef.current) {
          cancelled = true;
          break;
        }
        failed.push({ cli: item.cli, error: String(err) });
      }
    }

    if (!mountedRef.current) return;
    setRunningCli(null);
    setRunningAction(null);
    setBatchState({
      running: false,
      total: targets.length,
      currentIndex: targets.length,
      currentCli: null,
      succeeded,
      failed,
      cancelled,
      skippedMajorCount,
      finished: true,
    });
    if (succeeded.length > 0) {
      await onRefresh();
    }
  };

  const handleCancelRunning = async () => {
    batchCancelRef.current = true;
    setCancelling(true);
    setBatchState((prev) =>
      prev
        ? {
            ...prev,
            running: false,
            currentCli: null,
            cancelled: true,
            finished: true,
          }
        : null
    );
    try {
      await cancelCodingCliInstall();
    } catch (err) {
      if (mountedRef.current) {
        onBanner("error", String(err));
      }
    } finally {
      if (mountedRef.current) {
        setCancelling(false);
      }
    }
  };

  const safeTargets = selectSafeCompanionUpdateAll(activeSnap.clis);
  const safeCount = safeTargets.length;
  const skippedMajorCount = countCompanionSkippedMajor(activeSnap.clis);
  const totalUpdatesCount = activeSnap.clis.filter(
    (c) => c.installed && c.update_available
  ).length;
  const relChecked = formatCompanionRelativeChecked(activeSnap.checked_at, t);
  const prereqKeys = (["node", "npm", "uv"] as const).filter(
    (k) => activeSnap.prereqs && activeSnap.prereqs[k] !== undefined
  );

  const isBusy = Boolean(runningCli) || Boolean(batchState?.running);

  return (
    <section className="card" data-testid="coding-clis-card">
      {/* Header Row */}
      <div className="coding-clis-header">
        <div className="coding-clis-title-group">
          <h2>{t.dashboard.codingClisTitle}</h2>
          <div className="coding-clis-meta">
            {totalUpdatesCount > 0 && (
              <span className="pill pill-info" data-testid="companion-cli-updates-count">
                {totalUpdatesCount === 1
                  ? t.codingClis.updateAvailableOne
                  : `${totalUpdatesCount} ${t.codingClis.updatesAvailableLabel}`}
              </span>
            )}
            {skippedMajorCount > 0 && (
              <span
                className="pill pill-warn"
                data-testid="companion-cli-skipped-major"
                title={t.codingClis.skippedMajorHint}
              >
                {skippedMajorCount === 1
                  ? t.codingClis.skippedMajorOne
                  : `${skippedMajorCount} ${t.codingClis.skippedMajorMany}`}
              </span>
            )}
            <span
              className={`pill ${activeSnap.proxy_active ? "pill-info" : "pill-neutral"}`}
              data-testid="companion-cli-proxy-badge"
            >
              {activeSnap.proxy_active
                ? `${t.codingClis.proxyViaLabel}: ${activeSnap.proxy_summary || ""}`
                : t.codingClis.proxyDirectLabel}
            </span>
            {relChecked && (
              <span className="muted coding-clis-checked-at" data-testid="companion-cli-checked-at">
                {t.codingClis.lastCheckedPrefix} {relChecked}
              </span>
            )}
          </div>
        </div>

        <div className="row-actions">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={checking || isBusy}
            onClick={() => void fetchUpdates(true, false)}
            data-testid="companion-cli-check-updates-btn"
          >
            {checking ? t.codingClis.checkingUpdatesBtn : t.codingClis.checkUpdatesBtn}
          </button>

          {totalUpdatesCount > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={safeCount === 0 || isBusy || checking}
              title={safeCount === 0 ? t.codingClis.skippedMajorHint : undefined}
              onClick={() => void handleUpdateAll()}
              data-testid="companion-cli-update-all-btn"
            >
              {t.codingClis.updateAllBtn} ({safeCount})
            </button>
          )}
        </div>
      </div>

      {/* Inline retryable error bar when agent-server cli-admin probe fails */}
      {loadError && (
        <div
          className="alert alert-danger coding-clis-batch-bar"
          role="alert"
          data-testid="companion-cli-load-error"
        >
          <span>
            <strong>{t.codingClis.loadErrorPrefix}</strong> {loadError}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={checking || isBusy}
            onClick={() => void fetchUpdates(true, false)}
            data-testid="companion-cli-load-retry-btn"
          >
            {t.codingClis.retryBtn}
          </button>
        </div>
      )}

      {/* Prerequisite tools summary strip (when reported by backend) */}
      {prereqKeys.length > 0 && (
        <div className="coding-clis-prereqs" data-testid="companion-cli-prereqs">
          <span className="muted">{t.codingClis.prereqsLabel}:</span>
          {prereqKeys.map((key) => {
            const p = activeSnap.prereqs[key]!;
            const ver = formatCliVersionBadge(p.version);
            return (
              <span
                key={key}
                className={`pill ${p.available ? "pill-ok" : "pill-neutral"}`}
                data-testid={`companion-cli-prereq-${key}`}
                title={p.path || undefined}
              >
                {key}
                {p.available && ver ? ` ${ver}` : ""}
              </span>
            );
          })}
        </div>
      )}

      {/* Batch Update Progress / Summary Banner */}
      {batchState && (
        <div
          className={`alert ${
            batchState.running
              ? "alert-info"
              : batchState.failed.length > 0
                ? "alert-warn"
                : "alert-ok"
          } coding-clis-batch-bar`}
          role="status"
          data-testid="companion-cli-batch-bar"
        >
          <span>
            {batchState.running
              ? `${t.codingClis.batchUpdatingPrefix} ${Math.min(
                  batchState.currentIndex + 1,
                  batchState.total
                )}/${batchState.total}: ${batchState.currentCli ?? ""}...`
              : batchState.cancelled
                ? `${t.codingClis.batchSummaryCancelled} (${batchState.succeeded.length} ${t.codingClis.batchSummaryUpdated})`
                : batchState.failed.length > 0
                  ? `${batchState.succeeded.length} ${t.codingClis.batchSummaryUpdated} · ${batchState.failed.length} ${t.codingClis.batchSummaryFailed}`
                  : `${batchState.succeeded.length} ${t.codingClis.batchSummaryUpdated}`}
          </span>
          {batchState.running ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={cancelling}
              onClick={() => void handleCancelRunning()}
              data-testid="companion-cli-batch-cancel-btn"
            >
              {cancelling ? t.codingClis.batchCancellingBtn : t.codingClis.batchCancelBtn}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setBatchState(null)}
              data-testid="companion-cli-batch-dismiss-btn"
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* CLI Rows */}
      <ul className="check-list coding-clis-rows" data-testid="coding-clis-list">
        {activeSnap.clis.map((item) => (
          <CodingCliRow
            key={item.cli}
            item={item}
            t={t}
            isBusy={isBusy}
            checking={checking}
            isThisRunning={runningCli === item.cli}
            runningAction={runningAction}
            copiedKey={copiedKey}
            onActionClick={handleCliActionClick}
            onCopyText={(key, text) => void handleCopyText(key, text)}
            onRedetect={() => void fetchUpdates(true, false)}
          />
        ))}
      </ul>

      {/* Collapsible Live Install / Update Log Panel */}
      {progressEvent && (
        <CodingCliLogPanel
          progressEvent={progressEvent}
          logExpanded={logExpanded}
          cancelling={cancelling}
          t={t}
          onToggleExpanded={() => setLogExpanded((v) => !v)}
          onCancel={() => void handleCancelRunning()}
        />
      )}

      {allCodingClisMissing(snapshot) && (
        <div className="alert alert-info" style={{ marginTop: 10, marginBottom: 0 }}>
          {t.dashboard.codingClisAllMissingHint}
        </div>
      )}

      {isManaged && (
        <CodingCliWindowsGuides
          guides={windowsInstallGuides}
          copiedKey={copiedKey}
          t={t}
          onCopyText={(key, text) => void handleCopyText(key, text)}
        />
      )}

      {/* Major Version Update Confirmation Modal */}
      {confirmMajorItem && (
        <CodingCliMajorConfirmModal
          item={confirmMajorItem}
          t={t}
          onCancel={() => setConfirmMajorItem(null)}
          onConfirm={() => {
            const target = confirmMajorItem;
            setConfirmMajorItem(null);
            void runSingleCliAction(target, "update");
          }}
        />
      )}
    </section>
  );
}
