package broker

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func lifecycleWaitSocket(t *testing.T, sockPath string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := QueryStatus(context.Background(), sockPath); err == nil {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for broker socket %s", sockPath)
}

func lifecycleWaitCond(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out after %v waiting for: %s", timeout, desc)
}

func lifecyclePIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func writeCustomFakeCLIScript(t *testing.T, body string) string {
	t.Helper()
	isolateBrokerTestEnv(t)
	cfgDir := makeShortTempDir(t)
	scriptPath := filepath.Join(cfgDir, "fake-cli.sh")
	if err := os.WriteFile(scriptPath, []byte(body), 0o700); err != nil {
		t.Fatalf("write fake CLI script: %v", err)
	}
	writeTestBrokerConfig(t, cfgDir, scriptPath, nil)
	return cfgDir
}

func TestNewServerEnforceProdTTLBounds(t *testing.T) {
	dir := makeShortTempDir(t)
	srv, err := NewServer(Options{
		ConfigDir:              dir,
		OrphanEvictTTL:         100 * time.Millisecond,
		MaxOrphanActiveTurnTTL: 500 * time.Millisecond,
		EnforceProdTTLBounds:   true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if srv.opts.OrphanEvictTTL != MinProdOrphanEvictTTL {
		t.Fatalf("expected OrphanEvictTTL clamped to %v, got %v", MinProdOrphanEvictTTL, srv.opts.OrphanEvictTTL)
	}
	if srv.opts.MaxOrphanActiveTurnTTL != MinProdMaxOrphanActiveTurnTTL {
		t.Fatalf("expected MaxOrphanActiveTurnTTL clamped to %v, got %v", MinProdMaxOrphanActiveTurnTTL, srv.opts.MaxOrphanActiveTurnTTL)
	}

	// Non-production mode keeps short test overrides.
	testSrv, err := NewServer(Options{
		ConfigDir:              dir,
		OrphanEvictTTL:         120 * time.Millisecond,
		OrphanSilentTurnTTL:    80 * time.Millisecond,
		MaxOrphanActiveTurnTTL: 400 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServer (test mode): %v", err)
	}
	if testSrv.opts.OrphanEvictTTL != 120*time.Millisecond || testSrv.opts.MaxOrphanActiveTurnTTL != 400*time.Millisecond {
		t.Fatalf("expected test TTL overrides preserved, got evict=%v max=%v", testSrv.opts.OrphanEvictTTL, testSrv.opts.MaxOrphanActiveTurnTTL)
	}
}

func TestOrphanTwoTierReap_SilentActiveTurn(t *testing.T) {
	cfgDir := writeCustomFakeCLIScript(t, `#!/bin/sh
echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-silent","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"initial"}}}}'
exec sleep 60
`)
	sockPath := filepath.Join(cfgDir, "b.sock")
	lockPath := filepath.Join(cfgDir, "b.lock")

	srv, err := NewServer(Options{
		ConfigDir:              cfgDir,
		SocketPath:             sockPath,
		LockPath:               lockPath,
		IdleExitTTL:            10 * time.Second,
		OrphanEvictTTL:         150 * time.Millisecond,
		OrphanSilentTurnTTL:    150 * time.Millisecond,
		MaxOrphanActiveTurnTTL: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() { doneCh <- srv.Serve(srvCtx) }()
	t.Cleanup(func() {
		srvCancel()
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
		}
	})
	lifecycleWaitSocket(t, sockPath)

	c1, _, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 1: %v", err)
	}
	snap, err := c1.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc: %v", err)
	}
	if err := c1.UpsertSession(snap.ProcID, "s-silent", json.RawMessage(`{"active_turn":true,"turn_id":"t-1"}`)); err != nil {
		t.Fatalf("UpsertSession: %v", err)
	}
	if _, err := c1.Status(context.Background()); err != nil {
		t.Fatalf("Status: %v", err)
	}
	_ = c1.Close()

	// Wait for Tier 1 silent active turn reap.
	lifecycleWaitCond(t, 4*time.Second, func() bool {
		st, err := QueryStatus(context.Background(), sockPath)
		return err == nil && len(st.Procs) == 0 && !lifecyclePIDAlive(snap.PID)
	}, "Tier 1 silent active turn orphan reaped")

	// Reconnecting controller must receive explicit ExitedTombstone with silent-turn reason.
	c2, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 2: %v", err)
	}
	defer c2.Close()
	if len(welcome.ExitedTombstones) != 1 {
		t.Fatalf("expected 1 ExitedTombstone after Tier 1 reap, got %+v", welcome.ExitedTombstones)
	}
	ts := welcome.ExitedTombstones[0]
	if ts.ProcID != snap.ProcID || !strings.Contains(ts.ExitErr, "orphan silent active turn") {
		t.Fatalf("unexpected Tier 1 tombstone: %+v", ts)
	}
}

func TestOrphanTwoTierReap_HardCapEvenWithStdout(t *testing.T) {
	cfgDir := writeCustomFakeCLIScript(t, `#!/bin/sh
while true; do
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-noisy","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"tick"}}}}'
  sleep 0.05
done
`)
	sockPath := filepath.Join(cfgDir, "b.sock")
	lockPath := filepath.Join(cfgDir, "b.lock")

	srv, err := NewServer(Options{
		ConfigDir:              cfgDir,
		SocketPath:             sockPath,
		LockPath:               lockPath,
		IdleExitTTL:            10 * time.Second,
		OrphanEvictTTL:         120 * time.Millisecond,
		OrphanSilentTurnTTL:    5 * time.Second, // never triggers because stdout ticks every 50ms
		MaxOrphanActiveTurnTTL: 350 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() { doneCh <- srv.Serve(srvCtx) }()
	t.Cleanup(func() {
		srvCancel()
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
		}
	})
	lifecycleWaitSocket(t, sockPath)

	c1, _, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 1: %v", err)
	}
	snap, err := c1.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc: %v", err)
	}
	if err := c1.UpsertSession(snap.ProcID, "s-noisy", json.RawMessage(`{"active_turn":true,"turn_id":"t-noisy"}`)); err != nil {
		t.Fatalf("UpsertSession: %v", err)
	}
	if _, err := c1.Status(context.Background()); err != nil {
		t.Fatalf("Status: %v", err)
	}
	_ = c1.Close()

	// Still alive past OrphanEvictTTL because stdout is active and hard cap hasn't elapsed.
	time.Sleep(180 * time.Millisecond)
	if !lifecyclePIDAlive(snap.PID) {
		t.Fatalf("expected noisy active turn to survive past OrphanEvictTTL before MaxOrphanActiveTurnTTL")
	}

	// Must be reaped once MaxOrphanActiveTurnTTL elapses.
	lifecycleWaitCond(t, 4*time.Second, func() bool {
		st, err := QueryStatus(context.Background(), sockPath)
		return err == nil && len(st.Procs) == 0 && !lifecyclePIDAlive(snap.PID)
	}, "Tier 2 hard cap orphan active turn reaped")

	c2, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 2: %v", err)
	}
	defer c2.Close()
	if len(welcome.ExitedTombstones) != 1 || !strings.Contains(welcome.ExitedTombstones[0].ExitErr, "hard timeout") {
		t.Fatalf("expected Tier 2 hard-timeout tombstone, got %+v", welcome.ExitedTombstones)
	}
}

