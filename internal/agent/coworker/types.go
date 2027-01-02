package coworker

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// Domain constants matching the frozen wire contract.
const (
	TrustStatusTrusted   = "trusted"
	TrustStatusUntrusted = "untrusted"
	TrustStatusModified  = "modified"

	PermissionReadOnly       = protocol.PermissionModeReadOnly
	PermissionDefault        = protocol.PermissionModeDefault
	PermissionWorkspaceWrite = protocol.PermissionModeWorkspaceWrite
	PermissionFullAccess     = protocol.PermissionModeFullAccess

	WorkspaceAccessRW = "rw"
	WorkspaceAccessRO = "ro"

	MemberStatusIdle         = "idle"
	MemberStatusRunning      = "running"
	MemberStatusWaitingInput = "waiting_input"
	MemberStatusError        = "error"

	WorkroomStatusActive    = "active"
	WorkroomStatusPaused    = "paused"
	WorkroomStatusCompleted = "completed"
	WorkroomStatusArchived  = "archived"

	PauseReasonNone         = ""
	PauseReasonOwnerPaused  = "owner_paused"
	PauseReasonHardFuse     = "hard_fuse"
	PauseReasonNeedsOwner   = "needs_owner"
	PauseReasonReadOnlyMode = "readonly_mode"

	SenderTypeOwner    = "owner"
	SenderTypeCoworker = "coworker"
	SenderTypeSystem   = "system"
	SenderTypeSchedule = "schedule"

	ScheduleStatusNone            = ""
	ScheduleStatusFired           = "fired"
	ScheduleStatusSkippedBusy     = "skipped_busy"
	ScheduleStatusSkippedInactive = "skipped_inactive"
	ScheduleStatusSkippedReadOnly = "skipped_readonly"
	ScheduleStatusError           = "error"

	MaxSchedulesPerWorkroom = 20
	MaxScheduleNameRunes    = 100
	MaxSchedulePromptBytes  = 8 * 1024
	MaxScheduleCronBytes    = 128
	MinScheduleGapMinutes   = 5

	MaxGroupsPerMachine        = 64
	MaxMembersPerGroup         = 12
	MaxMembersPerWorkroom      = 16
	MaxWorkspacesPerWorkroom   = 16
	MaxGroupNameRunes          = 64
	MaxGroupDescriptionBytes   = 512
	MaxGroupCharterBytes            = 4 * 1024
	MaxRoomMandateBytes             = 1024
	MaxOrgDepth                     = 3
	MaxInlineRosterBytes            = 3 * 1024
	DefaultMaxConcurrentMemberTurns = 6
	MaxConcurrentMemberTurnsLimit   = 16
	DefaultMaxSpawnsPerTurn         = 5
	DefaultMaxSpawnsPerHour         = 20
	DefaultMaxLeadGlobalCoworkers   = 64
	MaxRosterEventsPerWorkroom      = 32
	MaxRosterDeltaBytes             = 1024

	RoleTagLead      = "lead"
	RoleTagSubLead   = "sub_lead"
	RoleTagAssistant = "assistant"
	RoleTagMember    = "member"

	GroupSyncModeManual = "manual"
	GroupSyncModeAuto   = "auto"

	RosterEventKindMemberJoined    = "member_joined"
	RosterEventKindMemberLeft      = "member_left"
	RosterEventKindMemberSpawned   = "member_spawned"
	RosterEventKindMemberDestroyed = "member_destroyed"
	RosterEventKindMemberUpdated   = "member_updated"
	RosterEventKindMemberAborted   = "member_aborted"
	RosterEventKindMemberRefreshed = "member_refreshed"
	RosterEventKindGroupImported   = "group_imported"
	RosterEventKindGroupSynced     = "group_synced"
	RosterEventKindLeadChanged       = "lead_changed"
	RosterEventKindOrgUpdated        = "org_updated"
	RosterEventKindWorkspacesUpdated = "workspaces_updated"

	MessageKindMessage        = "message"
	MessageKindHandoff        = "handoff"
	MessageKindEscalation     = "escalation"
	MessageKindCompletion     = "completion"
	MessageKindContextRefresh = "context_refresh"
	MessageKindSystemNotice   = "system_notice"
	MessageKindFallbackReply  = "fallback_reply"

	DefaultMaxAutonomousTurns = 40
	DefaultSoftEscalateTurns  = 10
	DefaultTurnStallWarnSec   = 600  // 10 minutes
	DefaultTurnStallHardSec   = 3600 // 60 minutes
	MinTurnStallWarnSec       = 60   // 1 minute (0 disables soft warning)
	MinTurnStallHardSec       = 60   // 1 minute
	MaxTurnStallHardSec       = 3600 // 60 minutes hard cap
	DefaultMessagePageLimit   = 50
	MaxMessagePageLimit       = 200
	MaxSoulPreviewRunes       = 240
)

