package broker

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/version"
)

type queuedEvent struct {
	msg           wireMessage
	size          int
	onUndelivered func()
}

type serverConn struct {
	conn          net.Conn
	br            *bufio.Reader
	bw            *bufio.Writer
	useFastStdout bool
	writeMu       sync.Mutex
	eventMu       sync.Mutex
	eventBytes    int
	eventsClosed  bool
	eventCh       chan queuedEvent
	eventSpaceCh  chan struct{}
	done          chan struct{}
	closeOnce     sync.Once
	writerDone    chan struct{}
}

func newServerConn(conn net.Conn) *serverConn {
	return &serverConn{
		conn:         conn,
		br:           bufio.NewReaderSize(conn, 64*1024),
		bw:           bufio.NewWriterSize(conn, 64*1024),
		eventCh:      make(chan queuedEvent, eventChannelSize),
		eventSpaceCh: make(chan struct{}, 1),
		done:         make(chan struct{}),
		writerDone:   make(chan struct{}),
	}
}

func (sc *serverConn) Close() {
	sc.closeOnce.Do(func() {
		sc.eventMu.Lock()
		sc.eventsClosed = true
		sc.eventMu.Unlock()
		close(sc.done)
		_ = sc.conn.Close()
		sc.drainUndeliveredEvents()
	})
}

func (sc *serverConn) signalEventSpace() {
	select {
	case sc.eventSpaceCh <- struct{}{}:
	default:
	}
}

func (sc *serverConn) drainUndeliveredEvents() {
	var undelivered []queuedEvent
	sc.eventMu.Lock()
	for {
		select {
		case ev := <-sc.eventCh:
			sc.eventBytes -= ev.size
			if ev.onUndelivered != nil {
				undelivered = append(undelivered, ev)
			}
		default:
			goto drained
		}
	}
drained:
	if sc.eventBytes < 0 {
		sc.eventBytes = 0
	}
	sc.eventMu.Unlock()

	for _, ev := range undelivered {
		ev.onUndelivered()
	}
}

func (sc *serverConn) closeWrite() {
	sc.writeMu.Lock()
	if cw, ok := sc.conn.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
	sc.writeMu.Unlock()
}

func (sc *serverConn) writeSync(msg wireMessage) error {
	sc.writeMu.Lock()
	_ = sc.conn.SetWriteDeadline(time.Now().Add(connWriteTimeout))
	err := writeWireFrame(sc.bw, msg)
	if err == nil {
		err = sc.bw.Flush()
	}
	_ = sc.conn.SetWriteDeadline(time.Time{})
	sc.writeMu.Unlock()
	if err != nil && !isWireEncodeError(err) {
		sc.Close()
	}
	return err
}

func (sc *serverConn) writeEventBatch(first queuedEvent) bool {
	sc.writeMu.Lock()
	_ = sc.conn.SetWriteDeadline(time.Now().Add(connWriteTimeout))
	err := writeWireFrame(sc.bw, first.msg)
	if err != nil {
		_ = sc.conn.SetWriteDeadline(time.Time{})
		sc.writeMu.Unlock()
		if first.onUndelivered != nil {
			first.onUndelivered()
		}
		if !isWireEncodeError(err) {
			sc.Close()
			return false
		}
		return true
	}

	// Drain up to 31 immediately queued events into the same bufio.Writer buffer
	// before flushing so bursty streaming stdout coalesces UDS write syscalls.
	var pendingCallbacks []func()
	if first.onUndelivered != nil {
		pendingCallbacks = append(pendingCallbacks, first.onUndelivered)
	}
	for batch := 1; batch < 32; batch++ {
		select {
		case <-sc.done:
			goto flushNow
		case next := <-sc.eventCh:
			sc.eventMu.Lock()
			sc.eventBytes -= next.size
			if sc.eventBytes < 0 {
				sc.eventBytes = 0
			}
			sc.eventMu.Unlock()
			sc.signalEventSpace()
			if wErr := writeWireFrame(sc.bw, next.msg); wErr != nil {
				if next.onUndelivered != nil {
					next.onUndelivered()
				}
				if !isWireEncodeError(wErr) {
					_ = sc.conn.SetWriteDeadline(time.Time{})
					sc.writeMu.Unlock()
					for _, cb := range pendingCallbacks {
						cb()
					}
					sc.Close()
					return false
				}
				continue
			}
			if next.onUndelivered != nil {
				pendingCallbacks = append(pendingCallbacks, next.onUndelivered)
			}
		default:
			goto flushNow
		}
	}

flushNow:
	flushErr := sc.bw.Flush()
	_ = sc.conn.SetWriteDeadline(time.Time{})
	sc.writeMu.Unlock()
	if flushErr != nil {
		for _, cb := range pendingCallbacks {
			cb()
		}
		sc.Close()
		return false
	}
	return true
}

