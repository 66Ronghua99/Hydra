package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newCoworkerAuditTestTunnel(t *testing.T) (*testTunnelClient, string) {
	t.Helper()
	tmp := t.TempDir()
	allowedDir := filepath.Join(tmp, "workspace")
	if err := os.MkdirAll(allowedDir, 0o755); err != nil {
		t.Fatalf("mkdir allowedDir: %v", err)
	}
	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair owner: %v", err)
	}
	_, machinePriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair machine: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m1",
		MachineName:  "devbox",
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		EnabledCLIs:  []string{"codex", "agy"},
		AllowedRoots: []string{allowedDir},
	}
	auditPath := filepath.Join(tmp, "audit.jsonl")
	g, err := guard.New(cfg, auditPath)
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	tc := newTestTunnelClient(cfg, machinePriv, g, nil, nil, nil, nil)
	return tc, auditPath
}

func readAuditLines(t *testing.T, auditPath string) []string {
	t.Helper()
	data, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit log: %v", err)
	}
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "\n")
}

func TestCoworkerDispatchUnknownActionPassThrough(t *testing.T) {
	tc, _ := newCoworkerAuditTestTunnel(t)
	tc.SetCoworker(&stubCoworkerService{})
	ctx := context.Background()

	for _, action := range []string{"unknown_action", protocol.ActionSendPrompt, ""} {
		res, rpcErr, handled := tc.dispatchCoworkerRead(ctx, action, json.RawMessage(`{}`))
		if handled || res != nil || rpcErr != nil {
			t.Fatalf("dispatchCoworkerRead(%q) = (%v, %+v, %v), want (nil, nil, false)", action, res, rpcErr, handled)
		}
		res, rpcErr, handled = tc.dispatchCoworkerWrite(ctx, protocol.SignedWriteEnvelope{
			Action:  action,
			Payload: json.RawMessage(`{}`),
		})
		if handled || res != nil || rpcErr != nil {
			t.Fatalf("dispatchCoworkerWrite(%q) = (%v, %+v, %v), want (nil, nil, false)", action, res, rpcErr, handled)
		}
	}
}

func TestCoworkerDispatchNilServiceRejectionAndAudit(t *testing.T) {
	tc, auditPath := newCoworkerAuditTestTunnel(t)
	ctx := context.Background()

	readActions := []string{
		protocol.ActionListCoworkers,
		protocol.ActionListCoworkerSkills,
		protocol.ActionListWorkrooms,
		protocol.ActionGetWorkroomMemory,
		protocol.ActionListCoworkerGroups,
		protocol.ActionPreviewWorkroomGroupSync,
	}
	for _, action := range readActions {
		res, rpcErr, handled := tc.dispatchCoworkerRead(ctx, action, json.RawMessage(`{}`))
		if !handled || res != nil || rpcErr == nil {
			t.Fatalf("read(%s) with nil service = (%v, %+v, %v), want handled error", action, res, rpcErr, handled)
		}
		if rpcErr.Code != protocol.ErrInternal || rpcErr.Message != "coworker manager not configured" {
			t.Fatalf("read(%s) rpcErr = %+v, want ERR_INTERNAL / coworker manager not configured", action, rpcErr)
		}
	}

	writeActions := []string{
		protocol.ActionCreateCoworker,
		protocol.ActionDeleteCoworkerSkill,
		protocol.ActionCreateWorkroom,
		protocol.ActionUpdateWorkroomMemory,
		protocol.ActionCreateCoworkerGroup,
		protocol.ActionImportGroupToWorkroom,
		protocol.ActionUpdateWorkroomOrg,
	}
	for _, action := range writeActions {
		res, rpcErr, handled := tc.dispatchCoworkerWrite(ctx, protocol.SignedWriteEnvelope{
			Action:  action,
			Payload: json.RawMessage(`{}`),
		})
		if !handled || res != nil || rpcErr == nil {
			t.Fatalf("write(%s) with nil service = (%v, %+v, %v), want handled error", action, res, rpcErr, handled)
		}
		if rpcErr.Code != protocol.ErrInternal || rpcErr.Message != "coworker manager not configured" {
			t.Fatalf("write(%s) rpcErr = %+v, want ERR_INTERNAL / coworker manager not configured", action, rpcErr)
		}
	}

	lines := readAuditLines(t, auditPath)
	if len(lines) != len(writeActions) {
		t.Fatalf("got %d audit lines, want %d: %v", len(lines), len(writeActions), lines)
	}
	for i, action := range writeActions {
		if !strings.Contains(lines[i], `"action":"`+action+`"`) ||
			!strings.Contains(lines[i], `"status":"rejected"`) ||
			!strings.Contains(lines[i], `"detail":"coworker_not_configured"`) {
			t.Fatalf("audit line %d = %s, want action=%s status=rejected detail=coworker_not_configured", i, lines[i], action)
		}
	}
}

