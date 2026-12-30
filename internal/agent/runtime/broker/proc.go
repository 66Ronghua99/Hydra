package broker

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
)

type managedProc struct {
	procID     string
	instanceID uint64
	agentType  string
	appDataDir string
	binary     string

	cmd       *exec.Cmd
	pg        *procutil.ProcessGroup
	pid       int
	startedAt int64
	stdin     io.WriteCloser
	stdout    io.ReadCloser
	stderr    io.ReadCloser

	buf *tieredBuffer

	stdinCh       chan []byte
	stdinStopCh   chan struct{}
	stdinStopOnce sync.Once
	stderrDone    chan struct{}
	done          chan struct{}
	killOnce      sync.Once
	lastStdoutAt  atomic.Int64

	mu              sync.Mutex
	initResult      json.RawMessage
	sessions        map[string]json.RawMessage
	sessionsBytes   int
	stderrBuf       bytes.Buffer
	intentionalKill bool
}

func startManagedProc(spec resolvedSpawnSpec, baseEnv []string) (*managedProc, error) {
	cmd := exec.Command(spec.Binary, spec.Args...)
	if spec.WorkDir != "" {
		cmd.Dir = spec.WorkDir
	}
	if len(baseEnv) == 0 {
		baseEnv = os.Environ()
	}
	cmd.Env = prepareChildEnv(spec.AgentType, baseEnv, spec.EnvOverrides)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("stderr pipe: %w", err)
	}

	pg, err := procutil.StartDetachedProcessGroup(cmd)
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, fmt.Errorf("start %s: %w", spec.Binary, err)
	}

	now := time.Now()
	mp := &managedProc{
		procID:      spec.ProcID,
		agentType:   spec.AgentType,
		appDataDir:  spec.AppDataDir,
		binary:      spec.Binary,
		cmd:         cmd,
		pg:          pg,
		pid:         pg.PID(),
		startedAt:   now.Unix(),
		stdin:       stdin,
		stdout:      stdout,
		stderr:      stderr,
		buf:         newTieredBuffer(DefaultRingMaxBytes, DefaultRingMaxFrames, DefaultMaxSingleRingBytes, DefaultCriticalMaxFrames, DefaultPendingMaxReqs),
		stdinCh:     make(chan []byte, stdinChannelSize),
		stdinStopCh: make(chan struct{}),
		stderrDone:  make(chan struct{}),
		done:        make(chan struct{}),
		sessions:    make(map[string]json.RawMessage),
	}
	mp.lastStdoutAt.Store(now.UnixNano())
	return mp, nil
}

func (p *managedProc) lastStdoutTime() time.Time {
	ns := p.lastStdoutAt.Load()
	if ns <= 0 {
		if p.startedAt > 0 {
			return time.Unix(p.startedAt, 0)
		}
		return time.Time{}
	}
	return time.Unix(0, ns)
}

func (p *managedProc) isDone() bool {
	if p == nil || p.done == nil {
		return true
	}
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func (p *managedProc) startIO(s *Server) {
	go p.stdinLoop()
	go p.stderrLoop(s)
	go p.stdoutLoop(s)
}

func (p *managedProc) stopStdin() {
	p.stdinStopOnce.Do(func() {
		close(p.stdinStopCh)
	})
}

func (p *managedProc) writeStdin(cancelCh <-chan struct{}, line []byte) error {
	trimmed := bytes.TrimRight(line, "\r\n")
	copied := make([]byte, len(trimmed))
	copy(copied, trimmed)

	select {
	case <-p.done:
		return fmt.Errorf("process %s exited", p.procID)
	case <-p.stdinStopCh:
		return fmt.Errorf("process %s closing", p.procID)
	case <-cancelCh:
		return fmt.Errorf("controller disconnected")
	default:
	}

	select {
	case <-p.done:
		return fmt.Errorf("process %s exited", p.procID)
	case <-p.stdinStopCh:
		return fmt.Errorf("process %s closing", p.procID)
	case <-cancelCh:
		return fmt.Errorf("controller disconnected")
	case p.stdinCh <- copied:
		p.buf.NoteClientStdin(copied)
		return nil
	default:
	}

	timer := time.NewTimer(stdinEnqueueWait)
	defer timer.Stop()
	select {
	case <-p.done:
		return fmt.Errorf("process %s exited", p.procID)
	case <-p.stdinStopCh:
		return fmt.Errorf("process %s closing", p.procID)
	case <-cancelCh:
		return fmt.Errorf("controller disconnected")
	case p.stdinCh <- copied:
		p.buf.NoteClientStdin(copied)
		return nil
	case <-timer.C:
		return fmt.Errorf("process %s stdin queue full", p.procID)
	}
}

func (p *managedProc) stdinLoop() {
	defer func() {
		_ = p.stdin.Close()
	}()
	for {
		select {
		case <-p.done:
			return
		case <-p.stdinStopCh:
			return
		case line := <-p.stdinCh:
			out := make([]byte, len(line)+1)
			copy(out, line)
			out[len(line)] = '\n'
			if _, err := p.stdin.Write(out); err != nil {
				return
			}
		}
	}
}

func (p *managedProc) stderrLoop(s *Server) {
	defer close(p.stderrDone)
	buf := make([]byte, 4096)
	var lineBuf []byte
	emitLine := func() {
		if len(lineBuf) == 0 {
			return
		}
		line := strings.TrimSpace(string(lineBuf))
		lineBuf = lineBuf[:0]
		if line == "" {
			return
		}
		sc := s.currentConn()
		if sc == nil {
			return
		}
		payload, err := json.Marshal(stderrEventPayload{
			ProcID: p.procID,
			Line:   line,
		})
		if err != nil {
			return
		}
		sc.enqueueEvent(wireMessage{
			Type:    msgTypeEventStderr,
			Payload: payload,
		})
	}
	for {
		n, err := p.stderr.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			p.mu.Lock()
			p.stderrBuf.Write(chunk)
			if p.stderrBuf.Len() > maxStderrTailBytes {
				excess := p.stderrBuf.Len() - maxStderrTailBytes
				p.stderrBuf.Next(excess)
			}
			p.mu.Unlock()

			for _, b := range chunk {
				if b == '\n' || b == '\r' {
					emitLine()
					continue
				}
				if len(lineBuf) < maxStderrLineBytes {
					lineBuf = append(lineBuf, b)
				}
			}
		}
		if err != nil {
			emitLine()
			return
		}
	}
}

