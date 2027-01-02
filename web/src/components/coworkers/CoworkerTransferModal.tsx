import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Loader2, Upload, X } from "lucide-react";
import type {
  CoworkerDetail,
  CoworkerScopeSummary,
  CoworkerSummary,
  HydraClient,
  MachineInfo,
  WriteSigner,
} from "@hydra/protocol";
import { isScopeSelectionValid, type CoworkerScopeMode } from "./CoworkerScopeSelector.js";
import {
  renderTransferOptionsAndPinnedSection,
  renderTransferScopeAndInputSection,
  renderTransferTargetBanner,
} from "./CoworkerTransferFormSections.js";
import {
  TRANSFER_RPC_CONCURRENCY,
  computeCoworkerDiffTags,
  mapWithConcurrency,
  matchCoworkerInScope,
  parsePortableBundleText,
  serializePortableBundle,
  validatePortableBundleFileSize,
  type PortableCoworkerBundle,
} from "./coworkerTransfer.js";
import {
  executeCoworkerTransfer,
  type CoworkerTransferConflictStrategy,
  type CoworkerTransferModalMode,
  type TransferExecutionItemPlan,
  type TransferExecutionSummary,
} from "./coworkerTransferExecutor.js";
import {
  renderTransferPreviewList,
  renderTransferResultSummary,
  type TransferPreviewRow,
} from "./CoworkerTransferPreview.js";
import { mergeCoworkerSummaries } from "../../hooks/coworkersDataFetchers.js";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

export {
  executeCoworkerTransfer,
  type CoworkerTransferConflictStrategy,
  type CoworkerTransferModalMode,
  type TransferExecutionItemPlan,
  type TransferExecutionSummary,
} from "./coworkerTransferExecutor.js";

export interface CoworkerTransferModalProps {
  mode: CoworkerTransferModalMode;
  client: HydraClient;
  vault: WriteSigner;
  targetMachine: MachineInfo;
  initialTargetCoworkers?: ReadonlyArray<CoworkerSummary>;
  initialTargetKnownScopes?: ReadonlyArray<CoworkerScopeSummary>;
  expectedCoworkerId?: string;
  expectedScopeRoot?: string;
  initialBundle?: PortableCoworkerBundle;
  sourceMachineName?: string;
  onClose: () => void;
  onCompleted: (targetMachineId: string, summary: TransferExecutionSummary) => void;
  onRequestUnlock: () => void;
}

