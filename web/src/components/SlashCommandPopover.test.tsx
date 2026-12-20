import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SlashCommand } from "@hydra/protocol";
import {
  SlashCommandPopover,
  resolveSlashPopoverKeyAction,
} from "./SlashCommandPopover.js";

const COMMANDS: SlashCommand[] = [
  { name: "compact", description: "Compact context", input_hint: "[focus]", kind: "command" },
  { name: "plan", description: "Plan carefully", kind: "command" },
  { name: "brainstorming", description: "Design before coding", kind: "skill" },
];

describe("SlashCommandPopover", () => {
  it("renders grouped Commands and Skills sections with hints and descriptions", () => {
    const html = renderToStaticMarkup(
      React.createElement(SlashCommandPopover, {
        commands: COMMANDS,
        trigger: "/",
        query: "",
        onSelect: () => {},
        onClose: () => {},
      })
    );

    expect(html).toContain('role="listbox"');
    expect(html).toContain("Commands");
    expect(html).toContain("Skills");
    expect(html).toContain("/compact");
    expect(html).toContain("[focus]");
    expect(html).toContain("Compact context");
    expect(html).toContain("/brainstorming");
  });

  it("renders $ skill-only list and empty-state guidance when nothing matches", () => {
    const dollarHtml = renderToStaticMarkup(
      React.createElement(SlashCommandPopover, {
        commands: COMMANDS,
        trigger: "$",
        query: "",
        onSelect: () => {},
        onClose: () => {},
      })
    );
    expect(dollarHtml).toContain("$brainstorming");
    expect(dollarHtml).not.toContain("/compact");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(SlashCommandPopover, {
        commands: COMMANDS,
        trigger: "/",
        query: "no-match-xyz",
        onSelect: () => {},
        onClose: () => {},
      })
    );
    expect(emptyHtml).toContain("press Enter to send as text");
  });

  it("handles cross-group keyboard navigation and passes Enter through when empty", () => {
    expect(resolveSlashPopoverKeyAction("ArrowDown", COMMANDS, 0)).toEqual({
      type: "move",
      nextIdx: 1,
    });
    expect(resolveSlashPopoverKeyAction("ArrowDown", COMMANDS, 1)).toEqual({
      type: "move",
      nextIdx: 2,
    });
    expect(resolveSlashPopoverKeyAction("ArrowDown", COMMANDS, 2)).toEqual({
      type: "move",
      nextIdx: 0,
    });
    expect(resolveSlashPopoverKeyAction("ArrowUp", COMMANDS, 0)).toEqual({
      type: "move",
      nextIdx: 2,
    });
    expect(resolveSlashPopoverKeyAction("Enter", COMMANDS, 2)).toEqual({
      type: "select",
      cmd: COMMANDS[2],
    });
    expect(resolveSlashPopoverKeyAction("Tab", COMMANDS, 1)).toEqual({
      type: "select",
      cmd: COMMANDS[1],
    });
    expect(resolveSlashPopoverKeyAction("Enter", [], 0)).toEqual({
      type: "passthrough",
    });
    expect(resolveSlashPopoverKeyAction("Escape", [], 0)).toEqual({
      type: "close",
    });
  });

  it("passes modified Enter/Tab through so Shift+Enter inserts newline instead of selecting", () => {
    expect(resolveSlashPopoverKeyAction("Enter", COMMANDS, 0, true)).toEqual({
      type: "passthrough",
    });
    expect(resolveSlashPopoverKeyAction("Tab", COMMANDS, 1, true)).toEqual({
      type: "passthrough",
    });
    expect(resolveSlashPopoverKeyAction("Enter", COMMANDS, 0, false)).toEqual({
      type: "select",
      cmd: COMMANDS[0],
    });
  });

  it("renders dedicated Hydra Controls group alongside Commands and Skills with semantic tokens", () => {
    const mixed: SlashCommand[] = [
      { name: "rename", description: "Rename this session", input_hint: "<title>", kind: "control" },
      { name: "pin", description: "Pin or unpin this session", kind: "control" },
      ...COMMANDS,
    ];
    const html = renderToStaticMarkup(
      React.createElement(SlashCommandPopover, {
        commands: mixed,
        trigger: "/",
        query: "",
        onSelect: () => {},
        onClose: () => {},
      })
    );
    expect(html).toContain('data-testid="slash-group-controls"');
    expect(html).toContain("Hydra Controls");
    expect(html).toContain('data-testid="slash-control-rename"');
    expect(html).toContain("/rename");
    expect(html).toContain("&lt;title&gt;");
    expect(html).toContain('data-testid="slash-control-pin"');
    expect(html).toContain("Commands");
    expect(html).toContain("Skills");
    // Controls group renders before CLI Commands section header
    expect(html.indexOf('data-testid="slash-group-controls"')).toBeLessThan(
      html.indexOf(">Commands<")
    );
    expect(html).not.toMatch(/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone)-\d{2,3}\b/);
  });
});
