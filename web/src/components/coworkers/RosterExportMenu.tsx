import React, { useEffect, useRef } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, Copy, Download, Loader2, X } from "lucide-react";
import type { MachineInfo } from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";

export type RosterExportAction =
  | { kind: "copy" }
  | { kind: "download" }
  | { kind: "push"; targetMachine: MachineInfo };

export interface RosterExportMenuProps {
  t: TranslateFn;
  pushMenuRef: React.RefObject<HTMLDivElement | null>;
  selectMode: boolean;
  allVisibleSelected: boolean;
  selectedCount: number;
  includeMemory: boolean;
  exportBusy: boolean;
  exportNotice: string;
  exportError: string;
  pushMenuOpen: boolean;
  writableOtherMachines: ReadonlyArray<MachineInfo>;
  onToggleSelectAllVisible: () => void;
  onIncludeMemoryChange: (checked: boolean) => void;
  onSetPushMenuOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  onRunExportAction: (action: RosterExportAction) => void;
  onExitSelectMode: () => void;
  onDismissNotice: () => void;
  onDismissError: () => void;
}

export function usePushMenuDismiss(
  pushMenuOpen: boolean,
  isTabVisible: boolean,
  setPushMenuOpen: (open: boolean) => void
): React.RefObject<HTMLDivElement | null> {
  const pushMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pushMenuOpen || !isTabVisible || typeof document === "undefined") return;
    const onDocDown = (e: MouseEvent) => {
      if (pushMenuRef.current && !pushMenuRef.current.contains(e.target as Node)) {
        setPushMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPushMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pushMenuOpen, isTabVisible, setPushMenuOpen]);

  return pushMenuRef;
}

export function renderRosterExportMenu({
  t,
  pushMenuRef,
  selectMode,
  allVisibleSelected,
  selectedCount,
  includeMemory,
  exportBusy,
  exportNotice,
  exportError,
  pushMenuOpen,
  writableOtherMachines,
  onToggleSelectAllVisible,
  onIncludeMemoryChange,
  onSetPushMenuOpen,
  onRunExportAction,
  onExitSelectMode,
  onDismissNotice,
  onDismissError,
}: RosterExportMenuProps) {

  return (
    <>
      {selectMode && (
        <div
          data-testid="roster-export-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-line/60 bg-accent-subtle/30 px-3 py-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onToggleSelectAllVisible}
              className="rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg transition"
            >
              {allVisibleSelected ? t("transfer.clearSelection") : t("transfer.selectAll")}
            </button>
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("transfer.selectedCount", { count: selectedCount })}
            </span>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={includeMemory}
                onChange={(e) => onIncludeMemoryChange(e.target.checked)}
                className="rounded border-line accent-accent"
              />
              <span>{t("transfer.exportIncludeMemory")}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={exportBusy || selectedCount === 0}
              onClick={() => onRunExportAction({ kind: "copy" })}
              data-testid="roster-copy-bundle-btn"
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-fg transition"
            >
              {exportBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Copy className="h-3 w-3" />}
              <span>{t("transfer.copyBundleBtn")}</span>
            </button>

            <button
              type="button"
              disabled={exportBusy || selectedCount === 0}
              onClick={() => onRunExportAction({ kind: "download" })}
              data-testid="roster-download-bundle-btn"
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-fg transition"
            >
              <Download className="h-3 w-3" />
              <span>{t("transfer.downloadJsonBtn")}</span>
            </button>

            {writableOtherMachines.length > 0 && (
              <div className="relative" ref={pushMenuRef}>
                <button
                  type="button"
                  disabled={exportBusy || selectedCount === 0}
                  onClick={() => onSetPushMenuOpen((o) => !o)}
                  data-testid="roster-push-machine-btn"
                  className="inline-flex items-center gap-1 rounded-lg border border-accent-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-accent-text transition"
                >
                  <ArrowUpRight className="h-3 w-3" />
                  <span>{t("transfer.syncToMachineBtn")}</span>
                  <ChevronDown className="h-3 w-3" />
                </button>
                {pushMenuOpen && (
                  <div
                    data-testid="roster-push-machine-menu"
                    className="absolute right-0 mt-1 w-52 rounded-xl border border-line bg-surface shadow-lg py-1 z-30"
                  >
                    <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
                      {t("transfer.selectTargetMachine")}
                    </div>
                    {writableOtherMachines.map((m) => (
                      <button
                        key={m.machine_id}
                        type="button"
                        onClick={() => onRunExportAction({ kind: "push", targetMachine: m })}
                        className="w-full px-2.5 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center justify-between gap-2 transition"
                      >
                        <span className="truncate">{m.name || m.machine_id}</span>
                        <ArrowUpRight className="h-3 w-3 text-fg-faint shrink-0" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={exportBusy}
              onClick={onExitSelectMode}
              className="rounded-lg border border-line-subtle bg-surface-subtle hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
            >
              {t("transfer.doneBtn")}
            </button>
          </div>
        </div>
      )}

      {exportNotice && (
        <div
          role="status"
          data-testid="roster-export-notice"
          className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{exportNotice}</span>
          </div>
          <button
            type="button"
            onClick={onDismissNotice}
            className="text-success hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {exportError && (
        <div
          role="alert"
          data-testid="roster-export-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-center justify-between gap-2"
        >
          <span className="truncate">{exportError}</span>
          <button
            type="button"
            onClick={onDismissError}
            className="text-danger hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </>
  );
}
