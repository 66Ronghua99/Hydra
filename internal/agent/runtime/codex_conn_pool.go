package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *CodexDriver) connForMetaLocked(meta *codexThreadMeta) *jsonrpcConn {
	if meta != nil && meta.conn != nil {
		return meta.conn
	}
	if meta != nil && meta.botBroker {
		return d.botConn
	}
	return d.conn
}

func (d *CodexDriver) countThreadsForConnLocked(conn *jsonrpcConn) int {
	if conn == nil {
		return 0
	}
	n := 0
	for _, m := range d.threads {
		if m != nil && d.connForMetaLocked(m) == conn {
			n++
		}
	}
	return n
}

func (d *CodexDriver) ensureConn(ctx context.Context, policy config.CLIPolicy) (*jsonrpcConn, error) {
	return d.ensureConnFor(ctx, policy, false)
}

func (d *CodexDriver) ensureConnFor(ctx context.Context, policy config.CLIPolicy, useBotBroker bool) (*jsonrpcConn, error) {
	conn, release, err := d.acquireConnFor(ctx, policy, useBotBroker)
	if err != nil {
		return nil, err
	}
	release()
	return conn, nil
}

func (d *CodexDriver) acquireConn(ctx context.Context, policy config.CLIPolicy) (*jsonrpcConn, func(), error) {
	return d.acquireConnFor(ctx, policy, false)
}

func (d *CodexDriver) makeReleaseConnFn(useBotBroker bool, conn *jsonrpcConn) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			if conn == nil {
				return
			}
			d.mu.Lock()
			if useBotBroker {
				if d.botConn == conn {
					if d.botConnInUse > 0 {
						d.botConnInUse--
					}
					d.botLastUsedAt = time.Now()
				}
			} else {
				if d.conn == conn {
					if d.connInUse > 0 {
						d.connInUse--
					}
					d.lastUsedAt = time.Now()
				}
			}
			d.mu.Unlock()
		})
	}
}

func (d *CodexDriver) acquireConnForThread(ctx context.Context, sessionID string, policy config.CLIPolicy) (*jsonrpcConn, func(), error) {
	d.mu.Lock()
	meta := d.threads[sessionID]
	useBot := meta != nil && meta.botBroker
	if meta != nil && meta.conn != nil {
		select {
		case <-meta.conn.Done():
		default:
			c := meta.conn
			if useBot {
				if d.botConn == c {
					d.botConnInUse++
					d.botLastUsedAt = time.Now()
					d.mu.Unlock()
					return c, d.makeReleaseConnFn(true, c), nil
				}
				d.botLastUsedAt = time.Now()
			} else {
				if d.conn == c {
					d.connInUse++
					d.lastUsedAt = time.Now()
					d.mu.Unlock()
					return c, d.makeReleaseConnFn(false, c), nil
				}
				d.lastUsedAt = time.Now()
			}
			d.mu.Unlock()
			return c, func() {}, nil
		}
	}
	d.mu.Unlock()
	return d.acquireConnFor(ctx, policy, useBot)
}

func (d *CodexDriver) slotConnLocked(useBotBroker bool) *jsonrpcConn {
	if useBotBroker {
		return d.botConn
	}
	return d.conn
}

func (d *CodexDriver) setSlotConnLocked(useBotBroker bool, conn *jsonrpcConn, now time.Time) {
	if useBotBroker {
		if d.botConn != conn {
			d.botConnInUse = 0
		}
		d.botConn = conn
		if !now.IsZero() {
			d.botLastUsedAt = now
		}
	} else {
		if d.conn != conn {
			d.connInUse = 0
		}
		d.conn = conn
		if !now.IsZero() {
			d.lastUsedAt = now
		}
	}
}

func (d *CodexDriver) incSlotInUseLocked(useBotBroker bool) {
	if useBotBroker {
		d.botConnInUse++
	} else {
		d.connInUse++
	}
}

