package broker

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
)

const (
	ProtocolVersion           = 1
	MaxFrameBytes             = 16*1024*1024 + 64*1024
	DefaultRingMaxBytes       = 512 * 1024
	DefaultRingMaxFrames      = 1000
	DefaultMaxSingleRingBytes = 128 * 1024
	DefaultCriticalMaxFrames  = 64
	DefaultPendingMaxReqs     = 64
	DefaultIdleExitTTL            = 5 * time.Minute
	DefaultOrphanEvictTTL         = 30 * time.Minute
	DefaultOrphanSilentTurnTTL    = 5 * time.Minute
	DefaultMaxOrphanActiveTurnTTL = 2 * time.Hour

	// Production lower bounds enforced when EnforceProdTTLBounds is true so
	// misconfiguration cannot prematurely reap active turns on live hosts.
	MinProdOrphanEvictTTL         = 15 * time.Minute
	MinProdMaxOrphanActiveTurnTTL = 30 * time.Minute

	maxChildRPCLineBytes          = 16 * 1024 * 1024
	maxStderrTailBytes            = 4096
	maxStderrLineBytes            = 2048
	maxTombstones                 = 128
	maxSessionMetaBytes           = 2 * 1024 * 1024
	maxProcTotalSessionsMetaBytes = 8 * 1024 * 1024

	// wireTagFastStdout identifies a compact binary proc.stdout wire frame
	// distinct from JSON wireMessage frames (which always begin with '{' = 0x7B).
	wireTagFastStdout byte = 0x01
	fastStdoutHdrLen       = 1 + 8 + 1 + 2 // tag + seq + flags + procIDLen

	envBrokerRole   = "HYDRA_RUNTIME_BROKER_ROLE"
	envBrokerSocket = "HYDRA_RUNTIME_BROKER_SOCK"
	envBrokerLock   = "HYDRA_RUNTIME_BROKER_LOCK"

	// CapabilityAgySSHConnectionEnv advertises that the broker accepts controlled
	// SSH_CONNECTION env overrides for `agy` and defaults Linux `agy` child processes
	// to file-backed OAuth storage without requiring systemd service edits.
	CapabilityAgySSHConnectionEnv = "agy_ssh_connection_env"

	// CapabilityBinaryStdoutFrame advertises support for compact binary proc.stdout
	// frames that forward raw JSON-RPC stdout lines without nested JSON re-encoding.
	CapabilityBinaryStdoutFrame = "binary_stdout_frame"

	// CapabilitySyncSpawnEnv advertises that the broker accepts allowlisted spawn
	// environment updates (PATH and controlled proxy variables) on hello and via
	// broker.update_spawn_env for future child spawns without restarting live procs.
	CapabilitySyncSpawnEnv = "sync_spawn_env"

	// CapabilityClaudePerSession advertises that the broker supports per-session
	// Claude Code (`stream-json`) launches with strict allowlist validation and
	// stream-json result/control_request buffering.
	CapabilityClaudePerSession = "claude_per_session"

	// DefaultAgyLinuxSSHConnectionEnv forces Linux `agy` processes to select pure
	// file-based OAuth storage via composite_token_storage rather than failing
	// against a locked headless gnome-keyring.
	DefaultAgyLinuxSSHConnectionEnv = "SSH_CONNECTION=127.0.0.1 0 127.0.0.1 22"
)

// CurrentCapabilities returns the capability tokens advertised by this broker binary.
func CurrentCapabilities() []string {
	return []string{
		CapabilityAgySSHConnectionEnv,
		CapabilityBinaryStdoutFrame,
		CapabilitySyncSpawnEnv,
		CapabilityClaudePerSession,
	}
}

// DefaultSocketPath returns the canonical Unix domain socket path for the runtime broker.
func DefaultSocketPath(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, "run", "runtime-broker-v1.sock")
}

// DefaultLockPath returns the canonical advisory lock file path for the runtime broker.
func DefaultLockPath(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, "run", "runtime-broker-v1.lock")
}

// DefaultBotSocketPath returns the canonical Unix domain socket path for the dedicated Bot runtime broker.
func DefaultBotSocketPath(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, "run", "runtime-broker-bot-v1.sock")
}

// DefaultBotLockPath returns the canonical advisory lock file path for the dedicated Bot runtime broker.
func DefaultBotLockPath(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, "run", "runtime-broker-bot-v1.lock")
}

