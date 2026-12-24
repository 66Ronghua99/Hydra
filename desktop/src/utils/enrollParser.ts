import { isLoopbackHostname, isTailscaleMagicDnsHost } from "./companionHelpers";

export const MAX_ENROLL_PASTE_CHARS = 16 * 1024;

export type EnrollMissingField = "hub_url" | "owner_pubkey" | "pairing_token";

export interface ParsedEnrollInput {
  recognized: boolean;
  hubUrl: string;
  isNonTailscaleWarning: boolean;
  ownerPubkey: string;
  pairingToken: string;
  tokenPreview: string;
  sanitizedText: string;
  machineName: string;
  allowedRoots: string[];
  hubTransport: string;
  hubProxy: string;
  tailscaleSocket: string;
  missingFields: EnrollMissingField[];
  errors: string[];
  warnings: string[];
}

const KNOWN_BINARY_NAMES = new Set([
  "agent-server",
  "agent-server.exe",
  "hydra-agent-server",
  "hydra-agent-server.exe",
  "hydra-agent",
  "hydra-agent.exe",
  "hydra",
  "hydra.exe",
]);

const ALLOWED_HUB_TRANSPORTS = new Set(["direct", "proxy", "tailscale_uds"]);

const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CONIN$",
  "CONOUT$",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function hasForbiddenControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 0 || code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

function hasAnyControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Redacts a pairing token for UI display & paste-box masking (shoulder-surf protection).
 */
export function redactPairingToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  for (const prefix of ["actrl_pair_", "hydra_pair_"]) {
    if (trimmed.startsWith(prefix)) {
      return `${prefix}••••••••`;
    }
  }
  if (trimmed.length > 6) {
    return `${trimmed.slice(0, 4)}••••••••`;
  }
  return "••••••••";
}

/**
 * Formats an Owner Public Key Fingerprint into visually scannable monospace segments
 * (e.g. `ed25519:` + 4-char chunks) so human MITM verification is fast and accurate.
 */
export function formatFingerprintSegments(fp: string): string[] {
  const trimmed = fp.trim();
  if (!trimmed) return [];
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIdx + 1);
    const body = trimmed.slice(colonIdx + 1).replace(/\s+/g, "");
    const chunks = body.match(/.{1,4}/g) ?? [body];
    return [prefix, ...chunks];
  }
  const clean = trimmed.replace(/\s+/g, "");
  return clean.match(/.{1,4}/g) ?? [clean];
}

/**
 * Cross-platform workspace root guard mirroring Rust `validate_allowed_root_syntax` (`[W-FS-1]`).
 * Returns true if the path MUST be blocked (Unix `/`, Windows drive root `C:\` / `C:`,
 * drive-relative `C:foo`, UNC `\\host\share` / `//host/share`, extended/device namespaces,
 * NTFS ADS `:`, Windows reserved device names, `..`, trailing dot/space).
 */
export function isForbiddenWorkspaceRoot(raw: string): boolean {
  if (hasAnyControlChar(raw)) return true;
  if (raw.endsWith(" ") || raw.endsWith(".")) return true;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) return true;

  // Reject UNC, extended-length, and device namespace paths before any FS call.
  if (
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\??\\")
  ) {
    return true;
  }

  const isWinDrive = /^[A-Za-z]:/.test(trimmed);
  if (isWinDrive) {
    const rest = trimmed.slice(2);
    if (!rest) return true; // bare C:
    if (!rest.startsWith("\\") && !rest.startsWith("/")) return true; // drive-relative C:foo
    if (rest.includes(":")) return true; // NTFS ADS
    const stripped = rest.replace(/[\\/]+/g, "");
    if (!stripped) return true; // drive root C:\ or C:/
  } else {
    if (trimmed.startsWith("\\")) return true; // root-relative \foo
    if (!trimmed.startsWith("/")) return true; // relative path
    if (trimmed.replace(/\/+/g, "") === "") return true; // Unix root /
  }

  const segSlice = isWinDrive ? trimmed.slice(2) : trimmed;
  for (const seg of segSlice.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return true;
    if (seg.endsWith(".") || seg.endsWith(" ")) return true;
    const stripped = seg.replace(/[. ]+$/, "");
    const stem = stripped.split(".")[0] ?? stripped;
    if (WINDOWS_RESERVED_DEVICE_NAMES.has(stem.toUpperCase())) return true;
  }

  return false;
}

/**
 * Unwraps POSIX (`\`), Windows CMD (`^`), and PowerShell (`` ` ``) line continuations.
 */
