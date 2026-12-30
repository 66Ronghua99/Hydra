package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type claudePersistedSession struct {
	SessionID           string                      `json:"session_id"`
	ProjectPath         string                      `json:"project_path"`
	HasStartedOnDisk    bool                        `json:"has_started_on_disk,omitempty"`
	PermissionMode      string                      `json:"permission_mode,omitempty"`
	AllowFull           bool                        `json:"allow_full,omitempty"`
	AutoApproveTools    bool                        `json:"auto_approve_tools,omitempty"`
	ToolApprovalMode    string                      `json:"tool_approval_mode,omitempty"`
	Model               string                      `json:"model,omitempty"`
	Effort              string                      `json:"effort,omitempty"`
	AgentMode           string                      `json:"agent_mode,omitempty"`
	AdditionalDirs      []string                    `json:"additional_dirs,omitempty"`
	Config              protocol.SessionConfigState `json:"config"`
	Commands            []protocol.SlashCommand     `json:"commands,omitempty"`
	ActiveTurn          bool                        `json:"active_turn"`
	TurnID              string                      `json:"turn_id,omitempty"`
	TurnSeq             int                         `json:"turn_seq,omitempty"`
	SawStreamText       bool                        `json:"saw_stream_text,omitempty"`
	InTextBlock         bool                        `json:"in_text_block,omitempty"`
	CurrentSegmentID    string                      `json:"current_segment_id,omitempty"`
	CancelRequested     bool                        `json:"cancel_requested,omitempty"`
	SessionAllowedTools map[string]bool             `json:"session_allowed_tools,omitempty"`
	ActiveTurnSnapshot  *ActiveTurnSnapshot         `json:"active_turn_snapshot,omitempty"`
}

func (d *ClaudeDriver) SetBrokerProvider(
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

func (d *ClaudeDriver) SetBotBrokerProvider(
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

func (d *ClaudeDriver) isDetached() bool {
	d.mu.Lock()
	det := d.detached
	d.mu.Unlock()
	return det
}

func (d *ClaudeDriver) snapshotPersistedSessionLocked(sess *claudeSession) (*broker.Client, string, string, json.RawMessage) {
	if sess == nil || sess.proc == nil || sess.proc.brokerConn == nil {
		return nil, "", "", nil
	}
	conn := sess.proc.brokerConn
	client := conn.BrokerClient()
	procID := conn.BrokerProcID()
	if client == nil || procID == "" {
		return nil, "", "", nil
	}
	var allowed map[string]bool
	if len(sess.sessionAllowedTools) > 0 {
		allowed = make(map[string]bool, len(sess.sessionAllowedTools))
		for k, v := range sess.sessionAllowedTools {
			if v {
				allowed[k] = true
			}
		}
	}
	var turnSnap *ActiveTurnSnapshot
	if sess.turnActive && sess.activeTurnSnapshot != nil {
		turnSnap = cloneActiveTurnSnapshot(sess.activeTurnSnapshot)
	}
	persisted := claudePersistedSession{
		SessionID:           sess.sessionID,
		ProjectPath:         sess.projectPath,
		HasStartedOnDisk:    sess.hasStartedOnDisk,
		PermissionMode:      sess.permissionMode,
		AllowFull:           sess.allowFull,
		AutoApproveTools:    sess.autoApproveTools,
		ToolApprovalMode:    sess.toolApprovalMode,
		Model:               sess.model,
		Effort:              sess.effort,
		AgentMode:           sess.agentMode,
		AdditionalDirs:      append([]string(nil), sess.additionalDirs...),
		Config:              sess.config,
		Commands:            cloneSlashCommands(sess.commands),
		ActiveTurn:          sess.turnActive,
		TurnID:              sess.turnID,
		TurnSeq:             sess.turnSeq,
		SawStreamText:       sess.sawStreamText,
		InTextBlock:         sess.inTextBlock,
		CurrentSegmentID:    sess.currentSegmentID,
		CancelRequested:     sess.cancelRequested,
		SessionAllowedTools: allowed,
		ActiveTurnSnapshot:  turnSnap,
	}
	raw, err := json.Marshal(persisted)
	if err != nil {
		return nil, "", "", nil
	}
	return client, procID, sess.sessionID, raw
}

func (d *ClaudeDriver) syncLatestSessionMeta(sessionID string) {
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
		if sess, ok := d.sessions[sessionID]; ok && sess != nil {
			bClient, bProcID, bSID, bMeta = d.snapshotPersistedSessionLocked(sess)
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bSID, bMeta)
}

// CurrentBrokerSeq returns the completed-dispatch broker sequence number for sessionID.
func (d *ClaudeDriver) CurrentBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if sess, ok := d.sessions[sessionID]; ok && sess != nil && sess.proc != nil && sess.proc.brokerConn != nil {
			seq = connBrokerSeq(sess.proc.brokerConn)
		}
	}
	d.mu.Unlock()
	return seq
}

