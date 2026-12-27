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

type attachedBrokerState struct {
	procs      []broker.ProcSnapshot
	tombstones []broker.ExitedTombstone
	cursors    map[string]procReplayCursor
	botBroker  bool
}

type brokerConnReg struct {
	procID string
	conn   *jsonrpcConn
}

func syncBrokerUpsert(client *broker.Client, procID, sessionID string, raw json.RawMessage) {
	if client == nil || procID == "" || sessionID == "" || len(raw) == 0 {
		return
	}
	_ = client.UpsertSession(procID, sessionID, raw)
}

func connBrokerSeq(conn *jsonrpcConn) uint64 {
	if conn == nil || !conn.IsBrokerBacked() {
		return 0
	}
	return conn.AckedSeq()
}

func connDispatchBrokerSeq(conn *jsonrpcConn) uint64 {
	if conn == nil || !conn.IsBrokerBacked() {
		return 0
	}
	return conn.DispatchingSeq()
}

// applyActiveTurnSnapshotUpdate validates monotonicity and turn/cancel guards for
// hot-reload active-turn snapshot persistence and updates curSnap/lastLiveRev in place.
// Caller must hold the driver's mutex.
func applyActiveTurnSnapshotUpdate(
	conn *jsonrpcConn,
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
	conns []*jsonrpcConn,
	humanUnreg func(procID string, conn *jsonrpcConn),
	botUnreg func(procID string, conn *jsonrpcConn),
) {
	for _, conn := range conns {
		if conn == nil {
			continue
		}
		if conn.IsBrokerBacked() {
			unregisterBrokerConn(conn, humanUnreg, botUnreg)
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
	conn *jsonrpcConn,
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
		if key := canonicalJSONID(req.RawID); key != "" {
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
		key := canonicalJSONID(req.RawID)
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
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
	}
	if json.Unmarshal(line, &hdr) != nil {
		return ""
	}
	if !hasNonNullID(hdr.ID) || strings.TrimSpace(hdr.Method) == "" {
		return ""
	}
	return canonicalJSONID(hdr.ID)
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
