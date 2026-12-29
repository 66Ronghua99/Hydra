import type {
  ContentMessage,
  ModeOption,
  ModelOption,
  SessionConfigState,
  SessionSummary,
  SlashCommand,
} from "@hydra/protocol";
import { translate, type Locale, type MessageKey } from "../i18n/index.js";
import {
  filterNonPermissionAgentModes,
  isPermissionOverlappingAgentMode,
} from "./permissionModes.js";

export type ControlSlashCommandName =
  | "rename"
  | "fork"
  | "rewind"
  | "new"
  | "diff"
  | "pin"
  | "watch"
  | "export"
  | "model"
  | "effort"
  | "mode";

export interface ControlSlashCommandSpec {
  name: ControlSlashCommandName;
  takesArg: boolean;
  descKey: MessageKey;
  hintKey?: MessageKey;
}

export const CONTROL_SLASH_COMMAND_SPECS: readonly ControlSlashCommandSpec[] = [
  {
    name: "rename",
    takesArg: true,
    descKey: "chat.ctrlCmd.rename.desc",
    hintKey: "chat.ctrlCmd.rename.hint",
  },
  { name: "fork", takesArg: false, descKey: "chat.ctrlCmd.fork.desc" },
  { name: "rewind", takesArg: false, descKey: "chat.ctrlCmd.rewind.desc" },
  { name: "new", takesArg: false, descKey: "chat.ctrlCmd.new.desc" },
  { name: "diff", takesArg: false, descKey: "chat.ctrlCmd.diff.desc" },
  { name: "pin", takesArg: false, descKey: "chat.ctrlCmd.pin.desc" },
  { name: "watch", takesArg: false, descKey: "chat.ctrlCmd.watch.desc" },
  { name: "export", takesArg: false, descKey: "chat.ctrlCmd.export.desc" },
  {
    name: "model",
    takesArg: true,
    descKey: "chat.ctrlCmd.model.desc",
    hintKey: "chat.ctrlCmd.model.hint",
  },
  {
    name: "effort",
    takesArg: true,
    descKey: "chat.ctrlCmd.effort.desc",
    hintKey: "chat.ctrlCmd.effort.hint",
  },
  {
    name: "mode",
    takesArg: true,
    descKey: "chat.ctrlCmd.mode.desc",
    hintKey: "chat.ctrlCmd.mode.hint",
  },
] as const;

const CONTROL_SPEC_BY_NAME = new Map<string, ControlSlashCommandSpec>(
  CONTROL_SLASH_COMMAND_SPECS.map((spec) => [spec.name, spec])
);

export interface ParsedControlSlashCommand {
  name: ControlSlashCommandName;
  args: string;
  raw: string;
}

export function buildControlSlashCommands(locale: Locale = "en"): SlashCommand[] {
  return CONTROL_SLASH_COMMAND_SPECS.map((spec) => ({
    name: spec.name,
    description: translate(locale, spec.descKey),
    input_hint: spec.hintKey ? translate(locale, spec.hintKey) : undefined,
    kind: "control",
  }));
}

/**
 * Combines Hydra control-plane commands (`kind: "control"`) with CLI-reported
 * native commands (`kind: "command"`) and skills (`kind: "skill"`), never hiding
 * or shadowing CLI native commands like `/compact` or `/review`.
 */