func (sc *serverConn) writeResp(reqID uint64, payload any, respErr error) error {
	msg := wireMessage{
		Type:  msgTypeResp,
		ReqID: reqID,
	}
	if respErr != nil {
		msg.Error = respErr.Error()
	} else if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			msg.Error = fmt.Sprintf("marshal response: %v", err)
		} else if len(raw) > MaxFrameBytes-1024 {
			msg.Error = fmt.Sprintf("response payload size %d exceeds max frame size %d", len(raw), MaxFrameBytes)
		} else {
			msg.Payload = raw
		}
	}
	return sc.writeSync(msg)
}

func (sc *serverConn) enqueueEvent(msg wireMessage) bool {
	return sc.enqueueEventWithCallback(msg, nil)
}

func (sc *serverConn) enqueueEventWithCallback(msg wireMessage, onUndelivered func()) bool {
	size := len(msg.Payload) + len(msg.fastLine) + len(msg.fastProcID) + 64
	ev := queuedEvent{
		msg:           msg,
		size:          size,
		onUndelivered: onUndelivered,
	}

	tryEnqueue := func() (enqueued bool, closed bool) {
		sc.eventMu.Lock()
		defer sc.eventMu.Unlock()
		if sc.eventsClosed {
			return false, true
		}
		// Always allow at least one in-flight event (e.g., a single up-to-16 MiB frame),
		// otherwise enforce maxEventQueueBytes strictly.
		if (sc.eventBytes > 0 && sc.eventBytes+size > maxEventQueueBytes) || len(sc.eventCh) >= cap(sc.eventCh) {
			return false, false
		}
		sc.eventBytes += size
		// Safe non-blocking send: only callers holding sc.eventMu ever send to sc.eventCh,
		// and len(sc.eventCh) < cap(sc.eventCh) was verified under sc.eventMu.
		sc.eventCh <- ev
		return true, false
	}

	deadline := time.Now().Add(eventEnqueueWait)
	for {
		if ok, closed := tryEnqueue(); ok {
			return true
		} else if closed {
			if onUndelivered != nil {
				onUndelivered()
			}
			return false
		}

		remaining := time.Until(deadline)
		if remaining <= 0 {
			sc.Close()
			if onUndelivered != nil {
				onUndelivered()
			}
			return false
		}

		timer := time.NewTimer(remaining)
		select {
		case <-sc.done:
			timer.Stop()
			if onUndelivered != nil {
				onUndelivered()
			}
			return false
		case <-sc.eventSpaceCh:
			timer.Stop()
		case <-timer.C:
			sc.Close()
			if onUndelivered != nil {
				onUndelivered()
			}
			return false
		}
	}
}

func (sc *serverConn) startEventWriter() {
	go func() {
		defer close(sc.writerDone)
		for {
			select {
			case <-sc.done:
				sc.drainUndeliveredEvents()
				return
			case ev := <-sc.eventCh:
				sc.eventMu.Lock()
				sc.eventBytes -= ev.size
				if sc.eventBytes < 0 {
					sc.eventBytes = 0
				}
				sc.eventMu.Unlock()
				sc.signalEventSpace()

				select {
				case <-sc.done:
					if ev.onUndelivered != nil {
						ev.onUndelivered()
					}
					sc.drainUndeliveredEvents()
					return
				default:
				}

				if !sc.writeEventBatch(ev) {
					sc.drainUndeliveredEvents()
					return
				}
			}
		}
	}()
}

