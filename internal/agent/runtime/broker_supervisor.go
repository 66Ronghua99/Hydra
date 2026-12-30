package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/version"
)

const (
	staleBrokerKillTimeout = 2 * time.Second
	staleBrokerWaitTimeout = 2 * time.Second
)

type queuedBrokerEventKind int

const (
	brokerEvStdout queuedBrokerEventKind = iota + 1
	brokerEvStderr
	brokerEvExited
)

type brokerInstanceMatcher interface {
	MatchesExitInstance(instanceID uint64) bool
}

type queuedBrokerEvent struct {
	kind       queuedBrokerEventKind
	procID     string
	instanceID uint64
	seq        uint64
	line       []byte
	stderrLine string
	exitErr    string
}

func (e queuedBrokerEvent) approxBytes() int {
	return len(e.line) + len(e.stderrLine) + len(e.exitErr) + 64
}

type procHoldQueue struct {
	events []queuedBrokerEvent
	bytes  int
}

func appendBoundedBrokerEvent(queues *map[string]*procHoldQueue, procID string, ev queuedBrokerEvent) {
	if *queues == nil {
		*queues = make(map[string]*procHoldQueue)
	}
	q := (*queues)[procID]
	if q == nil {
		q = &procHoldQueue{}
		(*queues)[procID] = q
	}
	evBytes := ev.approxBytes()
	// Always preserve brokerEvExited; evict oldest non-exited entries when cap is exceeded.
	if ev.kind != brokerEvExited {
		for len(q.events) > 0 && (len(q.events) >= maxBrokerHoldQueueEvents || q.bytes+evBytes > maxBrokerHoldQueueBytes) {
			if q.events[0].kind == brokerEvExited {
				break
			}
			q.bytes -= q.events[0].approxBytes()
			q.events[0] = queuedBrokerEvent{}
			q.events = q.events[1:]
		}
		if len(q.events) >= maxBrokerHoldQueueEvents || (len(q.events) > 0 && q.bytes+evBytes > maxBrokerHoldQueueBytes) {
			return
		}
	}
	q.events = append(q.events, ev)
	q.bytes += evBytes
}

type botBrokerState struct {
	dialMu          sync.Mutex
	enabled         bool
	opts            broker.SpawnOptions
	client          *broker.Client
	attachingClient *broker.Client
	clientGen       uint64
	conns           map[string]brokerProcConn
	dialHolding     bool
	holdingProcs    map[string]struct{}
	queuedByProc    map[string]*procHoldQueue
}

// brokerPoolView provides a uniform pointer view onto either the human broker
// fields or m.botBroker while keeping every Manager struct field and mutex
// (brokerDialMu vs botBroker.dialMu -> mu -> brokerMu) unchanged.
type brokerPoolView struct {
	label           string
	dialMu          *sync.Mutex
	enabled         *bool
	opts            *broker.SpawnOptions
	client          **broker.Client
	attachingClient **broker.Client
	clientGen       *uint64
	dialHolding     *bool
	holdingProcs    *map[string]struct{}
	queuedByProc    *map[string]*procHoldQueue
	conns           *map[string]brokerProcConn
}

func (m *Manager) brokerPool(bot bool) brokerPoolView {
	if bot {
		return brokerPoolView{
			label:           "bot runtime broker",
			dialMu:          &m.botBroker.dialMu,
			enabled:         &m.botBroker.enabled,
			opts:            &m.botBroker.opts,
			client:          &m.botBroker.client,
			attachingClient: &m.botBroker.attachingClient,
			clientGen:       &m.botBroker.clientGen,
			dialHolding:     &m.botBroker.dialHolding,
			holdingProcs:    &m.botBroker.holdingProcs,
			queuedByProc:    &m.botBroker.queuedByProc,
			conns:           &m.botBroker.conns,
		}
	}
	return brokerPoolView{
		label:           "runtime broker",
		dialMu:          &m.brokerDialMu,
		enabled:         &m.brokerEnabled,
		opts:            &m.brokerOpts,
		client:          &m.brokerClient,
		attachingClient: &m.brokerAttachingClient,
		clientGen:       &m.brokerClientGen,
		dialHolding:     &m.brokerDialHolding,
		holdingProcs:    &m.brokerHoldingProcs,
		queuedByProc:    &m.brokerQueuedByProc,
		conns:           &m.brokerConns,
	}
}

