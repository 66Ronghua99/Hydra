package discovery

import (
	"context"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

const (
	defaultMaxProbeConcurrency    = 16
	defaultDiscoverCacheTTL       = 5 * time.Second
	defaultTailscaleStatusTimeout = 5 * time.Second
)

// EngineOptions configures the 3-way peer discovery engine (all fields optional).
type EngineOptions struct {
	MaxProbeConcurrency    int
	ProbeTimeout           time.Duration
	TailscaleStatusTimeout time.Duration
	LANBrowseTimeout       time.Duration
	CacheTTL               time.Duration
	DefaultPeerPort        int
	TailscaleStatusFn      func(ctx context.Context) (*tailscale.StatusInfo, error)
	LANBrowseFn            func(ctx context.Context, timeout time.Duration) ([]MDNSEntry, bool, error)
	ProbeFn                func(ctx context.Context, addr string, timeout time.Duration) (protocol.PeerInfoResponse, string, error)
	NowFn                  func() time.Time
}

// DiscoverOptions supplies per-call tagging and cache behavior.
type DiscoverOptions struct {
	Refresh       bool
	SelfMachineID string
	PairedIDs     map[string]bool
}

// Engine discovers reachable Hydra P2P peers across Tailscale (Tailnet),
// LAN mDNS (_hydra-peer._tcp), and manual address probes, merging duplicates by machine_id.
type Engine struct {
	maxConc         int
	probeTimeout    time.Duration
	tsStatusTimeout time.Duration
	lanTimeout      time.Duration
	cacheTTL        time.Duration
	defaultPeerPort int
	tsStatusFn      func(ctx context.Context) (*tailscale.StatusInfo, error)
	lanBrowseFn     func(ctx context.Context, timeout time.Duration) ([]MDNSEntry, bool, error)
	probeFn         func(ctx context.Context, addr string, timeout time.Duration) (protocol.PeerInfoResponse, string, error)
	nowFn           func() time.Time

	cacheMu     sync.Mutex
	cachedAt    time.Time
	cachedRes   DiscoverResult
	hasCacheRes bool
}

// NewEngine constructs a 3-way discovery Engine with safe bounded defaults.
func NewEngine(opts ...EngineOptions) *Engine {
	var o EngineOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	maxConc := o.MaxProbeConcurrency
	if maxConc <= 0 {
		maxConc = defaultMaxProbeConcurrency
	}
	probeTimeout := o.ProbeTimeout
	if probeTimeout <= 0 {
		probeTimeout = defaultProbeTimeout
	}
	tsStatusTimeout := o.TailscaleStatusTimeout
	if tsStatusTimeout <= 0 {
		tsStatusTimeout = defaultTailscaleStatusTimeout
	}
	lanTimeout := o.LANBrowseTimeout
	if lanTimeout <= 0 {
		lanTimeout = mdnsDefaultBrowseTimeout
	}
	cacheTTL := o.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = defaultDiscoverCacheTTL
	}
	defaultPort := o.DefaultPeerPort
	if defaultPort <= 0 {
		defaultPort = DefaultPeerPort
	}
	tsFn := o.TailscaleStatusFn
	if tsFn == nil {
		tsFn = func(ctx context.Context) (*tailscale.StatusInfo, error) {
			return (&tailscale.Client{}).Status(ctx)
		}
	}
	lanFn := o.LANBrowseFn
	if lanFn == nil {
		browser := &MDNSBrowser{}
		lanFn = browser.Browse
	}
	probeFn := o.ProbeFn
	if probeFn == nil {
		probeFn = ProbePeerInfo
	}
	nowFn := o.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}

	return &Engine{
		maxConc:         maxConc,
		probeTimeout:    probeTimeout,
		tsStatusTimeout: tsStatusTimeout,
		lanTimeout:      lanTimeout,
		cacheTTL:        cacheTTL,
		defaultPeerPort: defaultPort,
		tsStatusFn:      tsFn,
		lanBrowseFn:     lanFn,
		probeFn:         probeFn,
		nowFn:           nowFn,
	}
}

type probeTarget struct {
	addr   string
	source string
}

type probeOutcome struct {
	info   protocol.PeerInfoResponse
	addr   string
	source string
}