// DefaultRunSocketPath returns the canonical scoped Bot Task Hub run socket path.
func DefaultRunSocketPath(configDir string) string {
	dir := strings.TrimSpace(configDir)
	if dir == "" {
		dir = config.DefaultConfigDir()
	}
	return filepath.Join(dir, "run", "run.sock")
}

// ProcID returns the canonical broker process identifier `<agentType>:<cleanAppDataDir>`.
func ProcID(agentType, appDataDir string) string {
	agent := strings.TrimSpace(agentType)
	dir := strings.TrimSpace(appDataDir)
	if dir != "" {
		dir = filepath.Clean(dir)
	}
	return agent + ":" + dir
}

// ProcIDForSession returns the canonical broker process identifier `<agentType>:<sessionID>`
// for per-session broker-managed CLIs such as Claude Code.
func ProcIDForSession(agentType, sessionID string) string {
	return strings.TrimSpace(agentType) + ":" + strings.TrimSpace(sessionID)
}

// Options configures a standalone runtime broker Server.
type Options struct {
	ConfigDir              string
	SocketPath             string
	LockPath               string
	GeminiDir              string
	BotMode                bool
	IdleExitTTL            time.Duration
	OrphanEvictTTL         time.Duration
	OrphanSilentTurnTTL    time.Duration
	MaxOrphanActiveTurnTTL time.Duration
	// EnforceProdTTLBounds clamps OrphanEvictTTL >= 15m and MaxOrphanActiveTurnTTL >= 30m
	// for production runtime-broker processes while allowing tests to pass short TTLs.
	EnforceProdTTLBounds bool
}

// SpawnOptions configures DialOrSpawn for connecting to or lazily launching the broker.
type SpawnOptions struct {
	ConfigDir  string
	SocketPath string
	LockPath   string
	Executable string
	BotMode    bool
}

// EnsureProcRequest asks the broker to ensure a managed CLI child process is running.
type EnsureProcRequest struct {
	ProcID       string   `json:"proc_id,omitempty"`
	AgentType    string   `json:"agent_type"`
	AppDataDir   string   `json:"app_data_dir,omitempty"`
	EnvOverrides []string `json:"env_overrides,omitempty"`

	// Optional per-session launch fields (strictly allowlisted for agent_type == "claude").
	SessionID      string   `json:"session_id,omitempty"`
	ProjectPath    string   `json:"project_path,omitempty"`
	Resume         bool     `json:"resume,omitempty"`
	PermissionMode string   `json:"permission_mode,omitempty"`
	AgentMode      string   `json:"agent_mode,omitempty"`
	Model          string   `json:"model,omitempty"`
	Effort         string   `json:"effort,omitempty"`
	AdditionalDirs []string `json:"additional_dirs,omitempty"`
}

// PendingServerRequest captures a server-initiated JSON-RPC request awaiting a client response.
type PendingServerRequest struct {
	RawID      json.RawMessage `json:"raw_id"`
	Method     string          `json:"method"`
	Params     json.RawMessage `json:"params,omitempty"`
	RawLine    json.RawMessage `json:"raw_line"`
	ReceivedAt int64           `json:"received_at"`
}

// BufferedFrame represents a sequenced JSON-RPC stdout line retained in the broker buffer.
type BufferedFrame struct {
	Seq      uint64          `json:"seq"`
	Line     json.RawMessage `json:"line"`
	Critical bool            `json:"critical,omitempty"`
}

// ProcSnapshot describes the live state of a broker-managed CLI process.
type ProcSnapshot struct {
	ProcID                string                     `json:"proc_id"`
	InstanceID            uint64                     `json:"instance_id,omitempty"`
	AgentType             string                     `json:"agent_type"`
	AppDataDir            string                     `json:"app_data_dir,omitempty"`
	Binary                string                     `json:"binary"`
	PID                   int                        `json:"pid"`
	StartedAt             int64                      `json:"started_at"`
	InitResult            json.RawMessage            `json:"init_result,omitempty"`
	NextRPCIDFloor        int64                      `json:"next_rpc_id_floor"`
	Sessions              map[string]json.RawMessage `json:"sessions,omitempty"`
	PendingServerRequests []PendingServerRequest     `json:"pending_server_requests,omitempty"`
	StderrTail            string                     `json:"stderr_tail,omitempty"`
	BufferStartSeq        uint64                     `json:"buffer_start_seq"`
	BufferEndSeq          uint64                     `json:"buffer_end_seq"`
	DroppedFrames         uint64                     `json:"dropped_frames"`
	BufferedBytes         int                        `json:"buffered_bytes"`
	BufferedFrames        int                        `json:"buffered_frames"`
}

