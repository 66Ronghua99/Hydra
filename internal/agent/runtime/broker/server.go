package broker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
)

const (
	helloReadTimeout   = 5 * time.Second
	connWriteTimeout   = 5 * time.Second
	eventEnqueueWait   = 2 * time.Second
	stdinEnqueueWait   = 200 * time.Millisecond
	eventChannelSize   = 256
	maxEventQueueBytes = 16 * 1024 * 1024
	stdinChannelSize   = 256
)

// Server is a single multiplexed Unix domain socket server that owns detached
// CLI child process groups and preserves stdout/stderr/session state across
// controller reconnects.
type Server struct {
	opts           Options
	startedAt      int64
	nextInstanceID atomic.Uint64

	ensureMu sync.Mutex

	mu                sync.Mutex
	ln                net.Listener
	activeConn        *serverConn
	procs             map[string]*managedProc
	tombstones        []ExitedTombstone
	spawnEnvOverrides []string
	spawnEnvSynced    bool
	zeroProcsSince    time.Time
	disconnectedAt    time.Time
	stopped           bool

	stopCh   chan struct{}
	stopOnce sync.Once
	connWG   sync.WaitGroup
}

// NewServer constructs a broker Server with validated defaults.
func NewServer(opts Options) (*Server, error) {
	opts.ConfigDir = strings.TrimSpace(opts.ConfigDir)
	if opts.ConfigDir == "" {
		opts.ConfigDir = config.DefaultConfigDir()
	}
	opts.SocketPath = strings.TrimSpace(opts.SocketPath)
	opts.LockPath = strings.TrimSpace(opts.LockPath)
	if !opts.BotMode && opts.SocketPath == "" && strings.EqualFold(strings.TrimSpace(os.Getenv(envBrokerRole)), "bot") {
		opts.BotMode = true
	}
	if opts.SocketPath == "" {
		if envSock := strings.TrimSpace(os.Getenv(envBrokerSocket)); envSock != "" {
			opts.SocketPath = envSock
		} else if opts.BotMode {
			opts.SocketPath = DefaultBotSocketPath(opts.ConfigDir)
		} else {
			opts.SocketPath = DefaultSocketPath(opts.ConfigDir)
		}
	}
	if !opts.BotMode && filepath.Clean(opts.SocketPath) == filepath.Clean(DefaultBotSocketPath(opts.ConfigDir)) {
		opts.BotMode = true
	}
	if opts.LockPath == "" {
		if envLock := strings.TrimSpace(os.Getenv(envBrokerLock)); envLock != "" {
			opts.LockPath = envLock
		} else if opts.BotMode {
			opts.LockPath = DefaultBotLockPath(opts.ConfigDir)
		} else {
			opts.LockPath = DefaultLockPath(opts.ConfigDir)
		}
	}
	if opts.IdleExitTTL <= 0 {
		opts.IdleExitTTL = DefaultIdleExitTTL
	}
	if opts.OrphanEvictTTL <= 0 {
		opts.OrphanEvictTTL = DefaultOrphanEvictTTL
	}
	if opts.OrphanSilentTurnTTL <= 0 {
		opts.OrphanSilentTurnTTL = DefaultOrphanSilentTurnTTL
	}
	if opts.MaxOrphanActiveTurnTTL <= 0 {
		opts.MaxOrphanActiveTurnTTL = DefaultMaxOrphanActiveTurnTTL
	}
	if opts.EnforceProdTTLBounds {
		if opts.OrphanEvictTTL < MinProdOrphanEvictTTL {
			opts.OrphanEvictTTL = MinProdOrphanEvictTTL
		}
		if opts.MaxOrphanActiveTurnTTL < MinProdMaxOrphanActiveTurnTTL {
			opts.MaxOrphanActiveTurnTTL = MinProdMaxOrphanActiveTurnTTL
		}
	}
	return &Server{
		opts:      opts,
		startedAt: time.Now().Unix(),
		procs:     make(map[string]*managedProc),
		stopCh:    make(chan struct{}),
	}, nil
}

