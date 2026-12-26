import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  Cpu,
  FileUp,
  FolderGit2,
  Globe,
  Loader2,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import {
  ActionCreateCoworker,
  ActionUpdateCoworker,
  type CoworkerDetail,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type CreateCoworkerResponse,
  type HydraClient,
  type MachineInfo,
  type UpdateCoworkerResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  CoworkerScopeSelector,
  isScopeSelectionValid,
  type CoworkerScopeMode,
} from "./CoworkerScopeSelector.js";
import {
  TRANSFER_RPC_CONCURRENCY,
  buildTransferCreatePayload,
  buildTransferUpdatePayload,
  computeCoworkerDiffTags,
  mapWithConcurrency,
  matchCoworkerInScope,
  parsePortableBundleText,
  serializePortableBundle,
  validatePortableBundleFileSize,
  type CoworkerDiffTag,
  type ParsedPortableCoworkerEntry,
  type PortableCoworkerBundle,
} from "./coworkerTransfer.js";
import { mergeCoworkerSummaries } from "../../hooks/coworkersDataFetchers.js";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export type CoworkerTransferModalMode =
  | "import"
  | "overwrite_single"
  | "push_machine";

export type CoworkerTransferConflictStrategy = "overwrite" | "skip";

export interface TransferExecutionItemPlan {
  entry: ParsedPortableCoworkerEntry;
  action: "create" | "update" | "skip";
}

export interface TransferExecutionItemResult {
  id: string;
  name: string;
  outcome: "created" | "updated" | "skipped" | "failed";
  error?: string;
}

export interface TransferExecutionSummary {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  results: TransferExecutionItemResult[];
}

export async function executeCoworkerTransfer(opts: {
  client: HydraClient;
  vault: VaultKeyManager;
  targetMachineId: string;
  targetScopeRoot?: string;
  autoTrust?: boolean;
  plan: ReadonlyArray<TransferExecutionItemPlan>;
  includeMemory: boolean;
  stripPinned: boolean;
  onRequestUnlock: () => void;
  onProgress?: (current: number, total: number, entry: ParsedPortableCoworkerEntry) => void;
}): Promise<TransferExecutionSummary & { locked?: boolean }> {
  const {
    client,
    vault,
    targetMachineId,
    targetScopeRoot = "",
    autoTrust = false,
    plan,
    includeMemory,
    stripPinned,
    onRequestUnlock,
    onProgress,
  } = opts;

  const summary: TransferExecutionSummary & { locked?: boolean } = {
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  if (!vault.isUnlocked()) {
    onRequestUnlock();
    summary.locked = true;
    return summary;
  }

  const executableCount = plan.filter((p) => p.action !== "skip").length;
  let completedExecutable = 0;

  for (const step of plan) {
    const item = step.entry.item;
    if (!item) {
      summary.failed += 1;
      summary.results.push({
        id: step.entry.rawId || `#${step.entry.index + 1}`,
        name: step.entry.rawName || "-",
        outcome: "failed",
        error: step.entry.errors.join(" "),
      });
      continue;
    }

    if (step.action === "skip") {
      summary.skipped += 1;
      summary.results.push({
        id: item.id,
        name: item.name,
        outcome: "skipped",
      });
      continue;
    }

    completedExecutable += 1;
    onProgress?.(completedExecutable, executableCount, step.entry);

    if (step.action === "create") {
      const payload = buildTransferCreatePayload(step.entry, {
        includeMemory,
        stripPinned,
        scopeRoot: targetScopeRoot || undefined,
        autoTrust: Boolean(targetScopeRoot && autoTrust),
      });
      const res = await dispatchSignedCoworkerAction<CreateCoworkerResponse>({
        client,
        vault,
        machineId: targetMachineId,
        action: ActionCreateCoworker,
        payload,
        onRequestUnlock,
      });
      if (res.locked) {
        summary.locked = true;
        break;
      }
      if (!res.ok) {
        summary.failed += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "failed",
          error: res.error ?? "Create coworker failed",
        });
      } else {
        summary.created += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "created",
        });
      }
    } else {
      const payload = buildTransferUpdatePayload(step.entry, {
        includeMemory,
        stripPinned,
        scopeRoot: targetScopeRoot || undefined,
      });
      const res = await dispatchSignedCoworkerAction<UpdateCoworkerResponse>({
        client,
        vault,
        machineId: targetMachineId,
        action: ActionUpdateCoworker,
        payload,
        onRequestUnlock,
      });
      if (res.locked) {
        summary.locked = true;
        break;
      }
      if (!res.ok) {
        summary.failed += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "failed",
          error: res.error ?? "Update coworker failed",
        });
      } else {
        summary.updated += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "updated",
        });
      }
    }
  }

  return summary;
}

