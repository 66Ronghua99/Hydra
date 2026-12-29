import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import {
  ActionDismissMemoryCandidate,
  ActionPromoteMemoryCandidate,
  ActionRollbackMemoryRevision,
  type DismissMemoryCandidateResponse,
  type HydraClient,
  type MemoryCandidate,
  type MemoryRevision,
  type PromoteMemoryCandidateResponse,
  type RollbackMemoryRevisionResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction, formatRelativeTime } from "./coworkerUtils.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export interface CoworkerMemoryPanelsProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworkerId: string;
  scopeRoot: string;
  writesDisabled?: boolean;
  /** Increment when parent saves MEMORY.md so revision history reloads cleanly. */
  refreshSignal?: number;
  onMemoryContentChanged: (nextMemoryMd: string, notice: string) => void;
  onPendingCountChange?: (count: number) => void;
  onRequestUnlock: () => void;
}

export function CoworkerMemoryPanels({
  client,
  vault,
  machineId,
  coworkerId,
  scopeRoot,
  writesDisabled = false,
  refreshSignal = 0,
  onMemoryContentChanged,
  onPendingCountChange,
  onRequestUnlock,
}: CoworkerMemoryPanelsProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [candidates, setCandidates] = useState<MemoryCandidate[]>([]);
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [busyCandidateId, setBusyCandidateId] = useState<number | null>(null);

  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [revisions, setRevisions] = useState<MemoryRevision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  const [pendingRestoreRev, setPendingRestoreRev] = useState<MemoryRevision | null>(null);
  const [error, setError] = useState("");

  const candSeqRef = useRef(0);
  const revSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const targetKey = `${machineId}::${scopeRoot}::${coworkerId}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  onPendingCountChangeRef.current = onPendingCountChange;

  const loadCandidates = useCallback(async () => {
    if (!machineId || typeof client.listMemoryCandidates !== "function") return;
    const seq = ++candSeqRef.current;
    setLoadingCandidates(true);
    try {
      const resp = await client.listMemoryCandidates(machineId, {
        scope_root: scopeRoot || undefined,
        coworker_id: coworkerId,
        status: "pending",
      });
      if (seq !== candSeqRef.current) return;
      if (resp.error) {
        setError(resp.error.message);
        return;
      }
      setCandidates(resp.payload?.candidates ?? []);
      setCandidatesLoaded(true);
    } catch {
      // Ignore transient load error if drawer closed
    } finally {
      if (seq === candSeqRef.current) {
        setLoadingCandidates(false);
      }
    }
  }, [client, coworkerId, machineId, scopeRoot]);

  const loadRevisions = useCallback(async () => {
    if (!machineId || typeof client.listMemoryRevisions !== "function") return;
    const seq = ++revSeqRef.current;
    setLoadingRevisions(true);
    try {
      const resp = await client.listMemoryRevisions(machineId, {
        target_type: "coworker",
        scope_root: scopeRoot || undefined,
        coworker_id: coworkerId,
        limit: 20,
      });
      if (seq !== revSeqRef.current) return;
      if (resp.error) {
        setError(resp.error.message);
        return;
      }
      setRevisions(resp.payload?.revisions ?? []);
    } catch (e) {
      if (seq === revSeqRef.current) {
        setError(e instanceof Error ? e.message : t("memoryRevisions.errLoad"));
      }
    } finally {
      if (seq === revSeqRef.current) {
        setLoadingRevisions(false);
      }
    }
  }, [client, coworkerId, machineId, scopeRoot, t]);

  // Synchronize pending badge count cleanly outside state updater functions (React 19 StrictMode safe),
  // waiting until the first load completes so initial empty state never flickers counts back to 0.
  useEffect(() => {
    if (!candidatesLoaded) return;
    onPendingCountChangeRef.current?.(candidates.length);
  }, [candidates.length, candidatesLoaded]);

  // Reset coworker-scoped panel state and cancel in-flight mutations when target changes or unmounts.
  useEffect(() => {
    candSeqRef.current += 1;
    revSeqRef.current += 1;
    actionSeqRef.current += 1;
    setCandidates([]);
    setCandidatesLoaded(false);
    setBusyCandidateId(null);
    setRevisionsOpen(false);
    setRevisions([]);
    setRestoringId(null);
    setPendingRestoreRev(null);
    setError("");
    return () => {
      candSeqRef.current += 1;
      revSeqRef.current += 1;
      actionSeqRef.current += 1;
    };
  }, [machineId, scopeRoot, coworkerId]);

  useEffect(() => {
    if (!isTabVisible || writesDisabled || !revisionsOpen) {
      setPendingRestoreRev(null);
    }
  }, [isTabVisible, writesDisabled, revisionsOpen]);

  useEffect(() => {
    setError("");
    void loadCandidates();
    if (revisionsOpen) {
      void loadRevisions();
    }
    return () => {
      candSeqRef.current += 1;
      revSeqRef.current += 1;
    };
  }, [loadCandidates, loadRevisions, revisionsOpen, refreshSignal]);

  const handlePromote = async (cand: MemoryCandidate) => {
    if (writesDisabled || !machineId) return;
    const expectedKey = targetKeyRef.current;
    const actionSeq = ++actionSeqRef.current;
    setBusyCandidateId(cand.id);
    setError("");
    const res = await dispatchSignedCoworkerAction<PromoteMemoryCandidateResponse>({
      client,
      vault,
      machineId,
      action: ActionPromoteMemoryCandidate,
      payload: { candidate_id: cand.id },
      onRequestUnlock,
    });
    if (targetKeyRef.current !== expectedKey || actionSeqRef.current !== actionSeq) {
      return;
    }
    setBusyCandidateId(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("memoryEvolution.errPromote"));
      return;
    }
    setCandidates((prev) => prev.filter((c) => c.id !== cand.id));
    if (res.payload) {
      onMemoryContentChanged(res.payload.memory_md ?? "", t("memoryEvolution.promotedNotice"));
    }
    if (revisionsOpen) {
      void loadRevisions();
    }
  };

  const handleDismiss = async (cand: MemoryCandidate) => {
    if (writesDisabled || !machineId) return;
    const expectedKey = targetKeyRef.current;
    const actionSeq = ++actionSeqRef.current;
    setBusyCandidateId(cand.id);
    setError("");
    const res = await dispatchSignedCoworkerAction<DismissMemoryCandidateResponse>({
      client,
      vault,
      machineId,
      action: ActionDismissMemoryCandidate,
      payload: { candidate_id: cand.id },
      onRequestUnlock,
    });
    if (targetKeyRef.current !== expectedKey || actionSeqRef.current !== actionSeq) {
      return;
    }
    setBusyCandidateId(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("memoryEvolution.errDismiss"));
      return;
    }
    setCandidates((prev) => prev.filter((c) => c.id !== cand.id));
  };

  const handleRestore = async (rev: MemoryRevision) => {
    if (writesDisabled || !machineId) return;
    const expectedKey = targetKeyRef.current;
    const actionSeq = ++actionSeqRef.current;
    setRestoringId(rev.id);
    setError("");
    const res = await dispatchSignedCoworkerAction<RollbackMemoryRevisionResponse>({
      client,
      vault,
      machineId,
      action: ActionRollbackMemoryRevision,
      payload: { revision_id: rev.id },
      onRequestUnlock,
    });
    if (targetKeyRef.current !== expectedKey || actionSeqRef.current !== actionSeq) {
      return;
    }
    setRestoringId(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("memoryRevisions.errRestore"));
      return;
    }
    if (res.payload) {
      onMemoryContentChanged(
        res.payload.content_md ?? "",
        t("memoryRevisions.restoredNotice", { id: rev.id })
      );
    }
    void loadRevisions();
  };

  return (
    <div data-testid="coworker-memory-panels" className="shrink-0 flex flex-col gap-3">
      {error && (
        <div
          role="alert"
          className="shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* L2 Pending Evolutions Staging Queue */}
      <section
        data-testid="memory-candidates-section"
        className="shrink-0 rounded-xl border border-line bg-canvas p-3 flex flex-col gap-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {candidates.length > 0 ? (
              <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />
            )}
            <h4 className="text-xs font-semibold text-fg">
              {t("memoryEvolution.pendingTitle", { count: candidates.length })}
            </h4>
          </div>
          {loadingCandidates && <Loader2 className="h-3 w-3 animate-spin text-fg-muted" />}
        </div>

        {candidates.length === 0 ? (
          <p className="text-[11px] text-fg-faint italic">{t("memoryEvolution.pendingEmpty")}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {candidates.map((cand) => {
              const isBusy = busyCandidateId === cand.id;
              return (
                <div
                  key={cand.id}
                  data-testid={`memory-candidate-card-${cand.id}`}
                  className="rounded-lg border border-line-subtle bg-surface p-2.5 flex flex-col gap-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-fg-muted">
                    <span className="font-medium text-fg-secondary">
                      {t("memoryEvolution.fromRoom", { room: cand.room_title || cand.room_id })}
                    </span>
                    <span>{formatRelativeTime(cand.created_at, undefined, locale)}</span>
                  </div>

                  {cand.flagged_reason && (
                    <div
                      data-testid={`candidate-flag-${cand.id}`}
                      className="inline-flex items-center gap-1 self-start rounded border border-danger-line bg-danger-subtle px-2 py-0.5 text-[10px] font-medium text-danger"
                    >
                      <ShieldAlert className="h-3 w-3 shrink-0" />
                      <span>
                        {t("memoryEvolution.flaggedBadge", { reason: cand.flagged_reason })}
                      </span>
                    </div>
                  )}

                  <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-fg leading-relaxed">
                    {cand.entry_md}
                  </pre>

                  <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-line-subtle">
                    <button
                      type="button"
                      data-testid={`candidate-dismiss-${cand.id}`}
                      disabled={writesDisabled || busyCandidateId !== null}
                      onClick={() => void handleDismiss(cand)}
                      className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40"
                    >
                      <X className="h-3 w-3" />
                      <span>{t("memoryEvolution.dismiss")}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`candidate-promote-${cand.id}`}
                      disabled={writesDisabled || busyCandidateId !== null}
                      onClick={() => void handlePromote(cand)}
                      className="inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover px-2.5 py-1 text-[11px] font-medium text-accent-fg disabled:opacity-40"
                    >
                      {isBusy ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      <span>{t("memoryEvolution.promote")}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Local Revision History (up to 20 snapshots) */}
      <section
        data-testid="memory-revisions-section"
        className="shrink-0 rounded-xl border border-line bg-canvas overflow-hidden"
      >
        <button
          type="button"
          data-testid="memory-revisions-toggle"
          onClick={() => setRevisionsOpen((prev) => !prev)}
          className="w-full px-3 py-2 flex items-center justify-between gap-2 bg-surface-subtle hover:bg-hover text-left transition"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
            {revisionsOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-fg-muted" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-fg-muted" />
            )}
            <History className="h-3.5 w-3.5 text-accent-text" />
            <span>
              {revisions.length > 0
                ? t("memoryRevisions.toggle", { count: revisions.length })
                : t("memoryRevisions.toggleIdle")}
            </span>
          </span>
          {loadingRevisions && <Loader2 className="h-3 w-3 animate-spin text-fg-muted" />}
        </button>

        {revisionsOpen && (
          <div className="p-3 flex flex-col gap-2">
            {revisions.length === 0 && !loadingRevisions ? (
              <p className="text-[11px] text-fg-faint italic">{t("memoryRevisions.empty")}</p>
            ) : (
              <div className="shrink-0 space-y-2 max-h-56 overflow-y-auto">
                {revisions.map((rev) => (
                  <div
                    key={rev.id}
                    className="rounded-lg border border-line-subtle bg-surface p-2.5 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10.5px]">
                      <span className="font-medium text-fg">
                        #{rev.id} · {rev.actor} · {rev.action}
                      </span>
                      <span className="text-fg-faint shrink-0">
                        {formatRelativeTime(rev.created_at, undefined, locale)}
                      </span>
                    </div>
                    {rev.diff_summary && (
                      <div className="text-[10.5px] text-fg-muted">{rev.diff_summary}</div>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-[10px] text-fg-faint truncate">
                        {rev.content_md.trim()
                          ? rev.content_md.trim().slice(0, 80)
                          : "(empty)"}
                      </span>
                      <button
                        type="button"
                        data-testid={`memory-revision-restore-${rev.id}`}
                        disabled={writesDisabled || restoringId !== null}
                        onClick={() => setPendingRestoreRev(rev)}
                        className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40 shrink-0"
                      >
                        {restoringId === rev.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3 w-3" />
                        )}
                        <span>{t("memoryRevisions.restore")}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {pendingRestoreRev &&
        (() => {
          const spec = buildWorkroomConfirmation(
            {
              kind: "rollback_coworker_memory",
              revisionId: pendingRestoreRev.id,
              coworkerId,
            },
            t
          );
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={restoringId !== null}
              onCancel={() => setPendingRestoreRev(null)}
              onConfirm={() => {
                const rev = pendingRestoreRev;
                setPendingRestoreRev(null);
                void handleRestore(rev);
              }}
            />
          );
        })()}
    </div>
  );
}
