package runtime

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type fakeResidentDriver struct {
	*fakeDriver
	procMu        sync.Mutex
	procs         map[string]*fakeResidentProc
	evictedKeys   []string
	reopenPerms   []string
	evictHook     func(procKey string)
	sendOnEvicted int
}

type fakeResidentProc struct {
	info             ResidentProcessInfo
	autoApproveTools bool
}

func newFakeResidentDriver(agentType string) *fakeResidentDriver {
	return &fakeResidentDriver{
		fakeDriver: newFakeDriver(agentType),
		procs:      make(map[string]*fakeResidentProc),
	}
}

func (d *fakeResidentDriver) OpenSession(ctx context.Context, req OpenSessionRequest) (*ActiveSessionSnapshot, error) {
	d.procMu.Lock()
	if req.Patch.PermissionMode != nil {
		d.reopenPerms = append(d.reopenPerms, *req.Patch.PermissionMode)
	}
	d.procMu.Unlock()
	snap, err := d.fakeDriver.OpenSession(ctx, req)
	if err == nil && snap != nil {
		d.procMu.Lock()
		procKey := "proc-" + snap.SessionID
		d.procs[procKey] = &fakeResidentProc{
			info: ResidentProcessInfo{
				AgentType:  d.agent,
				ProcKey:    procKey,
				SessionIDs: []string{snap.SessionID},
				LastUsedAt: time.Now(),
			},
		}
		d.procMu.Unlock()
	}
	return snap, err
}

func (d *fakeResidentDriver) SendPrompt(ctx context.Context, sessionID string, input PromptInput, patch *ConfigPatch, policy config.CLIPolicy) error {
	d.procMu.Lock()
	found := false
	for _, p := range d.procs {
		for _, sid := range p.info.SessionIDs {
			if sid == sessionID {
				found = true
				break
			}
		}
		if found {
			break
		}
	}
	if !found {
		d.sendOnEvicted++
		d.procMu.Unlock()
		return fmt.Errorf("SendPrompt hit evicted process for session %s", sessionID)
	}
	d.procMu.Unlock()
	return d.fakeDriver.SendPrompt(ctx, sessionID, input, patch, policy)
}

func (d *fakeResidentDriver) ResidentProcesses() []ResidentProcessInfo {
	d.procMu.Lock()
	defer d.procMu.Unlock()
	out := make([]ResidentProcessInfo, 0, len(d.procs))
	for _, p := range d.procs {
		cp := p.info
		cp.SessionIDs = append([]string(nil), p.info.SessionIDs...)
		out = append(out, cp)
	}
	return out
}

func (d *fakeResidentDriver) EvictIdleProcessByKey(_ context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
	d.procMu.Lock()
	hook := d.evictHook
	d.procMu.Unlock()
	if hook != nil {
		hook(procKey)
	}

	expectedSet := make(map[string]struct{}, len(expectedSessionIDs))
	for _, sid := range expectedSessionIDs {
		expectedSet[sid] = struct{}{}
	}

	d.procMu.Lock()
	defer d.procMu.Unlock()
	p, ok := d.procs[procKey]
	if !ok || p.info.Busy || p.info.InUse > 0 {
		return false, nil
	}
	for _, sid := range p.info.SessionIDs {
		if _, expected := expectedSet[sid]; !expected {
			return false, nil
		}
	}
	evictedSIDs := append([]string(nil), p.info.SessionIDs...)
	p.autoApproveTools = false
	delete(d.procs, procKey)
	d.evictedKeys = append(d.evictedKeys, procKey)
	return true, evictedSIDs
}

