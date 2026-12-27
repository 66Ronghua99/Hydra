package runtime

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *CodexDriver) SetBrokerProvider(
	ensureFn func(ctx context.Context) (*broker.Client, error),
	registerConnFn func(procID string, conn brokerProcConn),
	unregisterConnFn func(procID string, conn brokerProcConn),
) {
	d.mu.Lock()
	d.brokerEnsureFn = ensureFn
	d.brokerRegisterFn = registerConnFn
	d.brokerUnregisterFn = unregisterConnFn
	d.mu.Unlock()
}

func (d *CodexDriver) SetBotBrokerProvider(
	ensureBotFn func(ctx context.Context) (*broker.Client, error),
	registerBotConnFn func(procID string, conn brokerProcConn),
	unregisterBotConnFn func(procID string, conn brokerProcConn),
) {
	d.mu.Lock()
	d.brokerBotEnsureFn = ensureBotFn
	d.brokerBotRegisterFn = registerBotConnFn
	d.brokerBotUnregisterFn = unregisterBotConnFn
	d.mu.Unlock()
}

func (d *CodexDriver) isDetached() bool {
	d.mu.Lock()
	det := d.detached
	d.mu.Unlock()
	return det
}

func (d *CodexDriver) snapshotPersistedThreadLocked(meta *codexThreadMeta) (*broker.Client, string, string, json.RawMessage) {
	conn := d.connForMetaLocked(meta)
	if meta == nil || conn == nil || !conn.IsBrokerBacked() {
		return nil, "", "", nil
	}
	client := conn.BrokerClient()
	procID := conn.BrokerProcID()
	if client == nil || procID == "" {
		return nil, "", "", nil
	}
	activeTurn := meta.turnActive || meta.activeTurnID != ""
	var turnSnap *ActiveTurnSnapshot
	if activeTurn && meta.activeTurnSnapshot != nil {
		turnSnap = cloneActiveTurnSnapshot(meta.activeTurnSnapshot)
	}
	persisted := codexPersistedThread{
		ThreadID:           meta.threadID,
		ProjectPath:        meta.projectPath,
		PermissionMode:     meta.permissionMode,
		AllowFull:          meta.allowFull,
		AutoApproveTools:   meta.autoApproveTools,
		ToolApprovalMode:   meta.toolApprovalMode,
		Config:             meta.config,
		Commands:           cloneSlashCommands(meta.commands),
		ActiveTurn:         activeTurn,
		ActiveTurnID:       meta.activeTurnID,
		TurnActive:         meta.turnActive,
		TurnStartRPCID:     meta.turnStartRPCID,
		PendingCancel:      meta.pendingCancel,
		CancelledTurnID:    meta.cancelledTurnID,
		ActiveTurnSnapshot: turnSnap,
	}
	raw, err := json.Marshal(persisted)
	if err != nil {
		return nil, "", "", nil
	}
	return client, procID, meta.threadID, raw
}

// CurrentBrokerSeq returns the completed-dispatch broker sequence number for sessionID.
func (d *CodexDriver) CurrentBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if meta, ok := d.threads[sessionID]; ok && meta != nil {
			seq = connBrokerSeq(d.connForMetaLocked(meta))
		}
	}
	d.mu.Unlock()
	return seq
}

// CurrentDispatchBrokerSeq returns the broker sequence number of the frame currently
// being synchronously dispatched for sessionID, or 0 when idle.
func (d *CodexDriver) CurrentDispatchBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if meta, ok := d.threads[sessionID]; ok && meta != nil {
			seq = connDispatchBrokerSeq(d.connForMetaLocked(meta))
		}
	}
	d.mu.Unlock()
	return seq
}