func (p *managedProc) stdoutLoop(s *Server) {
	reader := bufio.NewReaderSize(p.stdout, 64*1024)
	var lineBuf []byte
	var readErr error
	for {
		line, oversized, err := readLineLimitedInto(reader, lineBuf[:0], maxChildRPCLineBytes)
		if cap(line) <= 64*1024 {
			lineBuf = line
		} else {
			lineBuf = nil
		}
		if !oversized && len(line) > 0 {
			p.lastStdoutAt.Store(time.Now().UnixNano())
			if frame, ok := p.buf.AppendStdoutValidated(line); ok {
				if sc := s.currentConn(); sc != nil {
					if sc.useFastStdout {
						sc.enqueueEvent(wireMessage{
							Type:       msgTypeEventStdout,
							fastStdout: true,
							fastProcID: p.procID,
							fastSeq:    frame.Seq,
							fastLine:   frame.Line,
						})
					} else if payload, mErr := json.Marshal(stdoutEventPayload{
						ProcID: p.procID,
						Seq:    frame.Seq,
						Line:   frame.Line,
					}); mErr == nil {
						sc.enqueueEvent(wireMessage{
							Type:    msgTypeEventStdout,
							Payload: payload,
						})
					}
				}
			}
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				readErr = err
			}
			break
		}
	}

	<-p.stderrDone
	waitErr := p.cmd.Wait()
	_ = p.pg.Close()

	p.stopStdin()
	close(p.done)

	var exitErrStr string
	switch {
	case waitErr != nil:
		exitErrStr = waitErr.Error()
	case readErr != nil:
		exitErrStr = readErr.Error()
	default:
		exitErrStr = "eof"
	}

	s.onProcExited(p, exitErrStr)
}

func (p *managedProc) setInitResult(raw json.RawMessage) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && !json.Valid(trimmed) {
		return
	}
	p.mu.Lock()
	p.initResult = cloneRaw(trimmed)
	p.mu.Unlock()
}

func (p *managedProc) upsertSession(sessionID string, meta json.RawMessage) {
	trimmed := bytes.TrimSpace(meta)
	if len(trimmed) == 0 {
		trimmed = json.RawMessage("{}")
	}
	if len(trimmed) > maxSessionMetaBytes || !json.Valid(trimmed) {
		return
	}
	p.mu.Lock()
	prevLen := len(p.sessions[sessionID])
	nextTotal := p.sessionsBytes - prevLen + len(trimmed)
	if nextTotal > maxProcTotalSessionsMetaBytes {
		p.mu.Unlock()
		return
	}
	p.sessions[sessionID] = cloneRaw(trimmed)
	p.sessionsBytes = nextTotal
	p.mu.Unlock()
}

func (p *managedProc) deleteSession(sessionID string) {
	p.mu.Lock()
	if prev, ok := p.sessions[sessionID]; ok {
		p.sessionsBytes -= len(prev)
		if p.sessionsBytes < 0 {
			p.sessionsBytes = 0
		}
		delete(p.sessions, sessionID)
	}
	p.mu.Unlock()
}

func (p *managedProc) setIntentionalKill() {
	p.mu.Lock()
	p.intentionalKill = true
	p.mu.Unlock()
}

