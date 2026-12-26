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
      : prevStatus.last_job?.job_id === incomingJob.job_id
        ? prevStatus.last_job
        : null;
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
      return {
        ...item,
        installed: true,
        resolved_path: mergedTerminal.resolved_path || item.resolved_path,
        version: mergedTerminal.version || item.version,
        needs_binary_path_pin:
          typeof mergedTerminal.needs_binary_path_pin === "boolean"
            ? mergedTerminal.needs_binary_path_pin
            : item.needs_binary_path_pin,
      };
    });
  }

  return {
    ...prevStatus,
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