func (m *Manager) poolSocketPathLocked(bot bool) string {
	if bot {
		return m.botBrokerSocketPathLocked()
	}
	return m.brokerSocketPathLocked()
}

// SetBrokerConfig enables detached runtime broker mode and wires broker providers into
// every registered BrokerAttachableDriver (and BotBrokerAwareDriver for the dedicated Bot broker).
func (m *Manager) SetBrokerConfig(opts broker.SpawnOptions) {
	m.brokerMu.Lock()
	m.brokerEnabled = true
	m.brokerOpts = opts
	if m.brokerConns == nil {
		m.brokerConns = make(map[string]brokerProcConn)
	}
	if !m.botBroker.enabled {
		m.botBroker.enabled = true
		m.botBroker.opts = broker.SpawnOptions{
			ConfigDir:  opts.ConfigDir,
			Executable: opts.Executable,
			BotMode:    true,
		}
	}
	if m.botBroker.conns == nil {
		m.botBroker.conns = make(map[string]brokerProcConn)
	}
	m.brokerMu.Unlock()

	m.mu.Lock()
	drivers := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		drivers = append(drivers, d)
	}
	m.mu.Unlock()

	for _, d := range drivers {
		if bad, ok := d.(BrokerAttachableDriver); ok {
			bad.SetBrokerProvider(m.ensureBrokerClient, m.registerBrokerConn, m.unregisterBrokerConn)
		}
		if bba, ok := d.(BotBrokerAwareDriver); ok {
			bba.SetBotBrokerProvider(m.ensureBotBrokerClient, m.registerBotBrokerConn, m.unregisterBotBrokerConn)
		}
	}
}

// SetBotBrokerConfig configures custom SpawnOptions for the dedicated Bot runtime broker
// (defaulting to runtime-broker-bot-v1.sock when SetBrokerConfig is used).
func (m *Manager) SetBotBrokerConfig(opts broker.SpawnOptions) {
	opts.BotMode = true
	m.brokerMu.Lock()
	m.botBroker.enabled = true
	m.botBroker.opts = opts
	if m.botBroker.conns == nil {
		m.botBroker.conns = make(map[string]brokerProcConn)
	}
	m.brokerMu.Unlock()

	m.mu.Lock()
	drivers := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		drivers = append(drivers, d)
	}
	m.mu.Unlock()

	for _, d := range drivers {
		if bba, ok := d.(BotBrokerAwareDriver); ok {
			bba.SetBotBrokerProvider(m.ensureBotBrokerClient, m.registerBotBrokerConn, m.unregisterBotBrokerConn)
		}
	}
}

func (m *Manager) registerBrokerConn(procID string, conn brokerProcConn) {
	m.registerBrokerConnFor(false, procID, conn)
}

func (m *Manager) unregisterBrokerConn(procID string, conn brokerProcConn) {
	m.unregisterBrokerConnFor(false, procID, conn)
}

func (m *Manager) registerBotBrokerConn(procID string, conn brokerProcConn) {
	m.registerBrokerConnFor(true, procID, conn)
}

func (m *Manager) unregisterBotBrokerConn(procID string, conn brokerProcConn) {
	m.unregisterBrokerConnFor(true, procID, conn)
}

