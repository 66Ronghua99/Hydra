package runtime

import (
	"encoding/json"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

func TestFilterBrokerProcsAndTombstones(t *testing.T) {
	procs := []broker.ProcSnapshot{
		{ProcID: "p-empty", AgentType: "codex"},
		{ProcID: "p-init", AgentType: "codex", InitResult: json.RawMessage(`{"ok":true}`)},
		{ProcID: "p-sess", AgentType: "codex", Sessions: map[string]json.RawMessage{"s1": json.RawMessage(`{}`)}},
		{ProcID: "p-other", AgentType: "agy", InitResult: json.RawMessage(`{"ok":true}`)},
	}
	tombstones := []broker.ExitedTombstone{
		{AgentType: "codex", SessionIDs: []string{"s-dead"}, ExitErr: "boom"},
		{AgentType: "agy", SessionIDs: []string{"s-other"}},
	}

	gotProcs, gotTombs := filterBrokerProcsAndTombstones("codex", procs, tombstones)
	if len(gotProcs) != 2 || gotProcs[0].ProcID != "p-init" || gotProcs[1].ProcID != "p-sess" {
		t.Fatalf("unexpected matched procs: %+v", gotProcs)
	}
	if len(gotTombs) != 1 || gotTombs[0].ExitErr != "boom" {
		t.Fatalf("unexpected matched tombstones: %+v", gotTombs)
	}
}

func TestApplyActiveTurnSnapshotUpdateMonotonicityAndGuards(t *testing.T) {
	conn := &jsonrpcConn{brokerClient: &broker.Client{}, brokerProcID: "proc-1"}
	conn.SetLastDroppedFrames(7)

	var cur *ActiveTurnSnapshot
	var lastRev uint64

	// Rejects non-active turn or pendingCancel or cancelled turn match.
	if applyActiveTurnSnapshotUpdate(conn, false, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 1}, &cur, &lastRev) {
		t.Fatalf("expected inactive turn rejected")
	}
	if applyActiveTurnSnapshotUpdate(conn, true, true, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 1}, &cur, &lastRev) {
		t.Fatalf("expected pendingCancel rejected")
	}
	if applyActiveTurnSnapshotUpdate(conn, true, false, "t1", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 1}, &cur, &lastRev) {
		t.Fatalf("expected cancelled turn rejected")
	}
	if applyActiveTurnSnapshotUpdate(conn, true, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t2", LiveRevision: 1}, &cur, &lastRev) {
		t.Fatalf("expected mismatched turn ID rejected")
	}

	// Accepts initial monotonic snapshot and copies dropped frame watermark.
	if !applyActiveTurnSnapshotUpdate(conn, true, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 3, LastAckedBrokerSeq: 10}, &cur, &lastRev) {
		t.Fatalf("expected initial snapshot accepted")
	}
	if cur == nil || lastRev != 3 || cur.SnapshotDroppedFrames != 7 {
		t.Fatalf("unexpected stored snapshot: cur=%+v lastRev=%d", cur, lastRev)
	}

	// Rejects regressive LiveRevision or regressive LastAckedBrokerSeq at equal revision.
	if applyActiveTurnSnapshotUpdate(conn, true, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 2, LastAckedBrokerSeq: 99}, &cur, &lastRev) {
		t.Fatalf("expected regressive LiveRevision rejected")
	}
	if applyActiveTurnSnapshotUpdate(conn, true, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 3, LastAckedBrokerSeq: 9}, &cur, &lastRev) {
		t.Fatalf("expected regressive LastAckedBrokerSeq at same LiveRevision rejected")
	}

	// Accepts higher LastAckedBrokerSeq at same revision.
	if !applyActiveTurnSnapshotUpdate(conn, true, false, "", "t1", &ActiveTurnSnapshot{TurnID: "t1", LiveRevision: 3, LastAckedBrokerSeq: 12}, &cur, &lastRev) {
		t.Fatalf("expected advancing LastAckedBrokerSeq accepted")
	}
	if cur.LastAckedBrokerSeq != 12 {
		t.Fatalf("expected LastAckedBrokerSeq=12, got %d", cur.LastAckedBrokerSeq)
	}
}

func TestEmitBrokerTombstones(t *testing.T) {
	var seen []string
	var errs []string
	cb := DriverCallbacks{
		OnProcessExited: func(agentType string, sessionIDs []string, err error) {
			seen = append(seen, agentType+":"+sessionIDs[0])
			if err != nil {
				errs = append(errs, err.Error())
			}
		},
	}
	tombs := []broker.ExitedTombstone{
		{AgentType: "agy", SessionIDs: nil},
		{AgentType: "agy", SessionIDs: []string{"s1"}, ExitErr: "killed"},
		{AgentType: "agy", SessionIDs: []string{"s2"}},
	}
	emitBrokerTombstones("agy", tombs, cb, func() bool { return false })
	if len(seen) != 2 || seen[0] != "agy:s1" || seen[1] != "agy:s2" {
		t.Fatalf("unexpected emitted tombstones: %v", seen)
	}
	if len(errs) != 2 || errs[0] != "killed" || errs[1] != "EOF" {
		t.Fatalf("unexpected exit errs: %v", errs)
	}
}

func TestServerRequestIDKeyFromLineAndPendingKeyClaudeControlRequest(t *testing.T) {
	rpcLine := []byte(`{"jsonrpc":"2.0","id":42,"method":"session/request_permission","params":{}}`)
	if got := serverRequestIDKeyFromLine(rpcLine); got != "42" {
		t.Fatalf("JSON-RPC serverRequestIDKeyFromLine = %q, want %q", got, "42")
	}

	claudeLine := []byte(`{"type":"control_request","request_id":"req-abc-1","request":{"subtype":"can_use_tool"}}`)
	if got := serverRequestIDKeyFromLine(claudeLine); got != "claude:req-abc-1" {
		t.Fatalf("Claude serverRequestIDKeyFromLine = %q, want %q", got, "claude:req-abc-1")
	}
	if got := serverRequestIDKeyFromLine([]byte(`{"type":"result","subtype":"success"}`)); got != "" {
		t.Fatalf("Claude result must not match serverRequestIDKeyFromLine, got %q", got)
	}

	pending := broker.PendingServerRequest{
		RawID:   json.RawMessage(`"req-abc-1"`),
		Method:  "control_request",
		RawLine: claudeLine,
	}
	if got := pendingServerRequestKey(pending); got != "claude:req-abc-1" {
		t.Fatalf("pendingServerRequestKey(claude) = %q, want %q", got, "claude:req-abc-1")
	}
}