func TestEvictLRUProcesses_ProtectsActiveAndEvictsOldestIdle(t *testing.T) {
	now := time.Unix(1700000000, 0)
	drv := newFakeResidentDriver("agy")
	cfg := &config.Config{
		MachineID:        "m-lru",
		MaxResidentProcs: 2,
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {
				DefaultPermission: "default",
				AllowFullAccess:   false, // Fail-closed: full-access must be rejected on cold resume
			},
		},
	}
	mgr := NewManager(cfg, nil, []Driver{drv}, ManagerCallbacks{})
	mgr.nowFunc = func() time.Time { return now }

	// Register 5 resident processes:
	// - proc-running: oldest timestamp, but status=running -> MUST NOT evict
	// - proc-waiting: old timestamp, status=waiting_input + pending -> MUST NOT evict
	// - proc-inuse: old timestamp, InUse=1 -> MUST NOT evict
	// - proc-idle-old: idle at t+10s -> MUST evict first
	// - proc-idle-new: idle at t+50s -> MUST evict second (to reach max=2? No: 3 protected + 2 idle = 5; evicting both idle leaves 3 protected)
	addProc := func(procKey, sid, status string, lastUsed time.Time, inUse int, pending bool, bgRunning bool) {
		drv.procMu.Lock()
		drv.procs[procKey] = &fakeResidentProc{
			info: ResidentProcessInfo{
				AgentType:  "agy",
				ProcKey:    procKey,
				SessionIDs: []string{sid},
				LastUsedAt: lastUsed,
				InUse:      inUse,
			},
			autoApproveTools: true,
		}
		drv.procMu.Unlock()

		key := SessionKey{AgentType: "agy", SessionID: sid}
		ms := &managedSession{
			key:               key,
			projectPath:       "/proj",
			status:            status,
			backgroundRunning: bgRunning,
			pending:           make(map[string]protocol.PendingInteraction),
			resolving:         make(map[string]bool),
			lastActiveAt:      lastUsed,
		}
		if pending {
			ms.pending["int-1"] = protocol.PendingInteraction{InteractionID: "int-1"}
		}
		mgr.mu.Lock()
		mgr.sessions[key] = ms
		mgr.mu.Unlock()
	}

	addProc("proc-running", "s-run", "running", now.Add(1*time.Second), 0, false, false)
	addProc("proc-waiting", "s-wait", "waiting_input", now.Add(2*time.Second), 0, true, false)
	addProc("proc-inuse", "s-inuse", "idle", now.Add(3*time.Second), 1, false, false)
	addProc("proc-bg", "s-bg", "idle", now.Add(4*time.Second), 0, false, true)
	addProc("proc-idle-old", "s-idle-1", "idle", now.Add(10*time.Second), 0, false, false)
	addProc("proc-idle-new", "s-idle-2", "idle", now.Add(50*time.Second), 0, false, false)

	// While an opening handshake is in progress for "agy", NOTHING for "agy" may be evicted.
	mgr.mu.Lock()
	mgr.opening[SessionKey{AgentType: "agy", SessionID: "s-opening"}] = make(chan struct{})
	mgr.mu.Unlock()
	if got := mgr.EvictLRUProcesses(context.Background()); got != 0 {
		t.Fatalf("expected 0 evictions while agent has in-flight opening handshake, got %d", got)
	}
	mgr.mu.Lock()
	delete(mgr.opening, SessionKey{AgentType: "agy", SessionID: "s-opening"})
	mgr.mu.Unlock()

	// With MaxResidentProcs=5, only the oldest idle process (proc-idle-old) should be evicted.
	cfg.MaxResidentProcs = 5
	if got := mgr.EvictLRUProcesses(context.Background()); got != 1 {
		t.Fatalf("expected 1 LRU eviction (oldest idle), got %d", got)
	}
	drv.procMu.Lock()
	evicted := append([]string(nil), drv.evictedKeys...)
	drv.procMu.Unlock()
	if len(evicted) != 1 || evicted[0] != "proc-idle-old" {
		t.Fatalf("expected only proc-idle-old evicted, got %v", evicted)
	}
	// Evicted session must be purged from Manager.sessions so next interaction cold-resumes.
	if mgr.HasLiveSession("agy", "s-idle-1") {
		t.Fatalf("expected evicted idle session s-idle-1 purged from Manager.sessions")
	}

	// Lower MaxResidentProcs=2: only remaining idle (proc-idle-new) is evicted;
	// all 4 protected procs (running, waiting_input, inUse, backgroundRunning) MUST survive.
	cfg.MaxResidentProcs = 2
	if got := mgr.EvictLRUProcesses(context.Background()); got != 1 {
		t.Fatalf("expected 1 more eviction (proc-idle-new), got %d", got)
	}
	remaining := drv.ResidentProcesses()
	if len(remaining) != 4 {
		t.Fatalf("expected all 4 protected processes preserved, got %d: %+v", len(remaining), remaining)
	}

	// Cold-resuming evicted s-idle-1 with disallowed full-access must FAIL CLOSED
	// through the 4-tier permission matrix.
	full := "full-access"
	if rpcErr := mgr.SendPrompt(context.Background(), "agy", "s-idle-1", "/proj", PromptInput{Text: "resume"}, ConfigPatch{PermissionMode: &full}); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected fail-closed ERR_PATH_FORBIDDEN on cold resume with disallowed full-access, got %+v", rpcErr)
	}

	// Cold-resuming evicted s-idle-1 with allowed permission transparently succeeds.
	wsWrite := "workspace-write"
	if rpcErr := mgr.SendPrompt(context.Background(), "agy", "s-idle-1", "/proj", PromptInput{Text: "resume ok"}, ConfigPatch{PermissionMode: &wsWrite}); rpcErr != nil {
		t.Fatalf("expected transparent cold resume with allowed permission, got %+v", rpcErr)
	}
	if !mgr.HasLiveSession("agy", "s-idle-1") {
		t.Fatalf("expected s-idle-1 live again after transparent cold resume")
	}
}

