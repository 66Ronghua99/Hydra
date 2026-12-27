package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

const detachNonBrokerCloseTimeout = 5 * time.Second

// brokerProcConn abstracts a broker-hosted (or local) runtime process connection
// shared by JSON-RPC drivers (*jsonrpcConn) and lightweight NDJSON drivers (*claudeBrokerConn).
type brokerProcConn interface {
	IsBrokerBacked() bool
	IsBotBroker() bool
	BrokerClient() *broker.Client
	BrokerProcID() string
	InitialIDFloor() int64
	IsDetached() bool
	isDone() bool
	AckedSeq() uint64
	noteAckedSeq(seq uint64)
	LastDroppedFrames() uint64
	SetLastDroppedFrames(dropped uint64)
	noteSeq(seq uint64) bool
	AppendStderrLine(line string)
	DispatchingSeq() uint64
	InjectIncomingLine(line []byte)
	InjectIncomingLineWaitReady(line []byte) bool
	InjectIncomingLineWithSeq(seq uint64, line []byte) bool
	InjectIncomingLineWithSeqWaitReady(seq uint64, line []byte) bool
	TriggerRemoteExit(err error)
	Detach()
	Close(ctx context.Context) error
}

var _ brokerProcConn = (*jsonrpcConn)(nil)

type attachedBrokerState struct {
	procs      []broker.ProcSnapshot
	tombstones []broker.ExitedTombstone
	cursors    map[string]procReplayCursor
	botBroker  bool
}

type brokerConnReg struct {
	procID string
	conn   brokerProcConn
}

func unregisterBrokerProcConn(conn brokerProcConn, humanUnreg, botUnreg func(string, brokerProcConn)) {
	if conn == nil || !conn.IsBrokerBacked() {
		return
	}
	if jconn, ok := conn.(*jsonrpcConn); ok {
		var hFn, bFn func(string, *jsonrpcConn)
		if humanUnreg != nil {
			hFn = func(pid string, c *jsonrpcConn) { humanUnreg(pid, c) }
		}
		if botUnreg != nil {
			bFn = func(pid string, c *jsonrpcConn) { botUnreg(pid, c) }
		}
		unregisterBrokerConn(jconn, hFn, bFn)
		return
	}
	if conn.IsBotBroker() {
		if botUnreg != nil {
			botUnreg(conn.BrokerProcID(), conn)
		}
		return
	}
	if humanUnreg != nil {
		humanUnreg(conn.BrokerProcID(), conn)
	}
}

func syncBrokerUpsert(client *broker.Client, procID, sessionID string, raw json.RawMessage) {
	if client == nil || procID == "" || sessionID == "" || len(raw) == 0 {
		return
	}
	_ = client.UpsertSession(procID, sessionID, raw)
}

func connBrokerSeq(conn brokerProcConn) uint64 {
	if conn == nil || !conn.IsBrokerBacked() {
		return 0
	}
	return conn.AckedSeq()
}

func connDispatchBrokerSeq(conn brokerProcConn) uint64 {
	if conn == nil || !conn.IsBrokerBacked() {
		return 0
	}
	return conn.DispatchingSeq()
}

// applyActiveTurnSnapshotUpdate validates monotonicity and turn/cancel guards for
// hot-reload active-turn snapshot persistence and updates curSnap/lastLiveRev in place.
// Caller must hold the driver's mutex.
func applyActiveTurnSnapshotUpdate(
	conn brokerProcConn,
	activeTurn bool,
	pendingCancel bool,
	cancelledTurnID string,
	currentTurnID string,
	snap *ActiveTurnSnapshot,
	curSnap **ActiveTurnSnapshot,
	lastLiveRev *uint64,
) bool {
	if !activeTurn || snap == nil || conn == nil || !conn.IsBrokerBacked() || conn.IsDetached() {
		return false
	}
	if pendingCancel {
		return false
	}
	if cancelledTurnID != "" && cancelledTurnID == currentTurnID {
		return false
	}
	if snap.TurnID != "" {
		if cancelledTurnID != "" && snap.TurnID == cancelledTurnID {
			return false
		}
		if currentTurnID != "" && snap.TurnID != currentTurnID {
			return false
		}
	}
	if *curSnap == nil {
		if *lastLiveRev > 0 && snap.LiveRevision <= *lastLiveRev {
			return false
		}
	} else {
		if snap.LiveRevision < *lastLiveRev || snap.LiveRevision < (*curSnap).LiveRevision {
			return false
		}
		if snap.LiveRevision == (*curSnap).LiveRevision && snap.LastAckedBrokerSeq < (*curSnap).LastAckedBrokerSeq {
			return false
		}
	}
	cloned := cloneActiveTurnSnapshot(snap)
	cloned.SnapshotDroppedFrames = conn.LastDroppedFrames()
	*curSnap = cloned
	if cloned.LiveRevision > *lastLiveRev {
		*lastLiveRev = cloned.LiveRevision
	}
	return true
}

