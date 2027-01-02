import type { UpdateWorkroomRequest, WorkroomSummary, WorkroomWorkspaceMount } from "@hydra/protocol";
import {
  normalizeWorkspaceMounts,
  normalizeWorkspacePath,
  workspaceBaseName,
  type WorkspaceMountDraft,
} from "./newWorkroomDraft.js";
import {
  DEFAULT_STALL_HARD_MIN,
  DEFAULT_STALL_WARN_MIN,
  parseAndValidateStallMinutes,
  secondsToStallMinutes,
} from "./stallConfig.js";
import { utf8ByteLength } from "./workGroupHelpers.js";
import { MAX_WORKROOM_CHARTER_BYTES } from "./workroomOrgHelpers.js";
import {
  parseAndValidateMaxConcurrentTurns,
  resolveAllowLeadStaffing,
  resolveEffectiveMaxConcurrentTurns,
} from "./workroomStaffingConfig.js";
import type { MessageKey } from "../../i18n/index.js";

export type WorkroomSettingsSection = "general" | "workspaces" | "guardrails" | "danger";

export const DEFAULT_MAX_AUTONOMOUS_TURNS = 40;
export const DEFAULT_SOFT_ESCALATE_TURNS = 10;

export type TurnFuseValidationErrorKey =
  | "workroom.settings.errMaxTurnsRange"
  | "workroom.settings.errSoftTurnsRange"
  | "workroom.settings.errSoftExceedsMax";

export type TurnFuseParseResult =
  | { ok: true; softTurns: number; maxTurns: number }
  | { ok: false; errorKey: TurnFuseValidationErrorKey };

const UNSIGNED_INT_RE = /^\d+$/;

/**
 * Resolves `max_autonomous_turns` for Settings form initialization.
 * Preserves explicit `0` (unlimited) and falls back to backend default `40` when omitted/invalid.
 */
export function resolveEffectiveMaxAutonomousTurns(val: number | undefined): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return DEFAULT_MAX_AUTONOMOUS_TURNS;
  }
  return Math.trunc(val);
}

/**
 * Resolves `soft_escalate_turns` for Settings form initialization.
 * Preserves explicit `0` (off) and falls back to backend default `10` when omitted/invalid.
 */
export function resolveEffectiveSoftEscalateTurns(val: number | undefined): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return DEFAULT_SOFT_ESCALATE_TURNS;
  }
  return Math.trunc(val);
}

/**
 * Strictly validates Workroom autonomous turn fuse settings:
 * both must be whole numbers >= 0 (0 = unlimited/off), and when `max > 0`, `soft <= max`.
 */
export function parseAndValidateTurnFuse(
  softRaw: string,
  maxRaw: string
): TurnFuseParseResult {
  const maxTrim = maxRaw.trim();
  if (!UNSIGNED_INT_RE.test(maxTrim)) {
    return { ok: false, errorKey: "workroom.settings.errMaxTurnsRange" };
  }
  const maxTurns = Number(maxTrim);
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) {
    return { ok: false, errorKey: "workroom.settings.errMaxTurnsRange" };
  }

  const softTrim = softRaw.trim();
  if (!UNSIGNED_INT_RE.test(softTrim)) {
    return { ok: false, errorKey: "workroom.settings.errSoftTurnsRange" };
  }
  const softTurns = Number(softTrim);
  if (!Number.isSafeInteger(softTurns) || softTurns < 0) {
    return { ok: false, errorKey: "workroom.settings.errSoftTurnsRange" };
  }

  if (maxTurns > 0 && softTurns > maxTurns) {
    return { ok: false, errorKey: "workroom.settings.errSoftExceedsMax" };
  }

  return { ok: true, softTurns, maxTurns };
}

export type SettingsWorkspaceDraft = WorkspaceMountDraft;

export function workroomMountsToDrafts(
  mounts: ReadonlyArray<WorkroomWorkspaceMount>
): SettingsWorkspaceDraft[] {
  return mounts.map((m, idx) => ({
    id: m.id || `ws-${idx + 1}`,
    path: m.path,
    label: m.label || workspaceBaseName(m.path),
    access: m.access === "ro" ? "ro" : "rw",
    is_primary: Boolean(m.is_primary),
    isGitRepo: Boolean(m.git_worktree?.enabled),
    gitWorktreeEnabled: Boolean(m.git_worktree?.enabled),
    gitBaseRef: m.git_worktree?.base_ref ?? "",
  }));
}

