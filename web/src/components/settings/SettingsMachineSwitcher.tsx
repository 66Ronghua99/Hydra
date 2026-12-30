import React, { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Server, ShieldAlert } from "lucide-react";
import type {
  ListCLIAccountsResponse,
  MachineInfo,
  MachineSkillsStatusResponse,
  NetworkAccelConfigView,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";

/**
 * Resolves the effective machine currently targeted inside SettingsModal.
 *
 * Precedence when `machines` is non-empty:
 * 1. Explicit `selectedMachineId` if still present in `machines`;
 * 2. Parent `activeMachine` if present in `machines`;
 * 3. First online machine in `machines`;
 * 4. First machine in `machines`.
 *
 * When `machines` is empty, falls back to `activeMachine` (preserving standalone
 * unit/preview renders where `machines` is omitted) or `null`.
 */
export function resolveSettingsMachine(
  machines: MachineInfo[],
  selectedMachineId: string | null,
  activeMachine: MachineInfo | null
): MachineInfo | null {
  if (machines.length > 0) {
    if (selectedMachineId) {
      const selected = machines.find((m) => m.machine_id === selectedMachineId);
      if (selected) return selected;
    }
    if (activeMachine) {
      const matchedActive = machines.find(
        (m) => m.machine_id === activeMachine.machine_id
      );
      if (matchedActive) return matchedActive;
    }
    return machines.find((m) => m.online) ?? machines[0] ?? null;
  }
  return activeMachine ?? null;
}

export interface SettingsMachineScopedInputs {
  machines: MachineInfo[];
  selectedMachineId: string | null;
  activeMachine: MachineInfo | null;
  initialSkillsStatus?: MachineSkillsStatusResponse | null;
  initialMachineNetworkConfig?: NetworkAccelConfigView | null;
  initialAccountsData?: ListCLIAccountsResponse | null;
}

export interface SettingsMachineScopedProps {
  effectiveMachine: MachineInfo | null;
  sectionKey: string;
  isUsingParentActiveMachine: boolean;
  scopedInitialSkillsStatus: MachineSkillsStatusResponse | null;
  scopedInitialMachineNetworkConfig: NetworkAccelConfigView | null;
  scopedInitialAccountsData: ListCLIAccountsResponse | null;
}

/**
 * Computes the effective machine and crosstalk-safe initial props for
 * machine-scoped settings sections. Parent-supplied initial snapshots are
 * forwarded ONLY when `effectiveMachine` matches `activeMachine`; switching to
 * another machine clears them to `null` and changes `sectionKey` so child
 * sections remount and fetch fresh live data for the target machine.
 */
export function resolveSettingsMachineScopedProps({
  machines,
  selectedMachineId,
  activeMachine,
  initialSkillsStatus = null,
  initialMachineNetworkConfig = null,
  initialAccountsData = null,
}: SettingsMachineScopedInputs): SettingsMachineScopedProps {
  const effectiveMachine = resolveSettingsMachine(
    machines,
    selectedMachineId,
    activeMachine
  );
  const isUsingParentActiveMachine = Boolean(
    effectiveMachine &&
      activeMachine &&
      effectiveMachine.machine_id === activeMachine.machine_id
  );
  return {
    effectiveMachine,
    sectionKey: effectiveMachine?.machine_id ?? "none",
    isUsingParentActiveMachine,
    scopedInitialSkillsStatus: isUsingParentActiveMachine
      ? initialSkillsStatus
      : null,
    scopedInitialMachineNetworkConfig: isUsingParentActiveMachine
      ? initialMachineNetworkConfig
      : null,
    scopedInitialAccountsData: isUsingParentActiveMachine
      ? initialAccountsData
      : null,
  };
}

export interface SettingsMachineSwitcherProps {
  machines: MachineInfo[];
  selectedMachine: MachineInfo | null;
  onSelectMachine: (machineId: string) => void;
  compact?: boolean;
}

export function SettingsMachineSwitcher({
  machines,
  selectedMachine,
  onSelectMachine,
  compact = false,
}: SettingsMachineSwitcherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const [compactMenuPos, setCompactMenuPos] = useState<{ top: number; right: number }>({
    top: 50,
    right: 8,
  });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxId = useId();

  const selectedIndex = selectedMachine
    ? Math.max(
        0,
        machines.findIndex((m) => m.machine_id === selectedMachine.machine_id)
      )
    : 0;

  useEffect(() => {
    if (!open) return;
    setFocusedIndex(selectedIndex);
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open || !compact) return;
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setCompactMenuPos({
        top: Math.round(rect.bottom + 6),
        right: Math.max(8, Math.round(window.innerWidth - rect.right)),
      });
    };
    updatePos();
    window.addEventListener("resize", updatePos);
    return () => window.removeEventListener("resize", updatePos);
  }, [open, compact]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Close only the switcher popover, keeping SettingsModal open.
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (machines.length === 0 || !selectedMachine) {
    return null;
  }

  const safeFocusedIndex = Math.min(focusedIndex, machines.length - 1);

  const handleSelect = (machineId: string) => {
    onSelectMachine(machineId);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setFocusedIndex((safeFocusedIndex + 1) % machines.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setFocusedIndex((safeFocusedIndex - 1 + machines.length) % machines.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setFocusedIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setFocusedIndex(machines.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      const target = machines[safeFocusedIndex];
      if (target) {
        e.preventDefault();
        handleSelect(target.machine_id);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid={compact ? "mobile-settings-machine-switcher" : "settings-machine-switcher"}
      className="relative shrink-0"
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="settings-machine-switcher-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={t("settings.machineSwitcher.aria")}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex items-center justify-between rounded-lg border border-line bg-surface hover:bg-hover text-fg transition ${
          compact
            ? "h-8 px-2 gap-1 text-[11px] max-w-[144px]"
            : "h-7 px-2.5 gap-2 text-xs max-w-[260px]"
        }`}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {!compact && (
            <Server className="h-3.5 w-3.5 text-fg-muted shrink-0" aria-hidden="true" />
          )}
          <span
            aria-label={
              selectedMachine.online
                ? t("settings.machineSwitcher.online")
                : t("settings.machineSwitcher.offline")
            }
            className={`h-2 w-2 rounded-full shrink-0 ${
              selectedMachine.online ? "bg-emerald-500" : "bg-fg-faint"
            }`}
          />
          <span className="font-medium truncate">{selectedMachine.name}</span>
          {!compact && selectedMachine.is_local && (
            <span
              data-testid="settings-machine-switcher-local-badge"
              className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-subtle text-accent-text shrink-0"
            >
              {t("settings.machineSwitcher.thisDevice")}
            </span>
          )}
          {selectedMachine.mode === "readonly" && (
            <span
              data-testid="settings-machine-switcher-ro-badge"
              aria-label={compact ? t("settings.machineSwitcher.readonly") : undefined}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium bg-warning-subtle text-warning shrink-0"
            >
              <ShieldAlert className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              {!compact && t("settings.machineSwitcher.readonly")}
            </span>
          )}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 text-fg-muted shrink-0 transition-transform ${
            open ? "rotate-180" : ""
          }`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t("settings.machineSwitcher.listAria")}
          data-testid="settings-machine-switcher-menu"
          style={
            compact
              ? { top: compactMenuPos.top, right: compactMenuPos.right }
              : undefined
          }
          className={`rounded-xl border border-line bg-surface shadow-xl py-1 max-h-64 overflow-y-auto ${
            compact
              ? "fixed z-[60] w-64 max-w-[calc(100vw-16px)]"
              : "absolute right-0 mt-1.5 z-50 w-64"
          }`}
        >
          {machines.map((m, idx) => {
            const isSelected = m.machine_id === selectedMachine.machine_id;
            const isFocused = idx === safeFocusedIndex;
            return (
              <button
                key={m.machine_id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-testid={`settings-machine-option-${m.machine_id}`}
                onMouseEnter={() => setFocusedIndex(idx)}
                onClick={() => handleSelect(m.machine_id)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition ${
                  isSelected
                    ? "bg-active text-fg font-medium"
                    : isFocused
                    ? "bg-hover text-fg"
                    : "text-fg-secondary hover:bg-hover hover:text-fg"
                }`}
              >
                <span className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    aria-hidden="true"
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      m.online ? "bg-emerald-500" : "bg-fg-faint"
                    }`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate">{m.name}</span>
                      {m.is_local && (
                        <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-accent-subtle text-accent-text shrink-0">
                          {t("settings.machineSwitcher.thisDevice")}
                        </span>
                      )}
                      {m.mode === "readonly" && (
                        <span className="rounded px-1 py-0.5 text-[10px] font-medium bg-warning-subtle text-warning shrink-0">
                          {t("settings.machineSwitcher.readonly")}
                        </span>
                      )}
                    </span>
                    <span className="block text-[10.5px] text-fg-muted truncate">
                      {m.online
                        ? [m.os, m.arch].filter(Boolean).join("/") ||
                          t("settings.machineSwitcher.online")
                        : t("settings.machineSwitcher.offline")}
                    </span>
                  </span>
                </span>
                {isSelected && (
                  <Check className="h-3.5 w-3.5 text-accent-text shrink-0" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
