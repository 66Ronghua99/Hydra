package client

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// ReadHandler processes a read-only RPC action after transport framing.
type ReadHandler func(ctx context.Context, rawPayload json.RawMessage) (any, *protocol.RPCError)

// WriteHandler processes a signed control-plane write RPC after centralized
// Ed25519 signature, replay-nonce, and canonical JSON verification.
type WriteHandler func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError)

type readEntry struct {
	fn      ReadHandler
	timeout time.Duration
}

type writeEntry struct {
	fn      WriteHandler
	timeout time.Duration
}

// RPCHandlerRegistry maps RPC action names to typed read or signed-write
// handlers, centralizes ControlGuard verification for every write action,
// and derives AuthResponse.Capabilities automatically with zero duplication.
type RPCHandlerRegistry struct {
	mu     sync.RWMutex
	reads  map[string]readEntry
	writes map[string]writeEntry
}

// NewRPCHandlerRegistry creates an empty RPC handler registry.
func NewRPCHandlerRegistry() *RPCHandlerRegistry {
	return &RPCHandlerRegistry{
		reads:  make(map[string]readEntry),
		writes: make(map[string]writeEntry),
	}
}

// RegisterRead registers a read-only RPC handler with an optional per-action
// timeout (0 uses the default Agent RPC timeout).
func (r *RPCHandlerRegistry) RegisterRead(action string, timeout time.Duration, fn ReadHandler) {
	if action == "" || fn == nil {
		return
	}
	r.mu.Lock()
	r.reads[action] = readEntry{fn: fn, timeout: timeout}
	delete(r.writes, action)
	r.mu.Unlock()
}

// RegisterSignedWrite registers a state-mutating RPC handler protected by
// centralized ControlGuard Ed25519 verification middleware.
func (r *RPCHandlerRegistry) RegisterSignedWrite(action string, timeout time.Duration, fn WriteHandler) {
	if action == "" || fn == nil {
		return
	}
	r.mu.Lock()
	r.writes[action] = writeEntry{fn: fn, timeout: timeout}
	delete(r.reads, action)
	r.mu.Unlock()
}

// TimeoutFor returns the registered per-action timeout or fallback when unset.
func (r *RPCHandlerRegistry) TimeoutFor(action string, fallback time.Duration) time.Duration {
	if r == nil {
		return fallback
	}
	r.mu.RLock()
	if e, ok := r.writes[action]; ok && e.timeout > 0 {
		r.mu.RUnlock()
		return e.timeout
	}
	if e, ok := r.reads[action]; ok && e.timeout > 0 {
		r.mu.RUnlock()
		return e.timeout
	}
	r.mu.RUnlock()
	return fallback
}

// Capabilities derives AuthResponse.Capabilities from all registered handlers.
// Returns nil when no handlers have been registered.
func (r *RPCHandlerRegistry) Capabilities() *protocol.AgentCapabilities {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	if len(r.reads) == 0 && len(r.writes) == 0 {
		return nil
	}
	reads := make([]string, 0, len(r.reads))
	writes := make([]string, 0, len(r.writes))
	timeouts := make(map[string]int)

	hubMargin := func(agentTimeout time.Duration) int {
		margin := 5 * time.Second
		if agentTimeout >= 5*time.Minute {
			margin = 15 * time.Second
		}
		return int((agentTimeout + margin) / time.Second)
	}

	for a, e := range r.reads {
		reads = append(reads, a)
		if e.timeout > 0 && e.timeout != rpcTimeout {
			timeouts[a] = hubMargin(e.timeout)
		}
	}
	for a, e := range r.writes {
		writes = append(writes, a)
		if e.timeout > 0 && e.timeout != rpcTimeout {
			timeouts[a] = hubMargin(e.timeout)
		}
	}
	sort.Strings(reads)
	sort.Strings(writes)
	if len(timeouts) == 0 {
		timeouts = nil
	}
	return &protocol.AgentCapabilities{
		ReadActions:    reads,
		WriteActions:   writes,
		ActionTimeouts: timeouts,
	}
}

// Dispatch invokes the registered read or signed-write handler for action.
// Signed writes ALWAYS pass through centralized canonical-JSON & ControlGuard
// verification before invoking the domain handler.
func (r *RPCHandlerRegistry) Dispatch(ctx context.Context, g *guard.Guard, action string, rawPayload json.RawMessage) (any, *protocol.RPCError) {
	if r == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unknown action: " + action}
	}
	r.mu.RLock()
	wEntry, isRegisteredWrite := r.writes[action]
	rEntry, isRegisteredRead := r.reads[action]
	r.mu.RUnlock()

	if isRegisteredWrite || protocol.IsControlWriteAction(action) {
		if g == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "control guard not configured"}
		}
		strictEnvBytes, err := protocol.CanonicalPayloadBytes(rawPayload)
		if err != nil || len(strictEnvBytes) == 0 || strictEnvBytes[0] != '{' {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid signed write envelope"}
		}
		var env protocol.SignedWriteEnvelope
		if err := json.Unmarshal(strictEnvBytes, &env); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid signed write envelope"}
		}
		if env.Action != action {
			return nil, &protocol.RPCError{Code: protocol.ErrInvalidSignature, Message: "envelope action mismatch"}
		}
		if rpcErr := g.VerifyWrite(env, time.Now()); rpcErr != nil {
			return nil, rpcErr
		}
		canonPayload, err := protocol.CanonicalPayloadBytes(env.Payload)
		if err != nil || len(canonPayload) == 0 || canonPayload[0] != '{' {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "signed write payload must be a JSON object"}
		}
		env.Payload = json.RawMessage(canonPayload)
		if !isRegisteredWrite {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unsupported write action"}
		}
		return wEntry.fn(ctx, env)
	}

	if isRegisteredRead {
		return rEntry.fn(ctx, rawPayload)
	}
	return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unknown action: " + action}
}
