import type { CoworkerScopeSummary, CoworkerSummary } from "@hydra/protocol";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";

export type RosterScopeFilter = "all" | "global" | "repo";
export type TeamRosterSectionTab = "coworkers" | "groups";

export function filterRosterCoworkers(
  coworkers: ReadonlyArray<CoworkerSummary>,
  scopeFilter: RosterScopeFilter,
  query: string,
  projectScopeRoot?: string
): CoworkerSummary[] {
  const q = query.trim().toLowerCase();
  const normProject = normalizeDirPath(projectScopeRoot ?? "");
  return coworkers.filter((c) => {
    if (scopeFilter === "global" && c.scope_root) return false;
    if (scopeFilter === "repo") {
      if (!c.scope_root) return false;
      if (normProject && normalizeDirPath(c.scope_root) !== normProject) {
        return false;
      }
    }
    if (!q) return true;
    const haystack = [
      c.name,
      c.id,
      c.title,
      c.description ?? "",
      c.scope_root ?? "",
      c.runtime.cli,
      c.runtime.model ?? "",
      ...(c.skills ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function buildPopulatedProjectScopes(
  coworkers: ReadonlyArray<CoworkerSummary>,
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>
): CoworkerScopeSummary[] {
  const counts = new Map<string, number>();
  for (const c of coworkers) {
    const norm = normalizeDirPath(c.scope_root);
    if (!norm) continue;
    counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  const metaByRoot = new Map<string, CoworkerScopeSummary>();
  for (const s of knownScopes ?? []) {
    const norm = normalizeDirPath(s.scope_root);
    if (norm) metaByRoot.set(norm, { ...s, scope_root: norm });
  }
  const out: CoworkerScopeSummary[] = [];
  for (const [root, count] of counts.entries()) {
    if (count <= 0) continue;
    const meta = metaByRoot.get(root);
    out.push({
      scope_root: root,
      name: meta?.name || pathBaseName(root, root) || root,
      is_git_repo: meta?.is_git_repo ?? false,
      coworker_count: count,
    });
  }
  return out.sort((a, b) => {
    if (b.coworker_count !== a.coworker_count) {
      return b.coworker_count - a.coworker_count;
    }
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.scope_root.localeCompare(b.scope_root);
  });
}
