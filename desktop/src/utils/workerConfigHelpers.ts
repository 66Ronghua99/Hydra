import type { DesktopMessages } from "../i18n/en";
import { isForbiddenWorkspaceRoot } from "./enrollParser";
import {
  manageManagedProcess,
  manageUserService,
  updateAgentConfig,
  type AgentConfigPatch,
  type AgentConfigSummary,
  type ManagedProcessStatus,
  type ServiceStatus,
} from "./tauriApi";

export const ALL_CLIS = [
  "agy",
  "codex",
  "omp",
  "kimi-code",
  "opencode",
  "qwen-code",
  "claude",
] as const;

export const WINDOWS_CLI_INSTALL_GUIDES: Array<{
  id: (typeof ALL_CLIS)[number];
  command: string;
  requiresGitBash: boolean;
}> = [
  { id: "codex", command: "npm install -g @openai/codex", requiresGitBash: false },
  { id: "agy", command: "irm https://antigravity.google/install.ps1 | iex", requiresGitBash: false },
  { id: "kimi-code", command: "irm https://code.kimi.com/install.ps1 | iex", requiresGitBash: true },
  { id: "omp", command: "npm install -g @oh-my-pi/pi-coding-agent", requiresGitBash: false },
  { id: "opencode", command: "npm install -g @opencode/cli@latest", requiresGitBash: false },
  { id: "qwen-code", command: "npm install -g @qwen-code/qwen-code@latest", requiresGitBash: false },
  { id: "claude", command: "npm install -g @anthropic-ai/claude-code@latest", requiresGitBash: false },
];

export interface WorkerConfigDraft {
  allowedRoots: string[];
  enabledClis: string[];
  machineMode: "control" | "readonly";
}

export interface WorkerConfigDiff {
  rootsDirty: boolean;
  clisDirty: boolean;
  modeDirty: boolean;
  hasUnsavedChanges: boolean;
  needsAgentRestart: boolean;
  addedRoots: string[];
  removedRoots: string[];
}

export function normalizeWorkerConfigDraft(cfg: {
  allowed_roots: string[];
  enabled_clis: string[];
  mode: string;
}): WorkerConfigDraft {
  return {
    allowedRoots: [...cfg.allowed_roots],
    enabledClis: [...cfg.enabled_clis],
    machineMode: cfg.mode === "control" ? "control" : "readonly",
  };
}

function canonicalUniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Computes exact dirty state between the user's in-progress edits and the last synced
 * `config.yaml` snapshot (`Issue #181`). Uses set-level comparison for `allowed_roots`
 * and `enabled_clis` so removing and re-adding the same entry returns cleanly to non-dirty.
 */
export function computeWorkerConfigDiff(
  draft: WorkerConfigDraft,
  baseline: WorkerConfigDraft
): WorkerConfigDiff {
  const draftRoots = canonicalUniqueStrings(draft.allowedRoots);
  const baseRoots = canonicalUniqueStrings(baseline.allowedRoots);
  const draftRootSet = new Set(draftRoots);
  const baseRootSet = new Set(baseRoots);

  const addedRoots = draftRoots.filter((r) => !baseRootSet.has(r));
  const removedRoots = baseRoots.filter((r) => !draftRootSet.has(r));
  const rootsDirty = addedRoots.length > 0 || removedRoots.length > 0;

  const draftClis = canonicalUniqueStrings(draft.enabledClis);
  const baseClis = canonicalUniqueStrings(baseline.enabledClis);
  const draftCliSet = new Set(draftClis);
  const baseCliSet = new Set(baseClis);
  const clisDirty =
    draftClis.some((c) => !baseCliSet.has(c)) || baseClis.some((c) => !draftCliSet.has(c));

  const modeDirty = draft.machineMode !== baseline.machineMode;
  const hasUnsavedChanges = rootsDirty || clisDirty || modeDirty;
  const needsAgentRestart = rootsDirty || clisDirty;

  return {
    rootsDirty,
    clisDirty,
    modeDirty,
    hasUnsavedChanges,
    needsAgentRestart,
    addedRoots,
    removedRoots,
  };
}

/**
 * Reconciles local editor draft when a refreshed `EnvironmentSnapshot` arrives (`Issue #181`):
 * any field that is currently dirty is preserved untouched instead of being silently overwritten,
 * while clean fields sync to the latest server/disk truth.
 */
export function reconcileDraftOnSnapshotRefresh(params: {
  draft: WorkerConfigDraft;
  baseline: WorkerConfigDraft;
  incoming: WorkerConfigDraft;
}): {
  nextDraft: WorkerConfigDraft;
  nextBaseline: WorkerConfigDraft;
  preservedDirtyFields: boolean;
} {
  const diff = computeWorkerConfigDiff(params.draft, params.baseline);
  const nextDraft: WorkerConfigDraft = {
    allowedRoots: diff.rootsDirty ? [...params.draft.allowedRoots] : [...params.incoming.allowedRoots],
    enabledClis: diff.clisDirty ? [...params.draft.enabledClis] : [...params.incoming.enabledClis],
    machineMode: diff.modeDirty ? params.draft.machineMode : params.incoming.machineMode,
  };
  return {
    nextDraft,
    nextBaseline: {
      allowedRoots: [...params.incoming.allowedRoots],
      enabledClis: [...params.incoming.enabledClis],
      machineMode: params.incoming.machineMode,
    },
    preservedDirtyFields: diff.hasUnsavedChanges,
  };
}