// CurrentDispatchBrokerSeq returns the broker sequence number of the frame currently
// being synchronously dispatched for sessionID, or 0 when idle.
func (d *ClaudeDriver) CurrentDispatchBrokerSeq(sessionID string) uint64 {
	if strings.TrimSpace(sessionID) == "" {
		return 0
	}
	d.mu.Lock()
	var seq uint64
	if !d.detached {
		if sess, ok := d.sessions[sessionID]; ok && sess != nil && sess.proc != nil && sess.proc.brokerConn != nil {
			seq = connDispatchBrokerSeq(sess.proc.brokerConn)
		}
	}
	d.mu.Unlock()
	return seq
}

// SyncActiveTurnSnapshot persists an active turn's live projection and broker replay cursor
// into the broker's in-memory session metadata for hot-reload recovery.
func (d *ClaudeDriver) SyncActiveTurnSnapshot(sessionID string, snap *ActiveTurnSnapshot) {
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
		if sess, ok := d.sessions[sessionID]; ok && sess != nil && sess.proc != nil && sess.proc.brokerConn != nil {
			if applyActiveTurnSnapshotUpdate(
				sess.proc.brokerConn,
				sess.turnActive,
				sess.cancelRequested,
				"",
				sess.turnID,
				snap,
				&sess.activeTurnSnapshot,
				&sess.lastSnapshotLiveRev,
			) {
				bClient, bProcID, bSID, bMeta = d.snapshotPersistedSessionLocked(sess)
			}
		}
	}
	d.mu.Unlock()
	syncBrokerUpsert(bClient, bProcID, bSID, bMeta)
}

