import {
  ActionGetMachineCLIStatus,
  ActionInstallMachineCLI,
  type CLIInstallJobSnapshot,
  type GetMachineCLIStatusResponse,
  type HydraClient,
  type InstallMachineCLIPayload,
  type InstallMachineCLIResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  captureCacheEpoch,
  isCacheEpochCurrent,
  registerCacheClearer,
  type CacheClearEpochSnapshot,
} from "../cache/cacheLifecycle.js";
import {
  useCliInstallStore,
  type BatchCLIUpdateFailure,
} from "./cliInstallStore.js";

interface PendingJobWaiter {
  jobId: string;
  resolve: (job: CLIInstallJobSnapshot | null) => void;
}

interface ActiveBatchRun {
  machineId: string;
  runId: number;
  epoch: CacheClearEpochSnapshot;
  cancelled: boolean;
  activeJobId: string | null;
  waiter: PendingJobWaiter | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
}

export interface StartMachineCLIBatchUpdateOptions {
  machineId: string;
  queue: string[];
  skippedMajorCount: number;
  useMachineProxy?: boolean;
  client: HydraClient;
  vault: VaultKeyManager;
  batchPollIntervalMs: number;
  errStartFallback: string;
  errFailedFallback: string;
  onRequestUnlock: () => void;
  onActionError: (msg: string) => void;
  onDiscoveryNeeded?: () => Promise<void>;
  onReloadStatus?: () => Promise<void>;
  applyJobEvent: (
    prev: GetMachineCLIStatusResponse | null,
    job: CLIInstallJobSnapshot,
    machineId: string
  ) => GetMachineCLIStatusResponse | null;
  isTerminalStatus: (status: string | undefined) => boolean;
}

let nextBatchRunId = 0;
const activeRuns = new Map<string, ActiveBatchRun>();

function clearRunWaiter(
  run: ActiveBatchRun,
  resolvedJob: CLIInstallJobSnapshot | null = null
): void {
  if (run.pollTimer !== null) {
    clearTimeout(run.pollTimer);
    run.pollTimer = null;
  }
  const waiter = run.waiter;
  run.waiter = null;
  waiter?.resolve(resolvedJob);
}

function abortMachineRun(machineId: string): void {
  const run = activeRuns.get(machineId);
  if (!run) return;
  run.cancelled = true;
  run.activeJobId = null;
  clearRunWaiter(run, null);
  activeRuns.delete(machineId);
}

function isRunActive(run: ActiveBatchRun): boolean {
  return (
    activeRuns.get(run.machineId) === run &&
    !run.cancelled &&
    isCacheEpochCurrent(run.machineId, run.epoch)
  );
}

/**
 * Notifies an active per-machine batch runner when a live `machine.cli_install_updated`
 * WS event reaches a terminal state, resolving the current step immediately without
 * waiting for the next fallback poll tick.
 */
export function notifyBatchRunnerJobSnapshot(
  machineId: string,
  snapshot: CLIInstallJobSnapshot,
  isTerminalStatus: (status: string | undefined) => boolean
): void {
  const run = activeRuns.get(machineId);
  if (!run || !run.waiter) return;
  if (run.waiter.jobId === snapshot.job_id && isTerminalStatus(snapshot.status)) {
    clearRunWaiter(run, snapshot);
  }
}

/**
 * Cancels an in-flight batch update for `machineId`, immediately marking the shared
 * `cliInstallStore` entry non-running so tab switches or machine switches can never
 * leave an orphaned `batchUpdate.running === true` spinner.
 * Returns the active job ID (if any) so the caller can issue a signed cancel RPC.
 */
export function cancelMachineCLIBatchUpdate(machineId: string | null): string | null {
  if (!machineId) return null;
  const run = activeRuns.get(machineId);
  const activeJobId =
    run?.activeJobId ??
    useCliInstallStore.getState().byMachine[machineId]?.cliStatus?.active_job?.job_id ??
    null;

  if (run) {
    run.cancelled = true;
    run.activeJobId = null;
    clearRunWaiter(run, null);
    activeRuns.delete(machineId);
  }

  useCliInstallStore.getState().setBatchUpdate(machineId, (prev) =>
    prev
      ? {
          ...prev,
          running: false,
          currentCli: null,
          cancelled: true,
          finished: true,
        }
      : null
  );

  return activeJobId;
}

