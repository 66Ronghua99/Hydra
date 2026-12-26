package coworker

import (
	"context"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestTeardownMemberRuntimeCleansMapsAndClosesSession(t *testing.T) {
	ctx := context.Background()
	allowedBase := t.TempDir()
	mgr, _, rt, _, _ := newScopedTestManager(t, []string{allowedBase}, nil)

	if _, err := mgr.CreateCoworker(ctx, protocol.CreateCoworkerRequest{
		ID:          "cw-1",
		Name:        "Coworker 1",
		Runtime:     protocol.CoworkerRuntimeSpec{CLI: "codex"},
		Permissions: protocol.CoworkerPermissionsSpec{CLIPermission: PermissionDefault},
		SoulMD:      "# CW1",
	}); err != nil {
		t.Fatalf("CreateCoworker: %v", err)
	}

	roomResp, err := mgr.CreateWorkroom(ctx, protocol.CreateWorkroomRequest{
		Title: "Teardown Room",
		Workspaces: []protocol.WorkroomWorkspaceMount{
			{ID: "main", Path: allowedBase, Access: WorkspaceAccessRW, IsPrimary: true},
		},
		Members: []protocol.WorkroomMemberInviteSpec{{CoworkerID: "cw-1"}},
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}
	roomID := roomResp.Workroom.ID

	sessKey := runtime.SessionKey{AgentType: "codex", SessionID: "sess-teardown-1"}
	mk := memberKey{roomID: roomID, coworkerID: "cw-1"}

	rt.mu.Lock()
	rt.liveSessions[sessKey] = true
	rt.mu.Unlock()

	mgr.mu.Lock()
	mgr.members[mk] = &memberTurnState{sessionKey: sessKey}
	mgr.sessionIndex[sessKey] = mk
	mgr.mu.Unlock()

	member := protocol.WorkroomMember{
		RoomID:           roomID,
		CoworkerID:       "cw-1",
		SessionAgentType: sessKey.AgentType,
		SessionID:        sessKey.SessionID,
	}

	// Run concurrently under -race to verify lock discipline and idempotency.
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			mgr.teardownMemberRuntime(ctx, roomID, member)
		}()
	}
	wg.Wait()

	mgr.mu.Lock()
	_, hasMember := mgr.members[mk]
	_, hasSession := mgr.sessionIndex[sessKey]
	mgr.mu.Unlock()
	if hasMember || hasSession {
		t.Fatalf("expected member and sessionIndex entries removed, got hasMember=%v hasSession=%v", hasMember, hasSession)
	}
	if rt.HasLiveSession(sessKey.AgentType, sessKey.SessionID) {
		t.Fatalf("expected runtime session %v to be closed", sessKey)
	}

	// Calling teardownMemberRuntime with empty session fields must not panic or close anything.
	rt.mu.Lock()
	closedBefore := len(rt.closed)
	rt.mu.Unlock()
	mgr.teardownMemberRuntime(ctx, roomID, protocol.WorkroomMember{
		RoomID:     roomID,
		CoworkerID: "cw-1",
	})
	rt.mu.Lock()
	closedAfter := len(rt.closed)
	rt.mu.Unlock()
	if closedAfter != closedBefore {
		t.Fatalf("expected no CloseSession call when SessionID is empty, got %d -> %d", closedBefore, closedAfter)
	}
}
