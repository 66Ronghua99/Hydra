package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type claudeProcess struct {
	brokerConn *claudeBrokerConn

	cmd       *exec.Cmd
	pg        *procutil.ProcessGroup
	stdin     io.WriteCloser
	writeMu   sync.Mutex
	cancel    context.CancelFunc
	done      chan struct{}
	stderrMu  sync.Mutex
	stderrBuf bytes.Buffer
}

func (p *claudeProcess) isBrokerBacked() bool {
	return p != nil && p.brokerConn != nil
}

func (p *claudeProcess) isBrokerDetached() bool {
	return p != nil && p.brokerConn != nil && p.brokerConn.IsDetached()
}

func (p *claudeProcess) doneCh() <-chan struct{} {
	if p == nil {
		ch := make(chan struct{})
		close(ch)
		return ch
	}
	if p.brokerConn != nil {
		return p.brokerConn.Done()
	}
	return p.done
}

func (p *claudeProcess) writeJSONLine(v any) error {
	if p == nil {
		return fmt.Errorf("claude process is not running")
	}
	if p.brokerConn != nil {
		return p.brokerConn.WriteJSONLine(v)
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if p.stdin == nil {
		return fmt.Errorf("claude stdin closed")
	}
	_, err = p.stdin.Write(b)
	return err
}

func (p *claudeProcess) appendStderr(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	p.stderrMu.Lock()
	if p.stderrBuf.Len()+len(chunk) > claudeMaxStderrTailBytes {
		combined := append(p.stderrBuf.Bytes(), chunk...)
		if len(combined) > claudeMaxStderrTailBytes {
			combined = combined[len(combined)-claudeMaxStderrTailBytes:]
		}
		p.stderrBuf.Reset()
		_, _ = p.stderrBuf.Write(combined)
	} else {
		_, _ = p.stderrBuf.Write(chunk)
	}
	p.stderrMu.Unlock()
}

func (p *claudeProcess) stderrTail() string {
	if p == nil {
		return ""
	}
	if p.brokerConn != nil {
		return p.brokerConn.StderrTail()
	}
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	return strings.TrimSpace(p.stderrBuf.String())
}

func (d *ClaudeDriver) spawnSessionProcess(sess *claudeSession, bin string, args []string, dir string) (*claudeProcess, error) {
	procCtx, cancel := context.WithCancel(d.baseCtx)
	cmd, err := procutil.PrepareCommandContext(procCtx, bin, args, procutil.LaunchOptions{
		AgentType:        "claude",
		AllowCmdFallback: false,
	})
	if err != nil {
		cancel()
		return nil, err
	}
	cmd.Dir = dir
	cmd.Env = buildClaudeChildEnv(os.Environ(), d.spawnEnv())
	procutil.ConfigureProcessGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, fmt.Errorf("claude stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("claude stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("claude stderr pipe: %w", err)
	}

	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		_ = stdin.Close()
		cancel()
		return nil, fmt.Errorf("start claude: %w", err)
	}

	proc := &claudeProcess{
		cmd:    cmd,
		pg:     pg,
		stdin:  stdin,
		cancel: cancel,
		done:   make(chan struct{}),
	}

	d.wg.Add(1)
	go func() {
		defer d.wg.Done()
		var stderrWG sync.WaitGroup
		stderrWG.Add(1)
		go func() {
			defer stderrWG.Done()
			buf := make([]byte, 2048)
			for {
				n, rErr := stderr.Read(buf)
				if n > 0 {
					proc.appendStderr(buf[:n])
				}
				if rErr != nil {
					return
				}
			}
		}()

		d.readStdoutLoop(sess, proc, stdout)
		stderrWG.Wait()
		waitErr := cmd.Wait()
		_ = pg.Close()
		close(proc.done)
		d.onProcessStopped(sess, proc, waitErr)
	}()

	return proc, nil
}

func (d *ClaudeDriver) terminateProc(ctx context.Context, proc *claudeProcess, grace time.Duration) {
	d.terminateProcWithExit(ctx, proc, grace, nil)
}

func (d *ClaudeDriver) terminateProcWithExit(ctx context.Context, proc *claudeProcess, grace time.Duration, exitErr error) {
	if proc == nil {
		return
	}
	if proc.brokerConn != nil {
		d.mu.Lock()
		humanUnreg := d.brokerUnregisterFn
		botUnreg := d.brokerBotUnregisterFn
		d.mu.Unlock()

		unregisterBrokerProcConn(proc.brokerConn, humanUnreg, botUnreg)
		killCtx := ctx
		if killCtx == nil {
			killCtx = context.Background()
		}
		killCtx, cancel := context.WithTimeout(killCtx, 7*time.Second)
		if bc := proc.brokerConn.BrokerClient(); bc != nil {
			_ = bc.KillProc(killCtx, proc.brokerConn.BrokerProcID())
		}
		cancel()
		if exitErr != nil {
			proc.brokerConn.TriggerRemoteExit(exitErr)
		} else {
			proc.brokerConn.Detach()
		}
		return
	}
	stopClaudeProcessGracefully(proc, grace)
}