/**
 * Normalizes workspace mount drafts for `ActionUpdateWorkroom`.
 * Security invariants [C2/C3]:
 * - Never sends client-supplied `worktree_path` or `branch` back to the backend.
 * - If a mount's path changed relative to `prevMounts`, clears `id` (`""`) so the
 *   backend treats it as remove-old + add-new rather than reusing an old mount ID.
 */
export function buildUpdatedWorkspaceMounts(
  drafts: ReadonlyArray<SettingsWorkspaceDraft>,
  prevMounts?: ReadonlyArray<WorkroomWorkspaceMount>
): WorkroomWorkspaceMount[] {
  const prevById = new Map((prevMounts ?? []).map((m) => [m.id, m]));
  const baseMounts = normalizeWorkspaceMounts(drafts);
  return baseMounts.map((mount) => {
    const prev = mount.id ? prevById.get(mount.id) : undefined;
    const pathChanged =
      Boolean(prev) &&
      normalizeWorkspacePath(prev!.path) !== normalizeWorkspacePath(mount.path);
    const cleanedMount: WorkroomWorkspaceMount = {
      id: pathChanged ? "" : mount.id,
      path: mount.path,
      label: mount.label,
      access: mount.access,
      is_primary: mount.is_primary,
    };
    if (mount.git_worktree?.enabled) {
      cleanedMount.git_worktree = {
        enabled: true,
        ...(mount.git_worktree.base_ref ? { base_ref: mount.git_worktree.base_ref } : {}),
      };
    }
    return cleanedMount;
  });
}

export function countManagedWorktrees(
  mounts: ReadonlyArray<WorkroomWorkspaceMount>
): number {
  return mounts.filter((m) => Boolean(m.git_worktree?.enabled)).length;
}

export function getRemovedManagedWorktrees(
  prevMounts: ReadonlyArray<WorkroomWorkspaceMount>,
  nextDrafts: ReadonlyArray<SettingsWorkspaceDraft>
): WorkroomWorkspaceMount[] {
  const nextById = new Map(nextDrafts.map((d) => [d.id, d]));
  const removed: WorkroomWorkspaceMount[] = [];
  for (const prev of prevMounts) {
    if (!prev.git_worktree?.enabled) continue;
    const kept = nextById.get(prev.id);
    if (
      !kept ||
      !kept.gitWorktreeEnabled ||
      normalizeWorkspacePath(kept.path) !== normalizeWorkspacePath(prev.path)
    ) {
      removed.push(prev);
    }
  }
  return removed;
}

function serializeMountForDiff(m: WorkroomWorkspaceMount): string {
  return JSON.stringify({
    id: m.id,
    path: normalizeWorkspacePath(m.path),
    label: (m.label ?? "").trim(),
    access: m.access,
    is_primary: Boolean(m.is_primary),
    wt: Boolean(m.git_worktree?.enabled),
    base_ref: (m.git_worktree?.base_ref ?? "").trim(),
  });
}

export function hasWorkspaceDraftChanges(
  prevMounts: ReadonlyArray<WorkroomWorkspaceMount>,
  nextDrafts: ReadonlyArray<SettingsWorkspaceDraft>
): boolean {
  const nextMounts = buildUpdatedWorkspaceMounts(nextDrafts, prevMounts);
  if (prevMounts.length !== nextMounts.length) return true;
  for (let i = 0; i < prevMounts.length; i += 1) {
    if (serializeMountForDiff(prevMounts[i]!) !== serializeMountForDiff(nextMounts[i]!)) {
      return true;
    }
  }
  return false;
}

export function isAbsoluteWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  return trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
}

/**
 * Resolves a member's effective access (`rw` | `ro`) on a specific mounted workspace,
 * strictly enforcing room-level `ro` ceiling.
 */
export function resolveEffectiveMemberMountAccess(
  mount: Pick<WorkroomWorkspaceMount, "id" | "access">,
  memberAccess?: Readonly<Record<string, "rw" | "ro">>
): "rw" | "ro" {
  if (mount.access === "ro") return "ro";
  const explicit = memberAccess?.[mount.id];
  if (explicit === "ro" || explicit === "rw") return explicit;
  return "rw";
}

/**
 * Builds the complete `workspace_access` map for `ActionUpdateWorkroomMemberAccess`
 * after toggling one mount, clamping any room-level `ro` mount to `"ro"`.
 */
