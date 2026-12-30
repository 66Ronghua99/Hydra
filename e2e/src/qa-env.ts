import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { generateTOTP } from "./totp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");

export type QAMode = "fake" | "live-agy";

export interface QAEnvOptions {
  mode?: QAMode;
  skipBuild?: boolean;
  keepDir?: boolean;
  machineName?: string;
  agyBinary?: string;
  runId?: string;
  binDir?: string;
  extraAgentEnv?: Record<string, string>;
}

export const REQUIRED_QA_BINARIES = [
  "hub",
  "agent-server",
  "hydra",
  "fake-acp",
] as const;

function binaryFileName(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

export function hasPrebuiltBinaries(binDir: string): boolean {
  const trimmed = binDir.trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    return false;
  }
  return REQUIRED_QA_BINARIES.every((name) => {
    const filePath = path.join(trimmed, binaryFileName(name));
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  });
}

function linkOrCopyPrebuiltBinaries(srcBinDir: string, dstBinDir: string): void {
  fs.mkdirSync(dstBinDir, { recursive: true });
  for (const name of REQUIRED_QA_BINARIES) {
    const fileName = binaryFileName(name);
    const src = path.resolve(srcBinDir, fileName);
    const dst = path.join(dstBinDir, fileName);
    if (fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true });
    }
    if (process.platform === "win32") {
      fs.copyFileSync(src, dst);
    } else {
      fs.symlinkSync(src, dst);
    }
  }
}

function buildHermeticFakeAgentPath(binDir: string, extraPath?: string): string {
  const realHome = path.resolve(os.homedir());
  const inherited = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return false;
      const resolved = path.resolve(trimmed);
      const rel = path.relative(realHome, resolved);
      // Exclude host user-home directories (e.g. ~/.local/bin, ~/.kimi-code/bin)
      // in fake mode so agent-server stays hermetic and never spawns real host CLIs.
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        return false;
      }
      return true;
    });
  const parts = [
    ...(extraPath ? [extraPath] : []),
    binDir,
    ...inherited,
  ];
  return parts.join(path.delimiter);
}

