import type {
  CoworkerDetail,
  CoworkerSummary,
  CreateCoworkerRequest,
  MachineInfo,
  UpdateCoworkerRequest,
} from "@hydra/protocol";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import {
  COWORKER_BUNDLE_FORMAT,
  COWORKER_BUNDLE_SCHEMA_VERSION,
  type ParsedPortableCoworkerEntry,
  type PortableCoworkerBundle,
  type PortableCoworkerItem,
  type PortableCoworkerPermissions,
  type PortableCoworkerRuntime,
} from "./coworkerTransferParser.js";
import { stripPinnedMemoryBlocks } from "./coworkerTransferSecurity.js";

export {
  COWORKER_BUNDLE_FORMAT,
  COWORKER_BUNDLE_SCHEMA_VERSION,
  MAX_BUNDLE_BYTES,
  MAX_BUNDLE_ITEMS,
  MAX_MEMORY_BYTES,
  MAX_SKILLS_COUNT,
  MAX_SKILL_LENGTH,
  MAX_SOUL_BYTES,
  parsePortableBundleText,
  validatePortableBundleFileSize,
  type ParsedPortableCoworkerEntry,
  type PortableCoworkerBundle,
  type PortableCoworkerItem,
} from "./coworkerTransferParser.js";

export {
  scanPortableMemoryRisks,
  stripPinnedMemoryBlocks,
} from "./coworkerTransferSecurity.js";

export const TRANSFER_RPC_CONCURRENCY = 4;

export type CoworkerDiffTag =
  | "soul_updated"
  | "memory_updated"
  | "memory_will_clear"
  | "runtime_changed"
  | "permission_changed"
  | "metadata_changed"
  | "identical";

export function buildPortableCoworkerItem(
  detail: CoworkerDetail,
  opts?: { includeMemory?: boolean }
): PortableCoworkerItem {
  const includeMemory = opts?.includeMemory !== false;
  const s = detail.summary;

  const runtime: PortableCoworkerRuntime = {
    cli: (s.runtime?.cli ?? "").trim(),
  };
  if (s.runtime?.model?.trim()) runtime.model = s.runtime.model.trim();
  if (s.runtime?.effort?.trim()) runtime.effort = s.runtime.effort.trim();
  if (s.runtime?.agent_mode?.trim()) runtime.agent_mode = s.runtime.agent_mode.trim();

  const rawPerm = (s.permissions?.cli_permission ?? "default").trim();
  const normalizedPerm: PortableCoworkerPermissions["cli_permission"] =
    rawPerm === "read-only" || rawPerm === "workspace-write" || rawPerm === "full-access"
      ? rawPerm
      : "default";

  const item: PortableCoworkerItem = {
    id: s.id.trim(),
    name: s.name.trim(),
    title: (s.title ?? "").trim(),
    runtime,
    permissions: {
      cli_permission: normalizedPerm,
    },
    soul_md: detail.soul_md ?? "",
  };

  if (s.avatar?.trim()) item.avatar = s.avatar.trim();
  if (s.color?.trim()) item.color = s.color.trim();
  if (s.description?.trim()) item.description = s.description.trim();

  if (Array.isArray(s.skills) && s.skills.length > 0) {
    const cleanSkills: string[] = [];
    const seen = new Set<string>();
    for (const sk of s.skills) {
      const trimmed = typeof sk === "string" ? sk.trim() : "";
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleanSkills.push(trimmed);
    }
    if (cleanSkills.length > 0) {
      item.skills = cleanSkills;
    }
  }

  if (includeMemory) {
    item.memory_md = detail.memory_md ?? "";
  }

  return item;
}

export function buildPortableCoworkerBundle(
  details: ReadonlyArray<CoworkerDetail>,
  opts?: { includeMemory?: boolean; exportedAt?: string }
): PortableCoworkerBundle {
  return {
    format: COWORKER_BUNDLE_FORMAT,
    schema_version: COWORKER_BUNDLE_SCHEMA_VERSION,
    exported_at: opts?.exportedAt ?? new Date().toISOString(),
    coworkers: details.map((detail) => buildPortableCoworkerItem(detail, opts)),
  };
}