export function mergeControlAndCLISlashCommands(
  cliCommands: ReadonlyArray<SlashCommand>,
  locale: Locale = "en"
): SlashCommand[] {
  const controls = buildControlSlashCommands(locale);
  const seen = new Set<string>(controls.map((c) => `${c.kind}:${c.name.toLowerCase()}`));
  const merged: SlashCommand[] = [...controls];
  for (const cmd of cliCommands) {
    const key = `${cmd.kind}:${cmd.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(cmd);
  }
  return merged;
}

export function isZeroArgControlCommand(cmd: Pick<SlashCommand, "kind" | "name">): boolean {
  if (cmd.kind !== "control") return false;
  const spec = CONTROL_SPEC_BY_NAME.get(cmd.name.toLowerCase());
  return Boolean(spec && !spec.takesArg);
}

/**
 * Parses a leading Hydra control-plane slash command from composer text.
 * Returns null for ordinary text, file paths (`/foo/bar`), or CLI-native commands (`/compact`, `/review`).
 */
export function parseControlSlashCommand(rawInput: string): ParsedControlSlashCommand | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = trimmed.match(/^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const nameLower = match[1].toLowerCase();
  const spec = CONTROL_SPEC_BY_NAME.get(nameLower);
  if (!spec) return null;
  return {
    name: spec.name,
    args: (match[2] ?? "").trim(),
    raw: trimmed,
  };
}

export function matchModelOption(
  arg: string,
  models: ReadonlyArray<ModelOption>
): ModelOption | null {
  const q = arg.trim().toLowerCase();
  if (!q) return null;
  return (
    models.find((m) => m.id.toLowerCase() === q) ??
    models.find((m) => m.name.toLowerCase() === q) ??
    null
  );
}

export function matchEffortOption(
  arg: string,
  efforts: ReadonlyArray<string>
): string | null {
  const q = arg.trim().toLowerCase();
  if (!q) return null;
  return efforts.find((e) => e.toLowerCase() === q) ?? null;
}

export function matchModeOption(
  arg: string,
  modes: ReadonlyArray<ModeOption>
): ModeOption | null {
  const q = arg.trim().toLowerCase();
  if (!q) return null;
  return (
    modes.find((m) => m.id.toLowerCase() === q) ??
    modes.find((m) => m.name.toLowerCase() === q) ??
    null
  );
}

export function buildSessionMarkdownExport(
  session: Pick<SessionSummary, "title" | "session_id" | "agent_type" | "project_name" | "project_path">,
  messages: ReadonlyArray<Pick<ContentMessage, "role" | "markdown" | "timestamp">>
): { filename: string; markdown: string } {
  const displayTitle = (session.title || session.session_id || "session").trim();
  const slug = displayTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const shortId = (session.session_id || "export").replace(/[^a-zA-Z0-9_-]+/g, "").slice(0, 12);
  const filename = `hydra-${slug || "session"}-${shortId || "export"}.md`;

  const lines: string[] = [
    `# ${displayTitle}`,
    "",
    `- **Agent**: \`${session.agent_type}\``,
    `- **Session ID**: \`${session.session_id}\``,
    `- **Project**: ${session.project_name || session.project_path || "-"}`,
  ];
  if (session.project_path) {
    lines.push(`- **Path**: \`${session.project_path}\``);
  }
  lines.push("", "---", "");

  for (const msg of messages) {
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    const ts = msg.timestamp
      ? ` (${new Date(msg.timestamp * 1000).toISOString()})`
      : "";
    lines.push(`## ${roleLabel}${ts}`, "", (msg.markdown || "").trim(), "", "---", "");
  }

  return {
    filename,
    markdown: lines.join("\n"),
  };
}

export interface ControlCommandMessageLike {
  role: ContentMessage["role"];
  markdown: string;
  timestamp: number;
  pending?: boolean;
}

export interface ControlCommandExecutionContext<
  TMessage extends ControlCommandMessageLike = ControlCommandMessageLike,
> {
  session: Pick<
    SessionSummary,
    "machine_id" | "agent_type" | "project_path" | "is_git_repo" | "watched" | "title" | "session_id" | "project_name"
  >;
  effectiveSession: SessionSummary;
  liveConfig: Pick<
    SessionConfigState,
    "available_models" | "available_efforts" | "available_agent_modes"
  >;
  messages: ReadonlyArray<TMessage>;
  machineReadOnly: boolean;
  machineOffline: boolean;
  isNativeControl: boolean;
  isActiveTurn: boolean;
  forkBusy: boolean;
  vaultUnlocked: boolean;
  hasOpenNewSession: boolean;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  setErr: (msg: string) => void;
  showNotice: (msg: string) => void;
  requestUnlock: () => void;
  startEditTitle: () => void;
  renameSession: (rawTitle: string) => Promise<boolean>;
  forkFrom: () => Promise<boolean>;
  openRewind: (target: TMessage) => void;
  openNewSession: (opts: { machineId: string; projectPath: string; agent: string }) => void;
  openDiff: () => void;
  togglePin: (s: SessionSummary) => void;
  toggleWatch: () => Promise<boolean>;
  updateSessionConfig: (patch: {
    model?: string;
    effort?: string;
    agent_mode?: string;
  }) => Promise<boolean>;
  downloadMarkdown: (filename: string, markdown: string) => void;
}

export interface ControlCommandExecutionResult {
  clearInput: boolean;
}

/**
 * Executes a parsed Hydra control-plane slash command with full pre-flight guards
 * (offline, read-only, native control, active turn, re-entrancy, and vault unlock)
 * and only displays success notices after the backing RPC confirms success.
 */