export interface CoworkerTransferModalProps {
  mode: CoworkerTransferModalMode;
  client: HydraClient;
  vault: VaultKeyManager;
  targetMachine: MachineInfo;
  /** Current coworker list on targetMachine (optional; fetched automatically in push_machine mode). */
  initialTargetCoworkers?: ReadonlyArray<CoworkerSummary>;
  /** Known project scopes on targetMachine (only pass when targetMachine is activeMachine; push_machine always fetches from targetMachine). */
  initialTargetKnownScopes?: ReadonlyArray<CoworkerScopeSummary>;
  /** Required in overwrite_single mode to enforce strict single-ID lock. */
  expectedCoworkerId?: string;
  /** Optional locked scope root in overwrite_single mode. */
  expectedScopeRoot?: string;
  /** Pre-populated portable bundle in push_machine mode. */
  initialBundle?: PortableCoworkerBundle;
  /** Source machine display name for push_machine header context. */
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
  const [deselectedIndices, setDeselectedIndices] = useState<Set<number>>(
    () => new Set()
  );

  const [targetCoworkers, setTargetCoworkers] = useState<CoworkerSummary[]>(
    () => (initialTargetCoworkers ? [...initialTargetCoworkers] : [])
  );
  const [targetKnownScopes, setTargetKnownScopes] = useState<CoworkerScopeSummary[]>(
    () =>
      mode !== "push_machine" && initialTargetKnownScopes
        ? [...initialTargetKnownScopes]
        : []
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
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [executionSummary, setExecutionSummary] =
    useState<TransferExecutionSummary | null>(null);
  const [execError, setExecError] = useState("");

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const diffFetchSeqRef = useRef(0);

  const effectiveTargetScopeRoot =
    mode === "overwrite_single"
      ? lockedScopeRoot
      : scopeMode === "project"
        ? normalizeDirPath(scopeRoot)
        : "";
  const scopeValid =
    mode === "overwrite_single" || isScopeSelectionValid(scopeMode, scopeRoot);

  // Load target machine roster & knownScopes in push_machine mode (or whenever not supplied).
  // Strictly bound to targetMachine.machine_id — never leaks source machine paths.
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
          setTargetRosterError(
            resp.error?.message || t("transfer.errLoadTargetRoster")
          );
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

  // When targeting a browsed Project-Local directory on targetMachine, fetch its coworkers
  // so conflict detection inside that project scope is accurate even for newly browsed dirs.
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
      .catch(() => {
        // Non-fatal; directory may not have .hydra/coworkers yet
      });
    return () => {
      cancelled = true;
    };
  }, [client, targetMachine.machine_id, effectiveTargetScopeRoot]);

  const parseResult = useMemo(() => parsePortableBundleText(rawText), [rawText]);

  // Reset per-bundle selection & pinned consent when raw input changes.
  useEffect(() => {
    setDeselectedIndices(new Set());
    setAllowPinnedWrite(false);
    setStripPinned(false);
    setExecutionSummary(null);
    setExecError("");
  }, [rawText]);

  // Strict single-ID overwrite lock check.
  const singleOverwriteLockError = useMemo(() => {
    if (mode !== "overwrite_single" || !parseResult.ok) return "";
    if (parseResult.entries.length !== 1) {
      return t("transfer.errSingleOverwriteCount", {
        count: parseResult.entries.length,
      });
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

  // Match ONLY coworkers inside the selected target scope (Global or specific Project-Local).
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

  // Concurrently fetch existing details on target machine for overwrite diff tags.
  useEffect(() => {
    if (!matchedExistingIdsKey) {
      setExistingDetailsById({});
      setLoadingDiffs(false);
      return;
    }
    const ids = matchedExistingIdsKey.split(",").filter(Boolean);
    const seq = ++diffFetchSeqRef.current;
    setLoadingDiffs(true);

    void mapWithConcurrency(
      ids,
      TRANSFER_RPC_CONCURRENCY,
      async (id) => {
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
      }
    )
      .then((pairs) => {
        if (diffFetchSeqRef.current !== seq) return;
        const map: Record<string, CoworkerDetail> = {};
        for (const pair of pairs) {
          if (pair) map[pair[0]] = pair[1];
        }
        setExistingDetailsById(map);
      })
      .finally(() => {
        if (diffFetchSeqRef.current === seq) {
          setLoadingDiffs(false);
        }
      });
  }, [client, matchedExistingIdsKey, targetMachine.machine_id, effectiveTargetScopeRoot]);

  interface PreviewRow {
    entry: ParsedPortableCoworkerEntry;
    checked: boolean;
    existing?: CoworkerSummary;
    status: "new" | "overwrite" | "skipped" | "invalid";
    diffTags: CoworkerDiffTag[];
  }

  const previewRows = useMemo<PreviewRow[]>(() => {
    if (!parseResult.ok) return [];
    return parseResult.entries.map((entry) => {
      if (!entry.valid || !entry.item) {
        return {
          entry,
          checked: false,
          status: "invalid",
          diffTags: [],
        };
      }
      const existing = matchCoworkerInScope(
        targetCoworkers,
        entry.item.id,
        effectiveTargetScopeRoot
      );
      const checked = !deselectedIndices.has(entry.index);
      const status: PreviewRow["status"] = existing
        ? effectiveStrategy === "skip"
          ? "skipped"
          : "overwrite"
        : "new";
      const existingDetail = existing ? existingDetailsById[entry.item.id] : undefined;
      const diffTags =
        existingDetail && status === "overwrite"
          ? computeCoworkerDiffTags(entry, existingDetail, {
              includeMemory,
              stripPinned,
            })
          : [];
      return {
        entry,
        checked,
        existing,
        status,
        diffTags,
      };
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
      previewRows.filter(
        (r) => r.checked && (r.status === "new" || r.status === "overwrite")
      ),
    [previewRows]
  );

  const selectedPinnedCount = useMemo(
    () =>
      selectedWritableRows.filter(
        (r) =>
          includeMemory &&
          r.entry.hasMemoryField &&
          r.entry.memoryRisks.hasPinnedMarker
      ).length,
    [includeMemory, selectedWritableRows]
  );

  const needsPinnedDecision =
    selectedPinnedCount > 0 && !stripPinned && !allowPinnedWrite;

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
    if (parseResult.ok || !parseResult.topError) return "";
    if (parseResult.topError === "empty_input") return "";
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

  const handlePasteClipboard = async () => {
    setInputError("");
    try {
      if (!navigator.clipboard?.readText) {
        setInputError(t("transfer.errClipboardUnavailable"));
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setInputError(t("transfer.errClipboardEmpty"));
        return;
      }
      setRawText(text);
    } catch (err) {
      setInputError(
        err instanceof Error ? err.message : t("transfer.errClipboardUnavailable")
      );
    }
  };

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
      const text = await file.text();
      setRawText(text);
    } catch (err) {
      setInputError(
        err instanceof Error ? err.message : t("transfer.errReadFile")
      );
    }
  };

  const toggleRow = (index: number) => {
    setDeselectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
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
      if (!summary.locked) {
        setExecutionSummary(summary);
      }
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
      if (!row.entry.valid || !row.entry.item) continue;
      if (!row.checked) continue;
      if (row.status === "skipped") {
        plan.push({ entry: row.entry, action: "skip" });
      } else if (row.status === "overwrite") {
        plan.push({ entry: row.entry, action: "update" });
      } else if (row.status === "new") {
        plan.push({ entry: row.entry, action: "create" });
      }
    }
    await runPlan(plan);
  };

  const handleRetryFailed = async () => {
    if (!executionSummary || executing || needsPinnedDecision || targetReadonly) return;
    const failedIds = new Set(
      executionSummary.results
        .filter((r) => r.outcome === "failed")
        .map((r) => r.id)
    );
    const retryPlan: TransferExecutionItemPlan[] = [];
    for (const row of previewRows) {
      if (!row.entry.valid || !row.entry.item) continue;
      if (!failedIds.has(row.entry.item.id)) continue;
      if (row.status === "overwrite") {
        retryPlan.push({ entry: row.entry, action: "update" });
      } else if (row.status === "new") {
        retryPlan.push({ entry: row.entry, action: "create" });
      }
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

  const renderDiffTag = (tag: CoworkerDiffTag) => {
    const isWarn = tag === "memory_will_clear";
    const isMuted = tag === "identical";
    const labelMap: Record<CoworkerDiffTag, string> = {
      soul_updated: t("transfer.diffSoulUpdated"),
      memory_updated: t("transfer.diffMemoryUpdated"),
      memory_will_clear: t("transfer.diffMemoryWillClear"),
      runtime_changed: t("transfer.diffRuntimeChanged"),
      permission_changed: t("transfer.diffPermissionChanged"),
      metadata_changed: t("transfer.diffMetadataChanged"),
      identical: t("transfer.diffIdentical"),
    };
    return (
      <span
        key={tag}
        data-testid={`transfer-diff-${tag}`}
        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
          isWarn
            ? "border-warning-line bg-warning-subtle text-warning"
            : isMuted
              ? "border-line-subtle bg-surface-subtle text-fg-muted"
              : "border-accent-line/60 bg-accent-subtle text-accent-text"
        }`}
      >
        {isWarn && <AlertTriangle className="h-2.5 w-2.5 shrink-0" />}
        <span>{labelMap[tag]}</span>
      </span>
    );
  };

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
        {/* Header */}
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

        {/* Target Machine & Scope Banner */}
        <div
          data-testid="transfer-target-banner"
          className="shrink-0 px-4 py-2 border-b border-line-subtle bg-canvas flex flex-wrap items-center justify-between gap-2 text-[11px]"
        >
          <div className="flex items-center gap-1.5 min-w-0 text-fg-secondary">
            {effectiveTargetScopeRoot ? (
              <FolderGit2 className="h-3.5 w-3.5 text-info shrink-0" />
            ) : (
              <Globe className="h-3.5 w-3.5 text-accent-text shrink-0" />
            )}
            {mode === "push_machine" && sourceMachineName ? (
              <span className="inline-flex items-center gap-1.5 flex-wrap">
                <span className="font-medium text-fg">{sourceMachineName}</span>
                <ArrowRight className="h-3 w-3 text-fg-faint" />
                <span className="font-semibold text-fg">
                  {targetMachine.name || targetMachine.machine_id}
                </span>
                <span className="text-fg-muted">
                  ·{" "}
                  {effectiveTargetScopeRoot
                    ? t("transfer.targetProjectScope", { path: effectiveTargetScopeRoot })
                    : t("transfer.targetGlobalScope")}
                </span>
              </span>
            ) : (
              <span>
                {t("transfer.targetMachineLabel")}{" "}
                <strong className="text-fg">
                  {targetMachine.name || targetMachine.machine_id}
                </strong>{" "}
                ·{" "}
                <span className="text-fg-muted">
                  {effectiveTargetScopeRoot
                    ? t("transfer.targetProjectScope", { path: effectiveTargetScopeRoot })
                    : t("transfer.targetGlobalScope")}
                </span>
              </span>
            )}
          </div>
          {targetReadonly && (
            <span className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-2 py-0.5 text-[10px] font-medium text-warning">
              <ShieldAlert className="h-3 w-3" />
              <span>{t("transfer.targetUnavailable")}</span>
            </span>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3.5">
          {mode !== "overwrite_single" && (
            <div className="space-y-2">
              <CoworkerScopeSelector
                client={client}
                machineId={targetMachine.machine_id}
                scopeMode={scopeMode}
                scopeRoot={scopeRoot}
                knownScopes={targetKnownScopes}
                vault={vault}
                onRequestUnlock={onRequestUnlock}
                machineReadOnly={targetReadonly}
                disabled={executing || targetReadonly}
                testIdPrefix="transfer-scope"
                onChange={(next) => {
                  setScopeMode(next.scopeMode);
                  setScopeRoot(next.scopeRoot);
                  if (next.scopeMode !== "project") {
                    setAutoTrust(false);
                  }
                }}
              />
              {scopeMode === "project" && (
                <label className="flex items-start gap-2 rounded-xl border border-line bg-canvas px-3 py-2 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="transfer-auto-trust-checkbox"
                    checked={autoTrust}
                    disabled={executing || targetReadonly}
                    onChange={(e) => setAutoTrust(e.target.checked)}
                    className="mt-0.5 rounded border-line accent-accent shrink-0"
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex items-center gap-1 text-xs font-medium text-fg">
                      <ShieldCheck className="h-3.5 w-3.5 text-success shrink-0" />
                      <span>{t("transfer.autoTrustLabel")}</span>
                    </span>
                    <span className="block text-[11px] text-fg-muted leading-snug">
                      {t("transfer.autoTrustHint")}
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}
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

          {/* Input Section (hidden in push_machine mode) */}
          {mode !== "push_machine" && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium text-fg">
                  {t("transfer.inputHeading")}
                </label>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={executing}
                    onClick={() => void handlePasteClipboard()}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg transition disabled:opacity-50"
                  >
                    <ClipboardPaste className="h-3 w-3" />
                    <span>{t("transfer.pasteBtn")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={executing}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg transition disabled:opacity-50"
                  >
                    <FileUp className="h-3 w-3" />
                    <span>{t("transfer.loadFileBtn")}</span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={(e) => void handleFileChange(e)}
                    className="hidden"
                    data-testid="transfer-file-input"
                  />
                </div>
              </div>

              <textarea
                rows={4}
                disabled={executing}
                value={rawText}
                onChange={(e) => {
                  setInputError("");
                  setRawText(e.target.value);
                }}
                placeholder={t("transfer.pastePlaceholder")}
                aria-label={t("transfer.inputHeading")}
                data-testid="transfer-json-textarea"
                className="w-full rounded-xl border border-line bg-input px-3 py-2 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line disabled:opacity-60"
              />

              {(inputError || topErrorText || singleOverwriteLockError) && (
                <div
                  role="alert"
                  data-testid="transfer-parse-error"
                  className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{inputError || singleOverwriteLockError || topErrorText}</span>
                </div>
              )}
            </div>
          )}

          {loadingTargetRoster && (
            <div className="rounded-xl border border-line-subtle bg-surface-subtle px-3 py-4 text-center text-xs text-fg-muted inline-flex items-center justify-center gap-2 w-full">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t("transfer.loadingTargetRoster")}</span>
            </div>
          )}

          {/* Options Bar (Conflict Strategy & Memory Toggle) */}
          {parseResult.ok &&
            !singleOverwriteLockError &&
            !loadingTargetRoster &&
            !targetRosterError && (
            <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2.5">
              {mode !== "overwrite_single" && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-fg-secondary">
                    {t("transfer.conflictStrategyLabel")}
                  </span>
                  <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
                    {(
                      [
                        {
                          id: "overwrite",
                          label: t("transfer.strategyOverwrite"),
                        },
                        {
                          id: "skip",
                          label: t("transfer.strategySkip"),
                        },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={executing}
                        onClick={() => setConflictStrategy(opt.id)}
                        data-testid={`transfer-strategy-${opt.id}`}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                          conflictStrategy === opt.id
                            ? "bg-surface text-fg shadow-xs border border-line-subtle"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {parseResult.hasAnyMemoryField && (
                <label className="flex items-start gap-2 text-[11px] text-fg-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={executing}
                    checked={includeMemory}
                    onChange={(e) => setIncludeMemory(e.target.checked)}
                    data-testid="transfer-include-memory-checkbox"
                    className="mt-0.5 rounded border-line accent-accent"
                  />
                  <span>
                    <strong className="text-fg font-medium">
                      {t("transfer.includeMemoryLabel")}
                    </strong>{" "}
                    <span className="text-fg-muted">
                      {t("transfer.includeMemoryHint")}
                    </span>
                  </span>
                </label>
              )}
            </div>
          )}

          {/* HYDRA:PINNED Explicit Decision Gate */}
          {selectedPinnedCount > 0 && (
            <div
              data-testid="transfer-pinned-warning"
              className="rounded-xl border border-warning-line bg-warning-subtle p-3 space-y-2 text-xs"
            >
              <div className="flex items-start gap-2 text-warning">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="font-semibold">{t("transfer.pinnedWarningTitle")}</p>
                  <p className="text-[11px] text-fg-secondary mt-0.5">
                    {t("transfer.pinnedWarningDesc", { count: selectedPinnedCount })}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3 pt-0.5">
                <button
                  type="button"
                  disabled={executing}
                  data-testid="transfer-strip-pinned-btn"
                  onClick={() => {
                    setStripPinned((prev) => !prev);
                    setAllowPinnedWrite(false);
                  }}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                    stripPinned
                      ? "border-success-line bg-success-subtle text-success"
                      : "border-line bg-surface text-fg hover:bg-hover"
                  }`}
                >
                  {stripPinned
                    ? t("transfer.pinnedStrippedBtn")
                    : t("transfer.stripPinnedBtn")}
                </button>
                {!stripPinned && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-fg cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={executing}
                      checked={allowPinnedWrite}
                      onChange={(e) => setAllowPinnedWrite(e.target.checked)}
                      data-testid="transfer-allow-pinned-checkbox"
                      className="rounded border-line accent-accent"
                    />
                    <span>{t("transfer.allowPinnedConfirm")}</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Preview List */}
          {parseResult.ok &&
            !singleOverwriteLockError &&
            !loadingTargetRoster &&
            !targetRosterError && (
            <div className="space-y-2" data-testid="transfer-preview-list">
              <div className="flex items-center justify-between text-[11px] text-fg-muted">
                <span>
                  {t("transfer.previewHeading", {
                    count: previewRows.length,
                    selected: selectedWritableRows.length,
                  })}
                </span>
                {loadingDiffs && (
                  <span className="inline-flex items-center gap-1 text-fg-faint">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>{t("transfer.loadingDiffs")}</span>
                  </span>
                )}
              </div>

              <div className="space-y-2">
                {previewRows.map((row) => {
                  const { entry, status, diffTags } = row;
                  const displayName = entry.item?.name || entry.rawName || t("transfer.unnamed");
                  const displayId = entry.item?.id || entry.rawId || `#${entry.index + 1}`;
                  const statusBadgeClass =
                    status === "new"
                      ? "border-success-line bg-success-subtle text-success"
                      : status === "overwrite"
                        ? "border-warning-line bg-warning-subtle text-warning"
                        : status === "skipped"
                          ? "border-line-subtle bg-surface-subtle text-fg-muted"
                          : "border-danger-line bg-danger-subtle text-danger";
                  const statusLabel =
                    status === "new"
                      ? t("transfer.badgeNew")
                      : status === "overwrite"
                        ? t("transfer.badgeOverwrite")
                        : status === "skipped"
                          ? t("transfer.badgeSkipped")
                          : t("transfer.badgeInvalid");

                  return (
                    <div
                      key={`${entry.index}-${displayId}`}
                      data-testid={`transfer-preview-row-${displayId}`}
                      className={`rounded-xl border p-3 bg-canvas space-y-1.5 ${
                        status === "invalid"
                          ? "border-danger-line/70 opacity-85"
                          : row.checked
                            ? "border-line"
                            : "border-line-subtle opacity-65"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <label className="flex items-start gap-2 min-w-0 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={executing || status === "invalid"}
                            checked={row.checked}
                            onChange={() => toggleRow(entry.index)}
                            className="mt-0.5 rounded border-line accent-accent shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-fg truncate">
                                {displayName}
                              </span>
                              <span className="font-mono text-[10px] text-fg-muted">
                                @{displayId}
                              </span>
                            </div>
                            {entry.item?.title && (
                              <p className="text-[11px] text-fg-secondary truncate">
                                {entry.item.title}
                              </p>
                            )}
                          </div>
                        </label>

                        <span
                          className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${statusBadgeClass}`}
                        >
                          {statusLabel}
                        </span>
                      </div>

                      {entry.item && (
                        <div className="flex flex-wrap items-center gap-1.5 pl-5">
                          <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                            <Cpu className="h-2.5 w-2.5 text-fg-muted" />
                            <span>
                              {entry.item.runtime.cli}
                              {entry.item.runtime.model
                                ? `/${entry.item.runtime.model}`
                                : ""}
                              {entry.item.runtime.effort
                                ? ` · ${entry.item.runtime.effort}`
                                : ""}
                            </span>
                          </span>

                          {entry.isFullAccess && (
                            <span
                              data-testid="transfer-badge-full-access"
                              className="inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle px-1.5 py-0.5 text-[10px] font-medium text-danger"
                            >
                              <ShieldAlert className="h-2.5 w-2.5" />
                              <span>{t("transfer.badgeFullAccess")}</span>
                            </span>
                          )}

                          {includeMemory &&
                            entry.hasMemoryField &&
                            entry.memoryRisks.hasPinnedMarker &&
                            !stripPinned && (
                              <span
                                data-testid="transfer-badge-pinned"
                                className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-medium text-warning"
                              >
                                <ShieldAlert className="h-2.5 w-2.5" />
                                <span>{t("transfer.badgePinnedMemory")}</span>
                              </span>
                            )}

                          {includeMemory &&
                            entry.hasMemoryField &&
                            entry.memoryRisks.secretRule && (
                              <span
                                data-testid="transfer-badge-secret"
                                className="inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle px-1.5 py-0.5 text-[10px] font-medium text-danger"
                              >
                                <ShieldAlert className="h-2.5 w-2.5" />
                                <span>
                                  {t("transfer.badgeSecretRisk", {
                                    rule: entry.memoryRisks.secretRule,
                                  })}
                                </span>
                              </span>
                            )}

                          {includeMemory &&
                            entry.hasMemoryField &&
                            entry.memoryRisks.injectionReason && (
                              <span
                                data-testid="transfer-badge-injection"
                                className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-medium text-warning"
                              >
                                <AlertTriangle className="h-2.5 w-2.5" />
                                <span>
                                  {t("transfer.badgeInjectionRisk", {
                                    reason: entry.memoryRisks.injectionReason,
                                  })}
                                </span>
                              </span>
                            )}

                          {diffTags.map(renderDiffTag)}
                        </div>
                      )}

                      {entry.errors.length > 0 && (
                        <div className="pl-5 text-[11px] text-danger space-y-0.5">
                          {entry.errors.map((errMsg, idx) => (
                            <p key={idx}>{errMsg}</p>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Execution Result Summary */}
          {executionSummary && (
            <div
              data-testid="transfer-result-summary"
              className={`rounded-xl border p-3 space-y-2 text-xs ${
                executionSummary.failed > 0
                  ? "border-warning-line bg-warning-subtle/60"
                  : "border-success-line bg-success-subtle"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium text-fg">
                  {executionSummary.failed > 0 ? (
                    <AlertTriangle className="h-4 w-4 text-warning shrink-0" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4 text-success shrink-0" />
                  )}
                  <span>
                    {t("transfer.resultSummary", {
                      created: executionSummary.created,
                      updated: executionSummary.updated,
                      skipped: executionSummary.skipped,
                      failed: executionSummary.failed,
                    })}
                  </span>
                </div>
                {executionSummary.failed > 0 && (
                  <button
                    type="button"
                    data-testid="transfer-retry-failed-btn"
                    disabled={executing || needsPinnedDecision || targetReadonly}
                    onClick={() => void handleRetryFailed()}
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-50 px-2 py-1 text-[11px] font-medium text-fg transition"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{t("transfer.retryFailedBtn")}</span>
                  </button>
                )}
              </div>

              {executionSummary.results.some((r) => r.outcome === "failed") && (
                <div className="space-y-1 pt-1 border-t border-line-subtle">
                  {executionSummary.results
                    .filter((r) => r.outcome === "failed")
                    .map((r) => (
                      <div
                        key={r.id}
                        className="text-[11px] text-danger flex items-start gap-1.5"
                      >
                        <span className="font-mono shrink-0">@{r.id}:</span>
                        <span>{r.error}</span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="text-[11px] text-fg-muted truncate">
            {progress
              ? t("transfer.syncProgress", {
                  current: progress.current,
                  total: progress.total,
                })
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
                      ? t("transfer.confirmPushBtn", {
                          count: selectedWritableRows.length,
                        })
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
