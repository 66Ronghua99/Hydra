package clidesc

import (
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
)

const (
	// MaxClaudeBaseURLBytes caps Claude Provider Profile Base URL length.
	MaxClaudeBaseURLBytes = 256
)

var claudeModelNameRE = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$`)

var blockedMetadataHosts = map[string]struct{}{
	"metadata.google.internal": {},
	"metadata.goog":            {},
	"metadata":                 {},
	"instance-data":            {},
}

// ValidateClaudeBaseURL strictly validates and normalizes a Claude Code provider base URL:
//   - Requires https:// scheme only (rejects http://, file://, etc.)
//   - Rejects userinfo (user:pass@), query (?), fragment (#), control chars, and > 256 bytes
//   - Rejects cloud metadata / link-local / unspecified SSRF targets
//     (169.254.0.0/16, fe80::/10, 0.0.0.0/8, [::], metadata.google.internal)
//   - Strips trailing slashes from the path for clean canonicalization.
func ValidateClaudeBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("base_url is required")
	}
	if len(trimmed) > MaxClaudeBaseURLBytes {
		return "", fmt.Errorf("base_url exceeds maximum length (%d bytes)", MaxClaudeBaseURLBytes)
	}
	for i := 0; i < len(trimmed); i++ {
		b := trimmed[i]
		if b < 0x20 || b == 0x7f {
			return "", fmt.Errorf("base_url contains disallowed control characters")
		}
	}
	if strings.ContainsAny(trimmed, "?#") {
		return "", fmt.Errorf("base_url must not contain query parameters or fragments")
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid base_url: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("base_url must use https:// scheme")
	}
	if u.User != nil {
		return "", fmt.Errorf("base_url must not embed credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("base_url must not contain query parameters or fragments")
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return "", fmt.Errorf("base_url must include a valid host")
	}
	if err := checkClaudeHostSSRF(host); err != nil {
		return "", err
	}

	u.Scheme = "https"
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u.String(), nil
}

func checkClaudeHostSSRF(host string) error {
	normHost := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if normHost == "" {
		return fmt.Errorf("base_url host is empty")
	}
	if _, blocked := blockedMetadataHosts[normHost]; blocked {
		return fmt.Errorf("base_url host %q is blocked by SSRF policy", host)
	}
	if addr, err := netip.ParseAddr(normHost); err == nil {
		unmapped := addr.Unmap()
		if unmapped.IsUnspecified() || unmapped.IsLinkLocalUnicast() || unmapped.IsLinkLocalMulticast() || unmapped.IsMulticast() {
			return fmt.Errorf("base_url address %q is blocked by SSRF policy", host)
		}
		if unmapped.Is4() {
			octets := unmapped.As4()
			if octets[0] == 0 {
				return fmt.Errorf("base_url address %q is blocked by SSRF policy", host)
			}
			if octets[0] == 169 && octets[1] == 254 {
				return fmt.Errorf("base_url address %q is blocked by SSRF policy", host)
			}
		}
	}
	return nil
}

// ValidateClaudeModelName validates an optional Claude model override identifier.
// Empty string is rejected here; callers should skip empty optional fields before calling.
func ValidateClaudeModelName(raw string) error {
	if !claudeModelNameRE.MatchString(raw) {
		return fmt.Errorf("invalid model identifier %q", raw)
	}
	return nil
}

// ValidateClaudeProfileEnvVar reports whether key is one of the 8 Claude-specific
// provider profile environment variables and validates its value strictly.
// Returns (false, nil) if key is not a Claude profile variable.
func ValidateClaudeProfileEnvVar(key, val string) (bool, error) {
	switch key {
	case "ANTHROPIC_BASE_URL":
		if _, err := ValidateClaudeBaseURL(val); err != nil {
			return true, err
		}
		return true, nil
	case "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY":
		if err := ValidateAPIKeyEnvValue(val); err != nil {
			return true, err
		}
		return true, nil
	case "ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL":
		if err := ValidateClaudeModelName(val); err != nil {
			return true, err
		}
		return true, nil
	case "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":
		if val != "1" && val != "0" {
			return true, fmt.Errorf("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC must be 0 or 1")
		}
		return true, nil
	default:
		return false, nil
	}
}
