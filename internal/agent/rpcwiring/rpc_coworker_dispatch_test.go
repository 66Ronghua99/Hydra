package rpcwiring

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newCoworkerAuditTestTunnel(t *testing.T) (*testTunnelClient, ed25519.PrivateKey, string) {
	t.Helper()
	tmp := t.TempDir()
	allowedDir := filepath.Join(tmp, "workspace")
	if err := os.MkdirAll(allowedDir, 0o755); err != nil {
		t.Fatalf("mkdir allowedDir: %v", err)
	}
	ownerPub, ownerPriv, err := crypto.GenerateEd25519Keypair()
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
	return tc, ownerPriv, auditPath
}

func signAuditWrite(t *testing.T, ownerPriv ed25519.PrivateKey, action, nonce string, payload json.RawMessage) json.RawMessage {
	t.Helper()
	env := protocol.SignedWriteEnvelope{
		ReqID:     "req-" + nonce,
		MachineID: "m1",
		Action:    action,
		IssuedAt:  time.Now().Unix(),
		Nonce:     nonce,
		Payload:   payload,
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes(%s): %v", action, err)
	}
	env.OwnerSig = crypto.SignBytes(ownerPriv, canon)
	raw, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("marshal signed envelope: %v", err)
	}
	return raw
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

func TestRegisteredCapabilitiesParityAndUnknownAction(t *testing.T) {
	tc, _, _ := newCoworkerAuditTestTunnel(t)
	tc.SetCoworker(&stubCoworkerService{})

	caps := tc.Capabilities()
	if caps == nil {
		t.Fatal("expected non-nil Capabilities")
	}
	if len(caps.ReadActions) != 50 {
		t.Fatalf("registered read actions = %d, want 50: %v", len(caps.ReadActions), caps.ReadActions)
	}
	if len(caps.WriteActions) != 106 {
		t.Fatalf("registered write actions = %d, want 106: %v", len(caps.WriteActions), caps.WriteActions)
	}
	for _, a := range caps.ReadActions {
		if protocol.IsControlWriteAction(a) {
			t.Fatalf("read action %q is classified as control write action", a)
		}
	}
	for _, a := range caps.WriteActions {
		if !protocol.IsControlWriteAction(a) {
			t.Fatalf("write action %q is NOT classified as control write action", a)
		}
	}
	wantTimeouts := map[string]int{
		protocol.ActionDiscoverPeers:     20,
		protocol.ActionFileTree:          50,
		protocol.ActionFileRead:          65,
		protocol.ActionFileDelete:        50,
		protocol.ActionRefreshCLIAccount: 65,
		protocol.ActionAIDraftCoworker:   125,
		protocol.ActionSelfUpdate:        375,
	}
	if len(caps.ActionTimeouts) != len(wantTimeouts) {
		t.Fatalf("ActionTimeouts = %+v, want %+v", caps.ActionTimeouts, wantTimeouts)
	}
	for a, want := range wantTimeouts {
		if got := caps.ActionTimeouts[a]; got != want {
			t.Fatalf("ActionTimeouts[%q] = %d, want %d", a, got, want)
		}
	}

	for _, action := range []string{"unknown_action", ""} {
		res, rpcErr := tc.dispatch(context.Background(), action, json.RawMessage(`{}`))
		if res != nil || rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
			t.Fatalf("dispatch(%q) = (%v, %+v), want ERR_BAD_REQUEST", action, res, rpcErr)
		}
	}
}

