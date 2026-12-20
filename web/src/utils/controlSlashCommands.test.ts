import { describe, expect, it } from "vitest";
import type { SlashCommand } from "@hydra/protocol";
import {
  CONTROL_SLASH_COMMAND_SPECS,
  buildControlSlashCommands,
  buildSessionMarkdownExport,
  isZeroArgControlCommand,
  matchEffortOption,
  matchModeOption,
  matchModelOption,
  mergeControlAndCLISlashCommands,
  parseControlSlashCommand,
} from "./controlSlashCommands.js";

describe("controlSlashCommands", () => {
  it("builds all 11 localized Hydra control commands in EN and zh-CN", () => {
    const enCmds = buildControlSlashCommands("en");
    const zhCmds = buildControlSlashCommands("zh-CN");

    expect(enCmds).toHaveLength(CONTROL_SLASH_COMMAND_SPECS.length);
    expect(zhCmds).toHaveLength(CONTROL_SLASH_COMMAND_SPECS.length);
    expect(enCmds.every((c) => c.kind === "control")).toBe(true);
    expect(enCmds.map((c) => c.name)).toEqual([
      "rename",
      "fork",
      "rewind",
      "new",
      "diff",
      "pin",
      "watch",
      "export",
      "model",
      "effort",
      "mode",
    ]);

    const enRename = enCmds.find((c) => c.name === "rename")!;
    const zhRename = zhCmds.find((c) => c.name === "rename")!;
    expect(enRename.input_hint).toBe("<title>");
    expect(zhRename.input_hint).toBe("<标题>");
    expect(zhRename.description).toContain("重命名");
  });

  it("merges Hydra control commands with CLI native commands and skills without shadowing them", () => {
    const cli: SlashCommand[] = [
      { name: "compact", description: "Compact context", kind: "command" },
      { name: "review", description: "Review diff", kind: "command" },
      { name: "brainstorming", description: "Design first", kind: "skill" },
    ];
    const merged = mergeControlAndCLISlashCommands(cli, "en");
    expect(merged.some((c) => c.kind === "control" && c.name === "rename")).toBe(true);
    expect(merged.some((c) => c.kind === "command" && c.name === "compact")).toBe(true);
    expect(merged.some((c) => c.kind === "command" && c.name === "review")).toBe(true);
    expect(merged.some((c) => c.kind === "skill" && c.name === "brainstorming")).toBe(true);
  });

  it("parses Hydra control slash commands deterministically and never intercepts CLI commands or paths", () => {
    expect(parseControlSlashCommand("/rename Auth Sprint 13")).toEqual({
      name: "rename",
      args: "Auth Sprint 13",
      raw: "/rename Auth Sprint 13",
    });
    expect(parseControlSlashCommand("  /RENAME  ")).toEqual({
      name: "rename",
      args: "",
      raw: "/RENAME",
    });
    expect(parseControlSlashCommand("/pin")).toEqual({
      name: "pin",
      args: "",
      raw: "/pin",
    });
    expect(parseControlSlashCommand("/model gpt-5.2")).toEqual({
      name: "model",
      args: "gpt-5.2",
      raw: "/model gpt-5.2",
    });

    // Must NOT intercept CLI-native commands, regular prose, or file paths
    expect(parseControlSlashCommand("/compact focus on tests")).toBeNull();
    expect(parseControlSlashCommand("/review")).toBeNull();
    expect(parseControlSlashCommand("/rename/not-a-command")).toBeNull();
    expect(parseControlSlashCommand("/Users/dev/project")).toBeNull();
    expect(parseControlSlashCommand("please run /rename later")).toBeNull();
    expect(parseControlSlashCommand("")).toBeNull();
  });

  it("distinguishes zero-arg immediate control commands from argument-taking commands", () => {
    for (const zeroArg of ["fork", "rewind", "new", "diff", "pin", "watch", "export"]) {
      expect(isZeroArgControlCommand({ kind: "control", name: zeroArg })).toBe(true);
    }
    for (const withArg of ["rename", "model", "effort", "mode"]) {
      expect(isZeroArgControlCommand({ kind: "control", name: withArg })).toBe(false);
    }
    expect(isZeroArgControlCommand({ kind: "command", name: "pin" })).toBe(false);
    expect(isZeroArgControlCommand({ kind: "skill", name: "diff" })).toBe(false);
  });

  it("matches model, effort, and mode options case-insensitively by id or display name", () => {
    const models = [
      { id: "gemini-4-neon", name: "Gemini 4 Neon" },
      { id: "gpt-5", name: "GPT-5" },
    ];
    expect(matchModelOption("GEMINI-4-NEON", models)?.id).toBe("gemini-4-neon");
    expect(matchModelOption("gpt-5", models)?.id).toBe("gpt-5");
    expect(matchModelOption("Gemini 4 Neon", models)?.id).toBe("gemini-4-neon");
    expect(matchModelOption("nonexistent", models)).toBeNull();

    expect(matchEffortOption("HIGH", ["low", "medium", "high"])).toBe("high");
    expect(matchEffortOption("ultra", ["low", "high"])).toBeNull();

    const modes = [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan Mode" },
    ];
    expect(matchModeOption("PLAN", modes)?.id).toBe("plan");
    expect(matchModeOption("plan mode", modes)?.id).toBe("plan");
    expect(matchModeOption("unknown", modes)).toBeNull();
  });

  it("formats Markdown session export cleanly with safe filename slug", () => {
    const out = buildSessionMarkdownExport(
      {
        title: "Auth & Rename: Sprint #13!",
        session_id: "sess_abc123456789",
        agent_type: "agy",
        project_name: "Hydra",
        project_path: "/Users/dev/Hydra",
      },
      [
        { role: "user", markdown: "Hello agent", timestamp: 1700000000 },
        { role: "assistant", markdown: "Done!", timestamp: 1700000010 },
      ]
    );
    expect(out.filename).toBe("hydra-auth-rename-sprint-13-sess_abc1234.md");
    expect(out.markdown).toContain("# Auth & Rename: Sprint #13!");
    expect(out.markdown).toContain("- **Agent**: `agy`");
    expect(out.markdown).toContain("## User (2023-11-14T22:13:20.000Z)");
    expect(out.markdown).toContain("Hello agent");
    expect(out.markdown).toContain("## Assistant (2023-11-14T22:13:30.000Z)");
    expect(out.markdown).toContain("Done!");
  });
});