// Serve acquires the exclusive broker lock, binds the 0600 Unix domain socket,
// serves controller connections, and runs the idle/orphan reaper until ctx is
// canceled, Close is called, IdleExitTTL expires with 0 live procs, or KillAll
// requests broker shutdown.
func (s *Server) Serve(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ensureDir0700(filepath.Dir(s.opts.SocketPath)); err != nil {
		return fmt.Errorf("prepare broker socket dir: %w", err)
	}
	if err := ensureDir0700(filepath.Dir(s.opts.LockPath)); err != nil {
		return fmt.Errorf("prepare broker lock dir: %w", err)
	}

	lockFile, err := acquireExclusiveLockFile(s.opts.LockPath, false)
	if err != nil {
		return fmt.Errorf("acquire broker lock %s: %w", s.opts.LockPath, err)
	}
	defer func() {
		_ = funlock(lockFile)
		_ = lockFile.Close()
	}()
	_ = writeLockPID(lockFile, os.Getpid())

	if info, statErr := os.Lstat(s.opts.SocketPath); statErr == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("refusing to overwrite non-socket path %q", s.opts.SocketPath)
		}
		if err := os.Remove(s.opts.SocketPath); err != nil {
			return fmt.Errorf("remove stale broker socket %s: %w", s.opts.SocketPath, err)
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf("stat broker socket %s: %w", s.opts.SocketPath, statErr)
	}

	ln, err := net.Listen("unix", s.opts.SocketPath)
	if err != nil {
		return fmt.Errorf("listen unix %s: %w", s.opts.SocketPath, err)
	}
	if err := os.Chmod(s.opts.SocketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(s.opts.SocketPath)
		return fmt.Errorf("chmod broker socket %s: %w", s.opts.SocketPath, err)
	}

	now := time.Now()
	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		_ = ln.Close()
		_ = os.Remove(s.opts.SocketPath)
		return nil
	}
	s.ln = ln
	s.startedAt = now.Unix()
	s.zeroProcsSince = now
	s.mu.Unlock()

	defer func() {
		_ = ln.Close()
		if info, err := os.Lstat(s.opts.SocketPath); err == nil && info.Mode()&os.ModeSocket != 0 {
			_ = os.Remove(s.opts.SocketPath)
		}
	}()

	// Stop listener whenever ctx cancels or Close/stop triggers.
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			s.triggerStop()
		case <-s.stopCh:
		}
		_ = ln.Close()
	}()

	reaperDone := make(chan struct{})
	go func() {
		defer close(reaperDone)
		s.reaperLoop()
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			select {
			case <-s.stopCh:
				goto shutdown
			default:
			}
			if errors.Is(err, net.ErrClosed) {
				goto shutdown
			}
			continue
		}
		s.connWG.Add(1)
		go func(c net.Conn) {
			defer s.connWG.Done()
			s.handleConn(c)
		}(conn)
	}

shutdown:
	s.triggerStop()
	<-watchDone
	<-reaperDone

	// Close active controller connection so its readLoop exits cleanly.
	s.mu.Lock()
	active := s.activeConn
	s.activeConn = nil
	s.mu.Unlock()
	if active != nil {
		active.Close()
	}

	s.connWG.Wait()

	// Terminate any remaining managed child processes.
	s.terminateAllProcs(context.Background())
	return nil
}

// Close initiates a graceful broker shutdown.
func (s *Server) Close() error {
	s.triggerStop()
	return nil
}

func (s *Server) triggerStop() {
	s.stopOnce.Do(func() {
		s.mu.Lock()
		s.stopped = true
		ln := s.ln
		s.mu.Unlock()
		close(s.stopCh)
		if ln != nil {
			_ = ln.Close()
		}
	})
}

func (s *Server) reaperLoop() {
	minTTL := s.opts.IdleExitTTL
	for _, ttl := range []time.Duration{
		s.opts.OrphanEvictTTL,
		s.opts.OrphanSilentTurnTTL,
		s.opts.MaxOrphanActiveTurnTTL,
	} {
		if ttl > 0 && ttl < minTTL {
			minTTL = ttl
		}
	}
	tick := minTTL / 4
	if tick < 20*time.Millisecond {
		tick = 20 * time.Millisecond
	}
	if tick > 5*time.Second {
		tick = 5 * time.Second
	}

	ticker := time.NewTicker(tick)
	defer ticker.Stop()

	for {
		select {
		case <-s.stopCh:
			return
		case now := <-ticker.C:
			s.reapOnce(now)
		}
	}
}