export function buildNextMemberWorkspaceAccess(
  workspaces: ReadonlyArray<Pick<WorkroomWorkspaceMount, "id" | "access">>,
  currentAccess: Readonly<Record<string, "rw" | "ro">> | undefined,
  targetMountId: string,
  nextAccess: "rw" | "ro"
): Record<string, "rw" | "ro"> {
  const out: Record<string, "rw" | "ro"> = {};
  for (const ws of workspaces) {
    if (ws.access === "ro") {
      out[ws.id] = "ro";
    } else if (ws.id === targetMountId) {
      out[ws.id] = nextAccess;
    } else {
      out[ws.id] = resolveEffectiveMemberMountAccess(ws, currentAccess);
    }
  }
  return out;
}

export interface WorkroomSettingsFormDraft {
  title: string;
  goal: string;
  charter: string;
  autoRotate: boolean;
  workspaces: SettingsWorkspaceDraft[];
  removeRemovedWorktrees: boolean;
  allowLeadStaffing: boolean;
  maxConcurrentTurns: string;
  softTurns: string;
  maxTurns: string;
  stallWarnMin: string;
  stallHardMin: string;
}

export function buildInitialSettingsDraft(workroom: WorkroomSummary): WorkroomSettingsFormDraft {
  return {
    title: workroom.title,
    goal: workroom.goal ?? "",
    charter: workroom.charter ?? "",
    autoRotate: Boolean(workroom.auto_rotate_on_idle),
    workspaces: workroomMountsToDrafts(workroom.workspaces),
    removeRemovedWorktrees: false,
    allowLeadStaffing: resolveAllowLeadStaffing(workroom.allow_lead_staffing),
    maxConcurrentTurns: String(resolveEffectiveMaxConcurrentTurns(workroom.max_concurrent_turns)),
    softTurns: String(resolveEffectiveSoftEscalateTurns(workroom.soft_escalate_turns)),
    maxTurns: String(resolveEffectiveMaxAutonomousTurns(workroom.max_autonomous_turns)),
    stallWarnMin: secondsToStallMinutes(workroom.turn_stall_warn_sec, DEFAULT_STALL_WARN_MIN),
    stallHardMin: secondsToStallMinutes(workroom.turn_stall_hard_sec, DEFAULT_STALL_HARD_MIN),
  };
}

export type SettingsPayloadBuildResult =
  | { ok: true; payload: UpdateWorkroomRequest }
  | { ok: false; section: WorkroomSettingsSection; errorKey: MessageKey };

export function validateAndBuildUpdateWorkroomPayload(
  workroom: WorkroomSummary,
  draft: WorkroomSettingsFormDraft
): SettingsPayloadBuildResult {
  if (utf8ByteLength(draft.charter) > MAX_WORKROOM_CHARTER_BYTES) {
    return { ok: false, section: "general", errorKey: "groups.errCharterTooLong" };
  }
  const turnFuse = parseAndValidateTurnFuse(draft.softTurns, draft.maxTurns);
  if (!turnFuse.ok) {
    return { ok: false, section: "guardrails", errorKey: turnFuse.errorKey };
  }
  const stall = parseAndValidateStallMinutes(draft.stallWarnMin, draft.stallHardMin);
  if (!stall.ok) {
    return { ok: false, section: "guardrails", errorKey: stall.errorKey };
  }
  const maxConcurrent = parseAndValidateMaxConcurrentTurns(draft.maxConcurrentTurns);
  if (!maxConcurrent.ok) {
    return { ok: false, section: "guardrails", errorKey: maxConcurrent.errorKey };
  }
  const workspacesChanged = hasWorkspaceDraftChanges(workroom.workspaces, draft.workspaces);
  const removedWorktrees = getRemovedManagedWorktrees(workroom.workspaces, draft.workspaces);

  return {
    ok: true,
    payload: {
      room_id: workroom.id,
      title: draft.title.trim() || workroom.title,
      goal: draft.goal.trim(),
      charter: draft.charter,
      max_autonomous_turns: turnFuse.maxTurns,
      soft_escalate_turns: turnFuse.softTurns,
      turn_stall_warn_sec: stall.warnSec,
      turn_stall_hard_sec: stall.hardSec,
      allow_lead_staffing: draft.allowLeadStaffing,
      max_concurrent_turns: maxConcurrent.value,
      auto_rotate_on_idle: draft.autoRotate,
      ...(workspacesChanged
        ? {
            workspaces: buildUpdatedWorkspaceMounts(draft.workspaces, workroom.workspaces),
            ...(removedWorktrees.length > 0 && draft.removeRemovedWorktrees
              ? { remove_removed_worktrees: true }
              : {}),
          }
        : {}),
    },
  };
}
