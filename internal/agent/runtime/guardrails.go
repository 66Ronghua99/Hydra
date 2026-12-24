package runtime

import (
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
)

var agyWindowsConflictingUpdateEnvKeys = []string{
	"AGY_AUTO_UPDATE",
	"ANTIGRAVITY_AUTO_UPDATE",
	"AGY_UPDATE_CHECK",
	"ANTIGRAVITY_UPDATE_CHECK",
}

// agentGuardrailOverrides returns headless ACP safety environment overrides
// required for specific coding agent CLIs (matching Orca best practices):
//   - omp: PI_NO_PTY=1 prevents interactive form prompts from crashing without a PTY
//   - kimi-code: KIMI_CODE_NO_AUTO_UPDATE=1 prevents startup self-update clobbering an in-use binary
func agentGuardrailOverrides(agentType string) []string {
	switch strings.ToLower(strings.TrimSpace(agentType)) {
	case "omp":
		return []string{"PI_NO_PTY=1"}
	case "kimi", "kimi-code":
		return []string{"KIMI_CODE_NO_AUTO_UPDATE=1"}
	default:
		return nil
	}
}

// applyAgentGuardrailEnv prepares the full child process environment for agentType,
// applying case-insensitive Windows cleanup of conflicting agy update variables and
// merging overrides + agent-specific headless ACP guardrails.
func applyAgentGuardrailEnv(agentType string, baseEnv, overrides []string, goos string) []string {
	caseInsensitive := goos == "windows"
	env := baseEnv
	if strings.EqualFold(strings.TrimSpace(agentType), "agy") && goos == "windows" {
		env = procutil.StripEnvKeysWithCase(env, true, agyWindowsConflictingUpdateEnvKeys...)
		overrides = procutil.StripEnvKeysWithCase(overrides, true, agyWindowsConflictingUpdateEnvKeys...)
	}
	guardrails := agentGuardrailOverrides(agentType)
	if len(overrides) > 0 {
		env = procutil.MergeEnvWithCase(env, overrides, caseInsensitive)
	}
	if len(guardrails) > 0 {
		env = procutil.MergeEnvWithCase(env, guardrails, caseInsensitive)
	}
	return env
}