func (s *Server) reapOnce(now time.Time) {
	var orphanEvict []*managedProc
	shouldIdleExit := false

	s.mu.Lock()
	// s.mu serializes reapOnce with handleConn (which promotes a new controller
	// and clears s.disconnectedAt), so an active reconnect atomically cancels
	// orphan eviction.
	if len(s.procs) == 0 {
		if s.activeConn == nil && !s.zeroProcsSince.IsZero() && now.Sub(s.zeroProcsSince) >= s.opts.IdleExitTTL {
			s.stopped = true
			shouldIdleExit = true
		}
	} else if s.activeConn == nil && !s.disconnectedAt.IsZero() {
		disconnectedFor := now.Sub(s.disconnectedAt)
		for id, p := range s.procs {
			var evictReason string
			if !p.hasActiveTurn() {
				if disconnectedFor >= s.opts.OrphanEvictTTL {
					evictReason = "evicted: orphan idle timeout"
				}
			} else {
				// Two-tier hard cap for orphaned active turns so a crashed/migrated
				// controller with stale active_turn=true can never leak processes forever.
				if disconnectedFor >= s.opts.MaxOrphanActiveTurnTTL {
					evictReason = "evicted: orphan active turn hard timeout"
				} else if disconnectedFor >= s.opts.OrphanEvictTTL && now.Sub(p.lastStdoutTime()) >= s.opts.OrphanSilentTurnTTL {
					evictReason = "evicted: orphan silent active turn timeout"
				}
			}
			if evictReason == "" {
				continue
			}
			sessionIDs, _ := p.exitMetadata()
			p.setIntentionalKill()
			delete(s.procs, id)
			s.recordTombstoneLocked(ExitedTombstone{
				ProcID:     p.procID,
				AgentType:  p.agentType,
				SessionIDs: sessionIDs,
				ExitErr:    evictReason,
				ExitedAt:   now.Unix(),
			})
			orphanEvict = append(orphanEvict, p)
		}
		if len(orphanEvict) > 0 && len(s.procs) == 0 {
			s.zeroProcsSince = now
		}
	}
	s.mu.Unlock()

	if len(orphanEvict) > 0 {
		var wg sync.WaitGroup
		for _, p := range orphanEvict {
			wg.Add(1)
			go func(proc *managedProc) {
				defer wg.Done()
				proc.terminate(context.Background())
			}(p)
		}
		wg.Wait()
	}

	if shouldIdleExit {
		s.triggerStop()
	}
}

func (s *Server) terminateAllProcs(ctx context.Context) {
	s.mu.Lock()
	procs := make([]*managedProc, 0, len(s.procs))
	for id, p := range s.procs {
		p.setIntentionalKill()
		procs = append(procs, p)
		delete(s.procs, id)
	}
	if len(s.procs) == 0 {
		s.zeroProcsSince = time.Now()
	}
	s.mu.Unlock()

	var wg sync.WaitGroup
	for _, p := range procs {
		wg.Add(1)
		go func(proc *managedProc) {
			defer wg.Done()
			proc.terminate(ctx)
		}(p)
	}
	wg.Wait()
}

func (s *Server) getProc(procID string) *managedProc {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.procs[procID]
}

func (s *Server) currentConn() *serverConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeConn
}

func (s *Server) snapshotProcsLocked() []ProcSnapshot {
	if len(s.procs) == 0 {
		return []ProcSnapshot{}
	}
	ids := make([]string, 0, len(s.procs))
	for id := range s.procs {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]ProcSnapshot, 0, len(ids))
	for _, id := range ids {
		out = append(out, s.procs[id].snapshot())
	}
	return out
}

func (s *Server) applySpawnEnvLocked(validated []string) {
	next := make([]string, 0, len(validated)+1)
	hasPath := false
	for _, kv := range validated {
		if strings.HasPrefix(kv, "PATH=") && strings.TrimSpace(kv[len("PATH="):]) != "" {
			hasPath = true
		}
		next = append(next, kv)
	}
	if !hasPath {
		if prevPath := envValue(s.spawnEnvOverrides, "PATH"); strings.TrimSpace(prevPath) != "" {
			next = append(next, "PATH="+prevPath)
		}
	}
	s.spawnEnvOverrides = next
	s.spawnEnvSynced = true
}