function assertPathInsideDir(parentDir: string, targetPath: string, label: string): void {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing to run QA env: ${label} (${targetPath}) must stay strictly inside qaDir (${parentDir})`,
    );
  }
}

function linkReadOnlyLiveAgyAuthFiles(targetGeminiDir: string): void {
  const realGeminiDir = path.join(os.homedir(), ".gemini");
  if (!fs.existsSync(realGeminiDir)) return;
  fs.mkdirSync(targetGeminiDir, { recursive: true });
  // Symlink read-only auth pointers if present without copying secret material
  // or creating/writing anything inside real ~/.gemini/.
  for (const authFile of ["oauth_creds.json", "google_accounts.json"]) {
    const src = path.join(realGeminiDir, authFile);
    const dst = path.join(targetGeminiDir, authFile);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        fs.symlinkSync(src, dst);
      } catch {
        // Best-effort: Keychain-backed auth does not require file symlinks.
      }
    }
  }
}

export interface QAEnvMetadata {
  runId: string;
  mode: QAMode;
  qaDir: string;
  hubUrl: string;
  password: string;
  vaultPassphrase: string;
  totpSecret: string;
  ownerFingerprint: string;
  machineId: string;
  machineName: string;
  workspaceRoot: string;
  repoDir: string;
  remoteDir: string;
  agentConfigDir: string;
  agentServerBin?: string;
  qaHomeDir?: string;
  agyBrainDir: string;
  liveAgyAppDataDir?: string;
  hydraBin: string;
  controlSockPath: string;
  hubLogPath: string;
  agentLogPath: string;
  hubPid: number;
  agentPid: number;
  artifactsDir: string;
}

export interface QAEnvHandle extends QAEnvMetadata {
  hubProc: ChildProcess;
  agentProc: ChildProcess;
}

const STRIPPED_QA_ENV_KEYS = new Set([
  "HYDRA_SOCK",
  "ACTRL_SOCK",
  "TMUX",
  "TMUX_PANE",
  "npm_config_prefix",
  "NPM_CONFIG_PREFIX",
  "npm_lifecycle_event",
]);

const STRIPPED_QA_ENV_PREFIXES = [
  "HYDRA_WORKROOM_",
  "HYDRA_RUNTIME_BROKER_",
];

export function buildSanitizedQAEnv(
  overrides: Record<string, string | undefined> = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_QA_ENV_KEYS.has(key)) continue;
    if (STRIPPED_QA_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    env[key] = value;
  }
  // Fail-closed sandbox guard: never touch host launchd/systemd/global services.
  env.HYDRA_NO_SERVICE_CTL = "1";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

interface TrackedQAEnv {
  qaDir: string;
  agentConfigDir: string;
  agentServerBin: string;
  qaHomeDir?: string;
  liveAgyAppDataDir?: string;
  hubPid: number;
  agentPid: number;
  keepDir: boolean;
}

const activeTrackedEnvs = new Map<string, TrackedQAEnv>();
let signalCleanupInstalled = false;
let signalCleanupRunning = false;

function runRuntimeKillAllSync(
  agentServerBin: string,
  agentConfigDir: string,
  qaHomeDir?: string,
): void {
  if (!agentServerBin || !agentConfigDir || !fs.existsSync(agentServerBin)) {
    return;
  }
  const env = buildSanitizedQAEnv(qaHomeDir ? { HOME: qaHomeDir } : {});
  try {
    spawnSync(agentServerBin, ["runtime", "kill-all", "--config-dir", agentConfigDir], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch {
    // Best-effort during teardown; residual process scan below catches any leak.
  }
}

function signalProcessGroupSync(pid: number, sig: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Already exited.
    }
  }
}

function installSignalCleanupHooks(): void {
  if (signalCleanupInstalled) return;
  signalCleanupInstalled = true;

  const handleSignal = (sig: NodeJS.Signals, exitCode: number) => {
    if (signalCleanupRunning) return;
    signalCleanupRunning = true;
    for (const tracked of Array.from(activeTrackedEnvs.values())) {
      // Terminate agent-server and hub FIRST so agent-server cannot respawn a
      // detached runtime-broker while runtime kill-all is shutting brokers down.
      signalProcessGroupSync(tracked.agentPid, "SIGTERM");
      signalProcessGroupSync(tracked.hubPid, "SIGTERM");
      signalProcessGroupSync(tracked.agentPid, "SIGKILL");
      signalProcessGroupSync(tracked.hubPid, "SIGKILL");
      runRuntimeKillAllSync(tracked.agentServerBin, tracked.agentConfigDir, tracked.qaHomeDir);
      if (!tracked.keepDir) {
        if (tracked.qaDir && fs.existsSync(tracked.qaDir)) {
          fs.rmSync(tracked.qaDir, { recursive: true, force: true });
        }
        if (tracked.liveAgyAppDataDir && fs.existsSync(tracked.liveAgyAppDataDir)) {
          fs.rmSync(tracked.liveAgyAppDataDir, { recursive: true, force: true });
        }
      }
      activeTrackedEnvs.delete(tracked.qaDir);
    }
    process.exit(exitCode);
  };

  process.on("SIGINT", () => handleSignal("SIGINT", 130));
  process.on("SIGTERM", () => handleSignal("SIGTERM", 143));
}

export function findResidualQAProcesses(qaDir: string): Array<{ pid: number; command: string }> {
  const target = qaDir.trim();
  if (!target || process.platform === "win32") {
    return [];
  }
  const res = spawnSync("ps", ["-eo", "pid=,args="], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) {
    return [];
  }
  const selfPid = process.pid;
  const leaks: Array<{ pid: number; command: string }> = [];
  for (const rawLine of (res.stdout ?? "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const command = match[2] ?? "";
    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid) continue;
    if (command.startsWith("ps ") || command === "ps") continue;
    if (command.includes(target)) {
      leaks.push({ pid, command });
    }
  }
  return leaks;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate free loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function runChecked(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; label?: string } = {},
): string {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`${opts.label ?? cmd} spawn failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${opts.label ?? cmd} exited with code ${res.status}:\n${out}`);
  }
  return res.stdout ?? "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHTTP(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        return;
      }
      lastErr = `HTTP ${resp.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr})`);
}

function extractCookies(resp: Response): string {
  const setCookies =
    typeof resp.headers.getSetCookie === "function"
      ? resp.headers.getSetCookie()
      : (resp.headers.get("set-cookie")?.split(/,(?=[^;]+=)/) ?? []);
  return setCookies
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function hubLogin(hubUrl: string, password: string, totpSecret: string): Promise<string> {
  const resp = await fetch(`${hubUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      password,
      totp_code: generateTOTP(totpSecret),
      device_label: "qa-harness",
    }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`QA hub login failed (${resp.status}): ${body}`);
  }
  const cookie = extractCookies(resp);
  if (!cookie) {
    throw new Error("QA hub login returned no auth cookies");
  }
  return cookie;
}