func TestCoworkerDispatchNilServiceRejectionAndAudit(t *testing.T) {
	tc, ownerPriv, auditPath := newCoworkerAuditTestTunnel(t)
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
		res, rpcErr := tc.dispatch(ctx, action, json.RawMessage(`{}`))
		if res != nil || rpcErr == nil {
			t.Fatalf("read(%s) with nil service = (%v, %+v), want error", action, res, rpcErr)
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
	for i, action := range writeActions {
		raw := signAuditWrite(t, ownerPriv, action, fmt.Sprintf("nil-%d", i), json.RawMessage(`{}`))
		res, rpcErr := tc.dispatch(ctx, action, raw)
		if res != nil || rpcErr == nil {
			t.Fatalf("write(%s) with nil service = (%v, %+v), want error", action, res, rpcErr)
		}
		if rpcErr.Code != protocol.ErrInternal || rpcErr.Message != "coworker manager not configured" {
			t.Fatalf("write(%s) rpcErr = %+v, want ERR_INTERNAL / coworker manager not configured", action, rpcErr)
		}
	}

	lines := readAuditLines(t, auditPath)
	if len(lines) != 2*len(writeActions) {
		t.Fatalf("got %d audit lines, want %d: %v", len(lines), 2*len(writeActions), lines)
	}
	for i, action := range writeActions {
		acceptedLine := lines[2*i]
		rejectedLine := lines[2*i+1]
		if !strings.Contains(acceptedLine, `"action":"`+action+`"`) || !strings.Contains(acceptedLine, `"status":"accepted"`) {
			t.Fatalf("audit line %d = %s, want accepted for %s", 2*i, acceptedLine, action)
		}
		if !strings.Contains(rejectedLine, `"action":"`+action+`"`) ||
			!strings.Contains(rejectedLine, `"status":"rejected"`) ||
			!strings.Contains(rejectedLine, `"detail":"coworker_not_configured"`) {
			t.Fatalf("audit line %d = %s, want action=%s status=rejected detail=coworker_not_configured", 2*i+1, rejectedLine, action)
		}
	}
}

func TestCoworkerDispatchInvalidPayloadAndAudit(t *testing.T) {
	tc, ownerPriv, auditPath := newCoworkerAuditTestTunnel(t)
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
			res, rpcErr := tc.dispatch(ctx, action, payload)
			if rpcErr != nil || res == nil {
				t.Fatalf("optional read(%s, %q) = (%v, %+v), want success", action, string(payload), res, rpcErr)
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
		res, rpcErr := tc.dispatch(ctx, action, json.RawMessage(`{invalid`))
		if res != nil || rpcErr == nil {
			t.Fatalf("malformed read(%s) = (%v, %+v), want error", action, res, rpcErr)
		}
		wantMsg := "invalid " + action + " payload"
		if rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != wantMsg {
			t.Fatalf("malformed read(%s) rpcErr = %+v, want ERR_BAD_REQUEST / %q", action, rpcErr, wantMsg)
		}
	}

	// Write actions reject schema-mismatched JSON payloads and record failed/invalid_payload audit entries.
	writeMalformed := []struct {
		action  string
		payload string
	}{
		{protocol.ActionCreateCoworker, `{"id":123}`},
		{protocol.ActionDeleteCoworkerSkill, `{"id":123}`},
		{protocol.ActionCreateWorkroom, `{"title":123}`},
		{protocol.ActionCreateWorkroomSchedule, `{"room_id":123}`},
		{protocol.ActionCreateCoworkerGroup, `{"name":123}`},
		{protocol.ActionSyncWorkroomGroup, `{"room_id":123}`},
		{protocol.ActionUpdateWorkroomOrg, `{"room_id":123}`},
	}
	for i, tcCase := range writeMalformed {
		raw := signAuditWrite(t, ownerPriv, tcCase.action, fmt.Sprintf("bad-%d", i), json.RawMessage(tcCase.payload))
		res, rpcErr := tc.dispatch(ctx, tcCase.action, raw)
		if res != nil || rpcErr == nil {
			t.Fatalf("malformed write(%s) = (%v, %+v), want error", tcCase.action, res, rpcErr)
		}
		wantMsg := "invalid " + tcCase.action + " payload"
		if rpcErr.Code != protocol.ErrBadRequest || rpcErr.Message != wantMsg {
			t.Fatalf("malformed write(%s) rpcErr = %+v, want ERR_BAD_REQUEST / %q", tcCase.action, rpcErr, wantMsg)
		}
	}

	lines := readAuditLines(t, auditPath)
	if len(lines) != 2*len(writeMalformed) {
		t.Fatalf("got %d audit lines, want %d: %v", len(lines), 2*len(writeMalformed), lines)
	}
	for i, tcCase := range writeMalformed {
		acceptedLine := lines[2*i]
		failedLine := lines[2*i+1]
		if !strings.Contains(acceptedLine, `"action":"`+tcCase.action+`"`) || !strings.Contains(acceptedLine, `"status":"accepted"`) {
			t.Fatalf("audit line %d = %s, want accepted for %s", 2*i, acceptedLine, tcCase.action)
		}
		if !strings.Contains(failedLine, `"action":"`+tcCase.action+`"`) ||
			!strings.Contains(failedLine, `"status":"failed"`) ||
			!strings.Contains(failedLine, `"detail":"invalid_payload"`) {
			t.Fatalf("audit line %d = %s, want action=%s status=failed detail=invalid_payload", 2*i+1, failedLine, tcCase.action)
		}
	}
}

func TestCoworkerWriteErrorHelperAuditAndRedaction(t *testing.T) {
	tc, _, auditPath := newCoworkerAuditTestTunnel(t)

	rpcErr := tc.coworkerWriteError(protocol.ActionCreateWorkroom, "", errors.New("boom room_token=secret123"))
	if rpcErr == nil || rpcErr.Code != protocol.ErrInternal {
		t.Fatalf("coworkerWriteError empty prefix = %+v", rpcErr)
	}
	if strings.Contains(rpcErr.Message, "secret123") || !strings.Contains(rpcErr.Message, "room_token=[REDACTED]") {
		t.Fatalf("expected room_token redacted, got %q", rpcErr.Message)
	}

	rpcErr = tc.coworkerWriteError(protocol.ActionDeleteCoworker, "id=dev", coworker.ErrNotFound)
	if rpcErr == nil || rpcErr.Code != protocol.ErrNotFound {
		t.Fatalf("coworkerWriteError with prefix = %+v", rpcErr)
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

type capturingCoworkerService struct {
	*stubCoworkerService
	pauseReq  protocol.PauseWorkroomRequest
	resumeReq protocol.ResumeWorkroomRequest
	removeReq protocol.RemoveWorkroomMemberRequest
}

func (c *capturingCoworkerService) PauseWorkroom(ctx context.Context, req protocol.PauseWorkroomRequest) (*protocol.PauseWorkroomResponse, error) {
	c.pauseReq = req
	return c.stubCoworkerService.PauseWorkroom(ctx, req)
}

func (c *capturingCoworkerService) ResumeWorkroom(ctx context.Context, req protocol.ResumeWorkroomRequest) (*protocol.ResumeWorkroomResponse, error) {
	c.resumeReq = req
	return c.stubCoworkerService.ResumeWorkroom(ctx, req)
}

func (c *capturingCoworkerService) RemoveWorkroomMember(ctx context.Context, req protocol.RemoveWorkroomMemberRequest) (*protocol.RemoveWorkroomMemberResponse, error) {
	c.removeReq = req
	return c.stubCoworkerService.RemoveWorkroomMember(ctx, req)
}

func TestWorkroomWritesPreserveOptionalFieldsAndSessionGuardOrdering(t *testing.T) {
	tc, ownerPriv, _ := newCoworkerAuditTestTunnel(t)
	capSvc := &capturingCoworkerService{stubCoworkerService: &stubCoworkerService{}}
	tc.SetCoworker(capSvc)
	ctx := context.Background()

	// 1. PauseWorkroom must preserve Reason.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionPauseWorkroom, signAuditWrite(t, ownerPriv,
		protocol.ActionPauseWorkroom, "pause-reason", json.RawMessage(`{"room_id":"rm-1","reason":"owner pause"}`))); rpcErr != nil {
		t.Fatalf("PauseWorkroom failed: %+v", rpcErr)
	}
	if capSvc.pauseReq.RoomID != "rm-1" || capSvc.pauseReq.Reason != "owner pause" {
		t.Fatalf("PauseWorkroom dropped Reason: %+v", capSvc.pauseReq)
	}

	// 2. ResumeWorkroom must preserve Prompt.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionResumeWorkroom, signAuditWrite(t, ownerPriv,
		protocol.ActionResumeWorkroom, "resume-prompt", json.RawMessage(`{"room_id":"rm-1","prompt":"continue step 2"}`))); rpcErr != nil {
		t.Fatalf("ResumeWorkroom failed: %+v", rpcErr)
	}
	if capSvc.resumeReq.RoomID != "rm-1" || capSvc.resumeReq.Prompt != "continue step 2" {
		t.Fatalf("ResumeWorkroom dropped Prompt: %+v", capSvc.resumeReq)
	}

	// 3. RemoveWorkroomMember must preserve NotifyLead=false (*bool non-nil false).
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionRemoveWorkroomMember, signAuditWrite(t, ownerPriv,
		protocol.ActionRemoveWorkroomMember, "remove-notify-false", json.RawMessage(`{"room_id":"rm-1","coworker_id":"alice","notify_lead":false}`))); rpcErr != nil {
		t.Fatalf("RemoveWorkroomMember failed: %+v", rpcErr)
	}
	if capSvc.removeReq.NotifyLead == nil || *capSvc.removeReq.NotifyLead {
		t.Fatalf("RemoveWorkroomMember dropped NotifyLead=false: %+v", capSvc.removeReq)
	}

	// 4. get_cli_catalog / get_session_live_state with nil SessionProvider must still validate
	// required fields and CLI/path allowlists BEFORE returning session-provider-not-configured.
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionGetCLICatalog, json.RawMessage(`{"agent":"disallowed_cli"}`)); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("get_cli_catalog disallowed CLI with nil SessionProvider = %+v, want ERR_PATH_FORBIDDEN", rpcErr)
	}
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionGetSessionLiveState, json.RawMessage(`{"agent":"disallowed_cli","session_id":"s1"}`)); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("get_session_live_state disallowed CLI with nil SessionProvider = %+v, want ERR_PATH_FORBIDDEN", rpcErr)
	}
	if _, rpcErr := tc.dispatch(ctx, protocol.ActionGetCLICatalog, json.RawMessage(`{}`)); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("get_cli_catalog missing agent with nil SessionProvider = %+v, want ERR_BAD_REQUEST", rpcErr)
	}

	// 5. sync/uninstall_machine_skills with nil skillsManager must return ERR_INTERNAL before decoding payload.
	for i, action := range []string{protocol.ActionSyncMachineSkills, protocol.ActionUninstallMachineSkills} {
		raw := signAuditWrite(t, ownerPriv, action, fmt.Sprintf("skills-nil-%d", i), json.RawMessage(`{"agents":123}`))
		if _, rpcErr := tc.dispatch(ctx, action, raw); rpcErr == nil || rpcErr.Code != protocol.ErrInternal {
			t.Fatalf("%s with nil skillsManager = %+v, want ERR_INTERNAL before decode", action, rpcErr)
		}
	}
}