func (d *CodexDriver) syncLatestThreadMeta(threadID string) {
	if strings.TrimSpace(threadID) == "" {
		return
	}
	d.upsertMu.Lock()
	defer d.upsertMu.Unlock()
	var bClient *broker.Client
	var bProcID, bTID string
	var bMeta json.RawMessage
	d.mu.Lock()
	if !d.detached {
		if meta, ok := d.threads[threadID]; ok && meta != nil {
			bClient, bProcID, bTID, bMeta = d.snapshotPersistedThreadLocked(meta)
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bTID, bMeta)
}

// SyncActiveTurnSnapshot persists an active turn's live projection and broker replay cursor
// into the broker's in-memory session metadata for hot-reload recovery.
func (d *CodexDriver) SyncActiveTurnSnapshot(sessionID string, snap *ActiveTurnSnapshot) {
	if strings.TrimSpace(sessionID) == "" || snap == nil {
		return
	}
	d.upsertMu.Lock()
	defer d.upsertMu.Unlock()
	var bClient *broker.Client
	var bProcID, bTID string
	var bMeta json.RawMessage
	d.mu.Lock()
	if !d.detached {
		if meta, ok := d.threads[sessionID]; ok && meta != nil {
			conn := d.connForMetaLocked(meta)
			if applyActiveTurnSnapshotUpdate(
				conn,
				meta.turnActive || meta.activeTurnID != "",
				meta.pendingCancel,
				meta.cancelledTurnID,
				meta.activeTurnID,
				snap,
				&meta.activeTurnSnapshot,
				&meta.lastSnapshotLiveRev,
			) {
				bClient, bProcID, bTID, bMeta = d.snapshotPersistedThreadLocked(meta)
			}
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bTID, bMeta)
}

// AttachFromBroker reconstructs the live Codex app-server connection and thread metadata
// from a running human broker without replaying buffered frames yet.
func (d *CodexDriver) AttachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, false)
}

// AttachFromBotBroker reconstructs the live Codex app-server connection and thread metadata
// from the dedicated Bot runtime broker without replaying buffered frames yet.
func (d *CodexDriver) AttachFromBotBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, true)
}