func (d *ClaudeDriver) spawnBrokerSessionProcess(
	ctx context.Context,
	sess *claudeSession,
	botBroker bool,
	req broker.EnsureProcRequest,
) (*claudeProcess, bool, error) {
	d.mu.Lock()
	if d.detached || d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil, true, fmt.Errorf("claude driver is shutting down")
	}
	var ensureFn func(context.Context) (*broker.Client, error)
	var registerFn func(string, brokerProcConn)
	var unregisterFn func(string, brokerProcConn)
	if botBroker {
		if d.brokerBotEnsureFn != nil {
			ensureFn = d.brokerBotEnsureFn
			registerFn = d.brokerBotRegisterFn
			unregisterFn = d.brokerBotUnregisterFn
		} else if d.brokerEnsureFn != nil {
			d.mu.Unlock()
			return nil, true, fmt.Errorf("claude bot runtime broker is not configured")
		}
	} else {
		ensureFn = d.brokerEnsureFn
		registerFn = d.brokerRegisterFn
		unregisterFn = d.brokerUnregisterFn
	}
	d.mu.Unlock()

	if ensureFn == nil {
		return nil, false, nil
	}

	client, err := ensureFn(ctx)
	if err != nil {
		return nil, true, err
	}
	if !client.HasCapability(broker.CapabilityClaudePerSession) {
		if botBroker {
			return nil, true, fmt.Errorf("claude bot %w: %s", broker.ErrUnsupportedCapability, broker.CapabilityClaudePerSession)
		}
		return nil, false, nil
	}

	// Pre-register conn BEFORE EnsureProc so early stdout/stderr/proc.exited
	// events fired immediately by broker's proc.startIO are never dropped.
	procID := strings.TrimSpace(req.ProcID)
	if procID == "" {
		procID = broker.ProcIDForSession("claude", req.SessionID)
	}
	d.mu.Lock()
	var prevInstanceID uint64
	if sess.lastBrokerClient == client {
		prevInstanceID = sess.lastBrokerInstanceID
	}
	d.mu.Unlock()

	proc := &claudeProcess{}
	conn := newClaudeBrokerConn(
		client,
		procID,
		botBroker,
		"",
		func(line []byte) { d.handleInboundLine(sess, proc, line) },
		func(exitErr error) { d.onProcessStopped(sess, proc, exitErr) },
	)
	conn.SetMinBrokerInstanceID(prevInstanceID)
	proc.brokerConn = conn
	if registerFn != nil {
		registerFn(procID, conn)
	}

	snap, err := client.EnsureProc(ctx, req)
	if err != nil {
		if unregisterFn != nil {
			unregisterFn(procID, conn)
		}
		conn.Detach()
		return nil, true, err
	}
	if snap.InstanceID > 0 {
		conn.SetBrokerInstanceID(snap.InstanceID)
		d.mu.Lock()
		sess.lastBrokerClient = client
		sess.lastBrokerInstanceID = snap.InstanceID
		d.mu.Unlock()
	}
	if tail := strings.TrimSpace(snap.StderrTail); tail != "" {
		conn.AppendStderrLine(tail)
	}
	conn.SetLastDroppedFrames(snap.DroppedFrames)
	return proc, true, nil
}

// AttachFromBroker reconstructs live broker-hosted Claude sessions from the human
// runtime broker without replaying buffered frames yet.
func (d *ClaudeDriver) AttachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, false)
}

// AttachFromBotBroker reconstructs live broker-hosted Claude sessions from the
// dedicated Bot runtime broker without replaying buffered frames yet.
func (d *ClaudeDriver) AttachFromBotBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone) []ReattachedSession {
	return d.attachFromBroker(client, procs, tombstones, true)
}

