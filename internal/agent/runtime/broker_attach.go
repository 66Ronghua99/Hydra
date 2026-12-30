package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/version"
)

// AttachExisting dials already-running runtime brokers (both the human broker
// runtime-broker-v1.sock and the dedicated Bot broker runtime-broker-bot-v1.sock)
// WITHOUT spawning new ones, and attaches any live CLI processes and sessions into
// registered drivers and m.sessions without replaying buffered frames yet.
func (m *Manager) AttachExisting(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	humanErr := m.attachExistingPool(ctx, false)
	botErr := m.attachExistingPool(ctx, true)
	if humanErr != nil {
		return humanErr
	}
	return botErr
}

func (m *Manager) attachExistingPool(ctx context.Context, bot bool) error {
	pool := m.brokerPool(bot)
	pool.dialMu.Lock()
	defer pool.dialMu.Unlock()

	m.mu.Lock()
	stopping := m.stopping
	m.mu.Unlock()
	if stopping {
		return fmt.Errorf("runtime manager is stopping")
	}

	m.brokerMu.Lock()
	if !*pool.enabled || *pool.client != nil {
		m.brokerMu.Unlock()
		return nil
	}
	sockPath := m.poolSocketPathLocked(bot)
	gen := m.brokerGen.Add(1)
	*pool.clientGen = gen
	*pool.dialHolding = true
	*pool.holdingProcs = make(map[string]struct{})
	*pool.queuedByProc = make(map[string]*procHoldQueue)
	m.brokerMu.Unlock()

	client, welcome, err := broker.Dial(ctx, sockPath, m.brokerClientHandlersFor(bot, gen))
	if err != nil {
		m.brokerMu.Lock()
		if *pool.clientGen == gen {
			*pool.dialHolding = false
			*pool.holdingProcs = nil
			*pool.queuedByProc = nil
		}
		m.brokerMu.Unlock()
		if isBrokerUnavailableErr(err) {
			return nil
		}
		return err
	}

	m.mu.Lock()
	stopping = m.stopping
	m.mu.Unlock()
	ver := version.Current()
	if !stopping && broker.IsStaleWelcome(welcome, ver.Version, ver.Commit) && len(welcome.Procs) == 0 && len(welcome.ExitedTombstones) == 0 {
		m.brokerMu.Lock()
		genValid := *pool.clientGen == gen
		if genValid {
			*pool.clientGen = m.brokerGen.Add(1)
			*pool.dialHolding = false
			*pool.holdingProcs = nil
			*pool.queuedByProc = nil
		}
		m.brokerMu.Unlock()
		if !genValid {
			_ = client.Close()
			return nil
		}
		log.Printf("runtime: stopping idle stale %s during attach (pid=%d version=%q commit=%q)", pool.label, welcome.BrokerPID, welcome.BinaryVersion, welcome.BinaryCommit)
		stopAndCloseStaleBroker(ctx, client, sockPath)
		return nil
	}
	if broker.IsStaleWelcome(welcome, ver.Version, ver.Commit) {
		log.Printf("runtime: attached to older %s (pid=%d version=%q commit=%q) with %d live proc(s); will roll over once idle", pool.label, welcome.BrokerPID, welcome.BinaryVersion, welcome.BinaryCommit, len(welcome.Procs))
	}
	m.brokerMu.Lock()
	if stopping || *pool.clientGen != gen {
		if *pool.clientGen == gen {
			*pool.dialHolding = false
			*pool.holdingProcs = nil
			*pool.queuedByProc = nil
		}
		m.brokerMu.Unlock()
		_ = client.Close()
		return fmt.Errorf("%s disconnected during attach", pool.label)
	}
	*pool.attachingClient = client
	m.brokerMu.Unlock()

	attachProcs := m.retireIdleProcsWithChangedBinary(ctx, client, welcome)

	m.mu.Lock()
	drivers := make(map[string]Driver, len(m.drivers))
	for name, d := range m.drivers {
		drivers[name] = d
	}
	m.mu.Unlock()

	now := m.now()
	aborted := false
	var insertedSessions []*managedSession
	for agentType, d := range drivers {
		if aborted {
			break
		}
		m.mu.Lock()
		stopping = m.stopping
		m.mu.Unlock()
		m.brokerMu.Lock()
		genValid := *pool.clientGen == gen
		m.brokerMu.Unlock()
		if stopping || !genValid {
			aborted = true
			break
		}
		var reattached []ReattachedSession
		if bot {
			bba, ok := d.(BotBrokerAwareDriver)
			if !ok {
				continue
			}
			reattached = bba.AttachFromBotBroker(client, attachProcs, welcome.ExitedTombstones)
		} else {
			bad, ok := d.(BrokerAttachableDriver)
			if !ok {
				continue
			}
			reattached = bad.AttachFromBroker(client, attachProcs, welcome.ExitedTombstones)
		}
		policy := m.policyFor(agentType)
		for _, rs := range reattached {
			sid := strings.TrimSpace(rs.SessionID)
			if sid == "" {
				continue
			}
			m.brokerMu.Lock()
			genValid = *pool.clientGen == gen
			m.brokerMu.Unlock()
			if !genValid {
				aborted = true
				break
			}
			key := SessionKey{AgentType: agentType, SessionID: sid}
			cfg := m.normalizeSessionConfig(agentType, rs.Config, policy)
			cfg.RuntimeActive = true
			status := "idle"
			var act *protocol.LiveActivity
			if rs.Running {
				status = "running"
				act = &protocol.LiveActivity{
					Phase:     "thinking",
					Label:     "Continuing...",
					UpdatedAt: now.Unix(),
				}
			}
			var activeTurn *activeTurnState
			var liveRev uint64
			if rs.ActiveTurn != nil {
				activeTurn = restoreActiveTurnState(rs.ActiveTurn)
				liveRev = rs.ActiveTurn.LiveRevision
				if activeTurn.turnID == "" && rs.TurnID != "" {
					activeTurn.turnID = rs.TurnID
				}
				if activeTurn.turnBaseSeq == 0 {
					baseSeq, _ := m.lookupSessionSeqWatermark(key)
					activeTurn.turnBaseSeq = baseSeq
				}
			} else if rs.Running || rs.TurnID != "" {
				baseSeq, _ := m.lookupSessionSeqWatermark(key)
				activeTurn = newActiveTurnState(rs.TurnID, baseSeq)
			}
			ms := &managedSession{
				key:             key,
				projectPath:     rs.ProjectPath,
				appDataDir:      rs.AppDataDir,
				useBotBroker:    rs.UseBotBroker,
				config:          cfg,
				commands:        cloneSlashCommands(rs.Commands),
				status:          status,
				hasExecutedTurn: rs.Running,
				activity:        act,
				liveRevision:    liveRev,
				activeTurn:      activeTurn,
				pending:         make(map[string]protocol.PendingInteraction),
				resolving:       make(map[string]bool),
				lastActiveAt:    now,
			}
			m.mu.Lock()
			if m.stopping {
				m.mu.Unlock()
				aborted = true
				break
			}
			m.sessions[key] = ms
			insertedSessions = append(insertedSessions, ms)
			m.mu.Unlock()
		}
	}

	m.mu.Lock()
	stopping = m.stopping
	m.mu.Unlock()
	m.brokerMu.Lock()
	*pool.attachingClient = nil
	if aborted || stopping || *pool.clientGen != gen {
		if *pool.clientGen == gen {
			*pool.dialHolding = false
			*pool.holdingProcs = nil
			*pool.queuedByProc = nil
		}
		var orphanConns []brokerProcConn
		for procID, conn := range *pool.conns {
			if conn != nil && conn.BrokerClient() == client {
				orphanConns = append(orphanConns, conn)
				delete(*pool.conns, procID)
			}
		}
		m.brokerMu.Unlock()

		m.mu.Lock()
		stopping = stopping || m.stopping
		for _, ms := range insertedSessions {
			if cur, ok := m.sessions[ms.key]; ok && cur == ms {
				cur.stopTimersLocked()
				delete(m.sessions, ms.key)
			}
		}
		m.mu.Unlock()

		if stopping {
			for _, conn := range orphanConns {
				conn.Detach()
			}
		} else {
			disconnectErr := fmt.Errorf("%s disconnected during attach", pool.label)
			for _, conn := range orphanConns {
				conn.TriggerRemoteExit(disconnectErr)
			}
		}
		_ = client.Close()
		return fmt.Errorf("%s disconnected during attach", pool.label)
	}
	for _, p := range attachProcs {
		if (*pool.conns)[p.ProcID] != nil {
			(*pool.holdingProcs)[p.ProcID] = struct{}{}
		}
	}
	for procID := range *pool.queuedByProc {
		if _, held := (*pool.holdingProcs)[procID]; !held {
			delete(*pool.queuedByProc, procID)
		}
	}
	*pool.dialHolding = false
	*pool.client = client
	m.brokerMu.Unlock()
	return nil
}

