package peerclient

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
)

const (
	KnownPeersFileName       = "known_peers.json"
	defaultDialTimeout       = 5 * time.Second
	defaultPairTimeout       = 10 * time.Second
	defaultInitialBackoff    = time.Second
	defaultMaxBackoff        = 10 * time.Second
	wsPeerHandshakeTimeout   = 15 * time.Second
	maxPairResponseBodyBytes = 16 << 10
)

var (
	ErrInvalidAddress    = discovery.ErrInvalidAddress
	ErrInvalidCode       = errors.New("invalid pairing code")
	ErrInvalidPubKey     = errors.New("invalid expected_pubkey")
	ErrPubKeyMismatch    = errors.New("peer public key mismatch")
	ErrCodeExpired       = errors.New("pairing code has expired")
	ErrPairingLocked     = errors.New("pairing temporarily locked due to failed attempts")
	ErrRateLimited       = errors.New("pairing rate limit exceeded")
	ErrPeerUnreachable   = errors.New("peer is unreachable")
	ErrCannotRemoveLocal = errors.New("cannot remove local machine")
	ErrPeerNotFound      = errors.New("peer not found")
)

// ControllerIdentity identifies this desktop gateway when authenticating to peers.
type ControllerIdentity struct {
	ID           string
	Name         string
	PublicKeyB64 string
	PrivateKey   ed25519.PrivateKey
}

// ManagerOptions configures PeerClientManager.
type ManagerOptions struct {
	DataDir               string
	Identity              ControllerIdentity
	Router                *relay.Router
	LocalAdmin            *LocalAdminClient
	LocalPeerAddrOverride string
	DialTimeout           time.Duration
	HappyEyeballsStagger  time.Duration
	InitialBackoff        time.Duration
	MaxBackoff            time.Duration
	Now                   func() time.Time
}

type peerRuntimeState struct {
	online        bool
	activeAddress string
	lastSeenAt    int64
	mode          string
}

type peerWorker struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// Manager manages outbound TLS+pubkey-pinned /ws/peer connections to the local
// agent-server (zero-code auto-auth) and all paired remote peers (multi-address
// failover + exponential backoff reconnect), mounting them into relay.Router.
type Manager struct {
	store                *Store
	identity             ControllerIdentity
	router               *relay.Router
	localAdmin           *LocalAdminClient
	localAddrOver        string
	dialTimeout          time.Duration
	happyEyeballsStagger time.Duration
	initialBackoff       time.Duration
	maxBackoff           time.Duration
	nowFn                func() time.Time

	mu           sync.RWMutex
	started      bool
	closed       bool
	rootCtx      context.Context
	rootStop     context.CancelFunc
	localPeer    *KnownPeerRecord
	states       map[string]*peerRuntimeState
	workers      map[string]*peerWorker
	clockOffsets map[string]time.Duration

	wg        sync.WaitGroup
	closeOnce sync.Once
}

// NewManager initializes the persistent known_peers.json store and PeerClientManager.
func NewManager(opts ManagerOptions) (*Manager, error) {
	if strings.TrimSpace(opts.DataDir) == "" {
		return nil, errors.New("peerclient data dir is required")
	}
	if strings.TrimSpace(opts.Identity.ID) == "" || len(opts.Identity.PrivateKey) != ed25519.PrivateKeySize {
		return nil, errors.New("valid controller identity is required")
	}
	if opts.Router == nil {
		return nil, errors.New("relay router is required")
	}
	st, err := NewStore(filepath.Join(opts.DataDir, KnownPeersFileName))
	if err != nil {
		return nil, err
	}
	dialTO := opts.DialTimeout
	if dialTO <= 0 {
		dialTO = defaultDialTimeout
	}
	initBackoff := opts.InitialBackoff
	if initBackoff <= 0 {
		initBackoff = defaultInitialBackoff
	}
	maxBackoff := opts.MaxBackoff
	if maxBackoff <= 0 {
		maxBackoff = defaultMaxBackoff
	}
	stagger := opts.HappyEyeballsStagger
	if stagger <= 0 {
		stagger = defaultHappyEyeballsStagger
	}
	return &Manager{
		store:                st,
		identity:             opts.Identity,
		router:               opts.Router,
		localAdmin:           opts.LocalAdmin,
		localAddrOver:        strings.TrimSpace(opts.LocalPeerAddrOverride),
		dialTimeout:          dialTO,
		happyEyeballsStagger: stagger,
		initialBackoff:       initBackoff,
		maxBackoff:           maxBackoff,
		nowFn:                opts.Now,
		states:               make(map[string]*peerRuntimeState),
		workers:              make(map[string]*peerWorker),
		clockOffsets:         make(map[string]time.Duration),
	}, nil
}

