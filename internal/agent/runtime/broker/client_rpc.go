package broker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// EnsureProc ensures a broker-managed CLI process matching req is running.
func (c *Client) EnsureProc(ctx context.Context, req EnsureProcRequest) (*ProcSnapshot, error) {
	var snap ProcSnapshot
	if err := c.call(ctx, msgTypeProcEnsure, req, &snap); err != nil {
		return nil, err
	}
	return &snap, nil
}

// SetInitResult caches the JSON-RPC initialize result on the broker for reconnects.
func (c *Client) SetInitResult(procID string, initResult json.RawMessage) error {
	trimmed := bytes.TrimSpace(initResult)
	if len(trimmed) > 0 && !json.Valid(trimmed) {
		return fmt.Errorf("initResult must be valid JSON")
	}
	return c.sendOneWay(msgTypeProcSetInit, setInitResultPayload{
		ProcID:     procID,
		InitResult: cloneRaw(trimmed),
	})
}

// SendStdin forwards a single JSON-RPC or stream-json line to the managed child process's stdin.
func (c *Client) SendStdin(procID string, line []byte) error {
	trimmed := bytes.TrimRight(line, "\r\n")
	payload := stdinPayload{ProcID: procID}
	if len(trimmed) > 0 && json.Valid(trimmed) {
		payload.Line = cloneRaw(trimmed)
	} else {
		payload.RawLine = append([]byte(nil), trimmed...)
	}
	return c.sendOneWay(msgTypeProcStdin, payload)
}

// Replay requests buffered stdout frames after afterSeq and all unanswered server requests.
func (c *Client) Replay(ctx context.Context, procID string, afterSeq uint64) (*ReplayResult, error) {
	var res ReplayResult
	if err := c.call(ctx, msgTypeProcReplay, replayRequestPayload{
		ProcID:   procID,
		AfterSeq: afterSeq,
	}, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

// Ack immediately acknowledges all buffered frames up to seq for procID.
func (c *Client) Ack(procID string, seq uint64) error {
	if seq == 0 {
		return nil
	}
	c.ackMu.Lock()
	if cur, ok := c.pendingAcks[procID]; ok && cur <= seq {
		delete(c.pendingAcks, procID)
	}
	c.ackMu.Unlock()

	return c.sendOneWay(msgTypeProcAck, ackPayload{
		ProcID: procID,
		Seq:    seq,
	})
}

// UpsertSession records or updates session metadata on the broker for reconnect recovery.
func (c *Client) UpsertSession(procID, sessionID string, meta json.RawMessage) error {
	if strings.TrimSpace(sessionID) == "" {
		return fmt.Errorf("session_id is required")
	}
	trimmed := bytes.TrimSpace(meta)
	if len(trimmed) == 0 {
		trimmed = json.RawMessage("{}")
	}
	if !json.Valid(trimmed) {
		return fmt.Errorf("session meta must be valid JSON")
	}
	return c.sendOneWay(msgTypeProcUpsertSess, upsertSessionPayload{
		ProcID:    procID,
		SessionID: sessionID,
		Meta:      cloneRaw(trimmed),
	})
}

// DeleteSession removes tracked session metadata from the broker.
func (c *Client) DeleteSession(procID, sessionID string) error {
	return c.sendOneWay(msgTypeProcDeleteSess, deleteSessionPayload{
		ProcID:    procID,
		SessionID: sessionID,
	})
}

// KillProc terminates a single broker-managed CLI process group.
func (c *Client) KillProc(ctx context.Context, procID string) error {
	return c.call(ctx, msgTypeProcKill, procIDPayload{ProcID: procID}, nil)
}

// Status returns the current broker status and snapshots of all live processes.
func (c *Client) Status(ctx context.Context) (*BrokerStatus, error) {
	var status BrokerStatus
	if err := c.call(ctx, msgTypeBrokerStatus, nil, &status); err != nil {
		return nil, err
	}
	return &status, nil
}

// UpdateSpawnEnv pushes updated allowlisted spawn environment variables (PATH
// and controlled proxy variables) to a running broker for future child spawns
// without disturbing any live managed processes.
func (c *Client) UpdateSpawnEnv(ctx context.Context, env []string) error {
	if c == nil {
		return fmt.Errorf("broker client is nil")
	}
	if !c.HasCapability(CapabilitySyncSpawnEnv) {
		return fmt.Errorf("%w: %s", ErrUnsupportedCapability, CapabilitySyncSpawnEnv)
	}
	return c.call(ctx, msgTypeBrokerUpdateSpawnEnv, updateSpawnEnvPayload{
		SpawnEnv: append([]string(nil), env...),
	}, nil)
}

// KillAll terminates all managed CLI process groups and optionally stops the broker itself.
func (c *Client) KillAll(ctx context.Context, stopBroker bool) error {
	return c.call(ctx, msgTypeBrokerKillAll, killAllPayload{StopBroker: stopBroker}, nil)
}

func (c *Client) call(ctx context.Context, msgType string, payload any, out any) error {
	if ctx == nil {
		ctx = context.Background()
	}
	var rawPayload json.RawMessage
	if payload != nil {
		var err error
		rawPayload, err = json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("marshal %s: %w", msgType, err)
		}
	}

	reqID := c.nextReq.Add(1)
	ch := make(chan wireMessage, 1)

	c.pendingMu.Lock()
	if c.closed {
		c.pendingMu.Unlock()
		return fmt.Errorf("broker client closed")
	}
	c.pending[reqID] = ch
	c.pendingMu.Unlock()

	cleanup := func() {
		c.pendingMu.Lock()
		delete(c.pending, reqID)
		c.pendingMu.Unlock()
	}

	if err := c.writeFrame(wireMessage{
		Type:    msgType,
		ReqID:   reqID,
		Payload: rawPayload,
	}); err != nil {
		cleanup()
		return err
	}

	// Wait on ch directly instead of racing against c.done: readLoop always
	// calls failAllPending() (closing every unanswered pending channel) before
	// closing c.done, so a response delivered right before EOF (e.g.
	// broker.kill_all with stop_broker=true) must never be shadowed by c.done.
	select {
	case resp, ok := <-ch:
		if !ok {
			return fmt.Errorf("broker connection closed during %s", msgType)
		}
		if resp.Error != "" {
			return errors.New(resp.Error)
		}
		if out != nil && len(resp.Payload) > 0 && !bytes.Equal(bytes.TrimSpace(resp.Payload), []byte("null")) {
			if err := json.Unmarshal(resp.Payload, out); err != nil {
				return fmt.Errorf("decode %s response: %w", msgType, err)
			}
		}
		return nil
	case <-ctx.Done():
		cleanup()
		return ctx.Err()
	}
}

func (c *Client) sendOneWay(msgType string, payload any) error {
	var rawPayload json.RawMessage
	if payload != nil {
		var err error
		rawPayload, err = json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("marshal %s: %w", msgType, err)
		}
	}
	return c.writeFrame(wireMessage{
		Type:    msgType,
		Payload: rawPayload,
	})
}