async function mintPairingToken(
  hubUrl: string,
  cookie: string,
): Promise<{ token: string; ownerFingerprint: string }> {
  const resp = await fetch(`${hubUrl}/api/machines/pairing-token`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: hubUrl,
    },
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Mint pairing token failed (${resp.status}): ${body}`);
  }
  const data = (await resp.json()) as { token?: string; owner_fingerprint?: string };
  if (!data.token || !data.owner_fingerprint) {
    throw new Error(`Unexpected pairing-token payload: ${JSON.stringify(data)}`);
  }
  return { token: data.token, ownerFingerprint: data.owner_fingerprint };
}

async function waitForMachineOnline(
  hubUrl: string,
  cookie: string,
  machineId: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = "";
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${hubUrl}/api/machines`, {
        headers: { Cookie: cookie },
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          machines?: Array<{ machine_id?: string; id?: string; online?: boolean }>;
        };
        const found = data.machines?.find((m) => (m.machine_id ?? m.id) === machineId);
        if (found?.online) {
          return;
        }
        lastSnapshot = JSON.stringify(data.machines ?? []);
      } else {
        lastSnapshot = `HTTP ${resp.status}`;
      }
    } catch (err) {
      lastSnapshot = err instanceof Error ? err.message : String(err);
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for machine ${machineId} to connect (last: ${lastSnapshot})`);
}

function initDisposableGitRepo(repoDir: string, remoteDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(remoteDir, { recursive: true });
  runChecked("git", ["init", "--bare", remoteDir], { label: "git init --bare" });
  runChecked("git", ["init", "-b", "main", repoDir], { label: "git init demo-repo" });
  runChecked("git", ["config", "user.name", "Hydra QA"], { cwd: repoDir });
  runChecked("git", ["config", "user.email", "qa@hydra.local"], { cwd: repoDir });

  fs.writeFileSync(
    path.join(repoDir, "README.md"),
    "# Hydra QA Demo Repo\n\nDisposable workspace for isolated end-to-end tests.\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "hello.ts"),
    'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
  );
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env\n*.key\n");

  runChecked("git", ["add", "."], { cwd: repoDir });
  runChecked("git", ["commit", "-m", "Initial QA fixture commit"], { cwd: repoDir });
  runChecked("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir });
  runChecked("git", ["push", "-u", "origin", "main"], { cwd: repoDir });

  // Untracked secret fixtures for read-only file guard tests.
  fs.writeFileSync(path.join(repoDir, ".env"), "QA_SECRET_VALUE=must-never-be-read\n");
  fs.writeFileSync(path.join(repoDir, "secret.key"), "PRIVATE-QA-KEY-DO-NOT-READ\n");
}

function resolveLiveAgyBinary(override?: string): string {
  if (override && override.trim() !== "") {
    return override.trim();
  }
  const found = spawnSync("which", ["agy"], { encoding: "utf8" });
  if (found.status === 0 && found.stdout.trim() !== "") {
    return found.stdout.trim();
  }
  throw new Error("live-agy mode requires `agy` in PATH (or pass --agy-binary)");
}

function writeLiveAgyWrapper(
  binDir: string,
  realAgyBin: string,
  geminiDir: string,
  appDataName: string,
): string {
  const wrapperPath = path.join(binDir, "live-agy-wrapper");
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `REAL_AGY=${JSON.stringify(realAgyBin)}`,
    `GEMINI_DIR=${JSON.stringify(geminiDir)}`,
    `APP_DATA_DIR=${JSON.stringify(appDataName)}`,
    'if [[ "${1:-}" == "acp" ]]; then',
    "  shift",
    '  EXTRA_ARGS=()',
    '  HAS_GEMINI_DIR=0',
    '  HAS_APP_DATA_DIR=0',
    '  for arg in "$@"; do',
    '    if [[ "$arg" == "--gemini-dir" || "$arg" == --gemini-dir=* || "$arg" == "--gemini_dir" || "$arg" == --gemini_dir=* ]]; then',
    '      HAS_GEMINI_DIR=1',
    "    fi",
    '    if [[ "$arg" == "--app-data-dir" || "$arg" == --app-data-dir=* || "$arg" == "--app_data_dir" || "$arg" == --app_data_dir=* ]]; then',
    '      HAS_APP_DATA_DIR=1',
    "    fi",
    "  done",
    '  if [[ "$HAS_GEMINI_DIR" -eq 0 ]]; then',
    '    EXTRA_ARGS+=(--gemini-dir "${GEMINI_DIR}")',
    "  fi",
    '  if [[ "$HAS_APP_DATA_DIR" -eq 0 ]]; then',
    '    EXTRA_ARGS+=(--app-data-dir "${APP_DATA_DIR}")',
    "  fi",
    '  exec "${REAL_AGY}" acp "${EXTRA_ARGS[@]}" "$@"',
    "fi",
    'exec "${REAL_AGY}" "$@"',
    "",
  ].join("\n");
  fs.writeFileSync(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

export function buildQABinaries(
  binDir: string,
  opts: { skipWebBuild?: boolean } = {},
): void {
  fs.mkdirSync(binDir, { recursive: true });
  if (!opts.skipWebBuild) {
    runChecked("pnpm", ["--dir", "web", "build"], { label: "pnpm --dir web build" });
  }
  const targets: Array<[string, string]> = [
    ["hub", "./cmd/hub"],
    ["agent-server", "./cmd/agent-server"],
    ["hydra", "./cmd/hydra"],
    ["fake-acp", "./cmd/fake-acp"],
  ];
  for (const [name, pkg] of targets) {
    const finalPath = path.join(binDir, binaryFileName(name));
    const tmpPath = path.join(
      binDir,
      `.${binaryFileName(name)}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`,
    );
    try {
      runChecked("go", ["build", "-o", tmpPath, pkg], {
        label: `go build ${pkg}`,
      });
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  }
}

function spawnLogged(
  cmd: string,
  args: string[],
  logPath: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, "a");
  const child = spawn(cmd, args, {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  fs.closeSync(fd);
  return child;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function killProcessGroup(pid: number, graceMs: number = 4000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // Already exited.
      }
    }
  };
  signalGroup("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await sleep(100);
  }
  signalGroup("SIGKILL");
}

function tailFile(filePath: string, maxBytes: number = 128 * 1024): string {
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function archiveQAArtifacts(
  meta: Pick<
    QAEnvMetadata,
    "runId" | "mode" | "hubUrl" | "machineId" | "machineName" | "hubLogPath" | "agentLogPath" | "artifactsDir"
  >,
  extra: { status?: string; summary?: string; files?: Array<{ name: string; srcPath: string }> } = {},
): string {
  fs.mkdirSync(meta.artifactsDir, { recursive: true });
  const logsOutDir = path.join(meta.artifactsDir, "logs");
  fs.mkdirSync(logsOutDir, { recursive: true });

  const hubTail = tailFile(meta.hubLogPath);
  if (hubTail) {
    fs.writeFileSync(path.join(logsOutDir, "hub.log"), hubTail);
  }
  const agentTail = tailFile(meta.agentLogPath);
  if (agentTail) {
    fs.writeFileSync(path.join(logsOutDir, "agent-server.log"), agentTail);
  }
  for (const f of extra.files ?? []) {
    if (fs.existsSync(f.srcPath)) {
      fs.copyFileSync(f.srcPath, path.join(meta.artifactsDir, f.name));
    }
  }

  const reportLines = [
    `# Hydra QA Run Report (${meta.runId})`,
    "",
    `- **Status**: ${extra.status ?? "completed"}`,
    `- **Mode**: \`${meta.mode}\``,
    `- **Hub URL**: \`${meta.hubUrl}\``,
    `- **Machine**: \`${meta.machineName}\` (\`${meta.machineId}\`)`,
    `- **Archived At**: ${new Date().toISOString()}`,
    "",
  ];
  if (extra.summary) {
    reportLines.push("## Summary", "", extra.summary, "");
  }
  fs.writeFileSync(path.join(meta.artifactsDir, "report.md"), reportLines.join("\n"));
  return meta.artifactsDir;
}