func (d *ClaudeDriver) attachFromBroker(client *broker.Client, procs []broker.ProcSnapshot, tombstones []broker.ExitedTombstone, botBroker bool) []ReattachedSession {
	if client == nil {
		return nil
	}
	matchedProcs, matchedTombstones := filterBrokerProcsAndTombstones("claude", procs, tombstones)

	var regs []brokerConnReg
	var oldConns []brokerProcConn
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
		var procActiveSessionIDs []string
		var procActiveSnapshots []*ActiveTurnSnapshot
		var conn *claudeBrokerConn

		for sid, rawMeta := range snap.Sessions {
			var ps claudePersistedSession
			if len(rawMeta) > 0 && json.Unmarshal(rawMeta, &ps) != nil {
				continue
			}
			if strings.TrimSpace(ps.SessionID) == "" {
				ps.SessionID = sid
			}
			if strings.TrimSpace(ps.SessionID) == "" {
				continue
			}

			allowed := make(map[string]bool, len(ps.SessionAllowedTools))
			for k, v := range ps.SessionAllowedTools {
				if v {
					allowed[k] = true
				}
			}
			var restoredTurnSnap *ActiveTurnSnapshot
			var restoredLiveRev uint64
			if ps.ActiveTurn && ps.ActiveTurnSnapshot != nil {
				restoredTurnSnap = cloneActiveTurnSnapshot(ps.ActiveTurnSnapshot)
				restoredLiveRev = restoredTurnSnap.LiveRevision
			}

			proc := &claudeProcess{}
			sess := &claudeSession{
				sessionID:           ps.SessionID,
				projectPath:         ps.ProjectPath,
				useBotBroker:        botBroker,
				hasStartedOnDisk:    true,
				permissionMode:      ps.PermissionMode,
				allowFull:           ps.AllowFull,
				autoApproveTools:    ps.AutoApproveTools,
				toolApprovalMode:    ps.ToolApprovalMode,
				model:               ps.Model,
				effort:              ps.Effort,
				agentMode:           ps.AgentMode,
				additionalDirs:      append([]string(nil), ps.AdditionalDirs...),
				commands:            cloneSlashCommands(ps.Commands),
				proc:                proc,
				lastUsedAt:          now,
				turnActive:          ps.ActiveTurn,
				turnID:              ps.TurnID,
				turnSeq:             ps.TurnSeq,
				sawStreamText:       ps.SawStreamText,
				inTextBlock:         ps.InTextBlock,
				currentSegmentID:    ps.CurrentSegmentID,
				cancelRequested:     ps.CancelRequested,
				pending:             make(map[string]*claudePendingInteraction),
				sessionAllowedTools: allowed,
				activeTurnSnapshot:  restoredTurnSnap,
				lastSnapshotLiveRev: restoredLiveRev,
			}
			if sess.currentSegmentID == "" && sess.turnID != "" {
				sess.currentSegmentID = fmt.Sprintf("%s-seg-0", sess.turnID)
			}
			sess.config = ps.Config
			if sess.config.PermissionMode == "" && sess.permissionMode != "" {
				sess.config = buildClaudeConfigState(sess)
			}
			sess.config.RuntimeActive = true

			c := newClaudeBrokerConn(
				client,
				snap.ProcID,
				botBroker,
				snap.StderrTail,
				func(line []byte) { d.handleInboundLine(sess, proc, line) },
				func(exitErr error) { d.onProcessStopped(sess, proc, exitErr) },
			)
			if snap.InstanceID > 0 {
				c.SetBrokerInstanceID(snap.InstanceID)
				sess.lastBrokerClient = client
				sess.lastBrokerInstanceID = snap.InstanceID
			}
			c.SetLastDroppedFrames(snap.DroppedFrames)
			proc.brokerConn = c
			conn = c

			if prev := d.sessions[sess.sessionID]; prev != nil && prev.proc != nil && prev.proc.brokerConn != nil {
				oldConns = append(oldConns, prev.proc.brokerConn)
			}
			d.sessions[sess.sessionID] = sess
			regs = append(regs, brokerConnReg{procID: snap.ProcID, conn: c})

			if sess.turnActive {
				procActiveSessionIDs = append(procActiveSessionIDs, sess.sessionID)
				procActiveSnapshots = append(procActiveSnapshots, restoredTurnSnap)
			}
			reattached = append(reattached, ReattachedSession{
				SessionID:    sess.sessionID,
				ProjectPath:  sess.projectPath,
				UseBotBroker: botBroker,
				Config:       sess.config,
				Commands:     cloneSlashCommands(sess.commands),
				Running:      sess.turnActive,
				TurnID:       sess.turnID,
				ActiveTurn:   cloneActiveTurnSnapshot(restoredTurnSnap),
			})
		}

		cursor := buildProcReplayCursor(procActiveSessionIDs, procActiveSnapshots)
		if conn != nil && cursor.afterSeq > 0 {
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
	if registerFn != nil {
		for _, r := range regs {
			registerFn(r.procID, r.conn)
		}
	}
	return reattached
}

// ReplayFromBroker replays buffered Claude stream-json frames, unanswered control_request
// approvals, and exited process tombstones after Manager/TaskHub listeners are registered.
func (d *ClaudeDriver) ReplayFromBroker(ctx context.Context, client *broker.Client) error {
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
		var conn brokerProcConn
		d.mu.Lock()
		for _, sess := range d.sessions {
			if sess != nil && sess.proc != nil && sess.proc.brokerConn != nil &&
				sess.proc.brokerConn.BrokerProcID() == snap.ProcID &&
				sess.proc.brokerConn.BrokerClient() == client &&
				sess.proc.brokerConn.IsBotBroker() == state.botBroker {
				conn = sess.proc.brokerConn
				break
			}
		}
		d.mu.Unlock()
		if err := replayBrokerProc(ctx, client, "claude", snap.ProcID, conn, state.cursors[snap.ProcID], cb, d.isDetached); err != nil && firstErr == nil {
			firstErr = err
		}
	}

	d.applyExitedTombstones(state.tombstones, cb)
	emitBrokerTombstones("claude", state.tombstones, cb, d.isDetached)
	return firstErr
}