export function CoworkerTransferModal({
  mode,
  client,
  vault,
  targetMachine,
  initialTargetCoworkers,
  initialTargetKnownScopes,
  expectedCoworkerId,
  expectedScopeRoot = "",
  initialBundle,
  sourceMachineName,
  onClose,
  onCompleted,
  onRequestUnlock,
}: CoworkerTransferModalProps) {
  const { t } = useTranslation();
  const lockedScopeRoot =
    mode === "overwrite_single" ? normalizeDirPath(expectedScopeRoot) : "";
  const [scopeMode, setScopeMode] = useState<CoworkerScopeMode>(() =>
    lockedScopeRoot ? "project" : "global"
  );
  const [scopeRoot, setScopeRoot] = useState<string>(lockedScopeRoot);
  const [autoTrust, setAutoTrust] = useState(false);
  const [rawText, setRawText] = useState<string>(() =>
    initialBundle ? serializePortableBundle(initialBundle) : ""
  );
  const [inputError, setInputError] = useState("");
  const [conflictStrategy, setConflictStrategy] =
    useState<CoworkerTransferConflictStrategy>("overwrite");
  const [includeMemory, setIncludeMemory] = useState(true);
  const [stripPinned, setStripPinned] = useState(false);
  const [allowPinnedWrite, setAllowPinnedWrite] = useState(false);
  const [deselectedIndices, setDeselectedIndices] = useState<Set<number>>(() => new Set());

  const [targetCoworkers, setTargetCoworkers] = useState<CoworkerSummary[]>(() =>
    initialTargetCoworkers ? [...initialTargetCoworkers] : []
  );
  const [targetKnownScopes, setTargetKnownScopes] = useState<CoworkerScopeSummary[]>(() =>
    mode !== "push_machine" && initialTargetKnownScopes ? [...initialTargetKnownScopes] : []
  );
  const [loadingTargetRoster, setLoadingTargetRoster] = useState(
    mode === "push_machine" && !initialTargetCoworkers
  );
  const [targetRosterError, setTargetRosterError] = useState("");
  const [existingDetailsById, setExistingDetailsById] = useState<
    Record<string, CoworkerDetail>
  >({});
  const [loadingDiffs, setLoadingDiffs] = useState(false);

  const [executing, setExecuting] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [executionSummary, setExecutionSummary] = useState<TransferExecutionSummary | null>(null);
  const [execError, setExecError] = useState("");

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pasteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const diffFetchSeqRef = useRef(0);

  const effectiveTargetScopeRoot =
    mode === "overwrite_single"
      ? lockedScopeRoot
      : scopeMode === "project"
        ? normalizeDirPath(scopeRoot)
        : "";
  const scopeValid =
    mode === "overwrite_single" || isScopeSelectionValid(scopeMode, scopeRoot);

  useEffect(() => {
    if (mode !== "push_machine" && initialTargetCoworkers) {
      setTargetCoworkers([...initialTargetCoworkers]);
      if (initialTargetKnownScopes) {
        setTargetKnownScopes([...initialTargetKnownScopes]);
      }
      setLoadingTargetRoster(false);
      return;
    }
    let cancelled = false;
    setLoadingTargetRoster(true);
    setTargetRosterError("");
    setTargetKnownScopes([]);
    void client
      .listCoworkers(targetMachine.machine_id)
      .then((resp) => {
        if (cancelled) return;
        if (resp.error || !resp.payload) {
          setTargetRosterError(resp.error?.message || t("transfer.errLoadTargetRoster"));
          setTargetCoworkers([]);
          setTargetKnownScopes([]);
          return;
        }
        setTargetCoworkers(resp.payload.coworkers ?? []);
        setTargetKnownScopes(resp.payload.known_scopes ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setTargetRosterError(
          err instanceof Error ? err.message : t("transfer.errLoadTargetRoster")
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingTargetRoster(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, initialTargetCoworkers, initialTargetKnownScopes, mode, t, targetMachine.machine_id]);

  useEffect(() => {
    if (!effectiveTargetScopeRoot || typeof client.listCoworkers !== "function") return;
    let cancelled = false;
    void client
      .listCoworkers(targetMachine.machine_id, { scope_root: effectiveTargetScopeRoot })
      .then((resp) => {
        if (cancelled || resp.error || !resp.payload) return;
        const incoming = resp.payload.coworkers ?? [];
        if (incoming.length > 0) {
          setTargetCoworkers((prev) => mergeCoworkerSummaries(prev, incoming));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, targetMachine.machine_id, effectiveTargetScopeRoot]);

  const parseResult = useMemo(() => parsePortableBundleText(rawText), [rawText]);

  useEffect(() => {
    setDeselectedIndices(new Set());
    setAllowPinnedWrite(false);
    setStripPinned(false);
    setExecutionSummary(null);
    setExecError("");
  }, [rawText]);

  const singleOverwriteLockError = useMemo(() => {
    if (mode !== "overwrite_single" || !parseResult.ok) return "";
    if (parseResult.entries.length !== 1) {
      return t("transfer.errSingleOverwriteCount", { count: parseResult.entries.length });
    }
    const only = parseResult.entries[0];
    if (expectedCoworkerId && only && only.rawId !== expectedCoworkerId) {
      return t("transfer.errSingleOverwriteIdMismatch", {
        expected: expectedCoworkerId,
        actual: only.rawId || "?",
      });
    }
    return "";
  }, [expectedCoworkerId, mode, parseResult, t]);

  const effectiveStrategy: CoworkerTransferConflictStrategy =
    mode === "overwrite_single" ? "overwrite" : conflictStrategy;

  const matchedExistingIdsKey = useMemo(() => {
    if (!parseResult.ok) return "";
    const ids: string[] = [];
    for (const entry of parseResult.entries) {
      if (!entry.valid || !entry.item) continue;
      if (matchCoworkerInScope(targetCoworkers, entry.item.id, effectiveTargetScopeRoot)) {
        ids.push(entry.item.id);
      }
    }
    return ids.sort().join(",");
  }, [parseResult, targetCoworkers, effectiveTargetScopeRoot]);

  useEffect(() => {
    if (!matchedExistingIdsKey) {
      setExistingDetailsById({});
      setLoadingDiffs(false);
      return;
    }
    const ids = matchedExistingIdsKey.split(",").filter(Boolean);
    const seq = ++diffFetchSeqRef.current;
    setLoadingDiffs(true);

    void mapWithConcurrency(ids, TRANSFER_RPC_CONCURRENCY, async (id) => {
      if (diffFetchSeqRef.current !== seq) return null;
      try {
        const resp = await client.getCoworker(targetMachine.machine_id, {
          id,
          ...(effectiveTargetScopeRoot ? { scope_root: effectiveTargetScopeRoot } : {}),
        });
        return resp.payload?.coworker ? ([id, resp.payload.coworker] as const) : null;
      } catch {
        return null;
      }
    })
      .then((pairs) => {
        if (diffFetchSeqRef.current !== seq) return;
        const map: Record<string, CoworkerDetail> = {};
        for (const pair of pairs) {
          if (pair) map[pair[0]] = pair[1];
        }
        setExistingDetailsById(map);
      })
      .finally(() => {
        if (diffFetchSeqRef.current === seq) setLoadingDiffs(false);
      });
  }, [client, matchedExistingIdsKey, targetMachine.machine_id, effectiveTargetScopeRoot]);

  const previewRows = useMemo<TransferPreviewRow[]>(() => {
    if (!parseResult.ok) return [];
    return parseResult.entries.map((entry) => {
      if (!entry.valid || !entry.item) {
        return { entry, checked: false, status: "invalid", diffTags: [] };
      }
      const existing = matchCoworkerInScope(
        targetCoworkers,
        entry.item.id,
        effectiveTargetScopeRoot
      );
      const checked = !deselectedIndices.has(entry.index);
      const status: TransferPreviewRow["status"] = existing
        ? effectiveStrategy === "skip"
          ? "skipped"
          : "overwrite"
        : "new";
      const existingDetail = existing ? existingDetailsById[entry.item.id] : undefined;
      const diffTags =
        existingDetail && status === "overwrite"
          ? computeCoworkerDiffTags(entry, existingDetail, { includeMemory, stripPinned })
          : [];
      return { entry, checked, existing, status, diffTags };
    });
  }, [
    deselectedIndices,
    effectiveStrategy,
    effectiveTargetScopeRoot,
    existingDetailsById,
    includeMemory,
    parseResult,
    stripPinned,
    targetCoworkers,
  ]);

  const selectedWritableRows = useMemo(
    () =>
      previewRows.filter((r) => r.checked && (r.status === "new" || r.status === "overwrite")),
    [previewRows]
  );

  const selectedPinnedCount = useMemo(
    () =>
      selectedWritableRows.filter(
        (r) => includeMemory && r.entry.hasMemoryField && r.entry.memoryRisks.hasPinnedMarker
      ).length,
    [includeMemory, selectedWritableRows]
  );

  const needsPinnedDecision = selectedPinnedCount > 0 && !stripPinned && !allowPinnedWrite;
  const targetReadonly = targetMachine.mode === "readonly" || !targetMachine.online;

  const canSubmit =
    !executing &&
    !loadingTargetRoster &&
    !targetRosterError &&
    !targetReadonly &&
    scopeValid &&
    parseResult.ok &&
    !singleOverwriteLockError &&
    selectedWritableRows.length > 0 &&
    !needsPinnedDecision;

  const topErrorText = useMemo(() => {
    if (parseResult.ok || !parseResult.topError || parseResult.topError === "empty_input") {
      return "";
    }
    const map: Record<string, string> = {
      payload_too_large: t("transfer.errPayloadTooLarge"),
      invalid_json: t("transfer.errInvalidJson"),
      invalid_format: t("transfer.errInvalidFormat"),
      unsupported_schema_version: t("transfer.errUnsupportedVersion"),
      empty_coworkers: t("transfer.errEmptyCoworkers"),
      too_many_coworkers: t("transfer.errTooManyCoworkers"),
    };
    return map[parseResult.topError] ?? t("transfer.errInvalidFormat");
  }, [parseResult, t]);

  const focusPasteInput = () => {
    try {
      pasteInputRef.current?.focus();
    } catch {
      // Ignore focus failures in restricted WebViews.
    }
  };

  const handlePasteClipboard = async () => {
    setInputError("");
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        setInputError(t("transfer.errClipboardUnavailable"));
        focusPasteInput();
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setInputError(t("transfer.errClipboardEmpty"));
        return;
      }
      setRawText(text);
    } catch {
      setInputError(t("transfer.errClipboardUnavailable"));
      focusPasteInput();
    }
  };

  useMobileBackLayer({
    id: "coworker-transfer-modal",
    active: true,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!executing) {
        onClose();
      }
    },
  });

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setInputError("");
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!validatePortableBundleFileSize(file.size)) {
      setInputError(t("transfer.errPayloadTooLarge"));
      return;
    }
    try {
      setRawText(await file.text());
    } catch (err) {
      setInputError(err instanceof Error ? err.message : t("transfer.errReadFile"));
    }
  };

  const toggleRow = (index: number) => {
    setDeselectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const runPlan = async (plan: TransferExecutionItemPlan[]) => {
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setExecuting(true);
    setExecError("");
    setExecutionSummary(null);
    const executableTotal = plan.filter((p) => p.action !== "skip").length;
    setProgress({ current: 0, total: executableTotal });

    try {
      const summary = await executeCoworkerTransfer({
        client,
        vault,
        targetMachineId: targetMachine.machine_id,
        targetScopeRoot: effectiveTargetScopeRoot || undefined,
        autoTrust: scopeMode === "project" && autoTrust,
        plan,
        includeMemory,
        stripPinned,
        onRequestUnlock,
        onProgress: (current, total) => setProgress({ current, total }),
      });
      if (!summary.locked) setExecutionSummary(summary);
      if (summary.created > 0 || summary.updated > 0) {
        onCompleted(targetMachine.machine_id, summary);
      }
    } catch (err) {
      setExecError(err instanceof Error ? err.message : t("transfer.errExecute"));
    } finally {
      setExecuting(false);
      setProgress(null);
    }
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const plan: TransferExecutionItemPlan[] = [];
    for (const row of previewRows) {
      if (!row.entry.valid || !row.entry.item || !row.checked) continue;
      if (row.status === "skipped") plan.push({ entry: row.entry, action: "skip" });
      else if (row.status === "overwrite") plan.push({ entry: row.entry, action: "update" });
      else if (row.status === "new") plan.push({ entry: row.entry, action: "create" });
    }
    await runPlan(plan);
  };

  const handleRetryFailed = async () => {
    if (!executionSummary || executing || needsPinnedDecision || targetReadonly) return;
    const failedIds = new Set(
      executionSummary.results.filter((r) => r.outcome === "failed").map((r) => r.id)
    );
    const retryPlan: TransferExecutionItemPlan[] = [];
    for (const row of previewRows) {
      if (!row.entry.valid || !row.entry.item || !failedIds.has(row.entry.item.id)) continue;
      if (row.status === "overwrite") retryPlan.push({ entry: row.entry, action: "update" });
      else if (row.status === "new") retryPlan.push({ entry: row.entry, action: "create" });
    }
    if (retryPlan.length === 0) return;
    await runPlan(retryPlan);
  };

  const modalTitle =
    mode === "push_machine"
      ? t("transfer.modalTitlePush")
      : mode === "overwrite_single"
        ? t("transfer.modalTitleOverwrite", { id: expectedCoworkerId ?? "" })
        : t("transfer.modalTitleImport");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
      onClick={() => {
        if (!executing) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label={modalTitle}
        data-testid="coworker-transfer-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[90vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle flex items-center justify-between gap-2 bg-surface-subtle">
          <div className="flex items-center gap-2 min-w-0">
            <Upload className="h-4 w-4 text-accent-text shrink-0" />
            <h2 className="text-sm font-semibold text-fg truncate">{modalTitle}</h2>
          </div>
          <button
            type="button"
            disabled={executing}
            onClick={onClose}
            aria-label={t("transfer.closeAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {renderTransferTargetBanner({
          t,
          mode,
          targetMachine,
          sourceMachineName,
          effectiveTargetScopeRoot,
          targetReadonly,
        })}

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3.5">
          {targetRosterError && (
            <div
              role="alert"
              data-testid="transfer-target-roster-error"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{targetRosterError}</span>
            </div>
          )}

          {execError && (
            <div
              role="alert"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{execError}</span>
            </div>
          )}

          {renderTransferScopeAndInputSection({
            t,
            mode,
            client,
            vault,
            targetMachine,
            targetKnownScopes,
            scopeMode,
            scopeRoot,
            autoTrust,
            executing,
            targetReadonly,
            rawText,
            inputError,
            topErrorText,
            singleOverwriteLockError,
            fileInputRef,
            pasteInputRef,
            onScopeChange: (next) => {
              setScopeMode(next.scopeMode);
              setScopeRoot(next.scopeRoot);
              if (next.scopeMode !== "project") setAutoTrust(false);
            },
            onAutoTrustChange: setAutoTrust,
            onPasteClipboard: () => void handlePasteClipboard(),
            onFileChange: (e) => void handleFileChange(e),
            onRawTextChange: (val) => {
              setInputError("");
              setRawText(val);
            },
            onRequestUnlock,
          })}

          {loadingTargetRoster && (
            <div className="rounded-xl border border-line-subtle bg-surface-subtle px-3 py-4 text-center text-xs text-fg-muted inline-flex items-center justify-center gap-2 w-full">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t("transfer.loadingTargetRoster")}</span>
            </div>
          )}

          {renderTransferOptionsAndPinnedSection({
            t,
            mode,
            showOptions:
              parseResult.ok &&
              !singleOverwriteLockError &&
              !loadingTargetRoster &&
              !targetRosterError,
            hasAnyMemoryField: parseResult.hasAnyMemoryField,
            conflictStrategy,
            includeMemory,
            selectedPinnedCount,
            stripPinned,
            allowPinnedWrite,
            executing,
            onConflictStrategyChange: setConflictStrategy,
            onIncludeMemoryChange: setIncludeMemory,
            onToggleStripPinned: () => {
              setStripPinned((prev) => !prev);
              setAllowPinnedWrite(false);
            },
            onAllowPinnedWriteChange: setAllowPinnedWrite,
          })}

          {parseResult.ok &&
            !singleOverwriteLockError &&
            !loadingTargetRoster &&
            !targetRosterError &&
            renderTransferPreviewList({
              t,
              previewRows,
              selectedWritableCount: selectedWritableRows.length,
              loadingDiffs,
              executing,
              includeMemory,
              stripPinned,
              onToggleRow: toggleRow,
            })}

          {executionSummary &&
            renderTransferResultSummary({
              t,
              executionSummary,
              executing,
              needsPinnedDecision,
              targetReadonly,
              onRetryFailed: () => void handleRetryFailed(),
            })}
        </div>

        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="text-[11px] text-fg-muted truncate">
            {progress
              ? t("transfer.syncProgress", { current: progress.current, total: progress.total })
              : effectiveTargetScopeRoot
                ? t("transfer.footerProjectHint", { path: effectiveTargetScopeRoot })
                : t("transfer.footerGlobalHint")}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={executing}
              onClick={onClose}
              className="rounded-lg border border-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg transition disabled:opacity-50"
            >
              {executionSummary ? t("transfer.doneBtn") : t("common.cancel")}
            </button>
            {!executionSummary && (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                data-testid="transfer-confirm-btn"
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
              >
                {executing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>
                      {progress
                        ? t("transfer.syncProgress", {
                            current: progress.current,
                            total: progress.total,
                          })
                        : t("transfer.syncing")}
                    </span>
                  </>
                ) : (
                  <span>
                    {mode === "push_machine"
                      ? t("transfer.confirmPushBtn", { count: selectedWritableRows.length })
                      : mode === "overwrite_single"
                        ? t("transfer.confirmOverwriteBtn")
                        : t("transfer.confirmImportBtn", {
                            count: selectedWritableRows.length,
                          })}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
