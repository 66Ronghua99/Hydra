import {
  scanPortableMemoryRisks,
  type MemorySecurityScan,
} from "./coworkerTransferSecurity.js";

export const COWORKER_BUNDLE_FORMAT = "hydra-coworker-bundle" as const;
export const COWORKER_BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_BUNDLE_ITEMS = 50;
export const MAX_SOUL_BYTES = 128 * 1024; // 128 KiB
export const MAX_MEMORY_BYTES = 32 * 1024; // 32 KiB
export const MAX_SKILLS_COUNT = 64;
export const MAX_SKILL_LENGTH = 64;

const COWORKER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const COWORKER_EFFORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const ALLOWED_CLI_PERMISSIONS = new Set([
  "",
  "read-only",
  "default",
  "workspace-write",
  "full-access",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface PortableCoworkerRuntime {
  cli: string;
  model?: string;
  effort?: string;
  agent_mode?: string;
}

export interface PortableCoworkerPermissions {
  cli_permission: "read-only" | "default" | "workspace-write" | "full-access";
}

export interface PortableCoworkerItem {
  id: string;
  name: string;
  title: string;
  avatar?: string;
  color?: string;
  description?: string;
  runtime: PortableCoworkerRuntime;
  permissions: PortableCoworkerPermissions;
  skills?: string[];
  soul_md: string;
  memory_md?: string;
}

export interface PortableCoworkerBundle {
  format: typeof COWORKER_BUNDLE_FORMAT;
  schema_version: typeof COWORKER_BUNDLE_SCHEMA_VERSION;
  exported_at: string;
  coworkers: PortableCoworkerItem[];
}

export interface ParsedPortableCoworkerEntry {
  index: number;
  item: PortableCoworkerItem | null;
  rawId: string;
  rawName: string;
  hasMemoryField: boolean;
  errors: string[];
  valid: boolean;
  isFullAccess: boolean;
  memoryRisks: MemorySecurityScan;
}

export type ParseBundleTopError =
  | "empty_input"
  | "payload_too_large"
  | "invalid_json"
  | "invalid_format"
  | "unsupported_schema_version"
  | "empty_coworkers"
  | "too_many_coworkers";

export interface ParsePortableBundleResult {
  ok: boolean;
  topError?: ParseBundleTopError;
  exportedAt?: string;
  entries: ParsedPortableCoworkerEntry[];
  hasAnyMemoryField: boolean;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function validatePortableBundleFileSize(sizeBytes: number): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= 0 && sizeBytes <= MAX_BUNDLE_BYTES;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwnSafe(obj: Record<string, unknown>, key: string): boolean {
  if (FORBIDDEN_KEYS.has(key)) return false;
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getOwnSafe(obj: Record<string, unknown>, key: string): unknown {
  if (!hasOwnSafe(obj, key)) return undefined;
  return obj[key];
}

function parseSinglePortableEntry(
  raw: unknown,
  index: number,
  seenIds: Set<string>
): ParsedPortableCoworkerEntry {
  const emptyRisks: MemorySecurityScan = {
    hasPinnedMarker: false,
    secretRule: null,
    injectionReason: null,
    flags: [],
  };

  if (!isPlainRecord(raw)) {
    return {
      index,
      item: null,
      rawId: "",
      rawName: "",
      hasMemoryField: false,
      errors: ["Item must be a JSON object."],
      valid: false,
      isFullAccess: false,
      memoryRisks: emptyRisks,
    };
  }

  const errors: string[] = [];

  const rawIdVal = getOwnSafe(raw, "id");
  const id = typeof rawIdVal === "string" ? rawIdVal.trim() : "";
  if (!id || !COWORKER_ID_RE.test(id)) {
    errors.push("Invalid coworker ID (must match ^[a-z0-9][a-z0-9_-]{0,47}$).");
  } else if (seenIds.has(id)) {
    errors.push(`Duplicate coworker ID "${id}" inside bundle.`);
  } else {
    seenIds.add(id);
  }

  const rawNameVal = getOwnSafe(raw, "name");
  const name = typeof rawNameVal === "string" ? rawNameVal.trim() : "";
  if (!name) {
    errors.push("Name is required.");
  }

  const rawTitleVal = getOwnSafe(raw, "title");
  let title = "";
  if (rawTitleVal !== undefined && rawTitleVal !== null) {
    if (typeof rawTitleVal !== "string") {
      errors.push("title must be a string.");
    } else {
      title = rawTitleVal.trim();
    }
  }

  const readOptionalString = (key: string): string | undefined => {
    const v = getOwnSafe(raw, key);
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") {
      errors.push(`${key} must be a string.`);
      return undefined;
    }
    const trimmed = v.trim();
    return trimmed || undefined;
  };

  const avatar = readOptionalString("avatar");
  const color = readOptionalString("color");
  const description = readOptionalString("description");

  const rawRuntime = getOwnSafe(raw, "runtime");
  let cli = "";
  let model: string | undefined;
  let effort: string | undefined;
  let agentMode: string | undefined;
  if (!isPlainRecord(rawRuntime)) {
    errors.push("runtime must be an object with a non-empty cli.");
  } else {
    const rawCli = getOwnSafe(rawRuntime, "cli");
    cli = typeof rawCli === "string" ? rawCli.trim() : "";
    if (!cli) {
      errors.push("runtime.cli is required.");
    }

    const rawModel = getOwnSafe(rawRuntime, "model");
    if (rawModel !== undefined && rawModel !== null) {
      if (typeof rawModel !== "string") {
        errors.push("runtime.model must be a string.");
      } else if (rawModel.trim()) {
        model = rawModel.trim();
      }
    }

    const rawEffort = getOwnSafe(rawRuntime, "effort");
    if (rawEffort !== undefined && rawEffort !== null) {
      if (typeof rawEffort !== "string") {
        errors.push("runtime.effort must be a string.");
      } else {
        const trimmedEffort = rawEffort.trim();
        if (trimmedEffort) {
          if (!COWORKER_EFFORT_RE.test(trimmedEffort)) {
            errors.push("runtime.effort contains invalid characters.");
          } else {
            effort = trimmedEffort;
          }
        }
      }
    }

    const rawAgentMode = getOwnSafe(rawRuntime, "agent_mode");
    if (rawAgentMode !== undefined && rawAgentMode !== null) {
      if (typeof rawAgentMode !== "string") {
        errors.push("runtime.agent_mode must be a string.");
      } else if (rawAgentMode.trim()) {
        agentMode = rawAgentMode.trim();
      }
    }
  }

  const rawPerms = getOwnSafe(raw, "permissions");
  let cliPermission: PortableCoworkerPermissions["cli_permission"] = "default";
  if (rawPerms !== undefined && rawPerms !== null) {
    if (!isPlainRecord(rawPerms)) {
      errors.push("permissions must be an object.");
    } else {
      const rawCliPerm = getOwnSafe(rawPerms, "cli_permission");
      if (rawCliPerm !== undefined && rawCliPerm !== null) {
        if (typeof rawCliPerm !== "string") {
          errors.push("permissions.cli_permission must be a string.");
        } else {
          const permTrim = rawCliPerm.trim();
          if (!ALLOWED_CLI_PERMISSIONS.has(permTrim)) {
            errors.push(
              `Invalid cli_permission "${permTrim}" (allowed: read-only, default, workspace-write, full-access).`
            );
          } else if (
            permTrim === "read-only" ||
            permTrim === "workspace-write" ||
            permTrim === "full-access"
          ) {
            cliPermission = permTrim;
          }
        }
      }
    }
  }

  const rawSkills = getOwnSafe(raw, "skills");
  let skills: string[] | undefined;
  if (rawSkills !== undefined && rawSkills !== null) {
    if (!Array.isArray(rawSkills)) {
      errors.push("skills must be an array of strings.");
    } else {
      const cleaned: string[] = [];
      const seenSkills = new Set<string>();
      let skillInvalid = false;
      for (const s of rawSkills) {
        if (typeof s !== "string") {
          errors.push("Each skill must be a string.");
          skillInvalid = true;
          break;
        }
        if (CONTROL_CHAR_RE.test(s)) {
          errors.push("Skills must not contain control characters.");
          skillInvalid = true;
          break;
        }
        const trimmed = s.trim();
        if (!trimmed) continue;
        if (
          Array.from(trimmed).length > MAX_SKILL_LENGTH ||
          utf8ByteLength(trimmed) > MAX_SKILL_LENGTH * 4
        ) {
          errors.push(`Skill exceeds ${MAX_SKILL_LENGTH} characters.`);
          skillInvalid = true;
          break;
        }
        if (seenSkills.has(trimmed)) continue;
        if (cleaned.length >= MAX_SKILLS_COUNT) {
          errors.push(`Too many skills (max ${MAX_SKILLS_COUNT}).`);
          skillInvalid = true;
          break;
        }
        seenSkills.add(trimmed);
        cleaned.push(trimmed);
      }
      if (!skillInvalid && cleaned.length > 0) {
        skills = cleaned;
      }
    }
  }

  const rawSoul = getOwnSafe(raw, "soul_md");
  let soulMd = "";
  if (rawSoul !== undefined && rawSoul !== null) {
    if (typeof rawSoul !== "string") {
      errors.push("soul_md must be a string.");
    } else if (utf8ByteLength(rawSoul) > MAX_SOUL_BYTES) {
      errors.push("soul_md exceeds 128 KiB limit.");
    } else {
      soulMd = rawSoul;
    }
  }

  const hasMemoryProp = hasOwnSafe(raw, "memory_md");
  const rawMemory = hasMemoryProp ? raw.memory_md : undefined;
  const hasMemoryField = hasMemoryProp && rawMemory !== undefined;
  let memoryMd: string | undefined;
  if (hasMemoryField) {
    if (typeof rawMemory !== "string") {
      errors.push("memory_md must be a string.");
    } else if (utf8ByteLength(rawMemory) > MAX_MEMORY_BYTES) {
      errors.push("memory_md exceeds 32 KiB limit.");
    } else {
      memoryMd = rawMemory;
    }
  }

  const memoryRisks = scanPortableMemoryRisks(memoryMd);
  const valid = errors.length === 0;

  const runtimeObj: PortableCoworkerRuntime = { cli };
  if (model) runtimeObj.model = model;
  if (effort) runtimeObj.effort = effort;
  if (agentMode) runtimeObj.agent_mode = agentMode;

  const item: PortableCoworkerItem | null = valid
    ? {
        id,
        name,
        title,
        ...(avatar ? { avatar } : {}),
        ...(color ? { color } : {}),
        ...(description ? { description } : {}),
        runtime: runtimeObj,
        permissions: { cli_permission: cliPermission },
        ...(skills ? { skills } : {}),
        soul_md: soulMd,
        ...(hasMemoryField ? { memory_md: memoryMd ?? "" } : {}),
      }
    : null;

  return {
    index,
    item,
    rawId: id,
    rawName: name,
    hasMemoryField,
    errors,
    valid,
    isFullAccess: cliPermission === "full-access",
    memoryRisks,
  };
}

export function parsePortableBundleText(
  rawText: string
): ParsePortableBundleResult {
  if (utf8ByteLength(rawText) > MAX_BUNDLE_BYTES) {
    return {
      ok: false,
      topError: "payload_too_large",
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      topError: "empty_input",
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      topError: "invalid_json",
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      topError: "invalid_format",
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  const isBundleEnvelope =
    hasOwnSafe(parsed, "coworkers") ||
    hasOwnSafe(parsed, "schema_version") ||
    hasOwnSafe(parsed, "format");

  let rawItems: unknown[];
  let exportedAt: string | undefined;

  if (isBundleEnvelope) {
    const rawFormat = getOwnSafe(parsed, "format");
    if (
      rawFormat !== undefined &&
      rawFormat !== null &&
      rawFormat !== COWORKER_BUNDLE_FORMAT
    ) {
      return {
        ok: false,
        topError: "invalid_format",
        entries: [],
        hasAnyMemoryField: false,
      };
    }

    const rawSchemaVersion = getOwnSafe(parsed, "schema_version");
    if (rawSchemaVersion !== COWORKER_BUNDLE_SCHEMA_VERSION) {
      return {
        ok: false,
        topError: "unsupported_schema_version",
        entries: [],
        hasAnyMemoryField: false,
      };
    }

    const rawCoworkers = getOwnSafe(parsed, "coworkers");
    if (!Array.isArray(rawCoworkers)) {
      return {
        ok: false,
        topError: "invalid_format",
        entries: [],
        hasAnyMemoryField: false,
      };
    }

    const rawExportedAt = getOwnSafe(parsed, "exported_at");
    if (typeof rawExportedAt === "string" && rawExportedAt.trim()) {
      exportedAt = rawExportedAt.trim();
    }
    rawItems = rawCoworkers;
  } else if (hasOwnSafe(parsed, "id") || hasOwnSafe(parsed, "runtime")) {
    rawItems = [parsed];
  } else {
    return {
      ok: false,
      topError: "invalid_format",
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  if (rawItems.length === 0) {
    return {
      ok: false,
      topError: "empty_coworkers",
      exportedAt,
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  if (rawItems.length > MAX_BUNDLE_ITEMS) {
    return {
      ok: false,
      topError: "too_many_coworkers",
      exportedAt,
      entries: [],
      hasAnyMemoryField: false,
    };
  }

  const seenIds = new Set<string>();
  const entries = rawItems.map((raw, idx) =>
    parseSinglePortableEntry(raw, idx, seenIds)
  );
  const hasAnyMemoryField = entries.some((e) => e.hasMemoryField);

  return {
    ok: true,
    exportedAt,
    entries,
    hasAnyMemoryField,
  };
}
