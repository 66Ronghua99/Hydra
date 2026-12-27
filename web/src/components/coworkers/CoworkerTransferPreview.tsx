import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Loader2,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import type { CoworkerSummary } from "@hydra/protocol";
import type { CoworkerDiffTag, ParsedPortableCoworkerEntry } from "./coworkerTransfer.js";
import type { TransferExecutionSummary } from "./coworkerTransferExecutor.js";
import type { TranslateFn } from "../../i18n/index.js";

export interface TransferPreviewRow {
  entry: ParsedPortableCoworkerEntry;
  checked: boolean;
  existing?: CoworkerSummary;
  status: "new" | "overwrite" | "skipped" | "invalid";
  diffTags: CoworkerDiffTag[];
}

function renderDiffTag(tag: CoworkerDiffTag, t: TranslateFn) {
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
}

export function renderTransferPreviewList(opts: {
  t: TranslateFn;
  previewRows: ReadonlyArray<TransferPreviewRow>;
  selectedWritableCount: number;
  loadingDiffs: boolean;
  executing: boolean;
  includeMemory: boolean;
  stripPinned: boolean;
  onToggleRow: (index: number) => void;
}) {
  const {
    t,
    previewRows,
    selectedWritableCount,
    loadingDiffs,
    executing,
    includeMemory,
    stripPinned,
    onToggleRow,
  } = opts;

  return (
    <div className="space-y-2" data-testid="transfer-preview-list">
      <div className="flex items-center justify-between text-[11px] text-fg-muted">
        <span>
          {t("transfer.previewHeading", {
            count: previewRows.length,
            selected: selectedWritableCount,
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
                    onChange={() => onToggleRow(entry.index)}
                    className="mt-0.5 rounded border-line accent-accent shrink-0"
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-fg truncate">
                        {displayName}
                      </span>
                      <span className="font-mono text-[10px] text-fg-muted">@{displayId}</span>
                    </div>
                    {entry.item?.title && (
                      <p className="text-[11px] text-fg-secondary truncate">{entry.item.title}</p>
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
                      {entry.item.runtime.model ? `/${entry.item.runtime.model}` : ""}
                      {entry.item.runtime.effort ? ` · ${entry.item.runtime.effort}` : ""}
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

                  {includeMemory && entry.hasMemoryField && entry.memoryRisks.secretRule && (
                    <span
                      data-testid="transfer-badge-secret"
                      className="inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle px-1.5 py-0.5 text-[10px] font-medium text-danger"
                    >
                      <ShieldAlert className="h-2.5 w-2.5" />
                      <span>
                        {t("transfer.badgeSecretRisk", { rule: entry.memoryRisks.secretRule })}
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

                  {diffTags.map((tag) => renderDiffTag(tag, t))}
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
  );
}

export function renderTransferResultSummary(opts: {
  t: TranslateFn;
  executionSummary: TransferExecutionSummary;
  executing: boolean;
  needsPinnedDecision: boolean;
  targetReadonly: boolean;
  onRetryFailed: () => void;
}) {
  const {
    t,
    executionSummary,
    executing,
    needsPinnedDecision,
    targetReadonly,
    onRetryFailed,
  } = opts;

  return (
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
            onClick={onRetryFailed}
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
              <div key={r.id} className="text-[11px] text-danger flex items-start gap-1.5">
                <span className="font-mono shrink-0">@{r.id}:</span>
                <span>{r.error}</span>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}
