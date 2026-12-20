import type {
  ContentMessage,
  ModeOption,
  ModelOption,
  SessionSummary,
  SlashCommand,
} from "@hydra/protocol";
import { translate, type Locale, type MessageKey } from "../i18n/index.js";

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
