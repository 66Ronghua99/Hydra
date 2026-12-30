import { spawn, type ChildProcess } from "node:child_process";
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

export async function startDesktopLocalHub(
  hubBin: string,
  prefix = "hydra-e2e-desktop-local-",
): Promise<DesktopHubHandle> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(tmpDir, "desktop-data");
  const tokenFile = path.join(tmpDir, "launch.token");
  const logPath = path.join(tmpDir, "hub.log");
  const port = await findFreeLoopbackPort();
  const hubUrl = `http://127.0.0.1:${port}`;

  const fd = fs.openSync(logPath, "a");
  const proc = spawn(
    hubBin,
    [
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
    ],
    {
      cwd: REPO_ROOT,
      env: buildSanitizedQAEnv(),
      detached: true,
      stdio: ["ignore", fd, fd],
    },
  );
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

export function ensureDesktopHubBinary(): string {
  const prebuiltDir = process.env.HYDRA_QA_BIN_DIR?.trim() ?? "";
  const binName = process.platform === "win32" ? "hub.exe" : "hub";
  if (prebuiltDir && hasPrebuiltBinaries(prebuiltDir)) {
    return path.join(prebuiltDir, binName);
  }
  const sharedDir = path.join(os.tmpdir(), "hydra-e2e-desktop-local-bins");
  const hubBin = path.join(sharedDir, binName);
  if (!fs.existsSync(hubBin) || process.env.HYDRA_QA_SKIP_BUILD !== "1") {
    buildQABinaries(sharedDir, { skipWebBuild: process.env.HYDRA_QA_SKIP_BUILD === "1" });
  }
  return hubBin;
}