func (m *Manager) registerBrokerConnFor(bot bool, procID string, conn brokerProcConn) {
	if procID == "" || conn == nil {
		return
	}
	pool := m.brokerPool(bot)
	m.brokerMu.Lock()
	bc := conn.BrokerClient()
	if bc == nil || (bc != *pool.client && bc != *pool.attachingClient) {
		m.brokerMu.Unlock()
		if m.isStopping() {
			conn.Detach()
		} else {
			conn.TriggerRemoteExit(fmt.Errorf("%s disconnected", pool.label))
		}
		return
	}
	if *pool.conns == nil {
		*pool.conns = make(map[string]brokerProcConn)
	}
	(*pool.conns)[procID] = conn
	m.brokerMu.Unlock()
}

func (m *Manager) unregisterBrokerConnFor(bot bool, procID string, conn brokerProcConn) {
	if procID == "" {
		return
	}
	pool := m.brokerPool(bot)
	m.brokerMu.Lock()
	if cur, ok := (*pool.conns)[procID]; ok && (conn == nil || cur == conn) {
		delete(*pool.conns, procID)
	}
	m.brokerMu.Unlock()
}

func isBrokerUnavailableErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)
}

func (m *Manager) brokerSocketPathLocked() string {
	sockPath := strings.TrimSpace(m.brokerOpts.SocketPath)
	if sockPath == "" {
		sockPath = broker.DefaultSocketPath(m.brokerOpts.ConfigDir)
	}
	return sockPath
}

func (m *Manager) botBrokerSocketPathLocked() string {
	sockPath := strings.TrimSpace(m.botBroker.opts.SocketPath)
	if sockPath == "" {
		cfgDir := m.botBroker.opts.ConfigDir
		if strings.TrimSpace(cfgDir) == "" {
			cfgDir = m.brokerOpts.ConfigDir
		}
		sockPath = broker.DefaultBotSocketPath(cfgDir)
	}
	return sockPath
}

func (m *Manager) isStopping() bool {
	m.mu.Lock()
	stopping := m.stopping
	m.mu.Unlock()
	return stopping
}

func (m *Manager) brokerClientHandlers(gen uint64) broker.ClientHandlers {
	return m.brokerClientHandlersFor(false, gen)
}