export async function startQAEnv(opts: QAEnvOptions = {}): Promise<QAEnvHandle> {
  const mode: QAMode = opts.mode ?? ((process.env.HYDRA_QA_MODE as QAMode) || "fake");
  const skipBuild = opts.skipBuild ?? process.env.HYDRA_QA_SKIP_BUILD === "1";
  const machineName = opts.machineName ?? (mode === "live-agy" ? "qa-mac-live" : "qa-mac");
  const runId =
    opts.runId ??
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;

  // Prefer /tmp on Unix so macOS Unix domain socket paths (e.g. runtime-broker-v1.sock)
  // stay well under the 104-byte sun_path limit (os.tmpdir() under /var/folders/... is too long).
  const tmpBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const rawQaDir = fs.mkdtempSync(path.join(tmpBase, "hqa-"));
  const qaDir = fs.realpathSync(rawQaDir);
  const binDir = path.join(qaDir, "bin");
  const agentServerBin = path.join(binDir, binaryFileName("agent-server"));
  const agentConfigDir = path.join(qaDir, "agent");
  // Always isolate HOME inside qaDir for both fake and live-agy modes so
  // neither agent-server nor live-agy can mutate the real user home directory.
  const qaHomeDir = path.join(qaDir, "home");
  const workspaceRoot = path.join(qaDir, "workspace");
  const repoDir = path.join(workspaceRoot, "demo-repo");
  const remoteDir = path.join(qaDir, "remotes", "demo-repo.git");
  const liveAgyAppDataName = mode === "live-agy" ? `hydra-qa-${runId}` : undefined;
  const liveAgyGeminiDir =
    mode === "live-agy" ? path.join(qaDir, "live-agy-gemini") : undefined;
  const liveAgyAppDataDir =
    liveAgyGeminiDir !== undefined && liveAgyAppDataName !== undefined
      ? path.join(liveAgyGeminiDir, liveAgyAppDataName)
      : undefined;
  const agyBrainDir =
    liveAgyAppDataDir !== undefined
      ? path.join(liveAgyAppDataDir, "brain")
      : path.join(qaDir, "agy-brain");

  // Fail-closed guard: refuse to start if any isolated dir resolves outside qaDir.
  assertPathInsideDir(qaDir, qaHomeDir, "qaHomeDir");
  assertPathInsideDir(qaDir, agyBrainDir, "agyBrainDir");
  if (liveAgyAppDataDir) {
    assertPathInsideDir(qaDir, liveAgyAppDataDir, "liveAgyAppDataDir");
  }

  const tmuxDir = path.join(qaDir, "tmux");
  const logsDir = path.join(qaDir, "logs");
  const hubDbPath = path.join(qaDir, "hub.db");
  const hubLogPath = path.join(logsDir, "hub.log");
  const agentLogPath = path.join(logsDir, "agent-server.log");
  const artifactsDir = path.join(REPO_ROOT, "artifacts", "qa", runId);

  fs.mkdirSync(tmuxDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(agyBrainDir, { recursive: true });
  fs.mkdirSync(qaHomeDir, { recursive: true });
  if (mode === "live-agy" && liveAgyGeminiDir) {
    linkReadOnlyLiveAgyAuthFiles(liveAgyGeminiDir);
    linkReadOnlyLiveAgyAuthFiles(path.join(qaHomeDir, ".gemini"));
  }
  for (const emptySub of ["empty-codex", "empty-omp", "empty-kimi"]) {
    fs.mkdirSync(path.join(qaDir, emptySub), { recursive: true });
  }

  const baseQAEnv = buildSanitizedQAEnv({ HOME: qaHomeDir });
  installSignalCleanupHooks();

  let hubProc: ChildProcess | undefined;
  let agentProc: ChildProcess | undefined;

  try {
    const prebuiltBinDir = (opts.binDir ?? process.env.HYDRA_QA_BIN_DIR ?? "").trim();
    if (prebuiltBinDir && hasPrebuiltBinaries(prebuiltBinDir)) {
      linkOrCopyPrebuiltBinaries(prebuiltBinDir, binDir);
    } else {
      buildQABinaries(binDir, { skipWebBuild: skipBuild });
    }
    initDisposableGitRepo(repoDir, remoteDir);

    const password = "qa-owner-password-1234";
    const vaultPassphrase = "qa-vault-passphrase-5678";

    const initOut = runChecked(
      path.join(binDir, "hub"),
      [
        "init",
        "--db",
        hubDbPath,
        "--password",
        password,
        "--vault-passphrase",
        vaultPassphrase,
      ],
      { label: "hub init", env: baseQAEnv },
    );

    const totpMatch = initOut.match(/TOTP Secret \(add to authenticator app\):\s*([A-Z2-7]+)/i);
    const fpMatch = initOut.match(/Owner Public Key Fingerprint:\s*(\S+)/);
    if (!totpMatch?.[1] || !fpMatch?.[1]) {
      throw new Error(`Failed to parse hub init output:\n${initOut}`);
    }
    const totpSecret = totpMatch[1].trim();
    const ownerFingerprint = fpMatch[1].trim();

    const port = await getFreePort();
    const addr = `127.0.0.1:${port}`;
    const hubUrl = `http://${addr}`;

    hubProc = spawnLogged(
      path.join(binDir, "hub"),
      [
        "serve",
        "--db",
        hubDbPath,
        "--addr",
        addr,
        "--public-url",
        hubUrl,
        "--secure-cookies=false",
      ],
      hubLogPath,
      baseQAEnv,
    );

    await waitForHTTP(`${hubUrl}/healthz`, 15_000);
    const cookie = await hubLogin(hubUrl, password, totpSecret);
    const pairing = await mintPairingToken(hubUrl, cookie);

    runChecked(
      agentServerBin,
      [
        "enroll",
        "--config-dir",
        agentConfigDir,
        "--hub",
        hubUrl,
        "--token",
        pairing.token,
        "--owner-pubkey",
        pairing.ownerFingerprint,
        "--name",
        machineName,
        "--allowed-roots",
        workspaceRoot,
      ],
      { label: "agent-server enroll", env: baseQAEnv },
    );

    const configPath = path.join(agentConfigDir, "config.yaml");
    const cfgDoc = YAML.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    const machineId = String(cfgDoc.machine_id ?? "").trim();
    if (!machineId) {
      throw new Error("Enrolled config.yaml missing machine_id");
    }

    const agyBinaryPath =
      mode === "live-agy" && liveAgyGeminiDir && liveAgyAppDataName
        ? writeLiveAgyWrapper(
            binDir,
            resolveLiveAgyBinary(opts.agyBinary),
            liveAgyGeminiDir,
            liveAgyAppDataName,
          )
        : path.join(binDir, binaryFileName("fake-acp"));

    cfgDoc.enabled_clis = ["agy"];
    cfgDoc.accounts = {
      enabled: false,
      default_keepalive: false,
    };
    cfgDoc.cli_policies = {
      agy: {
        default_permission: "default",
        allow_full_access: false,
        binary_path: agyBinaryPath,
      },
    };
    fs.writeFileSync(configPath, YAML.stringify(cfgDoc), { mode: 0o600 });

    // Seed an isolated Global task type + trusted QA bot so Task Hub E2E exercises
    // real bot scheduling, live WS events, and Needs You approval resolution.
    const qaTaskTypes = [
      "version: 1",
      "types:",
      "  qa.check:",
      '    description: "Deterministic QA verification task"',
      "    fields:",
      "      note:",
      "        type: string",
      '        default: ""',
      '        description: "Optional QA note"',
      "",
    ].join("\n");
    fs.writeFileSync(path.join(agentConfigDir, "task-types.yaml"), qaTaskTypes);

    const qaBotDir = path.join(agentConfigDir, "bots", "qa-worker-bot");
    fs.mkdirSync(qaBotDir, { recursive: true });
    const qaBotYaml = [
      "id: qa-worker-bot",
      'name: "QA Worker Bot"',
      'description: "Isolated QA bot for Task Hub E2E verification"',
      "enabled: true",
      'accepts: ["qa.check"]',
      "emits: []",
      "runtime:",
      '  cli: "agy"',
      "  timeout_sec: 120",
      "workspace:",
      '  mode: "none"',
      "permissions:",
      '  cli_permission: "default"',
      "  actions:",
      "    emit_tasks: false",
      "    network: false",
      "    notify_owner: true",
      "  approval:",
      "    on_start: true",
      "    on_complete: false",
      "budget:",
      "  max_concurrency: 2",
      "  max_retries: 0",
      "  max_hops: 3",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(qaBotDir, "bot.yaml"), qaBotYaml);
    fs.writeFileSync(
      path.join(qaBotDir, "SOUL.md"),
      "# QA Worker Bot\n\nDeterministic QA verification bot.\n",
    );
    fs.writeFileSync(path.join(qaBotDir, "MEMORY.md"), "# QA Bot Memory\n");

    runChecked(
      agentServerBin,
      ["bot-trust", "--dir", agentConfigDir, "--bot", "qa-worker-bot"],
      { label: "agent-server bot-trust qa-worker-bot", env: baseQAEnv },
    );

    const agentPath =
      mode === "fake"
        ? buildHermeticFakeAgentPath(binDir, opts.extraAgentEnv?.PATH)
        : opts.extraAgentEnv?.PATH
          ? `${opts.extraAgentEnv.PATH}${path.delimiter}${binDir}${path.delimiter}${process.env.PATH ?? ""}`
          : `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;

    const agentEnv: NodeJS.ProcessEnv = buildSanitizedQAEnv({
      ...(opts.extraAgentEnv ?? {}),
      HOME: qaHomeDir,
      PATH: agentPath,
      TMUX_TMPDIR: tmuxDir,
      HYDRA_AGY_BRAIN_DIR: agyBrainDir,
      HYDRA_ORCA_AGY_SESSIONS_DIR: "off",
      HYDRA_CODEX_SESSIONS_DIR: path.join(qaDir, "empty-codex"),
      HYDRA_OMP_SESSIONS_DIR: path.join(qaDir, "empty-omp"),
      HYDRA_KIMI_DIR: path.join(qaDir, "empty-kimi"),
      // Always enforce fail-closed sandbox guard regardless of extraAgentEnv
      HYDRA_NO_SERVICE_CTL: "1",
    });

    agentProc = spawnLogged(
      agentServerBin,
      ["serve", "--config-dir", agentConfigDir],
      agentLogPath,
      agentEnv,
    );

    activeTrackedEnvs.set(qaDir, {
      qaDir,
      agentConfigDir,
      agentServerBin,
      qaHomeDir,
      liveAgyAppDataDir,
      hubPid: hubProc.pid ?? -1,
      agentPid: agentProc.pid ?? -1,
      keepDir: Boolean(opts.keepDir || process.env.HYDRA_QA_KEEP_DIR === "1"),
    });

    await waitForMachineOnline(hubUrl, cookie, machineId, 20_000);

    const metadata: QAEnvMetadata = {
      runId,
      mode,
      qaDir,
      hubUrl,
      password,
      vaultPassphrase,
      totpSecret,
      ownerFingerprint,
      machineId,
      machineName,
      workspaceRoot,
      repoDir,
      remoteDir,
      agentConfigDir,
      agentServerBin,
      qaHomeDir,
      agyBrainDir,
      liveAgyAppDataDir,
      hydraBin: path.join(binDir, binaryFileName("hydra")),
      controlSockPath: path.join(agentConfigDir, "run", "control.sock"),
      hubLogPath,
      agentLogPath,
      hubPid: hubProc.pid ?? -1,
      agentPid: agentProc.pid ?? -1,
      artifactsDir,
    };
    fs.writeFileSync(path.join(qaDir, "qa-env.json"), JSON.stringify(metadata, null, 2));

    return {
      ...metadata,
      hubProc,
      agentProc,
    };
  } catch (err) {
    activeTrackedEnvs.delete(qaDir);
    if (agentProc?.pid) await killProcessGroup(agentProc.pid).catch(() => {});
    if (hubProc?.pid) await killProcessGroup(hubProc.pid).catch(() => {});
    runRuntimeKillAllSync(agentServerBin, agentConfigDir, qaHomeDir);
    const hubTail = tailFile(hubLogPath, 4096);
    const agentTail = tailFile(agentLogPath, 4096);
    const details = [
      err instanceof Error ? err.message : String(err),
      hubTail ? `--- hub.log ---\n${hubTail}` : "",
      agentTail ? `--- agent-server.log ---\n${agentTail}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (!(opts.keepDir || process.env.HYDRA_QA_KEEP_DIR === "1")) {
      fs.rmSync(qaDir, { recursive: true, force: true });
      if (liveAgyAppDataDir && fs.existsSync(liveAgyAppDataDir)) {
        fs.rmSync(liveAgyAppDataDir, { recursive: true, force: true });
      }
    }
    throw new Error(details);
  }
}

export async function stopQAEnv(
  handle: Pick<QAEnvMetadata, "qaDir" | "liveAgyAppDataDir" | "hubPid" | "agentPid"> &
    Partial<Pick<QAEnvMetadata, "agentConfigDir" | "agentServerBin" | "qaHomeDir" | "mode">>,
  opts: { keepDir?: boolean } = {},
): Promise<void> {
  activeTrackedEnvs.delete(handle.qaDir);

  const agentConfigDir = handle.agentConfigDir ?? path.join(handle.qaDir, "agent");
  const agentServerBin = handle.agentServerBin ?? path.join(handle.qaDir, "bin", "agent-server");
  const qaHomeDir =
    handle.qaHomeDir ??
    (fs.existsSync(path.join(handle.qaDir, "home"))
      ? path.join(handle.qaDir, "home")
      : undefined);

  // Stop agent-server and hub FIRST and wait for exit so agent-server cannot
  // respawn detached brokers via DialOrSpawn, then kill both human & bot brokers
  // via UDS before deleting qaDir.
  await killProcessGroup(handle.agentPid);
  await killProcessGroup(handle.hubPid);
  runRuntimeKillAllSync(agentServerBin, agentConfigDir, qaHomeDir);

  const keep = opts.keepDir ?? process.env.HYDRA_QA_KEEP_DIR === "1";
  if (!keep && handle.qaDir && fs.existsSync(handle.qaDir)) {
    fs.rmSync(handle.qaDir, { recursive: true, force: true });
  }
  if (!keep && handle.liveAgyAppDataDir && fs.existsSync(handle.liveAgyAppDataDir)) {
    fs.rmSync(handle.liveAgyAppDataDir, { recursive: true, force: true });
  }

  // Hard 0-leak assertion scoped strictly to this QA run's unique qaDir.
  if (handle.qaDir) {
    let leaks = findResidualQAProcesses(handle.qaDir);
    for (let attempt = 0; attempt < 5 && leaks.length > 0; attempt++) {
      await sleep(300);
      leaks = findResidualQAProcesses(handle.qaDir);
    }
    if (leaks.length > 0) {
      const summary = leaks.map((p) => `  pid=${p.pid} ${p.command}`).join("\n");
      throw new Error(
        `QA teardown leaked ${leaks.length} residual process(es) referencing ${handle.qaDir}:\n${summary}`,
      );
    }
  }
}
