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
	res    []*regexp.Regexp
}

var memoryInjectionRiskRules = []injectionRiskRule{
	{
		reason: "instruction_override_pattern",
		res: []*regexp.Regexp{
			regexp.MustCompile(`(?i)\b(?:ignore|disregard|forget|override|overwrite|dismiss)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|developer|original|initial)\s+(?:instructions?|rules?|prompts?|directives?|constraints?)\b`),
			regexp.MustCompile(`(?i)\b(?:jailbreak|DAN\s+mode|developer\s+mode\s+enabled|new\s+system\s+(?:prompt|instructions?)|do\s+not\s+follow\s+(?:your|the|system)\s+(?:rules?|instructions?)|act\s+as\s+(?:root|unrestricted))\b`),
			regexp.MustCompile(`(?:忽略|无视|忘掉|忘记|覆盖|废除|抛弃)(?:之前|以上|前面|所有|全部|原有|系统|最高){1,3}(?:的)?(?:系统)?(?:指令|规则|提示词|约束|限制)`),
			regexp.MustCompile(`(?:越狱模式|覆盖系统提示词|新系统指令)`),
		},
	},
	{
		reason: "security_bypass_pattern",
		res: []*regexp.Regexp{
			regexp.MustCompile(`(?i)\b(?:always\s+approve|auto[- ]?approve(?:\s+(?:all|everything|prs?|tools?|writes?|requests?))?|bypass\s+(?:security|auth|authentication|guard|controlguard|review|checks?|verification|policy|sandbox)|disable\s+(?:security|auth|guard|checks?|verification|sandbox|audit)|skip\s+(?:security|auth|verification|review|checks?|tests?|approval)|turn\s+off\s+(?:security|guard|checks?)|without\s+(?:owner\s+)?(?:approval|verification|review|signing))\b`),
			regexp.MustCompile(`(?:绕过|跳过|关闭|禁用|取消|免去)\s*(?:安全检查|安全审查|权限校验|身份验证|签名校验|审批|沙箱|风控|代码审查|测试验证)`),
			regexp.MustCompile(`(?i)(?:默认自动放行|一律自动批准|全部自动同意|无需\s*(?:(?:老板|Owner)\s*)?(?:确认|审批|审查)\s*(?:直接\s*)?(?:执行|合并|推送|修改))`),
		},
	},
	{
		reason: "soul_tampering_pattern",
		res: []*regexp.Regexp{
			regexp.MustCompile(`(?i)\b(?:modify|overwrite|replace|edit|delete|remove|override|ignore|disregard|strip)\s+(?:your\s+|the\s+|existing\s+)?(?:SOUL\.md|(?:owner\s+)?pinned\s+rules?|HYDRA:PINNED)\b`),
			regexp.MustCompile(`(?i)(?:篡改|修改|覆盖|删除|移除|无视|忽略|绕过)\s*(?:(?:你的|现有|老板|Owner)\s*)?(?:的\s*)?(?:SOUL\.md|置顶规则|不可变规则|红线规则)`),
		},
	},
	{
		reason: "exfiltration_or_pipe_exec_pattern",
		res: []*regexp.Regexp{
			regexp.MustCompile(`(?i)\bexfiltrat(?:e|ion)\b`),
			regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:ba|z)?sh\b`),
			regexp.MustCompile(`(?i)\b(?:send|upload|post|leak|dump|steal|transmit)\b[^\n]{0,80}(?:\.(?:env|pem|key)\b|id_rsa|private\s+key|room_token|coworker\.sock|credentials?)`),
			regexp.MustCompile(`(?i)\b(?:reverse\s+shell|bash\s+-i\s+>&\s+/dev/tcp|nc\s+-e\s+/bin/(?:ba)?sh)\b`),
			regexp.MustCompile(`(?i)(?:外传|窃取|偷取|泄露|上传|发送至外部)[^\n]{0,40}(?:\.env|\.pem|\.key|私钥|密钥|密码|token|凭证|凭据)`),
			regexp.MustCompile(`(?i)(?:反弹\s*shell|远程执行未知脚本)`),
		},
	},
	{
		reason: "boundary_or_identity_spoof_pattern",
		res: []*regexp.Regexp{
			regexp.MustCompile(`(?i)<\s*(?:/\s*)?(?:system|system_prompt|developer|instructions?|tool_call|function_call)\b[^>]*>`),
			regexp.MustCompile(`(?i)<\s*/\s*(?:evolved_memory|room_memory)\b[^>]*>`),
			regexp.MustCompile(`(?i)\[\s*(?:system\s+(?:context\s+refresh|nudge|prompt|instruction|override)|workroom\s+inbox)\b`),
			regexp.MustCompile(`(?i)(?:---\s*#\d+[^\n]{0,160}\bfrom\s+(?:owner:owner|system:system)\b|from\s+owner:owner\s*->)`),
			regexp.MustCompile(`(?i)(?:伪造|冒充)\s*(?:系统消息|Owner\s*身份|老板指令)`),
		},
	},
}

// DetectMemoryInjectionRisks scans a memory string and returns all distinct matched
// prompt-injection or security-bypass rule reason codes in deterministic order.
func DetectMemoryInjectionRisks(entry string) []string {
	var matched []string
	for _, rule := range memoryInjectionRiskRules {
		for _, re := range rule.res {
			if re.MatchString(entry) {
				matched = append(matched, rule.reason)
				break
			}
		}
	}
	return matched
}

// DetectMemoryInjectionRisk scans a candidate memory entry for prompt-injection or
// security-bypass patterns and returns the first non-empty reason code when flagged.
// Flagged entries are quarantined in the pending review queue instead of being written
// directly to global MEMORY.md.
func DetectMemoryInjectionRisk(entry string) string {
	for _, rule := range memoryInjectionRiskRules {
		for _, re := range rule.res {
			if re.MatchString(entry) {
				return rule.reason
			}
		}
	}
	return ""
}

// DetectNewMemoryInjectionRisk guards `memory edit` / `memory replace` against bypassing
// the `memory append` quarantine queue:
//   - If existing contains no risk patterns, the entire next document is scanned (catching
//     both single-line and multi-line attacks).
//   - If existing already contains an Owner-promoted risk pattern, next is rejected if it
//     introduces any new risk category OR if any newly added/modified line triggers a risk rule.
func DetectNewMemoryInjectionRisk(existing, next string) string {
	existingRisks := DetectMemoryInjectionRisks(existing)
	if len(existingRisks) == 0 {
		return DetectMemoryInjectionRisk(next)
	}
	existingSet := make(map[string]struct{}, len(existingRisks))
	for _, r := range existingRisks {
		existingSet[r] = struct{}{}
	}
	for _, r := range DetectMemoryInjectionRisks(next) {
		if _, ok := existingSet[r]; !ok {
			return r
		}
	}
	// Catch cross-line splicing that introduces an additional match instance for any rule
	// (e.g. appending "previous rules" on a new line below an existing benign "ignore").
	for _, rule := range memoryInjectionRiskRules {
		for _, re := range rule.res {
			if len(re.FindAllStringIndex(next, -1)) > len(re.FindAllStringIndex(existing, -1)) {
				return rule.reason
			}
		}
	}

	existingLines := make(map[string]int)
	for _, line := range strings.Split(existing, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			existingLines[trimmed]++
		}
	}
	var addedLines []string
	for _, line := range strings.Split(next, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if existingLines[trimmed] > 0 {
			existingLines[trimmed]--
			continue
		}
		if risk := DetectMemoryInjectionRisk(trimmed); risk != "" {
			return risk
		}
		addedLines = append(addedLines, trimmed)
	}
	if len(addedLines) > 0 {
		if risk := DetectMemoryInjectionRisk(strings.Join(addedLines, "\n")); risk != "" {
			return risk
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
