import type {
  WorkroomMemberRoleTag,
  WorkroomMember,
  WorkroomSummary,
} from "@hydra/protocol";
import { MAX_GROUP_CHARTER_BYTES, utf8ByteLength } from "./workGroupHelpers.js";

export const MAX_ORG_DEPTH = 3;
export const MAX_ROOM_MANDATE_BYTES = 1024;
export const MAX_WORKROOM_CHARTER_BYTES = MAX_GROUP_CHARTER_BYTES;
import {
  DEFAULT_MAX_CONCURRENT_TURNS,
  resolveEffectiveMaxConcurrentTurns,
} from "./workroomStaffingConfig.js";

export const DEFAULT_MAX_CONCURRENT_MEMBER_TURNS = DEFAULT_MAX_CONCURRENT_TURNS;

export const ORG_ROLE_PRIORITY: Record<WorkroomMemberRoleTag, number> = {
  lead: 0,
  sub_lead: 1,
  assistant: 2,
  member: 3,
};

export function normalizeOrgRoleTag(
  raw: string | undefined,
  isTopLead: boolean
): WorkroomMemberRoleTag {
  if (isTopLead) return "lead";
  if (raw === "sub_lead" || raw === "assistant" || raw === "member") {
    return raw;
  }
  return "member";
}

export interface OrgNodeDraft {
  coworker_id: string;
  role_tag?: string;
  reports_to?: string;
  mandate?: string;
}

export type OrgValidationError =
  | { code: "lead_reports_to_nonempty"; coworkerId: string }
  | { code: "duplicate_lead"; coworkerId: string }
  | { code: "lead_without_top_lead"; coworkerId: string }
  | { code: "self_report"; coworkerId: string }
  | { code: "invalid_reports_to"; coworkerId: string; targetId: string }
  | { code: "cycle"; coworkerId: string }
  | { code: "depth_exceeded"; coworkerId: string }
  | { code: "mandate_too_long"; coworkerId: string }
  | { code: "mandate_null_byte"; coworkerId: string }
  | { code: "charter_too_long" };

/**
 * Validates room/group org hierarchy against Phase B's 5 hard tree invariants:
 * unique top lead (reports_to == ""), valid non-self targets, acyclic DFS,
 * chain depth <= 3, and mandate/charter byte caps.
 */
export function validateOrgHierarchy(
  nodes: ReadonlyArray<OrgNodeDraft>,
  topLeadId: string,
  charter?: string
): OrgValidationError | null {
  if (charter !== undefined && utf8ByteLength(charter) > MAX_WORKROOM_CHARTER_BYTES) {
    return { code: "charter_too_long" };
  }

  const byId = new Map<string, OrgNodeDraft>();
  for (const n of nodes) {
    byId.set(n.coworker_id, n);
  }

  for (const n of nodes) {
    const id = n.coworker_id;
    const role = (n.role_tag ?? "").trim();
    const reportsTo = (n.reports_to ?? "").trim();
    const mandate = n.mandate ?? "";

    if (mandate.includes("\x00")) {
      return { code: "mandate_null_byte", coworkerId: id };
    }
    if (utf8ByteLength(mandate) > MAX_ROOM_MANDATE_BYTES) {
      return { code: "mandate_too_long", coworkerId: id };
    }

    if (topLeadId && id === topLeadId) {
      if (reportsTo !== "") {
        return { code: "lead_reports_to_nonempty", coworkerId: id };
      }
    } else if (role === "lead") {
      if (!topLeadId) {
        return { code: "lead_without_top_lead", coworkerId: id };
      }
      return { code: "duplicate_lead", coworkerId: id };
    }

    if (reportsTo) {
      if (reportsTo === id) {
        return { code: "self_report", coworkerId: id };
      }
      if (!byId.has(reportsTo)) {
        return { code: "invalid_reports_to", coworkerId: id, targetId: reportsTo };
      }
    }
  }

  // DFS cycle detection + max chain depth <= MAX_ORG_DEPTH (3)
  for (const n of nodes) {
    const visited = new Set<string>([n.coworker_id]);
    let cur = (n.reports_to ?? "").trim();
    let depth = 1;
    while (cur) {
      if (visited.has(cur)) {
        return { code: "cycle", coworkerId: n.coworker_id };
      }
      visited.add(cur);
      depth += 1;
      if (depth > MAX_ORG_DEPTH) {
        return { code: "depth_exceeded", coworkerId: n.coworker_id };
      }
      const parent = byId.get(cur);
      cur = parent ? (parent.reports_to ?? "").trim() : "";
    }
  }

  return null;
}

