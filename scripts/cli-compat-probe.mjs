#!/usr/bin/env node
/**
 * Upstream CLI Protocol Compatibility Sentinel (zero third-party dependencies).
 *
 * Performs 3-stage keyless checks against public coding agent CLIs:
 *   1) Official registry latest version & unverified major-bump detection
 *   2) Isolated `--help` critical flag contract verification
 *   3) Isolated keyless stdio protocol handshake / flag-acceptance probe
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ALLOWED_REGISTRY_HOSTS = Object.freeze(
  new Set(["registry.npmjs.org", "pypi.org"]),
);
export const LOOPBACK_HOSTS = Object.freeze(
  new Set(["127.0.0.1", "localhost", "::1", "[::1]"]),
);
export const MAX_REGISTRY_BODY_BYTES = 1024 * 1024; // 1 MiB hard cap
export const MAX_REDIRECTS = 3;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_CLAUDE_GRACE_MS = 1_500;
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_EXCERPT_CHARS = 500;

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const SEMVER_RE = /(?:^|[^0-9A-Za-z._-])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?(?![0-9A-Za-z])/;
const CLAUDE_OPTION_ERROR_RE =
  /(?:unknown option|unrecognized (?:option|argument|flag)|invalid option|unexpected argument|error:\s*unknown|too many arguments|option\s+['"`]?--?[a-z0-9-]+['"`]?\s+(?:argument missing|invalid))/i;

const SENSITIVE_ENV_KEY_RE =
  /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|CREDENTIAL|PRIVATE_KEY|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|PYPI_TOKEN|BEARER)/i;

const REDACT_SECRET_RES = [
  /(https?:\/\/|socks5h?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi,
  /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g,
  /\b(npm_[A-Za-z0-9]{16,})\b/g,
  /\b(pypi-[A-Za-z0-9_-]{16,})\b/g,
];

/**
 * Extract the first semantic version from a raw version string.
 */
export function extractSemver(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleaned) return null;
  const m = SEMVER_RE.exec(cleaned);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = m[4] || "";
  const build = m[5] || "";
  const normalized = `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}`;
  return { major, minor, patch, prerelease, build, normalized };
}

function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (!a) return 1; // release > prerelease
  if (!b) return -1;
  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const diff = Number.parseInt(ap, 10) - Number.parseInt(bp, 10);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compare two semver strings or parsed semver objects.
 * Returns -1, 0, 1, or null if either side is not valid semver.
 */
export function compareSemver(a, b) {
  const pa = typeof a === "string" ? extractSemver(a) : a;
  const pb = typeof b === "string" ? extractSemver(b) : b;
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/**
 * Classify version change from baseline -> latest.
 * Returns "major" | "minor" | "patch" | "none" | "unknown".
 */
export function classifyBump(baselineRaw, latestRaw) {
  const base = extractSemver(baselineRaw);
  const latest = extractSemver(latestRaw);
  if (!base || !latest) return "unknown";
  const cmp = compareSemver(latest, base);
  if (cmp === null) return "unknown";
  if (cmp <= 0) return "none";
  if (latest.major > base.major) return "major";
  if (latest.minor > base.minor) return "minor";
  return "patch";
}

/**
 * Validate a registry URL against the hardcoded official host allowlist
 * (or loopback-only when an explicit local test override is enabled).
 */
export function validateRegistryUrl(urlStr, { allowLoopback = false } = {}) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Invalid registry URL: ${urlStr}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Registry URL must not contain embedded credentials");
  }
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_REGISTRY_HOSTS.has(host)) {
    if (parsed.protocol !== "https:") {
      throw new Error(`Official registry URL must use https: ${parsed.protocol}`);
    }
    return parsed;
  }
  if (allowLoopback && LOOPBACK_HOSTS.has(host)) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported loopback protocol: ${parsed.protocol}`);
    }
    return parsed;
  }
  throw new Error(`Disallowed registry host "${host}" (allowed: registry.npmjs.org, pypi.org)`);
}

/**
 * Build the official (or loopback test override) registry endpoint URL for a package.
 */
export function buildRegistryUrl(registry, pkgName, registryOverride = "") {
  if (typeof pkgName !== "string" || !pkgName.trim() || /[\s\r\n\x00]/.test(pkgName)) {
    throw new Error(`Invalid package name: ${JSON.stringify(pkgName)}`);
  }
  const encodedPkg = encodeURIComponent(pkgName.trim());
  const allowLoopback = Boolean(registryOverride);
  let target;
  if (registryOverride) {
    const base = validateRegistryUrl(registryOverride, { allowLoopback: true });
    const baseStr = base.toString().replace(/\/+$/, "");
    if (registry === "npm") {
      target = `${baseStr}/npm/${encodedPkg}/latest`;
    } else if (registry === "pypi") {
      target = `${baseStr}/pypi/${encodedPkg}/json`;
    } else {
      throw new Error(`Unsupported registry type: ${registry}`);
    }
  } else if (registry === "npm") {
    target = `https://registry.npmjs.org/${encodedPkg}/latest`;
  } else if (registry === "pypi") {
    target = `https://pypi.org/pypi/${encodedPkg}/json`;
  } else {
    throw new Error(`Unsupported registry type: ${registry}`);
  }
  return validateRegistryUrl(target, { allowLoopback }).toString();
}

