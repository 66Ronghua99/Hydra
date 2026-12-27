package clidesc

import (
	"fmt"
	"strings"
)

const (
	// MinAPIKeyValueBytes is the minimum byte length of a trimmed API key value.
	MinAPIKeyValueBytes = 8
	// MaxAPIKeyValueBytes is the maximum byte length of a trimmed API key value.
	MaxAPIKeyValueBytes = 512
)

// APIKeySpec defines a hardcoded official provider API key allowlist entry.
type APIKeySpec struct {
	EnvKey      string
	ProviderID  string
	DisplayName string
	Consumers   []string
}

var allowedAPIKeyBaseSpecs = []struct {
	envKey      string
	providerID  string
	displayName string
}{
	{envKey: "OPENAI_API_KEY", providerID: "openai", displayName: "OpenAI"},
	{envKey: "ANTHROPIC_API_KEY", providerID: "anthropic", displayName: "Anthropic"},
	{envKey: "MOONSHOT_API_KEY", providerID: "moonshot", displayName: "Moonshot (Kimi)"},
	{envKey: "DEEPSEEK_API_KEY", providerID: "deepseek", displayName: "DeepSeek"},
	{envKey: "OPENROUTER_API_KEY", providerID: "openrouter", displayName: "OpenRouter"},
	{envKey: "DASHSCOPE_API_KEY", providerID: "dashscope", displayName: "Alibaba DashScope (Qwen)"},
}

var (
	allAPIKeySpecs []APIKeySpec
	apiKeySpecMap  map[string]APIKeySpec
)

func init() {
	allAPIKeySpecs = make([]APIKeySpec, 0, len(allowedAPIKeyBaseSpecs))
	apiKeySpecMap = make(map[string]APIKeySpec, len(allowedAPIKeyBaseSpecs))
	for _, base := range allowedAPIKeyBaseSpecs {
		consumers := make([]string, 0)
		for _, cliSpec := range supportedCLISpecs {
			for _, envKey := range cliSpec.AllowedAPIKeyEnvs {
				if envKey == base.envKey {
					consumers = append(consumers, cliSpec.ID)
					break
				}
			}
		}
		spec := APIKeySpec{
			EnvKey:      base.envKey,
			ProviderID:  base.providerID,
			DisplayName: base.displayName,
			Consumers:   consumers,
		}
		allAPIKeySpecs = append(allAPIKeySpecs, spec)
		apiKeySpecMap[base.envKey] = spec
	}
}

func cloneAPIKeySpec(spec APIKeySpec) APIKeySpec {
	cp := spec
	cp.Consumers = make([]string, len(spec.Consumers))
	copy(cp.Consumers, spec.Consumers)
	return cp
}

// AllAPIKeySpecs returns a defensive copy of all hardcoded official provider
// API key allowlist entries in canonical order.
func AllAPIKeySpecs() []APIKeySpec {
	out := make([]APIKeySpec, len(allAPIKeySpecs))
	for i, spec := range allAPIKeySpecs {
		out[i] = cloneAPIKeySpec(spec)
	}
	return out
}

// AllowedAPIKeySpec returns the allowlisted APIKeySpec for exact case-sensitive envKey.
func AllowedAPIKeySpec(envKey string) (APIKeySpec, bool) {
	spec, ok := apiKeySpecMap[envKey]
	if !ok {
		return APIKeySpec{}, false
	}
	return cloneAPIKeySpec(spec), true
}

// ValidateAPIKeyEnvValue verifies that an already-trimmed API key value has
// byte length in [MinAPIKeyValueBytes, MaxAPIKeyValueBytes] and contains no
// NUL, CR, LF, or ASCII control characters (< 0x20 or 0x7f).
// Error messages never include the key value itself.
func ValidateAPIKeyEnvValue(val string) error {
	if len(val) < MinAPIKeyValueBytes || len(val) > MaxAPIKeyValueBytes {
		return fmt.Errorf("api key value must be between %d and %d bytes", MinAPIKeyValueBytes, MaxAPIKeyValueBytes)
	}
	for i := 0; i < len(val); i++ {
		b := val[i]
		if b < 0x20 || b == 0x7f {
			return fmt.Errorf("api key value contains disallowed control characters")
		}
	}
	return nil
}

// NormalizeAndValidateAPIKeyValue trims outer whitespace and validates the key value.
// Error messages never include the key value itself.
func NormalizeAndValidateAPIKeyValue(raw string) (string, error) {
	// Reject embedded CR/LF/NUL/control chars even before trimming so leading/trailing
	// newlines or NUL bytes cannot slip past TrimSpace.
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if b == 0x00 || b == '\r' || b == '\n' || (b < 0x20 && b != ' ' && b != '\t') || b == 0x7f {
			return "", fmt.Errorf("api key value contains disallowed control characters")
		}
	}
	trimmed := strings.TrimSpace(raw)
	if err := ValidateAPIKeyEnvValue(trimmed); err != nil {
		return "", err
	}
	return trimmed, nil
}
