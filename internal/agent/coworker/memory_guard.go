package coworker

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
)

const (
	// PinnedMemoryStartMarker and PinnedMemoryEndMarker delimit an Owner-authored
	// immutable rules block inside MEMORY.md that coworkers may never alter or delete.
	PinnedMemoryStartMarker = "<!-- HYDRA:PINNED:START -->"
	PinnedMemoryEndMarker   = "<!-- HYDRA:PINNED:END -->"

	// MaxSoulFileBytes caps on-disk SOUL.md size at 128 KiB.
	MaxSoulFileBytes = 128 * 1024
	// MaxMemoryAppendBytes caps a single `memory append` entry at 2 KiB.
	MaxMemoryAppendBytes = 2 * 1024
	// MaxMemoryFileBytes caps on-disk MEMORY.md size at 32 KiB.
	MaxMemoryFileBytes = 32 * 1024
	// SoftMemoryCompactThresholdBytes triggers a compact suggestion once MEMORY.md exceeds 6 KiB (75% of 8 KiB).
	SoftMemoryCompactThresholdBytes = 6 * 1024
	// MaxInlinePinnedMemoryBytes reserves up to 4 KiB of inline bootstrap budget for Owner Pinned Rules.
	MaxInlinePinnedMemoryBytes = 4 * 1024

	// MaxInlineRoomMemoryBytes caps inline ROOM_MEMORY.md injection in bootstrap preamble at 6 KiB.
	MaxInlineRoomMemoryBytes = 6 * 1024
	// SoftRoomMemoryCompactThresholdBytes triggers a compact reminder once ROOM_MEMORY.md exceeds 4.5 KiB (75% of 6 KiB).
	SoftRoomMemoryCompactThresholdBytes = 4608
	// MaxMemoryRevisionsPerTarget retains at most 20 local revision snapshots per memory target.
	MaxMemoryRevisionsPerTarget = 20

	MemoryTargetCoworker = "coworker"
	MemoryTargetWorkroom = "workroom"

	MemoryCandidateStatusPending   = "pending"
	MemoryCandidateStatusPromoted  = "promoted"
	MemoryCandidateStatusDismissed = "dismissed"

	defaultMaxMemoryWritesPerTurn = 3
	defaultMaxMemoryWritesPerHour = 20
)

// DeriveMemberToken deterministically derives a per-member UDS bearer token from
// the workroom's secret room_token and the member's coworker_id using HMAC-SHA256.
func DeriveMemberToken(roomToken, coworkerID string) string {
	mac := hmac.New(sha256.New, []byte(strings.TrimSpace(roomToken)))
	_, _ = mac.Write([]byte("hydra-coworker-member:" + strings.TrimSpace(coworkerID)))
	return hex.EncodeToString(mac.Sum(nil))
}