func filterBrokerProcsAndTombstones(
	agentType string,
	procs []broker.ProcSnapshot,
	tombstones []broker.ExitedTombstone,
) ([]broker.ProcSnapshot, []broker.ExitedTombstone) {
	var matchedProcs []broker.ProcSnapshot
	for _, p := range procs {
		if p.AgentType != agentType {
			continue
		}
		if len(bytes.TrimSpace(p.InitResult)) == 0 && len(p.Sessions) == 0 {
			continue
		}
		matchedProcs = append(matchedProcs, p)
	}
	var matchedTombstones []broker.ExitedTombstone
	for _, ts := range tombstones {
		if ts.AgentType == agentType {
			matchedTombstones = append(matchedTombstones, ts)
		}
	}
	return matchedProcs, matchedTombstones
}

// detachBrokerConns unregisters and detaches broker-backed connections while closing
// non-broker local child processes with a bounded 5s timeout. Caller must NOT hold
// any driver mutex.
func detachBrokerConns(
	conns []brokerProcConn,
	humanUnreg func(procID string, conn brokerProcConn),
	botUnreg func(procID string, conn brokerProcConn),
) {
	for _, conn := range conns {
		if conn == nil {
			continue
		}
		if conn.IsBrokerBacked() {
			unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
			conn.Detach()
		} else {
			closeCtx, cancel := context.WithTimeout(context.Background(), detachNonBrokerCloseTimeout)
			_ = conn.Close(closeCtx)
			cancel()
		}
	}
}

// replayBrokerProc replays buffered stdout frames and unanswered server requests for a
// single broker process and acknowledges the highest successfully dispatched sequence.
func replayBrokerProc(
	ctx context.Context,
	client *broker.Client,
	agentType string,
	procID string,
	conn brokerProcConn,
	cursor procReplayCursor,
	cb DriverCallbacks,
	isDetached func() bool,
) error {
	if conn == nil || conn.IsDetached() || isDetached() || conn.isDone() {
		return nil
	}

	res, err := client.Replay(ctx, procID, cursor.afterSeq)
	if err != nil {
		return err
	}
	if conn.IsDetached() || isDetached() || conn.isDone() {
		return nil
	}
	conn.SetLastDroppedFrames(res.DroppedFrames)

	if deltaDropped, reason := detectReplayDegradation(cursor, res); deltaDropped > 0 && cb.OnReplayDegraded != nil {
		for _, sid := range cursor.activeSessionIDs {
			if conn.IsDetached() || isDetached() || conn.isDone() {
				break
			}
			cb.OnReplayDegraded(SessionKey{AgentType: agentType, SessionID: sid}, deltaDropped, reason)
		}
	}

	pendingReqIDs := make(map[string]struct{}, len(res.PendingServerRequests))
	for _, req := range res.PendingServerRequests {
		if key := pendingServerRequestKey(req); key != "" {
			pendingReqIDs[key] = struct{}{}
		}
	}

	seenReqIDs := make(map[string]struct{})
	var ackedSeq uint64
	for _, f := range res.Frames {
		if conn.IsDetached() || isDetached() || conn.isDone() {
			break
		}
		if key := serverRequestIDKeyFromLine(f.Line); key != "" {
			if _, stillPending := pendingReqIDs[key]; !stillPending {
				if !conn.IsDetached() && !isDetached() && !conn.isDone() && conn.noteSeq(f.Seq) {
					conn.noteAckedSeq(f.Seq)
					if f.Seq > ackedSeq {
						ackedSeq = f.Seq
					}
				}
				continue
			}
			seenReqIDs[key] = struct{}{}
		}
		if sid := notificationSessionIDFromLine(f.Line); sid != "" {
			if floor := cursor.sessionReplayFloor[sid]; floor > 0 && f.Seq > 0 && f.Seq <= floor {
				if !conn.IsDetached() && !isDetached() && !conn.isDone() && conn.noteSeq(f.Seq) {
					conn.noteAckedSeq(f.Seq)
					if f.Seq > ackedSeq {
						ackedSeq = f.Seq
					}
				}
				continue
			}
		}
		if conn.InjectIncomingLineWithSeqWaitReady(f.Seq, f.Line) && !conn.IsDetached() && !isDetached() && !conn.isDone() {
			if f.Seq > ackedSeq {
				ackedSeq = f.Seq
			}
		}
	}
	for _, req := range res.PendingServerRequests {
		if conn.IsDetached() || isDetached() || conn.isDone() {
			break
		}
		key := pendingServerRequestKey(req)
		if key != "" {
			if _, seen := seenReqIDs[key]; seen {
				continue
			}
		}
		rawLine := pendingServerRequestRawLine(req)
		if len(rawLine) > 0 {
			conn.InjectIncomingLineWaitReady(rawLine)
		}
	}
	if ackedSeq > 0 && !conn.IsDetached() && !isDetached() && !conn.isDone() {
		_ = client.Ack(procID, ackedSeq)
	}
	return nil
}

