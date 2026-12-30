import { describe, expect, it } from "vitest";
import goldenRaw from "../../../internal/agent/cliadmin/testdata/desktop_cli_admin_golden.json";
import type {
  CodingCliInstallProgressEvent,
  CodingCliInstallResult,
  CodingCliUpdatesSnapshot,
} from "./tauriApi";

interface GoldenCliSpecInfo {
  id: string;
  display_name: string;
  binary_names?: string[];
  windows_install_command: string;
  requires_git_bash_on_windows: boolean;
}

interface GoldenCliAdminFixture {
  specs: {
    os: string;
    cli_specs: GoldenCliSpecInfo[];
  };
  snapshot: CodingCliUpdatesSnapshot;
  progress_line: {
    type: "progress";
    event: CodingCliInstallProgressEvent;
  };
  result_line: {
    type: "result";
    result: CodingCliInstallResult;
  };
}

describe("Go <-> Rust <-> Desktop cli-admin golden JSON contract", () => {
  it("matches Desktop Companion tauriApi TypeScript interfaces", () => {
    const parsed = goldenRaw as unknown as GoldenCliAdminFixture;

    expect(parsed.specs.cli_specs.map((s) => s.id)).toEqual([
      "agy",
      "codex",
      "omp",
      "kimi-code",
      "opencode",
      "qwen-code",
      "claude",
    ]);
    const kimi = parsed.specs.cli_specs.find((s) => s.id === "kimi-code");
    expect(kimi?.requires_git_bash_on_windows).toBe(true);
    expect(kimi?.binary_names).toEqual(["kimi", "kimi-code"]);

    expect(parsed.snapshot.platform).toBe("macos");
    expect(parsed.snapshot.proxy_active).toBe(true);
    expect(parsed.snapshot.update_available_count).toBe(1);
    expect(parsed.snapshot.clis[0]).toMatchObject({
      cli: "codex",
      update_available: true,
      bump_kind: "patch",
      check_status: "ok",
      install_strategy: "auto_package",
    });

    expect(parsed.progress_line.type).toBe("progress");
    expect(parsed.progress_line.event.status).toBe("running");

    expect(parsed.result_line.type).toBe("result");
    expect(parsed.result_line.result.ok).toBe(true);
    expect(parsed.result_line.result.status).toBe("succeeded");
    expect(parsed.result_line.result.snapshot?.update_available_count).toBe(0);
  });
});
