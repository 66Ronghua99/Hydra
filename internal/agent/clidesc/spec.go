package clidesc

import (
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// InstallRecipe declares how a coding CLI is installed, updated, and guided
// across Unix and Windows hosts so Agent, Hydra CLI, and Desktop Companion
// share a single source of truth.
type InstallRecipe struct {
	Tool                      string   // "npm" | "uv" | "" ("" = guided-only, e.g. agy, kimi-code)
	Package                   string   // e.g. "@openai/codex@latest"
	Args                      []string // e.g. ["install", "-g", "@openai/codex@latest"]
	SelfUpdateArgs            []string // e.g. ["update"] for native self-updating CLIs (claude, omp)
	MinNodeMajor              int      // e.g. 20 for qwen-code; 0 otherwise
	GuidedPkgCommand          string   // package-manager guided command (e.g. "npm install -g ...")
	GuidedUnixCommand         string   // fallback guided command on Unix
	GuidedWinCommand          string   // fallback guided command on Windows
	AlwaysUsePkgGuidedCommand bool     // if true, prefer GuidedPkgCommand even when prereq is missing
	PrereqHint                string
	PrereqMinNodeHint         string
	PrereqDocsURL             string
}

// CLISpec is the single source of truth for static metadata of each official
// coding agent CLI supported by Hydra.
type CLISpec struct {
	ID                       string   // "codex" | "omp" | "kimi-code" | "agy" | "opencode" | "qwen-code" | "claude"
	DisplayName              string   // "Codex" | "OMP" | "Kimi Code" | "AGY" | "OpenCode" | "Qwen Code" | "Claude Code"
	SkillsTargetLabel        string   // "Codex CLI" | "Oh My Pi (omp)" | "Kimi Code" | "Antigravity (agy)"
	ShortLabel               string   // "codex" | "omp" | "kimi" | "agy"
	DefaultBinary            string   // "codex" | "omp" | "kimi" | "agy"
	BrokerBaseArgs           []string // ["app-server","--stdio"] | ["acp"]
	UnixBinaryNames          []string
	WinBinaryNames           []string
	ExtraWinHomeSubdirs      []string // relative to %USERPROFILE%, e.g. [".kimi-code/bin"]
	RequiresGitBashOnWindows bool
	SingleCWD                bool     // omp=true, kimi-code=true; codex=false, agy=false
	AuthModes                []string // "oauth" | "api_key"
	SupportsOAuthAccount     bool     // codex=true, agy=true (Hydra-managed multi-account switching)
	AllowedAPIKeyEnvs        []string // least-privilege official API key env allowlist
	DefaultSkillsDirRel      []string // relative to $HOME
	DocsURL                  string
	UpstreamRegistry         string // "npm" | "pypi" | ""
	UpstreamPackage          string // e.g. "@openai/codex", "kimi-cli", ""
	InstallRecipe            InstallRecipe
}

// supportedCLISpecs defines all official CLIs in canonical display order.
var supportedCLISpecs = []CLISpec{
	{
		ID:                   "codex",
		DisplayName:          "Codex",
		SkillsTargetLabel:    "Codex CLI",
		ShortLabel:           "codex",
		DefaultBinary:        "codex",
		BrokerBaseArgs:       []string{"app-server", "--stdio"},
		UnixBinaryNames:      []string{"codex"},
		WinBinaryNames:       []string{"codex.exe", "codex.cmd", "codex.bat", "codex.com"},
		SingleCWD:            false,
		AuthModes:            []string{"oauth", "api_key"},
		SupportsOAuthAccount: true,
		AllowedAPIKeyEnvs:    []string{"OPENAI_API_KEY"},
		DefaultSkillsDirRel:  []string{".codex", "skills"},
		DocsURL:              "https://github.com/openai/codex",
		UpstreamRegistry:     "npm",
		UpstreamPackage:      "@openai/codex",
		InstallRecipe: InstallRecipe{
			Tool:                      "npm",
			Package:                   "@openai/codex@latest",
			Args:                      []string{"install", "-g", "@openai/codex@latest"},
			GuidedPkgCommand:          "npm install -g @openai/codex@latest",
			GuidedUnixCommand:         "npm install -g @openai/codex@latest",
			GuidedWinCommand:          "npm install -g @openai/codex@latest",
			AlwaysUsePkgGuidedCommand: true,
			PrereqHint:                "Install Node.js (includes npm) to enable one-click install",
			PrereqDocsURL:             "https://nodejs.org",
		},
	},
	{
		ID:                   "omp",
		DisplayName:          "OMP",
		SkillsTargetLabel:    "Oh My Pi (omp)",
		ShortLabel:           "omp",
		DefaultBinary:        "omp",
		BrokerBaseArgs:       []string{"acp"},
		UnixBinaryNames:      []string{"omp"},
		WinBinaryNames:       []string{"omp.exe", "omp.cmd", "omp.bat", "omp.com"},
		SingleCWD:            true,
		AuthModes:            []string{"api_key", "oauth"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs: []string{
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"MOONSHOT_API_KEY",
			"DEEPSEEK_API_KEY",
			"OPENROUTER_API_KEY",
		},
		DefaultSkillsDirRel: []string{".omp", "agent", "skills"},
		DocsURL:             "https://github.com/can1357/oh-my-pi",
		UpstreamRegistry:    "npm",
		UpstreamPackage:     "@oh-my-pi/pi-coding-agent",
		InstallRecipe: InstallRecipe{
			Tool:                      "npm",
			Package:                   "@oh-my-pi/pi-coding-agent@latest",
			Args:                      []string{"install", "-g", "@oh-my-pi/pi-coding-agent@latest"},
			SelfUpdateArgs:            []string{"update"},
			GuidedPkgCommand:          "npm install -g @oh-my-pi/pi-coding-agent@latest",
			GuidedUnixCommand:         "npm install -g @oh-my-pi/pi-coding-agent@latest",
			GuidedWinCommand:          "npm install -g @oh-my-pi/pi-coding-agent@latest",
			AlwaysUsePkgGuidedCommand: true,
			PrereqHint:                "Install Node.js (includes npm) to enable one-click install",
			PrereqDocsURL:             "https://nodejs.org",
		},
	},
	{
		ID:                       "kimi-code",
		DisplayName:              "Kimi Code",
		SkillsTargetLabel:        "Kimi Code",
		ShortLabel:               "kimi",
		DefaultBinary:            "kimi",
		BrokerBaseArgs:           []string{"acp"},
		UnixBinaryNames:          []string{"kimi", "kimi-code"},
		WinBinaryNames:           []string{"kimi.exe", "kimi.cmd", "kimi.bat", "kimi.com", "kimi-code.exe", "kimi-code.cmd"},
		ExtraWinHomeSubdirs:      []string{".kimi-code/bin"},
		RequiresGitBashOnWindows: true,
		SingleCWD:                true,
		AuthModes:                []string{"oauth", "api_key"},
		SupportsOAuthAccount:     false,
		AllowedAPIKeyEnvs:        []string{"MOONSHOT_API_KEY"},
		DefaultSkillsDirRel:      []string{".kimi-code", "skills"},
		DocsURL:                  "https://code.kimi.com/docs",
		UpstreamRegistry:         "",
		UpstreamPackage:          "",
		InstallRecipe: InstallRecipe{
			GuidedUnixCommand: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
			GuidedWinCommand:  "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
		},
	},
	{
		ID:                   "agy",
		DisplayName:          "AGY",
		SkillsTargetLabel:    "Antigravity (agy)",
		ShortLabel:           "agy",
		DefaultBinary:        "agy",
		BrokerBaseArgs:       []string{"acp"},
		UnixBinaryNames:      []string{"agy"},
		WinBinaryNames:       []string{"agy.exe", "agy.cmd", "agy.bat", "agy.com"},
		SingleCWD:            false,
		AuthModes:            []string{"oauth"},
		SupportsOAuthAccount: true,
		AllowedAPIKeyEnvs:    nil,
		DefaultSkillsDirRel:  []string{".gemini", "skills"},
		DocsURL:              "https://antigravity.google",
		UpstreamRegistry:     "",
		UpstreamPackage:      "",
		InstallRecipe: InstallRecipe{
			GuidedUnixCommand: "curl -fsSL https://antigravity.google/install.sh | bash",
			GuidedWinCommand:  "irm https://antigravity.google/install.ps1 | iex",
		},
	},
	{
		ID:                   "opencode",
		DisplayName:          "OpenCode",
		SkillsTargetLabel:    "OpenCode",
		ShortLabel:           "opencode",
		DefaultBinary:        "opencode",
		BrokerBaseArgs:       []string{"acp"},
		UnixBinaryNames:      []string{"opencode"},
		WinBinaryNames:       []string{"opencode.exe", "opencode.cmd", "opencode.bat", "opencode.com"},
		ExtraWinHomeSubdirs:  []string{".opencode/bin"},
		SingleCWD:            true,
		AuthModes:            []string{"api_key", "oauth"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs: []string{
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"MOONSHOT_API_KEY",
			"DEEPSEEK_API_KEY",
			"OPENROUTER_API_KEY",
			"DASHSCOPE_API_KEY",
		},
		DefaultSkillsDirRel: []string{".config", "opencode", "skills"},
		DocsURL:             "https://opencode.ai/docs",
		UpstreamRegistry:    "npm",
		UpstreamPackage:     "@opencode/cli",
		InstallRecipe: InstallRecipe{
			Tool:              "npm",
			Package:           "@opencode/cli@latest",
			Args:              []string{"install", "-g", "@opencode/cli@latest"},
			GuidedPkgCommand:  "npm install -g @opencode/cli@latest",
			GuidedUnixCommand: "curl -fsSL https://opencode.ai/v2/install | bash",
			GuidedWinCommand:  "npm install -g @opencode/cli@latest",
			PrereqHint:        "Install Node.js (includes npm) to enable one-click install",
			PrereqDocsURL:     "https://nodejs.org/",
		},
	},
	{
		ID:                   "qwen-code",
		DisplayName:          "Qwen Code",
		SkillsTargetLabel:    "Qwen Code",
		ShortLabel:           "qwen",
		DefaultBinary:        "qwen",
		BrokerBaseArgs:       []string{"--acp"},
		UnixBinaryNames:      []string{"qwen", "qwen-code"},
		WinBinaryNames:       []string{"qwen.exe", "qwen.cmd", "qwen.bat", "qwen.com", "qwen-code.exe", "qwen-code.cmd"},
		SingleCWD:            true,
		AuthModes:            []string{"oauth", "api_key"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs: []string{
			"DASHSCOPE_API_KEY",
			"OPENAI_API_KEY",
		},
		DefaultSkillsDirRel: []string{".qwen", "skills"},
		DocsURL:             "https://github.com/QwenLM/qwen-code",
		UpstreamRegistry:    "npm",
		UpstreamPackage:     "@qwen-code/qwen-code",
		InstallRecipe: InstallRecipe{
			Tool:                      "npm",
			Package:                   "@qwen-code/qwen-code@latest",
			Args:                      []string{"install", "-g", "@qwen-code/qwen-code@latest"},
			MinNodeMajor:              20,
			GuidedPkgCommand:          "npm install -g @qwen-code/qwen-code@latest",
			GuidedUnixCommand:         "npm install -g @qwen-code/qwen-code@latest",
			GuidedWinCommand:          "npm install -g @qwen-code/qwen-code@latest",
			AlwaysUsePkgGuidedCommand: true,
			PrereqHint:                "Install Node.js (>= 20, includes npm) to enable one-click install for qwen-code",
			PrereqMinNodeHint:         "Upgrade Node.js to >= 20 to enable one-click install for qwen-code",
			PrereqDocsURL:             "https://nodejs.org/",
		},
	},
	{
		ID:                   "claude",
		DisplayName:          "Claude Code",
		SkillsTargetLabel:    "Claude Code",
		ShortLabel:           "claude",
		DefaultBinary:        "claude",
		BrokerBaseArgs:       []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio"},
		UnixBinaryNames:      []string{"claude"},
		WinBinaryNames:       []string{"claude.exe", "claude.cmd", "claude.bat", "claude.com"},
		ExtraWinHomeSubdirs:  []string{".local/bin"},
		SingleCWD:            false,
		AuthModes:            []string{"oauth", "api_key"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs:    []string{"ANTHROPIC_API_KEY"},
		DefaultSkillsDirRel:  []string{".claude", "skills"},
		DocsURL:              "https://docs.anthropic.com/en/docs/claude-code",
		UpstreamRegistry:     "npm",
		UpstreamPackage:      "@anthropic-ai/claude-code",
		InstallRecipe: InstallRecipe{
			Tool:              "npm",
			Package:           "@anthropic-ai/claude-code@latest",
			Args:              []string{"install", "-g", "@anthropic-ai/claude-code@latest"},
			SelfUpdateArgs:    []string{"update"},
			GuidedPkgCommand:  "npm install -g @anthropic-ai/claude-code@latest",
			GuidedUnixCommand: "curl -fsSL https://claude.ai/install.sh | bash",
			GuidedWinCommand:  "irm https://claude.ai/install.ps1 | iex",
			PrereqHint:        "Install Node.js (includes npm) to enable one-click install",
			PrereqDocsURL:     "https://nodejs.org/",
		},
	},
}

var cliSpecByID = func() map[string]CLISpec {
	m := make(map[string]CLISpec, len(supportedCLISpecs))
	for _, spec := range supportedCLISpecs {
		m[spec.ID] = spec
	}
	return m
}()

func cloneCLISpec(spec CLISpec) CLISpec {
	cp := spec
	if len(spec.BrokerBaseArgs) > 0 {
		cp.BrokerBaseArgs = append([]string(nil), spec.BrokerBaseArgs...)
	}
	if len(spec.UnixBinaryNames) > 0 {
		cp.UnixBinaryNames = append([]string(nil), spec.UnixBinaryNames...)
	}
	if len(spec.WinBinaryNames) > 0 {
		cp.WinBinaryNames = append([]string(nil), spec.WinBinaryNames...)
	}
	if len(spec.ExtraWinHomeSubdirs) > 0 {
		cp.ExtraWinHomeSubdirs = append([]string(nil), spec.ExtraWinHomeSubdirs...)
	}
	if len(spec.InstallRecipe.Args) > 0 {
		cp.InstallRecipe.Args = append([]string(nil), spec.InstallRecipe.Args...)
	}
	if len(spec.InstallRecipe.SelfUpdateArgs) > 0 {
		cp.InstallRecipe.SelfUpdateArgs = append([]string(nil), spec.InstallRecipe.SelfUpdateArgs...)
	}
	if len(spec.AuthModes) > 0 {
		cp.AuthModes = append([]string(nil), spec.AuthModes...)
	}
	if len(spec.AllowedAPIKeyEnvs) > 0 {
		cp.AllowedAPIKeyEnvs = append([]string(nil), spec.AllowedAPIKeyEnvs...)
	}
	if len(spec.DefaultSkillsDirRel) > 0 {
		cp.DefaultSkillsDirRel = append([]string(nil), spec.DefaultSkillsDirRel...)
	}
	return cp
}

// SupportedIDs returns a defensive copy of all supported CLI IDs in display order.
func SupportedIDs() []string {
	out := make([]string, len(supportedCLISpecs))
	for i, spec := range supportedCLISpecs {
		out[i] = spec.ID
	}
	return out
}

// SupportedSpecs returns a defensive copy of all supported CLISpecs in display order.
func SupportedSpecs() []CLISpec {
	out := make([]CLISpec, len(supportedCLISpecs))
	for i, spec := range supportedCLISpecs {
		out[i] = cloneCLISpec(spec)
	}
	return out
}

// LookupSpec returns the CLISpec for id (canonicalized via NormalizeAgentType).
func LookupSpec(id string) (CLISpec, bool) {
	spec, ok := cliSpecByID[NormalizeAgentType(id)]
	if !ok {
		return CLISpec{}, false
	}
	return cloneCLISpec(spec), true
}

// IsSupportedCLI reports whether id is an exact canonical supported CLI identifier.
func IsSupportedCLI(id string) bool {
	_, ok := cliSpecByID[id]
	return ok
}

// IsSingleCWD reports whether id requires a single CWD per workspace runtime.
func IsSingleCWD(id string) bool {
	spec, ok := cliSpecByID[NormalizeAgentType(id)]
	return ok && spec.SingleCWD
}

// AllowedBinaryNames returns a defensive copy of allowlisted executable basenames
// for cli on the given GOOS ("windows" vs unix).
func AllowedBinaryNames(cli, goos string) []string {
	spec, ok := cliSpecByID[cli]
	if !ok {
		return nil
	}
	if goos == "windows" {
		return append([]string(nil), spec.WinBinaryNames...)
	}
	return append([]string(nil), spec.UnixBinaryNames...)
}

// CLIAllowsAPIKeyEnv reports whether envKey is strictly allowlisted for cli.
// envKey matching is exact and case-sensitive; unknown CLIs fail closed (false).
func CLIAllowsAPIKeyEnv(cli, envKey string) bool {
	spec, ok := cliSpecByID[NormalizeAgentType(cli)]
	if !ok || envKey == "" {
		return false
	}
	for _, allowed := range spec.AllowedAPIKeyEnvs {
		if allowed == envKey {
			return true
		}
	}
	return false
}

// DescriptorViews returns read-only protocol.CLIDescriptorView entries for all
// supported CLIs in canonical display order.
func DescriptorViews() []protocol.CLIDescriptorView {
	out := make([]protocol.CLIDescriptorView, 0, len(supportedCLISpecs))
	for _, spec := range supportedCLISpecs {
		var authModes []string
		if len(spec.AuthModes) > 0 {
			authModes = append([]string(nil), spec.AuthModes...)
		}
		var apiKeyEnvs []string
		if len(spec.AllowedAPIKeyEnvs) > 0 {
			apiKeyEnvs = append([]string(nil), spec.AllowedAPIKeyEnvs...)
		}
		out = append(out, protocol.CLIDescriptorView{
			ID:                   spec.ID,
			DisplayName:          spec.DisplayName,
			ShortLabel:           spec.ShortLabel,
			SingleCWD:            spec.SingleCWD,
			AuthModes:            authModes,
			APIKeyEnvs:           apiKeyEnvs,
			SupportsOAuthAccount: spec.SupportsOAuthAccount,
		})
	}
	return out
}