// ExitedTombstone records a CLI process that exited while no controller was attached.
type ExitedTombstone struct {
	ProcID     string   `json:"proc_id"`
	AgentType  string   `json:"agent_type"`
	SessionIDs []string `json:"session_ids,omitempty"`
	ExitErr    string   `json:"exit_err,omitempty"`
	ExitedAt   int64    `json:"exited_at"`
}

// WelcomePayload is returned by the broker in response to the initial hello handshake.
type WelcomePayload struct {
	ProtocolVersion  int               `json:"protocol_version"`
	BrokerPID        int               `json:"broker_pid"`
	StartedAt        int64             `json:"started_at"`
	BinaryVersion    string            `json:"binary_version,omitempty"`
	BinaryCommit     string            `json:"binary_commit,omitempty"`
	Capabilities     []string          `json:"capabilities,omitempty"`
	Procs            []ProcSnapshot    `json:"procs"`
	ExitedTombstones []ExitedTombstone `json:"exited_tombstones,omitempty"`
}

// HasCapability reports whether the broker advertised capability cap in its handshake.
func (w *WelcomePayload) HasCapability(cap string) bool {
	if w == nil || cap == "" {
		return false
	}
	for _, c := range w.Capabilities {
		if c == cap {
			return true
		}
	}
	return false
}

// IsStaleWelcome reports whether a running broker's welcome payload indicates an
// older binary that should roll over once idle (missing current capabilities or
// running a different released version/commit than the current agent-server).
func IsStaleWelcome(w *WelcomePayload, curVersion, curCommit string) bool {
	if w == nil {
		return false
	}
	return isStaleBrokerIdentity(w.BinaryVersion, w.BinaryCommit, w.HasCapability, curVersion, curCommit)
}

func isStaleBrokerIdentity(brokerVersion, brokerCommit string, hasCap func(string) bool, curVersion, curCommit string) bool {
	for _, required := range CurrentCapabilities() {
		if hasCap == nil || !hasCap(required) {
			return true
		}
	}
	curCommit = strings.TrimSpace(curCommit)
	brokerCommit = strings.TrimSpace(brokerCommit)
	if isConcreteBuildToken(curCommit) && brokerCommit != curCommit {
		return true
	}
	curVersion = strings.TrimSpace(curVersion)
	brokerVersion = strings.TrimSpace(brokerVersion)
	if isConcreteVersionToken(curVersion) && brokerVersion != curVersion {
		return true
	}
	return false
}

func isConcreteBuildToken(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", "none", "unknown", "dev", "dev-local":
		return false
	default:
		return true
	}
}

func isConcreteVersionToken(v string) bool {
	return isConcreteBuildToken(v)
}

// ReplayResult returns buffered frames and unanswered server requests after a sequence cursor.
type ReplayResult struct {
	Frames                []BufferedFrame        `json:"frames"`
	PendingServerRequests []PendingServerRequest `json:"pending_server_requests,omitempty"`
	DroppedFrames         uint64                 `json:"dropped_frames"`
	BufferStartSeq        uint64                 `json:"buffer_start_seq,omitempty"`
	BufferEndSeq          uint64                 `json:"buffer_end_seq,omitempty"`
}

// BrokerStatus summarizes the running broker and all managed child processes.
type BrokerStatus struct {
	ProtocolVersion int            `json:"protocol_version"`
	BrokerPID       int            `json:"broker_pid"`
	StartedAt       int64          `json:"started_at"`
	BinaryVersion   string         `json:"binary_version,omitempty"`
	BinaryCommit    string         `json:"binary_commit,omitempty"`
	Capabilities    []string       `json:"capabilities,omitempty"`
	Procs           []ProcSnapshot `json:"procs"`
}

// ClientHandlers receives asynchronous push events from the broker.
type ClientHandlers struct {
	// ManualAck disables automatic batched acknowledgement in Client.readLoop so the
	// caller can call Client.RecordAck (or Client.Ack) only after dispatching a frame.
	ManualAck bool
	// SpawnEnv optionally overrides the allowlisted spawn environment entries sent
	// to the broker during Dial() handshake. When nil, Dial() automatically collects
	// syncable entries (PATH and proxy vars) from os.Environ(). Never sent by QueryStatus.
	SpawnEnv []string
	// OnStdout receives a child stdout JSON-RPC line. The line slice is only guaranteed
	// valid for the duration of the callback; callers retaining it asynchronously must copy it.
	OnStdout       func(procID string, seq uint64, line []byte, replayed bool)
	OnStderr       func(procID, line string)
	OnProcExited   func(procID, agentType string, sessionIDs []string, exitErr string)
	// OnProcExitedInstance, when non-nil, is invoked instead of OnProcExited with
	// the monotonic broker-assigned instanceID of the exited process so callers can
	// fence stale exit events from previously retired processes sharing the same procID.
	OnProcExitedInstance func(procID, agentType string, instanceID uint64, sessionIDs []string, exitErr string)
	OnDisconnected       func(err error)
}