func (p *managedProc) hasActiveTurn() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, raw := range p.sessions {
		if len(raw) == 0 {
			continue
		}
		var meta struct {
			ActiveTurn bool `json:"active_turn"`
		}
		if err := json.Unmarshal(raw, &meta); err == nil && meta.ActiveTurn {
			return true
		}
	}
	return false
}

func (p *managedProc) exitMetadata() ([]string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	ids := make([]string, 0, len(p.sessions))
	for id := range p.sessions {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids, p.intentionalKill
}

func (p *managedProc) snapshot() ProcSnapshot {
	st := p.buf.stats()

	p.mu.Lock()
	initCopy := cloneRaw(p.initResult)
	stderrTail := strings.TrimSpace(p.stderrBuf.String())
	var sessionsCopy map[string]json.RawMessage
	if len(p.sessions) > 0 {
		sessionsCopy = make(map[string]json.RawMessage, len(p.sessions))
		for id, meta := range p.sessions {
			sessionsCopy[id] = cloneRaw(meta)
		}
	}
	p.mu.Unlock()

	return ProcSnapshot{
		ProcID:                p.procID,
		InstanceID:            p.instanceID,
		AgentType:             p.agentType,
		AppDataDir:            p.appDataDir,
		Binary:                p.binary,
		PID:                   p.pid,
		StartedAt:             p.startedAt,
		InitResult:            initCopy,
		NextRPCIDFloor:        st.nextRPCIDFloor,
		Sessions:              sessionsCopy,
		PendingServerRequests: st.pending,
		StderrTail:            stderrTail,
		BufferStartSeq:        st.startSeq,
		BufferEndSeq:          st.endSeq,
		DroppedFrames:         st.droppedFrames,
		BufferedBytes:         st.bufferedBytes,
		BufferedFrames:        st.bufferedFrames,
	}
}

func (p *managedProc) terminate(ctx context.Context) {
	p.killOnce.Do(func() {
		p.stopStdin()

		if p.isDone() {
			return
		}
		waitGrace := func(d time.Duration) bool {
			if p.isDone() {
				return true
			}
			timer := time.NewTimer(d)
			defer timer.Stop()
			select {
			case <-p.done:
				return true
			case <-timer.C:
				return p.isDone()
			}
		}

		if waitGrace(800 * time.Millisecond) {
			return
		}
		if !p.isDone() && p.pg != nil {
			_ = p.pg.Interrupt()
		}
		if waitGrace(1500 * time.Millisecond) {
			return
		}
		if !p.isDone() && p.pg != nil {
			_ = p.pg.Terminate()
		}
		if waitGrace(1500 * time.Millisecond) {
			return
		}
		if !p.isDone() && p.pg != nil {
			_ = p.pg.Kill()
		}
		if p.isDone() {
			return
		}
		killTimer := time.NewTimer(2 * time.Second)
		defer killTimer.Stop()
		select {
		case <-p.done:
		case <-ctx.Done():
		case <-killTimer.C:
		}
	})
}

func readLineLimitedInto(r *bufio.Reader, buf []byte, maxBytes int) ([]byte, bool, error) {
	oversized := false
	for {
		frag, err := r.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			if !oversized {
				if len(buf)+len(frag) > maxBytes {
					oversized = true
					buf = nil
				} else {
					buf = append(buf, frag...)
				}
			}
			continue
		}
		if !oversized && len(frag) > 0 {
			if len(buf)+len(frag) > maxBytes {
				oversized = true
				buf = nil
			} else {
				buf = append(buf, frag...)
			}
		}
		if err != nil {
			return buf, oversized, err
		}
		return buf, oversized, nil
	}
}

func isSharedTempDir(clean string) bool {
	switch clean {
	case "/", ".", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", filepath.Clean(os.TempDir()):
		return true
	default:
		return false
	}
}

func ensureDir0700(dir string) error {
	clean := filepath.Clean(dir)
	if info, err := os.Lstat(clean); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			if isSharedTempDir(clean) {
				return nil
			}
			return fmt.Errorf("refusing to use symlinked directory %q", clean)
		}
		if !info.IsDir() {
			return fmt.Errorf("path %q exists and is not a directory", clean)
		}
		if !isSharedTempDir(clean) {
			if err := os.Chmod(clean, 0o700); err != nil {
				return err
			}
		}
		return nil
	}
	if err := os.MkdirAll(clean, 0o700); err != nil {
		return err
	}
	if !isSharedTempDir(clean) {
		if err := os.Chmod(clean, 0o700); err != nil {
			return err
		}
	}
	return nil
}

func acquireExclusiveLockFile(path string, blocking bool) (*os.File, error) {
	f, err := openNoFollow0600(path, os.O_CREATE|os.O_RDWR)
	if err != nil {
		return nil, err
	}
	if err := flockExclusive(f, blocking); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

func writeLockPID(f *os.File, pid int) error {
	if err := f.Truncate(0); err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(f, "%d\n", pid); err != nil {
		return err
	}
	return f.Sync()
}