// Sentinel errors for the coworker subsystem.
var (
	ErrNotFound         = errors.New("coworker: not found")
	ErrInvalidInput     = errors.New("coworker: invalid input")
	ErrUntrusted        = errors.New("coworker: untrusted")
	ErrForbidden        = errors.New("coworker: forbidden")
	ErrRateLimited      = errors.New("coworker: rate limited")
	ErrReadOnly         = errors.New("coworker: read-only")
	ErrConflict         = errors.New("coworker: conflict")
	ErrAlreadyDelivered = errors.New("coworker: message already delivered")
)

var (
	coworkerIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
	roomIDPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
)

// ValidateCoworkerID enforces the strict slug pattern ^[a-z0-9][a-z0-9_-]{0,47}$
// which also precludes path separators, traversal segments (".."), and control chars.
func ValidateCoworkerID(id string) error {
	if !coworkerIDPattern.MatchString(id) {
		return fmt.Errorf("%w: invalid coworker id %q (must match ^[a-z0-9][a-z0-9_-]{0,47}$)", ErrInvalidInput, id)
	}
	return nil
}

// ValidateMountID validates a workroom workspace mount ID slug.
func ValidateMountID(id string) error {
	if !coworkerIDPattern.MatchString(id) {
		return fmt.Errorf("%w: invalid mount id %q (must match ^[a-z0-9][a-z0-9_-]{0,47}$)", ErrInvalidInput, id)
	}
	return nil
}

// ValidateRoomID validates a workroom ID slug.
func ValidateRoomID(id string) error {
	if !roomIDPattern.MatchString(id) {
		return fmt.Errorf("%w: invalid room id %q", ErrInvalidInput, id)
	}
	return nil
}

// ValidateScheduleID validates a workroom schedule ID slug.
func ValidateScheduleID(id string) error {
	if !roomIDPattern.MatchString(id) {
		return fmt.Errorf("%w: invalid schedule id %q", ErrInvalidInput, id)
	}
	return nil
}

// ValidateTurnStallConfig enforces strict bounds for a workroom's silent stall
// soft-warning and hard-timeout configuration:
//   - hardSec must be in [60, 3600] (1 to 60 minutes)
//   - warnSec must be 0 (disabled) or in [60, hardSec-1]
func ValidateTurnStallConfig(warnSec, hardSec int) error {
	if hardSec < MinTurnStallHardSec || hardSec > MaxTurnStallHardSec {
		return fmt.Errorf("%w: turn_stall_hard_sec must be between %d and %d seconds (got %d)", ErrInvalidInput, MinTurnStallHardSec, MaxTurnStallHardSec, hardSec)
	}
	if warnSec != 0 && (warnSec < MinTurnStallWarnSec || warnSec >= hardSec) {
		return fmt.Errorf("%w: turn_stall_warn_sec must be 0 or between %d and %d seconds (got %d)", ErrInvalidInput, MinTurnStallWarnSec, hardSec-1, warnSec)
	}
	return nil
}