function unwrapLineContinuations(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "\\" || ch === "^" || ch === "`") {
      let j = i + 1;
      while (j < normalized.length && (normalized[j] === " " || normalized[j] === "\t")) {
        j += 1;
      }
      if (j < normalized.length && normalized[j] === "\n") {
        out += " ";
        i = j + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripShellPromptPrefix(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith("$ ")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("# ")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("> ")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("PS ")) {
    const idx = trimmed.indexOf("> ");
    if (idx !== -1) return trimmed.slice(idx + 2).trim();
  }
  return trimmed;
}

function selectCommandLine(unwrapped: string): string {
  const lines = unwrapped
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length <= 1) {
    return stripShellPromptPrefix(lines[0] ?? "");
  }
  const startIdx = lines.findIndex(
    (l) => l.includes("--hub") || l.includes("agent-server") || l.includes("hydra-agent")
  );
  if (startIdx !== -1) {
    const collected = [stripShellPromptPrefix(lines[startIdx])];
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      const next = stripShellPromptPrefix(lines[i]);
      if (next.startsWith("--")) {
        collected.push(next);
      } else {
        break;
      }
    }
    return collected.join(" ");
  }
  return lines.map(stripShellPromptPrefix).join(" ");
}

interface ParsedToken {
  value: string;
  wasQuoted: boolean;
}

/**
 * Pure zero-shell state-machine tokenizer.
 * Preserves unquoted Windows paths (`C:\Users\alice\code`) while handling single/double quotes
 * and rejecting unquoted shell chaining operators (`;`, `|`, `&`, `$(`, `` ` ``).
 */
function tokenizeCommand(input: string): { tokens: ParsedToken[]; error?: string } {
  const tokens: ParsedToken[] = [];
  let cur = "";
  let inToken = false;
  let curQuoted = false;
  let quote: "'" | '"' | null = null;

  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      i += 1;
    } else if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i += 1;
      } else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        cur += input[i + 1];
        i += 2;
      } else {
        cur += ch;
        i += 1;
      }
    } else {
      if (/\s/.test(ch)) {
        if (inToken) {
          tokens.push({ value: cur, wasQuoted: curQuoted });
          cur = "";
          inToken = false;
          curQuoted = false;
        }
        i += 1;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        curQuoted = true;
        i += 1;
      } else if (
        ch === "\\" &&
        i + 1 < input.length &&
        (/\s/.test(input[i + 1]) || input[i + 1] === "'" || input[i + 1] === '"')
      ) {
        inToken = true;
        cur += input[i + 1];
        i += 2;
      } else if (
        ch === ";" ||
        ch === "|" ||
        ch === "&" ||
        ch === "`" ||
        (ch === "$" && i + 1 < input.length && input[i + 1] === "(")
      ) {
        return {
          tokens: [],
          error: `Refusing pasted text containing unquoted shell operator '${ch}'.`,
        };
      } else {
        inToken = true;
        cur += ch;
        i += 1;
      }
    }
  }

  if (quote !== null) {
    return { tokens: [], error: `Unclosed ${quote} quote in pasted command.` };
  }
  if (inToken) {
    tokens.push({ value: cur, wasQuoted: curQuoted });
  }
  return { tokens };
}

function isKnownBinaryToken(tok: string): boolean {
  const normalized = tok.trim().replace(/\\/g, "/");
  const base = (normalized.split("/").pop() ?? normalized).toLowerCase();
  return KNOWN_BINARY_NAMES.has(base);
}

function normalizeAndValidateHubUrl(
  raw: string
): { origin: string; isNonTailscaleWarning: boolean; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { origin: "", isNonTailscaleWarning: false, error: "Hub URL is empty." };
  if (hasAnyControlChar(trimmed)) {
    return { origin: "", isNonTailscaleWarning: false, error: "Hub URL contains control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { origin: "", isNonTailscaleWarning: false, error: `Invalid Hub URL '${trimmed}'.` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      origin: "",
      isNonTailscaleWarning: false,
      error: `Hub URL scheme '${parsed.protocol}' is not allowed (use https:// or local loopback http://).`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      origin: "",
      isNonTailscaleWarning: false,
      error: "Hub URL must not contain embedded credentials.",
    };
  }
  const host = parsed.hostname.replace(/\.$/, "").toLowerCase();
  if (!host || host.startsWith("-")) {
    return { origin: "", isNonTailscaleWarning: false, error: "Hub URL has an invalid host." };
  }
  if (parsed.protocol === "http:" && !isLoopbackHostname(host)) {
    return {
      origin: "",
      isNonTailscaleWarning: false,
      error:
        "Non-HTTPS remote Hub URLs are blocked; use https:// (Tailscale HTTPS) or local loopback http://.",
    };
  }
  const defaultPort = parsed.protocol === "https:" ? "443" : "80";
  const portPart = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const origin = `${parsed.protocol}//${formattedHost}${portPart}`;
  const isNonTailscaleWarning =
    parsed.protocol === "https:" && !isLoopbackHostname(host) && !isTailscaleMagicDnsHost(host);
  return { origin, isNonTailscaleWarning };
}

