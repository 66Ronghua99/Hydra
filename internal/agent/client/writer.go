package client

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

const (
	highPriWriteQueueSize = 128
	bulkWriteQueueSize    = 64
)

type outboundFrame struct {
	ctx     context.Context
	msgType websocket.MessageType
	data    []byte
	done    chan error
}

type activeConn struct {
	conn         *websocket.Conn
	ctx          context.Context
	writeTimeout time.Duration
	lastRecvNano atomic.Int64

	// 2-lane control-priority writer: highPri (RPC responses, events, control)
	// strictly preempts bulk (HYB1/HYM1 binary chunks).
	highPri    chan outboundFrame
	bulk       chan outboundFrame
	writerDone chan struct{}

	// Optional test hook/gate for deterministic backpressure tests (nil in production).
	beforeWriteHook func()
	writeGate       atomic.Pointer[chan struct{}]

	closeReasonMu sync.Mutex
	closeReason   string
}

func newActiveConn(conn *websocket.Conn, ctx context.Context, wt time.Duration) *activeConn {
	ac := &activeConn{
		conn:         conn,
		ctx:          ctx,
		writeTimeout: wt,
		highPri:      make(chan outboundFrame, highPriWriteQueueSize),
		bulk:         make(chan outboundFrame, bulkWriteQueueSize),
		writerDone:   make(chan struct{}),
	}
	go ac.writeLoop()
	return ac
}

func (ac *activeConn) setCloseReason(reason string) {
	if reason == "" {
		return
	}
	ac.closeReasonMu.Lock()
	if ac.closeReason == "" {
		ac.closeReason = reason
	}
	ac.closeReasonMu.Unlock()
}

func (ac *activeConn) getCloseReason() string {
	ac.closeReasonMu.Lock()
	reason := ac.closeReason
	ac.closeReasonMu.Unlock()
	return reason
}

func (ac *activeConn) writeOne(f outboundFrame) {
	if gatePtr := ac.writeGate.Load(); gatePtr != nil {
		baseCtx := ac.ctx
		if baseCtx == nil {
			baseCtx = context.Background()
		}
		select {
		case <-*gatePtr:
		case <-baseCtx.Done():
			if f.done != nil {
				f.done <- baseCtx.Err()
			}
			return
		}
	}
	if ac.beforeWriteHook != nil {
		ac.beforeWriteHook()
	}
	if f.ctx != nil && f.ctx.Err() != nil {
		if f.done != nil {
			f.done <- f.ctx.Err()
		}
		return
	}
	if ac.ctx != nil && ac.ctx.Err() != nil {
		if f.done != nil {
			f.done <- ac.ctx.Err()
		}
		return
	}
	baseCtx := ac.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	wt := ac.writeTimeout
	if wt <= 0 {
		wt = writeTimeout
	}
	wctx, cancel := context.WithTimeout(baseCtx, wt)
	err := ac.conn.Write(wctx, f.msgType, f.data)
	cancel()
	if err != nil {
		if (ac.ctx == nil || ac.ctx.Err() == nil) && (f.ctx == nil || f.ctx.Err() == nil) {
			ac.setCloseReason(fmt.Sprintf("write error: %v", err))
		}
	}
	if f.done != nil {
		f.done <- err
	}
}

func (ac *activeConn) writeLoop() {
	defer close(ac.writerDone)
	baseCtx := ac.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	for {
		// Priority drain: always serve highPri control/RPC/event frames before bulk.
		select {
		case <-baseCtx.Done():
			return
		case f := <-ac.highPri:
			ac.writeOne(f)
			continue
		default:
		}
		select {
		case <-baseCtx.Done():
			return
		case f := <-ac.highPri:
			ac.writeOne(f)
		case f := <-ac.bulk:
			ac.writeOne(f)
		}
	}
}