func TestAppendBoundedBrokerEvent_CapsMemoryAndPreservesExited(t *testing.T) {
	var queues map[string]*procHoldQueue
	chunk := make([]byte, 512*1024) // 512 KiB per stdout event

	// Push 24 * 512 KiB = 12 MiB (> 8 MiB cap).
	for i := 1; i <= 24; i++ {
		appendBoundedBrokerEvent(&queues, "p1", queuedBrokerEvent{
			kind:   brokerEvStdout,
			procID: "p1",
			seq:    uint64(i),
			line:   chunk,
		})
	}
	q := queues["p1"]
	if q == nil {
		t.Fatalf("expected queue created")
	}
	if q.bytes > maxBrokerHoldQueueBytes {
		t.Fatalf("expected hold queue bytes <= %d, got %d", maxBrokerHoldQueueBytes, q.bytes)
	}
	if len(q.events) == 0 || q.events[len(q.events)-1].seq != 24 {
		t.Fatalf("expected newest stdout preserved, got len=%d", len(q.events))
	}

	// Even when full, brokerEvExited must ALWAYS be preserved.
	appendBoundedBrokerEvent(&queues, "p1", queuedBrokerEvent{
		kind:      brokerEvExited,
		procID:    "p1",
		agentType: "agy",
		exitErr:   "exit status 1",
	})
	last := q.events[len(q.events)-1]
	if last.kind != brokerEvExited || last.exitErr != "exit status 1" {
		t.Fatalf("expected brokerEvExited preserved at tail, got %+v", last)
	}

	// Subsequent stdout events must not evict brokerEvExited if it sits at head.
	var q2 map[string]*procHoldQueue
	appendBoundedBrokerEvent(&q2, "p2", queuedBrokerEvent{kind: brokerEvExited, procID: "p2"})
	for i := 0; i < maxBrokerHoldQueueEvents+10; i++ {
		appendBoundedBrokerEvent(&q2, "p2", queuedBrokerEvent{
			kind:   brokerEvStdout,
			procID: "p2",
			seq:    uint64(i + 1),
			line:   []byte(fmt.Sprintf("ev-%d", i)),
		})
	}
	if q2["p2"].events[0].kind != brokerEvExited {
		t.Fatalf("expected brokerEvExited never evicted from head")
	}
	if len(q2["p2"].events) > maxBrokerHoldQueueEvents {
		t.Fatalf("expected event count capped at %d, got %d", maxBrokerHoldQueueEvents, len(q2["p2"].events))
	}
}

