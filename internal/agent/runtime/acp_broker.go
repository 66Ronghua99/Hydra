package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *ACPDriver) SetBrokerProvider(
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

func (d *ACPDriver) SetBotBrokerProvider(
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

func (d *ACPDriver) isDetached() bool {
	d.mu.Lock()
	det := d.detached
	d.mu.Unlock()
	return det
}

func (d *ACPDriver) snapshotPersistedSessionLocked(meta *acpSessionMeta) (*broker.Client, string, string, json.RawMessage) {
	if meta == nil || meta.conn == nil || !meta.conn.IsBrokerBacked() {
		return nil, "", "", nil
	}
	client := meta.conn.BrokerClient()
	procID := meta.conn.BrokerProcID()
	if client == nil || procID == "" {
		return nil, "", "", nil
	}
	var cfgIDs map[string]string
	if len(meta.configIDs) > 0 {
		cfgIDs = make(map[string]string, len(meta.configIDs))
		for k, v := range meta.configIDs {
			cfgIDs[k] = v
		}
	}
	var forkedAtUnix int64
	if !meta.forkedAt.IsZero() {
		forkedAtUnix = meta.forkedAt.Unix()
	}
	var turnSnap *ActiveTurnSnapshot
	if meta.activeTurn && meta.activeTurnSnapshot != nil {
		turnSnap = cloneActiveTurnSnapshot(meta.activeTurnSnapshot)
	}
	persisted := acpPersistedSession{
		SessionID:          meta.sessionID,
		ProjectPath:        meta.projectPath,
		AppDataDir:         meta.appDataDir,
		PermissionMode:     meta.permissionMode,
		AllowFull:          meta.allowFull,
		AutoApproveTools:   meta.autoApproveTools,
		ToolApprovalMode:   meta.toolApprovalMode,
		Config:             meta.config,
		ConfigIDs:          cfgIDs,
		HasConfigOpts:      meta.hasConfigOpts,
		Commands:           cloneSlashCommands(meta.commands),
		ActiveTurn:         meta.activeTurn,
		TurnID:             meta.turnID,
		PromptRPCID:        meta.promptRPCID,
		CancelledTurnID:    meta.cancelledTurnID,
		ForkUnowned:        meta.forkUnowned,
		ForkedAt:           forkedAtUnix,
		ActiveTurnSnapshot: turnSnap,
	}
	raw, err := json.Marshal(persisted)
	if err != nil {
		return nil, "", "", nil
	}
	return client, procID, meta.sessionID, raw
}

// CurrentBrokerSeq returns the completed-dispatch broker sequence number for sessionID.
func (d *ACPDriver) CurrentBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if meta, ok := d.sessions[sessionID]; ok && meta != nil {
			seq = connBrokerSeq(meta.conn)
		}
	}
	d.mu.Unlock()
	return seq
}

// CurrentDispatchBrokerSeq returns the broker sequence number of the frame currently
// being synchronously dispatched for sessionID, or 0 when idle.
func (d *ACPDriver) CurrentDispatchBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if meta, ok := d.sessions[sessionID]; ok && meta != nil {
			seq = connDispatchBrokerSeq(meta.conn)
		}
	}
	d.mu.Unlock()
	return seq
}

func (d *ACPDriver) syncLatestSessionMeta(sessionID string) {
	if strings.TrimSpace(sessionID) == "" {
		return
	}
	d.upsertMu.Lock()
	defer d.upsertMu.Unlock()
	var bClient *broker.Client
	var bProcID, bSID string
	var bMeta json.RawMessage
	d.mu.Lock()
	if !d.detached {
		if meta, ok := d.sessions[sessionID]; ok && meta != nil {
			bClient, bProcID, bSID, bMeta = d.snapshotPersistedSessionLocked(meta)
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bSID, bMeta)
}

// SyncActiveTurnSnapshot persists an active turn's live projection and broker replay cursor
// into the broker's in-memory session metadata for hot-reload recovery.
func (d *ACPDriver) SyncActiveTurnSnapshot(sessionID string, snap *ActiveTurnSnapshot) {
	if strings.TrimSpace(sessionID) == "" || snap == nil {
		return
	}
	d.upsertMu.Lock()
	defer d.upsertMu.Unlock()
	var bClient *broker.Client
	var bProcID, bSID string
	var bMeta json.RawMessage
	d.mu.Lock()
	if !d.detached {
		if meta, ok := d.sessions[sessionID]; ok && meta != nil {
			if applyActiveTurnSnapshotUpdate(
				meta.conn,
				meta.activeTurn,
				false,
				meta.cancelledTurnID,
				meta.turnID,
				snap,
				&meta.activeTurnSnapshot,
				&meta.lastSnapshotLiveRev,
			) {
				bClient, bProcID, bSID, bMeta = d.snapshotPersistedSessionLocked(meta)
			}
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bSID, bMeta)
}

// AttachFromBroker reconstructs live ACP connections and session metadata from a running human broker
// without replaying buffered frames yet.
func (d *ACPDriver) AttachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, false)
}