// retireIdleProcsWithChangedBinary retires any completely idle, zero-session
// broker process whose running executable differs from the binary currently
// resolved under the restarted agent-server's PATH/config, while leaving every
// process that holds live sessions (and every process whose binary matches)
// completely untouched.
func (m *Manager) retireIdleProcsWithChangedBinary(ctx context.Context, client *broker.Client, welcome *broker.WelcomePayload) []broker.ProcSnapshot {
	if welcome == nil || len(welcome.Procs) == 0 {
		return nil
	}
	if client == nil || !welcome.HasCapability(broker.CapabilitySyncSpawnEnv) {
		return welcome.Procs
	}
	curEnv := os.Environ()
	kept := make([]broker.ProcSnapshot, 0, len(welcome.Procs))
	for _, p := range welcome.Procs {
		if len(p.Sessions) > 0 || !filepath.IsAbs(p.Binary) {
			kept = append(kept, p)
			continue
		}
		policy := m.policyFor(p.AgentType)
		resolvedBin, err := broker.ResolveBinaryInEnv(p.AgentType, policy.BinaryPath, curEnv)
		if err != nil || !filepath.IsAbs(resolvedBin) || canonicalExecPath(resolvedBin) == canonicalExecPath(p.Binary) {
			kept = append(kept, p)
			continue
		}
		killCtx, cancel := context.WithTimeout(ctx, staleBrokerKillTimeout)
		killErr := client.KillProc(killCtx, p.ProcID)
		cancel()
		if killErr != nil {
			log.Printf("runtime: failed to retire idle %s proc %s (old=%q new=%q): %v", p.AgentType, p.ProcID, p.Binary, resolvedBin, killErr)
			kept = append(kept, p)
			continue
		}
		log.Printf("runtime: retired idle zero-session %s proc %s after binary change (%q -> %q)", p.AgentType, p.ProcID, p.Binary, resolvedBin)
	}
	return kept
}

