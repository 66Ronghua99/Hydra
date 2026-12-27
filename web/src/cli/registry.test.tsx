import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CLIDescriptorView } from "@hydra/protocol";
import {
  BUILTIN_CLI_ORDER,
  CLI_VISUAL_REGISTRY,
  FALLBACK_CLI_STYLE,
  buildCLILabelMap,
  getCLIVisualMeta,
  isSingleCwdCLI,
  mergeSupportedCLIs,
} from "./registry.js";
import { AgentBadge, AgentIcon, shortAgentLabel } from "../components/AgentBadge.js";

describe("web/src/cli/registry — visual-only tokens + server descriptor capabilities", () => {
  it("registers visual tokens for all 7 built-in CLIs without duplicating backend capability matrices", () => {
    expect([...BUILTIN_CLI_ORDER]).toEqual([
      "codex",
      "omp",
      "kimi-code",
      "agy",
      "opencode",
      "qwen-code",
      "claude",
    ]);
    expect(CLI_VISUAL_REGISTRY.codex?.displayName).toBe("Codex");
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.shortLabel).toBe("kimi");
    expect(CLI_VISUAL_REGISTRY.agy?.accountDisplayName).toBe("Antigravity (agy)");
    expect(CLI_VISUAL_REGISTRY.opencode?.iconClass).toContain("emerald");
    expect(CLI_VISUAL_REGISTRY["qwen-code"]?.iconClass).toContain("sky");
    expect(CLI_VISUAL_REGISTRY.claude?.iconClass).toContain("amber");
    expect(CLI_VISUAL_REGISTRY.claude?.badgeClass).toContain("amber");
    expect(shortAgentLabel("qwen-code")).toBe("qwen");
    expect(shortAgentLabel("opencode")).toBe("opencode");
    expect(shortAgentLabel("claude")).toBe("claude");

    // Capabilities are sourced from server CLIDescriptorView, not duplicated on CLI_VISUAL_REGISTRY.
    expect("apiKeyEnvs" in (CLI_VISUAL_REGISTRY.codex ?? {})).toBe(false);
    expect("authModes" in (CLI_VISUAL_REGISTRY.codex ?? {})).toBe(false);
    expect("supportsOAuthAccount" in (CLI_VISUAL_REGISTRY.codex ?? {})).toBe(false);
  });

  it("merges server descriptors and degrades cleanly for unknown future CLIs", () => {
    const customDesc: CLIDescriptorView = {
      id: "future-acp",
      display_name: "Future ACP",
      short_label: "future",
      single_cwd: true,
      auth_modes: ["api_key", "oauth"],
      api_key_envs: ["ANTHROPIC_API_KEY"],
      supports_oauth_account: false,
    };

    const metaWithDesc = getCLIVisualMeta("future-acp", customDesc);
    expect(metaWithDesc.displayName).toBe("Future ACP");
    expect(metaWithDesc.shortLabel).toBe("future");
    expect(metaWithDesc.singleCwd).toBe(true);
    expect(metaWithDesc.authModes).toEqual(["api_key", "oauth"]);
    expect(metaWithDesc.apiKeyEnvs).toEqual(["ANTHROPIC_API_KEY"]);
    expect(metaWithDesc.iconClass).toBe(FALLBACK_CLI_STYLE.iconClass);
    expect(metaWithDesc.badgeClass).toBe(FALLBACK_CLI_STYLE.badgeClass);

    const codexDesc: CLIDescriptorView = {
      id: "codex",
      display_name: "Codex",
      short_label: "codex",
      single_cwd: false,
      auth_modes: ["oauth", "api_key"],
      api_key_envs: ["OPENAI_API_KEY"],
      supports_oauth_account: true,
    };
    const codexMeta = getCLIVisualMeta("codex", codexDesc);
    expect(codexMeta.supportsOAuthAccount).toBe(true);
    expect(codexMeta.apiKeyEnvs).toEqual(["OPENAI_API_KEY"]);

    // Unknown CLI without descriptor falls back to raw ID & neutral styling
    const metaUnknown = getCLIVisualMeta("future-cli");
    expect(metaUnknown.displayName).toBe("future-cli");
    expect(metaUnknown.shortLabel).toBe("future-cli");
    expect(metaUnknown.iconClass).toBe(FALLBACK_CLI_STYLE.iconClass);
    expect(shortAgentLabel("future-cli")).toBe("future-cli");

    // mergeSupportedCLIs appends unknown future CLIs without duplicates
    expect(mergeSupportedCLIs(["codex", "future-acp"], [customDesc])).toEqual([
      "future-acp",
      "codex",
    ]);
    expect(mergeSupportedCLIs()).toEqual([...BUILTIN_CLI_ORDER]);

    // isSingleCwdCLI respects built-ins and server descriptors
    expect(isSingleCwdCLI("omp")).toBe(true);
    expect(isSingleCwdCLI("opencode")).toBe(true);
    expect(isSingleCwdCLI("qwen-code")).toBe(true);
    expect(isSingleCwdCLI("codex")).toBe(false);
    expect(isSingleCwdCLI("claude")).toBe(false);
    expect(isSingleCwdCLI("future-acp", [customDesc])).toBe(true);
    expect(isSingleCwdCLI("future-acp")).toBe(false);

    // buildCLILabelMap includes all 7 built-in CLIs and server-provided CLIs
    const labels = buildCLILabelMap([customDesc]);
    expect(labels.codex).toBe("Codex");
    expect(labels.opencode).toBe("OpenCode");
    expect(labels["qwen-code"]).toBe("Qwen Code");
    expect(labels.claude).toBe("Claude Code");
    expect(labels["future-acp"]).toBe("Future ACP");

    // AgentBadge & AgentIcon render generic >_ terminal mark & neutral badge for unknown CLI
    const badgeHtml = renderToStaticMarkup(
      <AgentBadge agent="future-acp" descriptor={customDesc} />
    );
    expect(badgeHtml).toContain('data-agent-icon="future-acp"');
    expect(badgeHtml).toContain("future");
    expect(badgeHtml).toContain("M3.5 4.75L7.75 8L3.5 11.25");

    const iconHtml = renderToStaticMarkup(<AgentIcon agent="future-cli" />);
    expect(iconHtml).toContain('data-agent-icon="future-cli"');
    expect(iconHtml).toContain("M8.75 11.5h4.25");
  });
});
