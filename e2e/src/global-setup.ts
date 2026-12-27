import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildQABinaries, hasPrebuiltBinaries } from "./qa-env.js";

/**
 * Playwright globalSetup: pre-builds the web bundle and all 4 Go binaries once
 * per test run into an isolated temporary bin directory exported via
 * HYDRA_QA_BIN_DIR so parallel workers and standalone CLI specs reuse the same
 * artifacts with zero redundant rebuilds.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const existingBinDir = process.env.HYDRA_QA_BIN_DIR?.trim();
  if (existingBinDir && hasPrebuiltBinaries(existingBinDir)) {
    return async () => {
      // Externally supplied HYDRA_QA_BIN_DIR is owned by the caller.
    };
  }

  const tmpBase = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const rawBinDir = fs.mkdtempSync(path.join(tmpBase, "hydra-qa-bin-"));
  const binDir = fs.realpathSync(rawBinDir);

  try {
    buildQABinaries(binDir, {
      skipWebBuild: process.env.HYDRA_QA_SKIP_BUILD === "1",
    });
  } catch (err) {
    fs.rmSync(binDir, { recursive: true, force: true });
    throw err;
  }

  process.env.HYDRA_QA_BIN_DIR = binDir;

  return async () => {
    fs.rmSync(binDir, { recursive: true, force: true });
  };
}
