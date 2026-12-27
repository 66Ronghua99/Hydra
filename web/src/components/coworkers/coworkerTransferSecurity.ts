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