func (d *CodexDriver) acquireConnFor(ctx context.Context, policy config.CLIPolicy, useBotBroker bool) (*jsonrpcConn, func(), error) {
	bin := d.resolveBinary(policy)
	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return nil, nil, fmt.Errorf("codex driver detached")
	}
	if d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil, nil, d.baseCtx.Err()
	}
	if existing := d.slotConnLocked(useBotBroker); existing != nil {
		select {
		case <-existing.Done():
			d.setSlotConnLocked(useBotBroker, nil, time.Time{})
		default:
			d.setSlotConnLocked(useBotBroker, existing, time.Now())
			d.incSlotInUseLocked(useBotBroker)
			d.mu.Unlock()
			return existing, d.makeReleaseConnFn(useBotBroker, existing), nil
		}
	}
	d.mu.Unlock()

	d.connStartMu.Lock()
	defer d.connStartMu.Unlock()

	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return nil, nil, fmt.Errorf("codex driver detached")
	}
	if d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil, nil, d.baseCtx.Err()
	}
	if existing := d.slotConnLocked(useBotBroker); existing != nil {
		select {
		case <-existing.Done():
			d.setSlotConnLocked(useBotBroker, nil, time.Time{})
		default:
			d.setSlotConnLocked(useBotBroker, existing, time.Now())
			d.incSlotInUseLocked(useBotBroker)
			d.mu.Unlock()
			return existing, d.makeReleaseConnFn(useBotBroker, existing), nil
		}
	}
	var ensureFn func(ctx context.Context) (*broker.Client, error)
	var registerFn func(procID string, conn brokerProcConn)
	var unregisterFn func(procID string, conn brokerProcConn)
	if useBotBroker {
		if d.brokerBotEnsureFn != nil {
			ensureFn = d.brokerBotEnsureFn
			registerFn = d.brokerBotRegisterFn
			unregisterFn = d.brokerBotUnregisterFn
		} else if d.brokerEnsureFn != nil {
			d.mu.Unlock()
			return nil, nil, fmt.Errorf("codex bot runtime broker is not configured")
		}
	} else {
		ensureFn = d.brokerEnsureFn
		registerFn = d.brokerRegisterFn
		unregisterFn = d.brokerUnregisterFn
	}
	d.mu.Unlock()

	handlers := rpcHandlers{
		OnRequest:      d.handleServerRequest,
		OnNotification: d.handleNotification,
		OnStderrLine: func(line string) {
			d.handleStderrLine(useBotBroker, line)
		},
		OnExit: d.handleConnExit,
	}

	var conn *jsonrpcConn
	if ensureFn != nil {
		client, err := ensureFn(ctx)
		if err != nil {
			return nil, nil, err
		}
		procID := broker.ProcID("codex", "")
		snap, err := client.EnsureProc(ctx, broker.EnsureProcRequest{
			ProcID:       procID,
			AgentType:    "codex",
			EnvOverrides: d.spawnEnv(),
		})
		if err != nil {
			return nil, nil, fmt.Errorf("codex broker ensure proc: %w", err)
		}
		conn = newBrokerJSONRPCConn(d.baseCtx, client, snap.ProcID, snap.StderrTail, snap.NextRPCIDFloor, handlers)
		conn.brokerBot = useBotBroker
		if registerFn != nil {
			registerFn(snap.ProcID, conn)
		}
		if len(bytes.TrimSpace(snap.InitResult)) == 0 {
			initCtx, cancel := context.WithTimeout(ctx, d.opts.InitTimeout)
			defer cancel()
			initParams := map[string]any{
				"clientInfo":   map[string]any{"name": "hydra", "version": "0.2.0"},
				"capabilities": map[string]any{"experimentalApi": true},
			}
			var initRes json.RawMessage
			if err := conn.Call(initCtx, "initialize", initParams, &initRes); err != nil {
				if unregisterFn != nil {
					unregisterFn(snap.ProcID, conn)
				}
				_ = conn.Close(context.Background())
				return nil, nil, fmt.Errorf("codex app-server initialize: %w", err)
			}
			_ = conn.Notify("initialized", map[string]any{})
			if len(bytes.TrimSpace(initRes)) == 0 {
				initRes = json.RawMessage("{}")
			}
			_ = client.SetInitResult(snap.ProcID, initRes)
		}
	} else {
		var err error
		conn, err = startJSONRPCProcessForAgent(d.baseCtx, "codex", bin, d.opts.Args, "", d.spawnEnv(), handlers)
		if err != nil {
			return nil, nil, err
		}

		initCtx, cancel := context.WithTimeout(ctx, d.opts.InitTimeout)
		defer cancel()
		initParams := map[string]any{
			"clientInfo":   map[string]any{"name": "hydra", "version": "0.2.0"},
			"capabilities": map[string]any{"experimentalApi": true},
		}
		var initRes json.RawMessage
		if err := conn.Call(initCtx, "initialize", initParams, &initRes); err != nil {
			_ = conn.Close(context.Background())
			return nil, nil, fmt.Errorf("codex app-server initialize: %w", err)
		}
		_ = conn.Notify("initialized", map[string]any{})
	}

	if conn.isDone() {
		return nil, nil, fmt.Errorf("codex broker connection closed during attach")
	}
	d.mu.Lock()
	if d.detached || d.baseCtx.Err() != nil {
		det := d.detached
		err := d.baseCtx.Err()
		if err == nil {
			err = fmt.Errorf("codex driver detached")
		}
		d.mu.Unlock()
		if unregisterFn != nil && conn.IsBrokerBacked() {
			unregisterFn(conn.BrokerProcID(), conn)
		}
		if det && conn.IsBrokerBacked() {
			conn.Detach()
		} else {
			closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = conn.Close(closeCtx)
			cancel()
		}
		return nil, nil, err
	}
	d.setSlotConnLocked(useBotBroker, conn, time.Now())
	d.incSlotInUseLocked(useBotBroker)
	d.mu.Unlock()
	return conn, d.makeReleaseConnFn(useBotBroker, conn), nil
}

