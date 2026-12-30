package guard

import (
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func signWriteForTest(t *testing.T, priv ed25519.PrivateKey, machineID, action, reqID, nonce string, issuedAt int64, payload any) protocol.SignedWriteEnvelope {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	env := protocol.SignedWriteEnvelope{
		ReqID:     reqID,
		MachineID: machineID,
		Action:    action,
		IssuedAt:  issuedAt,
		Nonce:     nonce,
		Payload:   raw,
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	env.OwnerSig = crypto.SignBytes(priv, canon)
	return env
}

func TestGuardPeerStandaloneAllowsEmptyOwnerPubKey(t *testing.T) {
	// Without peer_enabled, empty owner_pubkey MUST still fail closed.
	if _, err := New(&config.Config{
		MachineID:   "m_no_peer",
		PeerEnabled: false,
	}, ""); err == nil {
		t.Fatalf("expected guard.New to fail when owner_pubkey is empty and peer_enabled=false")
	}

	// With peer_enabled=true and malformed owner_pubkey, MUST still fail closed.
	if _, err := New(&config.Config{
		MachineID:   "m_bad_owner",
		OwnerPubKey: "not-valid-base64",
		PeerEnabled: true,
	}, ""); err == nil {
		t.Fatalf("expected guard.New to reject malformed owner_pubkey even when peer_enabled=true")
	}

	// With peer_enabled=true and hub_url set, empty owner_pubkey MUST fail closed (MEDIUM-3).
	if _, err := New(&config.Config{
		MachineID:   "m_hub_peer_no_owner",
		HubURL:      "https://hub.example.com",
		PeerEnabled: true,
	}, ""); err == nil {
		t.Fatalf("expected guard.New to fail closed when hub_url is set and owner_pubkey is empty")
	}

	// With peer_enabled=true and empty owner_pubkey, initializes cleanly and rejects unknown signers.
	g, err := New(&config.Config{
		MachineID:   "m_peer_only",
		PeerEnabled: true,
	}, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New peer standalone: %v", err)
	}

	_, roguePriv, _ := crypto.GenerateEd25519Keypair()
	now := time.Now()
	env := signWriteForTest(t, roguePriv, "m_peer_only", protocol.ActionSendPrompt, "req-1", "nonce-1", now.Unix(), map[string]string{"text": "hi"})
	if rpcErr := g.VerifyWrite(env, now); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected ERR_INVALID_SIGNATURE for untrusted signer in standalone peer mode, got %v", rpcErr)
	}
}

func TestGuardMultiControllerAuditAndImmediateRevocation(t *testing.T) {
	ownerPub, ownerPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair owner: %v", err)
	}
	ctrlAPub, ctrlAPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair ctrlA: %v", err)
	}
	ctrlBPub, ctrlBPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair ctrlB: %v", err)
	}
	_, roguePriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair rogue: %v", err)
	}

	auditPath := filepath.Join(t.TempDir(), "audit.jsonl")
	g, err := New(&config.Config{
		MachineID:   "m_multi_ctrl",
		OwnerPubKey: crypto.EncodePublicKey(ownerPub),
		PeerEnabled: true,
	}, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	if err := g.AddTrustedController("ctrl-alpha", ctrlAPub); err != nil {
		t.Fatalf("AddTrustedController alpha: %v", err)
	}
	if err := g.AddTrustedController("ctrl-beta", ctrlBPub); err != nil {
		t.Fatalf("AddTrustedController beta: %v", err)
	}
	if err := g.AddTrustedController("../invalid", ctrlAPub); err == nil {
		t.Fatalf("expected invalid controller_id to be rejected")
	}

	now := time.Now()
	// 1. Legacy ownerPub, ctrl-alpha, and ctrl-beta all pass.
	ownerEnv := signWriteForTest(t, ownerPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-owner", "n-owner", now.Unix(), map[string]string{"text": "a"})
	if rpcErr := g.VerifyWrite(ownerEnv, now); rpcErr != nil {
		t.Fatalf("owner VerifyWrite failed: %v", rpcErr)
	}
	alphaEnv := signWriteForTest(t, ctrlAPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-alpha", "n-alpha", now.Unix(), map[string]string{"text": "b"})
	if rpcErr := g.VerifyWrite(alphaEnv, now); rpcErr != nil {
		t.Fatalf("ctrl-alpha VerifyWrite failed: %v", rpcErr)
	}
	betaEnv := signWriteForTest(t, ctrlBPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-beta", "n-beta", now.Unix(), map[string]string{"text": "c"})
	if rpcErr := g.VerifyWrite(betaEnv, now); rpcErr != nil {
		t.Fatalf("ctrl-beta VerifyWrite failed: %v", rpcErr)
	}

	// 2. Rogue key rejected.
	rogueEnv := signWriteForTest(t, roguePriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-rogue", "n-rogue", now.Unix(), map[string]string{"text": "x"})
	if rpcErr := g.VerifyWrite(rogueEnv, now); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected rogue key rejection, got %v", rpcErr)
	}

	// 3. Revoking ctrl-alpha immediately blocks subsequent writes while ctrl-beta & owner keep working.
	g.RemoveTrustedController("ctrl-alpha")
	alphaAfter := signWriteForTest(t, ctrlAPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-alpha-2", "n-alpha-2", now.Unix(), map[string]string{"text": "blocked"})
	if rpcErr := g.VerifyWrite(alphaAfter, now); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected revoked ctrl-alpha to be rejected immediately, got %v", rpcErr)
	}
	betaAfter := signWriteForTest(t, ctrlBPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-beta-2", "n-beta-2", now.Unix(), map[string]string{"text": "ok"})
	if rpcErr := g.VerifyWrite(betaAfter, now); rpcErr != nil {
		t.Fatalf("ctrl-beta should still succeed after ctrl-alpha revoked: %v", rpcErr)
	}

	// 4. SetTrustedControllers replaces the set atomically.
	g.SetTrustedControllers(map[string]ed25519.PublicKey{"ctrl-alpha": ctrlAPub})
	betaReplaced := signWriteForTest(t, ctrlBPriv, "m_multi_ctrl", protocol.ActionSendPrompt, "req-beta-3", "n-beta-3", now.Unix(), map[string]string{"text": "gone"})
	if rpcErr := g.VerifyWrite(betaReplaced, now); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected ctrl-beta to be rejected after SetTrustedControllers replacement, got %v", rpcErr)
	}

	// 5. Verify audit.jsonl recorded actual executing controller IDs cleanly.
	rawAudit, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit.jsonl: %v", err)
	}
	auditText := string(rawAudit)
	if !strings.Contains(auditText, "req_id=req-alpha controller=ctrl-alpha") {
		t.Fatalf("audit.jsonl missing controller=ctrl-alpha entry:\n%s", auditText)
	}
	if !strings.Contains(auditText, "req_id=req-beta controller=ctrl-beta") {
		t.Fatalf("audit.jsonl missing controller=ctrl-beta entry:\n%s", auditText)
	}
	if !strings.Contains(auditText, `"controller":"owner"`) {
		t.Fatalf("audit.jsonl missing owner controller tag:\n%s", auditText)
	}
}

func TestGuardMultiControllerConcurrentRace(t *testing.T) {
	pubA, privA, _ := crypto.GenerateEd25519Keypair()
	pubB, privB, _ := crypto.GenerateEd25519Keypair()
	g, err := New(&config.Config{
		MachineID:   "m_race",
		PeerEnabled: true,
	}, "")
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	g.SetTrustedControllers(map[string]ed25519.PublicKey{
		"ctrl-a": pubA,
		"ctrl-b": pubB,
	})

	now := time.Now()
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			env := signWriteForTest(t, privA, "m_race", protocol.ActionSendPrompt, fmt.Sprintf("a-%d", i), fmt.Sprintf("na-%d", i), now.Unix(), map[string]int{"i": i})
			_ = g.VerifyWrite(env, now)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			env := signWriteForTest(t, privB, "m_race", protocol.ActionSendPrompt, fmt.Sprintf("b-%d", i), fmt.Sprintf("nb-%d", i), now.Unix(), map[string]int{"i": i})
			if rpcErr := g.VerifyWrite(env, now); rpcErr != nil {
				t.Errorf("ctrl-b unexpectedly rejected: %v", rpcErr)
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			g.RemoveTrustedController("ctrl-a")
			_ = g.AddTrustedController("ctrl-a", pubA)
		}
	}()
	wg.Wait()
}
