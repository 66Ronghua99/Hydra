import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { findFreeLoopbackPort } from "./desktop-hub.js";
import { buildSanitizedQAEnv, isPidAlive, killProcessGroup, REPO_ROOT } from "./qa-env.js";

async function hardKillProcessGroup(pid: number, timeoutMs = 5_000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (isPidAlive(pid)) {
    throw new Error(`Peer node process ${pid} still alive after SIGKILL`);
  }
}

/** Allocates a free ephemeral UDP port on 127.0.0.1 for isolated sandbox mDNS tests. */
export async function findFreeLoopbackUDPPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    sock.on("error", reject);
    sock.bind(0, "127.0.0.1", () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
  });
}

// Valid 1x1 blue PNG for real HYB1 binary image preview over TLS /ws/peer.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC";

function binPath(binDir: string, name: string): string {
  return path.join(binDir, process.platform === "win32" ? `${name}.exe` : name);
}

/**
 * Probes GET https://127.0.0.1:<port>/peer/info using a scoped self-signed
 * loopback TLS agent without mutating global Node TLS verification settings.
 */
export async function probeLoopbackPeerInfo(
  port: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/peer/info",
        method: "GET",
        rejectUnauthorized: false,
        timeout: 4_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("peer/info probe timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function waitForPeerNodeReady(
  port: number,
  adminEndpointPath: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (fs.existsSync(adminEndpointPath)) {
      try {
        const res = await probeLoopbackPeerInfo(port);
        if (res.status === 200) return;
        lastErr = `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    } else {
      lastErr = `waiting for ${adminEndpointPath}`;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for peer node on 127.0.0.1:${port} (${lastErr})`);
}

export interface StandalonePeerNodeOptions {
  machineId: string;
  machineName: string;
  projectName: string;
  seedSampleImage?: boolean;
  extraEnv?: Record<string, string>;
  /**
   * When set, seeds a legacy pre-P2P config.yaml containing `hub_url` + `owner_pubkey`
   * and omitting `peer_enabled`, verifying that `--peer-enabled` upgrades legacy nodes cleanly.
   */
  legacyHubUrl?: string;
}

export interface StandalonePeerNodeHandle {
  machineId: string;
  machineName: string;
  rootDir: string;
  homeDir: string;
  configDir: string;
  workspaceRoot: string;
  projectDir: string;
  peerPort: number;
  peerAddr: string;
  adminEndpointPath: string;
  logPath: string;
  proc: ChildProcess;
  /**
   * Abruptly terminates `agent-server --peer-enabled` (preserving `configDir`,
   * paired controller state, transcripts, and `peerPort` on disk) to simulate
   * a mid-session node crash / unexpected host restart.
   */
  crash: () => Promise<void>;
  /**
   * Respawns `agent-server --peer-enabled` in-place using the preserved
   * `configDir` and `peerPort`, waiting until `/peer/info` returns 200 OK.
   */
  restart: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Starts a real standalone `agent-server --peer-enabled` process in an isolated
 * temp directory under /tmp (keeping macOS UDS paths short) with `fake-acp`.
 */
export async function startStandalonePeerNode(
  binDir: string,
  opts: StandalonePeerNodeOptions,
): Promise<StandalonePeerNodeHandle> {
  const tmpBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, "hp2p-")));
  const homeDir = path.join(rootDir, "home");
  const configDir = path.join(rootDir, "cfg");
  const workspaceRoot = path.join(rootDir, "ws");
  const projectDir = path.join(workspaceRoot, opts.projectName);
  const agyBrainDir = path.join(rootDir, "agy-brain");
  const tmuxDir = path.join(rootDir, "tmux");
  const emptyDir = path.join(rootDir, "empty");
  const logPath = path.join(rootDir, "agent.log");

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(agyBrainDir, { recursive: true });
  fs.mkdirSync(tmuxDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });

  fs.writeFileSync(
    path.join(projectDir, "README.md"),
    `# ${opts.machineName}\n\nSeeded project for live P2P E2E.\n`,
    "utf8",
  );
  if (opts.seedSampleImage) {
    fs.writeFileSync(
      path.join(projectDir, "logo.png"),
      Buffer.from(SAMPLE_PNG_BASE64, "base64"),
    );
  }

  const peerPort = await findFreeLoopbackPort();
  const peerAddr = `127.0.0.1:${peerPort}`;
  const fakeAcpBin = binPath(binDir, "fake-acp");
  const agentServerBin = binPath(binDir, "agent-server");

  const cfgDoc: Record<string, unknown> = {
    machine_id: opts.machineId,
    machine_name: opts.machineName,
    mode: "control",
    peer_listen: peerAddr,
    peer_discoverable: true,
    allowed_roots: [workspaceRoot],
    enabled_clis: ["agy"],
    accounts: {
      enabled: false,
      default_keepalive: false,
    },
    cli_policies: {
      agy: {
        default_permission: "default",
        allow_full_access: false,
        binary_path: fakeAcpBin,
      },
    },
  };
  if (opts.legacyHubUrl) {
    cfgDoc.hub_url = opts.legacyHubUrl;
    cfgDoc.owner_pubkey = crypto.randomBytes(32).toString("base64");
    // Pre-existing legacy config.yaml also has a 32-byte Ed25519 seed machine.key on disk.
    const seed = crypto.randomBytes(32);
    fs.writeFileSync(path.join(configDir, "machine.key"), `${seed.toString("base64")}\n`, {
      mode: 0o600,
    });
  } else {
    cfgDoc.peer_enabled = true;
  }
  fs.writeFileSync(path.join(configDir, "config.yaml"), YAML.stringify(cfgDoc), {
    mode: 0o600,
  });

  const adminEndpointPath = path.join(
    configDir,
    process.platform === "win32" ? "peer-admin.json" : "peer-admin.sock",
  );

  const env = buildSanitizedQAEnv({
    ...(opts.extraEnv ?? {}),
    HOME: homeDir,
    TMUX_TMPDIR: tmuxDir,
    HYDRA_AGY_BRAIN_DIR: agyBrainDir,
    HYDRA_ORCA_AGY_SESSIONS_DIR: "off",
    HYDRA_CODEX_SESSIONS_DIR: emptyDir,
    HYDRA_OMP_SESSIONS_DIR: emptyDir,
    HYDRA_KIMI_DIR: emptyDir,
  });
  let activePid: number | null = null;

  const spawnNodeProcess = (): ChildProcess => {
    const fd = fs.openSync(logPath, "a");
    const child = spawn(
      agentServerBin,
      [
        "serve",
        "--config-dir",
        configDir,
        "--peer-enabled",
        "--peer-listen",
        peerAddr,
        "--peer-discoverable=true",
      ],
      {
        cwd: REPO_ROOT,
        env,
        detached: true,
        stdio: ["ignore", fd, fd],
      },
    );
    fs.closeSync(fd);
    const childPid = child.pid ?? null;
    activePid = childPid;
    child.once("exit", () => {
      if (activePid === childPid) {
        activePid = null;
      }
    });
    return child;
  };

  let currentProc = spawnNodeProcess();

  const takeActivePid = (): number | null => {
    const pid = activePid;
    activePid = null;
    return pid !== null && Number.isInteger(pid) && pid > 1 ? pid : null;
  };

  const terminateCurrent = async (mode: "graceful" | "hard"): Promise<void> => {
    const pid = takeActivePid();
    if (pid !== null) {
      if (mode === "hard") {
        await hardKillProcessGroup(pid);
      } else {
        await killProcessGroup(pid);
      }
    }
    if (fs.existsSync(adminEndpointPath)) {
      fs.rmSync(adminEndpointPath, { force: true });
    }
  };

  const stop = async () => {
    await terminateCurrent("graceful");
    try {
      spawnSync(agentServerBin, ["runtime", "kill-all", "--config-dir", configDir], {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
    } catch {
      // Best-effort cleanup of any detached runtime broker.
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  };

  try {
    await waitForPeerNodeReady(peerPort, adminEndpointPath);
    const handle: StandalonePeerNodeHandle = {
      machineId: opts.machineId,
      machineName: opts.machineName,
      rootDir,
      homeDir,
      configDir,
      workspaceRoot,
      projectDir,
      peerPort,
      peerAddr,
      adminEndpointPath,
      logPath,
      proc: currentProc,
      crash: async () => {
        await terminateCurrent("hard");
      },
      restart: async () => {
        await terminateCurrent("graceful");
        currentProc = spawnNodeProcess();
        handle.proc = currentProc;
        await waitForPeerNodeReady(peerPort, adminEndpointPath);
      },
      stop,
    };
    return handle;
  } catch (err) {
    const tail = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    await stop();
    throw new Error(
      `Failed to start standalone peer node ${opts.machineId}: ${String(err)}\n${tail}`,
    );
  }
}

export interface HydraPairCLIResult {
  code: string;
  pairingUri: string;
  machineId: string;
  machineName: string;
  machinePubKey: string;
  peerListen: string;
}

/**
 * Invokes the real compiled `hydra pair --config-dir <dir> --json` CLI binary
 * against a running standalone peer node and returns the minted 6-digit code,
 * canonical `hydra://pair?v=1&...` URI, and peer status metadata.
 */
export function runHydraPairCLIResult(
  binDir: string,
  node: StandalonePeerNodeHandle,
): HydraPairCLIResult {
  const hydraBin = binPath(binDir, "hydra");
  const res = spawnSync(
    hydraBin,
    ["pair", "--config-dir", node.configDir, "--ttl", "5m", "--json"],
    {
      cwd: REPO_ROOT,
      env: buildSanitizedQAEnv({ HOME: node.homeDir }),
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  if (res.error) {
    throw new Error(`hydra pair spawn failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`hydra pair exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
  const parsed = JSON.parse(res.stdout) as {
    pairing?: { code?: string; active?: boolean };
    pairing_uri?: string;
    status?: {
      machine_id?: string;
      machine_name?: string;
      machine_pubkey?: string;
      peer_listen?: string;
    };
  };
  const code = parsed.pairing?.code?.trim() ?? "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error(`hydra pair returned unexpected payload: ${res.stdout}`);
  }
  const pairingUri = parsed.pairing_uri?.trim() ?? "";
  return {
    code,
    pairingUri,
    machineId: parsed.status?.machine_id?.trim() ?? "",
    machineName: parsed.status?.machine_name?.trim() ?? "",
    machinePubKey: parsed.status?.machine_pubkey?.trim() ?? "",
    peerListen: parsed.status?.peer_listen?.trim() ?? "",
  };
}

/**
 * Invokes the real compiled `hydra pair --config-dir <dir> --json` CLI binary
 * against a running standalone peer node and returns the minted 6-digit code.
 */
export function runHydraPairCLI(binDir: string, node: StandalonePeerNodeHandle): string {
  return runHydraPairCLIResult(binDir, node).code;
}