func TestOrphanReap_ReconnectCancelsEviction(t *testing.T) {
	cfgDir := writeCustomFakeCLIScript(t, `#!/bin/sh
exec sleep 60
`)
	sockPath := filepath.Join(cfgDir, "b.sock")
	lockPath := filepath.Join(cfgDir, "b.lock")

	srv, err := NewServer(Options{
		ConfigDir:              cfgDir,
		SocketPath:             sockPath,
		LockPath:               lockPath,
		IdleExitTTL:            10 * time.Second,
		OrphanEvictTTL:         300 * time.Millisecond,
		OrphanSilentTurnTTL:    300 * time.Millisecond,
		MaxOrphanActiveTurnTTL: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srvCtx, srvCancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() { doneCh <- srv.Serve(srvCtx) }()
	t.Cleanup(func() {
		srvCancel()
		select {
		case <-doneCh:
		case <-time.After(5 * time.Second):
		}
	})
	lifecycleWaitSocket(t, sockPath)

	c1, _, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 1: %v", err)
	}
	snap, err := c1.EnsureProc(context.Background(), EnsureProcRequest{AgentType: "agy"})
	if err != nil {
		t.Fatalf("EnsureProc: %v", err)
	}
	_ = c1.Close()

	// Reconnect before OrphanEvictTTL expires -> connGen increments and disconnectedAt resets.
	time.Sleep(120 * time.Millisecond)
	c2, welcome, err := Dial(context.Background(), sockPath, ClientHandlers{})
	if err != nil {
		t.Fatalf("Dial 2: %v", err)
	}
	defer c2.Close()
	if len(welcome.Procs) != 1 || welcome.Procs[0].ProcID != snap.ProcID {
		t.Fatalf("expected proc preserved on reconnect, got %+v", welcome.Procs)
	}

	// Calling reapOnce directly with a far-future timestamp while c2 is connected must not evict.
	srv.reapOnce(time.Now().Add(24 * time.Hour))
	st, err := c2.Status(context.Background())
	if err != nil {
		t.Fatalf("Status after reapOnce while connected: %v", err)
	}
	if len(st.Procs) != 1 || !lifecyclePIDAlive(snap.PID) {
		t.Fatalf("connected controller proc must never be reaped: procs=%+v pidAlive=%v", st.Procs, lifecyclePIDAlive(snap.PID))
	}
}

func TestTieredBufferCircularRingWrapAndDegradation(t *testing.T) {
	buf := newTieredBuffer(1024, 5, 512, 4, 4)

	// Push 12 frames (wrapping circular ring multiple times), including critical turn/completed & server request.
	for i := 1; i <= 12; i++ {
		var line string
		switch i {
		case 3:
			line = `{"jsonrpc":"2.0","id":77,"method":"session/request_permission","params":{"tool":"bash"}}`
		case 6:
			line = `{"jsonrpc":"2.0","method":"turn/completed","params":{"turnId":"t-wrap"}}`
		default:
			line = fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/update","params":{"idx":%d}}`, i)
		}
		frame, ok := buf.AppendStdoutValidated([]byte(line))
		if !ok {
			t.Fatalf("frame %d rejected", i)
		}
		if frame.Seq != uint64(i) {
			t.Fatalf("expected seq %d, got %d", i, frame.Seq)
		}
	}

	// Ring holds last 5 frames (seqs 8..12); of the 7 evicted from ring (1..7),
	// seq 3 (server request) and seq 6 (turn/completed) are preserved in critical,
	// so 5 non-critical frames were dropped.
	st := buf.stats()
	if st.endSeq != 12 {
		t.Fatalf("expected endSeq=12, got %d", st.endSeq)
	}
	if st.droppedFrames != 5 {
		t.Fatalf("expected droppedFrames=5 (2 critical frames preserved), got %d", st.droppedFrames)
	}
	// Critical frame seq 6 (turn/completed) is retained in critical alongside ring 8..12,
	// while seq 3 (server request) is preserved in pendingByKey/PendingServerRequests.
	if st.startSeq != 6 {
		t.Fatalf("expected startSeq=6 (earliest retained critical frame), got %d", st.startSeq)
	}

	// Replay from seq 1 reports droppedFrames=5 while preserving critical frame (seq 6),
	// ring 8..12, and pending server request (id=77).
	rep := buf.ReplaySince(1)
	if rep.DroppedFrames != 5 {
		t.Fatalf("expected ReplaySince(1) DroppedFrames=5, got %d", rep.DroppedFrames)
	}
	if len(rep.Frames) != 6 || rep.Frames[0].Seq != 6 || rep.Frames[1].Seq != 8 || rep.Frames[5].Seq != 12 {
		t.Fatalf("unexpected replayed frame seqs: %+v", rep.Frames)
	}
	if len(rep.PendingServerRequests) != 1 || rep.PendingServerRequests[0].Method != "session/request_permission" {
		t.Fatalf("expected pending server request in ReplayResult, got %+v", rep.PendingServerRequests)
	}
	// Pending server request (id=77) must survive ring eviction.
	if len(st.pending) != 1 || st.pending[0].Method != "session/request_permission" {
		t.Fatalf("expected pending server request preserved, got %+v", st.pending)
	}

	// Ack seq 10 advances ring head without shifting slices; replay from 10 returns 11, 12.
	buf.Ack(10)
	st2 := buf.stats()
	if st2.startSeq != 11 {
		t.Fatalf("expected startSeq=11 after Ack(10), got %d", st2.startSeq)
	}
	rep2 := buf.ReplaySince(10)
	if len(rep2.Frames) != 2 || rep2.Frames[0].Seq != 11 || rep2.Frames[1].Seq != 12 {
		t.Fatalf("unexpected ReplaySince(10): %+v", rep2)
	}
}

func TestUpsertSessionCapsMetadataBytes(t *testing.T) {
	p := &managedProc{
		procID:   "agy:test",
		sessions: make(map[string]json.RawMessage),
	}

	// Reject a single valid-JSON session payload larger than maxSessionMetaBytes.
	oversized := []byte(`{"p":"` + strings.Repeat("a", maxSessionMetaBytes+64) + `"}`)
	p.upsertSession("s-too-big", oversized)
	if len(p.sessions) != 0 {
		t.Fatalf("expected oversized session meta rejected, got %d sessions", len(p.sessions))
	}

	// Fill up to maxProcTotalSessionsMetaBytes (8 MiB) with 1 MiB JSON payloads; 9th must be rejected.
	oneMiB := []byte(`{"p":"` + strings.Repeat("x", 1024*1024-8) + `"}`)
	if len(oneMiB) != 1024*1024 {
		t.Fatalf("expected exact 1 MiB payload, got %d", len(oneMiB))
	}
	for i := 0; i < 8; i++ {
		p.upsertSession(fmt.Sprintf("s-%d", i), oneMiB)
	}
	if len(p.sessions) != 8 {
		t.Fatalf("expected 8 sessions accepted up to 8 MiB cap, got %d", len(p.sessions))
	}
	p.upsertSession("s-overflow", oneMiB)
	if len(p.sessions) != 8 {
		t.Fatalf("expected 9th 1 MiB session rejected by per-proc 8 MiB cap, got %d", len(p.sessions))
	}

	// Deleting one session frees room cleanly.
	p.deleteSession("s-0")
	p.upsertSession("s-replacement", oneMiB)
	if len(p.sessions) != 8 {
		t.Fatalf("expected replacement accepted after delete, got %d", len(p.sessions))
	}
}

func TestSafeKillPGIDRejectsUnsafePIDs(t *testing.T) {
	if safeKillPGID(0, 0) {
		t.Fatalf("expected safeKillPGID(0) rejected")
	}
	if safeKillPGID(1, 0) {
		t.Fatalf("expected safeKillPGID(1) rejected")
	}
	if safeKillPGID(-5, 0) {
		t.Fatalf("expected safeKillPGID(-5) rejected")
	}
	if safeKillPGID(os.Getpid(), 0) {
		t.Fatalf("expected safeKillPGID(self) rejected")
	}
	if safeKillPGID(os.Getppid(), 0) {
		t.Fatalf("expected safeKillPGID(ppid) rejected")
	}
}

func TestAppendStdoutValidatedRejectsMalformedJSONAndDuplicateMethod(t *testing.T) {
	buf := newTieredBuffer(DefaultRingMaxBytes, DefaultRingMaxFrames, DefaultMaxSingleRingBytes, DefaultCriticalMaxFrames, DefaultPendingMaxReqs)

	malformed := []string{
		`{"latency": 12ms}`,
		`{"a": {]}}`,
		`{"a": "\q"}`,
		`{"a": "\u12"}`,
		`{"id": -foo}`,
		`{"n": 01}`,
		`{"a": [bad]}`,
		`{trailing}`,
		`{"a": 1} extra`,
	}
	for _, raw := range malformed {
		if _, ok := buf.AppendStdoutValidated([]byte(raw)); ok {
			t.Fatalf("expected malformed JSON %q to be rejected by AppendStdoutValidated", raw)
		}
	}

	// Duplicate "method" key where the last value is null must NOT retain the earlier
	// critical "turn/completed" method classification.
	dupMethodLine := `{"jsonrpc":"2.0","method":"turn/completed","method":null}`
	frame, ok := buf.AppendStdoutValidated([]byte(dupMethodLine))
	if !ok {
		t.Fatalf("expected valid RFC 8259 duplicate-key JSON accepted")
	}
	if frame.Critical {
		t.Fatalf("expected duplicate method overridden by null NOT to be classified as critical")
	}

	// Also push a valid JSON-RPC notification and verify ReplaySince marshals cleanly.
	if _, ok := buf.AppendStdoutValidated([]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"ok":true}}`)); !ok {
		t.Fatalf("expected valid JSON-RPC frame accepted")
	}

	rep := buf.ReplaySince(0)
	if len(rep.Frames) != 2 {
		t.Fatalf("expected only 2 valid frames in buffer, got %d", len(rep.Frames))
	}
	if _, err := json.Marshal(rep); err != nil {
		t.Fatalf("json.Marshal(ReplaySince(0)) failed (buffer poisoned): %v", err)
	}
}