func (ac *activeConn) enqueue(ctx context.Context, lane chan outboundFrame, msgType websocket.MessageType, data []byte) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if ac.ctx != nil && ac.ctx.Err() != nil {
		return ac.ctx.Err()
	}
	baseCtx := ac.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	done := make(chan error, 1)
	item := outboundFrame{ctx: ctx, msgType: msgType, data: data, done: done}

	var callerDone <-chan struct{}
	if ctx != nil {
		callerDone = ctx.Done()
	}
	select {
	case lane <- item:
	case <-callerDone:
		return ctx.Err()
	case <-baseCtx.Done():
		return baseCtx.Err()
	}

	select {
	case err := <-done:
		return err
	case <-callerDone:
		return ctx.Err()
	case <-baseCtx.Done():
		return baseCtx.Err()
	}
}

func (ac *activeConn) tryEnqueue(msgType websocket.MessageType, data []byte) bool {
	if ac == nil || (ac.ctx != nil && ac.ctx.Err() != nil) {
		return false
	}
	select {
	case ac.highPri <- outboundFrame{msgType: msgType, data: data}:
		return true
	default:
		return false
	}
}

func (tc *TunnelClient) broadcastFrame(ctx context.Context, f protocol.WireFrame) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	b, err := marshalNoEscape(f)
	if err != nil {
		return err
	}

	tc.mu.Lock()
	hubAC := tc.active
	var peerACs []*activeConn
	if len(tc.peerConns) > 0 {
		peerACs = make([]*activeConn, 0, len(tc.peerConns))
		for ps := range tc.peerConns {
			if ps.ac != nil {
				peerACs = append(peerACs, ps.ac)
			}
		}
	}
	tc.mu.Unlock()

	if hubAC == nil && len(peerACs) == 0 {
		return fmt.Errorf("tunnel not connected")
	}

	// Preserve exact legacy Hub-only caller-context cancellation semantics when no P2P peers are connected.
	if hubAC != nil && len(peerACs) == 0 {
		return hubAC.enqueue(ctx, hubAC.highPri, websocket.MessageText, b)
	}

	enqueued := 0
	if hubAC != nil && hubAC.tryEnqueue(websocket.MessageText, b) {
		enqueued++
	}
	for _, ac := range peerACs {
		if ac.tryEnqueue(websocket.MessageText, b) {
			enqueued++
		}
	}
	if enqueued == 0 {
		return fmt.Errorf("outbound event queues saturated")
	}
	return nil
}

func (tc *TunnelClient) writeFrame(ctx context.Context, f protocol.WireFrame) error {
	tc.mu.Lock()
	ac := tc.active
	tc.mu.Unlock()
	if ac == nil {
		return fmt.Errorf("tunnel not connected")
	}
	return tc.writeFrameTo(ctx, ac, f)
}

func (tc *TunnelClient) writeFrameTo(ctx context.Context, ac *activeConn, f protocol.WireFrame) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if ac.ctx != nil && ac.ctx.Err() != nil {
		return ac.ctx.Err()
	}
	b, err := marshalNoEscape(f)
	if err != nil {
		return err
	}
	return ac.enqueue(ctx, ac.highPri, websocket.MessageText, b)
}

func (tc *TunnelClient) writeBinaryTo(ctx context.Context, ac *activeConn, data []byte) error {
	return ac.enqueue(ctx, ac.bulk, websocket.MessageBinary, data)
}

// PauseActiveWritesForTest pauses the active connection's 2-lane writeLoop
// until the returned resume callback is invoked. Used by backpressure and
// cancellation unit tests.
func (tc *TunnelClient) PauseActiveWritesForTest() func() {
	tc.mu.Lock()
	ac := tc.active
	tc.mu.Unlock()
	if ac == nil {
		return func() {}
	}
	ch := make(chan struct{})
	ac.writeGate.Store(&ch)
	var once sync.Once
	return func() {
		once.Do(func() {
			ac.writeGate.Store(nil)
			close(ch)
		})
	}
}

// ActiveConnForTest returns an opaque handle identifying the current active
// WebSocket connection (nil if disconnected), for connection-survival assertions.
func (tc *TunnelClient) ActiveConnForTest() any {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	if tc.active == nil {
		return nil
	}
	return tc.active
}