// Start launches the local zero-code auto-connect loop and per-peer reconnect
// workers for every persisted remote peer. Safe to call once.
func (m *Manager) Start(ctx context.Context) {
	m.mu.Lock()
	if m.started || m.closed {
		m.mu.Unlock()
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	rootCtx, rootStop := context.WithCancel(ctx)
	m.rootCtx = rootCtx
	m.rootStop = rootStop
	m.started = true
	startLocal := m.localAdmin != nil
	if startLocal {
		m.wg.Add(1)
	}
	persisted := m.store.List()
	m.mu.Unlock()

	if startLocal {
		go func() {
			defer m.wg.Done()
			m.runLocalAutoConnectLoop(rootCtx)
		}()
	}

	for _, rec := range persisted {
		m.startOrRestartWorker(rec.MachineID)
	}
}

// Close deterministically stops all local & remote connection workers,
// disconnects attached outbound peers from relay.Router, and waits for all
// goroutines to exit (zero leaks).
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.closeOnce.Do(func() {
		m.mu.Lock()
		m.closed = true
		stop := m.rootStop
		var machineIDs []string
		if m.localPeer != nil {
			machineIDs = append(machineIDs, m.localPeer.MachineID)
		}
		for id, w := range m.workers {
			machineIDs = append(machineIDs, id)
			w.cancel()
		}
		m.mu.Unlock()

		if stop != nil {
			stop()
		}
		for _, id := range machineIDs {
			m.router.DisconnectMachine(id, "peer client manager shutting down")
		}
		m.wg.Wait()
	})
}

// RemovePeer unbinds a paired remote peer, immediately terminates its connection
// worker and Relay tunnel, removes it from known_peers.json, and broadcasts updates.
func (m *Manager) RemovePeer(machineID string) error {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return ErrPeerNotFound
	}
	if localID := m.SelfMachineID(); localID != "" && id == localID {
		return ErrCannotRemoveLocal
	}

	m.mu.Lock()
	w := m.workers[id]
	delete(m.workers, id)
	m.mu.Unlock()

	if w != nil {
		w.cancel()
		m.router.DisconnectMachine(id, "peer removed")
		<-w.done
	} else {
		m.router.DisconnectMachine(id, "peer removed")
	}

	m.mu.Lock()
	delete(m.states, id)
	delete(m.clockOffsets, id)
	m.mu.Unlock()

	removed, err := m.store.Remove(id)
	if err != nil {
		return err
	}
	if !removed && w == nil {
		return ErrPeerNotFound
	}
	m.broadcastPeersUpdated()
	return nil
}

// ListPeers returns the local machine (if discovered) followed by all persisted
// remote peers enriched with live online and active_address state.
func (m *Manager) ListPeers() []KnownPeerRecord {
	persisted := m.store.List()
	out := make([]KnownPeerRecord, 0, len(persisted)+1)
	if localRec, ok := m.getLocalPeerSnapshot(); ok {
		out = append(out, localRec)
	}
	for _, rec := range persisted {
		out = append(out, m.enrichRecord(rec))
	}
	return out
}

// ListPeerMachines implements relay.PeerDirectory so GET /api/machines exposes
// both the local machine (is_local=true) and all paired remote machines.
func (m *Manager) ListPeerMachines() []relay.PeerMachineEntry {
	peers := m.ListPeers()
	out := make([]relay.PeerMachineEntry, 0, len(peers))
	for _, p := range peers {
		m.mu.RLock()
		st := m.states[p.MachineID]
		var lastSeen int64
		var mode string
		if st != nil {
			lastSeen = st.lastSeenAt
			mode = st.mode
		}
		m.mu.RUnlock()

		port := discovery.ExtractPeerPort(p.ActiveAddress)
		if port == 0 && len(p.Addresses) > 0 {
			port = discovery.ExtractPeerPort(p.Addresses[0])
		}
		if port == 0 {
			port = discovery.DefaultPeerPort
		}
		out = append(out, relay.PeerMachineEntry{
			MachineID:     p.MachineID,
			Name:          p.Name,
			OS:            p.OS,
			Arch:          p.Arch,
			Version:       p.Version,
			Mode:          mode,
			LastSeenAt:    lastSeen,
			IsLocal:       p.IsLocal,
			Addresses:     p.Addresses,
			ActiveAddress: p.ActiveAddress,
			PeerPort:      port,
		})
	}
	return out
}

// SelfMachineID returns the local agent-server's machine_id once discovered.
func (m *Manager) SelfMachineID() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.localPeer == nil {
		return ""
	}
	return m.localPeer.MachineID
}

