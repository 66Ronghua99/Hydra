package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

// ResolvedImage holds a locally validated image attachment ready for driver transmission.
type ResolvedImage struct {
	MIMEType   string
	DataBase64 string
	Name       string
	SizeBytes  int
}

// ResolvedFile holds a locally validated, read-only project file context item.
type ResolvedFile struct {
	RelPath   string
	AbsPath   string
	URI       string
	MIMEType  string
	StartLine int
	EndLine   int
	Mode      string // "embedded" | "link"
	Content   string
	SizeBytes int64
}

// PromptInput carries user prompt text along with optional validated multimodal attachments.
type PromptInput struct {
	Text   string
	Images []ResolvedImage
	Files  []ResolvedFile
}

func (p PromptInput) HasContent() bool {
	return strings.TrimSpace(p.Text) != "" || len(p.Images) > 0 || len(p.Files) > 0
}

// SessionKey uniquely identifies a session within an agent-server instance.
type SessionKey struct {
	AgentType string
	SessionID string
}

func (k SessionKey) String() string {
	return k.AgentType + ":" + k.SessionID
}

const (
	ToolApprovalNone = ""
	ToolApprovalAll  = "all"
	// ToolApprovalDeny automatically denies/cancels any tool approval or interactive prompt
	// for headless non-interactive ephemeral sessions (e.g. AI coworker draft generation)
	// so they never deadlock waiting for a human UI response.
	ToolApprovalDeny = "deny"
)

// ConfigPatch represents an incremental update to a session's runtime configuration.
type ConfigPatch struct {
	PermissionMode   *string  `json:"permission_mode,omitempty"`
	Model            *string  `json:"model,omitempty"`
	Effort           *string  `json:"effort,omitempty"`
	AgentMode        *string  `json:"agent_mode,omitempty"`
	AutoApproveTools bool     `json:"-"`
	ToolApprovalMode string   `json:"-"`
	UseBotBroker     bool     `json:"-"`
	AdditionalDirs   []string `json:"-"`
}

func (p ConfigPatch) EffectiveToolApprovalMode() string {
	switch strings.ToLower(strings.TrimSpace(p.ToolApprovalMode)) {
	case ToolApprovalDeny:
		return ToolApprovalDeny
	case ToolApprovalAll:
		return ToolApprovalAll
	}
	if p.AutoApproveTools {
		return ToolApprovalAll
	}
	return ToolApprovalNone
}

func (p ConfigPatch) IsEmpty() bool {
	return p.PermissionMode == nil && p.Model == nil && p.Effort == nil && p.AgentMode == nil && !p.AutoApproveTools && p.ToolApprovalMode == ""
}

// InteractionResponse delivers the owner's decision or answers for a PendingInteraction.
type InteractionResponse struct {
	InteractionID string              `json:"interaction_id"`
	Decision      string              `json:"decision,omitempty"`
	Answers       map[string][]string `json:"answers,omitempty"`
	CustomTexts   map[string]string   `json:"custom_texts,omitempty"`
}

// OpenSessionRequest opens (creates or resumes) an interactive native session.
type OpenSessionRequest struct {
	AgentType    string
	SessionID    string // empty when CreateNew is true
	ProjectPath  string
	AppDataDir   string // optional isolated CLI app-data dir (e.g. Orca agy-sessions/<hash>)
	CreateNew    bool
	UseBotBroker bool
	Patch        ConfigPatch
	Policy       config.CLIPolicy
}

// ActiveSessionSnapshot captures the driver's live view immediately after OpenSession.
type ActiveSessionSnapshot struct {
	SessionID string
	Config    protocol.SessionConfigState
	Commands  []protocol.SlashCommand
	Running   bool
}

