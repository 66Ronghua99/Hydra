package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type rpcHTTPRequest struct {
	Action  string          `json:"action"`
	Payload json.RawMessage `json:"payload"`
}

// isValidActionName checks that action matches ^[a-z0-9_]{1,64}$ without regex
// overhead, rejecting empty strings, event names containing '.', and control chars.
func isValidActionName(action string) bool {
	if len(action) == 0 || len(action) > 64 {
		return false
	}
	for i := 0; i < len(action); i++ {
		c := action[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' {
			continue
		}
		return false
	}
	return true
}

// isHubOnlyAction identifies Hub control-plane and binary-stream internal actions
// that MUST NOT be proxied directly through POST /api/machines/{id}/rpc.
func isHubOnlyAction(action string) bool {
	switch action {
	case protocol.ActionHubSelfUpdate,
		protocol.ActionSetHubNetworkConfig,
		protocol.ActionFileReadRaw,
		protocol.ActionFileStreamRange,
		protocol.ActionFileStreamAck,
		protocol.ActionFileStreamCancel:
		return true
	default:
		return false
	}
}

// isMachineRelayAction validates whether an action is syntactically admissible
// on /api/machines/{id}/rpc (independent of per-machine negotiated capabilities).
func isMachineRelayAction(action string) bool {
	return isValidActionName(action) && !isHubOnlyAction(action)
}

// looksLikeSignedWriteEnvelope detects legacy payloads carrying signed write
// envelope fields (req_id / nonce / issued_at) so older Agents without
// handshake Capabilities still receive Hub-side envelope validation.
func looksLikeSignedWriteEnvelope(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var probe struct {
		ReqID    *string `json:"req_id"`
		Nonce    *string `json:"nonce"`
		IssuedAt *int64  `json:"issued_at"`
		OwnerSig *string `json:"owner_sig"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return false
	}
	return probe.ReqID != nil || probe.Nonce != nil || probe.IssuedAt != nil || probe.OwnerSig != nil
}

func validateSignedEnvelopeShape(machineID, action string, raw json.RawMessage) bool {
	var env protocol.SignedWriteEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return false
	}
	return env.MachineID == machineID &&
		env.Action == action &&
		strings.TrimSpace(env.OwnerSig) != "" &&
		strings.TrimSpace(env.ReqID) != "" &&
		strings.TrimSpace(env.Nonce) != "" &&
		env.IssuedAt != 0
}

func (mc *machineConn) rpcTimeoutForAction(action string) time.Duration {
	if mc != nil && mc.capabilities != nil {
		if d, ok := mc.capabilities.timeouts[action]; ok && d > 0 {
			return d
		}
	}
	return rpcTimeoutForAction(action)
}

func (rt *Router) handleMachineRPC(w http.ResponseWriter, r *http.Request) {
	machineID := strings.TrimSpace(r.PathValue("id"))
	if machineID == "" {
		writeRelayJSON(w, http.StatusBadRequest, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "missing machine id"},
		})
		return
	}
	var req rpcHTTPRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRPCBodyBytes)).Decode(&req); err != nil {
		writeRelayJSON(w, http.StatusBadRequest, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid rpc body"},
		})
		return
	}
	if !isMachineRelayAction(req.Action) {
		writeRelayJSON(w, http.StatusBadRequest, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unknown or empty rpc action"},
		})
		return
	}

	rt.mu.RLock()
	mc, ok := rt.machines[machineID]
	rt.mu.RUnlock()

	requireSigned := false
	if ok && mc != nil && mc.capabilities != nil {
		if _, isWrite := mc.capabilities.writeSet[req.Action]; isWrite {
			requireSigned = true
		} else if _, isRead := mc.capabilities.readSet[req.Action]; !isRead {
			writeRelayJSON(w, http.StatusBadRequest, protocol.WireFrame{
				Type:  protocol.FrameTypeRPCResponse,
				Error: &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "unknown or empty rpc action"},
			})
			return
		}
	} else if protocol.IsControlWriteAction(req.Action) || looksLikeSignedWriteEnvelope(req.Payload) {
		requireSigned = true
	}

	if requireSigned && !validateSignedEnvelopeShape(machineID, req.Action, req.Payload) {
		writeRelayJSON(w, http.StatusBadRequest, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrInvalidSignature, Message: "control write action requires valid signed envelope"},
		})
		return
	}

	if !ok || mc == nil {
		writeRelayJSON(w, http.StatusServiceUnavailable, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrMachineOffline, Message: "machine is offline"},
		})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), mc.rpcTimeoutForAction(req.Action))
	defer cancel()
	// Forward req.Payload bytes verbatim without re-marshaling SignedWriteEnvelope.
	resp, err := mc.callRPC(ctx, req.Action, req.Payload)
	if err != nil {
		if errors.Is(err, errMachineDisconnected) {
			writeRelayJSON(w, http.StatusServiceUnavailable, protocol.WireFrame{
				Type:  protocol.FrameTypeRPCResponse,
				Error: &protocol.RPCError{Code: protocol.ErrMachineOffline, Message: err.Error()},
			})
			return
		}
		writeRelayJSON(w, http.StatusGatewayTimeout, protocol.WireFrame{
			Type:  protocol.FrameTypeRPCResponse,
			Error: &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()},
		})
		return
	}
	writeRelayJSON(w, http.StatusOK, resp)
}