func (s *Server) effectiveBaseEnv() []string {
	s.mu.Lock()
	synced := s.spawnEnvSynced
	overrides := append([]string(nil), s.spawnEnvOverrides...)
	s.mu.Unlock()
	base := os.Environ()
	if synced {
		base = stripSyncableProxyEnv(base)
	}
	if len(overrides) == 0 {
		return base
	}
	return mergeEnv(base, overrides)
}

func (s *Server) handleEnsureProc(req EnsureProcRequest) (*ProcSnapshot, error) {
	s.ensureMu.Lock()
	defer s.ensureMu.Unlock()

	baseEnv := s.effectiveBaseEnv()
	resolved, err := resolveSpawnSpec(s.opts.ConfigDir, s.opts.GeminiDir, baseEnv, req)
	if err != nil {
		return nil, err
	}
	if s.opts.BotMode {
		runSock := DefaultRunSocketPath(s.opts.ConfigDir)
		resolved.EnvOverrides = mergeEnv(resolved.EnvOverrides, []string{
			"HYDRA_SOCK=" + runSock,
		})
	}
	if defaultEnv := defaultAgentEnvOverrides(resolved.AgentType, baseEnv, resolved.EnvOverrides); len(defaultEnv) > 0 {
		resolved.EnvOverrides = mergeEnv(defaultEnv, resolved.EnvOverrides)
	}

	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		return nil, fmt.Errorf("broker is shutting down")
	}
	if existing := s.procs[resolved.ProcID]; existing != nil {
		select {
		case <-existing.done:
			delete(s.procs, resolved.ProcID)
		default:
			snap := existing.snapshot()
			s.mu.Unlock()
			return &snap, nil
		}
	}
	s.mu.Unlock()

	proc, err := startManagedProc(resolved, baseEnv)
	if err != nil {
		return nil, err
	}
	proc.instanceID = s.nextInstanceID.Add(1)

	s.mu.Lock()
	if s.stopped {
		s.mu.Unlock()
		proc.setIntentionalKill()
		proc.startIO(s)
		proc.terminate(context.Background())
		return nil, fmt.Errorf("broker is shutting down")
	}
	s.procs[resolved.ProcID] = proc
	s.zeroProcsSince = time.Time{}
	snap := proc.snapshot()
	s.mu.Unlock()

	proc.startIO(s)
	return &snap, nil
}

func (s *Server) handleKillProc(procID string) error {
	s.mu.Lock()
	p := s.procs[procID]
	if p != nil {
		p.setIntentionalKill()
		delete(s.procs, procID)
		if len(s.procs) == 0 {
			s.zeroProcsSince = time.Now()
		}
	}
	s.mu.Unlock()

	if p == nil {
		return nil
	}
	p.terminate(context.Background())
	return nil
}

func (s *Server) onProcExited(p *managedProc, exitErrStr string) {
	sessionIDs, intentional := p.exitMetadata()
	tombstone := ExitedTombstone{
		ProcID:     p.procID,
		AgentType:  p.agentType,
		SessionIDs: sessionIDs,
		ExitErr:    exitErrStr,
		ExitedAt:   time.Now().Unix(),
	}

	s.mu.Lock()
	if s.procs[p.procID] == p {
		delete(s.procs, p.procID)
		if len(s.procs) == 0 {
			s.zeroProcsSince = time.Now()
		}
	}
	sc := s.activeConn
	if intentional {
		s.mu.Unlock()
		return
	}
	if sc == nil {
		s.recordTombstoneLocked(tombstone)
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	payload, err := json.Marshal(procExitedEventPayload{
		ProcID:     p.procID,
		InstanceID: p.instanceID,
		AgentType:  p.agentType,
		SessionIDs: sessionIDs,
		ExitErr:    exitErrStr,
	})
	if err != nil {
		s.recordTombstone(tombstone)
		return
	}
	sc.enqueueEventWithCallback(wireMessage{
		Type:    msgTypeEventProcExited,
		Payload: payload,
	}, func() {
		s.recordTombstone(tombstone)
	})
}

func (s *Server) recordTombstone(ts ExitedTombstone) {
	s.mu.Lock()
	s.recordTombstoneLocked(ts)
	s.mu.Unlock()
}

func (s *Server) recordTombstoneLocked(ts ExitedTombstone) {
	s.tombstones = append(s.tombstones, ts)
	if len(s.tombstones) > maxTombstones {
		s.tombstones = s.tombstones[len(s.tombstones)-maxTombstones:]
	}
}