export function serializePortableBundle(bundle: PortableCoworkerBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function buildPortableBundleFilename(
  items: ReadonlyArray<Pick<PortableCoworkerItem, "id">>,
  now = new Date()
): string {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const stamp = `${yyyy}${mm}${dd}`;
  if (items.length === 1 && items[0]?.id) {
    const safeId = items[0].id.replace(/[^a-z0-9_-]/gi, "_");
    return `hydra-coworker-${safeId}-${stamp}.json`;
  }
  return `hydra-coworkers-${items.length}-${stamp}.json`;
}

/**
 * Matches ONLY a global coworker (`!scope_root`) on the target machine.
 * Repo-local coworkers with the same ID are strictly excluded so imports
 * never accidentally overwrite a repo-local coworker.
 */
export function matchGlobalCoworkerById(
  targetCoworkers: ReadonlyArray<CoworkerSummary>,
  id: string
): CoworkerSummary | undefined {
  return targetCoworkers.find((c) => !c.scope_root && c.id === id);
}

/**
 * Matches an existing coworker strictly within the chosen target scope:
 * - Empty `scopeRoot` matches Global coworkers (`!c.scope_root`) only.
 * - Non-empty `scopeRoot` matches Project-Local coworkers with the same normalized `scope_root`.
 */
export function matchCoworkerInScope(
  targetCoworkers: ReadonlyArray<CoworkerSummary>,
  id: string,
  scopeRoot?: string
): CoworkerSummary | undefined {
  const normTarget = normalizeDirPath(scopeRoot ?? "");
  if (!normTarget) {
    return matchGlobalCoworkerById(targetCoworkers, id);
  }
  return targetCoworkers.find(
    (c) => normalizeDirPath(c.scope_root) === normTarget && c.id === id
  );
}

export function resolveEffectiveMemoryForWrite(
  entry: ParsedPortableCoworkerEntry,
  opts: { includeMemory: boolean; stripPinned: boolean }
): string | undefined {
  if (!opts.includeMemory || !entry.hasMemoryField || !entry.item) {
    return undefined;
  }
  const raw = entry.item.memory_md ?? "";
  return opts.stripPinned ? stripPinnedMemoryBlocks(raw) : raw;
}

function skillsEqual(a?: ReadonlyArray<string>, b?: ReadonlyArray<string>): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    if (listA[i] !== listB[i]) return false;
  }
  return true;
}

export function computeCoworkerDiffTags(
  entry: ParsedPortableCoworkerEntry,
  existing: CoworkerDetail,
  opts: { includeMemory: boolean; stripPinned: boolean }
): CoworkerDiffTag[] {
  if (!entry.item) return [];
  const incoming = entry.item;
  const ex = existing.summary;
  const tags: CoworkerDiffTag[] = [];

  if ((incoming.soul_md ?? "") !== (existing.soul_md ?? "")) {
    tags.push("soul_updated");
  }

  const effectiveMem = resolveEffectiveMemoryForWrite(entry, opts);
  if (effectiveMem !== undefined && effectiveMem !== (existing.memory_md ?? "")) {
    if (effectiveMem === "" && (existing.memory_md ?? "").trim() !== "") {
      tags.push("memory_will_clear");
    } else {
      tags.push("memory_updated");
    }
  }

  const runtimeChanged =
    (incoming.runtime.cli || "") !== (ex.runtime.cli || "") ||
    (incoming.runtime.model || "") !== (ex.runtime.model || "") ||
    (incoming.runtime.effort || "") !== (ex.runtime.effort || "") ||
    (incoming.runtime.agent_mode || "") !== (ex.runtime.agent_mode || "");
  if (runtimeChanged) {
    tags.push("runtime_changed");
  }

  const permChanged =
    (incoming.permissions.cli_permission || "default") !==
    (ex.permissions.cli_permission || "default");
  if (permChanged) {
    tags.push("permission_changed");
  }

  const metadataChanged =
    (incoming.name || "") !== (ex.name || "") ||
    (incoming.title || "") !== (ex.title || "") ||
    (incoming.avatar || "") !== (ex.avatar || "") ||
    (incoming.color || "") !== (ex.color || "") ||
    (incoming.description || "") !== (ex.description || "") ||
    !skillsEqual(incoming.skills, ex.skills);
  if (metadataChanged) {
    tags.push("metadata_changed");
  }

  if (tags.length === 0) {
    tags.push("identical");
  }
  return tags;
}

/**
 * Builds a CreateCoworkerRequest targeting the explicitly chosen scope
 * (defaults to Global `scope_root: undefined`). Never trusts any `scope_root`
 * that may have been present inside imported JSON.
 */
