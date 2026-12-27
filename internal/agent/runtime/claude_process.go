package runtime

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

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

func (d *ClaudeDriver) abortProcessHard(sess *claudeSession, proc *claudeProcess) {
	if proc == nil {
		return
	}
	stopClaudeProcessGracefully(proc, 500*time.Millisecond)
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
	}
	cb := d.cb
	d.mu.Unlock()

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

func (d *ClaudeDriver) CloseSession(_ context.Context, sessionID string) error {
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
		stopClaudeProcessGracefully(proc, time.Second)
	}
	return nil
}

// RecycleIdle closes all idle claude processes so updated Provider Profile env vars
// take effect immediately on the next prompt, without ever interrupting active turns.
func (d *ClaudeDriver) RecycleIdle(_ context.Context) (bool, int) {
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
		stopClaudeProcessGracefully(proc, time.Second)
	}
	return len(idleProcs) > 0 || activeTurns == 0, activeTurns
}

func (d *ClaudeDriver) EvictIdleProcess(_ context.Context, idleTTL time.Duration) {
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
		stopClaudeProcessGracefully(proc, time.Second)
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
			ProcKey:    "claude:" + id,
			AgentType:  "claude",
			LastUsedAt: sess.lastUsedAt,
			InUse:      inUse,
			Busy:       busy,
			SessionIDs: []string{id},
		})
	}
	return out
}

func (d *ClaudeDriver) EvictIdleProcessByKey(_ context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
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

	stopClaudeProcessGracefully(proc, time.Second)
	return true, []string{id}
}

func (d *ClaudeDriver) Shutdown(_ context.Context) error {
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
	d.mu.Unlock()

	for _, proc := range procs {
		stopClaudeProcessGracefully(proc, time.Second)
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
