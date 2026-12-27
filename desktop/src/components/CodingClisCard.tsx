import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopMessages } from "../i18n/en";
import { allCodingClisMissing, redactProxyUrlForDisplay } from "../utils/companionHelpers";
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

export interface WindowsCliInstallGuideItem {
  id: string;
  command: string;
  requiresGitBash: boolean;
}

export interface CompanionBatchUpdateState {
  running: boolean;
  total: number;
  currentIndex: number;
  currentCli: string | null;
  succeeded: string[];
  failed: Array<{ cli: string; error: string }>;
  cancelled: boolean;
  skippedMajorCount: number;
  finished: boolean;
}

/**
 * Strictly allows only `https://` documentation links with a valid hostname.
 * Rejects `javascript:`, `data:`, `http:`, control characters, and malformed URLs.
 */
export function sanitizeSafeHttpsUrl(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function formatCliVersionBadge(rawVersion?: string): string {
  const firstLine = (rawVersion ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "";
  const match = firstLine.match(/\b(v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/i);
  if (match?.[1]) {
    const tok = match[1];
    return /^[vV]/.test(tok) ? `v${tok.slice(1)}` : `v${tok}`;
  }
  return firstLine.length > 24 ? `${firstLine.slice(0, 21)}...` : firstLine;
}

/**
 * Strict filter for Companion "Update All":
 * only installed, auto_package, no missing prereq, update_available, and patch/minor bump.
 * Never includes major, unknown, agy (guided_copy), or missing-prereq items.
 */
export function isSafeCompanionUpdateAllItem(item: CodingCliUpdateItem): boolean {
  return Boolean(
    item.installed &&
      item.install_strategy === "auto_package" &&
      !item.prereq_missing &&
      item.update_available &&
      (item.bump_kind === "patch" || item.bump_kind === "minor")
  );
}

export function selectSafeCompanionUpdateAll(
  clis: ReadonlyArray<CodingCliUpdateItem> | null | undefined
): CodingCliUpdateItem[] {
  if (!Array.isArray(clis)) return [];
  return clis.filter(isSafeCompanionUpdateAllItem);
}

export function countCompanionSkippedMajor(
  clis: ReadonlyArray<CodingCliUpdateItem> | null | undefined
): number {
  if (!Array.isArray(clis)) return 0;
  return clis.filter(
    (item) => item.installed && item.update_available && item.bump_kind === "major"
  ).length;
}

export function formatCompanionRelativeChecked(
  unixSec: number | undefined,
  t: DesktopMessages,
  nowMs: number = Date.now()
): string {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - Math.floor(unixSec));
  if (diffSec < 60) return t.codingClis.relJustNow;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}${t.codingClis.relMinutesSuffix}`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}${t.codingClis.relHoursSuffix}`;
  return `${Math.floor(hours / 24)}${t.codingClis.relDaysSuffix}`;
}

/**
 * Builds a zero-regression fallback snapshot from legacy `EnvironmentSnapshot.coding_clis`
 * and `cli_specs` before or when `check_coding_cli_updates` IPC is unavailable.
 */
export function buildFallbackCodingClisSnapshot(
  snapshot: EnvironmentSnapshot
): CodingCliUpdatesSnapshot {
  const specById = new Map((snapshot.cli_specs ?? []).map((s) => [s.id, s]));
  const proxyRaw = snapshot.companion_prefs?.update_proxy_url?.trim() ?? "";
  const proxyActive = Boolean(proxyRaw);

  const clis: CodingCliUpdateItem[] = (snapshot.coding_clis ?? []).map((c) => {
    const spec = specById.get(c.id);
    const isAgy = c.id === "agy";
    return {
      cli: c.id,
      display_name: spec?.display_name || c.id,
      installed: c.installed,
      binary_path: c.path || undefined,
      update_available: false,
      bump_kind: "none",
      check_status: isAgy ? "unsupported" : "unchecked",
      install_strategy: "guided_copy",
      guided_command: spec?.windows_install_command || undefined,
    };
  });

  return {
    platform: snapshot.platform || "unknown",
    checked_at: 0,
    update_available_count: 0,
    safe_update_available_count: 0,
    proxy_active: proxyActive,
    proxy_summary: proxyActive ? redactProxyUrlForDisplay(proxyRaw) : undefined,
    prereqs: {},
    clis,
  };
}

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
        setUpdatesSnap(res);
      } catch (err) {
        if (!mountedRef.current) return;
        if (!silent) {
          onBanner("error", String(err));
        }
      } finally {
        if (mountedRef.current) {
          setChecking(false);
        }
      }
    },
    [onBanner]
  );

  // Auto-load cached 24h update status on mount (silent fallback on legacy backend)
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
      const msg = String(err);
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
        {activeSnap.clis.map((item) => {
          const curVer = formatCliVersionBadge(item.version);
          const latestVer = formatCliVersionBadge(item.latest_version);
          const hasUpdate = Boolean(item.installed && item.update_available && latestVer);
          const isMajor = hasUpdate && item.bump_kind === "major";
          const isThisRunning = runningCli === item.cli;
          const canAutoPackage =
            item.install_strategy === "auto_package" && !item.prereq_missing;
          const isAgyManaged =
            item.cli === "agy" &&
            item.install_strategy === "guided_copy" &&
            item.check_status === "unsupported";
          const safeDocsUrl = sanitizeSafeHttpsUrl(item.docs_url);
          const safePrereqDocsUrl = sanitizeSafeHttpsUrl(item.prereq_docs_url);

          return (
            <li
              key={item.cli}
              className="coding-cli-row"
              data-testid={`companion-cli-row-${item.cli}`}
            >
              <div className="coding-cli-row-main">
                <div className="coding-cli-row-left">
                  <code>{item.cli}</code>
                  <span
                    className={`pill ${item.installed ? "pill-ok" : "pill-neutral"}`}
                    data-testid={`cli-pill-${item.cli}`}
                  >
                    {item.installed ? t.status.installed : t.status.optionalNotInstalled}
                  </span>

                  {hasUpdate ? (
                    <span
                      className={`pill ${isMajor ? "pill-warn" : "pill-info"}`}
                      data-testid={`companion-cli-update-badge-${item.cli}`}
                    >
                      {curVer || item.version} → {latestVer}
                    </span>
                  ) : curVer ? (
                    <span
                      className="pill pill-neutral"
                      data-testid={`companion-cli-version-${item.cli}`}
                    >
                      {curVer}
                    </span>
                  ) : null}

                  {isMajor && (
                    <span
                      className="pill pill-warn"
                      data-testid={`companion-cli-major-badge-${item.cli}`}
                    >
                      {t.codingClis.majorBadge}
                    </span>
                  )}

                  {isAgyManaged && (
                    <span
                      className="muted coding-cli-managed-note"
                      data-testid="companion-cli-managed-agy"
                    >
                      {t.codingClis.managedExternally}
                    </span>
                  )}
                </div>

                <div className="coding-cli-row-actions">
                  {canAutoPackage && (
                    <button
                      type="button"
                      className={`btn ${
                        hasUpdate && !isMajor ? "btn-primary" : "btn-secondary"
                      }`}
                      disabled={isBusy || checking}
                      onClick={() => handleCliActionClick(item)}
                      data-testid={`companion-cli-action-btn-${item.cli}`}
                    >
                      {isThisRunning
                        ? runningAction === "update"
                          ? t.codingClis.updatingBtn
                          : t.codingClis.installingBtn
                        : item.installed
                          ? t.codingClis.updateBtn
                          : t.codingClis.installBtn}
                    </button>
                  )}

                  {!canAutoPackage && item.guided_command && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        void handleCopyText(`guided-${item.cli}`, item.guided_command!)
                      }
                      data-testid={`companion-cli-copy-btn-${item.cli}`}
                    >
                      {copiedKey === `guided-${item.cli}`
                        ? t.copied
                        : t.codingClis.copyCommandBtn}
                    </button>
                  )}

                  {!canAutoPackage && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={checking || isBusy}
                      onClick={() => void fetchUpdates(true, false)}
                      data-testid={`companion-cli-redetect-btn-${item.cli}`}
                    >
                      {t.codingClis.redetectBtn}
                    </button>
                  )}

                  {safeDocsUrl && (
                    <a
                      href={safeDocsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="coding-cli-doc-link"
                      data-testid={`companion-cli-docs-${item.cli}`}
                    >
                      {t.codingClis.docsLink}
                    </a>
                  )}
                </div>
              </div>

              {item.prereq_missing && (
                <div
                  className="coding-cli-prereq-note"
                  data-testid={`companion-cli-prereq-missing-${item.cli}`}
                >
                  <span>
                    {item.prereq_missing === "node20"
                      ? t.codingClis.prereqMissingNode20
                      : item.prereq_hint ||
                        `${t.codingClis.prereqMissingFallback} ${item.prereq_missing}`}
                  </span>
                  {safePrereqDocsUrl && (
                    <a
                      href={safePrereqDocsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="coding-cli-doc-link"
                      data-testid={`companion-cli-prereq-docs-${item.cli}`}
                    >
                      {t.codingClis.installGuideLink}
                    </a>
                  )}
                </div>
              )}

              {!canAutoPackage && item.guided_command && (
                <code className="coding-cli-guided-cmd">{item.guided_command}</code>
              )}
            </li>
          );
        })}
      </ul>

      {/* Collapsible Live Install / Update Log Panel */}
      {progressEvent && (
        <div className="coding-cli-log-panel" data-testid="companion-cli-log-panel">
          <div className="coding-cli-log-header">
            <button
              type="button"
              className="coding-cli-log-toggle"
              aria-expanded={logExpanded}
              onClick={() => setLogExpanded((v) => !v)}
              data-testid="companion-cli-log-toggle"
            >
              <span>{logExpanded ? "▾" : "▸"}</span>
              <span>
                {t.codingClis.logToggleLabel}: <code>{progressEvent.cli}</code>
              </span>
              <span
                className={`pill ${
                  progressEvent.status === "succeeded"
                    ? "pill-ok"
                    : progressEvent.status === "failed"
                      ? "pill-warn"
                      : progressEvent.status === "running"
                        ? "pill-info"
                        : "pill-neutral"
                }`}
                data-testid="companion-cli-log-status"
              >
                {progressEvent.status === "running"
                  ? t.codingClis.logRunningStatus
                  : progressEvent.status === "succeeded"
                    ? t.codingClis.logSucceededStatus
                    : progressEvent.status === "canceled"
                      ? t.codingClis.logCanceledStatus
                      : t.codingClis.logFailedStatus}
              </span>
            </button>

            {progressEvent.status === "running" && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={cancelling}
                onClick={() => void handleCancelRunning()}
                data-testid="companion-cli-log-cancel-btn"
              >
                {cancelling ? t.codingClis.batchCancellingBtn : t.codingClis.batchCancelBtn}
              </button>
            )}
          </div>

          {logExpanded && (
            <div className="coding-cli-log-body">
              <pre className="coding-cli-log-pre" data-testid="companion-cli-log-output">
                {progressEvent.log_tail?.trim()
                  ? progressEvent.log_tail
                  : progressEvent.status === "running"
                    ? t.codingClis.logWaitingPlaceholder
                    : t.codingClis.logEmptyPlaceholder}
              </pre>
              {progressEvent.error && (
                <div className="alert alert-danger" style={{ marginTop: 6, marginBottom: 0 }}>
                  {progressEvent.error}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {allCodingClisMissing(snapshot) && (
        <div className="alert alert-info" style={{ marginTop: 10, marginBottom: 0 }}>
          {t.dashboard.codingClisAllMissingHint}
        </div>
      )}

      {isManaged && (
        <details
          className="advanced-details"
          style={{ marginTop: 10 }}
          data-testid="windows-cli-install-guides"
        >
          <summary>{t.dashboard.windowsCliInstallTitle}</summary>
          <div className="cli-guide-list">
            {windowsInstallGuides.map((guide) => (
              <div key={guide.id} className="cmd-box" style={{ margin: 0 }}>
                <div className="cmd-row">
                  <span>
                    <strong>{guide.id}:</strong> <code>{guide.command}</code>
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handleCopyText(`cli-${guide.id}`, guide.command)}
                  >
                    {copiedKey === `cli-${guide.id}` ? t.copied : t.copy}
                  </button>
                </div>
                {guide.requiresGitBash && (
                  <p className="muted" style={{ marginTop: 4, marginBottom: 0 }}>
                    {t.dashboard.kimiGitBashHint}
                  </p>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {/* Major Version Update Confirmation Modal */}
      {confirmMajorItem && (
        <div
          className="modal-backdrop"
          data-testid="companion-cli-major-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmMajorItem(null);
          }}
        >
          <div
            className="modal-sheet"
            role="alertdialog"
            aria-modal="true"
            data-testid="companion-cli-major-confirm"
          >
            <div className="modal-header">
              <strong>
                {t.codingClis.majorConfirmTitle}: {confirmMajorItem.display_name}
              </strong>
              <span className="pill pill-warn">{t.codingClis.majorBadge}</span>
            </div>
            <p className="muted" style={{ marginTop: 8 }}>
              {t.codingClis.majorConfirmDescPrefix} <strong>{confirmMajorItem.display_name}</strong>{" "}
              {t.codingClis.majorConfirmDescMiddle}{" "}
              <code>{formatCliVersionBadge(confirmMajorItem.version) || confirmMajorItem.version}</code>{" "}
              {t.codingClis.majorConfirmDescTo}{" "}
              <code>
                {formatCliVersionBadge(confirmMajorItem.latest_version) ||
                  confirmMajorItem.latest_version}
              </code>
              {t.codingClis.majorConfirmDescSuffix}
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setConfirmMajorItem(null)}
                data-testid="companion-cli-major-cancel-btn"
              >
                {t.codingClis.majorCancelBtn}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const target = confirmMajorItem;
                  setConfirmMajorItem(null);
                  void runSingleCliAction(target, "update");
                }}
                data-testid="companion-cli-major-confirm-btn"
              >
                {t.codingClis.majorConfirmBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
