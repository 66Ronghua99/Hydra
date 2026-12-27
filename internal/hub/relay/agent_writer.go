package relay

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

type outboundAgentFrame struct {
	msgType websocket.MessageType
	data    []byte
	done    chan error
}

type compiledCapabilities struct {
	readSet  map[string]struct{}
	writeSet map[string]struct{}
	timeouts map[string]time.Duration
}

func compileAgentCapabilities(caps *protocol.AgentCapabilities) *compiledCapabilities {
	if caps == nil {
		return nil
	}
	cc := &compiledCapabilities{
		readSet:  make(map[string]struct{}, min(len(caps.ReadActions), maxDeclaredCapabilities)),
		writeSet: make(map[string]struct{}, min(len(caps.WriteActions), maxDeclaredCapabilities)),
		timeouts: make(map[string]time.Duration, min(len(caps.ActionTimeouts), maxDeclaredTimeouts)),
	}
	for _, a := range caps.ReadActions {
		if len(cc.readSet) >= maxDeclaredCapabilities {
			break
		}
		if isValidActionName(a) && !isHubOnlyAction(a) {
			cc.readSet[a] = struct{}{}
		}
	}
	for _, a := range caps.WriteActions {
		if len(cc.writeSet) >= maxDeclaredCapabilities {
			break
		}
		if isValidActionName(a) && !isHubOnlyAction(a) {
			cc.writeSet[a] = struct{}{}
			delete(cc.readSet, a) // write classification always wins if duplicated
		}
	}
	for a, sec := range caps.ActionTimeouts {
		if len(cc.timeouts) >= maxDeclaredTimeouts {
			break
		}
		if !isValidActionName(a) || isHubOnlyAction(a) || sec <= 0 {
			continue
		}
		d := time.Duration(sec) * time.Second
		if d < minCapabilityRPCTimeout {
			d = minCapabilityRPCTimeout
		}
		if d > selfUpdateRPCTimeout {
			d = selfUpdateRPCTimeout
		}
		cc.timeouts[a] = d
	}
	return cc
}

func (mc *machineConn) writeOne(f outboundAgentFrame) {
	if mc.isClosed() {
		if f.done != nil {
			f.done <- errMachineDisconnected
		}
		return
	}
	baseCtx := mc.connCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	wt := mc.writeTimeout
	if wt <= 0 {
		wt = agentWriteTimeout
	}
	wctx, cancel := context.WithTimeout(baseCtx, wt)
	err := mc.conn.Write(wctx, f.msgType, f.data)
	cancel()
	if err != nil {
		if !mc.isClosed() && (mc.connCtx == nil || mc.connCtx.Err() == nil) {
			mc.setDisconnectReason("write error: " + sanitizeLogText(err.Error(), 160))
		}
	}
	if f.done != nil {
		f.done <- err
	}
}

// writeLoop is the single writer goroutine per agent tunnel. It drains highPri
// (RPC requests, stream ACKs/cancels, control frames) strictly ahead of bulk.
func (mc *machineConn) writeLoop() {
	defer close(mc.writerDone)
	baseCtx := mc.connCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	for {
		select {
		case <-mc.closed:
			return
		case <-baseCtx.Done():
			return
		case f := <-mc.highPri:
			mc.writeOne(f)
			continue
		default:
		}
		select {
		case <-mc.closed:
			return
		case <-baseCtx.Done():
			return
		case f := <-mc.highPri:
			mc.writeOne(f)
		case f := <-mc.bulk:
			mc.writeOne(f)
		}
	}
}

func (mc *machineConn) sendFrame(frame protocol.WireFrame) error {
	b, err := marshalNoEscape(frame)
	if err != nil {
		return err
	}
	return mc.enqueueWrite(mc.highPri, websocket.MessageText, b)
}

func (mc *machineConn) enqueueWrite(lane chan outboundAgentFrame, msgType websocket.MessageType, data []byte) error {
	if mc.isClosed() {
		return errors.New("machine connection closed")
	}
	baseCtx := mc.connCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	// Fallback for synthetic unit-test machineConns constructed without writeLoop.
	if lane == nil {
		wt := mc.writeTimeout
		if wt <= 0 {
			wt = agentWriteTimeout
		}
		wctx, cancel := context.WithTimeout(baseCtx, wt)
		defer cancel()
		return mc.conn.Write(wctx, msgType, data)
	}
	done := make(chan error, 1)
	item := outboundAgentFrame{msgType: msgType, data: data, done: done}
	select {
	case lane <- item:
	case <-mc.closed:
		return errors.New("machine connection closed")
	case <-baseCtx.Done():
		return baseCtx.Err()
	}
	select {
	case err := <-done:
		return err
	case <-mc.closed:
		return errors.New("machine connection closed")
	case <-baseCtx.Done():
		return baseCtx.Err()
	}
}

func (mc *machineConn) callRPC(ctx context.Context, action string, payload json.RawMessage) (protocol.WireFrame, error) {
	if err := ctx.Err(); err != nil {
		return protocol.WireFrame{}, err
	}
	select {
	case <-mc.closed:
		return protocol.WireFrame{}, errMachineDisconnected
	default:
	}

	reqID := uuid.NewString()
	ch := make(chan protocol.WireFrame, 1)
	mc.pendMu.Lock()
	mc.pending[reqID] = ch
	mc.pendMu.Unlock()
	defer func() {
		mc.pendMu.Lock()
		delete(mc.pending, reqID)
		mc.pendMu.Unlock()
	}()

	err := mc.sendFrame(protocol.WireFrame{
		Type:      protocol.FrameTypeRPCRequest,
		ID:        reqID,
		Action:    action,
		MachineID: mc.id,
		Payload:   payload,
	})
	if err != nil {
		select {
		case <-mc.closed:
			return protocol.WireFrame{}, errMachineDisconnected
		default:
			return protocol.WireFrame{}, err
		}
	}

	select {
	case resp := <-ch:
		return resp, nil
	case <-mc.closed:
		return protocol.WireFrame{}, errMachineDisconnected
	case <-ctx.Done():
		return protocol.WireFrame{}, ctx.Err()
	}
}