// Wire protocol message types.
const (
	msgTypeHello                = "hello"
	msgTypeResp                 = "resp"
	msgTypeProcEnsure           = "proc.ensure"
	msgTypeProcSetInit          = "proc.set_init_result"
	msgTypeProcStdin            = "proc.stdin"
	msgTypeProcReplay           = "proc.replay"
	msgTypeProcAck              = "proc.ack"
	msgTypeProcUpsertSess       = "proc.upsert_session"
	msgTypeProcDeleteSess       = "proc.delete_session"
	msgTypeProcKill             = "proc.kill"
	msgTypeBrokerStatus         = "broker.status"
	msgTypeBrokerKillAll        = "broker.kill_all"
	msgTypeBrokerUpdateSpawnEnv = "broker.update_spawn_env"

	msgTypeEventStdout     = "proc.stdout"
	msgTypeEventStderr     = "proc.stderr"
	msgTypeEventProcExited = "proc.exited"
)

type wireMessage struct {
	Type    string          `json:"type"`
	ReqID   uint64          `json:"req_id,omitempty"`
	Error   string          `json:"error,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`

	// Fast-path binary proc.stdout fields (never serialized as JSON).
	fastStdout   bool
	fastProcID   string
	fastSeq      uint64
	fastReplayed bool
	fastLine     []byte
}

type helloPayload struct {
	ProtocolVersion int      `json:"protocol_version"`
	ClientPID       int      `json:"client_pid"`
	ReadOnly        bool     `json:"read_only,omitempty"`
	Capabilities    []string `json:"capabilities,omitempty"`
	SpawnEnv        []string `json:"spawn_env,omitempty"`
}

type updateSpawnEnvPayload struct {
	SpawnEnv []string `json:"spawn_env"`
}

func hasCapabilityToken(caps []string, want string) bool {
	for _, c := range caps {
		if c == want {
			return true
		}
	}
	return false
}

type setInitResultPayload struct {
	ProcID     string          `json:"proc_id"`
	InitResult json.RawMessage `json:"init_result,omitempty"`
}

type stdinPayload struct {
	ProcID  string          `json:"proc_id"`
	Line    json.RawMessage `json:"line,omitempty"`
	RawLine []byte          `json:"raw_line,omitempty"`
}

type replayRequestPayload struct {
	ProcID   string `json:"proc_id"`
	AfterSeq uint64 `json:"after_seq"`
}

type ackPayload struct {
	ProcID string `json:"proc_id"`
	Seq    uint64 `json:"seq"`
}

type upsertSessionPayload struct {
	ProcID    string          `json:"proc_id"`
	SessionID string          `json:"session_id"`
	Meta      json.RawMessage `json:"meta,omitempty"`
}

type deleteSessionPayload struct {
	ProcID    string `json:"proc_id"`
	SessionID string `json:"session_id"`
}

type procIDPayload struct {
	ProcID string `json:"proc_id"`
}

type killAllPayload struct {
	StopBroker bool `json:"stop_broker"`
}

type stdoutEventPayload struct {
	ProcID   string          `json:"proc_id"`
	Seq      uint64          `json:"seq"`
	Line     json.RawMessage `json:"line"`
	Replayed bool            `json:"replayed,omitempty"`
}

type stderrEventPayload struct {
	ProcID string `json:"proc_id"`
	Line   string `json:"line"`
}

type procExitedEventPayload struct {
	ProcID     string   `json:"proc_id"`
	InstanceID uint64   `json:"instance_id,omitempty"`
	AgentType  string   `json:"agent_type"`
	SessionIDs []string `json:"session_ids,omitempty"`
	ExitErr    string   `json:"exit_err,omitempty"`
}

// wireEncodeError marks a pre-write framing error (marshal or frame-size check)
// where zero bytes were written to the underlying io.Writer.
type wireEncodeError struct {
	err error
}

func (e *wireEncodeError) Error() string { return e.err.Error() }
func (e *wireEncodeError) Unwrap() error { return e.err }