// PairedMachineIDs returns the set of currently paired remote machine IDs.
func (m *Manager) PairedMachineIDs() map[string]bool {
	persisted := m.store.List()
	out := make(map[string]bool, len(persisted))
	for _, p := range persisted {
		out[p.MachineID] = true
	}
	return out
}

func (m *Manager) startOrRestartWorker(machineID string) {
	m.mu.Lock()
	if !m.started || m.closed {
		m.mu.Unlock()
		return
	}
	old := m.workers[machineID]
	wCtx, wCancel := context.WithCancel(m.rootCtx)
	w := &peerWorker{
		cancel: wCancel,
		done:   make(chan struct{}),
	}
	m.workers[machineID] = w
	m.wg.Add(1)
	m.mu.Unlock()

	if old != nil {
		old.cancel()
		m.router.DisconnectMachine(machineID, "peer updated")
	}

	go func() {
		defer m.wg.Done()
		defer close(w.done)
		if old != nil {
			select {
			case <-old.done:
			case <-wCtx.Done():
				return
			}
		}
		m.runRemotePeerLoop(wCtx, machineID)
	}()
}

func (m *Manager) runLocalAutoConnectLoop(ctx context.Context) {
	backoff := m.initialBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		connected, err := m.connectLocalOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if connected {
			backoff = m.initialBackoff
		} else if err != nil {
			log.Printf("desktop local peer connect retry in %s: %v", backoff, err)
		}
		if !sleepWithContext(ctx, jitteredDelay(backoff)) {
			return
		}
		backoff *= 2
		if backoff > m.maxBackoff {
			backoff = m.maxBackoff
		}
	}
}

func (m *Manager) connectLocalOnce(ctx context.Context) (bool, error) {
	authCtx, authCancel := context.WithTimeout(ctx, localAdminTimeout)
	pairResp, err := m.localAdmin.AuthorizeLocal(authCtx, m.identity.ID, m.identity.Name, m.identity.PublicKeyB64)
	authCancel()
	if err != nil {
		return false, fmt.Errorf("authorize local controller: %w", err)
	}

	statusCtx, statusCancel := context.WithTimeout(ctx, localAdminTimeout)
	st, err := m.localAdmin.Status(statusCtx)
	statusCancel()
	if err != nil {
		return false, fmt.Errorf("query local peer status: %w", err)
	}

	pubB64 := strings.TrimSpace(pairResp.MachinePubKey)
	if pubB64 == "" {
		pubB64 = strings.TrimSpace(st.MachinePubKey)
	}
	expectedPub, err := crypto.DecodePublicKey(pubB64)
	if err != nil {
		return false, fmt.Errorf("decode local machine_pubkey: %w", err)
	}

	dialAddr := m.localAddrOver
	if dialAddr == "" {
		dialAddr = DeriveLoopbackPeerAddr(st.PeerListen)
	}
	machineID := strings.TrimSpace(pairResp.MachineID)
	if machineID == "" {
		machineID = strings.TrimSpace(st.MachineID)
	}

	endpoints := FormatLocalEndpoints(st)
	addrs := mergeAddresses([]string{dialAddr}, endpoints)

	m.mu.Lock()
	m.localPeer = &KnownPeerRecord{
		MachineID:     machineID,
		Name:          fallbackString(strings.TrimSpace(pairResp.Name), st.MachineName),
		MachinePubKey: crypto.EncodePublicKey(expectedPub),
		OS:            pairResp.OS,
		Arch:          pairResp.Arch,
		Version:       pairResp.Version,
		Addresses:     addrs,
		IsLocal:       true,
	}
	m.mu.Unlock()

	conn, okPayload, err := m.dialAndAuthPeerWS(ctx, dialAddr, machineID, expectedPub)
	if err != nil {
		return false, err
	}

	m.setPeerOnline(machineID, dialAddr, okPayload.Mode)
	m.broadcastPeersUpdated()
	defer func() {
		m.setPeerOffline(machineID)
		m.broadcastPeersUpdated()
	}()

	meta := relay.MachineRuntimeMeta{
		MachineID: machineID,
		Name:      fallbackString(strings.TrimSpace(okPayload.Name), pairResp.Name),
		Online:    true,
		Mode:      okPayload.Mode,
		Version:   okPayload.Version,
		Channel:   okPayload.Channel,
		Commit:    okPayload.Commit,
		OS:        okPayload.OS,
		Arch:      okPayload.Arch,
	}
	_ = m.router.AttachOutboundMachineConn(ctx, meta, okPayload.Capabilities, conn)
	return true, nil
}

