package client

import (
	"bytes"
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// ReadRegistrar registers read-only RPC handlers (implemented by *RPCHandlerRegistry and *TunnelClient).
type ReadRegistrar interface {
	RegisterRead(action string, timeout time.Duration, fn ReadHandler)
}

// WriteRegistrar registers signed write RPC handlers (implemented by *RPCHandlerRegistry and *TunnelClient).
type WriteRegistrar interface {
	RegisterSignedWrite(action string, timeout time.Duration, fn WriteHandler)
}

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

func isEmptyOrNullJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
}

// DecodePayload unmarshals a JSON RPC payload into Req. When optional is true,
// empty or literal "null" payloads decode to the zero value of Req.
func DecodePayload[Req any](action string, raw json.RawMessage, optional bool) (Req, *protocol.RPCError) {
	var req Req
	if optional && isEmptyOrNullJSON(raw) {
		return req, nil
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return req, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid " + action + " payload"}
	}
	return req, nil
}

// RegisterEmptyRead registers a parameter-less read-only RPC handler.
func RegisterEmptyRead[Resp any](
	r ReadRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context) (Resp, *protocol.RPCError),
) {
	if r == nil || action == "" || fn == nil {
		return
	}
	r.RegisterRead(action, timeout, func(ctx context.Context, _ json.RawMessage) (any, *protocol.RPCError) {
		resp, rpcErr := fn(ctx)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

// RegisterTypedRead registers a read-only RPC handler with a required JSON payload.
func RegisterTypedRead[Req, Resp any](
	r ReadRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, req Req) (Resp, *protocol.RPCError),
) {
	if r == nil || action == "" || fn == nil {
		return
	}
	r.RegisterRead(action, timeout, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		req, rpcErr := DecodePayload[Req](action, raw, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

// RegisterOptionalRead registers a read-only RPC handler whose JSON payload may
// be nil, empty, or literal "null".
func RegisterOptionalRead[Req, Resp any](
	r ReadRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, req Req) (Resp, *protocol.RPCError),
) {
	if r == nil || action == "" || fn == nil {
		return
	}
	r.RegisterRead(action, timeout, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		req, rpcErr := DecodePayload[Req](action, raw, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

// RegisterTypedWrite registers a signed control-plane write RPC handler with a
// required JSON payload, always verified centrally through ControlGuard.
func RegisterTypedWrite[Req, Resp any](
	r WriteRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, env protocol.SignedWriteEnvelope, req Req) (Resp, *protocol.RPCError),
) {
	if r == nil || action == "" || fn == nil {
		return
	}
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		req, rpcErr := DecodePayload[Req](action, env.Payload, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, env, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

// RegisterOptionalWrite registers a signed control-plane write RPC handler whose
// JSON payload may be empty or literal "null", always verified through ControlGuard.
func RegisterOptionalWrite[Req, Resp any](
	r WriteRegistrar,
	action string,
	timeout time.Duration,
	fn func(ctx context.Context, env protocol.SignedWriteEnvelope, req Req) (Resp, *protocol.RPCError),
) {
	if r == nil || action == "" || fn == nil {
		return
	}
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		req, rpcErr := DecodePayload[Req](action, env.Payload, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, env, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}