/**
 * Fetch latest version from official npm or PyPI registry with strict host allowlist,
 * redirect validation, 1 MiB response body cap, and hard timeout.
 */
export async function fetchRegistryLatestVersion(
  registry,
  pkgName,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_REGISTRY_BODY_BYTES,
    registryOverride = "",
    fetchImpl = fetch,
  } = {},
) {
  const allowLoopback = Boolean(registryOverride);
  let currentUrl = buildRegistryUrl(registry, pkgName, registryOverride);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    validateRegistryUrl(currentUrl, { allowLoopback });
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "user-agent": "hydra-cli-compat-sentinel/1.0",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) {
        throw new Error(`Registry redirect ${res.status} missing Location header`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Too many registry redirects (>${MAX_REDIRECTS})`);
      }
      const nextUrl = new URL(loc, currentUrl).toString();
      validateRegistryUrl(nextUrl, { allowLoopback });
      currentUrl = nextUrl;
      continue;
    }

    if (!res.ok) {
      throw new Error(`Registry HTTP ${res.status} for ${pkgName}`);
    }

    const contentLengthHeader = res.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        throw new Error(`Registry response exceeds ${maxBytes} byte limit (${declared} bytes)`);
      }
    }

    const bodyText = await readLimitedResponseText(res, maxBytes);
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      throw new Error(`Invalid JSON from registry: ${err.message}`);
    }

    const rawVersion =
      registry === "npm"
        ? parsed?.version
        : registry === "pypi"
          ? parsed?.info?.version
          : null;
    if (typeof rawVersion !== "string" || !rawVersion.trim()) {
      throw new Error(`Registry JSON missing version field for ${pkgName}`);
    }
    const sem = extractSemver(rawVersion);
    return {
      url: currentUrl,
      raw_version: rawVersion.trim(),
      version: sem ? sem.normalized : rawVersion.trim(),
    };
  }
  throw new Error("Exhausted registry redirects");
}

async function readLimitedResponseText(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Registry response exceeds ${maxBytes} byte limit`);
    }
    return buf.toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("response_size_limit_exceeded").catch(() => {});
        throw new Error(`Registry response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Strip ANSI codes, redact local paths and any credential-like strings.
 */
export function sanitizeText(input, extraPaths = []) {
  if (typeof input !== "string" || !input) return "";
  let out = input.replace(ANSI_ESCAPE_RE, "");

  const pathReplacements = [];
  for (const p of extraPaths) {
    if (typeof p === "string" && p.length > 2) {
      pathReplacements.push([p, "<isolated-dir>"]);
    }
  }
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp && runnerTemp.length > 2) {
    pathReplacements.push([runnerTemp, "<runner-temp>"]);
  }
  const home = homedir();
  if (home && home.length > 2) {
    pathReplacements.push([home, "<home>"]);
  }
  // Replace longest paths first to avoid partial prefix leaks.
  pathReplacements.sort((a, b) => b[0].length - a[0].length);
  for (const [needle, replacement] of pathReplacements) {
    out = out.split(needle).join(replacement);
  }

  for (const re of REDACT_SECRET_RES) {
    out = out.replace(re, (match, g1) => {
      if (re === REDACT_SECRET_RES[0]) {
        return `${g1}***:***@`;
      }
      return "<redacted-secret>";
    });
  }
  return out;
}

function truncateExcerpt(text, maxChars = MAX_EXCERPT_CHARS) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}… [truncated]`;
}

/**
 * Build a minimal, keyless, isolated environment for child CLI processes.
 */
