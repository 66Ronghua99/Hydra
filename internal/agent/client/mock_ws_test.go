package client

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

type mockAgentConn struct {
	conn       *websocket.Conn
	reqExtHdr  string
	respExtHdr string
	done       chan struct{}
}

func newMockAgentWSServer(
	t *testing.T,
	machineID string,
	machinePub ed25519.PublicKey,
	acceptOpts *websocket.AcceptOptions,
) (*httptest.Server, <-chan *mockAgentConn) {
	t.Helper()
	acceptedCh := make(chan *mockAgentConn, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws/agent" {
			http.NotFound(w, r)
			return
		}
		reqExt := r.Header.Get("Sec-WebSocket-Extensions")
		rw := &headerCaptureResponseWriter{ResponseWriter: w}
		conn, err := websocket.Accept(rw, r, acceptOpts)
		if err != nil {
			return
		}
		conn.SetReadLimit(agentReadLimit)

		hsCtx, hsCancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer hsCancel()

		nonce := "test-nonce-123"
		ts := time.Now().Unix()
		chalPayload, _ := json.Marshal(protocol.AuthChallenge{Nonce: nonce, Timestamp: ts})
		chalBytes, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthChallenge, Payload: chalPayload})
		if err := conn.Write(hsCtx, websocket.MessageText, chalBytes); err != nil {
			_ = conn.CloseNow()
			return
		}
		_, rawResp, err := conn.Read(hsCtx)
		if err != nil {
			_ = conn.CloseNow()
			return
		}
		var respFrame protocol.WireFrame
		if err := json.Unmarshal(rawResp, &respFrame); err != nil || respFrame.Type != protocol.FrameTypeAuthResponse {
			_ = conn.CloseNow()
			return
		}
		var ar protocol.AuthResponse
		if err := json.Unmarshal(respFrame.Payload, &ar); err != nil ||
			ar.MachineID != machineID || ar.Nonce != nonce || ar.Timestamp != ts ||
			!crypto.VerifyBytes(machinePub, crypto.ChallengeMessage(machineID, nonce, ts), ar.Signature) {
			_ = conn.CloseNow()
			return
		}
		okBytes, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthOK, MachineID: machineID})
		if err := conn.Write(hsCtx, websocket.MessageText, okBytes); err != nil {
			_ = conn.CloseNow()
			return
		}

		mac := &mockAgentConn{
			conn:       conn,
			reqExtHdr:  reqExt,
			respExtHdr: rw.Header().Get("Sec-WebSocket-Extensions"),
			done:       make(chan struct{}),
		}
		acceptedCh <- mac
		<-mac.done
		_ = conn.CloseNow()
	}))
	t.Cleanup(srv.Close)
	return srv, acceptedCh
}

type headerCaptureResponseWriter struct {
	http.ResponseWriter
}

func (w *headerCaptureResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func newTestTunnelConfig(t *testing.T, hubURL, machineID string) (*config.Config, ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair owner: %v", err)
	}
	mPub, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair machine: %v", err)
	}
	cfg := &config.Config{
		HubURL:       hubURL,
		MachineID:    machineID,
		MachineName:  "test-machine",
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{t.TempDir()},
		EnabledCLIs:  []string{"codex"},
	}
	return cfg, mPub, mPriv
}