func (d *CodexDriver) attachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone, botBroker bool) []ReattachedSession {
	if client == nil {
		return nil
	}
	matchedProcs, matchedTombstones := filterBrokerProcsAndTombstones("codex", procs, tombstones)

	type pendingTurnStartWait struct {
		waitCtx  context.Context
		conn     *jsonrpcConn
		threadID string
		rpcID    int64
		ch       <-chan rpcEnvelope
		cleanup  func()
	}
	var regs []brokerConnReg
	var oldConns []brokerProcConn
	var waits []pendingTurnStartWait
	var reattached []ReattachedSession

	d.mu.Lock()
	if d.detached || d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil
	}
	registerFn := d.brokerRegisterFn
	if botBroker {
		registerFn = d.brokerBotRegisterFn
	}
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	if d.attachedByClient == nil {
		d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	}
	for c, st := range d.attachedByClient {
		if st.botBroker == botBroker {
			delete(d.attachedByClient, c)
		}
	}

	cursors := make(map[string]procReplayCursor, len(matchedProcs))
	now := time.Now()
	for _, snap := range matchedProcs {
		conn := newBrokerJSONRPCConn(d.baseCtx, client, snap.ProcID, snap.StderrTail, snap.NextRPCIDFloor, rpcHandlers{
			OnRequest:      d.handleServerRequest,
			OnNotification: d.handleNotification,
			OnStderrLine: func(line string) {
				d.handleStderrLine(botBroker, line)
			},
			OnExit: d.handleConnExit,
		})
		conn.brokerBot = botBroker
		conn.SetLastDroppedFrames(snap.DroppedFrames)
		if prev := d.slotConnLocked(botBroker); prev != nil {
			oldConns = append(oldConns, prev)
		}
		d.setSlotConnLocked(botBroker, conn, now)
		regs = append(regs, brokerConnReg{procID: snap.ProcID, conn: conn})

		var procActiveThreadIDs []string
		var procActiveSnapshots []*ActiveTurnSnapshot
		for tid, rawMeta := range snap.Sessions {
			var pt codexPersistedThread
			if len(rawMeta) > 0 && json.Unmarshal(rawMeta, &pt) != nil {
				continue
			}
			if strings.TrimSpace(pt.ThreadID) == "" {
				pt.ThreadID = tid
			}
			if strings.TrimSpace(pt.ThreadID) == "" {
				continue
			}
			cfg := pt.Config
			cfg.RuntimeActive = true
			cmds := cloneSlashCommands(pt.Commands)
			if len(cmds) == 0 {
				cmds = combineCodexCommands(nil)
			}
			turnActive := pt.TurnActive || pt.ActiveTurn || pt.ActiveTurnID != ""
			var restoredTurnSnap *ActiveTurnSnapshot
			var restoredLiveRev uint64
			if turnActive && pt.ActiveTurnSnapshot != nil {
				restoredTurnSnap = cloneActiveTurnSnapshot(pt.ActiveTurnSnapshot)
				restoredLiveRev = restoredTurnSnap.LiveRevision
			}
			meta := &codexThreadMeta{
				threadID:            pt.ThreadID,
				projectPath:         pt.ProjectPath,
				botBroker:           botBroker,
				conn:                conn,
				permissionMode:      pt.PermissionMode,
				allowFull:           pt.AllowFull,
				autoApproveTools:    pt.AutoApproveTools,
				toolApprovalMode:    pt.ToolApprovalMode,
				config:              cfg,
				commands:            cmds,
				activeTurnID:        pt.ActiveTurnID,
				turnActive:          turnActive,
				turnStartRPCID:      pt.TurnStartRPCID,
				pendingCancel:       pt.PendingCancel,
				cancelledTurnID:     pt.CancelledTurnID,
				activeTurnSnapshot:  restoredTurnSnap,
				lastSnapshotLiveRev: restoredLiveRev,
			}
			d.threads[meta.threadID] = meta
			if len(cfg.AvailableModels) > 0 && d.catalog == nil {
				d.catalog = catalogFromSessionConfig("codex", cfg)
				d.catalogFetchedAt = now
			}
			if turnActive {
				procActiveThreadIDs = append(procActiveThreadIDs, meta.threadID)
				procActiveSnapshots = append(procActiveSnapshots, restoredTurnSnap)
			}
			if (meta.turnActive || meta.pendingCancel) && meta.turnStartRPCID > 0 && meta.activeTurnID == "" {
				waitCtx, waitCancel := context.WithCancel(d.baseCtx)
				meta.turnStartCancel = waitCancel
				ch, cleanup := conn.RegisterPendingCall(meta.turnStartRPCID)
				waits = append(waits, pendingTurnStartWait{
					waitCtx:  waitCtx,
					conn:     conn,
					threadID: meta.threadID,
					rpcID:    meta.turnStartRPCID,
					ch:       ch,
					cleanup:  cleanup,
				})
			}
			reattached = append(reattached, ReattachedSession{
				SessionID:    meta.threadID,
				ProjectPath:  meta.projectPath,
				UseBotBroker: botBroker,
				Config:       meta.config,
				Commands:     cloneSlashCommands(meta.commands),
				Running:      turnActive,
				TurnID:       meta.activeTurnID,
				ActiveTurn:   cloneActiveTurnSnapshot(restoredTurnSnap),
			})
		}
		cursor := buildProcReplayCursor(procActiveThreadIDs, procActiveSnapshots)
		if cursor.afterSeq > 0 {
			conn.noteSeq(cursor.afterSeq)
			conn.noteAckedSeq(cursor.afterSeq)
		}
		cursors[snap.ProcID] = cursor
	}
	d.attachedByClient[client] = attachedBrokerState{
		procs:      append([]broker.ProcSnapshot(nil), matchedProcs...),
		tombstones: append([]broker.ExitedTombstone(nil), matchedTombstones...),
		cursors:    cursors,
		botBroker:  botBroker,
	}
	d.mu.Unlock()

	detachBrokerConns(oldConns, humanUnreg, botUnreg)
	for _, w := range waits {
		go d.waitReattachedTurnStartResponse(w.waitCtx, w.conn, w.threadID, w.rpcID, w.ch, w.cleanup)
	}
	if registerFn != nil {
		for _, r := range regs {
			registerFn(r.procID, r.conn)
		}
	}
	return reattached
}