func (d *ClaudeDriver) abortProcessHard(sess *claudeSession, proc *claudeProcess) {
	if proc == nil {
		return
	}
	d.mu.Lock()
	reason := sess.circuitBrokenReason
	d.mu.Unlock()
	var err error
	if reason != "" {
		err = errors.New(reason)
	}
	d.terminateProcWithExit(context.Background(), proc, 500*time.Millisecond, err)
}

func stopClaudeProcessGracefully(proc *claudeProcess, grace time.Duration) {
	if proc == nil {
		return
	}
	proc.writeMu.Lock()
	if proc.stdin != nil {
		_ = proc.stdin.Close()
		proc.stdin = nil
	}
	proc.writeMu.Unlock()

	select {
	case <-proc.done:
		return
	default:
	}
	_ = proc.pg.Interrupt()
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-proc.done:
		return
	case <-timer.C:
	}
	_ = proc.pg.Terminate()
	killTimer := time.NewTimer(500 * time.Millisecond)
	defer killTimer.Stop()
	select {
	case <-proc.done:
		return
	case <-killTimer.C:
	}
	_ = proc.pg.Kill()
	proc.cancel()
	<-proc.done
}

func (d *ClaudeDriver) onProcessStopped(sess *claudeSession, proc *claudeProcess, waitErr error) {
	d.mu.Lock()
	detached := d.detached || proc.isBrokerDetached()
	wasCurrent := sess.proc == proc
	if wasCurrent {
		sess.proc = nil
	}
	wasTurnActive := sess.turnActive
	turnID := sess.turnID
	wasCancelled := sess.cancelRequested
	circuitReason := sess.circuitBrokenReason
	if wasCurrent {
		sess.turnActive = false
		sess.cancelRequested = false
		sess.activeTurnSnapshot = nil
	}
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	cb := d.cb
	d.mu.Unlock()

	if proc != nil && proc.brokerConn != nil {
		unregisterBrokerProcConn(proc.brokerConn, humanUnreg, botUnreg)
	}
	if detached {
		return
	}

	key := SessionKey{AgentType: "claude", SessionID: sess.sessionID}
	if wasCurrent && wasTurnActive && cb.OnTurnFinished != nil {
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
		case waitErr != nil:
			msg := waitErr.Error()
			if tail := proc.stderrTail(); tail != "" {
				msg = msg + ": " + tail
			}
			outcome.State = "error"
			outcome.Error = msg
		default:
			outcome.State = "completed"
		}
		cb.OnTurnFinished(key, outcome)
	}
	if wasCurrent && cb.OnProcessExited != nil {
		cb.OnProcessExited("claude", []string{sess.sessionID}, waitErr)
	}
}

func (d *ClaudeDriver) CloseSession(ctx context.Context, sessionID string) error {
	d.mu.Lock()
	sess, ok := d.sessions[sessionID]
	if ok {
		delete(d.sessions, sessionID)
	}
	var proc *claudeProcess
	if sess != nil {
		proc = sess.proc
		sess.proc = nil
		for id, pend := range sess.pending {
			select {
			case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
			default:
			}
		}
		sess.pending = nil
	}
	d.mu.Unlock()
	if proc != nil {
		if proc.brokerConn != nil {
			if bc := proc.brokerConn.BrokerClient(); bc != nil {
				_ = bc.DeleteSession(proc.brokerConn.BrokerProcID(), sessionID)
			}
		}
		d.terminateProc(ctx, proc, time.Second)
	}
	return nil
}

// RecycleIdle closes all idle claude processes so updated Provider Profile env vars
// take effect immediately on the next prompt, without ever interrupting active turns.
func (d *ClaudeDriver) RecycleIdle(ctx context.Context) (bool, int) {
	d.mu.Lock()
	var idleProcs []*claudeProcess
	activeTurns := 0
	for _, sess := range d.sessions {
		if sess == nil {
			continue
		}
		if sess.turnActive || len(sess.pending) > 0 {
			activeTurns++
			continue
		}
		if sess.proc != nil {
			idleProcs = append(idleProcs, sess.proc)
			sess.proc = nil
		}
	}
	d.mu.Unlock()

	for _, proc := range idleProcs {
		d.terminateProc(ctx, proc, time.Second)
	}
	return len(idleProcs) > 0 || activeTurns == 0, activeTurns
}

