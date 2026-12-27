package clidesc

import (
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// CLISpec is the single source of truth for static metadata of each official
// coding agent CLI supported by Hydra.
type CLISpec struct {
	ID                   string   // "codex" | "omp" | "kimi-code" | "agy"
	DisplayName          string   // "Codex" | "OMP" | "Kimi Code" | "AGY"
	SkillsTargetLabel    string   // "Codex CLI" | "Oh My Pi (omp)" | "Kimi Code" | "Antigravity (agy)"
	ShortLabel           string   // "codex" | "omp" | "kimi" | "agy"
	DefaultBinary        string   // "codex" | "omp" | "kimi" | "agy"
	BrokerBaseArgs       []string // ["app-server","--stdio"] | ["acp"]
	UnixBinaryNames      []string
	WinBinaryNames       []string
	SingleCWD            bool     // omp=true, kimi-code=true; codex=false, agy=false
	AuthModes            []string // "oauth" | "api_key"
	SupportsOAuthAccount bool     // codex=true, agy=true (Hydra-managed multi-account switching)
	AllowedAPIKeyEnvs    []string // least-privilege official API key env allowlist
	DefaultSkillsDirRel  []string // relative to $HOME
	DocsURL              string
	UpstreamRegistry     string // "npm" | "pypi" | ""
	UpstreamPackage      string // e.g. "@openai/codex", "kimi-cli", ""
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
	},
	{
		ID:                   "kimi-code",
		DisplayName:          "Kimi Code",
		SkillsTargetLabel:    "Kimi Code",
		ShortLabel:           "kimi",
		DefaultBinary:        "kimi",
		BrokerBaseArgs:       []string{"acp"},
		UnixBinaryNames:      []string{"kimi", "kimi-code"},
		WinBinaryNames:       []string{"kimi.exe", "kimi.cmd", "kimi.bat", "kimi.com", "kimi-code.exe", "kimi-code.cmd"},
		SingleCWD:            true,
		AuthModes:            []string{"oauth", "api_key"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs:    []string{"MOONSHOT_API_KEY"},
		DefaultSkillsDirRel:  []string{".kimi-code", "skills"},
		DocsURL:              "https://github.com/MoonshotAI/kimi-cli",
		UpstreamRegistry:     "pypi",
		UpstreamPackage:      "kimi-cli",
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
		SingleCWD:            false,
		AuthModes:            []string{"oauth", "api_key"},
		SupportsOAuthAccount: false,
		AllowedAPIKeyEnvs:    []string{"ANTHROPIC_API_KEY"},
		DefaultSkillsDirRel:  []string{".claude", "skills"},
		DocsURL:              "https://docs.anthropic.com/en/docs/claude-code",
		UpstreamRegistry:     "npm",
		UpstreamPackage:      "@anthropic-ai/claude-code",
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