export function hasActiveMachineCLIBatchRun(machineId: string | null): boolean {
  if (!machineId) return false;
  return activeRuns.has(machineId);
}

function waitForBatchJobTerminal(
  run: ActiveBatchRun,
  initialJob: CLIInstallJobSnapshot,
  opts: Pick<
    StartMachineCLIBatchUpdateOptions,
    "client" | "batchPollIntervalMs" | "applyJobEvent" | "isTerminalStatus"
  >
): Promise<CLIInstallJobSnapshot | null> {
  if (opts.isTerminalStatus(initialJob.status)) {
    return Promise.resolve(initialJob);
  }
  return new Promise((resolve) => {
    run.waiter = {
      jobId: initialJob.job_id,
      resolve,
    };

    const scheduleNext = () => {
      if (!isRunActive(run) || run.waiter?.jobId !== initialJob.job_id) {
        return;
      }
      run.pollTimer = setTimeout(() => {
        run.pollTimer = null;
        if (!isRunActive(run) || run.waiter?.jobId !== initialJob.job_id) {
          clearRunWaiter(run, null);
          return;
        }
        if (typeof opts.client.rpc !== "function") {
          scheduleNext();
          return;
        }
        const pollEpoch = captureCacheEpoch(run.machineId);
        void opts.client
          .rpc<GetMachineCLIStatusResponse>(
            run.machineId,
            ActionGetMachineCLIStatus,
            {}
          )
          .then((resp) => {
            if (
              !isRunActive(run) ||
              !isCacheEpochCurrent(run.machineId, pollEpoch)
            ) {
              clearRunWaiter(run, null);
              return;
            }
            const payload = resp.payload;
            if (!payload) {
              scheduleNext();
              return;
            }
            const matched =
              payload.last_job?.job_id === initialJob.job_id
                ? payload.last_job
                : payload.active_job?.job_id === initialJob.job_id
                  ? payload.active_job
                  : null;
            if (matched) {
              useCliInstallStore
                .getState()
                .setCliStatus(run.machineId, (prev) =>
                  opts.applyJobEvent(prev ?? payload, matched, run.machineId)
                );
              if (opts.isTerminalStatus(matched.status)) {
                clearRunWaiter(run, matched);
                return;
              }
            } else if (
              !payload.active_job &&
              payload.last_job &&
              (payload.last_job.cli === initialJob.cli ||
                (typeof payload.last_job.started_at === "number" &&
                  typeof initialJob.started_at === "number" &&
                  payload.last_job.started_at >= initialJob.started_at))
            ) {
              useCliInstallStore
                .getState()
                .setCliStatus(run.machineId, (prev) =>
                  opts.applyJobEvent(prev ?? payload, payload.last_job!, run.machineId)
                );
              if (opts.isTerminalStatus(payload.last_job.status)) {
                clearRunWaiter(run, payload.last_job);
                return;
              }
            }
            scheduleNext();
          })
          .catch(() => {
            if (isRunActive(run) && run.waiter?.jobId === initialJob.job_id) {
              scheduleNext();
            }
          });
      }, opts.batchPollIntervalMs);
    };

    scheduleNext();
  });
}

/**
 * Headless per-machine serial `Update All` orchestrator decoupled from React component
 * mount lifetimes. Switching Settings tabs (`System Updates` <-> `Machine & Skills`)
 * or selecting another machine lets the run finish cleanly against `useCliInstallStore`,
 * while logout / machine revocation (`cacheLifecycle`) aborts it immediately with
 * strict `[C2-1]` cache-epoch fencing.
 */