// AttachFromBotBroker reconstructs live ACP connections and session metadata from the dedicated
// Bot runtime broker without replaying buffered frames yet.
func (d *ACPDriver) AttachFromBotBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, true)
}

func (d *ACPDriver) attachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone, botBroker bool) []ReattachedSession {
	if client == nil {
		return nil
	}
	matchedProcs, matchedTombstones := filterBrokerProcsAndTombstones(d.opts.AgentType, procs, tombstones)

	type pendingPromptWait struct {
		turnCtx   context.Context
		conn      *jsonrpcConn
		sessionID string
		turnID    string
		ch        <-chan rpcEnvelope
		cleanup   func()
	}

	var regs []brokerConnReg
	var oldConns []brokerProcConn
	var waits []pendingPromptWait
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
	if d.conns == nil {
		d.conns = make(map[acpConnKey]*acpConnEntry)
	}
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
		dirKey := strings.TrimSpace(snap.AppDataDir)
		if dirKey != "" {
			dirKey = filepath.Clean(dirKey)
		}
		connKey := acpConnKey{dirKey: dirKey, botBroker: botBroker}
		connDirKey := dirKey
		connBotBroker := botBroker
		conn := newBrokerJSONRPCConn(d.baseCtx, client, snap.ProcID, snap.StderrTail, snap.NextRPCIDFloor, rpcHandlers{
			OnRequest:      d.handleServerRequest,
			OnNotification: d.handleNotification,
			OnStderrLine:   func(line string) { d.handleStderrLineForDir(connDirKey, connBotBroker, line) },
			OnExit:         d.handleConnExit,
		})
		conn.brokerBot = botBroker
		conn.SetLastDroppedFrames(snap.DroppedFrames)
		if prev := d.conns[connKey]; prev != nil && prev.conn != nil {
			oldConns = append(oldConns, prev.conn)
		}
		d.conns[connKey] = &acpConnEntry{
			conn:       conn,
			appDataDir: dirKey,
			lastUsedAt: now,
		}
		regs = append(regs, brokerConnReg{procID: snap.ProcID, conn: conn})

		if len(bytes.TrimSpace(snap.InitResult)) > 0 {
			parsedCaps := parseACPInitPromptCapabilities(snap.InitResult)
			supportsFork := parseACPInitSupportsFork(snap.InitResult)
			if parsedCaps != nil || d.promptCaps == nil {
				d.promptCaps = parsedCaps
			}
			if supportsFork {
				d.supportsFork = true
			} else if dirKey == "" && !botBroker {
				d.supportsFork = false
			}
		}

		var procActiveSessionIDs []string
		var procActiveSnapshots []*ActiveTurnSnapshot
		for sid, rawMeta := range snap.Sessions {
			var ps acpPersistedSession
			if len(rawMeta) > 0 && json.Unmarshal(rawMeta, &ps) != nil {
				continue
			}
			if strings.TrimSpace(ps.SessionID) == "" {
				ps.SessionID = sid
			}
			if strings.TrimSpace(ps.SessionID) == "" {
				continue
			}
			cfg := ps.Config
			cfg.RuntimeActive = true
			if cfg.PromptCapabilities == nil && d.promptCaps != nil {
				cp := *d.promptCaps
				cfg.PromptCapabilities = &cp
			}
			cfgIDs := ps.ConfigIDs
			if cfgIDs == nil {
				cfgIDs = make(map[string]string)
			}
			cmds := cloneSlashCommands(ps.Commands)
			var forkedAt time.Time
			if ps.ForkedAt > 0 {
				forkedAt = time.Unix(ps.ForkedAt, 0)
			}
			var restoredTurnSnap *ActiveTurnSnapshot
			var restoredLiveRev uint64
			if ps.ActiveTurn && ps.ActiveTurnSnapshot != nil {
				restoredTurnSnap = cloneActiveTurnSnapshot(ps.ActiveTurnSnapshot)
				restoredLiveRev = restoredTurnSnap.LiveRevision
			}
			meta := &acpSessionMeta{
				sessionID:           ps.SessionID,
				projectPath:         ps.ProjectPath,
				appDataDir:          dirKey,
				botBroker:           botBroker,
				conn:                conn,
				permissionMode:      ps.PermissionMode,
				allowFull:           ps.AllowFull,
				autoApproveTools:    ps.AutoApproveTools,
				toolApprovalMode:    ps.ToolApprovalMode,
				config:              cfg,
				configIDs:           cfgIDs,
				hasConfigOpts:       ps.HasConfigOpts,
				commands:            cmds,
				activeTurn:          ps.ActiveTurn,
				turnID:              ps.TurnID,
				promptRPCID:         ps.PromptRPCID,
				cancelledTurnID:     ps.CancelledTurnID,
				forkUnowned:         ps.ForkUnowned,
				forkedAt:            forkedAt,
				activeTurnSnapshot:  restoredTurnSnap,
				lastSnapshotLiveRev: restoredLiveRev,
			}
			d.sessions[meta.sessionID] = meta
			if len(cmds) > 0 {
				d.sessionCommands[meta.sessionID] = cloneSlashCommands(cmds)
				d.setProjectCommandsLocked(meta.projectPath, cmds)
			}
			if len(cfg.AvailableModels) > 0 {
				cat := catalogFromSessionConfig(d.opts.AgentType, cfg)
				if d.opts.AgentType == "agy" && len(d.agyModelEfforts) > 0 {
					cat = mergeAgyModelEfforts(cat, d.agyModelEfforts)
				}
				d.catalog = cat
				d.catalogFetchedAt = time.Now()
			}
			if meta.activeTurn {
				procActiveSessionIDs = append(procActiveSessionIDs, meta.sessionID)
				procActiveSnapshots = append(procActiveSnapshots, restoredTurnSnap)
			}
			if meta.activeTurn && meta.promptRPCID > 0 {
				turnCtx, turnCancel := context.WithCancel(d.baseCtx)
				meta.turnCancel = turnCancel
				ch, cleanup := conn.RegisterPendingCall(meta.promptRPCID)
				waits = append(waits, pendingPromptWait{
					turnCtx:   turnCtx,
					conn:      conn,
					sessionID: meta.sessionID,
					turnID:    meta.turnID,
					ch:        ch,
					cleanup:   cleanup,
				})
			}
			if !(meta.forkUnowned && !meta.activeTurn) {
				meta.forkUnowned = false
				reattached = append(reattached, ReattachedSession{
					SessionID:    meta.sessionID,
					ProjectPath:  meta.projectPath,
					AppDataDir:   meta.appDataDir,
					UseBotBroker: botBroker,
					Config:       meta.config,
					Commands:     cloneSlashCommands(meta.commands),
					Running:      meta.activeTurn,
					TurnID:       meta.turnID,
					ActiveTurn:   cloneActiveTurnSnapshot(restoredTurnSnap),
				})
			}
		}
		cursor := buildProcReplayCursor(procActiveSessionIDs, procActiveSnapshots)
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
		go d.waitPromptResponse(w.turnCtx, w.conn, w.sessionID, w.turnID, w.ch, w.cleanup)
	}
	if registerFn != nil {
		for _, r := range regs {
			registerFn(r.procID, r.conn)
		}
	}
	return reattached
}