// PermissionDecision captures a structured permission/approval decision made by a runtime driver.
type PermissionDecision struct {
	ToolTitle string `json:"tool_title,omitempty"`
	ToolKind  string `json:"tool_kind,omitempty"`
	Verdict   string `json:"verdict"` // "auto_approved" | "escalated" | "cancelled"
	OptionID  string `json:"option_id,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// TurnOutcome aliases the wire-level structured turn outcome emitted by drivers.
type TurnOutcome = protocol.TurnOutcome

// LiveSegment aliases the wire-level segmented assistant streaming block.
type LiveSegment = protocol.LiveSegment

// ActiveTurnSnapshot captures a point-in-time view of an active turn's live projection
// and broker replay cursor for hot-reload durability.
type ActiveTurnSnapshot struct {
	LiveRevision          uint64                 `json:"live_revision"`
	TurnID                string                 `json:"turn_id,omitempty"`
	TurnBaseSeq           int64                  `json:"turn_base_seq,omitempty"`
	Segments              []protocol.LiveSegment `json:"segments,omitempty"`
	Truncated             bool                   `json:"truncated,omitempty"`
	Degraded              bool                   `json:"degraded,omitempty"`
	DegradedReason        string                 `json:"degraded_reason,omitempty"`
	LastAckedBrokerSeq    uint64                 `json:"last_acked_broker_seq,omitempty"`
	SnapshotDroppedFrames uint64                 `json:"snapshot_dropped_frames,omitempty"`
}

// DeterministicInteractionID derives a stable interaction ID ("int-<16-hex>") from
// (agentType, sessionID, canonicalized rawRPCID) so broker hot-reload replays yield
// identical interaction IDs. Falls back to a random UUID-derived ID only when rawRPCID is empty.
func DeterministicInteractionID(agentType, sessionID string, rawRPCID json.RawMessage) string {
	trimmed := bytes.TrimSpace(rawRPCID)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "int-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
	}
	canon, err := protocol.CanonicalPayloadBytes(trimmed)
	if err != nil {
		canon = trimmed
	}
	payload := clidesc.NormalizeAgentType(agentType) + "\x00" + strings.TrimSpace(sessionID) + "\x00" + string(canon)
	sum := sha256.Sum256([]byte(payload))
	return "int-" + hex.EncodeToString(sum[:8])
}

// TurnOutcomeFromError constructs a structured TurnOutcome from a turn ID and optional error.
func TurnOutcomeFromError(turnID string, err error) protocol.TurnOutcome {
	if err == nil {
		return protocol.TurnOutcome{
			TurnID: turnID,
			State:  "completed",
		}
	}
	return protocol.TurnOutcome{
		TurnID: turnID,
		State:  "error",
		Error:  err.Error(),
	}
}

// MaxContextTelemetryTokens is the upper bound accepted for driver-reported token counts
// and context window sizes (100M tokens) to prevent malformed JSON or integer overflow
// from poisoning context health calculations or SQLite telemetry rows.
const MaxContextTelemetryTokens = 100_000_000

// ContextTelemetry carries optional driver-level context window signals
// (e.g. Codex contextCompaction or ACP/Codex token usage updates).
type ContextTelemetry struct {
	Compacted     bool
	InputTokens   int
	ContextWindow int
}

// SanitizeContextTelemetryInt validates an integer token count or context window size.
// Non-positive values and values exceeding MaxContextTelemetryTokens return 0.
func SanitizeContextTelemetryInt(v int) int {
	if v <= 0 || v > MaxContextTelemetryTokens {
		return 0
	}
	return v
}

// SanitizeContextTelemetryJSONNumber parses a raw JSON number representing a token count
// or context window size. Non-numbers, negatives, non-integer fractions, NaN/Inf, and
// values exceeding MaxContextTelemetryTokens return 0.
func SanitizeContextTelemetryJSONNumber(raw json.RawMessage) int {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0
	}
	// Reject non-number JSON literals (strings, objects, arrays, booleans) and negatives.
	if trimmed[0] < '0' || trimmed[0] > '9' {
		return 0
	}
	if i64, err := strconv.ParseInt(string(trimmed), 10, 64); err == nil {
		if i64 <= 0 || i64 > MaxContextTelemetryTokens {
			return 0
		}
		return int(i64)
	}
	// Accept exact integral JSON numbers in float/scientific notation (e.g. 1e6, 13505.0),
	// while rejecting NaN, Inf, non-integer fractions (e.g. 12.5), and out-of-range values.
	f, err := strconv.ParseFloat(string(trimmed), 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f > float64(MaxContextTelemetryTokens) {
		return 0
	}
	if math.Trunc(f) != f {
		return 0
	}
	return int(f)
}

// firstValidContextTelemetryJSONNumber returns the first positive, sanitized token
// count or window size from vals, falling through past absent, null, zero, negative,
// or malformed candidate fields.
func firstValidContextTelemetryJSONNumber(vals ...json.RawMessage) int {
	for _, raw := range vals {
		if v := SanitizeContextTelemetryJSONNumber(raw); v > 0 {
			return v
		}
	}
	return 0
}

// DriverCallbacks receives asynchronous real-time events from a Driver.
// All callbacks must be safe for concurrent invocation by drivers.
type DriverCallbacks struct {
	OnConfigChanged          func(key SessionKey, cfg protocol.SessionConfigState)
	OnCommandsChanged        func(key SessionKey, commands []protocol.SlashCommand)
	OnActivity               func(key SessionKey, act protocol.LiveActivity)
	OnTurnStarted            func(key SessionKey, turnID string)
	OnContentDelta           func(key SessionKey, turnID, segmentID, deltaMarkdown string)
	OnSegmentBoundary        func(key SessionKey, turnID, segmentID, reason string)
	OnInteractionRequested   func(key SessionKey, item protocol.PendingInteraction)
	OnInteractionResolved    func(key SessionKey, interactionID string)
	OnTurnFinished           func(key SessionKey, outcome protocol.TurnOutcome)
	OnContextTelemetry       func(key SessionKey, ev ContextTelemetry)
	OnReplayDegraded         func(key SessionKey, droppedFrames uint64, reason string)
	OnProcessExited          func(agentType string, sessionIDs []string, err error)
	OnAutoApproved           func(key SessionKey, title, optionID string)
	OnPermissionDecision     func(key SessionKey, dec PermissionDecision)
	CheckAdapterStillRunning func(key SessionKey) bool
}

// Driver abstracts a native bidirectional CLI protocol backend (ACP or Codex app-server).
type Driver interface {
	AgentType() string
	Available(policy config.CLIPolicy) bool
	SetCallbacks(cb DriverCallbacks)
	ListCatalog(ctx context.Context, policy config.CLIPolicy, projectPath string) (*protocol.CLICatalog, error)
	OpenSession(ctx context.Context, req OpenSessionRequest) (*ActiveSessionSnapshot, error)
	UpdateConfig(ctx context.Context, sessionID string, patch ConfigPatch, policy config.CLIPolicy) (*protocol.SessionConfigState, error)
	SendPrompt(ctx context.Context, sessionID string, input PromptInput, patch *ConfigPatch, policy config.CLIPolicy) error
	RespondInteraction(ctx context.Context, sessionID string, resp InteractionResponse) error
	CancelTurn(ctx context.Context, sessionID string) error
	CloseSession(ctx context.Context, sessionID string) error
	EvictIdleProcess(ctx context.Context, idleTTL time.Duration)
	Shutdown(ctx context.Context) error
}

// RevertableDriver is optionally implemented by Drivers that support native in-place
// conversation history truncation (e.g. Codex `thread/revert`).
type RevertableDriver interface {
	RevertSession(ctx context.Context, sessionID, projectPath, beforeTurnID string, userTurnIndex int, policy config.CLIPolicy) error
}

// ImageCapabilityReporter is optionally implemented by Drivers that expose cached
// multimodal image support without spawning any subprocesses.
type ImageCapabilityReporter interface {
	CachedImageSupport() (supported bool, known bool)
}

// ForkableDriver is optionally implemented by Drivers that support native session forking
// (Codex `thread/fork` with optional historical `lastTurnId`, ACP `session/fork` at tail).
type ForkableDriver interface {
	SupportsMidHistoryFork() bool
	ForkSession(ctx context.Context, sessionID, projectPath, lastTurnID string, userTurnIndex int, policy config.CLIPolicy) (string, error)
}

// ReattachedSession describes a live session reconstructed from the detached runtime broker.
type ReattachedSession struct {
	SessionID    string
	ProjectPath  string
	AppDataDir   string
	UseBotBroker bool
	Config       protocol.SessionConfigState
	Commands     []protocol.SlashCommand
	Running      bool
	TurnID       string
	ActiveTurn   *ActiveTurnSnapshot
}

// ActiveTurnSnapshotSyncer is optionally implemented by broker-backed drivers to persist
// an in-flight turn's live projection into broker session metadata for hot-reload recovery.
type ActiveTurnSnapshotSyncer interface {
	SyncActiveTurnSnapshot(sessionID string, snap *ActiveTurnSnapshot)
	CurrentBrokerSeq(sessionID string) uint64
	CurrentDispatchBrokerSeq(sessionID string) uint64
}

// BrokerAttachableDriver is optionally implemented by Drivers that host CLI child processes
// through the detached runtime broker and support seamless attach, replay, and detach.
type BrokerAttachableDriver interface {
	SetBrokerProvider(ensureFn func(ctx context.Context) (*broker.Client, error), registerConnFn func(procID string, conn brokerProcConn), unregisterConnFn func(procID string, conn brokerProcConn))
	AttachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession
	ReplayFromBroker(ctx context.Context, client *broker.Client) error
	Detach()
}

// BotBrokerAwareDriver is optionally implemented by BrokerAttachableDrivers that
// route UseBotBroker sessions to a dedicated Bot runtime broker instance.
type BotBrokerAwareDriver interface {
	SetBotBrokerProvider(
		ensureBotFn func(ctx context.Context) (*broker.Client, error),
		registerBotConnFn func(procID string, conn brokerProcConn),
		unregisterBotConnFn func(procID string, conn brokerProcConn),
	)
	AttachFromBotBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession
}

// IdleRecyclableDriver is optionally implemented by Drivers that can invalidate
// cached catalogs and gracefully close all idle runtime connections when no turns
// or interactions are active (e.g. after switching CLI OAuth accounts).
type IdleRecyclableDriver interface {
	RecycleIdle(ctx context.Context) (recycled bool, activeTurns int)
}

// ResidentProcessInfo describes a live CLI runtime process hosted by a Driver
// for global max_resident_procs LRU eviction decisions.
type ResidentProcessInfo struct {
	ProcKey    string
	AgentType  string
	AppDataDir string
	BotBroker  bool
	LastUsedAt time.Time
	InUse      int
	Busy       bool
	SessionIDs []string
}

// TurnStateHooks provides optional watcher-side state queries and targeted rescans
// used by runtime.Manager to lock turnBaseSeq, verify disk persistence on turn finish,
// and detect out-of-band adapter background execution (e.g. agy).
type TurnStateHooks interface {
	LookupSessionSeqWatermark(agentType, sessionID string) (assistantSeq int64, userSeq int64)
	ScanSessionNow(ctx context.Context, agentType, sessionID string)
	IsAdapterBackgroundRunning(agentType, sessionID string) bool
}

// ResidentProcessManager is optionally implemented by Drivers to report live CLI
// child processes and evict a specific idle process under LRU memory pressure.
type ResidentProcessManager interface {
	ResidentProcesses() []ResidentProcessInfo
	// EvictIdleProcessByKey evicts procKey only if it is idle AND has no bound
	// sessions outside expectedSessionIDs (closing the TOCTOU window for newly
	// attached sessions). Returns (true, evictedSessionIDs) on eviction.
	EvictIdleProcessByKey(ctx context.Context, procKey string, expectedSessionIDs []string) (evicted bool, evictedSessionIDs []string)
}
