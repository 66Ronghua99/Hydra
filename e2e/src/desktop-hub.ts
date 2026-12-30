import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildQABinaries,
  buildSanitizedQAEnv,
  hasPrebuiltBinaries,
  killProcessGroup,
  REPO_ROOT,
  REQUIRED_QA_BINARIES,
} from "./qa-env.js";

async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForHealthz(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${url}/healthz`);
      if (resp.ok) return;
    } catch {
      // Wait for process startup.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/healthz`);
}

export interface DesktopHubHandle {
  hubUrl: string;
  dataDir: string;
  tokenFile: string;
  token: string;
  logPath: string;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

export interface StartDesktopLocalHubOptions {
  agentConfigDir?: string;
  localPeerUds?: string;
  localPeerAddr?: string;
  homeDir?: string;
  extraEnv?: Record<string, string>;
}

export async function startDesktopLocalHub(
  hubBin: string,
  prefix = "hydra-e2e-desktop-local-",
  opts: StartDesktopLocalHubOptions = {},
): Promise<DesktopHubHandle> {
  const tmpBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, prefix)));
  const dataDir = path.join(tmpDir, "desktop-data");
  const isolatedHomeDir = opts.homeDir ?? path.join(tmpDir, "home");
  fs.mkdirSync(isolatedHomeDir, { recursive: true });
  const tokenFile = path.join(tmpDir, "launch.token");
  const logPath = path.join(tmpDir, "hub.log");
  const port = await findFreeLoopbackPort();
  const hubUrl = `http://127.0.0.1:${port}`;

  const args = [
    "serve",
    "--desktop-local",
    "--addr",
    `127.0.0.1:${port}`,
    "--public-url",
    hubUrl,
    "--desktop-data-dir",
    dataDir,
    "--desktop-token-file",
    tokenFile,
  ];
  if (opts.agentConfigDir) {
    args.push("--desktop-agent-config-dir", opts.agentConfigDir);
  }
  if (opts.localPeerUds) {
    args.push("--desktop-local-peer-uds", opts.localPeerUds);
  }
  if (opts.localPeerAddr) {
    args.push("--desktop-local-peer-addr", opts.localPeerAddr);
  }

  const envOverrides: Record<string, string> = {
    ...(opts.extraEnv ?? {}),
    HOME: isolatedHomeDir,
  };
  const fd = fs.openSync(logPath, "a");
  const proc = spawn(hubBin, args, {
    cwd: REPO_ROOT,
    env: buildSanitizedQAEnv(envOverrides),
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  fs.closeSync(fd);

  try {
    await waitForHealthz(hubUrl);
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    if (!token) {
      throw new Error("desktop launch token file is empty");
    }
    return {
      hubUrl,
      dataDir,
      tokenFile,
      token,
      logPath,
      proc,
      stop: async () => {
        if (proc.pid) {
          await killProcessGroup(proc.pid);
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    if (proc.pid) {
      await killProcessGroup(proc.pid);
    }
    const logTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`Failed to start desktop-local hub: ${String(err)}\n${logTail}`);
  }
}

const BIN_BUILD_LOCK_STALE_MS = 120_000;
const BIN_BUILD_LOCK_WAIT_MS = 120_000;

/**
 * Computes a deterministic, worktree-isolated binary cache directory keyed by
 * the canonical path of `repoRoot` (`hydra-e2e-bins-<sha256-12>`), preventing
 * parallel QA runs in distinct git worktrees from overwriting each other's
 * compiled `hub`/`agent-server`/`hydra`/`fake-acp` binaries.
 */
export function resolveWorktreeBinCacheDir(repoRoot: string = REPO_ROOT): string {
  const canonicalRoot = fs.existsSync(repoRoot)
    ? fs.realpathSync(repoRoot)
    : path.resolve(repoRoot);
  const hash = crypto
    .createHash("sha256")
    .update(canonicalRoot)
    .digest("hex")
    .slice(0, 12);
  return path.join(os.tmpdir(), `hydra-e2e-bins-${hash}`);
}

function sleepSync(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function withDirLockSync<T>(lockDir: string, fn: () => T): T {
  const deadline = Date.now() + BIN_BUILD_LOCK_WAIT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > BIN_BUILD_LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for QA binary build lock at ${lockDir}`);
      }
      sleepSync(100);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

export function ensureQABinariesDir(): string {
  const prebuiltDir = process.env.HYDRA_QA_BIN_DIR?.trim() ?? "";
  if (prebuiltDir && hasPrebuiltBinaries(prebuiltDir)) {
    return prebuiltDir;
  }
  const worktreeDir = resolveWorktreeBinCacheDir(REPO_ROOT);
  const skipBuild = process.env.HYDRA_QA_SKIP_BUILD === "1";
  if (skipBuild && hasPrebuiltBinaries(worktreeDir)) {
    return worktreeDir;
  }
  return withDirLockSync(`${worktreeDir}.lock`, () => {
    if (skipBuild && hasPrebuiltBinaries(worktreeDir)) {
      return worktreeDir;
    }
    const stageDir = `${worktreeDir}.stage-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      buildQABinaries(stageDir, { skipWebBuild: skipBuild });
      fs.mkdirSync(worktreeDir, { recursive: true });
      const ext = process.platform === "win32" ? ".exe" : "";
      for (const name of REQUIRED_QA_BINARIES) {
        fs.renameSync(
          path.join(stageDir, `${name}${ext}`),
          path.join(worktreeDir, `${name}${ext}`),
        );
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    return worktreeDir;
  });
}

export function ensureDesktopHubBinary(): string {
  const binDir = ensureQABinariesDir();
  const binName = process.platform === "win32" ? "hub.exe" : "hub";
  return path.join(binDir, binName);
}

export { findFreeLoopbackPort };