// ReplayFromBroker replays buffered stdout frames, unanswered server requests, and exited
// process tombstones after all runtime Manager / TaskHub listeners are registered.
func (d *ACPDriver) ReplayFromBroker(ctx context.Context, client *broker.Client) error {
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
		dirKey := strings.TrimSpace(snap.AppDataDir)
		if dirKey != "" {
			dirKey = filepath.Clean(dirKey)
		}
		d.mu.Lock()
		var conn *jsonrpcConn
		if entry := d.conns[acpConnKey{dirKey: dirKey, botBroker: state.botBroker}]; entry != nil && entry.conn != nil && entry.conn.BrokerProcID() == snap.ProcID && entry.conn.BrokerClient() == client {
			conn = entry.conn
		}
		d.mu.Unlock()
		if err := replayBrokerProc(ctx, client, d.opts.AgentType, snap.ProcID, conn, state.cursors[snap.ProcID], cb, d.isDetached); err != nil && firstErr == nil {
			firstErr = err
		}
	}

	emitBrokerTombstones(d.opts.AgentType, state.tombstones, cb, d.isDetached)
	return firstErr
}

// Detach disconnects all broker-backed ACP connections without terminating the detached CLI processes.
func (d *ACPDriver) Detach() {
	// Wait for any in-flight SendPrompt (UpsertSession + stdin write) to complete
	// before flipping detached so no phantom active turn can be persisted.
	d.detachMu.Lock()
	d.mu.Lock()
	d.detached = true
	var conns []brokerProcConn
	for _, entry := range d.conns {
		if entry != nil && entry.conn != nil {
			if entry.conn.IsBrokerBacked() {
				entry.conn.detached.Store(true)
			}
			conns = append(conns, entry.conn)
		}
	}
	d.conns = make(map[acpConnKey]*acpConnEntry)
	var turnCancels []context.CancelFunc
	for _, meta := range d.sessions {
		if meta != nil && meta.turnCancel != nil {
			turnCancels = append(turnCancels, meta.turnCancel)
			meta.turnCancel = nil
		}
	}
	d.sessions = make(map[string]*acpSessionMeta)
	d.sessionCommands = make(map[string][]protocol.SlashCommand)
	d.projectCommands = make(map[string][]protocol.SlashCommand)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	d.detachMu.Unlock()

	// Detach broker-backed connections FIRST so blocked OnRequest goroutines see conn.IsDetached()==true
	// and exit without sending a spurious cancellation response to broker stdin. Non-broker local child
	// processes must still be closed so they are never leaked on Detach.
	detachBrokerConns(conns, humanUnreg, botUnreg)
	for _, cancel := range turnCancels {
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