// Discover scans Tailscale and LAN mDNS concurrently, probes each candidate's
// TLS /peer/info with bounded concurrency, and merges duplicates by machine_id.
func (e *Engine) Discover(ctx context.Context, opts DiscoverOptions) DiscoverResult {
	now := e.nowFn()
	if !opts.Refresh {
		e.cacheMu.Lock()
		if e.hasCacheRes && now.Sub(e.cachedAt) < e.cacheTTL {
			cached := cloneDiscoverResult(e.cachedRes)
			e.cacheMu.Unlock()
			applyDiscoverTags(cached.Peers, opts.SelfMachineID, opts.PairedIDs)
			return cached
		}
		e.cacheMu.Unlock()
	}

	var (
		tsAvailable  bool
		lanAvailable bool
		tsTargets    []probeTarget
		lanTargets   []probeTarget
		wg           sync.WaitGroup
	)

	wg.Add(2)
	go func() {
		defer wg.Done()
		stCtx, cancel := context.WithTimeout(ctx, e.tsStatusTimeout)
		defer cancel()
		st, err := e.tsStatusFn(stCtx)
		if err != nil || st == nil || !st.Running {
			return
		}
		tsAvailable = true
		portStr := strconv.Itoa(e.defaultPeerPort)
		seen := make(map[string]struct{})
		for _, peer := range st.Peers {
			if !peer.Online {
				continue
			}
			for _, ip := range peer.TailscaleIPs {
				trimmed := strings.TrimSpace(ip)
				if trimmed == "" {
					continue
				}
				addr := net.JoinHostPort(trimmed, portStr)
				if _, dup := seen[addr]; !dup {
					seen[addr] = struct{}{}
					tsTargets = append(tsTargets, probeTarget{addr: addr, source: SourceTailscale})
				}
			}
		}
	}()

	go func() {
		defer wg.Done()
		entries, avail, err := e.lanBrowseFn(ctx, e.lanTimeout)
		if err != nil {
			return
		}
		lanAvailable = avail
		seen := make(map[string]struct{})
		if len(entries) > maxMDNSEntries {
			entries = entries[:maxMDNSEntries]
		}
		for _, entry := range entries {
			addedForEntry := 0
			for _, addr := range entry.Addresses {
				if addedForEntry >= maxAddrsPerEntry {
					break
				}
				norm, nerr := NormalizePeerAddress(addr, e.defaultPeerPort)
				if nerr != nil {
					continue
				}
				if _, dup := seen[norm]; !dup {
					seen[norm] = struct{}{}
					lanTargets = append(lanTargets, probeTarget{addr: norm, source: SourceLAN})
					addedForEntry++
				}
			}
		}
	}()
	wg.Wait()

	allTargets := make([]probeTarget, 0, len(tsTargets)+len(lanTargets))
	allTargets = append(allTargets, tsTargets...)
	allTargets = append(allTargets, lanTargets...)

	outcomes := e.probeTargetsConcurrently(ctx, allTargets)
	peers := mergeProbeOutcomes(outcomes)

	res := DiscoverResult{
		Peers:              peers,
		TailscaleAvailable: tsAvailable,
		LANAvailable:       lanAvailable,
		ScannedAt:          e.nowFn().Unix(),
	}

	e.cacheMu.Lock()
	e.cachedAt = e.nowFn()
	e.cachedRes = cloneDiscoverResult(res)
	e.hasCacheRes = true
	e.cacheMu.Unlock()

	applyDiscoverTags(res.Peers, opts.SelfMachineID, opts.PairedIDs)
	return res
}

// ProbeAddress validates rawAddr and probes GET /peer/info over TLS 1.3.
func (e *Engine) ProbeAddress(ctx context.Context, rawAddr, selfMachineID string, pairedIDs map[string]bool) (DiscoveredPeer, error) {
	normAddr, err := NormalizePeerAddress(rawAddr, e.defaultPeerPort)
	if err != nil {
		return DiscoveredPeer{}, err
	}
	info, resolvedAddr, err := e.probeFn(ctx, normAddr, e.probeTimeout)
	if err != nil {
		return DiscoveredPeer{}, err
	}
	peer := DiscoveredPeer{
		MachineID:     info.MachineID,
		Name:          info.Name,
		OS:            info.OS,
		Arch:          info.Arch,
		Version:       info.Version,
		MachinePubKey: info.MachinePubKey,
		Addresses:     []string{resolvedAddr},
		Sources:       []string{SourceManual},
		Pairable:      info.Pairable,
		AlreadyPaired: pairedIDs[info.MachineID],
		IsSelf:        selfMachineID != "" && info.MachineID == selfMachineID,
	}
	return peer, nil
}

func (e *Engine) probeTargetsConcurrently(ctx context.Context, targets []probeTarget) []probeOutcome {
	if len(targets) == 0 {
		return nil
	}
	sem := make(chan struct{}, e.maxConc)
	var (
		mu       sync.Mutex
		outcomes []probeOutcome
		wg       sync.WaitGroup
	)
	for _, tgt := range targets {
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			wg.Wait()
			return outcomes
		}
		wg.Add(1)
		go func(t probeTarget) {
			defer func() {
				<-sem
				wg.Done()
			}()
			info, normAddr, err := e.probeFn(ctx, t.addr, e.probeTimeout)
			if err != nil {
				return
			}
			mu.Lock()
			outcomes = append(outcomes, probeOutcome{info: info, addr: normAddr, source: t.source})
			mu.Unlock()
		}(tgt)
	}
	wg.Wait()
	return outcomes
}

type peerIdentityKey struct {
	machineID string
	pubKey    string
}

