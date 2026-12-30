package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

var _ brokerProcConn = (*claudeBrokerConn)(nil)

// claudeBrokerConn is a lightweight brokerProcConn for Claude Code stream-json
// child processes hosted by runtime-broker. It avoids JSON-RPC dispatch overhead
// on high-frequency text_delta frames while participating uniformly in broker
// sequencing, replay, acknowledgement, and hot-reload detach/reattach.
type claudeBrokerConn struct {
	client    *broker.Client
	procID    string
	botBroker bool

	onLine func(line []byte)
	onExit func(err error)

	lastSeq           atomic.Uint64
	ackedSeq          atomic.Uint64
	dispatchingSeq    atomic.Uint64
	lastDroppedFrames atomic.Uint64
	minInstanceID     atomic.Uint64
	instanceID        atomic.Uint64
	detached          atomic.Bool

	stderrMu  sync.Mutex
	stderrBuf bytes.Buffer

	doneMu  sync.Mutex
	done    chan struct{}
	doneErr error
	closed  bool
}

func newClaudeBrokerConn(
	client *broker.Client,
	procID string,
	botBroker bool,
	stderrTail string,
	onLine func(line []byte),
	onExit func(err error),
) *claudeBrokerConn {
	c := &claudeBrokerConn{
		client:    client,
		procID:    procID,
		botBroker: botBroker,
		onLine:    onLine,
		onExit:    onExit,
		done:      make(chan struct{}),
	}
	if trimmed := strings.TrimSpace(stderrTail); trimmed != "" {
		c.AppendStderrLine(trimmed)
	}
	return c
}

func (c *claudeBrokerConn) Done() <-chan struct{} {
	return c.done
}

func (c *claudeBrokerConn) IsBrokerBacked() bool {
	return c != nil && c.client != nil
}

func (c *claudeBrokerConn) IsBotBroker() bool {
	return c != nil && c.botBroker
}

func (c *claudeBrokerConn) BrokerClient() *broker.Client {
	if c == nil {
		return nil
	}
	return c.client
}

func (c *claudeBrokerConn) BrokerProcID() string {
	if c == nil {
		return ""
	}
	return c.procID
}

// SetMinBrokerInstanceID fences this connection against delayed proc.exited
// events from earlier broker instances (<= minID) before EnsureProc returns.
func (c *claudeBrokerConn) SetMinBrokerInstanceID(minID uint64) {
	if c == nil || minID == 0 {
		return
	}
	c.minInstanceID.Store(minID)
}

// SetBrokerInstanceID binds this connection to the concrete broker-assigned
// process instance returned by EnsureProc or AttachFromBroker.
func (c *claudeBrokerConn) SetBrokerInstanceID(id uint64) {
	if c == nil || id == 0 {
		return
	}
	c.instanceID.Store(id)
}

// MatchesExitInstance reports whether a proc.exited event with exitInstanceID
// belongs to this connection's broker process instance (0 preserves compatibility
// with older brokers that omit instance_id).
func (c *claudeBrokerConn) MatchesExitInstance(exitInstanceID uint64) bool {
	if c == nil || exitInstanceID == 0 {
		return true
	}
	if bound := c.instanceID.Load(); bound != 0 {
		return exitInstanceID == bound
	}
	return exitInstanceID > c.minInstanceID.Load()
}

func (c *claudeBrokerConn) InitialIDFloor() int64 {
	return 0
}

func (c *claudeBrokerConn) IsDetached() bool {
	return c != nil && c.detached.Load()
}