func TestCoworkerDispatchInvalidPayloadAndAudit(t *testing.T) {
	tc, auditPath := newCoworkerAuditTestTunnel(t)
	stub := &stubCoworkerService{}
	tc.SetCoworker(stub)
	ctx := context.Background()

	// Optional-payload read actions accept empty and null payloads.
	for _, action := range []string{
		protocol.ActionListCoworkers,
		protocol.ActionListWorkrooms,
		protocol.ActionListMemoryCandidates,
		protocol.ActionListCoworkerGroups,
	} {
		for _, payload := range []json.RawMessage{nil, json.RawMessage(``), json.RawMessage(`null`)} {
			res, rpcErr, handled := tc.dispatchCoworkerRead(ctx, action, payload)
			if !handled || rpcErr != nil || res == nil {
				t.Fatalf("optional read(%s, %q) = (%v, %+v, %v), want success", action, string(payload), res, rpcErr, handled)
			}
		}
	}

	// Read actions reject malformed JSON with exact "invalid <action> payload" message.
	readMalformed := []string{
		protocol.ActionListCoworkers,
		protocol.ActionGetCoworker,
		protocol.ActionListCoworkerSkills,
		protocol.ActionGetWorkroom,
		protocol.ActionListWorkroomSchedules,
		protocol.ActionListCoworkerGroups,
		protocol.ActionGetCoworkerGroup,
		protocol.ActionPreviewWorkroomGroupSync,
	}
	for _, action := range readMalformed {
		res, rpcErr, handled := tc.dispatchCoworkerRead(ctx, action, json.RawMessage(`{invalid`))
		if !handled || res != nil || rpcErr == nil {
			t.Fatalf("malformed read(%s) = (%v, %+v, %v), want handled error", action, res, rpcErr, handled)
		}
		wantMsg := "invalid " + action + " payload"
		if rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != wantMsg {
			t.Fatalf("malformed read(%s) rpcErr = %+v, want ERR_BAD_REQUEST / %q", action, rpcErr, wantMsg)
		}
	}

	// Write actions reject malformed JSON and record failed/invalid_payload audit entries.
	writeMalformed := []string{
		protocol.ActionCreateCoworker,
		protocol.ActionDeleteCoworkerSkill,
		protocol.ActionCreateWorkroom,
		protocol.ActionCreateWorkroomSchedule,
		protocol.ActionCreateCoworkerGroup,
		protocol.ActionSyncWorkroomGroup,
		protocol.ActionUpdateWorkroomOrg,
	}
	for _, action := range writeMalformed {
		res, rpcErr, handled := tc.dispatchCoworkerWrite(ctx, protocol.SignedWriteEnvelope{
			Action:  action,
			Payload: json.RawMessage(`{invalid`),
		})
		if !handled || res != nil || rpcErr == nil {
			t.Fatalf("malformed write(%s) = (%v, %+v, %v), want handled error", action, res, rpcErr, handled)
		}
		wantMsg := "invalid " + action + " payload"
		if rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != wantMsg {
			t.Fatalf("malformed write(%s) rpcErr = %+v, want ERR_BAD_REQUEST / %q", action, rpcErr, wantMsg)
		}
	}

	lines := readAuditLines(t, auditPath)
	if len(lines) != len(writeMalformed) {
		t.Fatalf("got %d audit lines, want %d: %v", len(lines), len(writeMalformed), lines)
	}
	for i, action := range writeMalformed {
		if !strings.Contains(lines[i], `"action":"`+action+`"`) ||
			!strings.Contains(lines[i], `"status":"failed"`) ||
			!strings.Contains(lines[i], `"detail":"invalid_payload"`) {
			t.Fatalf("audit line %d = %s, want action=%s status=failed detail=invalid_payload", i, lines[i], action)
		}
	}
}

func TestCoworkerWriteErrorHelperAuditAndRedaction(t *testing.T) {
	tc, auditPath := newCoworkerAuditTestTunnel(t)

	_, rpcErr, handled := tc.coworkerWriteError(protocol.ActionCreateWorkroom, "", errors.New("boom room_token=secret123"))
	if !handled || rpcErr == nil || rpcErr.Code != protocol.ErrInternal {
		t.Fatalf("coworkerWriteError empty prefix = %+v, handled=%v", rpcErr, handled)
	}
	if strings.Contains(rpcErr.Message, "secret123") || !strings.Contains(rpcErr.Message, "room_token=[REDACTED]") {
		t.Fatalf("expected room_token redacted, got %q", rpcErr.Message)
	}

	_, rpcErr, handled = tc.coworkerWriteError(protocol.ActionDeleteCoworker, "id=dev", coworker.ErrNotFound)
	if !handled || rpcErr == nil || rpcErr.Code != protocol.ErrNotFound {
		t.Fatalf("coworkerWriteError with prefix = %+v, handled=%v", rpcErr, handled)
	}

	lines := readAuditLines(t, auditPath)
	if len(lines) != 2 {
		t.Fatalf("got %d audit lines, want 2: %v", len(lines), lines)
	}
	if !strings.Contains(lines[0], `"detail":"err=ERR_INTERNAL"`) {
		t.Fatalf("audit line 0 = %s, want detail=err=ERR_INTERNAL", lines[0])
	}
	if !strings.Contains(lines[1], `"detail":"id=dev err=ERR_NOT_FOUND"`) {
		t.Fatalf("audit line 1 = %s, want detail=id=dev err=ERR_NOT_FOUND", lines[1])
	}
}