func (m *Manager) brokerClientHandlersFor(bot bool, gen uint64) broker.ClientHandlers {
	pool := m.brokerPool(bot)
	return broker.ClientHandlers{
		ManualAck: true,
		OnStdout: func(procID string, seq uint64, line []byte, _ bool) {
			m.brokerMu.Lock()
			if *pool.clientGen != gen || m.brokerStopping {
				m.brokerMu.Unlock()
				return
			}
			_, holding := (*pool.holdingProcs)[procID]
			if *pool.dialHolding || holding {
				lineCopy := append([]byte(nil), line...)
				appendBoundedBrokerEvent(pool.queuedByProc, procID, queuedBrokerEvent{
					kind:   brokerEvStdout,
					procID: procID,
					seq:    seq,
					line:   lineCopy,
				})
				var bypassConn brokerProcConn
				if !*pool.dialHolding && holding {
					if conn := (*pool.conns)[procID]; conn != nil && isPostAttachClientResponse(lineCopy, conn.InitialIDFloor()) {
						bypassConn = conn
					}
				}
				m.brokerMu.Unlock()
				if bypassConn != nil {
					// Immediately unblock post-attach synchronous client RPCs (e.g. CancelTurn/CloseSession
					// during startup rehydration) without advancing lastSeq or broker Ack past unreplayed frames.
					bypassConn.InjectIncomingLine(lineCopy)
				}
				return
			}
			conn := (*pool.conns)[procID]
			if conn != nil {
				m.brokerDispatchWG.Add(1)
			}
			m.brokerMu.Unlock()
			if conn != nil {
				defer m.brokerDispatchWG.Done()
				if !m.isStopping() && conn.InjectIncomingLineWithSeq(seq, line) {
					if !m.isStopping() {
						if bc := conn.BrokerClient(); bc != nil {
							bc.RecordAck(procID, seq)
						}
					}
				}
			}
		},
		OnStderr: func(procID, line string) {
			m.brokerMu.Lock()
			if *pool.clientGen != gen || m.brokerStopping {
				m.brokerMu.Unlock()
				return
			}
			_, holding := (*pool.holdingProcs)[procID]
			if *pool.dialHolding || holding {
				appendBoundedBrokerEvent(pool.queuedByProc, procID, queuedBrokerEvent{
					kind:       brokerEvStderr,
					procID:     procID,
					stderrLine: line,
				})
				m.brokerMu.Unlock()
				return
			}
			conn := (*pool.conns)[procID]
			m.brokerMu.Unlock()
			if conn != nil {
				conn.AppendStderrLine(line)
			}
		},
		OnProcExitedInstance: func(procID, agentType string, instanceID uint64, sessionIDs []string, exitErr string) {
			m.brokerMu.Lock()
			if *pool.clientGen != gen || m.brokerStopping {
				m.brokerMu.Unlock()
				return
			}
			_, holding := (*pool.holdingProcs)[procID]
			if *pool.dialHolding || holding {
				appendBoundedBrokerEvent(pool.queuedByProc, procID, queuedBrokerEvent{
					kind:       brokerEvExited,
					procID:     procID,
					instanceID: instanceID,
					exitErr:    exitErr,
				})
				m.brokerMu.Unlock()
				return
			}
			conn := (*pool.conns)[procID]
			if conn != nil {
				if matcher, ok := conn.(brokerInstanceMatcher); ok && !matcher.MatchesExitInstance(instanceID) {
					m.brokerMu.Unlock()
					return
				}
			}
			delete(*pool.conns, procID)
			m.brokerMu.Unlock()
			if conn != nil {
				var err error = io.EOF
				if msg := strings.TrimSpace(exitErr); msg != "" {
					err = errors.New(msg)
				}
				conn.TriggerRemoteExit(err)
			}
		},
		OnDisconnected: func(err error) {
			m.brokerMu.Lock()
			if *pool.clientGen != gen || m.brokerStopping {
				m.brokerMu.Unlock()
				return
			}
			// Invalidate gen so a racing Dial/DialOrSpawn cannot cache this already-dead client.
			*pool.clientGen = m.brokerGen.Add(1)
			*pool.client = nil
			*pool.attachingClient = nil
			*pool.dialHolding = false
			*pool.holdingProcs = nil
			*pool.queuedByProc = nil
			conns := make([]brokerProcConn, 0, len(*pool.conns))
			for procID, conn := range *pool.conns {
				if conn != nil {
					conns = append(conns, conn)
				}
				delete(*pool.conns, procID)
			}
			m.brokerMu.Unlock()

			disconnectErr := io.EOF
			if err != nil {
				disconnectErr = fmt.Errorf("%s disconnected: %w", pool.label, err)
			}
			for _, conn := range conns {
				conn.TriggerRemoteExit(disconnectErr)
			}
		},
	}
}

func (m *Manager) ensureBrokerClient(ctx context.Context) (*broker.Client, error) {
	return m.ensureBrokerClientFor(ctx, false)
}

func (m *Manager) ensureBotBrokerClient(ctx context.Context) (*broker.Client, error) {
	return m.ensureBrokerClientFor(ctx, true)
}

