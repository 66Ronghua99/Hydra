package orch

import (
	"context"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// TurnAbortRuntime is the narrow runtime subset needed to cooperatively cancel
// and settle an active session turn before falling back to CloseSession.
type TurnAbortRuntime interface {
	CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CloseSession(ctx context.Context, agentType, sessionID string)
	IsSessionBusy(agentType, sessionID string) bool
}

// TurnFinishedSeqReporter is optionally implemented by TurnAbortRuntime (*runtime.Manager)
// to detect turn completion transitions during cooperative cancel settlement.
type TurnFinishedSeqReporter interface {
	TurnFinishedSeq(agentType, sessionID string) uint64
}

var (
	_ TurnAbortRuntime        = (*runtime.Manager)(nil)
	_ TurnFinishedSeqReporter = (*runtime.Manager)(nil)
)

// TurnFence tracks per-session delivery, generation fencing, deferred turn-finished
// coalescing, and abort-in-progress state so orchestrators never double-deliver or
// misattribute stale turn completions. Callers hold their own mutex around method calls.
type TurnFence struct {
	TurnGen              uint64
	Delivering           bool
	DeferredTurnFinished bool
	DeferredTurnErr      error
	Aborting             bool
}

// BeginDelivery advances TurnGen, marks Delivering=true, and clears any stale
// deferred turn completion before invoking SendPrompt/CreateSession.
func (f *TurnFence) BeginDelivery() uint64 {
	f.TurnGen++
	f.Delivering = true
	f.DeferredTurnFinished = false
	f.DeferredTurnErr = nil
	return f.TurnGen
}

// EndDelivery clears Delivering and returns any turn completion that raced in
// while SendPrompt/CreateSession was still executing.
func (f *TurnFence) EndDelivery() (deferred bool, turnErr error) {
	f.Delivering = false
	deferred = f.DeferredTurnFinished
	turnErr = f.DeferredTurnErr
	f.DeferredTurnFinished = false
	f.DeferredTurnErr = nil
	return deferred, turnErr
}

// DeferIfDelivering records a racing OnTurnFinished when Delivering is true and
// returns true if it was deferred (caller should return without handling yet).
func (f *TurnFence) DeferIfDelivering(turnErr error) bool {
	if !f.Delivering {
		return false
	}
	f.DeferredTurnFinished = true
	f.DeferredTurnErr = turnErr
	return true
}

// BeginAbort bumps TurnGen, sets Aborting=true, and returns the new generation.
func (f *TurnFence) BeginAbort() uint64 {
	f.TurnGen++
	f.Aborting = true
	f.DeferredTurnFinished = false
	f.DeferredTurnErr = nil
	return f.TurnGen
}

// EndAbort clears Aborting.
func (f *TurnFence) EndAbort() {
	f.Aborting = false
}

// AbortSessionTurnResult describes how AbortSessionTurn settled an active turn.
type AbortSessionTurnResult struct {
	Settled     bool
	ClosedForce bool
}

// AbortSessionTurn issues a cooperative CancelTurn on key and waits up to
// settleTimeout for the session to become idle (or for TurnFinishedSeq to advance).
// If cancel fails or the session remains busy after settleTimeout, it falls back
// to CloseSession so the caller can safely tear down or reuse the slot.
func AbortSessionTurn(
	ctx context.Context,
	rt TurnAbortRuntime,
	key runtime.SessionKey,
	settleTimeout time.Duration,
	forceCloseOnTimeout bool,
) AbortSessionTurnResult {
	if rt == nil || strings.TrimSpace(key.AgentType) == "" || strings.TrimSpace(key.SessionID) == "" {
		return AbortSessionTurnResult{Settled: true}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if settleTimeout <= 0 {
		settleTimeout = 3 * time.Second
	}

	var beforeSeq uint64
	if seqReporter, ok := rt.(TurnFinishedSeqReporter); ok && seqReporter != nil {
		beforeSeq = seqReporter.TurnFinishedSeq(key.AgentType, key.SessionID)
	}

	cancelErr := rt.CancelTurn(ctx, key.AgentType, key.SessionID)
	if cancelErr == nil {
		if !rt.IsSessionBusy(key.AgentType, key.SessionID) {
			return AbortSessionTurnResult{Settled: true}
		}
		deadline := time.NewTimer(settleTimeout)
		ticker := time.NewTicker(25 * time.Millisecond)
		defer deadline.Stop()
		defer ticker.Stop()

		for {
			select {
			case <-ctx.Done():
				if forceCloseOnTimeout {
					rt.CloseSession(context.Background(), key.AgentType, key.SessionID)
					return AbortSessionTurnResult{ClosedForce: true}
				}
				return AbortSessionTurnResult{}
			case <-deadline.C:
				if !rt.IsSessionBusy(key.AgentType, key.SessionID) {
					return AbortSessionTurnResult{Settled: true}
				}
				if forceCloseOnTimeout {
					rt.CloseSession(context.Background(), key.AgentType, key.SessionID)
					return AbortSessionTurnResult{ClosedForce: true}
				}
				return AbortSessionTurnResult{}
			case <-ticker.C:
				if !rt.IsSessionBusy(key.AgentType, key.SessionID) {
					return AbortSessionTurnResult{Settled: true}
				}
				if seqReporter, ok := rt.(TurnFinishedSeqReporter); ok && seqReporter != nil {
					if seqReporter.TurnFinishedSeq(key.AgentType, key.SessionID) > beforeSeq {
						return AbortSessionTurnResult{Settled: true}
					}
				}
			}
		}
	}

	if !rt.IsSessionBusy(key.AgentType, key.SessionID) {
		return AbortSessionTurnResult{Settled: true}
	}
	if forceCloseOnTimeout {
		rt.CloseSession(context.Background(), key.AgentType, key.SessionID)
		return AbortSessionTurnResult{ClosedForce: true}
	}
	return AbortSessionTurnResult{}
}