func (d *CodexDriver) handleConnExit(exited *jsonrpcConn, err error) {
	d.mu.Lock()
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	matchedHuman := false
	matchedBot := false
	if d.conn == exited {
		d.conn = nil
		d.connInUse = 0
		matchedHuman = true
	}
	if d.botConn == exited {
		d.botConn = nil
		d.botConnInUse = 0
		matchedBot = true
	}
	var tids []string
	exitedSet := make(map[string]struct{})
	for tid, meta := range d.threads {
		if meta == nil {
			continue
		}
		slotMatched := (meta.botBroker && matchedBot) || (!meta.botBroker && matchedHuman)
		if meta.conn == exited || (meta.conn == nil && slotMatched) {
			tids = append(tids, tid)
			exitedSet[tid] = struct{}{}
			delete(d.threads, tid)
		}
	}
	for id, pr := range d.pending {
		if _, affected := exitedSet[pr.threadID]; affected {
			close(pr.ch)
			delete(d.pending, id)
		}
	}
	cb := d.cb
	d.mu.Unlock()

	unregisterBrokerProcConn(exited, humanUnreg, botUnreg)

	if cb.OnProcessExited != nil && len(tids) > 0 {
		cb.OnProcessExited("codex", tids, err)
	}
}

func (d *CodexDriver) handleStderrLine(botBroker bool, line string) {
	label, ok := classifyACPRetryStderr(line)
	if !ok {
		return
	}
	now := time.Now()
	d.mu.Lock()
	cb := d.cb
	if cb.OnActivity == nil {
		d.mu.Unlock()
		return
	}
	var active []*codexThreadMeta
	for _, meta := range d.threads {
		if meta != nil && meta.botBroker == botBroker && (meta.turnActive || meta.activeTurnID != "") && !meta.pendingCancel {
			active = append(active, meta)
		}
	}
	var targets []string
	switch len(active) {
	case 0:
		d.mu.Unlock()
		return
	case 1:
		meta := active[0]
		elapsed := now.Sub(meta.lastRetryEmit)
		if elapsed >= acpStderrRetryMinInterval || (meta.lastRetryLabel != label && elapsed >= acpStderrRetryLabelChange) {
			meta.lastRetryEmit = now
			meta.lastRetryLabel = label
			targets = append(targets, meta.threadID)
		}
	default:
		for _, meta := range active {
			if strings.Contains(line, meta.threadID) || (meta.activeTurnID != "" && strings.Contains(line, meta.activeTurnID)) {
				elapsed := now.Sub(meta.lastRetryEmit)
				if elapsed >= acpStderrRetryMinInterval || (meta.lastRetryLabel != label && elapsed >= acpStderrRetryLabelChange) {
					meta.lastRetryEmit = now
					meta.lastRetryLabel = label
					targets = append(targets, meta.threadID)
				}
			}
		}
	}
	d.mu.Unlock()

	for _, tid := range targets {
		cb.OnActivity(SessionKey{AgentType: "codex", SessionID: tid}, protocol.LiveActivity{
			Phase: "retrying",
			Label: label,
		})
	}
}