func (m *Manager) runRemotePeerLoop(ctx context.Context, machineID string) {
	backoff := m.initialBackoff
	var lastAddr string
	preferFailover := false

	for {
		if ctx.Err() != nil {
			return
		}
		rec, expectedPub, ok := m.store.Get(machineID)
		if !ok {
			return
		}
		candidates := orderCandidateAddresses(rec.Addresses, lastAddr, preferFailover)
		connected := false
		conn, okPayload, addr, dialErr := m.dialPeerHappyEyeballs(ctx, candidates, machineID, expectedPub)
		if dialErr == nil && conn != nil {
			connected = true
			lastAddr = addr
			backoff = m.initialBackoff
			preferFailover = true

			_ = m.store.UpdateMetadata(machineID, okPayload.Name, okPayload.OS, okPayload.Arch, okPayload.Version)
			m.setPeerOnline(machineID, addr, okPayload.Mode)
			m.broadcastPeersUpdated()

			meta := relay.MachineRuntimeMeta{
				MachineID: machineID,
				Name:      fallbackString(strings.TrimSpace(okPayload.Name), rec.Name),
				Online:    true,
				Mode:      okPayload.Mode,
				Version:   okPayload.Version,
				Channel:   okPayload.Channel,
				Commit:    okPayload.Commit,
				OS:        fallbackString(strings.TrimSpace(okPayload.OS), rec.OS),
				Arch:      fallbackString(strings.TrimSpace(okPayload.Arch), rec.Arch),
			}
			_ = m.router.AttachOutboundMachineConn(ctx, meta, okPayload.Capabilities, conn)

			if ctx.Err() != nil {
				return
			}
			m.setPeerOffline(machineID)
			m.broadcastPeersUpdated()
		}

		if ctx.Err() != nil {
			return
		}
		if connected {
			if !sleepWithContext(ctx, m.initialBackoff/2) {
				return
			}
			continue
		}
		preferFailover = false
		if !sleepWithContext(ctx, jitteredDelay(backoff)) {
			return
		}
		backoff *= 2
		if backoff > m.maxBackoff {
			backoff = m.maxBackoff
		}
	}
}

func (m *Manager) setPeerOnline(machineID, activeAddr, mode string) {
	nowUnix := time.Now().Unix()
	m.mu.Lock()
	m.states[machineID] = &peerRuntimeState{
		online:        true,
		activeAddress: activeAddr,
		lastSeenAt:    nowUnix,
		mode:          mode,
	}
	m.mu.Unlock()
}

func (m *Manager) setPeerOffline(machineID string) {
	nowUnix := time.Now().Unix()
	m.mu.Lock()
	st := m.states[machineID]
	if st == nil {
		st = &peerRuntimeState{}
		m.states[machineID] = st
	}
	st.online = false
	st.activeAddress = ""
	st.lastSeenAt = nowUnix
	m.mu.Unlock()
}

func (m *Manager) getLocalPeerSnapshot() (KnownPeerRecord, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.localPeer == nil {
		return KnownPeerRecord{}, false
	}
	cp := *m.localPeer
	cp.Addresses = append([]string{}, m.localPeer.Addresses...)
	if st := m.states[cp.MachineID]; st != nil {
		cp.Online = st.online
		cp.ActiveAddress = st.activeAddress
	}
	return cp, true
}

func (m *Manager) enrichRecord(rec KnownPeerRecord) KnownPeerRecord {
	m.mu.RLock()
	st := m.states[rec.MachineID]
	if st != nil {
		rec.Online = st.online
		rec.ActiveAddress = st.activeAddress
	}
	m.mu.RUnlock()
	return rec
}

func (m *Manager) broadcastPeersUpdated() {
	if m.router == nil {
		return
	}
	m.router.BroadcastEvent("peers.updated", map[string]any{
		"peers": m.ListPeers(),
	})
}

func orderCandidateAddresses(addrs []string, lastSuccess string, preferFailover bool) []string {
	if len(addrs) <= 1 || lastSuccess == "" {
		return append([]string{}, addrs...)
	}
	out := make([]string, 0, len(addrs))
	if preferFailover {
		foundLast := false
		for _, a := range addrs {
			if a == lastSuccess {
				foundLast = true
				continue
			}
			out = append(out, a)
		}
		if foundLast {
			out = append(out, lastSuccess)
		}
		return out
	}
	out = append(out, lastSuccess)
	for _, a := range addrs {
		if a != lastSuccess {
			out = append(out, a)
		}
	}
	return out
}

func jitteredDelay(base time.Duration) time.Duration {
	if base <= 0 {
		return 10 * time.Millisecond
	}
	d := time.Duration(float64(base) * (0.8 + rand.Float64()*0.4))
	if d <= 0 {
		return time.Millisecond
	}
	return d
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}
