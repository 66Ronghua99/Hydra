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
  it("registers all 4 Stage 0 built-in CLIs with expected capabilities and styles", () => {
    expect([...BUILTIN_CLI_ORDER]).toEqual(["codex", "omp", "kimi-code", "agy"]);
    expect(CLI_VISUAL_REGISTRY.codex?.displayName).toBe("Codex");
    expect(CLI_VISUAL_REGISTRY.codex?.supportsOAuthAccount).toBe(true);
    expect(CLI_VISUAL_REGISTRY.codex?.apiKeyEnvs).toEqual(["OPENAI_API_KEY"]);
    expect(CLI_VISUAL_REGISTRY.omp?.singleCwd).toBe(true);
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.shortLabel).toBe("kimi");
    expect(CLI_VISUAL_REGISTRY["kimi-code"]?.singleCwd).toBe(true);
    expect(CLI_VISUAL_REGISTRY.agy?.accountDisplayName).toBe("Antigravity (agy)");
    expect(CLI_VISUAL_REGISTRY.agy?.apiKeyEnvs).toEqual([]);
  });

  it("merges server descriptors and degrades cleanly for unknown future CLIs", () => {
    const opencodeDesc: CLIDescriptorView = {
      id: "opencode",
      display_name: "OpenCode",
      short_label: "opencode",
      single_cwd: true,
      auth_modes: ["api_key"],
      api_key_envs: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
      supports_oauth_account: false,
    };

    const metaWithDesc = getCLIVisualMeta("opencode", opencodeDesc);
    expect(metaWithDesc.displayName).toBe("OpenCode");
    expect(metaWithDesc.shortLabel).toBe("opencode");
    expect(metaWithDesc.singleCwd).toBe(true);
    expect(metaWithDesc.apiKeyEnvs).toEqual(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);
    expect(metaWithDesc.iconClass).toBe(FALLBACK_CLI_STYLE.iconClass);
    expect(metaWithDesc.badgeClass).toBe(FALLBACK_CLI_STYLE.badgeClass);

    // Unknown CLI without descriptor falls back to raw ID & neutral styling
    const metaUnknown = getCLIVisualMeta("qwen-code");
    expect(metaUnknown.displayName).toBe("qwen-code");
    expect(metaUnknown.shortLabel).toBe("qwen-code");
    expect(metaUnknown.iconClass).toBe(FALLBACK_CLI_STYLE.iconClass);
    expect(shortAgentLabel("qwen-code")).toBe("qwen-code");

    // mergeSupportedCLIs appends unknown future CLIs without duplicates
    expect(mergeSupportedCLIs(["codex", "opencode"], [opencodeDesc])).toEqual([
      "opencode",
      "codex",
    ]);
    expect(mergeSupportedCLIs()).toEqual([...BUILTIN_CLI_ORDER]);

    // isSingleCwdCLI respects server descriptors first
    expect(isSingleCwdCLI("omp")).toBe(true);
    expect(isSingleCwdCLI("codex")).toBe(false);
    expect(isSingleCwdCLI("opencode", [opencodeDesc])).toBe(true);
    expect(isSingleCwdCLI("opencode")).toBe(false);

    // buildCLILabelMap includes both built-in and server-provided CLIs
    const labels = buildCLILabelMap([opencodeDesc]);
    expect(labels.codex).toBe("Codex");
    expect(labels.opencode).toBe("OpenCode");

    // AgentBadge & AgentIcon render generic >_ terminal mark & neutral badge for unknown CLI
    const badgeHtml = renderToStaticMarkup(
      <AgentBadge agent="opencode" descriptor={opencodeDesc} />
    );
    expect(badgeHtml).toContain('data-agent-icon="opencode"');
    expect(badgeHtml).toContain("opencode");
    expect(badgeHtml).toContain("M3.5 4.75L7.75 8L3.5 11.25");

    const iconHtml = renderToStaticMarkup(<AgentIcon agent="qwen-code" />);
    expect(iconHtml).toContain('data-agent-icon="qwen-code"');
    expect(iconHtml).toContain("M8.75 11.5h4.25");
  });
});