func (d *CodexDriver) EvictIdleProcess(ctx context.Context, idleTTL time.Duration) {
	var toClose []*jsonrpcConn
	now := time.Now()
	d.mu.Lock()
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	if d.conn != nil && d.connInUse == 0 && d.countThreadsForConnLocked(d.conn) == 0 && now.Sub(d.lastUsedAt) >= idleTTL {
		toClose = append(toClose, d.conn)
		d.conn = nil
		d.connInUse = 0
	}
	if d.botConn != nil && d.botConnInUse == 0 && d.countThreadsForConnLocked(d.botConn) == 0 && now.Sub(d.botLastUsedAt) >= idleTTL {
		toClose = append(toClose, d.botConn)
		d.botConn = nil
		d.botConnInUse = 0
	}
	d.mu.Unlock()
	for _, conn := range toClose {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		_ = conn.Close(ctx)
	}
}

// ResidentProcesses returns snapshots of live human/bot Codex app-server processes.
func (d *CodexDriver) ResidentProcesses() []ResidentProcessInfo {
	d.mu.Lock()
	defer d.mu.Unlock()

	var out []ResidentProcessInfo
	addConn := func(procKey string, conn *jsonrpcConn, inUse int, lastUsed time.Time, botBroker bool) {
		if conn == nil {
			return
		}
		select {
		case <-conn.Done():
			return
		default:
		}
		busy := inUse > 0
		var tids []string
		for tid, meta := range d.threads {
			if meta == nil || meta.conn != conn {
				continue
			}
			tids = append(tids, tid)
			if meta.turnActive || meta.activeTurnID != "" || meta.pendingCancel {
				busy = true
			}
		}
		if !busy {
			for _, pr := range d.pending {
				if pr == nil {
					continue
				}
				if pr.threadID == "" {
					busy = true
					break
				}
				if meta, ok := d.threads[pr.threadID]; ok && meta != nil && meta.conn == conn {
					busy = true
					break
				}
			}
		}
		out = append(out, ResidentProcessInfo{
			ProcKey:    procKey,
			AgentType:  "codex",
			BotBroker:  botBroker,
			LastUsedAt: lastUsed,
			InUse:      inUse,
			Busy:       busy,
			SessionIDs: tids,
		})
	}
	addConn("human:", d.conn, d.connInUse, d.lastUsedAt, false)
	addConn("bot:", d.botConn, d.botConnInUse, d.botLastUsedAt, true)
	return out
}