export async function startMachineCLIBatchUpdate(
  opts: StartMachineCLIBatchUpdateOptions
): Promise<void> {
  const { machineId, queue, skippedMajorCount } = opts;
  if (!machineId || queue.length === 0 || activeRuns.has(machineId)) {
    return;
  }

  const epoch = captureCacheEpoch(machineId);
  const run: ActiveBatchRun = {
    machineId,
    runId: ++nextBatchRunId,
    epoch,
    cancelled: false,
    activeJobId: null,
    waiter: null,
    pollTimer: null,
  };
  activeRuns.set(machineId, run);

  const succeeded: string[] = [];
  const failed: BatchCLIUpdateFailure[] = [];
  let cancelled = false;

  const store = useCliInstallStore.getState();
  store.setBatchUpdate(machineId, {
    running: true,
    queue,
    total: queue.length,
    currentIndex: 0,
    currentCli: queue[0] ?? null,
    succeeded: [],
    failed: [],
    cancelled: false,
    skippedMajorCount,
    finished: false,
  });

  try {
    for (let i = 0; i < queue.length; i++) {
      if (!isRunActive(run)) {
        cancelled = true;
        break;
      }
      const cli = queue[i]!;
      useCliInstallStore.getState().setBatchUpdate(machineId, {
        running: true,
        queue,
        total: queue.length,
        currentIndex: i,
        currentCli: cli,
        succeeded: [...succeeded],
        failed: [...failed],
        cancelled: false,
        skippedMajorCount,
        finished: false,
      });

      if (!opts.vault.isUnlocked()) {
        opts.onRequestUnlock();
        cancelled = true;
        break;
      }

      try {
        const payload: InstallMachineCLIPayload = {
          cli,
          action: "update",
          ...(typeof opts.useMachineProxy === "boolean"
            ? { use_machine_proxy: opts.useMachineProxy }
            : {}),
        };
        const env = await opts.vault.signWriteEnvelope(
          machineId,
          ActionInstallMachineCLI,
          payload
        );
        if (!isRunActive(run)) {
          cancelled = true;
          break;
        }
        const resp = await opts.client.rpc<InstallMachineCLIResponse>(
          machineId,
          ActionInstallMachineCLI,
          env
        );
        if (!isRunActive(run)) {
          cancelled = true;
          break;
        }
        if (resp.error) {
          const errMsg = resp.error.message || opts.errStartFallback;
          if (resp.error.code === "ERR_MACHINE_READONLY") {
            opts.onActionError(errMsg);
            failed.push({ cli, error: errMsg });
            cancelled = true;
            break;
          }
          failed.push({ cli, error: errMsg });
          continue;
        }
        const job = resp.payload?.job;
        if (!job) {
          failed.push({ cli, error: opts.errStartFallback });
          continue;
        }
        run.activeJobId = job.job_id;
        useCliInstallStore.getState().setCliStatus(machineId, (prev) =>
          opts.applyJobEvent(prev, job, machineId)
        );

        const finalJob = await waitForBatchJobTerminal(run, job, opts);
        run.activeJobId = null;
        if (!isRunActive(run)) {
          cancelled = true;
          break;
        }
        if (!finalJob || finalJob.status === "cancelled") {
          cancelled = true;
          break;
        }
        if (finalJob.status === "succeeded") {
          succeeded.push(cli);
        } else {
          failed.push({
            cli,
            error: finalJob.error || opts.errFailedFallback,
          });
        }
      } catch (e) {
        run.activeJobId = null;
        if (!isRunActive(run)) {
          cancelled = true;
          break;
        }
        failed.push({
          cli,
          error: e instanceof Error ? e.message : opts.errStartFallback,
        });
      }
    }
  } finally {
    run.activeJobId = null;
    clearRunWaiter(run, null);
    const wasStillOwner = activeRuns.get(machineId) === run;
    if (wasStillOwner) {
      activeRuns.delete(machineId);
    }

    // Only commit terminal summary if this machine/session epoch is still valid
    // and the run wasn't already cancelled/cleared by cancelMachineCLIBatchUpdate or cache clear.
    if (wasStillOwner && isCacheEpochCurrent(machineId, epoch)) {
      useCliInstallStore.getState().setBatchUpdate(machineId, {
        running: false,
        queue,
        total: queue.length,
        currentIndex: queue.length,
        currentCli: null,
        succeeded,
        failed,
        cancelled,
        skippedMajorCount,
        finished: true,
      });
      void opts.onDiscoveryNeeded?.();
      void opts.onReloadStatus?.();
    }
  }
}

const SINGLE_POLL_MAX_DELAY_MS = 15_000;
const SINGLE_POLL_MAX_CONSECUTIVE_ERRORS = 5;

function isFatalPollAuthError(code?: string): boolean {
  return (
    code === "ERR_UNAUTHORIZED" ||
    code === "ERR_UNAUTHENTICATED" ||
    code === "ERR_FORBIDDEN"
  );
}

export interface StartSingleCLIInstallPollOptions {
  client: HydraClient;
  machineId: string;
  activeJobId: string;
  baseIntervalMs: number;
  isMachineStillActive: () => boolean;
  isLegacyUnsupported: (code?: string, message?: string) => boolean;
  isTerminalStatus: (status: string | undefined) => boolean;
  applyJobEvent: (
    prev: GetMachineCLIStatusResponse | null,
    job: CLIInstallJobSnapshot,
    machineId: string
  ) => GetMachineCLIStatusResponse | null;
  onJobSucceeded: (jobId: string) => void;
}

