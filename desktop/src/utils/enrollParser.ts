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
    if (
      code === 0 ||
      code === 0x7f ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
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
 * Defense-in-depth redaction applied on EVERY path (including parse/tokenize errors and duplicate
 * `--token` pastes) so plaintext pairing tokens and proxy credentials NEVER linger in `<textarea>` DOM.
 */
export function redactSecretsInText(raw: string, explicitTokens: string[] = []): string {
  let out = raw;
  for (const tok of explicitTokens) {
    const clean = tok.trim();
    if (clean) {
      out = out.split(clean).join(redactPairingToken(clean));
    }
  }
  // Mask any actrl_pair_* / hydra_pair_* literals even if tokenization aborted early.
  out = out.replace(
    /\b(actrl_pair_|hydra_pair_)([^\s'"`;&|<>]+)/g,
    (_m, prefix: string, body: string) =>
      body === "••••••••" ? `${prefix}${body}` : `${prefix}••••••••`
  );
  // Mask any `--token <val>` or `--token=<val>` occurrences (single, double, or unquoted).
  out = out.replace(
    /((?:^|\s)--token)(?:=|\s+)('([^']*)'|"([^"]*)"|([^\s'"`;&|<>]+))/g,
    (match, prefix: string, fullVal: string, sq?: string, dq?: string, uq?: string) => {
      if (uq && uq.startsWith("--")) return match;
      const sep = match.slice(prefix.length).startsWith("=") ? "=" : " ";
      if (sq !== undefined) return `${prefix}${sep}'${redactPairingToken(sq)}'`;
      if (dq !== undefined) return `${prefix}${sep}"${redactPairingToken(dq)}"`;
      return `${prefix}${sep}${redactPairingToken(uq ?? fullVal)}`;
    }
  );
  // Mask any embedded userinfo credentials inside http(s)/socks5(h) URLs.
  out = out.replace(
    /\b((?:https?|socks5h?):\/\/)([^\s'"`;&|<>@]+)@/gi,
    (_m, scheme: string) => `${scheme}***:***@`
  );
  return out;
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
 * Cross-platform workspace root guard mirroring Rust `validate_allowed_root_syntax_for_platform` (`[W-FS-1]`).
 * Blocks Unix `/`, `/./`, Windows drive roots `C:\` / `C:` / `C:\.\`, drive-relative `C:foo`,
 * driveless `/foo` on Windows, UNC `\\host\share` / `//host/share`, extended/device namespaces
 * (`\\?\`, `\\.\`, `\??\`, `/??/`), NTFS ADS (`:`), Windows reserved device names (incl. `CON .txt`),
 * `.` / `..`, and trailing dot/space.
 */
export function isForbiddenWorkspaceRoot(raw: string, platform?: string): boolean {
  if (hasAnyControlChar(raw)) return true;
  if (raw.endsWith(" ") || raw.endsWith(".")) return true;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-")) return true;

  // Reject UNC, extended-length, and device namespace paths before any FS call.
  if (
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\??\\") ||
    trimmed.startsWith("/??/")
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
    if (trimmed.includes(":")) return true; // non-drive ADS / colon
    if (trimmed.startsWith("\\")) return true; // root-relative \foo
    if (platform === "windows") return true; // Windows requires explicit drive letter X:\...
    if (!trimmed.startsWith("/")) return true; // relative path
    if (trimmed.replace(/\/+/g, "") === "") return true; // Unix root /
  }

  const segSlice = isWinDrive ? trimmed.slice(2) : trimmed;
  let effectiveSegments = 0;
  for (const seg of segSlice.split(/[\\/]/)) {
    if (!seg) continue;
    if (seg === "." || seg === "..") return true;
    if (seg.endsWith(".") || seg.endsWith(" ")) return true;
    const stripped = seg.replace(/[. ]+$/, "");
    const stem = (stripped.split(".")[0] ?? stripped).replace(/[. ]+$/, "");
    if (stem && WINDOWS_RESERVED_DEVICE_NAMES.has(stem.toUpperCase())) return true;
    effectiveSegments += 1;
  }

  return effectiveSegments === 0;
}

/**
 * Validates a Linux rootless `tailscale_socket` path cleanly (`[MF-3]`).
 */
export function isValidTailscaleSocketPath(raw: string): boolean {
  if (hasAnyControlChar(raw)) return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/??/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.replace(/\/+/g, "") === ""
  ) {
    return false;
  }
  for (const seg of trimmed.split("/")) {
    if (seg === "." || seg === "..") return false;
  }
  return true;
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

function isKnownReadonlyHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  const lower = trimmed.toLowerCase();
  return lower.startsWith("owner key fingerprint:") || trimmed.startsWith("Owner 公钥指纹");
}

function stripShellPromptPrefix(line: string): string {
  const trimmed = line.trim();
  if (trimmed.startsWith("$ ")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("> ")) return trimmed.slice(2).trim();
  if (trimmed.startsWith("PS ")) {
    const idx = trimmed.indexOf("> ");
    if (idx !== -1) return trimmed.slice(idx + 2).trim();
  }
  return trimmed;
}

/**
 * Selects the enrollment command from unwrapped lines while NEVER silently discarding trailing
 * non-flag lines (`[MF-4]`).
 */
function selectCommandLine(unwrapped: string): { line: string; error?: string } {
  const lines = unwrapped
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return { line: "" };

  let startIdx = 0;
  while (startIdx < lines.length && isKnownReadonlyHeaderLine(lines[startIdx])) {
    startIdx += 1;
  }
  if (startIdx >= lines.length) {
    return { line: "", error: "No enrollment command found after header line." };
  }

  const collected = [stripShellPromptPrefix(lines[startIdx])];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const next = stripShellPromptPrefix(lines[i]);
    if (next.startsWith("--")) {
      collected.push(next);
    } else {
      return {
        line: "",
        error: "Refusing pasted text with unexpected trailing line after enrollment command.",
      };
    }
  }
  return { line: collected.join(" ") };
}

interface ParsedToken {
  value: string;
  wasQuoted: boolean;
}

/**
 * Pure zero-shell state-machine tokenizer.
 * Preserves unquoted Windows paths (`C:\Users\alice\code`) while handling single/double quotes
 * and rejecting unquoted shell operators (`;`, `|`, `&`, `<`, `>`, `` ` ``, `$(`).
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
      } else if (
        ch === "\\" &&
        i + 1 < input.length &&
        (input[i + 1] === '"' || input[i + 1] === "\\")
      ) {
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
        ch === "<" ||
        ch === ">" ||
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
    return {
      origin: "",
      isNonTailscaleWarning: false,
      error: "Hub URL contains control characters.",
    };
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

function validateEnrollProxyUrlSyntax(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasAnyControlChar(trimmed)) return "Invalid proxy URL.";
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
      return `Unsupported proxy scheme '${parsed.protocol}'.`;
    }
    if (!parsed.hostname) return "Proxy URL must include a host.";
    if (parsed.username || parsed.password) {
      return "hub_proxy must not contain embedded credentials in enrollment commands.";
    }
    if (parsed.search || parsed.hash) return "Proxy URL must not contain query or fragment.";
    return null;
  } catch {
    return "Invalid proxy URL syntax.";
  }
}

function emptyResult(raw: string, errors: string[] = [], explicitTokens: string[] = []): ParsedEnrollInput {
  return {
    recognized: false,
    hubUrl: "",
    isNonTailscaleWarning: false,
    ownerPubkey: "",
    pairingToken: "",
    tokenPreview: "",
    sanitizedText: redactSecretsInText(raw, explicitTokens),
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
 * Always redacts all pairing tokens and proxy credentials in `sanitizedText`, including on errors.
 */
export function parseEnrollCommand(raw: string, platform?: string): ParsedEnrollInput {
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
  const { line: candidateLine, error: lineErr } = selectCommandLine(unwrapped);
  if (lineErr) {
    return emptyResult(trimmed, [lineErr]);
  }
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
  const seenTokens: string[] = [];
  let machineName = "";
  const allowedRoots: string[] = [];
  let hubTransportRaw = "";
  let hubProxyRaw = "";
  let tailscaleSocketRaw = "";
  const errors: string[] = [];
  const warnings: string[] = [];
  let flagCount = 0;

  const takeValue = (inline: string | null, flag: string): string | null => {
    if (inline !== null) {
      idx += 1;
      return inline;
    }
    if (idx + 1 < tokens.length) {
      const next = tokens[idx + 1];
      if (!next.wasQuoted && next.value.startsWith("--")) {
        errors.push(`Flag ${flag} is missing its value.`);
        idx += 1;
        return null;
      }
      idx += 2;
      return next.value;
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
          if (seenTokens.length > 0) {
            errors.push("Duplicate --token flag in enrollment command.");
          }
          seenTokens.push(val);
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
            if (!part.trim()) continue;
            if (isForbiddenWorkspaceRoot(part, platform)) {
              errors.push(`Blocked unsafe workspace root '${part}'.`);
            } else {
              const clean = part.trim();
              if (!allowedRoots.includes(clean)) {
                allowedRoots.push(clean);
              }
            }
          }
          flagCount += 1;
        }
        break;
      }
      case "--hub-transport": {
        const val = takeValue(inlineVal, "--hub-transport");
        if (val !== null) {
          hubTransportRaw = val;
          flagCount += 1;
        }
        break;
      }
      case "--hub-proxy": {
        const val = takeValue(inlineVal, "--hub-proxy");
        if (val !== null) {
          hubProxyRaw = val;
          flagCount += 1;
        }
        break;
      }
      case "--tailscale-socket": {
        const val = takeValue(inlineVal, "--tailscale-socket");
        if (val !== null) {
          tailscaleSocketRaw = val;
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
    return emptyResult(
      trimmed,
      [
        "Unrecognized enrollment command. Copy the full command from Hydra Hub's Enroll New Machine dialog.",
      ],
      seenTokens
    );
  }

  // Enforce transport mode-to-field binding and OS platform constraints ([MF-3]).
  let hubTransport = "";
  if (hubTransportRaw.trim()) {
    const norm = hubTransportRaw.trim().toLowerCase();
    if (!ALLOWED_HUB_TRANSPORTS.has(norm)) {
      errors.push(`Unsupported --hub-transport '${hubTransportRaw}'.`);
    } else if (norm === "tailscale_uds" && platform && platform !== "linux") {
      errors.push("tailscale_uds transport is only supported on rootless Linux.");
    } else {
      hubTransport = norm;
    }
  }

  let hubProxy = "";
  if (hubProxyRaw.trim()) {
    if (hubTransport !== "proxy") {
      errors.push("--hub-proxy is only permitted when --hub-transport is set to 'proxy'.");
    } else {
      const proxyErr = validateEnrollProxyUrlSyntax(hubProxyRaw);
      if (proxyErr) {
        errors.push(proxyErr);
      } else {
        hubProxy = hubProxyRaw.trim();
      }
    }
  }

  let tailscaleSocket = "";
  if (tailscaleSocketRaw.trim()) {
    if ((platform && platform !== "linux") || hubTransport !== "tailscale_uds") {
      errors.push(
        "--tailscale-socket is only permitted on Linux when --hub-transport is set to 'tailscale_uds'."
      );
    } else if (!isValidTailscaleSocketPath(tailscaleSocketRaw)) {
      errors.push("Invalid --tailscale-socket path (must be a clean Unix absolute path).");
    } else {
      tailscaleSocket = tailscaleSocketRaw.trim();
    }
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
  if (seenTokens.length === 0 || !seenTokens[0].trim()) {
    missingFields.push("pairing_token");
  } else if (seenTokens.length === 1) {
    const cleanTok = seenTokens[0].trim();
    if (cleanTok.startsWith("-") || hasAnyControlChar(cleanTok)) {
      errors.push("Invalid --token value.");
    } else {
      pairingToken = cleanTok;
      tokenPreview = redactPairingToken(cleanTok);
    }
  }

  const sanitizedText = redactSecretsInText(trimmed, seenTokens);

  // Atomic fail-closed on errors: never emit partially populated fields or tokens ([MF-2]).
  if (errors.length > 0) {
    return {
      recognized: false,
      hubUrl: "",
      isNonTailscaleWarning: false,
      ownerPubkey: "",
      pairingToken: "",
      tokenPreview: "",
      sanitizedText,
      machineName: "",
      allowedRoots: [],
      hubTransport: "",
      hubProxy: "",
      tailscaleSocket: "",
      missingFields: [],
      errors,
      warnings,
    };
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