func (s *Server) handleConn(raw net.Conn) {
	if err := verifyPeerUID(raw); err != nil {
		_ = raw.Close()
		return
	}

	sc := newServerConn(raw)
	defer sc.Close()

	_ = raw.SetReadDeadline(time.Now().Add(helloReadTimeout))
	firstMsg, err := readWireFrame(sc.br)
	if err != nil {
		return
	}
	_ = raw.SetReadDeadline(time.Time{})

	if firstMsg.Type != msgTypeHello {
		_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("expected %q as first frame, got %q", msgTypeHello, firstMsg.Type))
		return
	}
	var hello helloPayload
	if len(firstMsg.Payload) > 0 {
		if err := json.Unmarshal(firstMsg.Payload, &hello); err != nil {
			_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("invalid hello payload: %w", err))
			return
		}
	}
	if hello.ProtocolVersion != ProtocolVersion {
		_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("unsupported protocol_version %d (server supports %d)", hello.ProtocolVersion, ProtocolVersion))
		return
	}
	sc.useFastStdout = hasCapabilityToken(hello.Capabilities, CapabilityBinaryStdoutFrame)

	// Read-only status probes return a point-in-time BrokerStatus snapshot without
	// displacing the active controller connection, draining exited tombstones, or
	// mutating spawnEnvOverrides.
	if hello.ReadOnly {
		s.mu.Lock()
		if s.stopped {
			s.mu.Unlock()
			_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("broker shutting down"))
			return
		}
		ver := version.Current()
		status := BrokerStatus{
			ProtocolVersion: ProtocolVersion,
			BrokerPID:       os.Getpid(),
			StartedAt:       s.startedAt,
			BinaryVersion:   ver.Version,
			BinaryCommit:    ver.Commit,
			Capabilities:    CurrentCapabilities(),
			Procs:           s.snapshotProcsLocked(),
		}
		s.mu.Unlock()
		_ = sc.writeResp(firstMsg.ReqID, status, nil)
		return
	}

	shouldSyncSpawnEnv := hasCapabilityToken(hello.Capabilities, CapabilitySyncSpawnEnv) || len(hello.SpawnEnv) > 0
	var validatedSpawnEnv []string
	if shouldSyncSpawnEnv && len(hello.SpawnEnv) > 0 {
		validatedSpawnEnv, err = validateSyncableSpawnEnv(hello.SpawnEnv)
		if err != nil {
			_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("invalid hello spawn_env: %w", err))
			return
		}
	}

	// Atomically promote this connection to the single active controller.
	var oldConn *serverConn
	var tombstones []ExitedTombstone
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		_ = sc.writeResp(firstMsg.ReqID, nil, fmt.Errorf("broker shutting down"))
		return
	}
	oldConn = s.activeConn
	s.activeConn = sc
	s.connGen++
	s.disconnectedAt = time.Time{}
	if shouldSyncSpawnEnv {
		s.applySpawnEnvLocked(validatedSpawnEnv)
	}
	tombstones = s.tombstones
	s.tombstones = nil
	ver := version.Current()
	welcome := WelcomePayload{
		ProtocolVersion:  ProtocolVersion,
		BrokerPID:        os.Getpid(),
		StartedAt:        s.startedAt,
		BinaryVersion:    ver.Version,
		BinaryCommit:     ver.Commit,
		Capabilities:     CurrentCapabilities(),
		Procs:            s.snapshotProcsLocked(),
		ExitedTombstones: tombstones,
	}
	s.mu.Unlock()

	if oldConn != nil {
		oldConn.Close()
	}

	if err := sc.writeResp(firstMsg.ReqID, welcome, nil); err != nil {
		// Close sc and drain any events queued while welcome was in flight so any
		// queued proc.exited records its ExitedTombstone via onUndelivered.
		sc.Close()
		// Restore undelivered tombstones and clear activeConn if still ours.
		now := time.Now()
		s.mu.Lock()
		if len(tombstones) > 0 {
			combined := append(tombstones, s.tombstones...)
			if len(combined) > maxTombstones {
				combined = combined[len(combined)-maxTombstones:]
			}
			s.tombstones = combined
		}
		if s.activeConn == sc {
			s.activeConn = nil
			s.disconnectedAt = now
			if len(s.procs) == 0 {
				s.zeroProcsSince = now
			}
		}
		s.mu.Unlock()
		return
	}

	sc.startEventWriter()
	defer func() {
		sc.Close()
		<-sc.writerDone
		now := time.Now()
		s.mu.Lock()
		if s.activeConn == sc {
			s.activeConn = nil
			s.disconnectedAt = now
			if len(s.procs) == 0 {
				s.zeroProcsSince = now
			}
		}
		s.mu.Unlock()
	}()

	var readScratch []byte
	for {
		msg, err := readWireFrameInto(sc.br, &readScratch, nil)
		if err != nil {
			return
		}
		if !s.dispatchMessage(sc, msg) {
			return
		}
	}
}