func TestEvictLRUProcesses_AbortsOnUnexpectedBoundSessionAndRestoresStashed(t *testing.T) {
	now := time.Unix(1700000000, 0)
	drv := newFakeResidentDriver("agy")
	cfg := &config.Config{
		MachineID:        "m-lru-unexpected",
		MaxResidentProcs: 1,
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {DefaultPermission: "default", AllowFullAccess: false},
		},
	}
	mgr := NewManager(cfg, nil, []Driver{drv}, ManagerCallbacks{})
	mgr.nowFunc = func() time.Time { return now }

	// Two idle procs; while evicting proc-1, a new session "s-new" attaches to proc-1
	// right before EvictIdleProcessByKey checks d.mu.
	drv.procs["proc-1"] = &fakeResidentProc{
		info: ResidentProcessInfo{
			AgentType:  "agy",
			ProcKey:    "proc-1",
			SessionIDs: []string{"s-1"},
			LastUsedAt: now.Add(1 * time.Second),
		},
	}
	drv.procs["proc-2"] = &fakeResidentProc{
		info: ResidentProcessInfo{
			AgentType:  "agy",
			ProcKey:    "proc-2",
			SessionIDs: []string{"s-2"},
			LastUsedAt: now.Add(5 * time.Second),
		},
	}
	for _, sid := range []string{"s-1", "s-2"} {
		k := SessionKey{AgentType: "agy", SessionID: sid}
		mgr.sessions[k] = &managedSession{
			key:          k,
			projectPath:  "/proj",
			status:       "idle",
			pending:      make(map[string]protocol.PendingInteraction),
			resolving:    make(map[string]bool),
			lastActiveAt: now,
		}
	}

	drv.evictHook = func(procKey string) {
		if procKey == "proc-1" {
			drv.procMu.Lock()
			if p := drv.procs["proc-1"]; p != nil {
				p.info.SessionIDs = append(p.info.SessionIDs, "s-new")
			}
			drv.procMu.Unlock()
		}
	}

	// proc-1 eviction must abort because "s-new" is not in expectedSessionIDs,
	// restoring s-1 to Manager.sessions cleanly; proc-2 (still idle & matching) gets evicted instead.
	if got := mgr.EvictLRUProcesses(context.Background()); got != 1 {
		t.Fatalf("expected 1 eviction (proc-2 after proc-1 aborted), got %d", got)
	}
	if !mgr.HasLiveSession("agy", "s-1") {
		t.Fatalf("expected s-1 restored to Manager.sessions when proc-1 eviction aborted")
	}
	if mgr.HasLiveSession("agy", "s-2") {
		t.Fatalf("expected s-2 purged after proc-2 eviction")
	}
}

func TestEvictLRUProcesses_ConcurrentSendPromptAndOpenSessionNoRaceOrZombie(t *testing.T) {
	drv := newFakeResidentDriver("agy")
	cfg := &config.Config{
		MachineID:        "m-lru-race",
		MaxResidentProcs: 2,
		CLIPolicies: map[string]config.CLIPolicy{
			"agy": {DefaultPermission: "default", AllowFullAccess: false},
		},
	}
	mgr := NewManager(cfg, nil, []Driver{drv}, ManagerCallbacks{})

	// Seed 4 sessions.
	sessionIDs := []string{"s-race-1", "s-race-2", "s-race-3", "s-race-4"}
	for _, sid := range sessionIDs {
		if _, _, rpcErr := mgr.ensureOpenSession(context.Background(), "agy", sid, "/proj", ConfigPatch{}); rpcErr != nil {
			t.Fatalf("seed ensureOpenSession(%s): %+v", sid, rpcErr)
		}
	}

	// Inject a tiny delay inside EvictIdleProcessByKey to widen the TOCTOU window
	// while SendPrompt and EvictLRUProcesses hammer the same sessions concurrently.
	drv.evictHook = func(string) {
		time.Sleep(500 * time.Microsecond)
	}

	const iterations = 40
	var wg sync.WaitGroup
	errCh := make(chan error, iterations*len(sessionIDs))

	// Concurrent EvictLRUProcesses goroutines.
	stopEvict := make(chan struct{})
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stopEvict:
					return
				default:
					mgr.EvictLRUProcesses(context.Background())
				}
			}
		}()
	}

	// Concurrent SendPrompt + immediate turn completion goroutines per session.
	var sendWG sync.WaitGroup
	for _, sid := range sessionIDs {
		sid := sid
		sendWG.Add(1)
		go func() {
			defer sendWG.Done()
			key := SessionKey{AgentType: "agy", SessionID: sid}
			for i := 0; i < iterations; i++ {
				if rpcErr := mgr.SendPrompt(context.Background(), "agy", sid, "/proj", PromptInput{Text: fmt.Sprintf("msg-%d", i)}, ConfigPatch{}); rpcErr != nil {
					errCh <- fmt.Errorf("SendPrompt(%s, iter=%d): %s: %s", sid, i, rpcErr.Code, rpcErr.Message)
					return
				}
				drv.mu.Lock()
				cb := drv.cb
				drv.mu.Unlock()
				cb.OnTurnFinished(key, TurnOutcomeFromError(fmt.Sprintf("t-%d", i), nil))
			}
		}()
	}

	sendWG.Wait()
	close(stopEvict)
	wg.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatal(err)
	}

	drv.procMu.Lock()
	evictedHits := drv.sendOnEvicted
	liveDriverSessions := make(map[string]bool)
	for _, p := range drv.procs {
		for _, sid := range p.info.SessionIDs {
			liveDriverSessions[sid] = true
		}
	}
	drv.procMu.Unlock()

	if evictedHits != 0 {
		t.Fatalf("expected 0 SendPrompt calls hitting evicted processes, got %d", evictedHits)
	}

	// Verify ZERO zombie sessions in Manager.sessions pointing to evicted processes.
	mgr.mu.Lock()
	for k := range mgr.sessions {
		if !liveDriverSessions[k.SessionID] {
			mgr.mu.Unlock()
			t.Fatalf("zombie session %s remained in Manager.sessions after its driver process was evicted", k.SessionID)
		}
	}
	if len(mgr.opening) != 0 {
		mgr.mu.Unlock()
		t.Fatalf("expected 0 lingering barrier entries in m.opening, got %d", len(mgr.opening))
	}
	mgr.mu.Unlock()
}