func (m *Manager) ensureBrokerClientFor(ctx context.Context, bot bool) (*broker.Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	pool := m.brokerPool(bot)
	m.brokerMu.Lock()
	if *pool.client != nil {
		c := *pool.client
		m.brokerMu.Unlock()
		return c, nil
	}
	if !*pool.enabled {
		m.brokerMu.Unlock()
		return nil, fmt.Errorf("%s is not configured", pool.label)
	}
	m.brokerMu.Unlock()

	pool.dialMu.Lock()
	defer pool.dialMu.Unlock()

	m.brokerMu.Lock()
	if *pool.client != nil {
		c := *pool.client
		m.brokerMu.Unlock()
		return c, nil
	}
	if !*pool.enabled {
		m.brokerMu.Unlock()
		return nil, fmt.Errorf("%s is not configured", pool.label)
	}
	opts := *pool.opts
	if bot {
		opts.BotMode = true
	}
	m.brokerMu.Unlock()

	m.mu.Lock()
	stopping := m.stopping
	m.mu.Unlock()
	if stopping {
		return nil, fmt.Errorf("runtime manager is stopping")
	}

	gen := m.brokerGen.Add(1)
	m.brokerMu.Lock()
	*pool.clientGen = gen
	sockPath := m.poolSocketPathLocked(bot)
	m.brokerMu.Unlock()

	client, welcome, err := broker.DialOrSpawn(ctx, opts, m.brokerClientHandlersFor(bot, gen))
	if err != nil {
		return nil, err
	}
	ver := version.Current()
	if !m.isStopping() && broker.IsStaleWelcome(welcome, ver.Version, ver.Commit) && len(welcome.Procs) == 0 && len(welcome.ExitedTombstones) == 0 {
		log.Printf("runtime: rolling over idle stale %s (pid=%d version=%q commit=%q)", pool.label, welcome.BrokerPID, welcome.BinaryVersion, welcome.BinaryCommit)
		gen = m.brokerGen.Add(1)
		m.brokerMu.Lock()
		*pool.clientGen = gen
		m.brokerMu.Unlock()
		stopAndCloseStaleBroker(ctx, client, sockPath)
		if m.isStopping() {
			return nil, fmt.Errorf("runtime manager is stopping")
		}
		client, _, err = broker.DialOrSpawn(ctx, opts, m.brokerClientHandlersFor(bot, gen))
		if err != nil {
			return nil, err
		}
	}

	m.mu.Lock()
	stopping = m.stopping
	m.mu.Unlock()
	m.brokerMu.Lock()
	if stopping || *pool.clientGen != gen {
		m.brokerMu.Unlock()
		_ = client.Close()
		return nil, fmt.Errorf("%s disconnected during connect", pool.label)
	}
	*pool.client = client
	m.brokerMu.Unlock()
	return client, nil
}

// Detach stops background loops and stream timers, detaches all BrokerAttachableDrivers,
// and closes the broker UDS client connection WITHOUT killing broker-hosted CLI processes.
func (m *Manager) Detach() {
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return
	}
	m.stopping = true
	for _, ms := range m.sessions {
		ms.stopTimersLocked()
	}
	drivers := make([]Driver, 0, len(m.drivers))
	for _, d := range m.drivers {
		drivers = append(drivers, d)
	}
	m.mu.Unlock()

	m.brokerMu.Lock()
	m.brokerStopping = true
	m.brokerMu.Unlock()
	m.brokerDispatchWG.Wait()

	m.baseCancel()
	m.bgWG.Wait()

	m.syncActiveTurnSnapshotsForDetach()

	for _, d := range drivers {
		if bad, ok := d.(BrokerAttachableDriver); ok {
			bad.Detach()
		}
	}

	resetPool := func(bot bool) *broker.Client {
		pool := m.brokerPool(bot)
		*pool.clientGen = m.brokerGen.Add(1)
		c := *pool.client
		*pool.client = nil
		*pool.attachingClient = nil
		*pool.conns = make(map[string]brokerProcConn)
		*pool.dialHolding = false
		*pool.holdingProcs = nil
		*pool.queuedByProc = nil
		return c
	}

	m.brokerMu.Lock()
	client := resetPool(false)
	botClient := resetPool(true)
	m.brokerMu.Unlock()

	if client != nil {
		_ = client.Close()
	}
	if botClient != nil {
		_ = botClient.Close()
	}
}

