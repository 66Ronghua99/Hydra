import { defineConfig } from "@playwright/test";

function resolveWorkers(): number {
  const raw = process.env.HYDRA_E2E_WORKERS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return process.env.CI ? 2 : 3;
}

/**
 * Registers the opt-in `webkit` (WKWebView-aligned) project only when explicitly
 * requested via `--project=webkit` / `--project webkit` or `HYDRA_E2E_WEBKIT=1`.
 * Propagating `HYDRA_E2E_WEBKIT=1` into `process.env` ensures Playwright child
 * worker processes see the same project list while default `pnpm --dir e2e test`
 * stays strictly Chromium-only (zero CI breakage when WebKit is not installed).
 */
function isWebKitProjectRequested(): boolean {
  if (
    process.env.HYDRA_E2E_WEBKIT === "1" ||
    process.env.PLAYWRIGHT_REAL_WEBKIT === "1"
  ) {
    return true;
  }
  const argv = process.argv;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--project=webkit" || (arg === "--project" && argv[i + 1] === "webkit")) {
      process.env.HYDRA_E2E_WEBKIT = "1";
      return true;
    }
  }
  return false;
}

export default defineConfig({
  testDir: "./tests",
  globalSetup: "./src/global-setup.ts",
  fullyParallel: false,
  workers: resolveWorkers(),
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: {
    timeout: 20_000,
  },
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "../artifacts/qa/playwright-report" }],
  ],
  outputDir: "../artifacts/qa/test-results",
  use: {
    headless: true,
    viewport: { width: 1440, height: 900 },
    screenshot: "only-on-failure",
    trace: "on-first-retry",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { browserName: "chromium" },
    },
    ...(isWebKitProjectRequested()
      ? [
          {
            name: "webkit",
            use: { browserName: "webkit" as const },
            testMatch: [
              "**/chat-sync.spec.ts",
              "**/native-shell-capabilities.spec.ts",
              "**/workroom-feed-filter.spec.ts",
              "**/workroom-feed-nav.spec.ts",
              "**/workroom-lead-staffing.spec.ts",
              "**/workroom-settings-lifecycle.spec.ts",
              "**/workroom-virtualizer-jump.spec.ts",
              "**/p2p-resilience-stress.spec.ts",
              "**/workbench-tab-drag.spec.ts",
            ],
          },
        ]
      : []),
  ],
});