// EvictIdleProcessByKey evicts an idle human or bot Codex app-server process when it
// has zero in-flight RPCs, zero active turns, zero pending interactions, and no bound
// threads outside expectedSessionIDs.
func (d *CodexDriver) EvictIdleProcessByKey(ctx context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
	if ctx == nil {
		ctx = context.Background()
	}
	isBot := procKey == "bot:"
	if !isBot && procKey != "human:" {
		return false, nil
	}
	expectedSet := make(map[string]struct{}, len(expectedSessionIDs))
	for _, tid := range expectedSessionIDs {
		expectedSet[tid] = struct{}{}
	}

	d.mu.Lock()
	var conn *jsonrpcConn
	var inUse int
	if isBot {
		conn = d.botConn
		inUse = d.botConnInUse
	} else {
		conn = d.conn
		inUse = d.connInUse
	}
	if conn == nil || inUse > 0 {
		d.mu.Unlock()
		return false, nil
	}
	var threadIDs []string
	for tid, meta := range d.threads {
		if meta == nil || meta.conn != conn {
			continue
		}
		if _, expected := expectedSet[tid]; !expected {
			// A new thread attached to this process after Manager's snapshot; abort eviction.
			d.mu.Unlock()
			return false, nil
		}
		if meta.turnActive || meta.activeTurnID != "" || meta.pendingCancel {
			d.mu.Unlock()
			return false, nil
		}
		threadIDs = append(threadIDs, tid)
	}
	for _, pr := range d.pending {
		if pr == nil {
			continue
		}
		if pr.threadID == "" {
			d.mu.Unlock()
			return false, nil
		}
		if meta, exists := d.threads[pr.threadID]; exists && meta != nil && meta.conn == conn {
			d.mu.Unlock()
			return false, nil
		}
	}
	for _, tid := range threadIDs {
		if meta := d.threads[tid]; meta != nil {
			meta.autoApproveTools = false
			meta.toolApprovalMode = ToolApprovalNone
		}
		delete(d.threads, tid)
	}
	if isBot {
		d.botConn = nil
		d.botConnInUse = 0
	} else {
		d.conn = nil
		d.connInUse = 0
	}
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()

	if conn.IsBrokerBacked() {
		if bc := conn.BrokerClient(); bc != nil {
			for _, tid := range threadIDs {
				_ = bc.DeleteSession(conn.BrokerProcID(), tid)
			}
		}
	}
	unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
	_ = conn.Close(ctx)
	return true, threadIDs
}

func (d *CodexDriver) invalidateCatalogLocked() {
	d.catalog = nil
	d.catalogFetchedAt = time.Time{}
	d.skillCache = make(map[string]codexSkillCacheEntry)
}

func (d *CodexDriver) invalidateCatalogCache() {
	d.mu.Lock()
	d.invalidateCatalogLocked()
	d.mu.Unlock()
}

func (d *CodexDriver) countActiveThreadsLocked() int {
	activeThreads := make(map[string]struct{})
	for tid, meta := range d.threads {
		if meta != nil && (meta.turnActive || meta.activeTurnID != "") {
			activeThreads[tid] = struct{}{}
		}
	}
	for _, pr := range d.pending {
		if pr != nil {
			if pr.threadID != "" {
				activeThreads[pr.threadID] = struct{}{}
			} else {
				activeThreads["__pending__"] = struct{}{}
			}
		}
	}
	return len(activeThreads)
}

// RecycleIdle invalidates cached model catalogs/skills and, when no active turns,
// pending interactions, or in-flight RPCs exist, gracefully closes all idle
// Codex app-server connections so the next operation spawns a fresh CLI process.
func (d *CodexDriver) RecycleIdle(ctx context.Context) (bool, int) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !d.connStartMu.TryLock() {
		d.mu.Lock()
		d.invalidateCatalogLocked()
		activeCount := d.countActiveThreadsLocked()
		d.mu.Unlock()
		return false, activeCount
	}

	var toClose []*jsonrpcConn
	d.mu.Lock()
	d.invalidateCatalogLocked()
	if d.detached {
		d.mu.Unlock()
		d.connStartMu.Unlock()
		return false, 0
	}

	if activeCount := d.countActiveThreadsLocked(); activeCount > 0 {
		d.mu.Unlock()
		d.connStartMu.Unlock()
		return false, activeCount
	}
	if d.connInUse > 0 || d.botConnInUse > 0 {
		d.mu.Unlock()
		d.connStartMu.Unlock()
		return false, 0
	}

	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	if d.conn != nil {
		toClose = append(toClose, d.conn)
		d.conn = nil
		d.connInUse = 0
	}
	if d.botConn != nil {
		toClose = append(toClose, d.botConn)
		d.botConn = nil
		d.botConnInUse = 0
	}
	d.threads = make(map[string]*codexThreadMeta)
	d.mu.Unlock()
	d.connStartMu.Unlock()

	for _, conn := range toClose {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		_ = conn.Close(ctx)
	}
	return true, 0
}