func canonicalExecPath(p string) string {
	clean := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && resolved != "" {
		return filepath.Clean(resolved)
	}
	return clean
}

// ReplayBuffered replays buffered stdout frames, pending server requests, and tombstones
// from the broker after TaskHub and UI listeners are registered, drains any live events
// queued during attach, and notifies OnSessionUpdated for reattached sessions.
func (m *Manager) ReplayBuffered(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	m.brokerMu.Lock()
	client := m.brokerClient
	heldProcs := make([]string, 0, len(m.brokerHoldingProcs))
	for procID := range m.brokerHoldingProcs {
		heldProcs = append(heldProcs, procID)
	}
	botClient := m.botBroker.client
	botHeldProcs := make([]string, 0, len(m.botBroker.holdingProcs))
	for procID := range m.botBroker.holdingProcs {
		botHeldProcs = append(botHeldProcs, procID)
	}
	m.brokerMu.Unlock()

	if client != nil || botClient != nil {
		m.mu.Lock()
		drivers := make([]Driver, 0, len(m.drivers))
		for _, d := range m.drivers {
			drivers = append(drivers, d)
		}
		m.mu.Unlock()

		for _, d := range drivers {
			if m.isStopping() {
				return
			}
			if bad, ok := d.(BrokerAttachableDriver); ok {
				if client != nil {
					_ = bad.ReplayFromBroker(ctx, client)
				}
				if botClient != nil {
					_ = bad.ReplayFromBroker(ctx, botClient)
				}
			}
		}
	}

	if !m.drainHeldBrokerEvents(false, heldProcs) {
		return
	}
	if !m.drainHeldBrokerEvents(true, botHeldProcs) {
		return
	}

	if !m.isStopping() && m.callbacks.OnSessionUpdated != nil {
		m.mu.Lock()
		keys := make([]SessionKey, 0, len(m.sessions))
		for k := range m.sessions {
			keys = append(keys, k)
		}
		m.mu.Unlock()
		for _, k := range keys {
			m.callbacks.OnSessionUpdated(ctx, k.AgentType, k.SessionID)
		}
	}
}