/**
 * Returns the subset of member IDs that `memberId` can safely set as `reports_to`
 * without creating self-reference, cycles, or chains deeper than MAX_ORG_DEPTH (3).
 */
export function getAllowedReportsToCandidates(
  memberId: string,
  nodes: ReadonlyArray<OrgNodeDraft>,
  topLeadId: string
): string[] {
  if (topLeadId && memberId === topLeadId) {
    return [];
  }
  const allowed: string[] = [];
  for (const cand of nodes) {
    if (cand.coworker_id === memberId) continue;
    const simulated = nodes.map((n) =>
      n.coworker_id === memberId ? { ...n, reports_to: cand.coworker_id } : n
    );
    const err = validateOrgHierarchy(simulated, topLeadId);
    if (
      err === null ||
      (err.code !== "cycle" &&
        err.code !== "depth_exceeded" &&
        err.code !== "self_report" &&
        err.code !== "invalid_reports_to" &&
        err.code !== "lead_reports_to_nonempty")
    ) {
      allowed.push(cand.coworker_id);
    }
  }
  return allowed;
}

/**
 * Reconciles member roles & reports_to cleanly when switching top Room Lead
 * inside `WorkroomOrgModal` so the draft stays immediately valid (depth <= 3,
 * new lead reports_to == "", previous lead demoted cleanly).
 */
export function reconcileOrgDraftOnLeadChange<
  T extends { coworker_id: string; role_tag: WorkroomMemberRoleTag; reports_to: string },
>(prevNodes: ReadonlyArray<T>, prevLeadId: string, nextLeadId: string): T[] {
  const hasChildren = (id: string, list: ReadonlyArray<T>) =>
    list.some((m) => m.reports_to === id && m.coworker_id !== id);

  let next = prevNodes.map((m) => {
    if (nextLeadId && m.coworker_id === nextLeadId) {
      return { ...m, role_tag: "lead" as WorkroomMemberRoleTag, reports_to: "" };
    }
    if (prevLeadId && m.coworker_id === prevLeadId && prevLeadId !== nextLeadId) {
      const stillManagesOthers = prevNodes.some(
        (other) =>
          other.coworker_id !== nextLeadId &&
          other.coworker_id !== prevLeadId &&
          other.reports_to === prevLeadId
      );
      return {
        ...m,
        role_tag: (stillManagesOthers ? "sub_lead" : "member") as WorkroomMemberRoleTag,
        reports_to: nextLeadId || "",
      };
    }
    if (m.role_tag === "lead" && m.coworker_id !== nextLeadId) {
      return { ...m, role_tag: "member" as WorkroomMemberRoleTag };
    }
    return { ...m };
  });

  // Flatten any chain that would exceed MAX_ORG_DEPTH after demoting oldLead under newLead
  if (nextLeadId) {
    const byId = new Map(next.map((m) => [m.coworker_id, m]));
    next = next.map((m) => {
      if (m.coworker_id === nextLeadId || !m.reports_to) return m;
      const visited = new Set<string>([m.coworker_id]);
      let cur = m.reports_to;
      let depth = 1;
      let cycle = false;
      while (cur) {
        if (visited.has(cur)) {
          cycle = true;
          break;
        }
        visited.add(cur);
        depth += 1;
        cur = byId.get(cur)?.reports_to ?? "";
      }
      if (cycle || depth > MAX_ORG_DEPTH) {
        return { ...m, reports_to: nextLeadId };
      }
      return m;
    });

    // If previous lead no longer has children after flattening, demote sub_lead -> member if needed
    if (prevLeadId && prevLeadId !== nextLeadId) {
      const stillHasReports = hasChildren(prevLeadId, next);
      next = next.map((m) =>
        m.coworker_id === prevLeadId && m.role_tag === "sub_lead" && !stillHasReports
          ? { ...m, role_tag: "member" as WorkroomMemberRoleTag }
          : m
      );
    }
  }

  return next;
}