func isWireEncodeError(err error) bool {
	var encErr *wireEncodeError
	return errors.As(err, &encErr)
}

func writeWireFrame(w io.Writer, msg wireMessage) error {
	if msg.fastStdout {
		return writeFastStdoutFrame(w, msg.fastProcID, msg.fastSeq, msg.fastReplayed, msg.fastLine)
	}
	data, err := json.Marshal(msg)
	if err != nil {
		return &wireEncodeError{err: fmt.Errorf("marshal wire frame: %w", err)}
	}
	if len(data) == 0 || len(data) > MaxFrameBytes {
		return &wireEncodeError{err: fmt.Errorf("wire frame size %d exceeds limit %d", len(data), MaxFrameBytes)}
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(data)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

func writeFastStdoutFrame(w io.Writer, procID string, seq uint64, replayed bool, line []byte) error {
	if len(procID) > 0xFFFF {
		return &wireEncodeError{err: fmt.Errorf("proc_id length %d exceeds 65535", len(procID))}
	}
	totalLen := fastStdoutHdrLen + len(procID) + len(line)
	if totalLen <= 0 || totalLen > MaxFrameBytes {
		return &wireEncodeError{err: fmt.Errorf("fast stdout frame size %d exceeds limit %d", totalLen, MaxFrameBytes)}
	}
	var hdr [4 + fastStdoutHdrLen]byte
	binary.BigEndian.PutUint32(hdr[0:4], uint32(totalLen))
	hdr[4] = wireTagFastStdout
	binary.BigEndian.PutUint64(hdr[5:13], seq)
	if replayed {
		hdr[13] = 1
	}
	binary.BigEndian.PutUint16(hdr[14:16], uint16(len(procID)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(procID) > 0 {
		if _, err := io.WriteString(w, procID); err != nil {
			return err
		}
	}
	if len(line) > 0 {
		if _, err := w.Write(line); err != nil {
			return err
		}
	}
	return nil
}

func readWireFrame(r io.Reader) (wireMessage, error) {
	return readWireFrameInto(r, nil, nil)
}

func readWireFrameInto(r io.Reader, scratch *[]byte, procIDIntern map[string]string) (wireMessage, error) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return wireMessage{}, err
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > uint32(MaxFrameBytes) {
		return wireMessage{}, fmt.Errorf("invalid wire frame length %d (max %d)", n, MaxFrameBytes)
	}

	var buf []byte
	const maxReusableScratch = 64 * 1024
	if scratch != nil && int(n) <= maxReusableScratch {
		if cap(*scratch) < int(n) {
			*scratch = make([]byte, n)
		} else {
			*scratch = (*scratch)[:n]
		}
		buf = *scratch
	} else {
		buf = make([]byte, n)
	}
	if _, err := io.ReadFull(r, buf); err != nil {
		return wireMessage{}, err
	}

	if buf[0] == wireTagFastStdout {
		if len(buf) < fastStdoutHdrLen {
			return wireMessage{}, fmt.Errorf("truncated fast stdout frame (%d bytes)", len(buf))
		}
		seq := binary.BigEndian.Uint64(buf[1:9])
		replayed := (buf[9] & 1) != 0
		procLen := int(binary.BigEndian.Uint16(buf[10:12]))
		if fastStdoutHdrLen+procLen > len(buf) {
			return wireMessage{}, fmt.Errorf("truncated fast stdout proc_id (%d > %d)", procLen, len(buf)-fastStdoutHdrLen)
		}
		procBytes := buf[fastStdoutHdrLen : fastStdoutHdrLen+procLen]
		var procID string
		if procIDIntern != nil {
			if existing, ok := procIDIntern[string(procBytes)]; ok {
				procID = existing
			} else {
				procID = string(procBytes)
				if len(procIDIntern) < 256 {
					procIDIntern[procID] = procID
				}
			}
		} else {
			procID = string(procBytes)
		}
		line := buf[fastStdoutHdrLen+procLen:]
		return wireMessage{
			Type:         msgTypeEventStdout,
			fastStdout:   true,
			fastProcID:   procID,
			fastSeq:      seq,
			fastReplayed: replayed,
			fastLine:     line,
		}, nil
	}

	var msg wireMessage
	if err := json.Unmarshal(buf, &msg); err != nil {
		return wireMessage{}, fmt.Errorf("decode wire frame: %w", err)
	}
	return msg, nil
}

func cloneRaw(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	out := make(json.RawMessage, len(raw))
	copy(out, raw)
	return out
}