func (d *ClaudeDriver) applyExitedTombstones(tombstones []broker.ExitedTombstone, cb DriverCallbacks) {
	if len(tombstones) == 0 || d.isDetached() {
		return
	}
	type finishedTurn struct {
		key     SessionKey
		outcome protocol.TurnOutcome
	}
	var finished []finishedTurn

	d.mu.Lock()
	for _, ts := range tombstones {
		exitMsg := strings.TrimSpace(ts.ExitErr)
		for _, sid := range ts.SessionIDs {
			sess := d.sessions[sid]
			if sess == nil {
				continue
			}
			sess.hasStartedOnDisk = true
			sess.proc = nil
			if sess.turnActive {
				turnID := sess.turnID
				wasCancelled := sess.cancelRequested
				circuitReason := sess.circuitBrokenReason
				sess.turnActive = false
				sess.cancelRequested = false
				sess.activeTurnSnapshot = nil
				outcome := protocol.TurnOutcome{
					TurnID:     turnID,
					OccurredAt: time.Now().Unix(),
				}
				switch {
				case circuitReason != "":
					outcome.State = "error"
					outcome.Error = circuitReason
				case wasCancelled:
					outcome.State = "cancelled"
					outcome.StopReason = "cancelled"
				case exitMsg != "" && !strings.EqualFold(exitMsg, "eof"):
					outcome.State = "error"
					outcome.Error = exitMsg
				default:
					outcome.State = "completed"
				}
				finished = append(finished, finishedTurn{
					key:     SessionKey{AgentType: "claude", SessionID: sid},
					outcome: outcome,
				})
			}
		}
	}
	d.mu.Unlock()

	if cb.OnTurnFinished != nil && !d.isDetached() {
		for _, f := range finished {
			cb.OnTurnFinished(f.key, f.outcome)
		}
	}
}

// Detach disconnects all broker-backed Claude connections without killing broker-hosted
// child processes, while cleanly closing any local non-broker processes.
func (d *ClaudeDriver) Detach() {
	d.detachMu.Lock()
	d.mu.Lock()
	d.detached = true
	var brokerConns []brokerProcConn
	var localProcs []*claudeProcess
	for _, sess := range d.sessions {
		if sess == nil {
			continue
		}
		if sess.proc != nil {
			if sess.proc.brokerConn != nil {
				sess.proc.brokerConn.detached.Store(true)
				brokerConns = append(brokerConns, sess.proc.brokerConn)
			} else {
				localProcs = append(localProcs, sess.proc)
			}
			sess.proc = nil
		}
		sess.pending = nil
	}
	d.sessions = make(map[string]*claudeSession)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()
	d.detachMu.Unlock()

	detachBrokerConns(brokerConns, humanUnreg, botUnreg)
	for _, proc := range localProcs {
		stopClaudeProcessGracefully(proc, time.Second)
	}
	d.baseCancel()
	d.wg.Wait()
}
