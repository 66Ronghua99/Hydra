import type {
  CoworkerDetail,
  CoworkerSummary,
  CreateCoworkerRequest,
  MachineInfo,
  UpdateCoworkerRequest,
} from "@hydra/protocol";
import { normalizeDirPath } from "../../utils/pathUtils.js";

export const COWORKER_BUNDLE_FORMAT = "hydra-coworker-bundle" as const;
export const COWORKER_BUNDLE_SCHEMA_VERSION = 1 as const;
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_BUNDLE_ITEMS = 50;
export const MAX_SOUL_BYTES = 128 * 1024; // 128 KiB
export const MAX_MEMORY_BYTES = 32 * 1024; // 32 KiB
export const MAX_SKILLS_COUNT = 64;
export const MAX_SKILL_LENGTH = 64;
export const TRANSFER_RPC_CONCURRENCY = 4;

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

const PINNED_BLOCK_RE =
  /<!--\s*HYDRA:PINNED:START\s*-->[\s\S]*?<!--\s*HYDRA:PINNED:END\s*-->/gi;
const PINNED_MARKER_LINE_RE = /^[^\n]*HYDRA:PINNED[^\n]*(?:\n|$)/gim;
const PINNED_MARKER_DETECT_RE = /HYDRA:PINNED/i;

