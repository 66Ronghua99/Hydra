import type {
  CLIInstallJobSnapshot,
  GetMachineCLIStatusResponse,
  GetMachineConfigResponse,
  MachineCLIItemStatus,
  UpdateMachineConfigPayload,
} from "@hydra/protocol";
import { orderedCLIsForConfig } from "./machineConfigHelpers.js";

export type CLIInstallTerminalStatus = "succeeded" | "failed" | "cancelled";

export function isTerminalCLIInstallStatus(
  status: string | undefined
): status is CLIInstallTerminalStatus {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/**
 * Merges an incoming CLIInstallJobSnapshot against the previously known snapshot,
 * strictly enforcing machine isolation and preventing stale out-of-order RPC/WS
 * frames from regressing a terminal job back to `running` or truncating newer logs.
 */
export function mergeCLIInstallJobSnapshot(
  prev: CLIInstallJobSnapshot | null | undefined,
  next: CLIInstallJobSnapshot | null | undefined,
  expectedMachineId?: string | null
): CLIInstallJobSnapshot | null {
  if (!next || typeof next.job_id !== "string" || !next.job_id) {
    return prev ?? null;
  }
  if (expectedMachineId && next.machine_id && next.machine_id !== expectedMachineId) {
    return prev ?? null;
  }
  if (!prev) {
    return next;
  }
  if (prev.job_id !== next.job_id) {
    // Reject strictly older job snapshots from a previous run
    if (
      typeof prev.started_at === "number" &&
      typeof next.started_at === "number" &&
      prev.started_at > 0 &&
      next.started_at > 0 &&
      next.started_at < prev.started_at
    ) {
      return prev;
    }
    return next;
  }

  // Same job_id: never regress a terminal state back to running
  if (isTerminalCLIInstallStatus(prev.status) && !isTerminalCLIInstallStatus(next.status)) {
    return prev;
  }
  if (
    typeof prev.updated_at === "number" &&
    typeof next.updated_at === "number" &&
    prev.updated_at > 0 &&
    next.updated_at > 0 &&
    next.updated_at < prev.updated_at
  ) {
    return prev;
  }
  if (
    prev.status === "running" &&
    next.status === "running" &&
    prev.updated_at === next.updated_at &&
    (next.log_tail?.length ?? 0) < (prev.log_tail?.length ?? 0)
  ) {
    return prev;
  }
  return next;
}

/**
 * Applies a live `machine.cli_install_updated` or RPC job snapshot into the current
 * `GetMachineCLIStatusResponse`, guarding against machine mismatch and terminal regression.
 */
export function applyCLIInstallJobEventToStatus(
  prevStatus: GetMachineCLIStatusResponse | null,
  incomingJob: CLIInstallJobSnapshot | null | undefined,
  expectedMachineId?: string | null
): GetMachineCLIStatusResponse | null {
  if (!prevStatus || !incomingJob || !incomingJob.job_id) {
    return prevStatus;
  }
  const targetMachineId = expectedMachineId ?? prevStatus.machine_id;
  if (incomingJob.machine_id && incomingJob.machine_id !== targetMachineId) {
    return prevStatus;
  }

  // If the same job_id is already terminal in last_job, never resurrect it to running
  if (
    prevStatus.last_job &&
    prevStatus.last_job.job_id === incomingJob.job_id &&
    isTerminalCLIInstallStatus(prevStatus.last_job.status) &&
    !isTerminalCLIInstallStatus(incomingJob.status)
  ) {
    return prevStatus;
  }

  if (incomingJob.status === "running") {
    const mergedActive = mergeCLIInstallJobSnapshot(
      prevStatus.active_job,
      incomingJob,
      targetMachineId
    );
    if (!mergedActive || mergedActive === prevStatus.active_job) {
      return prevStatus;
    }
    return {
      ...prevStatus,
      active_job: mergedActive,
    };
  }

  // Terminal state (succeeded / failed / cancelled)
  const baseForMerge =
    prevStatus.active_job?.job_id === incomingJob.job_id
      ? prevStatus.active_job
      : prevStatus.last_job;
  const mergedTerminal = mergeCLIInstallJobSnapshot(
    baseForMerge,
    incomingJob,
    targetMachineId
  );
  if (!mergedTerminal) {
    return prevStatus;
  }

  const nextActive =
    prevStatus.active_job && prevStatus.active_job.job_id === mergedTerminal.job_id
      ? undefined
      : prevStatus.active_job;

  let nextClis = prevStatus.clis;
  if (mergedTerminal.status === "succeeded") {
    nextClis = prevStatus.clis.map((item) => {
      if (item.cli !== mergedTerminal.cli) return item;
      const nextVersion = mergedTerminal.version || item.version;
      const reachedLatest =
        Boolean(item.latest_version) &&
        Boolean(nextVersion) &&
        formatCLIVersionBadge(nextVersion) === formatCLIVersionBadge(item.latest_version);
      return {
        ...item,
        installed: true,
        resolved_path: mergedTerminal.resolved_path || item.resolved_path,
        version: nextVersion,
        needs_binary_path_pin:
          typeof mergedTerminal.needs_binary_path_pin === "boolean"
            ? mergedTerminal.needs_binary_path_pin
            : item.needs_binary_path_pin,
        ...(reachedLatest
          ? {
              update_available: false,
              update_bump_kind: "none" as const,
            }
          : {}),
      };
    });
  }

  const recomputedCounts =
    mergedTerminal.status === "succeeded" &&
    (typeof prevStatus.update_available_count === "number" ||
      typeof prevStatus.safe_update_available_count === "number")
      ? {
          update_available_count: nextClis.filter(
            (item) => item.installed && Boolean(item.update_available)
          ).length,
          safe_update_available_count: selectSafeUpdateAllCLIs(nextClis).length,
        }
      : {};

  return {
    ...prevStatus,
    ...recomputedCounts,
    clis: nextClis,
    active_job: nextActive,
    last_job: mergedTerminal,
  };
}

export function findCLIStatusItem(
  cliStatus: GetMachineCLIStatusResponse | null | undefined,
  cli: string
): MachineCLIItemStatus | undefined {
  return cliStatus?.clis?.find((item) => item.cli === cli);
}

export function getJobForCLI(
  cliStatus: GetMachineCLIStatusResponse | null | undefined,
  cli: string
): CLIInstallJobSnapshot | null {
  if (!cliStatus) return null;
  if (cliStatus.active_job?.cli === cli) return cliStatus.active_job;
  if (cliStatus.last_job?.cli === cli) return cliStatus.last_job;
  return null;
}

export function formatCLIVersionBadge(rawVersion?: string): string {
  const firstLine = (rawVersion ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "";
  const semverMatch = firstLine.match(/\b(v?\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\b/i);
  if (semverMatch?.[1]) {
    const token = semverMatch[1];
    return /^[vV]/.test(token) ? `v${token.slice(1)}` : `v${token}`;
  }
  return firstLine.length > 24 ? `${firstLine.slice(0, 21)}...` : firstLine;
}

export function shouldOfferPostInstallEnable(
  cli: string,
  config: GetMachineConfigResponse | null,
  cliItem: MachineCLIItemStatus | undefined,
  job: CLIInstallJobSnapshot | null
): boolean {
  if (!config || !job || job.status !== "succeeded") return false;
  const alreadyEnabled = (config.enabled_clis ?? []).includes(cli);
  const pinPath = job.resolved_path || cliItem?.resolved_path || "";
  const needsPin =
    Boolean(job.needs_binary_path_pin || cliItem?.needs_binary_path_pin) &&
    Boolean(pinPath) &&
    (config.cli_policies?.[cli]?.binary_path ?? "") !== pinPath;
  return !alreadyEnabled || needsPin;
}

export function buildQuickEnableCLIPayload(
  config: GetMachineConfigResponse | null,
  cli: string,
  job: CLIInstallJobSnapshot | null,
  cliItem?: MachineCLIItemStatus
): UpdateMachineConfigPayload | null {
  if (!config) return null;
  const payload: UpdateMachineConfigPayload = {};
  let changed = false;

  const origEnabled = config.enabled_clis ?? [];
  if (!origEnabled.includes(cli)) {
    const nextSet = new Set([...origEnabled, cli]);
    const ordered = orderedCLIsForConfig(config).filter((c) => nextSet.has(c));
    if (!ordered.includes(cli)) ordered.push(cli);
    payload.enabled_clis = ordered;
    changed = true;
  }

  const pinPath = job?.resolved_path || cliItem?.resolved_path || "";
  const needsPin = Boolean(job?.needs_binary_path_pin || cliItem?.needs_binary_path_pin);
  if (needsPin && pinPath && (config.cli_policies?.[cli]?.binary_path ?? "") !== pinPath) {
    payload.cli_policies = {
      [cli]: {
        binary_path: pinPath,
      },
    };
    changed = true;
  }

  return changed ? payload : null;
}

export function isCLIInstallJobEventPayload(
  payload: unknown
): payload is CLIInstallJobSnapshot {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  return (
    typeof p.job_id === "string" &&
    p.job_id.length > 0 &&
    typeof p.cli === "string" &&
    p.cli.length > 0 &&
    typeof p.status === "string" &&
    p.status.length > 0
  );
}

/**
 * Strictly validates external documentation URLs received from remote agents.
 * Allows only `https://` URLs with a valid hostname and rejects `javascript:`,
 * `data:`, `http:`, control characters, and malformed URLs.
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

export type { BatchCLIUpdateState } from "../stores/cliInstallStore.js";

export type ExtendedCLIInstallStrategy = "auto_package" | "auto_native" | "guided_copy";

export type CLIInstallOrigin =
  | "npm_global"
  | "uv_tool"
  | "native_self_update"
  | "native_installer"
  | "homebrew"
  | "pinned_custom"
  | "unknown"
  | (string & {});

/**
 * Backward-compatible extension of `MachineCLIItemStatus` for the `auto_native`,
 * `install_origin`, and `shadowed_warning` fields emitted by newer agents.
 */
export type ExtendedMachineCLIItemStatus = Omit<
  MachineCLIItemStatus,
  "install_strategy"
> & {
  install_strategy?: ExtendedCLIInstallStrategy | (string & {});
  install_origin?: CLIInstallOrigin;
  shadowed_warning?: string;
};

export function isAutoManagedCLIStrategy(strategy?: string): boolean {
  return strategy === "auto_package" || strategy === "auto_native";
}

export function getCLIInstallOrigin(
  item: MachineCLIItemStatus | ExtendedMachineCLIItemStatus | null | undefined
): string {
  if (!item) return "";
  const raw = (item as ExtendedMachineCLIItemStatus).install_origin;
  return typeof raw === "string" ? raw.trim() : "";
}

export function getCLIShadowedWarning(
  item: MachineCLIItemStatus | ExtendedMachineCLIItemStatus | null | undefined
): string {
  if (!item) return "";
  const raw = (item as ExtendedMachineCLIItemStatus).shadowed_warning;
  return typeof raw === "string" ? raw.trim() : "";
}

export type CLIOriginI18nKey =
  | "machineConfig.cliOrigin.npm_global"
  | "machineConfig.cliOrigin.uv_tool"
  | "machineConfig.cliOrigin.native_self_update"
  | "machineConfig.cliOrigin.native_installer"
  | "machineConfig.cliOrigin.homebrew"
  | "machineConfig.cliOrigin.pinned_custom";

export function getCLIInstallOriginI18nKey(origin?: string): CLIOriginI18nKey | null {
  switch ((origin ?? "").trim().toLowerCase()) {
    case "npm_global":
      return "machineConfig.cliOrigin.npm_global";
    case "uv_tool":
      return "machineConfig.cliOrigin.uv_tool";
    case "native_self_update":
      return "machineConfig.cliOrigin.native_self_update";
    case "native_installer":
      return "machineConfig.cliOrigin.native_installer";
    case "homebrew":
      return "machineConfig.cliOrigin.homebrew";
    case "pinned_custom":
      return "machineConfig.cliOrigin.pinned_custom";
    default:
      return null;
  }
}

/**
 * Determines whether the `install_origin` pill adds non-redundant information beyond
 * the primary update source label (`via native updater`, `via npm`, `via uv`).
 * Preserves `pinned_custom` alongside `auto_native`, and suppresses only exact duplicates.
 */
export function shouldShowCLIOriginBadge(
  strategy?: string,
  packageManager?: string,
  origin?: string
): boolean {
  const normOrigin = (origin ?? "").trim().toLowerCase();
  if (!getCLIInstallOriginI18nKey(normOrigin)) return false;
  const normPm = (packageManager ?? "").trim().toLowerCase();
  if (strategy === "auto_native" && normOrigin === "native_self_update") {
    return false;
  }
  if (strategy === "auto_package" && normPm === "npm" && normOrigin === "npm_global") {
    return false;
  }
  if (strategy === "auto_package" && normPm === "uv" && normOrigin === "uv_tool") {
    return false;
  }
  return true;
}

/**
 * Returns true iff a CLI item is eligible for unattended batch "Update All":
 * installed, auto-managed (`auto_package` or `auto_native`), update available,
 * and strictly patch or minor bump.
 * Never includes major, unknown, guided_copy (agy), or missing-prereq items.
 */
export function isSafeAutoUpdateCLI(
  item: MachineCLIItemStatus | ExtendedMachineCLIItemStatus
): boolean {
  return Boolean(
    item.installed &&
      isAutoManagedCLIStrategy(item.install_strategy) &&
      !item.install_prereq_missing &&
      item.update_available &&
      (item.update_bump_kind === "patch" || item.update_bump_kind === "minor")
  );
}

/**
 * Strictly filters the safe queue for `Update All` (patch/minor auto_package only).
 */
export function selectSafeUpdateAllCLIs(
  clis: ReadonlyArray<MachineCLIItemStatus> | null | undefined
): MachineCLIItemStatus[] {
  if (!Array.isArray(clis)) return [];
  return clis.filter(isSafeAutoUpdateCLI);
}

/**
 * Counts installed CLIs with a major update available (skipped by `Update All`).
 */
export function countSkippedMajorUpdates(
  clis: ReadonlyArray<MachineCLIItemStatus> | null | undefined
): number {
  if (!Array.isArray(clis)) return 0;
  return clis.filter(
    (item) =>
      item.installed &&
      Boolean(item.update_available) &&
      item.update_bump_kind === "major"
  ).length;
}

/**
 * Counts total installed CLIs with any available update (patch, minor, or major).
 */
export function countUpdateAvailableCLIs(
  cliStatus: GetMachineCLIStatusResponse | null | undefined
): number {
  if (!cliStatus || !Array.isArray(cliStatus.clis)) return 0;
  const computed = cliStatus.clis.filter(
    (item) => item.installed && Boolean(item.update_available)
  ).length;
  if (computed > 0) return computed;
  return typeof cliStatus.update_available_count === "number" &&
    cliStatus.update_available_count > 0
    ? cliStatus.update_available_count
    : 0;
}

/**
 * Counts installed CLIs eligible for safe `Update All`.
 */
export function countSafeUpdateAllCLIs(
  cliStatus: GetMachineCLIStatusResponse | null | undefined
): number {
  if (!cliStatus || !Array.isArray(cliStatus.clis)) return 0;
  return selectSafeUpdateAllCLIs(cliStatus.clis).length;
}

export type RelativeUpdateCheckPart =
  | { kind: "none" }
  | { kind: "just_now" }
  | { kind: "minutes"; count: number }
  | { kind: "hours"; count: number }
  | { kind: "days"; count: number };

export function computeRelativeUpdateCheckPart(
  unixSec?: number,
  nowMs: number = Date.now()
): RelativeUpdateCheckPart {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) {
    return { kind: "none" };
  }
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - Math.floor(unixSec));
  if (diffSec < 60) return { kind: "just_now" };
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return { kind: "minutes", count: mins };
  const hours = Math.floor(mins / 60);
  if (hours < 24) return { kind: "hours", count: hours };
  return { kind: "days", count: Math.floor(hours / 24) };
}