// ResolveTurnStallConfig resolves optional warn/hard pointers with defaults and
// validates the resulting pair via ValidateTurnStallConfig.
func ResolveTurnStallConfig(warnPtr, hardPtr *int, defaultHardSec int) (int, int, error) {
	if defaultHardSec < MinTurnStallHardSec || defaultHardSec > MaxTurnStallHardSec {
		defaultHardSec = DefaultTurnStallHardSec
	}
	hardSec := defaultHardSec
	if hardPtr != nil {
		hardSec = *hardPtr
	}
	var warnSec int
	if warnPtr != nil {
		warnSec = *warnPtr
	} else if DefaultTurnStallWarnSec < hardSec {
		warnSec = DefaultTurnStallWarnSec
	} else {
		warnSec = 0
	}
	if err := ValidateTurnStallConfig(warnSec, hardSec); err != nil {
		return 0, 0, err
	}
	return warnSec, hardSec, nil
}

// ValidateMaxConcurrentTurns enforces that max_concurrent_turns is either 0
// (inherit manager default) or within [1, MaxConcurrentMemberTurnsLimit].
func ValidateMaxConcurrentTurns(v int) error {
	if v == 0 || (v >= 1 && v <= MaxConcurrentMemberTurnsLimit) {
		return nil
	}
	return fmt.Errorf("%w: max_concurrent_turns must be 0 or between 1 and %d (got %d)", ErrInvalidInput, MaxConcurrentMemberTurnsLimit, v)
}

// NormalizeCLIPermission validates and normalizes a CLI permission mode.
// Only canonical hyphenated protocol.PermissionMode* values are accepted.
func NormalizeCLIPermission(perm string) (string, error) {
	p := strings.ToLower(strings.TrimSpace(perm))
	if p == "" {
		return PermissionDefault, nil
	}
	switch p {
	case PermissionReadOnly, PermissionDefault, PermissionWorkspaceWrite, PermissionFullAccess:
		return p, nil
	default:
		return "", fmt.Errorf("%w: unsupported cli_permission %q (want read-only, default, workspace-write, or full-access)", ErrInvalidInput, perm)
	}
}

// permissionRank orders CLI permission modes strictly by privilege level:
// read-only(0) < default(1) < workspace-write(2) < full-access(3).
func permissionRank(perm string) int {
	p, err := NormalizeCLIPermission(perm)
	if err != nil {
		return 0
	}
	switch p {
	case PermissionReadOnly:
		return 0
	case PermissionDefault:
		return 1
	case PermissionWorkspaceWrite:
		return 2
	case PermissionFullAccess:
		return 3
	default:
		return 1
	}
}

// minCLIPermission returns the lower-privileged permission mode between a and b.
func minCLIPermission(a, b string) string {
	pa, errA := NormalizeCLIPermission(a)
	if errA != nil {
		pa = PermissionReadOnly
	}
	pb, errB := NormalizeCLIPermission(b)
	if errB != nil {
		pb = PermissionReadOnly
	}
	if permissionRank(pa) <= permissionRank(pb) {
		return pa
	}
	return pb
}

// ValidateWorkspaceAccess validates a workspace mount access mode ("rw" or "ro").
func ValidateWorkspaceAccess(access string) error {
	switch access {
	case WorkspaceAccessRW, WorkspaceAccessRO:
		return nil
	default:
		return fmt.Errorf("%w: invalid workspace access %q (want rw or ro)", ErrInvalidInput, access)
	}
}

// ValidateWorkroomStatus validates a workroom lifecycle status.
func ValidateWorkroomStatus(status string) error {
	switch status {
	case WorkroomStatusActive, WorkroomStatusPaused, WorkroomStatusCompleted, WorkroomStatusArchived:
		return nil
	default:
		return fmt.Errorf("%w: invalid workroom status %q", ErrInvalidInput, status)
	}
}

// ValidatePauseReason validates a workroom pause reason.
func ValidatePauseReason(reason string) error {
	switch reason {
	case PauseReasonNone, PauseReasonOwnerPaused, PauseReasonHardFuse, PauseReasonNeedsOwner, PauseReasonReadOnlyMode:
		return nil
	default:
		return fmt.Errorf("%w: invalid pause_reason %q", ErrInvalidInput, reason)
	}
}