export interface OrgTreeRow {
  member: WorkroomMember;
  effectiveRole: WorkroomMemberRoleTag;
  depth: 0 | 1 | 2;
  parentId: string;
  directReportCount: number;
}

/**
 * Builds a deterministic, org-tree-ordered flat list of workroom members
 * (`★ Lead` -> `Sub-Lead` / `Assistant` -> `Members`), with visual indent depth
 * strictly clamped to 0..2 (at most 2 levels of indentation).
 */
export function buildOrgTreeRows(
  members: ReadonlyArray<WorkroomMember>,
  topLeadId?: string
): OrgTreeRow[] {
  if (members.length === 0) return [];
  const leadId =
    topLeadId && members.some((m) => m.coworker_id === topLeadId) ? topLeadId : "";
  const memberById = new Map(members.map((m) => [m.coworker_id, m]));

  const effectiveRoleOf = (m: WorkroomMember): WorkroomMemberRoleTag =>
    normalizeOrgRoleTag(m.role_tag, Boolean(leadId && m.coworker_id === leadId));

  // Determine effective parent for tree layout:
  // - Lead is always root (parent = "").
  // - Non-lead with valid reports_to attaches to reports_to.
  // - Non-lead with empty reports_to attaches under Lead when Lead exists, else root.
  const childrenByParent = new Map<string, WorkroomMember[]>();
  const parentOf = new Map<string, string>();
  const addChild = (parent: string, child: WorkroomMember) => {
    const list = childrenByParent.get(parent) ?? [];
    list.push(child);
    childrenByParent.set(parent, list);
  };

  for (const m of members) {
    if (leadId && m.coworker_id === leadId) {
      parentOf.set(m.coworker_id, "");
      addChild("", m);
      continue;
    }
    const explicit = (m.reports_to ?? "").trim();
    const validExplicit =
      explicit && explicit !== m.coworker_id && memberById.has(explicit) ? explicit : "";
    const parent = validExplicit || leadId;
    parentOf.set(m.coworker_id, parent);
    addChild(parent, m);
  }

  const sortSiblings = (list: WorkroomMember[]): WorkroomMember[] =>
    [...list].sort((a, b) => {
      const pa = ORG_ROLE_PRIORITY[effectiveRoleOf(a)];
      const pb = ORG_ROLE_PRIORITY[effectiveRoleOf(b)];
      if (pa !== pb) return pa - pb;
      return (a.display_name || a.coworker_id).localeCompare(
        b.display_name || b.coworker_id
      );
    });

  const rows: OrgTreeRow[] = [];
  const visited = new Set<string>();

  const visit = (node: WorkroomMember, depth: number) => {
    if (visited.has(node.coworker_id)) return;
    visited.add(node.coworker_id);
    const children = sortSiblings(childrenByParent.get(node.coworker_id) ?? []);
    const clampedDepth = (Math.min(2, Math.max(0, depth)) as 0 | 1 | 2);
    rows.push({
      member: node,
      effectiveRole: effectiveRoleOf(node),
      depth: clampedDepth,
      parentId: parentOf.get(node.coworker_id) ?? "",
      directReportCount: children.length,
    });
    for (const child of children) {
      visit(child, depth + 1);
    }
  };

  for (const root of sortSiblings(childrenByParent.get("") ?? [])) {
    visit(root, 0);
  }
  // Defensive fallback for any disconnected cycle in corrupt/legacy data
  for (const m of sortSiblings([...members])) {
    if (!visited.has(m.coworker_id)) {
      visit(m, leadId ? 1 : 0);
    }
  }

  return rows;
}

