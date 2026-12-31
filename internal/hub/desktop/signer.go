package desktop

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/google/uuid"
)

const (
	maxSignBodyBytes   = 12 << 20 // Matches relay maxRPCBodyBytes (12 MiB)
	maxSignFieldLength = 128
	signNonceBytes     = 16
)

type signWriteRequest struct {
	MachineID string          `json:"machine_id"`
	Action    string          `json:"action"`
	Payload   json.RawMessage `json:"payload"`
}

func (h *Handler) handleSign(w http.ResponseWriter, r *http.Request) {
	if errMsg, ok := security.ValidateDesktopSameOrigin(h.publicURL, r); !ok {
		writeDesktopError(w, http.StatusForbidden, errMsg)
		return
	}

	var req signWriteRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSignBodyBytes))
	if err := dec.Decode(&req); err != nil {
		writeDesktopError(w, http.StatusBadRequest, "invalid sign request body")
		return
	}

	machineID := strings.TrimSpace(req.MachineID)
	action := strings.TrimSpace(req.Action)
	if !isValidSignField(machineID) || !isValidSignField(action) {
		writeDesktopError(w, http.StatusBadRequest, "machine_id and action are required")
		return
	}

	payload := req.Payload
	if len(bytes.TrimSpace(payload)) == 0 {
		payload = json.RawMessage("null")
	}

	nonceRaw := make([]byte, signNonceBytes)
	if _, err := rand.Read(nonceRaw); err != nil {
		writeDesktopError(w, http.StatusInternalServerError, "failed to generate signing nonce")
		return
	}

	issuedAt := h.now()
	if peerMgr, _, _ := h.getPeerServices(); peerMgr != nil {
		if offset := peerMgr.PeerClockOffset(machineID); offset != 0 {
			issuedAt = issuedAt.Add(offset)
		}
	}

	env := protocol.SignedWriteEnvelope{
		ReqID:     uuid.NewString(),
		MachineID: machineID,
		Action:    action,
		IssuedAt:  issuedAt.Unix(),
		Nonce:     hex.EncodeToString(nonceRaw),
		Payload:   payload,
	}

	canonical, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		writeDesktopError(w, http.StatusBadRequest, "invalid payload for canonical signing")
		return
	}
	sig := crypto.SignBytes(h.identity.PrivateKey, canonical)
	if sig == "" {
		writeDesktopError(w, http.StatusInternalServerError, "failed to sign write envelope")
		return
	}
	env.OwnerSig = sig

	writeDesktopJSON(w, http.StatusOK, map[string]any{
		"envelope": env,
	})
}

func isValidSignField(v string) bool {
	if v == "" || len(v) > maxSignFieldLength {
		return false
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x20 || v[i] == 0x7f {
			return false
		}
	}
	return true
}