// ValidateMemberStatus validates a workroom member runtime status.
func ValidateMemberStatus(status string) error {
	switch status {
	case MemberStatusIdle, MemberStatusRunning, MemberStatusWaitingInput, MemberStatusError:
		return nil
	default:
		return fmt.Errorf("%w: invalid member status %q", ErrInvalidInput, status)
	}
}

// ValidateSenderType validates a workroom message sender_type.
func ValidateSenderType(senderType string) error {
	switch senderType {
	case SenderTypeOwner, SenderTypeCoworker, SenderTypeSystem, SenderTypeSchedule:
		return nil
	default:
		return fmt.Errorf("%w: invalid sender_type %q", ErrInvalidInput, senderType)
	}
}

// ValidateMessageKind validates a workroom message kind.
func ValidateMessageKind(kind string) error {
	switch kind {
	case MessageKindMessage,
		MessageKindHandoff,
		MessageKindEscalation,
		MessageKindCompletion,
		MessageKindContextRefresh,
		MessageKindSystemNotice,
		MessageKindFallbackReply:
		return nil
	default:
		return fmt.Errorf("%w: invalid message kind %q", ErrInvalidInput, kind)
	}
}

// NormalizeScopeRoot validates and canonicalizes a scope_root path.
// An empty string represents global scope. Non-empty paths must be absolute,
// contain no control characters or ".." traversal components after cleaning,
// and resolve against policy when policy is non-nil.
func NormalizeScopeRoot(scopeRoot string, policy *fspolicy.Policy) (string, error) {
	trimmed := strings.TrimSpace(scopeRoot)
	if trimmed == "" {
		return "", nil
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", fmt.Errorf("%w: scope_root contains control characters", ErrInvalidInput)
	}
	if !filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("%w: scope_root must be an absolute path", ErrInvalidInput)
	}
	for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: scope_root must not contain path traversal segments", ErrInvalidInput)
		}
	}
	clean := filepath.Clean(trimmed)
	if policy != nil {
		if !policy.IsPathAllowed(clean) {
			return "", fmt.Errorf("%w: scope_root %q is outside allowed workspace roots", ErrInvalidInput, clean)
		}
	}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		clean = filepath.Clean(resolved)
		if policy != nil && !policy.IsPathAllowed(clean) {
			return "", fmt.Errorf("%w: resolved scope_root %q is outside allowed workspace roots", ErrInvalidInput, clean)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("%w: resolve scope_root: %v", ErrInvalidInput, err)
	}
	return clean, nil
}

// ComputeConfigHash returns the deterministic SHA-256 hex digest over canonical
// coworker.yaml and SOUL.md bytes with explicit length-prefixed framing.
func ComputeConfigHash(yamlBytes, soulBytes []byte) string {
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "coworker.yaml:%d\n", len(yamlBytes))
	_, _ = h.Write(yamlBytes)
	_, _ = fmt.Fprintf(h, "\nSOUL.md:%d\n", len(soulBytes))
	_, _ = h.Write(soulBytes)
	return hex.EncodeToString(h.Sum(nil))
}

// SoulPreview extracts a single-line bounded preview from SOUL.md content.
func SoulPreview(soulMD string) string {
	lines := strings.Split(strings.ReplaceAll(soulMD, "\r\n", "\n"), "\n")
	parts := make([]string, 0, 4)
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		trimmed = strings.TrimLeft(trimmed, "# ")
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" {
			continue
		}
		parts = append(parts, trimmed)
		if len(strings.Join(parts, " ")) >= MaxSoulPreviewRunes {
			break
		}
	}
	joined := strings.Join(parts, " ")
	runes := []rune(joined)
	if len(runes) > MaxSoulPreviewRunes {
		return strings.TrimSpace(string(runes[:MaxSoulPreviewRunes])) + "..."
	}
	return joined
}
