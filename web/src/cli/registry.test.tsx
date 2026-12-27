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

describe("web/src/cli/registry — single-source CLI visual metadata & fallback", () => {
  it("registers all 7 Stage 2 built-in CLIs with expected capabilities and styles", () => {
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
    expect(CLI_VISUAL_REGISTRY.codex?.supportsOAuthAccount).toBe(true);
    expect(CLI_VISUAL_REGISTRY.codex?.apiKeyEnvs).toEqual(["OPENAI_API_KEY"]);
    expect(CLI_VISUAL_REGISTRY.omp?.singleCwd).toBe(true);
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.shortLabel).toBe("kimi");
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.singleCwd).toBe(true);
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.authModes).toEqual(["oauth", "api_key"]);
    expect(CLI_VISUAL_REGISTRY.agy?.accountDisplayName).toBe("Antigravity (agy)");
    expect(CLI_VISUAL_REGISTRY.agy?.apiKeyEnvs).toEqual([]);

    // Stage 1: OpenCode & Qwen Code
    expect(CLI_VISUAL_REGISTRY.opencode).toMatchObject({
      id: "opencode",
      displayName: "OpenCode",
      shortLabel: "opencode",
      singleCwd: true,
      authModes: ["api_key", "oauth"],
      supportsOAuthAccount: false,
    });
    expect(CLI_VISUAL_REGISTRY.opencode?.iconClass).toContain("emerald");
    expect(CLI_VISUAL_REGISTRY.opencode?.apiKeyEnvs).toHaveLength(6);
    expect(CLI_VISUAL_REGISTRY.opencode?.apiKeyEnvs).toContain("DASHSCOPE_API_KEY");

    expect(CLI_VISUAL_REGISTRY["qwen-code"]).toMatchObject({
      id: "qwen-code",
      displayName: "Qwen Code",
      shortLabel: "qwen",
      singleCwd: true,
      authModes: ["oauth", "api_key"],
      supportsOAuthAccount: false,
      apiKeyEnvs: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY"],
    });
    expect(CLI_VISUAL_REGISTRY["qwen-code"]?.iconClass).toContain("sky");
    expect(shortAgentLabel("qwen-code")).toBe("qwen");
    expect(shortAgentLabel("opencode")).toBe("opencode");

    // Stage 2: Native Claude Code
    expect(CLI_VISUAL_REGISTRY.claude).toMatchObject({
      id: "claude",
      displayName: "Claude Code",
      shortLabel: "claude",
      singleCwd: false,
      authModes: ["oauth", "api_key"],
      supportsOAuthAccount: false,
      apiKeyEnvs: ["ANTHROPIC_API_KEY"],
    });
    expect(CLI_VISUAL_REGISTRY.claude?.iconClass).toContain("amber");
    expect(CLI_VISUAL_REGISTRY.claude?.badgeClass).toContain("amber");
    expect(shortAgentLabel("claude")).toBe("claude");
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
    expect(metaWithDesc.apiKeyEnvs).toEqual(["ANTHROPIC_API_KEY"]);
    expect(metaWithDesc.iconClass).toBe(FALLBACK_CLI_STYLE.iconClass);
    expect(metaWithDesc.badgeClass).toBe(FALLBACK_CLI_STYLE.badgeClass);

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