export function buildIsolatedEnv(isolatedHome, extraBinDir = "") {
  const env = {};
  const passthroughKeys = [
    "PATH",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "LANG",
    "LC_ALL",
    "TZ",
  ];
  for (const key of passthroughKeys) {
    if (process.env[key] && !SENSITIVE_ENV_KEY_RE.test(key)) {
      env[key] = process.env[key];
    }
  }
  if (extraBinDir) {
    const sep = process.platform === "win32" ? ";" : ":";
    env.PATH = env.PATH ? `${extraBinDir}${sep}${env.PATH}` : extraBinDir;
  }

  const tmpDir = path.join(isolatedHome, "tmp");
  const configDir = path.join(isolatedHome, ".config");
  const dataDir = path.join(isolatedHome, ".local", "share");
  const stateDir = path.join(isolatedHome, ".local", "state");
  const cacheDir = path.join(isolatedHome, ".cache");
  const codexHome = path.join(isolatedHome, ".codex");
  const opencodeData = path.join(dataDir, "opencode");
  const claudeConfigDir = path.join(isolatedHome, ".claude");
  for (const dir of [
    tmpDir,
    configDir,
    dataDir,
    stateDir,
    cacheDir,
    codexHome,
    opencodeData,
    claudeConfigDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  env.HOME = isolatedHome;
  env.USERPROFILE = isolatedHome;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.XDG_CONFIG_HOME = configDir;
  env.XDG_DATA_HOME = dataDir;
  env.XDG_STATE_HOME = stateDir;
  env.XDG_CACHE_HOME = cacheDir;
  env.CODEX_HOME = codexHome;
  env.OPENCODE_DATA = opencodeData;
  env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  env.TERM = "dumb";
  env.NO_COLOR = "1";
  env.CI = "1";
  env.HYDRA_NO_SERVICE_CTL = "1";
  return env;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  const useGroup = process.platform !== "win32";
  try {
    process.kill(useGroup ? -pid : pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(useGroup ? -pid : pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 400);
  forceTimer.unref();
}

function appendBounded(bufObj, chunk, limit = MAX_CAPTURE_BYTES) {
  if (bufObj.length >= limit) return;
  const text = chunk.toString("utf8");
  const remaining = limit - bufObj.length;
  bufObj.text += text.length <= remaining ? text : text.slice(0, remaining);
  bufObj.length += Math.min(text.length, remaining);
}

/**
 * Run a one-shot command with isolated HOME, timeout, and process-tree cleanup.
 */
export function runIsolatedCommand(bin, args, { env, cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdoutBuf = { text: "", length: 0 };
    const stderrBuf = { text: "", length: 0 };
    let timedOut = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...result,
        duration_ms: Date.now() - startedAt,
        stdout: stdoutBuf.text,
        stderr: stderrBuf.text,
      });
    };

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, exit_code: null, signal: null, timed_out: false, error: err.message });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (c) => appendBounded(stdoutBuf, c));
    child.stderr?.on("data", (c) => appendBounded(stderrBuf, c));
    child.on("error", (err) => {
      finish({ ok: false, exit_code: null, signal: null, timed_out: timedOut, error: err.message });
    });
    child.on("close", (code, signal) => {
      finish({
        ok: !timedOut && code === 0,
        exit_code: code,
        signal,
        timed_out: timedOut,
        error: timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : code === 0
            ? null
            : `Exited with code ${code}${signal ? ` (signal ${signal})` : ""}`,
      });
    });
  });
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Verify a required flag or subcommand token appears as a whole token in `--help` text.
 */
