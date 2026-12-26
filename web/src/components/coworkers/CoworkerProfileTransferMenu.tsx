import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Copy,
  Download,
  Share2,
  Upload,
} from "lucide-react";
import type {
  CoworkerDetail,
  CoworkerSummary,
  MachineInfo,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  buildPortableCoworkerBundle,
  copyPortableBundleToClipboard,
  downloadPortableBundleFile,
} from "./coworkerTransfer.js";

export function useTransferMenu() {
  const [transferMenuOpen, setTransferMenuOpen] = useState(false);
  const transferMenuRef = useRef<HTMLDivElement | null>(null);
  const isTabVisible = useTabVisibility();

  useEffect(() => {
    if (!isTabVisible) {
      setTransferMenuOpen(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (!transferMenuOpen || !isTabVisible || typeof document === "undefined") {
      return;
    }
    const onDocDown = (e: MouseEvent) => {
      if (
        transferMenuRef.current &&
        !transferMenuRef.current.contains(e.target as Node)
      ) {
        setTransferMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTransferMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [transferMenuOpen, isTabVisible]);

  const toggleTransferMenu = useCallback(() => {
    setTransferMenuOpen((o) => !o);
  }, []);

  const closeTransferMenu = useCallback(() => {
    setTransferMenuOpen(false);
  }, []);

  return {
    transferMenuOpen,
    transferMenuRef,
    toggleTransferMenu,
    closeTransferMenu,
  };
}

export interface CoworkerProfileTransferMenuProps {
  open: boolean;
  menuRef: React.RefObject<HTMLDivElement | null>;
  summary: CoworkerSummary;
  loadedSoulMd: string;
  loadedMemoryMd: string;
  writableOtherMachines: ReadonlyArray<MachineInfo>;
  writesDisabled: boolean;
  onToggle: () => void;
  onClose: () => void;
  onOverwriteFromBundle?: (coworker: CoworkerSummary) => void;
  onPushToMachine?: (detail: CoworkerDetail, targetMachine: MachineInfo) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
  t: TranslateFn;
}

export function CoworkerProfileTransferMenu({
  open,
  menuRef,
  summary,
  loadedSoulMd,
  loadedMemoryMd,
  writableOtherMachines,
  writesDisabled,
  onToggle,
  onClose,
  onOverwriteFromBundle,
  onPushToMachine,
  onNotice,
  onError,
  t,
}: CoworkerProfileTransferMenuProps) {
  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        data-testid="profile-transfer-menu-btn"
        onClick={onToggle}
        className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
      >
        <Share2 className="h-3 w-3" />
        <span>{t("transfer.profileTransferBtn")}</span>
        <ChevronDown className="h-3 w-3" />
      </button>
      {open && (
        <div
          data-testid="profile-transfer-menu"
          className="absolute right-0 mt-1 w-56 rounded-xl border border-line bg-surface shadow-lg py-1 z-30"
        >
          <button
            type="button"
            data-testid="profile-transfer-copy"
            onClick={() => {
              onClose();
              const detail: CoworkerDetail = {
                summary,
                soul_md: loadedSoulMd,
                memory_md: loadedMemoryMd,
              };
              const bundle = buildPortableCoworkerBundle([detail]);
              void copyPortableBundleToClipboard(bundle)
                .then(() => {
                  onError("");
                  onNotice(
                    t("transfer.copiedSingleNotice", { name: summary.name })
                  );
                })
                .catch((err) => {
                  onError(
                    err instanceof Error
                      ? err.message
                      : t("transfer.errClipboardUnavailable")
                  );
                });
            }}
            className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center gap-2 transition"
          >
            <Copy className="h-3.5 w-3.5 text-fg-muted shrink-0" />
            <span>{t("transfer.copyBundleBtn")}</span>
          </button>

          <button
            type="button"
            data-testid="profile-transfer-download"
            onClick={() => {
              onClose();
              const detail: CoworkerDetail = {
                summary,
                soul_md: loadedSoulMd,
                memory_md: loadedMemoryMd,
              };
              const bundle = buildPortableCoworkerBundle([detail]);
              const filename = downloadPortableBundleFile(bundle);
              onError("");
              onNotice(t("transfer.downloadedNotice", { filename }));
            }}
            className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center gap-2 transition"
          >
            <Download className="h-3.5 w-3.5 text-fg-muted shrink-0" />
            <span>{t("transfer.downloadJsonBtn")}</span>
          </button>

          {!summary.scope_root && onOverwriteFromBundle && (
            <button
              type="button"
              disabled={writesDisabled}
              data-testid="profile-transfer-overwrite"
              onClick={() => {
                onClose();
                onOverwriteFromBundle(summary);
              }}
              className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-40 flex items-center gap-2 transition"
            >
              <Upload className="h-3.5 w-3.5 text-fg-muted shrink-0" />
              <span>{t("transfer.overwriteFromBundleBtn")}</span>
            </button>
          )}

          {writableOtherMachines.length > 0 && onPushToMachine && (
            <>
              <div className="my-1 border-t border-line-subtle" />
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
                {t("transfer.syncToMachineHeading")}
              </div>
              {writableOtherMachines.map((m) => (
                <button
                  key={m.machine_id}
                  type="button"
                  data-testid={`profile-transfer-push-${m.machine_id}`}
                  onClick={() => {
                    onClose();
                    const detail: CoworkerDetail = {
                      summary,
                      soul_md: loadedSoulMd,
                      memory_md: loadedMemoryMd,
                    };
                    onPushToMachine(detail, m);
                  }}
                  className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center justify-between gap-2 transition"
                >
                  <span className="truncate">{m.name || m.machine_id}</span>
                  <ArrowUpRight className="h-3.5 w-3.5 text-fg-faint shrink-0" />
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