export async function executeControlSlashCommandAction<
  TMessage extends ControlCommandMessageLike = ControlCommandMessageLike,
>(
  parsed: ParsedControlSlashCommand,
  ctx: ControlCommandExecutionContext<TMessage>
): Promise<ControlCommandExecutionResult> {
  const { t } = ctx;
  ctx.setErr("");

  switch (parsed.name) {
    case "rename": {
      if (!parsed.args) {
        if (ctx.machineReadOnly) {
          ctx.setErr(t("chat.ctrlCmd.err.renameReadOnly"));
          return { clearInput: true };
        }
        if (ctx.machineOffline) {
          ctx.setErr(t("chat.view.machineOffline"));
          return { clearInput: false };
        }
        ctx.startEditTitle();
        return { clearInput: true };
      }
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (!ctx.vaultUnlocked) {
        ctx.requestUnlock();
        return { clearInput: false };
      }
      await ctx.renameSession(parsed.args);
      return { clearInput: true };
    }

    case "fork": {
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (!ctx.isNativeControl) {
        ctx.setErr(t("chat.header.forkRequiresNative"));
        return { clearInput: true };
      }
      if (ctx.isActiveTurn) {
        ctx.setErr(t("chat.header.forkWaitTurn"));
        return { clearInput: true };
      }
      if (ctx.forkBusy) {
        return { clearInput: true };
      }
      if (!ctx.vaultUnlocked) {
        ctx.requestUnlock();
        return { clearInput: false };
      }
      await ctx.forkFrom();
      return { clearInput: true };
    }

    case "rewind": {
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (!ctx.isNativeControl) {
        ctx.setErr(t("chat.ctrlCmd.err.rewindRequiresNative"));
        return { clearInput: true };
      }
      if (ctx.isActiveTurn) {
        ctx.setErr(t("chat.ctrlCmd.err.rewindWaitTurn"));
        return { clearInput: true };
      }
      const latestUser = [...ctx.messages]
        .reverse()
        .find((m) => m.role === "user" && !m.pending);
      if (!latestUser) {
        ctx.setErr(t("chat.ctrlCmd.err.noRewindPoints"));
        return { clearInput: true };
      }
      ctx.openRewind(latestUser);
      return { clearInput: true };
    }

    case "new": {
      if (!ctx.hasOpenNewSession) {
        ctx.setErr(t("chat.ctrlCmd.err.newUnavailable"));
        return { clearInput: true };
      }
      ctx.openNewSession({
        machineId: ctx.session.machine_id,
        projectPath: ctx.session.project_path,
        agent: ctx.session.agent_type,
      });
      return { clearInput: true };
    }

    case "diff": {
      if (!ctx.session.is_git_repo) {
        ctx.setErr(t("chat.ctrlCmd.err.notGitRepo"));
        return { clearInput: true };
      }
      ctx.openDiff();
      return { clearInput: true };
    }

    case "pin": {
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      const nextPinned = !ctx.effectiveSession.pinned;
      ctx.togglePin(ctx.effectiveSession);
      ctx.showNotice(
        nextPinned ? t("chat.ctrlCmd.notice.pinned") : t("chat.ctrlCmd.notice.unpinned")
      );
      return { clearInput: true };
    }

    case "watch": {
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      const nextWatched = !ctx.session.watched;
      const ok = await ctx.toggleWatch();
      if (ok) {
        ctx.showNotice(
          nextWatched ? t("chat.ctrlCmd.notice.watchOn") : t("chat.ctrlCmd.notice.watchOff")
        );
      }
      return { clearInput: true };
    }

    case "export": {
      const loaded = ctx.messages.filter((m) => !m.pending);
      if (loaded.length === 0) {
        ctx.setErr(t("chat.ctrlCmd.err.noMessagesExport"));
        return { clearInput: true };
      }
      const { filename, markdown } = buildSessionMarkdownExport(ctx.effectiveSession, loaded);
      ctx.downloadMarkdown(filename, markdown);
      ctx.showNotice(t("chat.ctrlCmd.notice.exported", { count: loaded.length, filename }));
      return { clearInput: true };
    }

    case "model": {
      const models = ctx.liveConfig.available_models ?? [];
      if (models.length === 0) {
        ctx.setErr(t("chat.ctrlCmd.err.noModels"));
        return { clearInput: true };
      }
      const optionsStr = models.map((m) => m.id).join(", ");
      if (!parsed.args) {
        ctx.showNotice(t("chat.ctrlCmd.notice.availableModels", { options: optionsStr }));
        return { clearInput: true };
      }
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (ctx.machineReadOnly) {
        ctx.setErr(t("chat.ctrlCmd.err.configReadOnly"));
        return { clearInput: true };
      }
      const matched = matchModelOption(parsed.args, models);
      if (!matched) {
        ctx.setErr(t("chat.ctrlCmd.err.unknownModel", { arg: parsed.args, options: optionsStr }));
        return { clearInput: true };
      }
      if (!ctx.vaultUnlocked) {
        ctx.requestUnlock();
        return { clearInput: false };
      }
      const ok = await ctx.updateSessionConfig({ model: matched.id });
      if (ok) {
        ctx.showNotice(
          t("chat.ctrlCmd.notice.modelSwitched", { model: matched.name || matched.id })
        );
      }
      return { clearInput: true };
    }

    case "effort": {
      const efforts = ctx.liveConfig.available_efforts ?? [];
      if (efforts.length === 0) {
        ctx.setErr(t("chat.ctrlCmd.err.noEfforts"));
        return { clearInput: true };
      }
      const optionsStr = efforts.join(", ");
      if (!parsed.args) {
        ctx.showNotice(t("chat.ctrlCmd.notice.availableEfforts", { options: optionsStr }));
        return { clearInput: true };
      }
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (ctx.machineReadOnly) {
        ctx.setErr(t("chat.ctrlCmd.err.configReadOnly"));
        return { clearInput: true };
      }
      const matched = matchEffortOption(parsed.args, efforts);
      if (!matched) {
        ctx.setErr(t("chat.ctrlCmd.err.unknownEffort", { arg: parsed.args, options: optionsStr }));
        return { clearInput: true };
      }
      if (!ctx.vaultUnlocked) {
        ctx.requestUnlock();
        return { clearInput: false };
      }
      const ok = await ctx.updateSessionConfig({ effort: matched });
      if (ok) {
        ctx.showNotice(t("chat.ctrlCmd.notice.effortSwitched", { effort: matched }));
      }
      return { clearInput: true };
    }

    case "mode": {
      const argLower = parsed.args.trim().toLowerCase();
      if (
        argLower &&
        argLower !== "off" &&
        argLower !== "default" &&
        isPermissionOverlappingAgentMode(parsed.args)
      ) {
        ctx.setErr(t("chat.ctrlCmd.err.modeUsePermissionPicker", { arg: parsed.args }));
        return { clearInput: true };
      }
      const modes = filterNonPermissionAgentModes(ctx.liveConfig.available_agent_modes);
      if (modes.length === 0) {
        ctx.setErr(t("chat.ctrlCmd.err.noModes"));
        return { clearInput: true };
      }
      const optionsStr = [...modes.map((m) => m.id), "off"].join(", ");
      if (!parsed.args) {
        ctx.showNotice(t("chat.ctrlCmd.notice.availableModes", { options: optionsStr }));
        return { clearInput: true };
      }
      if (ctx.machineOffline) {
        ctx.setErr(t("chat.view.machineOffline"));
        return { clearInput: false };
      }
      if (ctx.machineReadOnly) {
        ctx.setErr(t("chat.ctrlCmd.err.configReadOnly"));
        return { clearInput: true };
      }
      if (argLower === "off" || argLower === "default") {
        if (!ctx.vaultUnlocked) {
          ctx.requestUnlock();
          return { clearInput: false };
        }
        const ok = await ctx.updateSessionConfig({ agent_mode: "" });
        if (ok) {
          ctx.showNotice(t("chat.ctrlCmd.notice.modeSwitched", { mode: t("common.default") }));
        }
        return { clearInput: true };
      }
      const matched = matchModeOption(parsed.args, modes);
      if (!matched) {
        ctx.setErr(t("chat.ctrlCmd.err.unknownMode", { arg: parsed.args, options: optionsStr }));
        return { clearInput: true };
      }
      if (!ctx.vaultUnlocked) {
        ctx.requestUnlock();
        return { clearInput: false };
      }
      const ok = await ctx.updateSessionConfig({ agent_mode: matched.id });
      if (ok) {
        ctx.showNotice(
          t("chat.ctrlCmd.notice.modeSwitched", { mode: matched.name || matched.id })
        );
      }
      return { clearInput: true };
    }
  }
}