func (c *claudeBrokerConn) isDone() bool {
	if c == nil {
		return true
	}
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

func (c *claudeBrokerConn) AckedSeq() uint64 {
	if c == nil {
		return 0
	}
	return c.ackedSeq.Load()
}

func (c *claudeBrokerConn) noteAckedSeq(seq uint64) {
	if c == nil || seq == 0 {
		return
	}
	for {
		cur := c.ackedSeq.Load()
		if seq <= cur {
			return
		}
		if c.ackedSeq.CompareAndSwap(cur, seq) {
			return
		}
	}
}

func (c *claudeBrokerConn) LastDroppedFrames() uint64 {
	if c == nil {
		return 0
	}
	return c.lastDroppedFrames.Load()
}

func (c *claudeBrokerConn) SetLastDroppedFrames(dropped uint64) {
	if c == nil {
		return
	}
	for {
		cur := c.lastDroppedFrames.Load()
		if dropped <= cur {
			return
		}
		if c.lastDroppedFrames.CompareAndSwap(cur, dropped) {
			return
		}
	}
}

func (c *claudeBrokerConn) noteSeq(seq uint64) bool {
	if c == nil {
		return false
	}
	if seq == 0 {
		return true
	}
	for {
		cur := c.lastSeq.Load()
		if seq <= cur {
			return false
		}
		if c.lastSeq.CompareAndSwap(cur, seq) {
			return true
		}
	}
}

func (c *claudeBrokerConn) DispatchingSeq() uint64 {
	if c == nil {
		return 0
	}
	return c.dispatchingSeq.Load()
}

func (c *claudeBrokerConn) AppendStderrLine(line string) {
	trimmed := strings.TrimSpace(line)
	if c == nil || trimmed == "" {
		return
	}
	c.stderrMu.Lock()
	if c.stderrBuf.Len() > 0 {
		c.stderrBuf.WriteByte('\n')
	}
	c.stderrBuf.WriteString(trimmed)
	if c.stderrBuf.Len() > claudeMaxStderrTailBytes {
		excess := c.stderrBuf.Len() - claudeMaxStderrTailBytes
		c.stderrBuf.Next(excess)
	}
	c.stderrMu.Unlock()
}

func (c *claudeBrokerConn) StderrTail() string {
	if c == nil {
		return ""
	}
	c.stderrMu.Lock()
	defer c.stderrMu.Unlock()
	return strings.TrimSpace(c.stderrBuf.String())
}

func (c *claudeBrokerConn) WriteJSONLine(v any) error {
	if c == nil || c.client == nil {
		return fmt.Errorf("claude broker process is not running")
	}
	if c.IsDetached() || c.isDone() {
		return fmt.Errorf("claude broker connection is closed")
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.client.SendStdin(c.procID, b)
}

func (c *claudeBrokerConn) InjectIncomingLine(line []byte) {
	if c == nil || c.IsDetached() || c.isDone() {
		return
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return
	}
	if c.onLine != nil {
		c.onLine(trimmed)
	}
}

func (c *claudeBrokerConn) InjectIncomingLineWaitReady(line []byte) bool {
	if c == nil || c.IsDetached() || c.isDone() {
		return false
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return false
	}
	if c.onLine != nil {
		c.onLine(trimmed)
	}
	return !c.IsDetached() && !c.isDone()
}

func (c *claudeBrokerConn) InjectIncomingLineWithSeq(seq uint64, line []byte) bool {
	return c.injectIncomingLineWithSeq(seq, line)
}

func (c *claudeBrokerConn) InjectIncomingLineWithSeqWaitReady(seq uint64, line []byte) bool {
	return c.injectIncomingLineWithSeq(seq, line)
}

func (c *claudeBrokerConn) injectIncomingLineWithSeq(seq uint64, line []byte) bool {
	if c == nil || c.IsDetached() || c.isDone() {
		return false
	}
	if !c.noteSeq(seq) {
		return false
	}
	if seq > 0 {
		c.dispatchingSeq.Store(seq)
		defer c.dispatchingSeq.Store(0)
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) > 0 && c.onLine != nil {
		c.onLine(trimmed)
	}
	if c.IsDetached() || c.isDone() {
		return false
	}
	if seq > 0 {
		c.noteAckedSeq(seq)
	}
	return true
}

func (c *claudeBrokerConn) TriggerRemoteExit(err error) {
	c.finishRemote(err, true)
}

func (c *claudeBrokerConn) Detach() {
	if c == nil {
		return
	}
	c.detached.Store(true)
	c.finishRemote(nil, false)
}

func (c *claudeBrokerConn) Close(_ context.Context) error {
	c.Detach()
	return nil
}

func (c *claudeBrokerConn) ExitErr() error {
	if c == nil {
		return nil
	}
	c.doneMu.Lock()
	defer c.doneMu.Unlock()
	return c.doneErr
}

func (c *claudeBrokerConn) finishRemote(err error, emitExit bool) {
	if c == nil {
		return
	}
	c.doneMu.Lock()
	if c.closed {
		c.doneMu.Unlock()
		return
	}
	c.closed = true
	c.doneErr = err
	close(c.done)
	c.doneMu.Unlock()
	if emitExit && c.onExit != nil {
		c.onExit(err)
	}
}