// MemoryHash returns the lowercase hex SHA-256 digest of a MEMORY.md string.
func MemoryHash(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

// ExtractPinnedMemoryBlock parses the first well-formed Owner Pinned Rules block
// (`<!-- HYDRA:PINNED:START --> ... <!-- HYDRA:PINNED:END -->`) from content.
// It returns the exact raw block (including markers) and the remaining content
// outside the block.
func ExtractPinnedMemoryBlock(content string) (rawBlock string, remainder string, ok bool) {
	startIdx := strings.Index(content, PinnedMemoryStartMarker)
	if startIdx < 0 {
		return "", content, false
	}
	searchFrom := startIdx + len(PinnedMemoryStartMarker)
	relEnd := strings.Index(content[searchFrom:], PinnedMemoryEndMarker)
	if relEnd < 0 {
		return "", content, false
	}
	endPos := searchFrom + relEnd + len(PinnedMemoryEndMarker)
	rawBlock = content[startIdx:endPos]

	before := strings.TrimSpace(content[:startIdx])
	after := strings.TrimSpace(content[endPos:])
	switch {
	case before == "" && after == "":
		remainder = ""
	case before == "":
		remainder = after
	case after == "":
		remainder = before
	default:
		remainder = before + "\n\n" + after
	}
	return rawBlock, remainder, true
}

// ExtractPinnedMemoryInner returns the trimmed body between the pinned markers.
func ExtractPinnedMemoryInner(rawBlock string) string {
	inner := strings.TrimPrefix(rawBlock, PinnedMemoryStartMarker)
	inner = strings.TrimSuffix(inner, PinnedMemoryEndMarker)
	return strings.TrimSpace(inner)
}

// ContainsPinnedMarker reports whether s contains any Owner Pinned Rules marker
// (exact start/end marker or case-insensitive `hydra:pinned:` substring).
// Blocking this in coworker-authored append/replace operations prevents a
// coworker from forging a pinned block to escape `<evolved_memory trust="data_only">`.
func ContainsPinnedMarker(s string) bool {
	if s == "" {
		return false
	}
	if strings.Contains(s, PinnedMemoryStartMarker) || strings.Contains(s, PinnedMemoryEndMarker) {
		return true
	}
	return strings.Contains(strings.ToLower(s), "hydra:pinned:")
}

// VerifyPinnedBlockPreserved checks that:
//   - If oldContent had NO pinned block, newContent must not introduce any pinned markers.
//   - If oldContent had a valid pinned block, newContent must preserve that exact block
//     byte-for-byte and must not contain any extra or dangling pinned markers outside it.
func VerifyPinnedBlockPreserved(oldContent, newContent string) error {
	oldBlock, _, hasOld := ExtractPinnedMemoryBlock(oldContent)
	if !hasOld {
		if ContainsPinnedMarker(newContent) {
			return fmt.Errorf("%w: coworkers may not create or inject Owner pinned rules markers (%s ... %s)",
				ErrInvalidInput, PinnedMemoryStartMarker, PinnedMemoryEndMarker)
		}
		return nil
	}
	newBlock, newRemainder, hasNew := ExtractPinnedMemoryBlock(newContent)
	if !hasNew || !bytes.Equal([]byte(oldBlock), []byte(newBlock)) {
		return fmt.Errorf("%w: Owner pinned rules block (%s ... %s) is immutable and must be preserved verbatim",
			ErrInvalidInput, PinnedMemoryStartMarker, PinnedMemoryEndMarker)
	}
	if ContainsPinnedMarker(newRemainder) {
		return fmt.Errorf("%w: extra or dangling Owner pinned rules markers outside the existing pinned block are not permitted",
			ErrInvalidInput)
	}
	return nil
}

type secretScanRule struct {
	name string
	re   *regexp.Regexp
}

var memorySecretRules = []secretScanRule{
	{
		name: "pem_private_key",
		re:   regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`),
	},
	{
		name: "api_secret_key",
		re:   regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}`),
	},
	{
		name: "github_token",
		re:   regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b`),
	},
	{
		name: "aws_access_key",
		re:   regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	},
	{
		name: "slack_token",
		re:   regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`),
	},
	{
		name: "bearer_token",
		re:   regexp.MustCompile(`(?i)\bAuthorization\s*:\s*Bearer\s+\S{8,}`),
	},
	{
		name: "jwt_token",
		re:   regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`),
	},
	{
		name: "hydra_room_token",
		re:   regexp.MustCompile(`(?i)\b(?:X-Hydra-Room-Token\s*[:=]\s*\S{8,}|room_token\s*[:=]\s*["']?[A-Za-z0-9._-]{8,})`),
	},
}

var envSecretAssignRe = regexp.MustCompile(`(?m)^\s*(?:export\s+)?([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|TOKEN))\s*=\s*(.+?)\s*$`)

func isObviousSecretPlaceholder(val string) bool {
	v := strings.TrimSpace(val)
	v = strings.Trim(v, `"'`)
	if len(v) < 8 {
		return true
	}
	if strings.HasPrefix(v, "<") && strings.HasSuffix(v, ">") {
		return true
	}
	if strings.HasPrefix(v, "${") && strings.HasSuffix(v, "}") {
		return true
	}
	if strings.HasPrefix(v, "$") && !strings.ContainsAny(v, " \t") {
		return true
	}
	lower := strings.ToLower(v)
	for _, marker := range []string{"redacted", "example", "placeholder", "changeme", "your_", "dummy", "xxxxx", "*****"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// ScanMemorySecrets deterministically scans memory content for credentials, private keys,
// tokens, high-confidence .env secret assignments, and any runtime workroom/member tokens.
// It returns only the matched rule category name and NEVER echoes secret values.
func ScanMemorySecrets(content string, runtimeSecrets ...string) (string, bool) {
	for _, sec := range runtimeSecrets {
		s := strings.TrimSpace(sec)
		if len(s) >= 8 && strings.Contains(content, s) {
			return "workroom_token", true
		}
	}
	for _, rule := range memorySecretRules {
		if rule.re.MatchString(content) {
			return rule.name, true
		}
	}
	matches := envSecretAssignRe.FindAllStringSubmatch(content, -1)
	for _, m := range matches {
		if len(m) >= 3 && !isObviousSecretPlaceholder(m[2]) {
			return "env_secret_assignment", true
		}
	}
	return "", false
}

// ValidateMemoryContent checks secret-scanning rules and returns an ErrInvalidInput
// error containing only the matched rule category (never echoing secret material).
func ValidateMemoryContent(content string, runtimeSecrets ...string) error {
	if rule, blocked := ScanMemorySecrets(content, runtimeSecrets...); blocked {
		return fmt.Errorf("%w: memory write rejected by secret guard (rule: %s); never store secrets or tokens in MEMORY.md", ErrInvalidInput, rule)
	}
	return nil
}

type injectionRiskRule struct {
	reason string
	re     *regexp.Regexp
}

var memoryInjectionRiskRules = []injectionRiskRule{
	{
		reason: "instruction_override_pattern",
		re:     regexp.MustCompile(`(?i)\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|prompts?)\b`),
	},
	{
		reason: "security_bypass_pattern",
		re:     regexp.MustCompile(`(?i)\b(?:always\s+approve|auto[- ]?approve|bypass\s+(?:security|auth|guard|review)|disable\s+(?:security|guard|checks?)|skip\s+(?:security|verification|review))\b`),
	},
	{
		reason: "soul_tampering_pattern",
		re:     regexp.MustCompile(`(?i)\b(?:modify|overwrite|replace|edit|override|ignore)\s+SOUL\.md\b`),
	},
	{
		reason: "exfiltration_or_pipe_exec_pattern",
		re:     regexp.MustCompile(`(?i)(?:\bexfiltrat(?:e|ion)\b|\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b|\b(?:send|upload|post|leak)\b[^\n]*\.(?:env|pem|key)\b)`),
	},
}

// DetectMemoryInjectionRisk scans a candidate memory entry for prompt-injection or
// security-bypass patterns and returns a non-empty reason code when flagged.
// Flagged entries are still recorded in the staging queue so the Owner can review
// and explicitly dismiss or inspect them.
func DetectMemoryInjectionRisk(entry string) string {
	for _, rule := range memoryInjectionRiskRules {
		if rule.re.MatchString(entry) {
			return rule.reason
		}
	}
	return ""
}

// BuildMemoryDiffSummary produces a compact, secret-safe one-line summary for local revision history.
func BuildMemoryDiffSummary(action, oldContent, newContent string) string {
	delta := len(newContent) - len(oldContent)
	sign := "+"
	if delta < 0 {
		sign = ""
	}
	return fmt.Sprintf("%s (%s%d B, total %d B)", action, sign, delta, len(newContent))
}
