package client

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func signFileWriteRPC(t *testing.T, priv ed25519.PrivateKey, machineID, action string, seq int, payload any) json.RawMessage {
	t.Helper()
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	env := protocol.SignedWriteEnvelope{
		ReqID:     action + "-" + string(rune('a'+seq)),
		MachineID: machineID,
		Action:    action,
		IssuedAt:  time.Now().Unix(),
		Nonce:     action + "-nonce-" + time.Now().Format("150405.000000") + "-" + string(rune('a'+seq)),
		Payload:   rawPayload,
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	env.OwnerSig = base64.StdEncoding.EncodeToString(ed25519.Sign(priv, canon))
	out, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal env: %v", err)
	}
	return out
}

func TestFileWriteRPCSignedFlowAuditRedactionAndReadOnlyBlock(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "demo")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}
	ownerPub, ownerPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen owner key: %v", err)
	}
	auditPath := filepath.Join(root, "audit.log")
	cfg := &config.Config{
		MachineID:    "m-fw-1",
		Mode:         config.ModeControl,
		OwnerPubKey:  base64.StdEncoding.EncodeToString(ownerPub),
		AllowedRoots: []string{root},
	}
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	fileSvc := files.NewService(g, nil)
	tc := &TunnelClient{
		cfg:   cfg,
		guard: g,
		files: fileSvc,
	}

	ctx := context.Background()
	secretBody := "TOP_SECRET_FILE_BODY_SHOULD_NEVER_BE_LOGGED_12345"

	// 1. Unsigned write MUST fail signature verification.
	unsignedPayload, _ := json.Marshal(protocol.FileCreateRequest{ProjectPath: proj, Path: "u.txt", Content: "x"})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileCreate, unsignedPayload); rpcErr == nil {
		t.Fatalf("expected unsigned file_create to be rejected")
	}

	// 2. Signed file_create -> file_write -> file_mkdir -> file_rename -> file_delete.
	rawCreate := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileCreate, 1, protocol.FileCreateRequest{
		ProjectPath: proj,
		Path:        "hello.md",
		Content:     secretBody,
	})
	res, rpcErr := tc.dispatch(ctx, protocol.ActionFileCreate, rawCreate)
	if rpcErr != nil {
		t.Fatalf("file_create failed: %+v", rpcErr)
	}
	created := res.(*protocol.FileCreateResponse)

	rawWrite := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileWrite, 2, protocol.FileWriteRequest{
		ProjectPath:    proj,
		Path:           "hello.md",
		Content:        secretBody + "\nupdated",
		ExpectedSHA256: created.SHA256,
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileWrite, rawWrite); rpcErr != nil {
		t.Fatalf("file_write failed: %+v", rpcErr)
	}

	rawMkdir := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileMkdir, 3, protocol.FileMkdirRequest{
		ProjectPath: proj,
		Path:        "sub",
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileMkdir, rawMkdir); rpcErr != nil {
		t.Fatalf("file_mkdir failed: %+v", rpcErr)
	}

	rawRename := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileRename, 4, protocol.FileRenameRequest{
		ProjectPath: proj,
		FromPath:    "hello.md",
		ToPath:      "sub/hello.md",
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileRename, rawRename); rpcErr != nil {
		t.Fatalf("file_rename failed: %+v", rpcErr)
	}

	rawDelete := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileDelete, 5, protocol.FileDeleteRequest{
		ProjectPath: proj,
		Path:        "sub",
		Recursive:   true,
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileDelete, rawDelete); rpcErr != nil {
		t.Fatalf("file_delete failed: %+v", rpcErr)
	}

	// 3. Audit log MUST record actions/paths and NEVER contain file body content.
	auditBytes, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit log: %v", err)
	}
	auditText := string(auditBytes)
	if !strings.Contains(auditText, protocol.ActionFileWrite) || !strings.Contains(auditText, "hello.md") {
		t.Fatalf("expected file_write audit entry, got: %s", auditText)
	}
	if strings.Contains(auditText, secretBody) {
		t.Fatalf("audit log leaked file content!")
	}

	// 4. ModeReadOnly rejects signed file_create at ControlGuard.VerifyWrite.
	if err := g.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode(read_only): %v", err)
	}
	rawRO := signFileWriteRPC(t, ownerPriv, cfg.MachineID, protocol.ActionFileCreate, 6, protocol.FileCreateRequest{
		ProjectPath: proj,
		Path:        "blocked.md",
		Content:     "nope",
	})
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionFileCreate, rawRO); rpcErr == nil || rpcErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("expected ERR_MACHINE_READONLY in ModeReadOnly, got %+v", rpcErr)
	}
}