func emitBrokerTombstones(
	agentType string,
	tombstones []broker.ExitedTombstone,
	cb DriverCallbacks,
	isDetached func() bool,
) {
	if isDetached() || cb.OnProcessExited == nil {
		return
	}
	for _, ts := range tombstones {
		if isDetached() {
			break
		}
		if len(ts.SessionIDs) == 0 {
			continue
		}
		var exitErr error = io.EOF
		if msg := strings.TrimSpace(ts.ExitErr); msg != "" {
			exitErr = errors.New(msg)
		}
		cb.OnProcessExited(agentType, ts.SessionIDs, exitErr)
	}
}

func serverRequestIDKeyFromLine(line []byte) string {
	var hdr struct {
		ID        json.RawMessage `json:"id"`
		Method    string          `json:"method"`
		Type      string          `json:"type"`
		RequestID string          `json:"request_id"`
	}
	if json.Unmarshal(line, &hdr) != nil {
		return ""
	}
	if hasNonNullID(hdr.ID) && strings.TrimSpace(hdr.Method) != "" {
		return canonicalJSONID(hdr.ID)
	}
	if !hasNonNullID(hdr.ID) && strings.TrimSpace(hdr.Method) == "" && strings.EqualFold(strings.TrimSpace(hdr.Type), "control_request") {
		if reqID := strings.TrimSpace(hdr.RequestID); reqID != "" {
			return "claude:" + reqID
		}
	}
	return ""
}

func pendingServerRequestKey(req broker.PendingServerRequest) string {
	if strings.EqualFold(strings.TrimSpace(req.Method), "control_request") {
		var reqID string
		if len(req.RawID) > 0 && json.Unmarshal(req.RawID, &reqID) == nil {
			if trimmed := strings.TrimSpace(reqID); trimmed != "" {
				return "claude:" + trimmed
			}
		}
		return serverRequestIDKeyFromLine(req.RawLine)
	}
	return canonicalJSONID(req.RawID)
}

func pendingServerRequestRawLine(req broker.PendingServerRequest) []byte {
	trimmed := bytes.TrimSpace(req.RawLine)
	if len(trimmed) > 0 {
		return trimmed
	}
	if !hasNonNullID(req.RawID) || strings.TrimSpace(req.Method) == "" {
		return nil
	}
	b, err := json.Marshal(struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params,omitempty"`
	}{
		JSONRPC: "2.0",
		ID:      req.RawID,
		Method:  req.Method,
		Params:  req.Params,
	})
	if err != nil {
		return nil
	}
	return b
}