func (s *Server) dispatchMessage(sc *serverConn, msg wireMessage) bool {
	checkResp := func(err error) bool {
		return err == nil || isWireEncodeError(err)
	}

	switch msg.Type {
	case msgTypeProcEnsure:
		var req EnsureProcRequest
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("decode proc.ensure: %w", err)))
		}
		snap, err := s.handleEnsureProc(req)
		return checkResp(sc.writeResp(msg.ReqID, snap, err))

	case msgTypeProcSetInit:
		var req setInitResultPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return true
		}
		if p := s.getProc(req.ProcID); p != nil {
			p.setInitResult(req.InitResult)
		}

	case msgTypeProcStdin:
		var req stdinPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return true
		}
		if p := s.getProc(req.ProcID); p != nil {
			rawLine := []byte(req.Line)
			if len(rawLine) == 0 && len(req.RawLine) > 0 {
				rawLine = req.RawLine
			}
			_ = p.writeStdin(sc.done, rawLine)
		}

	case msgTypeProcReplay:
		var req replayRequestPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("decode proc.replay: %w", err)))
		}
		p := s.getProc(req.ProcID)
		if p == nil {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("unknown proc_id %q", req.ProcID)))
		}
		res := p.buf.ReplaySince(req.AfterSeq)
		return checkResp(sc.writeResp(msg.ReqID, res, nil))

	case msgTypeProcAck:
		var req ackPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return true
		}
		if p := s.getProc(req.ProcID); p != nil {
			p.buf.Ack(req.Seq)
		}

	case msgTypeProcUpsertSess:
		var req upsertSessionPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return true
		}
		if strings.TrimSpace(req.SessionID) == "" {
			return true
		}
		if p := s.getProc(req.ProcID); p != nil {
			p.upsertSession(req.SessionID, req.Meta)
		}

	case msgTypeProcDeleteSess:
		var req deleteSessionPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return true
		}
		if p := s.getProc(req.ProcID); p != nil {
			p.deleteSession(req.SessionID)
		}

	case msgTypeProcKill:
		var req procIDPayload
		if err := json.Unmarshal(msg.Payload, &req); err != nil {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("decode proc.kill: %w", err)))
		}
		s.connWG.Add(1)
		go func(reqID uint64, procID string) {
			defer s.connWG.Done()
			err := s.handleKillProc(procID)
			_ = sc.writeResp(reqID, map[string]bool{"ok": true}, err)
		}(msg.ReqID, req.ProcID)

	case msgTypeBrokerStatus:
		s.mu.Lock()
		ver := version.Current()
		status := BrokerStatus{
			ProtocolVersion: ProtocolVersion,
			BrokerPID:       os.Getpid(),
			StartedAt:       s.startedAt,
			BinaryVersion:   ver.Version,
			BinaryCommit:    ver.Commit,
			Capabilities:    CurrentCapabilities(),
			Procs:           s.snapshotProcsLocked(),
		}
		s.mu.Unlock()
		return checkResp(sc.writeResp(msg.ReqID, status, nil))

	case msgTypeBrokerUpdateSpawnEnv:
		var req updateSpawnEnvPayload
		if len(msg.Payload) > 0 {
			if err := json.Unmarshal(msg.Payload, &req); err != nil {
				return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("decode broker.update_spawn_env: %w", err)))
			}
		}
		validated, err := validateSyncableSpawnEnv(req.SpawnEnv)
		if err != nil {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("invalid spawn_env: %w", err)))
		}
		s.mu.Lock()
		if s.stopped {
			s.mu.Unlock()
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("broker shutting down")))
		}
		s.applySpawnEnvLocked(validated)
		s.mu.Unlock()
		return checkResp(sc.writeResp(msg.ReqID, map[string]bool{"ok": true}, nil))

	case msgTypeBrokerKillAll:
		var req killAllPayload
		if len(msg.Payload) > 0 {
			if err := json.Unmarshal(msg.Payload, &req); err != nil {
				return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("decode broker.kill_all: %w", err)))
			}
		}
		s.connWG.Add(1)
		go func(reqID uint64, stopBroker bool) {
			defer s.connWG.Done()
			s.terminateAllProcs(context.Background())
			_ = sc.writeResp(reqID, map[string]bool{"ok": true}, nil)
			if stopBroker {
				sc.closeWrite()
				s.triggerStop()
			}
		}(msg.ReqID, req.StopBroker)

	default:
		if msg.ReqID > 0 {
			return checkResp(sc.writeResp(msg.ReqID, nil, fmt.Errorf("unknown broker message type %q", msg.Type)))
		}
	}
	return true
}
