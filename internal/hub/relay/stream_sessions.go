package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// RPCTimeoutForAction returns the Hub-side RPC timeout for the given action.
// Every timeout is strictly greater than the corresponding Agent-side timeout
// (at least +5s margin) so the Hub does not prematurely return 504 before the
// Agent finishes or returns its own structured timeout error.
func RPCTimeoutForAction(action string) time.Duration {
	return rpcTimeoutForAction(action)
}

// RawFileRPCTimeout returns the Hub-side default timeout for raw media file reads.
func RawFileRPCTimeout() time.Duration {
	return rawFileRPCTimeout
}

func rpcTimeoutForAction(action string) time.Duration {
	switch action {
	case protocol.ActionSelfUpdate:
		return selfUpdateRPCTimeout
	case protocol.ActionAIDraftCoworker:
		return aiDraftCoworkerRPCTimeout
	case protocol.ActionRefreshCLIAccount:
		return refreshAccountRPCTimeout
	case protocol.ActionFileRead:
		return fileReadRPCTimeout
	case protocol.ActionFileTree, protocol.ActionFileDelete:
		return fileTreeRPCTimeout
	default:
		return rpcTimeout
	}
}

func (rt *Router) handleStreamSessions(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeRelayError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	rt.mu.RLock()
	conns := make([]*machineConn, 0, len(rt.machines))
	for _, mc := range rt.machines {
		conns = append(conns, mc)
	}
	rt.mu.RUnlock()

	if len(conns) == 0 {
		return
	}
	limit := rt.effectiveStreamSessionsConcurrency()
	if limit > len(conns) {
		limit = len(conns)
	}
	sem := make(chan struct{}, limit)

	var writeMu sync.Mutex
	var wg sync.WaitGroup
	for _, mc := range conns {
		select {
		case sem <- struct{}{}:
		case <-r.Context().Done():
			wg.Wait()
			return
		}
		wg.Add(1)
		go func(m *machineConn) {
			defer func() {
				<-sem
				wg.Done()
			}()
			ctx, cancel := context.WithTimeout(r.Context(), streamSessionTimeout)
			defer cancel()
			resp, err := m.callRPC(ctx, protocol.ActionListSessions, json.RawMessage(`{}`))
			line := map[string]any{"machine_id": m.id}
			if err != nil {
				line["error"] = err.Error()
			} else if resp.Error != nil {
				line["error"] = resp.Error.Message
			} else if len(bytes.TrimSpace(resp.Payload)) > 0 {
				line["data"] = resp.Payload
			} else {
				line["data"] = json.RawMessage("null")
			}
			b, marshalErr := marshalNoEscape(line)
			if marshalErr != nil {
				return
			}
			writeMu.Lock()
			_, _ = w.Write(append(b, '\n'))
			flusher.Flush()
			writeMu.Unlock()
		}(mc)
	}
	wg.Wait()
}