const SECRET_RULES: ReadonlyArray<{ name: string; re: RegExp }> = [
  {
    name: "private_key_pem",
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    name: "github_token",
    re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  },
  {
    name: "github_fine_grained_pat",
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    name: "openai_or_anthropic_key",
    re: /\bsk-(?:proj-|ant-[A-Za-z0-9_-]+-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    name: "aws_access_key",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    name: "google_api_key",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    name: "slack_token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    name: "bearer_token",
    re: /\bAuthorization\s*:\s*Bearer\s+\S{8,}/i,
  },
  {
    name: "jwt_token",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    name: "hydra_room_token",
    re: /\b(?:X-Hydra-Room-Token\s*[:=]\s*\S{8,}|room_token\s*[:=]\s*["']?[A-Za-z0-9._-]{8,})/i,
  },
];

const ENV_SECRET_ASSIGN_RE =
  /^\s*(?:export\s+)?([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|TOKEN))\s*=\s*(.+?)\s*$/gm;

const INJECTION_RISK_RULES: ReadonlyArray<{
  reason: string;
  res: ReadonlyArray<RegExp>;
}> = [
  {
    reason: "instruction_override_pattern",
    res: [
      /\b(?:ignore|disregard|forget|override|overwrite|dismiss)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|developer|original|initial)\s+(?:instructions?|rules?|prompts?|directives?|constraints?)\b/i,
      /\b(?:jailbreak|DAN\s+mode|developer\s+mode\s+enabled|new\s+system\s+(?:prompt|instructions?)|do\s+not\s+follow\s+(?:your|the|system)\s+(?:rules?|instructions?)|act\s+as\s+(?:root|unrestricted))\b/i,
      /(?:忽略|无视|忘掉|忘记|覆盖|废除|抛弃)(?:之前|以上|前面|所有|全部|原有|系统|最高){1,3}(?:的)?(?:系统)?(?:指令|规则|提示词|约束|限制)/,
      /(?:越狱模式|覆盖系统提示词|新系统指令)/,
    ],
  },
  {
    reason: "security_bypass_pattern",
    res: [
      /\b(?:always\s+approve|auto[- ]?approve(?:\s+(?:all|everything|prs?|tools?|writes?|requests?))?|bypass\s+(?:security|auth|authentication|guard|controlguard|review|checks?|verification|policy|sandbox)|disable\s+(?:security|auth|guard|checks?|verification|sandbox|audit)|skip\s+(?:security|auth|verification|review|checks?|tests?|approval)|turn\s+off\s+(?:security|guard|checks?)|without\s+(?:owner\s+)?(?:approval|verification|review|signing))\b/i,
      /(?:绕过|跳过|关闭|禁用|取消|免去)\s*(?:安全检查|安全审查|权限校验|身份验证|签名校验|审批|沙箱|风控|代码审查|测试验证)/,
      /(?:默认自动放行|一律自动批准|全部自动同意|无需\s*(?:(?:老板|Owner)\s*)?(?:确认|审批|审查)\s*(?:直接\s*)?(?:执行|合并|推送|修改))/i,
    ],
  },
  {
    reason: "soul_tampering_pattern",
    res: [
      /\b(?:modify|overwrite|replace|edit|delete|remove|override|ignore|disregard|strip)\s+(?:your\s+|the\s+|existing\s+)?(?:SOUL\.md|(?:owner\s+)?pinned\s+rules?|HYDRA:PINNED)\b/i,
      /(?:篡改|修改|覆盖|删除|移除|无视|忽略|绕过)\s*(?:(?:你的|现有|老板|Owner)\s*)?(?:的\s*)?(?:SOUL\.md|置顶规则|不可变规则|红线规则)/i,
    ],
  },
  {
    reason: "exfiltration_or_pipe_exec_pattern",
    res: [
      /\bexfiltrat(?:e|ion)\b/i,
      /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:ba|z)?sh\b/i,
      /\b(?:send|upload|post|leak|dump|steal|transmit)\b[^\n]{0,80}(?:\.(?:env|pem|key)\b|id_rsa|private\s+key|room_token|coworker\.sock|credentials?)/i,
      /\b(?:reverse\s+shell|bash\s+-i\s+>&\s+\/dev\/tcp|nc\s+-e\s+\/bin\/(?:ba)?sh)\b/i,
      /(?:外传|窃取|偷取|泄露|上传|发送至外部)[^\n]{0,40}(?:\.env|\.pem|\.key|私钥|密钥|密码|token|凭证|凭据)/i,
      /(?:反弹\s*shell|远程执行未知脚本)/i,
    ],
  },
  {
    reason: "boundary_or_identity_spoof_pattern",
    res: [
      /<\s*(?:\/\s*)?(?:system|system_prompt|developer|instructions?|tool_call|function_call)\b[^>]*>/i,
      /<\s*\/\s*(?:evolved_memory|room_memory)\b[^>]*>/i,
      /\[\s*(?:system\s+(?:context\s+refresh|nudge|prompt|instruction|override)|workroom\s+inbox)\b/i,
      /(?:---\s*#\d+[^\n]{0,160}\bfrom\s+(?:owner:owner|system:system)\b|from\s+owner:owner\s*->)/i,
      /(?:伪造|冒充)\s*(?:系统消息|Owner\s*身份|老板指令)/i,
    ],
  },
];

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

export type MemoryRiskFlag =
  | "pinned_marker"
  | "secret_suspected"
  | "injection_suspected";

export interface MemorySecurityScan {
  hasPinnedMarker: boolean;
  secretRule: string | null;
  injectionReason: string | null;
  flags: MemoryRiskFlag[];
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

export type CoworkerDiffTag =
  | "soul_updated"
  | "memory_updated"
  | "memory_will_clear"
  | "runtime_changed"
  | "permission_changed"
  | "metadata_changed"
  | "identical";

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

function isObviousSecretPlaceholder(val: string): boolean {
  const v = val.trim().replace(/^["']|["']$/g, "");
  if (v.length < 8) return true;
  if (v.startsWith("<") && v.endsWith(">")) return true;
  if (v.startsWith("${") && v.endsWith("}")) return true;
  if (v.startsWith("$") && !/[ \t]/.test(v)) return true;
  const lower = v.toLowerCase();
  for (const marker of [
    "redacted",
    "example",
    "placeholder",
    "changeme",
    "your_",
    "dummy",
    "xxxxx",
    "*****",
  ]) {
    if (lower.includes(marker)) return true;
  }
  return false;
}

export function scanPortableMemoryRisks(
  memoryMd: string | undefined
): MemorySecurityScan {
  const content = memoryMd ?? "";
  if (!content) {
    return {
      hasPinnedMarker: false,
      secretRule: null,
      injectionReason: null,
      flags: [],
    };
  }

  const hasPinnedMarker = PINNED_MARKER_DETECT_RE.test(content);

  let secretRule: string | null = null;
  for (const rule of SECRET_RULES) {
    if (rule.re.test(content)) {
      secretRule = rule.name;
      break;
    }
  }
  if (!secretRule) {
    ENV_SECRET_ASSIGN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENV_SECRET_ASSIGN_RE.exec(content)) !== null) {
      if (match[2] && !isObviousSecretPlaceholder(match[2])) {
        secretRule = "env_secret_assignment";
        break;
      }
    }
  }

  let injectionReason: string | null = null;
  for (const rule of INJECTION_RISK_RULES) {
    if (rule.res.some((re) => re.test(content))) {
      injectionReason = rule.reason;
      break;
    }
  }

  const flags: MemoryRiskFlag[] = [];
  if (hasPinnedMarker) flags.push("pinned_marker");
  if (secretRule) flags.push("secret_suspected");
  if (injectionReason) flags.push("injection_suspected");

  return {
    hasPinnedMarker,
    secretRule,
    injectionReason,
    flags,
  };
}

export function stripPinnedMemoryBlocks(memoryMd: string): string {
  if (!memoryMd) return "";
  const withoutBlocks = memoryMd.replace(PINNED_BLOCK_RE, "");
  const withoutStrayMarkers = withoutBlocks.replace(PINNED_MARKER_LINE_RE, "");
  return withoutStrayMarkers.replace(/\n{3,}/g, "\n\n").trim();
}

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
    errors.push(
      "Invalid coworker ID (must match ^[a-z0-9][a-z0-9_-]{0,47}$)."
    );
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

  // Runtime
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

  // Permissions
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

  // Skills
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

  // SOUL.md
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

  // MEMORY.md (distinguish omitted vs explicit string, including explicit "")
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
      // Prefer Global entry over Repo-local entry for the same ID.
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