func (m *Manager) drainHeldBrokerEvents(bot bool, heldProcs []string) bool {
	pool := m.brokerPool(bot)
	for _, procID := range heldProcs {
		if m.isStopping() {
			return false
		}
		for {
			if m.isStopping() {
				return false
			}
			m.brokerMu.Lock()
			q := (*pool.queuedByProc)[procID]
			var queued []queuedBrokerEvent
			if q != nil {
				queued = q.events
			}
			if len(queued) == 0 {
				delete(*pool.queuedByProc, procID)
				delete(*pool.holdingProcs, procID)
				m.brokerMu.Unlock()
				break
			}
			delete(*pool.queuedByProc, procID)
			m.brokerMu.Unlock()

			for _, ev := range queued {
				if m.isStopping() {
					return false
				}
				m.dispatchQueuedBrokerEvent(ev, bot)
			}
		}
	}
	return true
}

func (m *Manager) dispatchQueuedBrokerEvent(ev queuedBrokerEvent, botBroker bool) {
	pool := m.brokerPool(botBroker)
	m.brokerMu.Lock()
	if m.brokerStopping {
		m.brokerMu.Unlock()
		return
	}
	conn := (*pool.conns)[ev.procID]
	if ev.kind == brokerEvExited {
		if conn != nil {
			if matcher, ok := conn.(brokerInstanceMatcher); ok && !matcher.MatchesExitInstance(ev.instanceID) {
				m.brokerMu.Unlock()
				return
			}
		}
		delete(*pool.conns, ev.procID)
	}
	trackDispatch := conn != nil && ev.kind == brokerEvStdout
	if trackDispatch {
		m.brokerDispatchWG.Add(1)
	}
	m.brokerMu.Unlock()
	if trackDispatch {
		defer m.brokerDispatchWG.Done()
	}
	if conn == nil {
		return
	}
	switch ev.kind {
	case brokerEvStdout:
		if !m.isStopping() && conn.InjectIncomingLineWithSeqWaitReady(ev.seq, ev.line) {
			if !m.isStopping() {
				if bc := conn.BrokerClient(); bc != nil {
					bc.RecordAck(ev.procID, ev.seq)
				}
			}
		}
	case brokerEvStderr:
		conn.AppendStderrLine(ev.stderrLine)
	case brokerEvExited:
		var err error = io.EOF
		if msg := strings.TrimSpace(ev.exitErr); msg != "" {
			err = errors.New(msg)
		}
		conn.TriggerRemoteExit(err)
	}
}