type mergedPeerAcc struct {
	peer          DiscoveredPeer
	addrSourceMin map[string]int
}

func sourcePriorityRank(s string) int {
	switch s {
	case SourceTailscale:
		return 0
	case SourceLAN:
		return 1
	case SourceManual:
		return 2
	default:
		return 3
	}
}

func mergeProbeOutcomes(outcomes []probeOutcome) []DiscoveredPeer {
	// Strictly key deduplication by cryptographic identity (machine_id, machine_pubkey)
	// so a rogue LAN peer spoofing a Tailscale peer's machine_id can NEVER merge into
	// or poison the legitimate peer's addresses or "tailscale" source badge.
	byIdentity := make(map[peerIdentityKey]*mergedPeerAcc)
	for _, o := range outcomes {
		key := peerIdentityKey{
			machineID: o.info.MachineID,
			pubKey:    o.info.MachinePubKey,
		}
		acc, exists := byIdentity[key]
		if !exists {
			acc = &mergedPeerAcc{
				peer: DiscoveredPeer{
					MachineID:     o.info.MachineID,
					Name:          o.info.Name,
					OS:            o.info.OS,
					Arch:          o.info.Arch,
					Version:       o.info.Version,
					MachinePubKey: o.info.MachinePubKey,
					Addresses:     []string{},
					Sources:       []string{},
					Pairable:      o.info.Pairable,
				},
				addrSourceMin: make(map[string]int),
			}
			byIdentity[key] = acc
		} else {
			if acc.peer.Name == "" {
				acc.peer.Name = o.info.Name
			}
			acc.peer.Pairable = acc.peer.Pairable || o.info.Pairable
		}
		if o.addr != "" {
			rank := sourcePriorityRank(o.source)
			if prev, ok := acc.addrSourceMin[o.addr]; !ok {
				acc.addrSourceMin[o.addr] = rank
				acc.peer.Addresses = append(acc.peer.Addresses, o.addr)
			} else if rank < prev {
				acc.addrSourceMin[o.addr] = rank
			}
		}
		if o.source != "" && !containsStr(acc.peer.Sources, o.source) {
			acc.peer.Sources = append(acc.peer.Sources, o.source)
		}
	}

	out := make([]DiscoveredPeer, 0, len(byIdentity))
	for _, acc := range byIdentity {
		sortSourcesCanonical(acc.peer.Sources)
		// Prefer Tailscale addresses ahead of LAN addresses so pairing/dialing defaults
		// to the authenticated Tailnet path before LAN fallback.
		sort.Slice(acc.peer.Addresses, func(i, j int) bool {
			ai, aj := acc.peer.Addresses[i], acc.peer.Addresses[j]
			ri, rj := acc.addrSourceMin[ai], acc.addrSourceMin[aj]
			if ri != rj {
				return ri < rj
			}
			return ai < aj
		})
		out = append(out, acc.peer)
	}
	sort.Slice(out, func(i, j int) bool {
		li, lj := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if li != lj {
			return li < lj
		}
		if out[i].MachineID != out[j].MachineID {
			return out[i].MachineID < out[j].MachineID
		}
		// Prefer peers observed over Tailscale if an imposter reused both Name and MachineID.
		iTS := containsStr(out[i].Sources, SourceTailscale)
		jTS := containsStr(out[j].Sources, SourceTailscale)
		if iTS != jTS {
			return iTS
		}
		return out[i].MachinePubKey < out[j].MachinePubKey
	})
	return out
}

func sortSourcesCanonical(sources []string) {
	sort.Slice(sources, func(i, j int) bool {
		ri, rj := sourcePriorityRank(sources[i]), sourcePriorityRank(sources[j])
		if ri != rj {
			return ri < rj
		}
		return sources[i] < sources[j]
	})
}

func applyDiscoverTags(peers []DiscoveredPeer, selfMachineID string, pairedIDs map[string]bool) {
	selfID := strings.TrimSpace(selfMachineID)
	for i := range peers {
		peers[i].IsSelf = selfID != "" && peers[i].MachineID == selfID
		peers[i].AlreadyPaired = pairedIDs != nil && pairedIDs[peers[i].MachineID]
	}
}

func cloneDiscoverResult(in DiscoverResult) DiscoverResult {
	out := DiscoverResult{
		Peers:              make([]DiscoveredPeer, len(in.Peers)),
		TailscaleAvailable: in.TailscaleAvailable,
		LANAvailable:       in.LANAvailable,
		ScannedAt:          in.ScannedAt,
	}
	for i, p := range in.Peers {
		cp := p
		cp.Addresses = append([]string{}, p.Addresses...)
		cp.Sources = append([]string{}, p.Sources...)
		out.Peers[i] = cp
	}
	return out
}

func containsStr(slice []string, target string) bool {
	for _, s := range slice {
		if s == target {
			return true
		}
	}
	return false
}
