import React from "react";
import {
  AlertTriangle,
  ArrowRight,
  ClipboardPaste,
  FileUp,
  FolderGit2,
  Globe,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type {
  CoworkerScopeSummary,
  HydraClient,
  MachineInfo,
  WriteSigner,
} from "@hydra/protocol";
import { CoworkerScopeSelector, type CoworkerScopeMode } from "./CoworkerScopeSelector.js";
import type {
  CoworkerTransferConflictStrategy,
  CoworkerTransferModalMode,
} from "./coworkerTransferExecutor.js";
import type { TranslateFn } from "../../i18n/index.js";

export function renderTransferTargetBanner(opts: {
  t: TranslateFn;
  mode: CoworkerTransferModalMode;
  targetMachine: MachineInfo;
  sourceMachineName?: string;
  effectiveTargetScopeRoot: string;
  targetReadonly: boolean;
}) {
  const {
    t,
    mode,
    targetMachine,
    sourceMachineName,
    effectiveTargetScopeRoot,
    targetReadonly,
  } = opts;

  return (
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
            <strong className="text-fg">{targetMachine.name || targetMachine.machine_id}</strong> ·{" "}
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
  );
}

export function renderTransferScopeAndInputSection(opts: {
  t: TranslateFn;
  mode: CoworkerTransferModalMode;
  client: HydraClient;
  vault: WriteSigner;
  targetMachine: MachineInfo;
  targetKnownScopes: ReadonlyArray<CoworkerScopeSummary>;
  scopeMode: CoworkerScopeMode;
  scopeRoot: string;
  autoTrust: boolean;
  executing: boolean;
  targetReadonly: boolean;
  rawText: string;
  inputError: string;
  topErrorText: string;
  singleOverwriteLockError: string;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  pasteInputRef?: React.RefObject<HTMLTextAreaElement | null>;
  onScopeChange: (next: { scopeMode: CoworkerScopeMode; scopeRoot: string }) => void;
  onAutoTrustChange: (checked: boolean) => void;
  onPasteClipboard: () => void;
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onRawTextChange: (val: string) => void;
  onRequestUnlock: () => void;
}) {
  const {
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
    onScopeChange,
    onAutoTrustChange,
    onPasteClipboard,
    onFileChange,
    onRawTextChange,
    onRequestUnlock,
  } = opts;

  return (
    <>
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
            onChange={onScopeChange}
          />
          {scopeMode === "project" && (
            <label className="flex items-start gap-2 rounded-xl border border-line bg-canvas px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="transfer-auto-trust-checkbox"
                checked={autoTrust}
                disabled={executing || targetReadonly}
                onChange={(e) => onAutoTrustChange(e.target.checked)}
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

      {mode !== "push_machine" && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-xs font-medium text-fg">{t("transfer.inputHeading")}</label>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={executing}
                onClick={onPasteClipboard}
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
                onChange={onFileChange}
                className="hidden"
                data-testid="transfer-file-input"
              />
            </div>
          </div>

          <textarea
            ref={pasteInputRef}
            rows={4}
            disabled={executing}
            value={rawText}
            onChange={(e) => onRawTextChange(e.target.value)}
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
    </>
  );
}

export function renderTransferOptionsAndPinnedSection(opts: {
  t: TranslateFn;
  mode: CoworkerTransferModalMode;
  showOptions: boolean;
  hasAnyMemoryField: boolean;
  conflictStrategy: CoworkerTransferConflictStrategy;
  includeMemory: boolean;
  selectedPinnedCount: number;
  stripPinned: boolean;
  allowPinnedWrite: boolean;
  executing: boolean;
  onConflictStrategyChange: (s: CoworkerTransferConflictStrategy) => void;
  onIncludeMemoryChange: (checked: boolean) => void;
  onToggleStripPinned: () => void;
  onAllowPinnedWriteChange: (checked: boolean) => void;
}) {
  const {
    t,
    mode,
    showOptions,
    hasAnyMemoryField,
    conflictStrategy,
    includeMemory,
    selectedPinnedCount,
    stripPinned,
    allowPinnedWrite,
    executing,
    onConflictStrategyChange,
    onIncludeMemoryChange,
    onToggleStripPinned,
    onAllowPinnedWriteChange,
  } = opts;

  return (
    <>
      {showOptions && (
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3 space-y-2.5">
          {mode !== "overwrite_single" && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-fg-secondary">
                {t("transfer.conflictStrategyLabel")}
              </span>
              <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
                {(
                  [
                    { id: "overwrite", label: t("transfer.strategyOverwrite") },
                    { id: "skip", label: t("transfer.strategySkip") },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={executing}
                    onClick={() => onConflictStrategyChange(opt.id)}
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

          {hasAnyMemoryField && (
            <label className="flex items-start gap-2 text-[11px] text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                disabled={executing}
                checked={includeMemory}
                onChange={(e) => onIncludeMemoryChange(e.target.checked)}
                data-testid="transfer-include-memory-checkbox"
                className="mt-0.5 rounded border-line accent-accent"
              />
              <span>
                <strong className="text-fg font-medium">{t("transfer.includeMemoryLabel")}</strong>{" "}
                <span className="text-fg-muted">{t("transfer.includeMemoryHint")}</span>
              </span>
            </label>
          )}
        </div>
      )}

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
              onClick={onToggleStripPinned}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                stripPinned
                  ? "border-success-line bg-success-subtle text-success"
                  : "border-line bg-surface text-fg hover:bg-hover"
              }`}
            >
              {stripPinned ? t("transfer.pinnedStrippedBtn") : t("transfer.stripPinnedBtn")}
            </button>
            {!stripPinned && (
              <label className="inline-flex items-center gap-1.5 text-[11px] text-fg cursor-pointer">
                <input
                  type="checkbox"
                  disabled={executing}
                  checked={allowPinnedWrite}
                  onChange={(e) => onAllowPinnedWriteChange(e.target.checked)}
                  data-testid="transfer-allow-pinned-checkbox"
                  className="rounded border-line accent-accent"
                />
                <span>{t("transfer.allowPinnedConfirm")}</span>
              </label>
            )}
          </div>
        </div>
      )}
    </>
  );
}