export function hasOrgStructureOrLargeTeam(
  room: Pick<WorkroomSummary, "members" | "max_concurrent_turns">
): boolean {
  const maxConcurrent = resolveEffectiveMaxConcurrentTurns(room.max_concurrent_turns);
  return (
    room.members.length > maxConcurrent ||
    room.members.some((m) => Boolean((m.reports_to ?? "").trim()))
  );
}

export interface DetectedMentionToken {
  query: string;
  startIndex: number;
  endIndex: number;
}

/**
 * Detects an active `@query` mention token ending at `cursorPos` in the composer.
 */
export function detectActiveMentionQuery(
  text: string,
  cursorPos: number
): DetectedMentionToken | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const match = before.match(/(?:^|[\s([{"'])@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;
  const query = match[1] ?? "";
  const atIndex = safeCursor - query.length - 1;
  if (atIndex < 0 || text[atIndex] !== "@") return null;
  return {
    query,
    startIndex: atIndex,
    endIndex: safeCursor,
  };
}

export interface ComposerMentionSelectableItem {
  kind: "member" | "all";
  token: string;
  label: string;
  roleTag?: WorkroomMemberRoleTag;
  reportsTo?: string;
  memberCount?: number;
  maxConcurrentTurns?: number;
  showQueueHint?: boolean;
}

export interface ComposerMentionAliasInfo {
  token: "@manager" | "@reports";
  kind: "manager" | "reports";
}

export interface ComposerMentionMenuData {
  items: ComposerMentionSelectableItem[];
  aliasHints: ComposerMentionAliasInfo[];
}

export function buildComposerMentionMenu(
  room: Pick<WorkroomSummary, "members" | "lead_coworker_id" | "max_concurrent_turns">,
  rawQuery: string
): ComposerMentionMenuData {
  const q = rawQuery.trim().toLowerCase();
  const orgRows = buildOrgTreeRows(room.members, room.lead_coworker_id);
  const items: ComposerMentionSelectableItem[] = [];

  for (const row of orgRows) {
    const id = row.member.coworker_id;
    const name = row.member.display_name || id;
    const title = row.member.title ?? "";
    const role = row.effectiveRole;
    if (
      !q ||
      id.toLowerCase().includes(q) ||
      name.toLowerCase().includes(q) ||
      title.toLowerCase().includes(q) ||
      role.toLowerCase().includes(q)
    ) {
      items.push({
        kind: "member",
        token: `@${id}`,
        label: name,
        roleTag: role,
        reportsTo: (row.member.reports_to ?? "").trim() || undefined,
      });
    }
  }

  const maxConcurrentTurns = resolveEffectiveMaxConcurrentTurns(room.max_concurrent_turns);
  const showQueueHint = hasOrgStructureOrLargeTeam(room);
  if (!q || "all".includes(q)) {
    items.push({
      kind: "all",
      token: "@all",
      label: "@all",
      memberCount: room.members.length,
      maxConcurrentTurns,
      showQueueHint,
    });
  }

  const aliasHints: ComposerMentionAliasInfo[] = [];
  if (q && "manager".startsWith(q)) {
    aliasHints.push({ token: "@manager", kind: "manager" });
  }
  if (q && "reports".startsWith(q)) {
    aliasHints.push({ token: "@reports", kind: "reports" });
  }

  return { items, aliasHints };
}

export function roleTagBadgeClass(role: WorkroomMemberRoleTag): string {
  switch (role) {
    case "lead":
      return "border-warning-line bg-warning-subtle text-warning";
    case "sub_lead":
      return "border-accent-line bg-accent-subtle text-accent-text";
    case "assistant":
      return "border-info-line bg-info-subtle text-info";
    default:
      return "border-line-subtle bg-surface-subtle text-fg-muted";
  }
}