func buildActiveTurnSnapshotLocked(ms *managedSession) *ActiveTurnSnapshot {
	if ms == nil || ms.activeTurn == nil {
		return nil
	}
	snap := ms.activeTurn.snapshot()
	if snap == nil {
		return nil
	}
	snap.LiveRevision = ms.liveRevision
	return snap
}

func (m *Manager) currentDispatchBrokerSeq(key SessionKey) uint64 {
	m.mu.Lock()
	d := m.drivers[key.AgentType]
	m.mu.Unlock()
	if syncer, ok := d.(ActiveTurnSnapshotSyncer); ok {
		return syncer.CurrentDispatchBrokerSeq(key.SessionID)
	}
	return 0
}

func (m *Manager) syncSessionActiveTurnSnapshot(key SessionKey, snap *ActiveTurnSnapshot) {
	if snap == nil {
		return
	}
	m.mu.Lock()
	d := m.drivers[key.AgentType]
	m.mu.Unlock()
	if syncer, ok := d.(ActiveTurnSnapshotSyncer); ok {
		syncer.SyncActiveTurnSnapshot(key.SessionID, snap)
	}
}

func (m *Manager) syncActiveTurnSnapshotsForDetach() {
	m.brokerMu.Lock()
	humanClient := m.brokerClient
	botClient := m.botBroker.client
	humanConns := make(map[string]brokerProcConn, len(m.brokerConns))
	for k, c := range m.brokerConns {
		humanConns[k] = c
	}
	botConns := make(map[string]brokerProcConn, len(m.botBroker.conns))
	for k, c := range m.botBroker.conns {
		botConns[k] = c
	}
	m.brokerMu.Unlock()

	if humanClient == nil && botClient == nil {
		return
	}

	refreshDropped := func(client *broker.Client, conns map[string]brokerProcConn) {
		if client == nil || len(conns) == 0 {
			return
		}
		statusCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		st, err := client.Status(statusCtx)
		cancel()
		if err != nil || st == nil {
			return
		}
		for _, p := range st.Procs {
			if c := conns[p.ProcID]; c != nil {
				c.SetLastDroppedFrames(p.DroppedFrames)
			}
		}
	}
	refreshDropped(humanClient, humanConns)
	refreshDropped(botClient, botConns)

	type pendingSync struct {
		key          SessionKey
		snap         *ActiveTurnSnapshot
		useBotBroker bool
	}
	m.mu.Lock()
	var items []pendingSync
	for key, ms := range m.sessions {
		if ms == nil || ms.activeTurn == nil {
			continue
		}
		if snap := buildActiveTurnSnapshotLocked(ms); snap != nil {
			items = append(items, pendingSync{
				key:          key,
				snap:         snap,
				useBotBroker: ms.useBotBroker,
			})
		}
	}
	drivers := make(map[string]Driver, len(m.drivers))
	for k, d := range m.drivers {
		drivers[k] = d
	}
	m.mu.Unlock()

	if len(items) == 0 {
		return
	}

	syncedHuman := false
	syncedBot := false
	for _, it := range items {
		if syncer, ok := drivers[it.key.AgentType].(ActiveTurnSnapshotSyncer); ok {
			if ackedSeq := syncer.CurrentBrokerSeq(it.key.SessionID); ackedSeq > it.snap.LastAckedBrokerSeq {
				it.snap.LastAckedBrokerSeq = ackedSeq
			}
			syncer.SyncActiveTurnSnapshot(it.key.SessionID, it.snap)
			if it.useBotBroker {
				syncedBot = true
			} else {
				syncedHuman = true
			}
		}
	}

	// Barrier: issue a lightweight synchronous broker.Status round-trip after one-way
	// UpsertSession writes so the broker has strictly applied all active-turn snapshots
	// before client.Close() and before any subsequent AttachExisting dials the broker.
	barrier := func(client *broker.Client) {
		if client == nil {
			return
		}
		bCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		_, _ = client.Status(bCtx)
		cancel()
	}
	if syncedHuman {
		barrier(humanClient)
	}
	if syncedBot {
		barrier(botClient)
	}
}