export function hasRequiredHelpFlag(helpText, token) {
  if (typeof helpText !== "string" || typeof token !== "string" || !token) return false;
  const cleaned = helpText.replace(ANSI_ESCAPE_RE, "");
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`);
  return pattern.test(cleaned);
}

/**
 * Run Stage 2 (`--help` contract check) against a CLI binary.
 */
export async function checkHelpContract(bin, spec, { env, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, isolatedPaths = [] }) {
  const res = await runIsolatedCommand(bin, spec.help_args || ["--help"], { env, cwd, timeoutMs });
  const combined = `${res.stdout}\n${res.stderr}`;
  const required = Array.isArray(spec.required_help_flags) ? spec.required_help_flags : [];
  const missing = required.filter((flag) => !hasRequiredHelpFlag(combined, flag));
  const ok = res.ok && missing.length === 0;
  return {
    ok,
    exit_code: res.exit_code,
    timed_out: res.timed_out,
    duration_ms: res.duration_ms,
    required_flags: required,
    missing_flags: missing,
    error: !res.ok
      ? sanitizeText(res.error || "help command failed", isolatedPaths)
      : missing.length > 0
        ? `Missing required --help flags/subcommands: ${missing.join(", ")}`
        : null,
    output_excerpt: ok ? "" : truncateExcerpt(sanitizeText(combined, isolatedPaths)),
  };
}

/**
 * Run Stage 3 (keyless stdio protocol handshake / startup probe).
 */
export async function runProtocolProbe(
  bin,
  spec,
  {
    env,
    cwd,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    claudeGraceMs = DEFAULT_CLAUDE_GRACE_MS,
    isolatedPaths = [],
  },
) {
  const probeType = spec.probe_type;
  const probeArgs = Array.isArray(spec.probe_args) ? spec.probe_args : [];

  if (probeType === "acp" || probeType === "codex-app-server") {
    return runJsonRpcInitializeProbe(bin, probeArgs, probeType, {
      env,
      cwd,
      timeoutMs,
      isolatedPaths,
    });
  }
  if (probeType === "claude-stream-json") {
    return runClaudeStreamJsonProbe(bin, probeArgs, {
      env,
      cwd,
      timeoutMs,
      claudeGraceMs,
      isolatedPaths,
    });
  }
  return {
    ok: false,
    probe_type: probeType || "unknown",
    duration_ms: 0,
    error: `Unsupported probe_type: ${probeType}`,
  };
}

function runJsonRpcInitializeProbe(bin, args, probeType, { env, cwd, timeoutMs, isolatedPaths }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stderrBuf = { text: "", length: 0 };
    const stdoutTail = { text: "", length: 0 };
    let lineBuffer = "";
    let settled = false;

    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) killProcessTree(child);
      resolve({
        probe_type: probeType,
        duration_ms: Date.now() - startedAt,
        ...result,
      });
    };

    try {
      child = spawn(bin, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: sanitizeText(err.message, isolatedPaths) });
      return;
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        timed_out: true,
        error: `JSON-RPC initialize probe timed out after ${timeoutMs}ms`,
        stderr_excerpt: truncateExcerpt(sanitizeText(stderrBuf.text, isolatedPaths)),
        stdout_excerpt: truncateExcerpt(sanitizeText(stdoutTail.text, isolatedPaths)),
      });
    }, timeoutMs);
    timer.unref();

    const processLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.id !== 1 && msg.id !== "1") return;

      if (msg.error) {
        finish({
          ok: false,
          error: `JSON-RPC initialize returned error: ${sanitizeText(JSON.stringify(msg.error), isolatedPaths)}`,
          stderr_excerpt: truncateExcerpt(sanitizeText(stderrBuf.text, isolatedPaths)),
        });
        return;
      }

      if (!msg.result || typeof msg.result !== "object" || Array.isArray(msg.result)) {
        finish({
          ok: false,
          error: "JSON-RPC initialize response missing object result",
          stdout_excerpt: truncateExcerpt(sanitizeText(trimmed, isolatedPaths)),
        });
        return;
      }

      const resultKeys = Object.keys(msg.result);
      if (probeType === "acp") {
        const hasAcpShape =
          Object.prototype.hasOwnProperty.call(msg.result, "protocolVersion") ||
          Object.prototype.hasOwnProperty.call(msg.result, "agentCapabilities");
        if (!hasAcpShape) {
          finish({
            ok: false,
            error: `ACP initialize result missing protocolVersion/agentCapabilities (got keys: ${resultKeys.join(", ") || "none"})`,
            result_keys: resultKeys,
          });
          return;
        }
      }

      finish({
        ok: true,
        error: null,
        result_keys: resultKeys,
        protocol_version:
          typeof msg.result.protocolVersion === "number" || typeof msg.result.protocolVersion === "string"
            ? msg.result.protocolVersion
            : undefined,
      });
    };

    child.stdout?.on("data", (chunk) => {
      appendBounded(stdoutTail, chunk, 32 * 1024);
      lineBuffer += chunk.toString("utf8");
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || "";
      for (const line of lines) {
        processLine(line);
        if (settled) return;
      }
    });

    child.stderr?.on("data", (chunk) => appendBounded(stderrBuf, chunk, 32 * 1024));

    child.on("error", (err) => {
      finish({ ok: false, error: sanitizeText(err.message, isolatedPaths) });
    });

    child.on("close", (code, signal) => {
      if (lineBuffer.trim()) {
        processLine(lineBuffer);
      }
      if (settled) return;
      finish({
        ok: false,
        exit_code: code,
        signal,
        error: `Process exited before initialize response (code=${code}${signal ? `, signal=${signal}` : ""})`,
        stderr_excerpt: truncateExcerpt(sanitizeText(stderrBuf.text, isolatedPaths)),
        stdout_excerpt: truncateExcerpt(sanitizeText(stdoutTail.text, isolatedPaths)),
      });
    });

    const initFrame =
      probeType === "acp"
        ? {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: 1,
              clientCapabilities: {
                elicitation: { form: {} },
              },
              clientInfo: { name: "hydra-compat-sentinel", version: "1.0.0" },
            },
          }
        : {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "hydra-compat-sentinel", version: "1.0.0" },
              capabilities: { experimentalApi: true },
            },
          };

    child.stdin?.on("error", () => {
      // Handled by close/error event
    });
    child.stdin?.write(`${JSON.stringify(initFrame)}\n`);
  });
}

function runClaudeStreamJsonProbe(bin, args, { env, cwd, timeoutMs, claudeGraceMs, isolatedPaths }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdoutBuf = { text: "", length: 0 };
    const stderrBuf = { text: "", length: 0 };
    let stayedAliveWaitingForStdin = false;
    let settled = false;

    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      if (child) killProcessTree(child);
      resolve({
        probe_type: "claude-stream-json",
        duration_ms: Date.now() - startedAt,
        ...result,
      });
    };

    try {
      child = spawn(bin, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: sanitizeText(err.message, isolatedPaths) });
      return;
    }

    const effectiveGraceMs = Math.min(claudeGraceMs, Math.max(200, timeoutMs - 500));

    const graceTimer = setTimeout(() => {
      if (settled) return;
      const combined = `${stdoutBuf.text}\n${stderrBuf.text}`;
      if (CLAUDE_OPTION_ERROR_RE.test(combined)) {
        finish({
          ok: false,
          error: "CLI rejected stream-json/permission-prompt-tool arguments",
          stderr_excerpt: truncateExcerpt(sanitizeText(combined, isolatedPaths)),
        });
        return;
      }
      stayedAliveWaitingForStdin = true;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    }, effectiveGraceMs);
    graceTimer.unref();

    const hardTimer = setTimeout(() => {
      if (settled) return;
      const combined = `${stdoutBuf.text}\n${stderrBuf.text}`;
      if (stayedAliveWaitingForStdin && !CLAUDE_OPTION_ERROR_RE.test(combined)) {
        finish({
          ok: true,
          error: null,
          detail: "Accepted stream-json and --permission-prompt-tool stdio flags (process waited cleanly on stdin)",
        });
        return;
      }
      finish({
        ok: false,
        timed_out: true,
        error: `Claude stream-json probe timed out after ${timeoutMs}ms`,
        stderr_excerpt: truncateExcerpt(sanitizeText(stderrBuf.text, isolatedPaths)),
      });
    }, timeoutMs);
    hardTimer.unref();

    child.stdout?.on("data", (c) => appendBounded(stdoutBuf, c, 32 * 1024));
    child.stderr?.on("data", (c) => appendBounded(stderrBuf, c, 32 * 1024));
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      finish({ ok: false, error: sanitizeText(err.message, isolatedPaths) });
    });

    child.on("close", (code, signal) => {
      const combined = `${stdoutBuf.text}\n${stderrBuf.text}`;
      if (CLAUDE_OPTION_ERROR_RE.test(combined)) {
        finish({
          ok: false,
          exit_code: code,
          signal,
          error: "CLI rejected stream-json/permission-prompt-tool arguments",
          stderr_excerpt: truncateExcerpt(sanitizeText(combined, isolatedPaths)),
        });
        return;
      }

      const sawJsonLine = stdoutBuf.text
        .split(/\r?\n/)
        .some((line) => {
          const s = line.trim();
          if (!s.startsWith("{")) return false;
          try {
            const parsed = JSON.parse(s);
            return parsed && typeof parsed === "object";
          } catch {
            return false;
          }
        });

      if (stayedAliveWaitingForStdin || code === 0 || sawJsonLine) {
        finish({
          ok: true,
          exit_code: code,
          signal,
          error: null,
          detail: stayedAliveWaitingForStdin
            ? "Accepted stream-json and --permission-prompt-tool stdio flags; exited cleanly on stdin EOF"
            : sawJsonLine
              ? "Accepted flags and emitted structured JSON stream frame"
              : "Accepted stream-json and --permission-prompt-tool stdio flags (exit 0)",
        });
        return;
      }

      finish({
        ok: false,
        exit_code: code,
        signal,
        error: `Claude stream-json exited unexpectedly (code=${code}${signal ? `, signal=${signal}` : ""})`,
        stderr_excerpt: truncateExcerpt(sanitizeText(stderrBuf.text, isolatedPaths)),
        stdout_excerpt: truncateExcerpt(sanitizeText(stdoutBuf.text, isolatedPaths)),
      });
    });
  });
}

/**
 * Probe a single CLI end-to-end (Stages 1, 2, 3).
 */
export async function probeSingleCLI(
  cliId,
  spec,
  {
    binOverride = "",
    extraBinDir = "",
    installError = "",
    skipRegistry = false,
    registryOverride = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    claudeGraceMs = DEFAULT_CLAUDE_GRACE_MS,
    fetchImpl = fetch,
  } = {},
) {
  const effectiveSkipRegistry = skipRegistry || spec.registry === "installer";
  const result = {
    cli: cliId,
    display_name: spec.display_name || cliId,
    registry: spec.registry,
    package: spec.package,
    baseline_version: spec.baseline_version,
    latest_version: null,
    installed_version: null,
    bump: "unknown",
    has_major_bump: false,
    install_error: installError ? sanitizeText(installError) : null,
    registry_check: {
      skipped: effectiveSkipRegistry,
      ok: true,
      error: null,
    },
    help_check: null,
    protocol_probe: null,
    warnings: [],
    status: "pass",
  };

  // Stage 1: Registry latest version & major-bump detection
  if (!effectiveSkipRegistry) {
    try {
      const reg = await fetchRegistryLatestVersion(spec.registry, spec.package, {
        timeoutMs,
        registryOverride,
        fetchImpl,
      });
      result.latest_version = reg.version;
      result.bump = classifyBump(spec.baseline_version, reg.version);
      if (result.bump === "major") {
        result.has_major_bump = true;
        result.warnings.push(
          `Unverified major version jump: ${spec.baseline_version} -> ${reg.version}`,
        );
      }
    } catch (err) {
      result.registry_check.ok = false;
      result.registry_check.error = sanitizeText(err.message);
    }
  }

  if (installError) {
    result.help_check = { ok: false, error: "Skipped because CLI installation failed" };
    result.protocol_probe = { ok: false, probe_type: spec.probe_type, error: "Skipped because CLI installation failed" };
    result.status = "fail";
    return result;
  }

  const isolatedHome = mkdtempSync(path.join(tmpdir(), `hydra-cli-compat-${cliId}-`));
  const workDir = path.join(isolatedHome, "work");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const isolatedPaths = [isolatedHome];
  const env = buildIsolatedEnv(isolatedHome, extraBinDir);
  const bin = binOverride || spec.binary;

  try {
    // Capture installed version in isolated HOME
    const verRes = await runIsolatedCommand(bin, spec.version_args || ["--version"], {
      env,
      cwd: workDir,
      timeoutMs,
    });
    const verRaw = `${verRes.stdout}\n${verRes.stderr}`.trim();
    const parsedInstalled = extractSemver(verRaw);
    result.installed_version = parsedInstalled ? parsedInstalled.normalized : null;

    if (effectiveSkipRegistry && result.installed_version) {
      result.bump = classifyBump(spec.baseline_version, result.installed_version);
      if (result.bump === "major") {
        result.has_major_bump = true;
        result.warnings.push(
          `Unverified major version jump (local binary): ${spec.baseline_version} -> ${result.installed_version}`,
        );
      }
    }

    // Stage 2: --help contract check
    result.help_check = await checkHelpContract(bin, spec, {
      env,
      cwd: workDir,
      timeoutMs,
      isolatedPaths,
    });

    // Stage 3: Keyless stdio protocol probe
    result.protocol_probe = await runProtocolProbe(bin, spec, {
      env,
      cwd: workDir,
      timeoutMs,
      claudeGraceMs,
      isolatedPaths,
    });
  } finally {
    try {
      rmSync(isolatedHome, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  const failed =
    !result.registry_check.ok ||
    !result.help_check?.ok ||
    !result.protocol_probe?.ok;

  if (failed) {
    result.status = "fail";
  } else if (result.has_major_bump) {
    result.status = "warn_major_bump";
  } else {
    result.status = "pass";
  }
  return result;
}

/**
 * Run sentinel across all (or selected) CLIs in baseline.
 */
export async function runSentinel(baseline, options = {}) {
  const allIds = Object.keys(baseline.clis || {});
  const selectedIds =
    options.selectedClis && options.selectedClis.length > 0
      ? options.selectedClis
      : allIds;

  for (const id of selectedIds) {
    if (!Object.prototype.hasOwnProperty.call(baseline.clis || {}, id)) {
      throw new Error(`Unknown CLI id "${id}". Supported: ${allIds.join(", ")}`);
    }
  }

  const binMap = options.binMap || {};
  const installErrors = options.installErrors || {};
  const results = [];

  for (const cliId of selectedIds) {
    const spec = baseline.clis[cliId];
    const r = await probeSingleCLI(cliId, spec, {
      binOverride: binMap[cliId] || "",
      extraBinDir: options.extraBinDir || "",
      installError: installErrors[cliId] || "",
      skipRegistry: Boolean(options.skipRegistry),
      registryOverride: options.registryOverride || "",
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      claudeGraceMs: options.claudeGraceMs || DEFAULT_CLAUDE_GRACE_MS,
      fetchImpl: options.fetchImpl || fetch,
    });
    results.push(r);
  }

  const failedClis = results.filter((r) => r.status === "fail").map((r) => r.cli);
  const majorBumpClis = results.filter((r) => r.has_major_bump).map((r) => r.cli);
  const overallStatus =
    failedClis.length > 0
      ? "fail"
      : majorBumpClis.length > 0
        ? "warn_major_bump"
        : "pass";

  return {
    schema_version: 1,
    checked_at: new Date().toISOString(),
    overall_status: overallStatus,
    needs_alert: overallStatus !== "pass",
    failed_clis: failedClis,
    major_bump_clis: majorBumpClis,
    skipped_proprietary_clis: baseline.skipped_proprietary_clis || {},
    results,
  };
}

/**
 * Render a human-readable Markdown report suitable for GitHub Step Summary & Issue body.
 */
export function renderMarkdownReport(summary, { runUrl = "" } = {}) {
  const badge =
    summary.overall_status === "pass"
      ? "PASS"
      : summary.overall_status === "warn_major_bump"
        ? "WARN (Major Version Bump)"
        : "FAIL (Compatibility Regression)";

  const lines = [
    `## Upstream CLI Compatibility Sentinel — ${badge}`,
    "",
    `- **Checked at**: \`${summary.checked_at}\``,
    `- **Overall status**: \`${summary.overall_status}\``,
  ];
  if (runUrl) {
    lines.push(`- **Workflow run**: ${runUrl}`);
  }
  lines.push("");
  lines.push("| CLI | Package | Baseline | Latest | Installed | Bump | `--help` | Protocol Probe | Status |");
  lines.push("|---|---|---:|---:|---:|---|---|---|---|");

  for (const r of summary.results) {
    const latest = r.registry_check.skipped
      ? "_skipped_"
      : r.registry_check.ok
        ? `\`${r.latest_version || "?"}\``
        : "ERR";
    const installed = r.installed_version ? `\`${r.installed_version}\`` : "-";
    const helpCol = r.help_check?.ok ? "PASS" : "FAIL";
    const probeCol = r.protocol_probe?.ok ? "PASS" : "FAIL";
    const statusCol =
      r.status === "pass"
        ? "PASS"
        : r.status === "warn_major_bump"
          ? "WARN (major)"
          : "FAIL";
    lines.push(
      `| \`${r.cli}\` | \`${r.package}\` | \`${r.baseline_version}\` | ${latest} | ${installed} | \`${r.bump}\` | ${helpCol} | ${probeCol} | **${statusCol}** |`,
    );
  }

  const skippedEntries = Object.entries(summary.skipped_proprietary_clis || {});
  if (skippedEntries.length > 0) {
    lines.push("");
    lines.push("### Skipped Proprietary CLIs");
    for (const [id, info] of skippedEntries) {
      lines.push(`- \`${id}\` (${info.display_name || id}): ${info.reason}`);
    }
  }

  const issueItems = summary.results.filter((r) => r.status !== "pass");
  if (issueItems.length > 0) {
    lines.push("");
    lines.push("### Failures & Warnings");
    for (const r of issueItems) {
      lines.push("");
      lines.push(`#### \`${r.cli}\` (${r.package}) — \`${r.status}\``);
      if (r.install_error) {
        lines.push(`- **Install**: ${r.install_error}`);
      }
      if (!r.registry_check.ok) {
        lines.push(`- **Registry**: ${r.registry_check.error}`);
      }
      for (const w of r.warnings || []) {
        lines.push(`- **Warning**: ${w}`);
      }
      if (r.help_check && !r.help_check.ok) {
        lines.push(`- **\`--help\` contract**: ${r.help_check.error}`);
        if (r.help_check.output_excerpt) {
          lines.push("```text");
          lines.push(r.help_check.output_excerpt);
          lines.push("```");
        }
      }
      if (r.protocol_probe && !r.protocol_probe.ok) {
        lines.push(`- **Protocol probe (\`${r.protocol_probe.probe_type}\`)**: ${r.protocol_probe.error}`);
        if (r.protocol_probe.stderr_excerpt) {
          lines.push("```text");
          lines.push(r.protocol_probe.stderr_excerpt);
          lines.push("```");
        }
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    baselinePath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "cli-compat-baseline.json"),
    selectedClis: [],
    extraBinDir: "",
    binMap: {},
    installErrorsPath: "",
    skipRegistry: false,
    registryOverride: process.env.HYDRA_CLI_COMPAT_REGISTRY_OVERRIDE || "",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    summaryJsonPath: "",
    markdownPath: "",
    runUrl: process.env.HYDRA_CLI_COMPAT_RUN_URL || "",
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--baseline":
        opts.baselinePath = path.resolve(next());
        break;
      case "--cli": {
        const raw = next();
        for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
          if (part !== "all") opts.selectedClis.push(part);
        }
        break;
      }
      case "--bin-dir":
        opts.extraBinDir = path.resolve(next());
        break;
      case "--bin": {
        const pair = next();
        const eq = pair.indexOf("=");
        if (eq <= 0 || eq === pair.length - 1) {
          throw new Error(`Invalid --bin format "${pair}" (expected <cli>=<path>)`);
        }
        opts.binMap[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
        break;
      }
      case "--install-errors":
        opts.installErrorsPath = path.resolve(next());
        break;
      case "--skip-registry":
        opts.skipRegistry = true;
        break;
      case "--registry-override":
        opts.registryOverride = next();
        break;
      case "--timeout-ms": {
        const ms = Number.parseInt(next(), 10);
        if (!Number.isFinite(ms) || ms < 500 || ms > 120_000) {
          throw new Error(`Invalid --timeout-ms: ${ms}`);
        }
        opts.timeoutMs = ms;
        break;
      }
      case "--summary-json":
        opts.summaryJsonPath = path.resolve(next());
        break;
      case "--markdown":
        opts.markdownPath = path.resolve(next());
        break;
      case "--run-url":
        opts.runUrl = next();
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Usage: node scripts/cli-compat-probe.mjs [options]",
            "  --baseline <path>           Baseline JSON path (default: scripts/cli-compat-baseline.json)",
            "  --cli <id[,id2...]>         Filter to specific CLI id(s)",
            "  --bin-dir <dir>             Extra directory prepended to child PATH",
            "  --bin <cli>=<path>          Explicit binary path for a CLI (repeatable)",
            "  --install-errors <path>     JSON map of CLI id -> install error message",
            "  --skip-registry             Skip upstream npm/PyPI registry HTTP checks",
            "  --registry-override <url>   Loopback-only registry override URL (for tests)",
            "  --timeout-ms <ms>           Per-probe hard timeout (default: 10000)",
            "  --summary-json <path>       Write structured JSON report",
            "  --markdown <path>           Write Markdown report",
          ].join("\n"),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const baseline = JSON.parse(readFileSync(opts.baselinePath, "utf8"));
  let installErrors = {};
  if (opts.installErrorsPath && existsSync(opts.installErrorsPath)) {
    installErrors = JSON.parse(readFileSync(opts.installErrorsPath, "utf8"));
  }

  const summary = await runSentinel(baseline, {
    selectedClis: opts.selectedClis,
    extraBinDir: opts.extraBinDir,
    binMap: opts.binMap,
    installErrors,
    skipRegistry: opts.skipRegistry,
    registryOverride: opts.registryOverride,
    timeoutMs: opts.timeoutMs,
  });

  const markdown = renderMarkdownReport(summary, { runUrl: opts.runUrl });

  if (opts.summaryJsonPath) {
    mkdirSync(path.dirname(opts.summaryJsonPath), { recursive: true });
    writeFileSync(opts.summaryJsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  if (opts.markdownPath) {
    mkdirSync(path.dirname(opts.markdownPath), { recursive: true });
    writeFileSync(opts.markdownPath, markdown, "utf8");
  }

  process.stdout.write(markdown);

  if (summary.overall_status === "fail") {
    process.exitCode = 1;
  } else if (summary.overall_status === "warn_major_bump") {
    process.exitCode = 2;
  }
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`cli-compat-probe fatal error: ${err?.message || err}\n`);
    process.exit(1);
  });
}