function validateProxyUrlSyntax(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasAnyControlChar(trimmed)) return "Invalid proxy URL.";
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
      return `Unsupported proxy scheme '${parsed.protocol}'.`;
    }
    if (!parsed.hostname) return "Proxy URL must include a host.";
    if (parsed.search || parsed.hash) return "Proxy URL must not contain query or fragment.";
    return null;
  } catch {
    return "Invalid proxy URL syntax.";
  }
}

function emptyResult(raw: string, errors: string[] = []): ParsedEnrollInput {
  return {
    recognized: false,
    hubUrl: "",
    isNonTailscaleWarning: false,
    ownerPubkey: "",
    pairingToken: "",
    tokenPreview: "",
    sanitizedText: raw,
    machineName: "",
    allowedRoots: [],
    hubTransport: "",
    hubProxy: "",
    tailscaleSocket: "",
    missingFields: [],
    errors,
    warnings: [],
  };
}

/**
 * Parses a pasted Hydra Hub enrollment command (pure data parser, zero shell execution).
 * Immediately computes `sanitizedText` with any raw `--token` redacted to prevent shoulder-surfing.
 */
export function parseEnrollCommand(raw: string): ParsedEnrollInput {
  if (raw.length > MAX_ENROLL_PASTE_CHARS) {
    return emptyResult("", [
      `Pasted command exceeds ${MAX_ENROLL_PASTE_CHARS} character safety limit.`,
    ]);
  }
  if (hasForbiddenControlChars(raw)) {
    return emptyResult("", ["Pasted command contains forbidden control characters."]);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return emptyResult("");
  }

  const unwrapped = unwrapLineContinuations(trimmed);
  const candidateLine = selectCommandLine(unwrapped);
  const { tokens, error: tokErr } = tokenizeCommand(candidateLine);
  if (tokErr) {
    return emptyResult(trimmed, [tokErr]);
  }
  if (tokens.length === 0) {
    return emptyResult(trimmed, ["No enrollment parameters found in pasted text."]);
  }

  let idx = 0;
  let sawPrefix = false;
  if (isKnownBinaryToken(tokens[idx].value)) {
    sawPrefix = true;
    idx += 1;
    if (
      idx < tokens.length &&
      !tokens[idx].wasQuoted &&
      (tokens[idx].value === "enroll" || tokens[idx].value === "setup")
    ) {
      idx += 1;
    }
  } else if (!tokens[idx].wasQuoted && tokens[idx].value === "enroll") {
    sawPrefix = true;
    idx += 1;
  }

  let hubRaw = "";
  let ownerFpRaw = "";
  let tokenRaw = "";
  let machineName = "";
  const allowedRoots: string[] = [];
  let hubTransport = "";
  let hubProxy = "";
  let tailscaleSocket = "";
  const errors: string[] = [];
  const warnings: string[] = [];
  let flagCount = 0;

  const takeValue = (inline: string | null, flag: string): string | null => {
    if (inline !== null) {
      idx += 1;
      return inline;
    }
    if (idx + 1 < tokens.length) {
      const val = tokens[idx + 1].value;
      idx += 2;
      return val;
    }
    errors.push(`Flag ${flag} is missing its value.`);
    idx += 1;
    return null;
  };

  while (idx < tokens.length) {
    const tok = tokens[idx].value;
    if (!tok.startsWith("--")) {
      errors.push(`Unexpected argument '${tok}' in enrollment command.`);
      idx += 1;
      continue;
    }
    const eqIdx = tok.indexOf("=");
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : null;

    if (flagName === "--rootless") {
      if (inlineVal !== null) {
        errors.push("--rootless does not accept a value.");
      }
      flagCount += 1;
      idx += 1;
      continue;
    }

    switch (flagName) {
      case "--hub": {
        const val = takeValue(inlineVal, "--hub");
        if (val !== null) {
          hubRaw = val;
          flagCount += 1;
        }
        break;
      }
      case "--owner-pubkey": {
        const val = takeValue(inlineVal, "--owner-pubkey");
        if (val !== null) {
          ownerFpRaw = val;
          flagCount += 1;
        }
        break;
      }
      case "--token": {
        const val = takeValue(inlineVal, "--token");
        if (val !== null) {
          tokenRaw = val;
          flagCount += 1;
        }
        break;
      }
      case "--name": {
        const val = takeValue(inlineVal, "--name");
        if (val !== null) {
          const clean = val.trim();
          if (!clean || clean.startsWith("-") || hasAnyControlChar(clean)) {
            errors.push("Invalid --name value.");
          } else {
            machineName = clean;
          }
          flagCount += 1;
        }
        break;
      }
      case "--allowed-roots": {
        const val = takeValue(inlineVal, "--allowed-roots");
        if (val !== null) {
          for (const part of val.split(",")) {
            const clean = part.trim();
            if (!clean) continue;
            if (isForbiddenWorkspaceRoot(clean)) {
              errors.push(`Blocked unsafe workspace root '${clean}'.`);
            } else if (!allowedRoots.includes(clean)) {
              allowedRoots.push(clean);
            }
          }
          flagCount += 1;
        }
        break;
      }
      case "--hub-transport": {
        const val = takeValue(inlineVal, "--hub-transport");
        if (val !== null) {
          const norm = val.trim().toLowerCase();
          if (!ALLOWED_HUB_TRANSPORTS.has(norm)) {
            errors.push(`Unsupported --hub-transport '${val}'.`);
          } else {
            hubTransport = norm;
          }
          flagCount += 1;
        }
        break;
      }
      case "--hub-proxy": {
        const val = takeValue(inlineVal, "--hub-proxy");
        if (val !== null) {
          const proxyErr = validateProxyUrlSyntax(val);
          if (proxyErr) {
            errors.push(proxyErr);
          } else {
            hubProxy = val.trim();
          }
          flagCount += 1;
        }
        break;
      }
      case "--tailscale-socket": {
        const val = takeValue(inlineVal, "--tailscale-socket");
        if (val !== null) {
          const clean = val.trim();
          if (!clean || clean.startsWith("-") || hasAnyControlChar(clean)) {
            errors.push("Invalid --tailscale-socket value.");
          } else {
            tailscaleSocket = clean;
          }
          flagCount += 1;
        }
        break;
      }
      case "--token-file": {
        const val = takeValue(inlineVal, "--token-file");
        if (val !== null && val.trim() !== "-") {
          warnings.push("Ignored --token-file path; paste the pairing token directly into the app.");
        }
        flagCount += 1;
        break;
      }
      case "--role": {
        const val = takeValue(inlineVal, "--role");
        if (val !== null && val.trim() !== "worker") {
          errors.push(`Unsupported --role '${val}' (expected worker).`);
        }
        flagCount += 1;
        break;
      }
      case "--config-dir":
      case "--tailscale-bin": {
        takeValue(inlineVal, flagName);
        warnings.push(`Ignored ${flagName} for security; managed automatically by Hydra.`);
        break;
      }
      default: {
        errors.push(`Unsupported flag '${flagName}' in enrollment command.`);
        idx += 1;
        break;
      }
    }
  }

  if (!sawPrefix && flagCount === 0) {
    return emptyResult(trimmed, [
      "Unrecognized enrollment command. Copy the full command from Hydra Hub's Enroll New Machine dialog.",
    ]);
  }

  const missingFields: EnrollMissingField[] = [];
  let hubUrl = "";
  let isNonTailscaleWarning = false;
  if (!hubRaw.trim()) {
    missingFields.push("hub_url");
  } else {
    const validated = normalizeAndValidateHubUrl(hubRaw);
    if (validated.error) {
      errors.push(validated.error);
    } else {
      hubUrl = validated.origin;
      isNonTailscaleWarning = validated.isNonTailscaleWarning;
    }
  }

  let ownerPubkey = "";
  if (!ownerFpRaw.trim()) {
    missingFields.push("owner_pubkey");
  } else {
    const cleanFp = ownerFpRaw.trim();
    if (cleanFp.startsWith("-") || hasAnyControlChar(cleanFp)) {
      errors.push("Invalid --owner-pubkey fingerprint.");
    } else {
      ownerPubkey = cleanFp;
    }
  }

  let pairingToken = "";
  let tokenPreview = "";
  let sanitizedText = trimmed;
  if (!tokenRaw.trim()) {
    missingFields.push("pairing_token");
  } else {
    const cleanTok = tokenRaw.trim();
    if (cleanTok.startsWith("-") || hasAnyControlChar(cleanTok)) {
      errors.push("Invalid --token value.");
    } else {
      pairingToken = cleanTok;
      tokenPreview = redactPairingToken(cleanTok);
      sanitizedText = trimmed.split(cleanTok).join(tokenPreview);
    }
  }

  return {
    recognized: flagCount > 0,
    hubUrl,
    isNonTailscaleWarning,
    ownerPubkey,
    pairingToken,
    tokenPreview,
    sanitizedText,
    machineName,
    allowedRoots,
    hubTransport,
    hubProxy,
    tailscaleSocket,
    missingFields,
    errors,
    warnings,
  };
}
