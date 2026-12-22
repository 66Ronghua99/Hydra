import { describe, expect, it, vi } from "vitest";
import type { SessionSummary, SlashCommand } from "@hydra/protocol";
import { translate } from "../i18n/index.js";
import {
  CONTROL_SLASH_COMMAND_SPECS,
  buildControlSlashCommands,
  buildSessionMarkdownExport,
  executeControlSlashCommandAction,
  isZeroArgControlCommand,
  matchEffortOption,
  matchModeOption,
  matchModelOption,
  mergeControlAndCLISlashCommands,
  parseControlSlashCommand,
  type ControlCommandExecutionContext,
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

function makeExecCtx(
  overrides: Partial<ControlCommandExecutionContext> = {}
): ControlCommandExecutionContext {
  const session: SessionSummary = {
    machine_id: "m-1",
    agent_type: "agy",
    project_id: "p-1",
    project_name: "Hydra",
    project_path: "/tmp/Hydra",
    is_git_repo: true,
    session_id: "sess-1",
    title: "Baseline",
    status: "idle",
    control_mode: "native",
    last_content_seq: 2,
    last_read_seq: 2,
    has_unread: false,
    watched: false,
    last_completed_at: 1700000000,
  };
  return {
    session,
    effectiveSession: session,
    liveConfig: {
      available_models: [{ id: "gpt-5", name: "GPT-5" }],
      available_efforts: ["low", "high"],
      available_agent_modes: [{ id: "plan", name: "Plan Mode" }],
    },
    messages: [{ role: "user", markdown: "hello", timestamp: 1700000000 }],
    machineReadOnly: false,
    machineOffline: false,
    isNativeControl: true,
    isActiveTurn: false,
    forkBusy: false,
    vaultUnlocked: true,
    hasOpenNewSession: true,
    t: (key, params) => translate("en", key, params),
    setErr: vi.fn(),
    showNotice: vi.fn(),
    requestUnlock: vi.fn(),
    startEditTitle: vi.fn(),
    renameSession: vi.fn(async () => true),
    forkFrom: vi.fn(async () => true),
    openRewind: vi.fn(),
    openNewSession: vi.fn(),
    openDiff: vi.fn(),
    togglePin: vi.fn(),
    toggleWatch: vi.fn(async () => true),
    updateSessionConfig: vi.fn(async () => true),
    downloadMarkdown: vi.fn(),
    ...overrides,
  };
}

describe("executeControlSlashCommandAction guards & notice honesty", () => {
  it("suppresses success notices when /watch, /model, /effort, or /mode RPC fails or aborts", async () => {
    for (const raw of ["/watch", "/model gpt-5", "/effort high", "/mode plan"]) {
      const ctx = makeExecCtx({
        toggleWatch: vi.fn(async () => false),
        updateSessionConfig: vi.fn(async () => false),
      });
      const res = await executeControlSlashCommandAction(parseControlSlashCommand(raw)!, ctx);
      expect(res.clearInput).toBe(true);
      expect(ctx.showNotice).not.toHaveBeenCalled();
    }

    for (const raw of ["/watch", "/model gpt-5", "/effort high", "/mode plan"]) {
      const ctx = makeExecCtx({
        toggleWatch: vi.fn(async () => true),
        updateSessionConfig: vi.fn(async () => true),
      });
      await executeControlSlashCommandAction(parseControlSlashCommand(raw)!, ctx);
      expect(ctx.showNotice).toHaveBeenCalledTimes(1);
    }
  });

  it("blocks /watch, /model, /effort, /mode, /pin, /rename when machine is offline without clearing input", async () => {
    for (const raw of ["/watch", "/model gpt-5", "/effort high", "/mode plan", "/pin", "/rename New"]) {
      const ctx = makeExecCtx({ machineOffline: true });
      const res = await executeControlSlashCommandAction(parseControlSlashCommand(raw)!, ctx);
      expect(res.clearInput).toBe(false);
      expect(ctx.setErr).toHaveBeenCalledWith("Machine is offline");
      expect(ctx.showNotice).not.toHaveBeenCalled();
      expect(ctx.toggleWatch).not.toHaveBeenCalled();
      expect(ctx.updateSessionConfig).not.toHaveBeenCalled();
      expect(ctx.renameSession).not.toHaveBeenCalled();
    }
  });

  it("preserves composer input and prompts unlock when vault is locked for write control commands", async () => {
    for (const raw of ["/rename Long Draft Title", "/fork", "/model gpt-5", "/effort high", "/mode plan"]) {
      const ctx = makeExecCtx({ vaultUnlocked: false });
      const res = await executeControlSlashCommandAction(parseControlSlashCommand(raw)!, ctx);
      expect(res.clearInput).toBe(false);
      expect(ctx.requestUnlock).toHaveBeenCalledTimes(1);
      expect(ctx.renameSession).not.toHaveBeenCalled();
      expect(ctx.forkFrom).not.toHaveBeenCalled();
      expect(ctx.updateSessionConfig).not.toHaveBeenCalled();
      expect(ctx.showNotice).not.toHaveBeenCalled();
    }
  });

  it("enforces offline, native-control, active-turn, and re-entrancy guards on /fork", async () => {
    const offlineCtx = makeExecCtx({ machineOffline: true });
    expect(
      await executeControlSlashCommandAction(parseControlSlashCommand("/fork")!, offlineCtx)
    ).toEqual({ clearInput: false });
    expect(offlineCtx.forkFrom).not.toHaveBeenCalled();

    const nonNativeCtx = makeExecCtx({ isNativeControl: false });
    await executeControlSlashCommandAction(parseControlSlashCommand("/fork")!, nonNativeCtx);
    expect(nonNativeCtx.setErr).toHaveBeenCalledWith("Switch to Native Takeover to fork session");
    expect(nonNativeCtx.forkFrom).not.toHaveBeenCalled();

    const activeTurnCtx = makeExecCtx({ isActiveTurn: true });
    await executeControlSlashCommandAction(parseControlSlashCommand("/fork")!, activeTurnCtx);
    expect(activeTurnCtx.setErr).toHaveBeenCalledWith(
      "Wait for current turn to finish before forking"
    );
    expect(activeTurnCtx.forkFrom).not.toHaveBeenCalled();

    const busyCtx = makeExecCtx({ forkBusy: true });
    await executeControlSlashCommandAction(parseControlSlashCommand("/fork")!, busyCtx);
    expect(busyCtx.forkFrom).not.toHaveBeenCalled();

    const okCtx = makeExecCtx();
    await executeControlSlashCommandAction(parseControlSlashCommand("/fork")!, okCtx);
    expect(okCtx.forkFrom).toHaveBeenCalledTimes(1);
  });

  it("enforces offline, native-control, active-turn, and message guards on /rewind", async () => {
    const offlineCtx = makeExecCtx({ machineOffline: true });
    expect(
      await executeControlSlashCommandAction(parseControlSlashCommand("/rewind")!, offlineCtx)
    ).toEqual({ clearInput: false });
    expect(offlineCtx.openRewind).not.toHaveBeenCalled();

    const nonNativeCtx = makeExecCtx({ isNativeControl: false });
    await executeControlSlashCommandAction(parseControlSlashCommand("/rewind")!, nonNativeCtx);
    expect(nonNativeCtx.setErr).toHaveBeenCalledWith("Switch to Native Takeover to rewind session");
    expect(nonNativeCtx.openRewind).not.toHaveBeenCalled();

    const activeTurnCtx = makeExecCtx({ isActiveTurn: true });
    await executeControlSlashCommandAction(parseControlSlashCommand("/rewind")!, activeTurnCtx);
    expect(activeTurnCtx.setErr).toHaveBeenCalledWith(
      "Wait for current turn to finish before rewinding"
    );
    expect(activeTurnCtx.openRewind).not.toHaveBeenCalled();

    const emptyCtx = makeExecCtx({ messages: [] });
    await executeControlSlashCommandAction(parseControlSlashCommand("/rewind")!, emptyCtx);
    expect(emptyCtx.setErr).toHaveBeenCalledWith(
      "No rewindable user messages available in this session yet"
    );
    expect(emptyCtx.openRewind).not.toHaveBeenCalled();

    const okCtx = makeExecCtx();
    await executeControlSlashCommandAction(parseControlSlashCommand("/rewind")!, okCtx);
    expect(okCtx.openRewind).toHaveBeenCalledWith(okCtx.messages[0]);
  });

  it("filters permission-overlapping modes from /mode and maps /mode off|default to agent_mode:''", async () => {
    const modeCtx = makeExecCtx({
      liveConfig: {
        available_models: [],
        available_efforts: [],
        available_agent_modes: [
          { id: "default", name: "Default" },
          { id: "auto", name: "Auto" },
          { id: "yolo", name: "Yolo" },
          { id: "plan", name: "Plan" },
        ],
      },
    });

    // Listing `/mode` excludes permission modes (default/auto/yolo) and shows `plan, off`.
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode")!, modeCtx);
    expect(modeCtx.showNotice).toHaveBeenCalledWith(expect.stringContaining("plan, off"));
    expect(modeCtx.showNotice).not.toHaveBeenCalledWith(expect.stringContaining("auto"));

    // `/mode auto` and other permission-overlapping terms direct the user to the permission selector.
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode auto")!, modeCtx);
    expect(modeCtx.setErr).toHaveBeenCalledWith(
      expect.stringContaining("permission selector")
    );
    expect(modeCtx.updateSessionConfig).not.toHaveBeenCalled();

    await executeControlSlashCommandAction(parseControlSlashCommand("/mode full-access")!, modeCtx);
    expect(modeCtx.setErr).toHaveBeenCalledWith(
      expect.stringContaining("permission selector")
    );
    expect(modeCtx.updateSessionConfig).not.toHaveBeenCalled();

    // Non-permission unknown mode still reports unknownMode.
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode bogus")!, modeCtx);
    expect(modeCtx.setErr).toHaveBeenCalledWith(expect.stringContaining('Unknown mode "bogus"'));

    // Even when CLI exposes no non-permission modes (e.g. codex), `/mode auto` still guides to the permission selector.
    const noModeCtx = makeExecCtx({
      liveConfig: { available_models: [], available_efforts: [], available_agent_modes: [] },
    });
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode auto")!, noModeCtx);
    expect(noModeCtx.setErr).toHaveBeenCalledWith(
      expect.stringContaining("permission selector")
    );

    // `/mode plan` enables plan mode.
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode plan")!, modeCtx);
    expect(modeCtx.updateSessionConfig).toHaveBeenCalledWith({ agent_mode: "plan" });

    // `/mode off` and `/mode default` both send `{ agent_mode: "" }` to restore permission-aligned mode.
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode off")!, modeCtx);
    expect(modeCtx.updateSessionConfig).toHaveBeenCalledWith({ agent_mode: "" });
    await executeControlSlashCommandAction(parseControlSlashCommand("/mode default")!, modeCtx);
    expect(modeCtx.updateSessionConfig).toHaveBeenCalledWith({ agent_mode: "" });
  });
});