export function buildTransferCreatePayload(
  entry: ParsedPortableCoworkerEntry,
  opts: {
    includeMemory: boolean;
    stripPinned: boolean;
    scopeRoot?: string;
    autoTrust?: boolean;
  }
): CreateCoworkerRequest {
  if (!entry.item) {
    throw new Error("Cannot build create payload from invalid entry");
  }
  const item = entry.item;
  const effectiveMem = resolveEffectiveMemoryForWrite(entry, opts);
  const normScope = normalizeDirPath(opts.scopeRoot ?? "");
  return {
    id: item.id,
    scope_root: normScope || undefined,
    name: item.name,
    title: item.title,
    avatar: item.avatar,
    color: item.color,
    description: item.description,
    runtime: {
      cli: item.runtime.cli,
      model: item.runtime.model,
      effort: item.runtime.effort,
      agent_mode: item.runtime.agent_mode,
    },
    permissions: {
      cli_permission: item.permissions.cli_permission,
    },
    skills: item.skills ? [...item.skills] : [],
    soul_md: item.soul_md,
    memory_md: effectiveMem ?? "",
    ...(normScope && opts.autoTrust ? { auto_trust: true } : {}),
  };
}

/**
 * Targets the explicitly chosen scope (defaults to Global `scope_root: undefined`).
 * When `includeMemory` is false OR the imported JSON omitted `memory_md`,
 * `memory_md` is strictly `undefined` so existing `MEMORY.md` is preserved untouched.
 */
export function buildTransferUpdatePayload(
  entry: ParsedPortableCoworkerEntry,
  opts: { includeMemory: boolean; stripPinned: boolean; scopeRoot?: string }
): UpdateCoworkerRequest {
  if (!entry.item) {
    throw new Error("Cannot build update payload from invalid entry");
  }
  const item = entry.item;
  const effectiveMem = resolveEffectiveMemoryForWrite(entry, opts);
  const normScope = normalizeDirPath(opts.scopeRoot ?? "");
  const payload: UpdateCoworkerRequest = {
    id: item.id,
    scope_root: normScope || undefined,
    name: item.name,
    title: item.title,
    avatar: item.avatar ?? "",
    color: item.color ?? "",
    description: item.description ?? "",
    runtime: {
      cli: item.runtime.cli,
      model: item.runtime.model,
      effort: item.runtime.effort,
      agent_mode: item.runtime.agent_mode,
    },
    permissions: {
      cli_permission: item.permissions.cli_permission,
    },
    skills: item.skills ? [...item.skills] : [],
    soul_md: item.soul_md,
  };
  if (effectiveMem !== undefined) {
    payload.memory_md = effectiveMem;
  }
  return payload;
}

export function getWritableTargetMachines(
  machines: ReadonlyArray<MachineInfo>,
  currentMachineId: string | null | undefined
): MachineInfo[] {
  return machines.filter(
    (m) =>
      m.machine_id !== currentMachineId &&
      Boolean(m.online) &&
      m.mode !== "readonly"
  );
}

/**
 * Deduplicates coworkers by `id` before building a portable bundle, preferring
 * Global (`!scope_root`) over Repo-local entries when both share the same ID.
 */
export function dedupeCoworkersForExport(
  selected: ReadonlyArray<CoworkerSummary>
): CoworkerSummary[] {
  const byId = new Map<string, CoworkerSummary>();
  const order: string[] = [];
  for (const c of selected) {
    const existing = byId.get(c.id);
    if (!existing) {
      byId.set(c.id, c);
      order.push(c.id);
    } else if (existing.scope_root && !c.scope_root) {
      byId.set(c.id, c);
    }
  }
  return order.map((id) => byId.get(id)!);
}

/**
 * Runs an async mapper across `items` with a bounded worker pool so batch
 * `get_coworker` RPCs never exceed `agent-server`'s concurrent RPC limit.
 */
export async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export async function copyPortableBundleToClipboard(
  bundle: PortableCoworkerBundle
): Promise<void> {
  if (!navigator.clipboard?.writeText) {
    throw new Error("Clipboard API is unavailable in this browser context.");
  }
  await navigator.clipboard.writeText(serializePortableBundle(bundle));
}

export function downloadPortableBundleFile(bundle: PortableCoworkerBundle): string {
  const filename = buildPortableBundleFilename(bundle.coworkers);
  const text = serializePortableBundle(bundle);
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return filename;
}
