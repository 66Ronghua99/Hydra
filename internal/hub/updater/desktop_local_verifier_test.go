package updater

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestDesktopLocalOwnerPubKeyOverrideVerifiesEd25519Strictly(t *testing.T) {
	env := newTestEnv(t)
	env.router.rpcFn = func(ctx context.Context, machineID, action string, payload json.RawMessage) (protocol.WireFrame, error) {
		return protocol.WireFrame{
			Type:    protocol.FrameTypeRPCResponse,
			Payload: json.RawMessage(`{"status":"restarting"}`),
		}, nil
	}

	// Open a fresh SQLite hub.db with NO owner_auth row (exact --desktop-local state).
	emptySt, err := store.Open(filepath.Join(t.TempDir(), "desktop-empty-hub.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer emptySt.Close()

	desktopPub, desktopPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	_, roguePriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair rogue: %v", err)
	}

	nowUnix := env.now().Unix()
	agentPayload := protocol.SelfUpdateRequest{
		Channel:  "release",
		Version:  "v0.2.0",
		AssetURL: "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-linux-amd64.tar.gz",
		SHA256:   testSHA256,
	}
	validEnv := signEnvelope(t, desktopPriv, "m1", protocol.ActionSelfUpdate, "n-desktop-1", nowUnix, agentPayload)

	// 1. Without OwnerPubKeyStore override, empty hub.db returns ERR_UNAUTHORIZED ("hub owner not initialized").
	coordNoOverride := NewCoordinator(CoordinatorOptions{
		Store:          emptySt,
		Router:         env.router,
		HubUpdater:     env.hubApplier,
		CurrentVersion: env.versionInfo,
		Now:            env.now,
	})
	if rpcErr := coordNoOverride.Verifier().Verify(validEnv, "m1", protocol.ActionSelfUpdate, env.now()); rpcErr == nil || rpcErr.Code != protocol.ErrUnauthorized {
		t.Fatalf("expected ERR_UNAUTHORIZED without desktop pubkey override, got %+v", rpcErr)
	}

	// 2. With StaticOwnerPubKeyStore(desktopPub), forged key MUST fail with ERR_INVALID_SIGNATURE.
	coordDesktop := NewCoordinator(CoordinatorOptions{
		Store:            emptySt,
		OwnerPubKeyStore: StaticOwnerPubKeyStore(crypto.EncodePublicKey(desktopPub)),
		Router:           env.router,
		HubUpdater:       env.hubApplier,
		HubRestartHold:   -1,
		CurrentVersion:   env.versionInfo,
		Now:              env.now,
	})
	rogueEnv := signEnvelope(t, roguePriv, "m1", protocol.ActionSelfUpdate, "n-desktop-rogue", nowUnix, agentPayload)
	if _, rpcErr := coordDesktop.StartRollout(protocol.FleetUpdateRequest{
		Channel: "release",
		Version: "v0.2.0",
		MachineCommands: []protocol.FleetMachineCommand{
			{MachineID: "m1", Command: rogueEnv},
		},
	}); rpcErr == nil || rpcErr.Code != protocol.ErrInvalidSignature {
		t.Fatalf("expected ERR_INVALID_SIGNATURE for forged key in desktop-local mode, got %+v", rpcErr)
	}

	// 3. Valid desktop Ed25519 signature SUCCEEDS even though hub.db has no Owner row.
	snap, rpcErr := coordDesktop.StartRollout(protocol.FleetUpdateRequest{
		Channel: "release",
		Version: "v0.2.0",
		MachineCommands: []protocol.FleetMachineCommand{
			{MachineID: "m1", Command: validEnv},
		},
	})
	if rpcErr != nil {
		t.Fatalf("expected valid desktop-local fleet-update signature to succeed, got %+v", rpcErr)
	}
	if snap == nil || snap.RolloutID == "" {
		t.Fatalf("expected non-empty rollout snapshot, got %+v", snap)
	}

	// 4. Replaying the same nonce MUST fail with ERR_REPLAY_NONCE.
	if rpcErr := coordDesktop.Verifier().Verify(validEnv, "m1", protocol.ActionSelfUpdate, env.now()); rpcErr == nil || rpcErr.Code != protocol.ErrReplayNonce {
		t.Fatalf("expected ERR_REPLAY_NONCE on replay, got %+v", rpcErr)
	}
}