func (d *ClaudeDriver) EvictIdleProcess(ctx context.Context, idleTTL time.Duration) {
	if idleTTL <= 0 {
		return
	}
	cutoff := time.Now().Add(-idleTTL)
	d.mu.Lock()
	var evict []*claudeProcess
	for _, sess := range d.sessions {
		if sess == nil || sess.proc == nil || sess.turnActive || len(sess.pending) > 0 {
			continue
		}
		if sess.lastUsedAt.Before(cutoff) {
			evict = append(evict, sess.proc)
			sess.proc = nil
		}
	}
	d.mu.Unlock()
	for _, proc := range evict {
		d.terminateProc(ctx, proc, time.Second)
	}
}

func (d *ClaudeDriver) ResidentProcesses() []ResidentProcessInfo {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]ResidentProcessInfo, 0, len(d.sessions))
	for id, sess := range d.sessions {
		if sess == nil || sess.proc == nil {
			continue
		}
		busy := sess.turnActive || len(sess.pending) > 0
		inUse := 0
		if busy {
			inUse = 1
		}
		out = append(out, ResidentProcessInfo{
			ProcKey:    broker.ProcIDForSession("claude", id),
			AgentType:  "claude",
			BotBroker:  sess.useBotBroker,
			LastUsedAt: sess.lastUsedAt,
			InUse:      inUse,
			Busy:       busy,
			SessionIDs: []string{id},
		})
	}
	return out
}

func (d *ClaudeDriver) EvictIdleProcessByKey(ctx context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
	id := strings.TrimPrefix(procKey, "claude:")
	if id == procKey || id == "" {
		return false, nil
	}
	expected := make(map[string]struct{}, len(expectedSessionIDs))
	for _, sid := range expectedSessionIDs {
		expected[sid] = struct{}{}
	}
	if _, ok := expected[id]; len(expected) > 0 && !ok {
		return false, nil
	}

	d.mu.Lock()
	sess, ok := d.sessions[id]
	if !ok || sess == nil || sess.proc == nil || sess.turnActive || len(sess.pending) > 0 {
		d.mu.Unlock()
		return false, nil
	}
	proc := sess.proc
	sess.proc = nil
	d.mu.Unlock()

	d.terminateProc(ctx, proc, time.Second)
	return true, []string{id}
}

func (d *ClaudeDriver) Shutdown(ctx context.Context) error {
	d.mu.Lock()
	procs := make([]*claudeProcess, 0, len(d.sessions))
	for _, sess := range d.sessions {
		if sess == nil {
			continue
		}
		if sess.proc != nil {
			procs = append(procs, sess.proc)
			sess.proc = nil
		}
		for id, pend := range sess.pending {
			select {
			case pend.ch <- InteractionResponse{InteractionID: id, Decision: "reject"}:
			default:
			}
		}
		sess.pending = nil
	}
	d.sessions = make(map[string]*claudeSession)
	d.attachedByClient = make(map[*broker.Client]attachedBrokerState)
	d.mu.Unlock()

	for _, proc := range procs {
		d.terminateProc(ctx, proc, time.Second)
	}
	d.baseCancel()
	d.wg.Wait()
	return nil
}

var claudeProfileEnvKeys = map[string]struct{}{
	"ANTHROPIC_BASE_URL":                       {},
	"ANTHROPIC_AUTH_TOKEN":                     {},
	"ANTHROPIC_API_KEY":                        {},
	"ANTHROPIC_MODEL":                          {},
	"ANTHROPIC_DEFAULT_SONNET_MODEL":           {},
	"ANTHROPIC_DEFAULT_OPUS_MODEL":             {},
	"ANTHROPIC_DEFAULT_HAIKU_MODEL":            {},
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": {},
}

// buildClaudeChildEnv constructs the environment for a spawned claude child process.
// Whenever a non-official provider profile is active (signaled by ANTHROPIC_BASE_URL in extraEnv),
// all 8 Anthropic/Claude credential and model variables are stripped from the inherited host
// environment before merging extraEnv so host ANTHROPIC_API_KEY can never leak to third-party endpoints.
func buildClaudeChildEnv(hostEnv, extraEnv []string) []string {
	hasCustomBaseURL := false
	for _, kv := range extraEnv {
		if idx := strings.IndexByte(kv, '='); idx > 0 {
			if strings.EqualFold(kv[:idx], "ANTHROPIC_BASE_URL") && strings.TrimSpace(kv[idx+1:]) != "" {
				hasCustomBaseURL = true
				break
			}
		}
	}
	baseEnv := hostEnv
	if hasCustomBaseURL {
		filtered := make([]string, 0, len(hostEnv))
		for _, kv := range hostEnv {
			if idx := strings.IndexByte(kv, '='); idx > 0 {
				if _, strip := claudeProfileEnvKeys[strings.ToUpper(kv[:idx])]; strip {
					continue
				}
			}
			filtered = append(filtered, kv)
		}
		baseEnv = filtered
	}
	return procutil.MergeEnv(baseEnv, extraEnv)
}