func TestEvictLRUProcesses_ProtectedLeadPreferenceAndCap(t *testing.T) {
	now := time.Unix(1700000000, 0)
	drv := newFakeResidentDriver("agy")
	cfg := &config.Config{
		MachineID:        "m-lru-lead",
		EnabledCLIs:      []string{"agy"},
		MaxResidentProcs: 2,
	}
	mgr := NewManager(cfg, nil, []Driver{drv}, ManagerCallbacks{})
	defer mgr.Shutdown(context.Background())

	addIdleProc := func(procKey, sid string, lastUsed time.Time) {
		drv.procMu.Lock()
		drv.procs[procKey] = &fakeResidentProc{
			info: ResidentProcessInfo{
				AgentType:  "agy",
				ProcKey:    procKey,
				SessionIDs: []string{sid},
				LastUsedAt: lastUsed,
			},
			autoApproveTools: true,
		}
		drv.procMu.Unlock()

		key := SessionKey{AgentType: "agy", SessionID: sid}
		mgr.mu.Lock()
		mgr.sessions[key] = &managedSession{
			key:          key,
			projectPath:  "/proj",
			status:       "idle",
			pending:      make(map[string]protocol.PendingInteraction),
			resolving:    make(map[string]bool),
			lastActiveAt: lastUsed,
		}
		mgr.mu.Unlock()
	}

	// Register 4 idle procs:
	// - proc-lead-1: OLDEST timestamp (t+1s), protected active Room Lead
	// - proc-lead-2: t+2s, protected active Room Lead
	// - proc-member-a: t+10s, unprotected ordinary member
	// - proc-member-b: NEWEST timestamp (t+20s), unprotected ordinary member
	addIdleProc("proc-lead-1", "s-lead-1", now.Add(1*time.Second))
	addIdleProc("proc-lead-2", "s-lead-2", now.Add(2*time.Second))
	addIdleProc("proc-member-a", "s-mem-a", now.Add(10*time.Second))
	addIdleProc("proc-member-b", "s-mem-b", now.Add(20*time.Second))

	mgr.SetProtectedSessionLookup(func(agentType, sessionID string) bool {
		return agentType == "agy" && (sessionID == "s-lead-1" || sessionID == "s-lead-2")
	})

	// MaxResidentProcs=2: MUST evict both unprotected members (even though newer!),
	// preserving both active Room Lead processes!
	if evicted := mgr.EvictLRUProcesses(context.Background()); evicted != 2 {
		t.Fatalf("expected 2 evictions (both unprotected members), got %d", evicted)
	}
	drv.procMu.Lock()
	evicted := append([]string(nil), drv.evictedKeys...)
	drv.procMu.Unlock()
	if len(evicted) != 2 || evicted[0] != "proc-member-a" || evicted[1] != "proc-member-b" {
		t.Fatalf("expected unprotected members evicted in LRU order [proc-member-a proc-member-b], got %v", evicted)
	}
	if !mgr.HasLiveSession("agy", "s-lead-1") || !mgr.HasLiveSession("agy", "s-lead-2") {
		t.Fatalf("expected both protected Lead sessions to remain resident")
	}

	// Lower MaxResidentProcs=1 when ONLY protected Lead sessions remain:
	// MUST still respect maxProcs to prevent OOM, evicting the oldest protected Lead (proc-lead-1).
	cfg.MaxResidentProcs = 1
	if evicted := mgr.EvictLRUProcesses(context.Background()); evicted != 1 {
		t.Fatalf("expected 1 eviction when all remaining procs are protected and exceed maxProcs, got %d", evicted)
	}
	if mgr.HasLiveSession("agy", "s-lead-1") || !mgr.HasLiveSession("agy", "s-lead-2") {
		t.Fatalf("expected oldest protected proc-lead-1 evicted and newer proc-lead-2 retained")
	}
}