func (d *CodexDriver) waitReattachedTurnStartResponse(
	waitCtx context.Context,
	conn *jsonrpcConn,
	threadID string,
	rpcID int64,
	ch <-chan rpcEnvelope,
	cleanup func(),
) {
	defer cleanup()
	select {
	case env, ok := <-ch:
		if !ok || conn.IsDetached() || d.isDetached() {
			return
		}
		if env.Error != nil {
			var cb DriverCallbacks
			var emitError, emitCancelled bool
			updated := false
			d.mu.Lock()
			if !d.detached {
				if cur, exists := d.threads[threadID]; exists && cur.turnStartRPCID == rpcID && cur.activeTurnID == "" {
					wasPendingCancel := cur.pendingCancel
					wasActive := cur.turnActive
					cur.turnActive = false
					cur.turnStartRPCID = 0
					cur.activeTurnSnapshot = nil
					cur.pendingCancel = false
					if cur.turnStartCancel != nil {
						cur.turnStartCancel()
						cur.turnStartCancel = nil
					}
					updated = true
					cb = d.cb
					if wasPendingCancel {
						emitCancelled = true
					} else if wasActive {
						emitError = true
					}
				}
			}
			d.mu.Unlock()
			if updated {
				d.syncLatestThreadMeta(threadID)
			}
			if cb.OnTurnFinished != nil {
				if emitCancelled {
					cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: threadID}, protocol.TurnOutcome{
						State:      "cancelled",
						StopReason: "cancelled",
					})
				} else if emitError {
					cb.OnTurnFinished(SessionKey{AgentType: "codex", SessionID: threadID}, protocol.TurnOutcome{
						State: "error",
						Error: env.Error.Error(),
					})
				}
			}
			return
		}
		var res struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		_ = json.Unmarshal(env.Result, &res)
		if tid := strings.TrimSpace(res.Turn.ID); tid != "" {
			d.setActiveTurnIDForRPC(threadID, tid, rpcID)
		} else {
			d.clearTurnStartRPCID(threadID, rpcID)
		}
	case <-conn.Done():
	case <-waitCtx.Done():
	case <-d.baseCtx.Done():
	}
}

// ReplayFromBroker replays buffered Codex notifications, unanswered approval requests,
// and exited process tombstones after all runtime Manager / TaskHub listeners are registered.
func (d *CodexDriver) ReplayFromBroker(ctx context.Context, client *broker.Client) error {
	if client == nil {
		return nil
	}
	d.mu.Lock()
	state := d.attachedByClient[client]
	delete(d.attachedByClient, client)
	cb := d.cb
	d.mu.Unlock()

	var firstErr error
	for _, snap := range state.procs {
		if d.isDetached() {
			break
		}
		d.mu.Lock()
		var conn *jsonrpcConn
		if slot := d.slotConnLocked(state.botBroker); slot != nil && slot.BrokerProcID() == snap.ProcID && slot.BrokerClient() == client {
			conn = slot
		}
		d.mu.Unlock()
		if err := replayBrokerProc(ctx, client, "codex", snap.ProcID, conn, state.cursors[snap.ProcID], cb, d.isDetached); err != nil && firstErr == nil {
			firstErr = err
		}
	}

	emitBrokerTombstones("codex", state.tombstones, cb, d.isDetached)
	return firstErr
}

// Detach disconnects the broker-backed Codex connections without terminating the detached CLI processes.
func (d *CodexDriver) Detach() {
	// Wait for any in-flight SendPrompt (markTurnStarting + stdin write) to complete
	// before flipping detached so no phantom active_turn=true can be persisted.
	d.detachMu.Lock()
	d.mu.Lock()
	d.detached = true
	var conns []brokerProcConn
	if d.conn != nil {
		if d.conn.IsBrokerBacked() {
			d.conn.detached.Store(true)
		}
		conns = append(conns, d.conn)
		d.conn = nil
		d.connInUse = 0
	}
	if d.botConn != nil {
		if d.botConn.IsBrokerBacked() {
			d.botConn.detached.Store(true)
		}
		conns = append(conns, d.botConn)
		d.botConn = nil
		d.botConnInUse = 0
	}
	var turnStartCancels []context.CancelFunc
	for _, meta := range d.threads {
		if meta != nil && meta.turnStartCancel != nil {
			turnStartCancels = append(turnStartCancels, meta.turnStartCancel)
			meta.turnStartCancel = nil
		}
	}
	d.threads = make(map[string]*codexThreadMeta)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	d.detachMu.Unlock()

	detachBrokerConns(conns, humanUnreg, botUnreg)
	for _, cancel := range turnStartCancels {
		cancel()
	}
	d.cancel()

	d.mu.Lock()
	for id, pr := range d.pending {
		delete(d.pending, id)
		close(pr.ch)
	}
	d.mu.Unlock()
}