// KillAll terminates all broker-hosted CLI processes (across both human and bot brokers)
// without necessarily spawning a new broker.
func (m *Manager) KillAll(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	var firstErr error
	for _, bot := range []bool{false, true} {
		if err := m.killAllForPool(ctx, bot); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (m *Manager) killAllForPool(ctx context.Context, bot bool) error {
	pool := m.brokerPool(bot)
	m.brokerMu.Lock()
	client := *pool.client
	enabled := *pool.enabled
	sockPath := m.poolSocketPathLocked(bot)
	m.brokerMu.Unlock()

	if client != nil {
		err := client.KillAll(ctx, false)
		m.brokerMu.Lock()
		conns := make([]brokerProcConn, 0, len(*pool.conns))
		for procID, conn := range *pool.conns {
			if conn != nil {
				conns = append(conns, conn)
			}
			delete(*pool.conns, procID)
		}
		*pool.dialHolding = false
		*pool.holdingProcs = nil
		*pool.queuedByProc = nil
		m.brokerMu.Unlock()

		killNotice := fmt.Errorf("runtime process terminated")
		for _, conn := range conns {
			conn.TriggerRemoteExit(killNotice)
		}
		return err
	}
	if !enabled {
		return nil
	}
	tmpClient, _, err := broker.Dial(ctx, sockPath, broker.ClientHandlers{})
	if err != nil {
		if isBrokerUnavailableErr(err) {
			return nil
		}
		return err
	}
	killErr := tmpClient.KillAll(ctx, false)
	_ = tmpClient.Close()
	return killErr
}

func stopAndCloseStaleBroker(ctx context.Context, client *broker.Client, sockPath string) {
	if client == nil {
		return
	}
	killCtx, cancel := context.WithTimeout(ctx, staleBrokerKillTimeout)
	_ = client.KillAll(killCtx, true)
	cancel()
	_ = client.Close()
	if strings.TrimSpace(sockPath) != "" {
		_ = broker.WaitUnavailable(ctx, sockPath, staleBrokerWaitTimeout)
	}
}

func (m *Manager) rolloverIdleStaleBrokers(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	m.rolloverIdleStaleBroker(ctx, false)
	m.rolloverIdleStaleBroker(ctx, true)
}

func (m *Manager) rolloverIdleStaleBroker(ctx context.Context, bot bool) {
	ver := version.Current()
	pool := m.brokerPool(bot)
	m.brokerMu.Lock()
	if *pool.client == nil || !(*pool.client).IsStale(ver.Version, ver.Commit) || len(*pool.conns) > 0 {
		m.brokerMu.Unlock()
		return
	}
	m.brokerMu.Unlock()

	pool.dialMu.Lock()
	defer pool.dialMu.Unlock()

	m.mu.Lock()
	busy := m.stopping || len(m.opening) > 0
	m.mu.Unlock()
	if busy {
		return
	}

	m.brokerMu.Lock()
	client := *pool.client
	if client == nil || !client.IsStale(ver.Version, ver.Commit) || len(*pool.conns) > 0 {
		m.brokerMu.Unlock()
		return
	}
	sockPath := m.poolSocketPathLocked(bot)
	m.brokerMu.Unlock()

	statusCtx, cancel := context.WithTimeout(ctx, time.Second)
	status, err := client.Status(statusCtx)
	cancel()
	if err != nil || status == nil || len(status.Procs) > 0 {
		return
	}

	m.mu.Lock()
	busy = m.stopping || len(m.opening) > 0
	m.mu.Unlock()
	if busy {
		return
	}

	m.brokerMu.Lock()
	if *pool.client != client || len(*pool.conns) > 0 {
		m.brokerMu.Unlock()
		return
	}
	*pool.clientGen = m.brokerGen.Add(1)
	*pool.client = nil
	m.brokerMu.Unlock()

	log.Printf("runtime: rolling over now-idle stale %s (version=%q commit=%q)", pool.label, client.BinaryVersion(), client.BinaryCommit())
	stopAndCloseStaleBroker(ctx, client, sockPath)
}