func (c *Client) writeFrame(msg wireMessage) error {
	return c.writeFrameWithTimeout(msg, connWriteTimeout)
}

func (c *Client) writeFrameWithTimeout(msg wireMessage, timeout time.Duration) error {
	c.writeMu.Lock()
	if c.bw == nil && c.conn != nil {
		c.bw = bufio.NewWriterSize(c.conn, 64*1024)
	}
	_ = c.conn.SetWriteDeadline(time.Now().Add(timeout))
	err := writeWireFrame(c.bw, msg)
	if err == nil {
		err = c.bw.Flush()
	}
	_ = c.conn.SetWriteDeadline(time.Time{})
	c.writeMu.Unlock()
	if err != nil && !isWireEncodeError(err) {
		_ = c.closeConn()
	}
	return err
}

// RecordAck schedules a batched acknowledgement up to seq for procID.
// Callers using ClientHandlers.ManualAck must invoke RecordAck (or Ack) once a
// received stdout frame has actually been dispatched.
func (c *Client) RecordAck(procID string, seq uint64) {
	c.recordBatchedAck(procID, seq)
}

func (c *Client) recordBatchedAck(procID string, seq uint64) {
	if strings.TrimSpace(procID) == "" || seq == 0 {
		return
	}
	c.ackMu.Lock()
	if seq > c.pendingAcks[procID] {
		c.pendingAcks[procID] = seq
	}
	c.unackedCount++
	shouldWake := c.unackedCount >= ackFlushBatchCount
	c.ackMu.Unlock()

	if shouldWake {
		select {
		case c.ackWakeCh <- struct{}{}:
		default:
		}
	}
}

func (c *Client) ackLoop() {
	defer close(c.ackDoneCh)
	ticker := time.NewTicker(ackFlushInterval)
	defer ticker.Stop()

	for {
		select {
		case <-c.ackStopCh:
			return
		case <-c.done:
			return
		case <-ticker.C:
			c.flushAcksBestEffort()
		case <-c.ackWakeCh:
			c.flushAcksBestEffort()
		}
	}
}

func (c *Client) flushAcksBestEffort() {
	c.flushAcksWithTimeout(connWriteTimeout)
}

func (c *Client) flushAcksWithTimeout(timeout time.Duration) {
	c.ackMu.Lock()
	if len(c.pendingAcks) == 0 {
		c.unackedCount = 0
		c.ackMu.Unlock()
		return
	}
	batch := c.pendingAcks
	c.pendingAcks = make(map[string]uint64)
	c.unackedCount = 0
	c.ackMu.Unlock()

	for procID, seq := range batch {
		if seq == 0 {
			continue
		}
		rawPayload, err := json.Marshal(ackPayload{
			ProcID: procID,
			Seq:    seq,
		})
		if err != nil {
			continue
		}
		if err := c.writeFrameWithTimeout(wireMessage{
			Type:    msgTypeProcAck,
			Payload: rawPayload,
		}, timeout); err != nil {
			return
		}
	}
}

func (c *Client) failAllPending() {
	c.pendingMu.Lock()
	c.closed = true
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
	c.pendingMu.Unlock()
}
