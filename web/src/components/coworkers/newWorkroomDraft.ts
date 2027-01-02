import {
  ActionListDirs,
  type CoworkerGroup,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type CreateWorkroomRequest,
  type DirListResponse,
  type HydraClient,
  type WorkroomLinkedGroupSpec,
  type WorkroomMemberSpec,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import {
  normalizeDirPath,
  pathBaseName,
  pathParentDir,
} from "../../utils/pathUtils.js";
import {
  coworkerCompositeKey,
  hasSingleCwdCli,
  slugifyCoworkerId,
} from "./coworkerUtils.js";

export interface WorkspaceMountDraft {
  id: string;
  path: string;
  label: string;
  access: "rw" | "ro";
  is_primary: boolean;
  isGitRepo: boolean;
  gitWorktreeEnabled: boolean;
  gitBaseRef: string;
}

export interface SelectedMemberDraft {
  coworker_id: string;
  scope_root: string;
  workspace_access: "rw" | "ro";
}

export interface BoundProjectScopeHint {
  scopeRoot: string;
  name: string;
  isGitRepo?: boolean;
}

export function workspaceBaseName(p: string): string {
  return pathBaseName(p, "root") || "root";
}

export function normalizeWorkspacePath(rawPath: string): string {
  return normalizeDirPath(rawPath);
}

export function allocateUniqueWorkspaceId(
  existingIds: ReadonlyArray<string>,
  path: string
): string {
  const existing = new Set(existingIds);
  const base = slugifyCoworkerId(workspaceBaseName(path)) || "ws";
  if (!existing.has(base)) {
    return base;
  }
  let counter = 2;
  while (existing.has(`${base}-${counter}`)) {
    counter += 1;
  }
  return `${base}-${counter}`;
}

export function appendWorkspaceMountDraft(
  prev: ReadonlyArray<WorkspaceMountDraft>,
  rawPath: string,
  isGitRepo: boolean
): WorkspaceMountDraft[] {
  const cleaned = normalizeWorkspacePath(rawPath);
  if (!cleaned) return [...prev];
  if (prev.some((w) => normalizeWorkspacePath(w.path) === cleaned)) {
    return [...prev];
  }
  const base = workspaceBaseName(cleaned);
  const uniqueId = allocateUniqueWorkspaceId(
    prev.map((w) => w.id),
    cleaned
  );
  return [
    ...prev,
    {
      id: uniqueId,
      path: cleaned,
      label: base,
      access: "rw",
      is_primary: prev.length === 0,
      isGitRepo,
      gitWorktreeEnabled: false,
      gitBaseRef: "",
    },
  ];
}

export function setPrimaryWorkspaceDraft<T extends WorkspaceMountDraft>(
  prev: ReadonlyArray<T>,
  id: string
): T[] {
  return prev.map((w) => ({ ...w, is_primary: w.id === id }));
}

export function toggleWorkspaceDraftAccess<T extends WorkspaceMountDraft>(
  prev: ReadonlyArray<T>,
  id: string
): T[] {
  return prev.map((w) => (w.id === id ? { ...w, access: w.access === "rw" ? "ro" : "rw" } : w));
}

export function toggleWorkspaceDraftWorktree<T extends WorkspaceMountDraft>(
  prev: ReadonlyArray<T>,
  id: string
): T[] {
  return prev.map((w) =>
    w.id === id && w.isGitRepo ? { ...w, gitWorktreeEnabled: !w.gitWorktreeEnabled } : w
  );
}

export function removeWorkspaceDraft<T extends WorkspaceMountDraft>(
  prev: ReadonlyArray<T>,
  id: string
): T[] {
  const next = prev.filter((w) => w.id !== id);
  if (next.length > 0 && !next.some((w) => w.is_primary)) {
    next[0] = { ...next[0]!, is_primary: true };
  }
  return next;
}

function parentDir(p: string): string {
  return pathParentDir(p) || "/";
}

export function reconcileLeadSelection(
  selectedMemberIds: ReadonlyArray<string>,
  currentLeadId: string
): string {
  if (selectedMemberIds.length <= 1) {
    return "";
  }
  if (currentLeadId && selectedMemberIds.includes(currentLeadId)) {
    return currentLeadId;
  }
  return selectedMemberIds[0] ?? "";
}

export function shouldShowSingleCwdHint(
  selectedCoworkers: ReadonlyArray<Pick<CoworkerSummary, "runtime">>,
  workspaceCount: number
): boolean {
  if (workspaceCount <= 1) return false;
  return hasSingleCwdCli(selectedCoworkers.map((c) => c.runtime.cli));
}

export function normalizeWorkspaceMounts(
  drafts: ReadonlyArray<WorkspaceMountDraft>
): WorkroomWorkspaceMount[] {
  if (drafts.length === 0) return [];
  const hasPrimary = drafts.some((d) => d.is_primary);
  return drafts.map((d, idx) => {
    const isPrimary = hasPrimary ? d.is_primary : idx === 0;
    const mount: WorkroomWorkspaceMount = {
      id: d.id || `ws-${idx + 1}`,
      path: d.path.trim(),
      label: d.label.trim() || workspaceBaseName(d.path),
      access: d.access,
      is_primary: isPrimary,
    };
    if (d.isGitRepo && d.gitWorktreeEnabled) {
      mount.git_worktree = {
        enabled: true,
        base_ref: d.gitBaseRef.trim() || undefined,
      };
    }
    return mount;
  });
}

export function buildCreateWorkroomPayload(opts: {
  title: string;
  goal: string;
  members: ReadonlyArray<SelectedMemberDraft>;
  leadCoworkerId: string;
  workspaces: ReadonlyArray<WorkspaceMountDraft>;
  linkedGroups?: ReadonlyArray<WorkroomLinkedGroupSpec>;
  autoRotateOnIdle?: boolean;
  allowLeadStaffing?: boolean;
  maxConcurrentTurns?: number;
  turnStallWarnSec?: number;
  turnStallHardSec?: number;
}): CreateWorkroomRequest {
  const normalizedWorkspaces = normalizeWorkspaceMounts(opts.workspaces);
  const memberSpecs: WorkroomMemberSpec[] = opts.members.map((m) => {
    const accessMap =
      normalizedWorkspaces.length > 0
        ? Object.fromEntries(normalizedWorkspaces.map((ws) => [ws.id, m.workspace_access]))
        : undefined;
    return {
      coworker_id: m.coworker_id,
      scope_root: m.scope_root || undefined,
      workspace_access: accessMap,
    };
  });
  const effectiveLead = reconcileLeadSelection(
    opts.members.map((m) => m.coworker_id),
    opts.leadCoworkerId
  );

  return {
    title: opts.title.trim(),
    goal: opts.goal.trim() || undefined,
    lead_coworker_id: effectiveLead || undefined,
    ...(opts.turnStallWarnSec !== undefined
      ? { turn_stall_warn_sec: opts.turnStallWarnSec }
      : {}),
    ...(opts.turnStallHardSec !== undefined
      ? { turn_stall_hard_sec: opts.turnStallHardSec }
      : {}),
    ...(opts.allowLeadStaffing !== undefined
      ? { allow_lead_staffing: opts.allowLeadStaffing }
      : {}),
    ...(opts.maxConcurrentTurns !== undefined
      ? { max_concurrent_turns: opts.maxConcurrentTurns }
      : {}),
    ...(opts.autoRotateOnIdle ? { auto_rotate_on_idle: true } : {}),
    ...(opts.linkedGroups && opts.linkedGroups.length > 0
      ? {
          linked_groups: opts.linkedGroups.map((lg) => ({
            group_id: lg.group_id,
            sync_mode: lg.sync_mode ?? "manual",
          })),
        }
      : {}),
    workspaces: normalizedWorkspaces.length > 0 ? normalizedWorkspaces : undefined,
    members: memberSpecs,
  };
}

export async function probePathIsGitRepo(
  client: HydraClient,
  machineId: string,
  targetPath: string
): Promise<boolean> {
  const cleaned = normalizeDirPath(targetPath);
  if (!cleaned) return false;
  try {
    const parent = parentDir(cleaned);
    const resp = await client.rpc<DirListResponse>(machineId, ActionListDirs, {
      path: parent,
      show_hidden: true,
    });
    if (!resp.error && resp.payload?.entries) {
      const match = resp.payload.entries.find(
        (e) => normalizeDirPath(e.path).toLowerCase() === cleaned.toLowerCase()
      );
      if (match) return Boolean(match.is_git_repo);
    }
    const selfResp = await client.rpc<DirListResponse>(machineId, ActionListDirs, {
      path: cleaned,
      show_hidden: true,
    });
    if (!selfResp.error && selfResp.payload?.entries) {
      return selfResp.payload.entries.some((e) => e.name === ".git");
    }
  } catch {
    // non-fatal probe fallback
  }
  return false;
}

export function computeMissingBoundScopes(
  selectedMembers: ReadonlyArray<Pick<SelectedMemberDraft, "scope_root">>,
  workspaces: ReadonlyArray<Pick<WorkspaceMountDraft, "path">>,
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>
): BoundProjectScopeHint[] {
  const mounted = new Set(
    workspaces.map((w) => normalizeWorkspacePath(w.path).toLowerCase()).filter(Boolean)
  );
  const metaByRoot = new Map<string, CoworkerScopeSummary>();
  for (const s of knownScopes ?? []) {
    const norm = normalizeWorkspacePath(s.scope_root);
    if (norm) metaByRoot.set(norm.toLowerCase(), s);
  }
  const seen = new Set<string>();
  const missing: BoundProjectScopeHint[] = [];
  for (const m of selectedMembers) {
    const norm = normalizeWorkspacePath(m.scope_root);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (mounted.has(key) || seen.has(key)) continue;
    seen.add(key);
    const meta = metaByRoot.get(key);
    missing.push({
      scopeRoot: norm,
      name: meta?.name || workspaceBaseName(norm),
      isGitRepo: meta?.is_git_repo,
    });
  }
  return missing;
}

export function buildInitialSelectedMembers(opts: {
  initialGroup: CoworkerGroup | null;
  coworkers: ReadonlyArray<CoworkerSummary>;
  initialMemberKeys: ReadonlyArray<string>;
  initialMemberIds: ReadonlyArray<string>;
}): SelectedMemberDraft[] {
  const { initialGroup, coworkers, initialMemberKeys, initialMemberIds } = opts;
  const initial: SelectedMemberDraft[] = [];
  const seenIds = new Set<string>();
  if (initialGroup) {
    for (const gm of initialGroup.members) {
      if (seenIds.has(gm.coworker_id)) continue;
      const found = coworkers.find(
        (c) =>
          c.id === gm.coworker_id &&
          normalizeWorkspacePath(c.scope_root) ===
            normalizeWorkspacePath(gm.scope_root ?? "") &&
          c.trust_status === "trusted"
      );
      if (found) {
        seenIds.add(found.id);
        initial.push({
          coworker_id: found.id,
          scope_root: found.scope_root,
          workspace_access: gm.default_access === "rw" ? "rw" : "ro",
        });
      }
    }
  }
  for (const compositeKey of initialMemberKeys) {
    const found = coworkers.find(
      (c) => coworkerCompositeKey(c) === compositeKey && c.trust_status === "trusted"
    );
    if (found && !seenIds.has(found.id)) {
      seenIds.add(found.id);
      initial.push({
        coworker_id: found.id,
        scope_root: found.scope_root,
        workspace_access: "rw",
      });
    }
  }
  for (const id of initialMemberIds) {
    if (seenIds.has(id)) continue;
    const found = coworkers.find((c) => c.id === id && c.trust_status === "trusted");
    if (found) {
      seenIds.add(found.id);
      initial.push({
        coworker_id: found.id,
        scope_root: found.scope_root,
        workspace_access: "rw",
      });
    }
  }
  return initial;
}
