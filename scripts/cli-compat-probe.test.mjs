import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildIsolatedEnv,
  buildRegistryUrl,
  checkHelpContract,
  classifyBump,
  compareSemver,
  extractSemver,
  fetchRegistryLatestVersion,
  hasRequiredHelpFlag,
  renderMarkdownReport,
  runProtocolProbe,
  runSentinel,
  sanitizeText,
  validateRegistryUrl,
} from "./cli-compat-probe.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = path.join(__dirname, "cli-compat-baseline.json");

function createFakeExecutable(dir, name, jsSource) {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${jsSource}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("baseline JSON schema", () => {
  it("contains all 6 public CLIs and explicitly marks agy as skipped", () => {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    assert.equal(baseline.schema_version, 1);
    assert.ok(baseline.skipped_proprietary_clis?.agy?.reason);
    const ids = Object.keys(baseline.clis);
    assert.deepEqual(ids.sort(), [
      "claude",
      "codex",
      "kimi-code",
      "omp",
      "opencode",
      "qwen-code",
    ]);
    for (const [id, spec] of Object.entries(baseline.clis)) {
      assert.ok(["npm", "pypi", "installer"].includes(spec.registry), `${id} invalid registry`);
      assert.ok(extractSemver(spec.baseline_version), `${id} baseline_version must be semver`);
      assert.ok(Array.isArray(spec.required_help_flags) && spec.required_help_flags.length > 0);
      assert.ok(["acp", "codex-app-server", "claude-stream-json"].includes(spec.probe_type));
      if (spec.registry === "installer") {
        assert.ok(typeof spec.installer_unix === "string" && spec.installer_unix.startsWith("https://"), `${id} installer_unix must be https URL`);
      }
    }
  });
});

describe("semver parsing & bump classification", () => {
  it("extracts semver from realistic CLI version outputs", () => {
    assert.equal(extractSemver("codex-cli 0.180.0")?.normalized, "0.180.0");
    assert.equal(extractSemver("2.1.358 (Claude Code)")?.normalized, "2.1.358");
    assert.equal(extractSemver("kimi, version 1.52.0")?.normalized, "1.52.0");
    assert.equal(extractSemver("\u001b[32mv19.8.14-rc.1+build.9\u001b[0m")?.normalized, "19.8.14-rc.1");
    assert.equal(extractSemver("unknown dev build"), null);
    assert.equal(extractSemver(""), null);
  });

  it("compares semver including prerelease precedence", () => {
    assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
    assert.equal(compareSemver("1.2.3", "1.2.4"), -1);
    assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
    assert.equal(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.2"), -1);
    assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
    assert.equal(compareSemver("bad", "1.0.0"), null);
  });

  it("classifies major / minor / patch / none / unknown bumps", () => {
    assert.equal(classifyBump("1.2.3", "2.0.0"), "major");
    assert.equal(classifyBump("0.180.0", "1.0.0"), "major");
    assert.equal(classifyBump("1.2.3", "1.3.0"), "minor");
    assert.equal(classifyBump("1.2.3", "1.2.4"), "patch");
    assert.equal(classifyBump("1.2.3", "1.2.3"), "none");
    assert.equal(classifyBump("1.2.3", "1.2.2"), "none");
    assert.equal(classifyBump("1.2.3", "not-a-version"), "unknown");
    assert.equal(classifyBump("not-a-version", "1.2.4"), "unknown");
  });
});

describe("registry allowlist, redirects, and 1 MiB cap", () => {
  it("builds official registry URLs and blocks disallowed hosts / http downgrade", () => {
    assert.equal(
      buildRegistryUrl("npm", "@openai/codex"),
      "https://registry.npmjs.org/%40openai%2Fcodex/latest",
    );
    assert.equal(
      buildRegistryUrl("pypi", "kimi-cli"),
      "https://pypi.org/pypi/kimi-cli/json",
    );
    assert.throws(
      () => validateRegistryUrl("https://evil.example.com/pkg/latest"),
      /Disallowed registry host/,
    );
    assert.throws(
      () => validateRegistryUrl("http://registry.npmjs.org/pkg/latest"),
      /must use https/,
    );
    assert.throws(
      () => validateRegistryUrl("https://user:pass@registry.npmjs.org/pkg/latest"),
      /embedded credentials/,
    );
    assert.throws(
      () => buildRegistryUrl("npm", "@openai/codex", "https://evil.example.com"),
      /Disallowed registry host/,
    );
  });

  it("parses npm and PyPI mock registry JSON responses", async () => {
    await withMockServer((req, res) => {
      if (req.url === "/npm/%40openai%2Fcodex/latest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "@openai/codex", version: "0.181.0" }));
        return;
      }
      if (req.url === "/pypi/kimi-cli/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ info: { name: "kimi-cli", version: "2.0.0" } }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    }, async (baseUrl) => {
      const npmRes = await fetchRegistryLatestVersion("npm", "@openai/codex", {
        registryOverride: baseUrl,
      });
      assert.equal(npmRes.version, "0.181.0");

      const pypiRes = await fetchRegistryLatestVersion("pypi", "kimi-cli", {
        registryOverride: baseUrl,
      });
      assert.equal(pypiRes.version, "2.0.0");
    });
  });

  it("enforces 1 MiB response body cap even without Content-Length", async () => {
    await withMockServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      // Stream chunks totaling > 1 MiB (no Content-Length header).
      const chunk = "x".repeat(64 * 1024);
      for (let i = 0; i < 18; i++) {
        res.write(chunk);
      }
      res.end();
    }, async (baseUrl) => {
      await assert.rejects(
        () =>
          fetchRegistryLatestVersion("npm", "@openai/codex", {
            registryOverride: baseUrl,
            maxBytes: 1024 * 1024,
          }),
        /exceeds .* byte limit/,
      );
    });
  });

  it("rejects redirects to non-allowlisted external hosts", async () => {
    await withMockServer((_req, res) => {
      res.writeHead(302, { location: "https://attacker.invalid/latest.json" });
      res.end();
    }, async (baseUrl) => {
      await assert.rejects(
        () =>
          fetchRegistryLatestVersion("npm", "@openai/codex", {
            registryOverride: baseUrl,
          }),
        /Disallowed registry host/,
      );
    });
  });
});

describe("--help flag contract checks", () => {
  it("matches exact flag/subcommand tokens without substring false positives", () => {
    assert.equal(hasRequiredHelpFlag("  acp   Run ACP server", "acp"), true);
    assert.equal(hasRequiredHelpFlag("  workspace-write mode", "acp"), false);
    assert.equal(hasRequiredHelpFlag("  --acp   Enable ACP mode", "--acp"), true);
    assert.equal(hasRequiredHelpFlag("  --acp-legacy", "--acp"), false);
    assert.equal(hasRequiredHelpFlag("  --input-format <fmt>", "--input-format"), true);
  });

  it("passes when all required flags are present and fails cleanly when missing", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-help-test-"));
    try {
      const goodBin = createFakeExecutable(
        tmp,
        "fake-good",
        `console.log("Usage: fake\\n  --stdio   Use stdio transport\\n  acp   Run ACP\\n");`,
      );
      const badBin = createFakeExecutable(
        tmp,
        "fake-bad",
        `console.log("Usage: fake\\n  --http-only   HTTP mode\\n");`,
      );
      const env = buildIsolatedEnv(path.join(tmp, "home"));

      const passRes = await checkHelpContract(
        goodBin,
        { help_args: ["--help"], required_help_flags: ["--stdio", "acp"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(passRes.ok, true);
      assert.deepEqual(passRes.missing_flags, []);

      const failRes = await checkHelpContract(
        badBin,
        { help_args: ["--help"], required_help_flags: ["--stdio", "acp"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(failRes.ok, false);
      assert.deepEqual(failRes.missing_flags, ["--stdio", "acp"]);
      assert.match(failRes.error, /Missing required --help flags/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("keyless stdio protocol probes & process isolation", () => {
  it("strips sensitive env vars and isolates HOME for child processes", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-env-test-"));
    const prevKey = process.env.OPENAI_API_KEY;
    const prevGh = process.env.GH_TOKEN;
    process.env.OPENAI_API_KEY = "sk-should-never-leak-1234567890";
    process.env.GH_TOKEN = "ghp_shouldneverleak1234567890";
    try {
      const isoHome = path.join(tmp, "iso-home");
      const env = buildIsolatedEnv(isoHome);
      assert.equal(env.HOME, isoHome);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.GH_TOKEN, undefined);
      assert.equal(env.HYDRA_NO_SERVICE_CTL, "1");
      assert.equal(existsSync(env.CODEX_HOME), true);
      assert.equal(existsSync(env.OPENCODE_DATA), true);
      assert.equal(existsSync(env.CLAUDE_CONFIG_DIR), true);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGh;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles ACP handshake success, malformed response, RPC error, and timeout cleanup", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-acp-probe-test-"));
    try {
      const env = buildIsolatedEnv(path.join(tmp, "home"));

      const acpOk = createFakeExecutable(
        tmp,
        "fake-acp-ok",
        `
        let buf = "";
        process.stdin.on("data", (d) => {
          buf += d.toString();
          if (buf.includes("\\n")) {
            const req = JSON.parse(buf.trim());
            process.stdout.write("non-json startup banner\\n");
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
            }) + "\\n");
          }
        });
        `,
      );
      const okRes = await runProtocolProbe(
        acpOk,
        { probe_type: "acp", probe_args: ["acp"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.protocol_version, 1);

      const acpBadShape = createFakeExecutable(
        tmp,
        "fake-acp-bad",
        `
        process.stdin.once("data", () => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { unrelated: true } }) + "\\n");
        });
        `,
      );
      const badShapeRes = await runProtocolProbe(
        acpBadShape,
        { probe_type: "acp", probe_args: ["acp"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(badShapeRes.ok, false);
      assert.match(badShapeRes.error, /missing protocolVersion\/agentCapabilities/);

      const acpRpcErr = createFakeExecutable(
        tmp,
        "fake-acp-err",
        `
        process.stdin.once("data", () => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } }) + "\\n");
        });
        `,
      );
      const rpcErrRes = await runProtocolProbe(
        acpRpcErr,
        { probe_type: "acp", probe_args: ["acp"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(rpcErrRes.ok, false);
      assert.match(rpcErrRes.error, /returned error/);

      const acpHang = createFakeExecutable(
        tmp,
        "fake-acp-hang",
        `setInterval(() => {}, 10000);`,
      );
      const hangRes = await runProtocolProbe(
        acpHang,
        { probe_type: "acp", probe_args: ["acp"] },
        { env, cwd: tmp, timeoutMs: 600 },
      );
      assert.equal(hangRes.ok, false);
      assert.equal(hangRes.timed_out, true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles Codex app-server initialize handshake", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-codex-probe-test-"));
    try {
      const env = buildIsolatedEnv(path.join(tmp, "home"));
      const codexOk = createFakeExecutable(
        tmp,
        "fake-codex",
        `
        process.stdin.once("data", (d) => {
          const req = JSON.parse(d.toString().trim());
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { userAgent: "codex-test", platformOs: "linux" }
          }) + "\\n");
        });
        `,
      );
      const res = await runProtocolProbe(
        codexOk,
        { probe_type: "codex-app-server", probe_args: ["app-server", "--stdio"] },
        { env, cwd: tmp, timeoutMs: 3000 },
      );
      assert.equal(res.ok, true);
      assert.ok(res.result_keys.includes("userAgent"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles Claude stream-json flag acceptance and rejects unknown option errors", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-claude-probe-test-"));
    try {
      const env = buildIsolatedEnv(path.join(tmp, "home"));
      const claudeOk = createFakeExecutable(
        tmp,
        "fake-claude-ok",
        `
        if (!process.argv.includes("--permission-prompt-tool")) {
          console.error("missing expected flag");
          process.exit(2);
        }
        process.stdin.resume();
        process.stdin.on("end", () => process.exit(0));
        `,
      );
      const okRes = await runProtocolProbe(
        claudeOk,
        {
          probe_type: "claude-stream-json",
          probe_args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--permission-prompt-tool", "stdio"],
        },
        { env, cwd: tmp, timeoutMs: 3000, claudeGraceMs: 250 },
      );
      assert.equal(okRes.ok, true);

      const claudeBad = createFakeExecutable(
        tmp,
        "fake-claude-bad",
        `
        console.error("error: unknown option '--permission-prompt-tool'");
        process.exit(1);
        `,
      );
      const badRes = await runProtocolProbe(
        claudeBad,
        {
          probe_type: "claude-stream-json",
          probe_args: ["-p", "--permission-prompt-tool", "stdio"],
        },
        { env, cwd: tmp, timeoutMs: 3000, claudeGraceMs: 250 },
      );
      assert.equal(badRes.ok, false);
      assert.match(badRes.error, /rejected stream-json/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("end-to-end runSentinel, sanitization & Markdown report", () => {
  it("sanitizes secrets and local paths from excerpts", () => {
    const dirty = "Failed at /tmp/secret-iso-dir/bin with https://alice:s3cr3t@proxy.local and sk-ant-abcdefghijklmnop";
    const clean = sanitizeText(dirty, ["/tmp/secret-iso-dir"]);
    assert.ok(!clean.includes("/tmp/secret-iso-dir"));
    assert.ok(!clean.includes("s3cr3t"));
    assert.ok(!clean.includes("sk-ant-abcdefghijklmnop"));
    assert.ok(clean.includes("<isolated-dir>"));
    assert.ok(clean.includes("https://***:***@proxy.local"));
    assert.ok(clean.includes("<redacted-secret>"));
  });

  it("produces warn_major_bump and fail reports cleanly with zero external network", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "hydra-e2e-sentinel-"));
    try {
      const fakeAcp = createFakeExecutable(
        tmp,
        "fake-omp",
        `
        if (process.argv.includes("--version")) { console.log("omp 20.0.0"); process.exit(0); }
        if (process.argv.includes("--help")) { console.log("COMMANDS\\n  acp   Run ACP server\\n"); process.exit(0); }
        process.stdin.once("data", () => {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
        });
        `,
      );

      const miniBaseline = {
        schema_version: 1,
        skipped_proprietary_clis: {
          agy: { display_name: "AGY", reason: "Proprietary installer" },
        },
        clis: {
          omp: {
            display_name: "OMP",
            registry: "npm",
            package: "@oh-my-pi/pi-coding-agent",
            binary: "omp",
            baseline_version: "19.8.14",
            version_args: ["--version"],
            help_args: ["--help"],
            required_help_flags: ["acp"],
            probe_type: "acp",
            probe_args: ["acp"],
          },
          "kimi-code": {
            display_name: "Kimi Code",
            registry: "installer",
            package: "code.kimi.com/kimi-code",
            installer_unix: "https://code.kimi.com/kimi-code/install.sh",
            binary: "kimi",
            baseline_version: "2.10.0",
            version_args: ["--version"],
            help_args: ["--help"],
            required_help_flags: ["acp"],
            probe_type: "acp",
            probe_args: ["acp"],
          },
        },
      };

      await withMockServer((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url.includes("pi-coding-agent")) {
          res.end(JSON.stringify({ version: "20.0.0" }));
        } else {
          res.end(JSON.stringify({ info: { version: "1.52.1" } }));
        }
      }, async (baseUrl) => {
        // Case 1: Major bump warning only (omp only)
        const warnSummary = await runSentinel(miniBaseline, {
          selectedClis: ["omp"],
          binMap: { omp: fakeAcp },
          registryOverride: baseUrl,
          timeoutMs: 3000,
        });
        assert.equal(warnSummary.overall_status, "warn_major_bump");
        assert.equal(warnSummary.needs_alert, true);
        assert.deepEqual(warnSummary.major_bump_clis, ["omp"]);

        const warnMd = renderMarkdownReport(warnSummary, {
          runUrl: "https://github.com/example/hydra/actions/runs/123",
        });
        assert.match(warnMd, /WARN \(Major Version Bump\)/);
        assert.match(warnMd, /Unverified major version jump: 19\.8\.14 -> 20\.0\.0/);
        assert.match(warnMd, /Skipped Proprietary CLIs/);

        // Case 2: Installer-backed CLI (kimi-code) skips registry HTTP check and runs --help + ACP probe cleanly
        const fakeKimi = createFakeExecutable(
          tmp,
          "fake-kimi",
          `
          if (process.argv.includes("--version")) { console.log("2.10.0"); process.exit(0); }
          if (process.argv.includes("--help")) { console.log("Usage: kimi\\n  acp   Run ACP server\\n"); process.exit(0); }
          process.stdin.once("data", (d) => {
            const req = JSON.parse(d.toString().trim());
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
          });
          `,
        );
        const installerSummary = await runSentinel(miniBaseline, {
          selectedClis: ["kimi-code"],
          binMap: { "kimi-code": fakeKimi },
          registryOverride: baseUrl,
          timeoutMs: 3000,
        });
        assert.equal(installerSummary.overall_status, "pass");
        assert.equal(installerSummary.results[0].registry_check.skipped, true);
        assert.equal(installerSummary.results[0].installed_version, "2.10.0");
        assert.equal(installerSummary.results[0].help_check.ok, true);
        assert.equal(installerSummary.results[0].protocol_probe.ok, true);

        // Case 3: Install error on kimi-code triggers overall fail
        const failSummary = await runSentinel(miniBaseline, {
          binMap: { omp: fakeAcp },
          installErrors: { "kimi-code": "official installer failed: network timeout" },
          registryOverride: baseUrl,
          timeoutMs: 3000,
        });
        assert.equal(failSummary.overall_status, "fail");
        assert.equal(failSummary.needs_alert, true);
        assert.deepEqual(failSummary.failed_clis, ["kimi-code"]);
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