export interface SaveWorkerConfigParams {
  draft: WorkerConfigDraft;
  baseline: WorkerConfigDraft;
  platform: string;
  t: DesktopMessages;
  updateFn?: (patch: AgentConfigPatch) => Promise<AgentConfigSummary>;
}

export interface SaveWorkerConfigOutcome {
  ok: boolean;
  updated: AgentConfigSummary | null;
  needsRestart: boolean;
  notice: string;
  error: string | null;
}

/**
 * Pure, testable Worker config save helper (`Issue #181`): enforces forbidden workspace root
 * guardrails before IPC, persists via `updateAgentConfig`, and signals when `agent-server`
 * requires a restart (`allowed_roots` or `enabled_clis` modified).
 */
export async function runSaveWorkerConfig(
  params: SaveWorkerConfigParams
): Promise<SaveWorkerConfigOutcome> {
  const { draft, baseline, platform, t } = params;
  if (draft.allowedRoots.some((r) => isForbiddenWorkspaceRoot(r, platform))) {
    return {
      ok: false,
      updated: null,
      needsRestart: false,
      notice: "",
      error: t.config.rootSlashWarning,
    };
  }
  const diff = computeWorkerConfigDiff(draft, baseline);
  const updateFn = params.updateFn ?? updateAgentConfig;
  const updated = await updateFn({
    mode: draft.machineMode,
    allowed_roots: draft.allowedRoots,
    enabled_clis: draft.enabledClis,
  });
  return {
    ok: true,
    updated,
    needsRestart: diff.needsAgentRestart,
    notice: diff.needsAgentRestart ? t.config.savedRestartRequiredNotice : t.config.savedNotice,
    error: null,
  };
}

export interface AgentRestartWithDirtyGuardParams {
  decision: "save_and_restart" | "discard_and_restart" | "restart_clean";
  draft: WorkerConfigDraft;
  baseline: WorkerConfigDraft;
  isManaged: boolean;
  platform: string;
  t: DesktopMessages;
  updateFn?: (patch: AgentConfigPatch) => Promise<AgentConfigSummary>;
  restartManagedFn?: (
    role: "hub" | "agent",
    action: "start" | "stop" | "restart"
  ) => Promise<ManagedProcessStatus>;
  restartUserServiceFn?: (action: "start" | "stop" | "restart") => Promise<ServiceStatus>;
}

export interface AgentRestartWithDirtyGuardOutcome {
  ok: boolean;
  saved: AgentConfigSummary | null;
  discarded: boolean;
  restarted: boolean;
  needsRestartAfter: boolean;
  notice: string;
  error: string | null;
}

/**
 * Orchestrates Agent restart with explicit dirty-state handling (`Issue #181`):
 * - `save_and_restart`: validates & saves config first; only restarts if save succeeds.
 * - `discard_and_restart`: explicitly discards unsaved draft and restarts Agent.
 * - `restart_clean`: restarts Agent when no unsaved changes exist (e.g. post-save one-click restart).
 */
export async function runAgentRestartWithDirtyGuard(
  params: AgentRestartWithDirtyGuardParams
): Promise<AgentRestartWithDirtyGuardOutcome> {
  const { decision, draft, baseline, isManaged, platform, t } = params;
  const restartManagedFn = params.restartManagedFn ?? manageManagedProcess;
  const restartUserServiceFn = params.restartUserServiceFn ?? manageUserService;

  let saved: AgentConfigSummary | null = null;
  if (decision === "save_and_restart") {
    let saveRes: SaveWorkerConfigOutcome;
    try {
      saveRes = await runSaveWorkerConfig({
        draft,
        baseline,
        platform,
        t,
        updateFn: params.updateFn,
      });
    } catch (err) {
      return {
        ok: false,
        saved: null,
        discarded: false,
        restarted: false,
        needsRestartAfter: false,
        notice: "",
        error: String(err),
      };
    }
    if (!saveRes.ok || !saveRes.updated) {
      return {
        ok: false,
        saved: null,
        discarded: false,
        restarted: false,
        needsRestartAfter: false,
        notice: "",
        error: saveRes.error || "Failed to save worker config",
      };
    }
    saved = saveRes.updated;
  }

  try {
    if (isManaged) {
      await restartManagedFn("agent", "restart");
    } else {
      await restartUserServiceFn("restart");
    }
  } catch (err) {
    return {
      ok: false,
      saved,
      discarded: false,
      restarted: false,
      needsRestartAfter: saved !== null,
      notice: "",
      error: String(err),
    };
  }

  return {
    ok: true,
    saved,
    discarded: decision === "discard_and_restart",
    restarted: true,
    needsRestartAfter: false,
    notice:
      decision === "save_and_restart"
        ? t.config.savedAndRestartedNotice
        : `${t.dashboard.serviceActionDone} restart`,
    error: null,
  };
}