/**
 * Chained-timeout fallback poller with exponential backoff for single-CLI install/update
 * jobs. Stops immediately on terminal job status, replaced active job, fatal auth/legacy
 * errors, max consecutive transient errors, unmount, or `[C2-1]` cache-epoch invalidation.
 */
export function startSingleCLIInstallPoll(
  opts: StartSingleCLIInstallPollOptions
): () => void {
  let cancelled = false;
  let consecutiveErrors = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const baseDelay = Math.max(50, opts.baseIntervalMs);

  const stopPolling = () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedulePoll = (delayMs: number) => {
    if (cancelled || !opts.isMachineStillActive()) return;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled || !opts.isMachineStillActive()) return;
      const pollEpoch = captureCacheEpoch(opts.machineId);
      void opts.client
        .rpc<GetMachineCLIStatusResponse>(
          opts.machineId,
          ActionGetMachineCLIStatus,
          {}
        )
        .then((resp) => {
          if (
            cancelled ||
            !opts.isMachineStillActive() ||
            !isCacheEpochCurrent(opts.machineId, pollEpoch)
          ) {
            stopPolling();
            return;
          }
          if (resp.error) {
            if (
              opts.isLegacyUnsupported(resp.error.code, resp.error.message) ||
              isFatalPollAuthError(resp.error.code)
            ) {
              if (opts.isLegacyUnsupported(resp.error.code, resp.error.message)) {
                useCliInstallStore.getState().setLegacyUnsupported(opts.machineId, true);
                useCliInstallStore.getState().setCliStatus(opts.machineId, null);
              }
              stopPolling();
              return;
            }
            consecutiveErrors += 1;
            if (consecutiveErrors >= SINGLE_POLL_MAX_CONSECUTIVE_ERRORS) {
              stopPolling();
              return;
            }
            schedulePoll(
              Math.min(baseDelay * 2 ** consecutiveErrors, SINGLE_POLL_MAX_DELAY_MS)
            );
            return;
          }

          consecutiveErrors = 0;
          const payload = resp.payload;
          if (!payload) {
            schedulePoll(baseDelay);
            return;
          }

          const matched =
            payload.last_job?.job_id === opts.activeJobId
              ? payload.last_job
              : payload.active_job?.job_id === opts.activeJobId
                ? payload.active_job
                : !payload.active_job && payload.last_job
                  ? payload.last_job
                  : null;

          if (matched) {
            useCliInstallStore
              .getState()
              .setCliStatus(opts.machineId, (prev) =>
                opts.applyJobEvent(prev ?? payload, matched, opts.machineId)
              );
            if (opts.isTerminalStatus(matched.status)) {
              stopPolling();
              if (matched.status === "succeeded") {
                opts.onJobSucceeded(matched.job_id);
              }
              return;
            }
            schedulePoll(baseDelay);
            return;
          }

          if (payload.active_job && payload.active_job.job_id !== opts.activeJobId) {
            useCliInstallStore.getState().setCliStatus(opts.machineId, payload);
            stopPolling();
            return;
          }

          if (!payload.active_job) {
            useCliInstallStore.getState().setCliStatus(opts.machineId, payload);
            stopPolling();
            return;
          }

          schedulePoll(baseDelay);
        })
        .catch(() => {
          if (cancelled || !isCacheEpochCurrent(opts.machineId, pollEpoch)) {
            stopPolling();
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= SINGLE_POLL_MAX_CONSECUTIVE_ERRORS) {
            stopPolling();
            return;
          }
          schedulePoll(
            Math.min(baseDelay * 2 ** consecutiveErrors, SINGLE_POLL_MAX_DELAY_MS)
          );
        });
    }, delayMs);
  };

  schedulePoll(baseDelay);
  return stopPolling;
}

registerCacheClearer({
  clearMachine: (machineId) => {
    abortMachineRun(machineId);
  },
  pruneMachines: (validMachineIds) => {
    for (const machineId of Array.from(activeRuns.keys())) {
      if (!validMachineIds.has(machineId)) {
        abortMachineRun(machineId);
      }
    }
  },
  clearAll: () => {
    for (const machineId of Array.from(activeRuns.keys())) {
      abortMachineRun(machineId);
    }
  },
});
