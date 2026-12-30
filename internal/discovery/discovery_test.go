package discovery

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func TestNormalizePeerAddress(t *testing.T) {
	validCases := []struct {
		raw  string
		want string
	}{
		{"192.168.1.10", "192.168.1.10:7331"},
		{"192.168.1.10:8443", "192.168.1.10:8443"},
		{"100.64.0.5", "100.64.0.5:7331"},
		{"fd7a:115c::1", "[fd7a:115c::1]:7331"},
		{"[fd7a:115c::1]:7339", "[fd7a:115c::1]:7339"},
		{"devbox.tailnet.ts.net", "devbox.tailnet.ts.net:7331"},
		{"DEVBOX.TS.NET:9000", "devbox.ts.net:9000"},
	}
	for _, tc := range validCases {
		got, err := NormalizePeerAddress(tc.raw, DefaultPeerPort)
		if err != nil || got != tc.want {
			t.Fatalf("NormalizePeerAddress(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}

	invalidCases := []string{
		"",
		"   ",
		"https://192.168.1.10:7331",
		"192.168.1.10/peer/info",
		"192.168.1.10:0",
		"192.168.1.10:99999",
		"0.0.0.0:7331",
		"224.0.0.251:5353",
		"bad host:7331",
		"-badhost:7331",
	}
	for _, raw := range invalidCases {
		if got, err := NormalizePeerAddress(raw, DefaultPeerPort); !errors.Is(err, ErrInvalidAddress) {
			t.Fatalf("NormalizePeerAddress(%q) = (%q, %v), want ErrInvalidAddress", raw, got, err)
		}
	}
}

func TestMDNSAdvertiserAndBrowserIsolatedLoopback(t *testing.T) {
	adv := NewMDNSAdvertiser(MDNSAdvertiserInfo{
		MachineID: "m_lan_box",
		Name:      "Studio LAN",
		OS:        "darwin",
		Arch:      "arm64",
		Version:   "0.1.0",
		Port:      7441,
	}, MDNSAdvertiserOptions{
		ListenAddr: "127.0.0.1:0",
		LocalIPsFn: func() []net.IP { return []net.IP{net.ParseIP("192.168.1.77").To4()} },
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := adv.Start(ctx); err != nil {
		t.Fatalf("adv.Start: %v", err)
	}
	defer adv.Close()

	browser := &MDNSBrowser{TargetAddr: adv.Addr()}
	entries, avail, err := browser.Browse(ctx, 250*time.Millisecond)
	if err != nil || !avail {
		t.Fatalf("Browse failed: avail=%v err=%v", avail, err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 mDNS entry, got %d: %+v", len(entries), entries)
	}
	e := entries[0]
	if e.MachineID != "m_lan_box" || e.Name != "Studio LAN" || e.Port != 7441 || !reflect.DeepEqual(e.Addresses, []string{"192.168.1.77:7441"}) {
		t.Fatalf("unexpected mDNS entry: %+v", e)
	}

	// Disabling advertiser stops LAN responses immediately.
	if err := adv.SetEnabled(false); err != nil {
		t.Fatalf("SetEnabled(false): %v", err)
	}
	entriesOff, _, _ := browser.Browse(ctx, 120*time.Millisecond)
	if len(entriesOff) != 0 {
		t.Fatalf("expected 0 entries after SetEnabled(false), got %+v", entriesOff)
	}

	// Re-enabling resumes advertising cleanly.
	if err := adv.SetEnabled(true); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}
	browser2 := &MDNSBrowser{TargetAddr: adv.Addr()}
	entriesOn, _, err := browser2.Browse(ctx, 250*time.Millisecond)
	if err != nil || len(entriesOn) != 1 {
		t.Fatalf("expected 1 entry after SetEnabled(true), got len=%d err=%v", len(entriesOn), err)
	}

	// Close is idempotent and returns immediately without leaking goroutines.
	adv.Close()
	adv.Close()
}

func TestEngineDiscoverTailscaleAndLANDedupAndTagging(t *testing.T) {
	pubA, _, _ := crypto.GenerateEd25519Keypair()
	pubB, _, _ := crypto.GenerateEd25519Keypair()
	pubSelf, _, _ := crypto.GenerateEd25519Keypair()

	var probeCalls atomic.Int32
	eng := NewEngine(EngineOptions{
		MaxProbeConcurrency: 4,
		ProbeTimeout:        time.Second,
		LANBrowseTimeout:    200 * time.Millisecond,
		CacheTTL:            30 * time.Second,
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return &tailscale.StatusInfo{
				Running: true,
				Peers: []tailscale.PeerInfo{
					{HostName: "node-a", TailscaleIPs: []string{"100.64.0.10"}, Online: true},
					{HostName: "node-offline", TailscaleIPs: []string{"100.64.0.99"}, Online: false},
					{HostName: "self-node", TailscaleIPs: []string{"100.64.0.1"}, Online: true},
				},
			}, nil
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]MDNSEntry, bool, error) {
			return []MDNSEntry{
				{MachineID: "m_a", Addresses: []string{"192.168.1.10:7331"}},
				{MachineID: "m_b", Addresses: []string{"192.168.1.20:7331"}},
			}, true, nil
		},
		ProbeFn: func(_ context.Context, addr string, _ time.Duration) (protocol.PeerInfoResponse, string, error) {
			probeCalls.Add(1)
			switch addr {
			case "100.64.0.10:7331", "192.168.1.10:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_a",
					Name:          "Alpha Box",
					OS:            "linux",
					Arch:          "amd64",
					Version:       "0.1.0",
					Discoverable:  true,
					Pairable:      addr == "192.168.1.10:7331",
					MachinePubKey: crypto.EncodePublicKey(pubA),
				}, addr, nil
			case "192.168.1.20:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_b",
					Name:          "Beta Mac",
					OS:            "darwin",
					Arch:          "arm64",
					Version:       "0.1.0",
					Discoverable:  true,
					MachinePubKey: crypto.EncodePublicKey(pubB),
				}, addr, nil
			case "100.64.0.1:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_self",
					Name:          "Self Mac",
					OS:            "darwin",
					Discoverable:  true,
					MachinePubKey: crypto.EncodePublicKey(pubSelf),
				}, addr, nil
			default:
				return protocol.PeerInfoResponse{}, addr, ErrPeerUnreachable
			}
		},
	})

	res := eng.Discover(context.Background(), DiscoverOptions{
		Refresh:       true,
		SelfMachineID: "m_self",
		PairedIDs:     map[string]bool{"m_b": true},
	})
	if !res.TailscaleAvailable || !res.LANAvailable || res.ScannedAt == 0 {
		t.Fatalf("unexpected discovery availability: %+v", res)
	}
	if len(res.Peers) != 3 {
		t.Fatalf("expected 3 deduplicated peers, got %d: %+v", len(res.Peers), res.Peers)
	}

	byID := make(map[string]DiscoveredPeer, len(res.Peers))
	for _, p := range res.Peers {
		byID[p.MachineID] = p
	}
	peerA := byID["m_a"]
	if !reflect.DeepEqual(peerA.Sources, []string{SourceTailscale, SourceLAN}) {
		t.Fatalf("expected m_a sources [tailscale lan], got %v", peerA.Sources)
	}
	if !reflect.DeepEqual(peerA.Addresses, []string{"100.64.0.10:7331", "192.168.1.10:7331"}) {
		t.Fatalf("expected m_a merged addresses, got %v", peerA.Addresses)
	}
	if !peerA.Pairable || peerA.AlreadyPaired || peerA.IsSelf {
		t.Fatalf("unexpected m_a flags: %+v", peerA)
	}
	if !byID["m_b"].AlreadyPaired || byID["m_b"].IsSelf {
		t.Fatalf("unexpected m_b flags: %+v", byID["m_b"])
	}
	if !byID["m_self"].IsSelf {
		t.Fatalf("expected m_self is_self=true, got %+v", byID["m_self"])
	}

	// Cached call (Refresh=false) must NOT re-probe while updating tags dynamically.
	callsBefore := probeCalls.Load()
	resCached := eng.Discover(context.Background(), DiscoverOptions{
		Refresh:       false,
		SelfMachineID: "m_self",
		PairedIDs:     map[string]bool{"m_a": true, "m_b": true},
	})
	if probeCalls.Load() != callsBefore {
		t.Fatalf("expected cached Discover not to re-probe")
	}
	for _, p := range resCached.Peers {
		if p.MachineID == "m_a" && !p.AlreadyPaired {
			t.Fatalf("expected cached Discover to recompute already_paired=true for m_a")
		}
	}
}

func startTestEd25519TLSServer(t *testing.T, handler http.Handler) (string, []byte) {
	t.Helper()
	pub, priv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "test-peer"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	tlsLn := tls.NewListener(rawLn, &tls.Config{
		MinVersion: tls.VersionTLS13,
		Certificates: []tls.Certificate{{
			Certificate: [][]byte{der},
			PrivateKey:  priv,
		}},
	})
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(tlsLn) }()
	t.Cleanup(func() { _ = srv.Close() })
	return rawLn.Addr().String(), pub
}

func TestProbePeerInfoChannelBindingAndErrorBranches(t *testing.T) {
	otherPub, _, _ := crypto.GenerateEd25519Keypair()
	var mode atomic.Int32 // 0=ok, 1=404, 2=mitm-wrong-pubkey
	var srvPubB64 atomic.Value

	addr, pub := startTestEd25519TLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			http.NotFound(w, r)
		case 2:
			_ = json.NewEncoder(w).Encode(protocol.PeerInfoResponse{
				MachineID:     "m_mitm",
				Name:          "MITM",
				OS:            "linux",
				Discoverable:  true,
				MachinePubKey: crypto.EncodePublicKey(otherPub),
			})
		default:
			_ = json.NewEncoder(w).Encode(protocol.PeerInfoResponse{
				MachineID:     "m_probe_ok",
				Name:          "Real Peer",
				OS:            "linux",
				Discoverable:  true,
				Pairable:      true,
				MachinePubKey: srvPubB64.Load().(string),
			})
		}
	}))
	srvPubB64.Store(crypto.EncodePublicKey(pub))

	eng := NewEngine()
	// 1. Valid peer succeeds with channel-bound pubkey.
	got, err := eng.ProbeAddress(context.Background(), addr, "", nil)
	if err != nil {
		t.Fatalf("ProbeAddress ok failed: %v", err)
	}
	if got.MachineID != "m_probe_ok" || !got.Pairable || !reflect.DeepEqual(got.Sources, []string{SourceManual}) {
		t.Fatalf("unexpected ProbeAddress result: %+v", got)
	}

	// 2. Discoverable=false (404) -> ErrNotDiscoverable -> ERR_NOT_DISCOVERABLE.
	mode.Store(1)
	if _, err := eng.ProbeAddress(context.Background(), addr, "", nil); !errors.Is(err, ErrNotDiscoverable) || ErrorCodeForProbeError(err) != "ERR_NOT_DISCOVERABLE" {
		t.Fatalf("expected ErrNotDiscoverable, got %v", err)
	}

	// 3. MITM cert/body pubkey mismatch -> rejected!
	mode.Store(2)
	if _, err := eng.ProbeAddress(context.Background(), addr, "", nil); !errors.Is(err, ErrPeerUnreachable) {
		t.Fatalf("expected channel-binding mismatch error, got %v", err)
	}

	// 4. Invalid address -> ERR_INVALID_ADDRESS.
	if _, err := eng.ProbeAddress(context.Background(), "http://bad/path", "", nil); !errors.Is(err, ErrInvalidAddress) || ErrorCodeForProbeError(err) != "ERR_INVALID_ADDRESS" {
		t.Fatalf("expected ErrInvalidAddress, got %v", err)
	}
}

func TestMDNSAdvertiserConcurrentToggleAndContextBinding(t *testing.T) {
	// 1. Cold start with BindContext (discoverable=false) -> later SetEnabled(true) -> ctx cancel closes cleanly.
	ctx, cancel := context.WithCancel(context.Background())
	advCold := NewMDNSAdvertiser(MDNSAdvertiserInfo{
		MachineID: "m_cold_ctx",
		Name:      "ColdCtx",
		Port:      7331,
	}, MDNSAdvertiserOptions{
		ListenAddr: "127.0.0.1:0",
		LocalIPsFn: func() []net.IP { return []net.IP{net.IPv4(127, 0, 0, 1)} },
	})
	advCold.BindContext(ctx)
	if advCold.Addr() != "" {
		t.Fatalf("expected cold advertiser not to bind before SetEnabled(true)")
	}
	if err := advCold.SetEnabled(true); err != nil {
		t.Fatalf("SetEnabled(true) on cold advertiser failed: %v", err)
	}
	if advCold.Addr() == "" {
		t.Fatalf("expected bound address after SetEnabled(true)")
	}
	cancel()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if advCold.Addr() == "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if advCold.Addr() != "" {
		t.Fatalf("expected cancelled lifecycle ctx to close advertiser bound via BindContext")
	}

	// 2. High-frequency concurrent SetEnabled(true/false) + Start + Close under -race (no WaitGroup panic/lost wakeup).
	for round := 0; round < 10; round++ {
		rCtx, rCancel := context.WithCancel(context.Background())
		adv := NewMDNSAdvertiser(MDNSAdvertiserInfo{
			MachineID: fmt.Sprintf("m_race_%d", round),
			Name:      "RaceBox",
			Port:      7331,
		}, MDNSAdvertiserOptions{
			ListenAddr: "127.0.0.1:0",
			LocalIPsFn: func() []net.IP { return []net.IP{net.IPv4(127, 0, 0, 1)} },
		})
		adv.BindContext(rCtx)

		var wg sync.WaitGroup
		for g := 0; g < 6; g++ {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for i := 0; i < 15; i++ {
					_ = adv.SetEnabled((id+i)%2 == 0)
					if i%5 == 0 {
						_ = adv.Start(rCtx)
					}
				}
			}(g)
		}
		wg.Wait()

		// Deterministic state convergence before Close:
		if err := adv.SetEnabled(true); err != nil {
			t.Fatalf("round %d SetEnabled(true) failed: %v", round, err)
		}
		if adv.Addr() == "" {
			t.Fatalf("round %d expected running socket after final SetEnabled(true)", round)
		}
		if err := adv.SetEnabled(false); err != nil {
			t.Fatalf("round %d SetEnabled(false) failed: %v", round, err)
		}
		if adv.Addr() != "" {
			t.Fatalf("round %d expected stopped socket after final SetEnabled(false)", round)
		}

		// Concurrent Close + ctx cancel.
		var closeWG sync.WaitGroup
		closeWG.Add(3)
		go func() { defer closeWG.Done(); adv.Close() }()
		go func() { defer closeWG.Done(); _ = adv.SetEnabled(true) }()
		go func() { defer closeWG.Done(); rCancel() }()
		closeWG.Wait()
		adv.Close()
		if adv.Addr() != "" {
			t.Fatalf("round %d expected empty addr after Close()", round)
		}
	}
}

func TestEngineDiscoverPreventsCrossSourceIdentityPoisoningAndPrioritizesTailscale(t *testing.T) {
	victimPub, _, _ := crypto.GenerateEd25519Keypair()
	attackerPub, _, _ := crypto.GenerateEd25519Keypair()
	dualPub, _, _ := crypto.GenerateEd25519Keypair()

	victimPubB64 := crypto.EncodePublicKey(victimPub)
	attackerPubB64 := crypto.EncodePublicKey(attackerPub)
	dualPubB64 := crypto.EncodePublicKey(dualPub)

	eng := NewEngine(EngineOptions{
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return &tailscale.StatusInfo{
				Running: true,
				Peers: []tailscale.PeerInfo{
					{HostName: "victim-ts", Online: true, TailscaleIPs: []string{"100.64.0.10"}},
					{HostName: "dual-ts", Online: true, TailscaleIPs: []string{"100.64.0.20"}},
				},
			}, nil
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]MDNSEntry, bool, error) {
			return []MDNSEntry{
				// Attacker on shared Wi-Fi spoofing victim's machine_id on 10.0.0.5 (lexicographically < 100.64.0.10!).
				{MachineID: "m_victim", Addresses: []string{"10.0.0.5:7331"}},
				// Genuine dual-homed node also reachable on 10.0.0.20 (lexicographically < 100.64.0.20!).
				{MachineID: "m_dual", Addresses: []string{"10.0.0.20:7331"}},
			}, true, nil
		},
		ProbeFn: func(_ context.Context, addr string, _ time.Duration) (protocol.PeerInfoResponse, string, error) {
			switch addr {
			case "100.64.0.10:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_victim",
					Name:          "Victim Box",
					OS:            "linux",
					Discoverable:  true,
					Pairable:      true,
					MachinePubKey: victimPubB64,
				}, addr, nil
			case "10.0.0.5:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_victim", // Spoofed ID, DIFFERENT pubkey!
					Name:          "Victim Box",
					OS:            "linux",
					Discoverable:  true,
					Pairable:      true,
					MachinePubKey: attackerPubB64,
				}, addr, nil
			case "100.64.0.20:7331", "10.0.0.20:7331":
				return protocol.PeerInfoResponse{
					MachineID:     "m_dual",
					Name:          "Dual Box",
					OS:            "linux",
					Discoverable:  true,
					Pairable:      true,
					MachinePubKey: dualPubB64,
				}, addr, nil
			default:
				return protocol.PeerInfoResponse{}, addr, ErrPeerUnreachable
			}
		},
	})

	res := eng.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if len(res.Peers) != 3 {
		t.Fatalf("expected 3 separate peers (victim, attacker, dual), got %d: %+v", len(res.Peers), res.Peers)
	}

	var foundVictim, foundAttacker, foundDual *DiscoveredPeer
	for i := range res.Peers {
		p := &res.Peers[i]
		switch p.MachinePubKey {
		case victimPubB64:
			foundVictim = p
		case attackerPubB64:
			foundAttacker = p
		case dualPubB64:
			foundDual = p
		}
	}
	if foundVictim == nil || foundAttacker == nil || foundDual == nil {
		t.Fatalf("missing expected peer identities in %+v", res.Peers)
	}
	// Legitimate Tailscale peer MUST NOT contain attacker's LAN address or "lan" source!
	if !reflect.DeepEqual(foundVictim.Addresses, []string{"100.64.0.10:7331"}) || !reflect.DeepEqual(foundVictim.Sources, []string{SourceTailscale}) {
		t.Fatalf("victim peer was poisoned by LAN spoofer: %+v", *foundVictim)
	}
	// Attacker MUST NOT inherit "tailscale" badge or victim's address!
	if !reflect.DeepEqual(foundAttacker.Addresses, []string{"10.0.0.5:7331"}) || !reflect.DeepEqual(foundAttacker.Sources, []string{SourceLAN}) {
		t.Fatalf("attacker peer unexpectedly merged with victim: %+v", *foundAttacker)
	}
	// Genuine dual-homed peer MUST merge AND sort Tailscale (100.64.0.20) BEFORE LAN (10.0.0.20)!
	if !reflect.DeepEqual(foundDual.Sources, []string{SourceTailscale, SourceLAN}) {
		t.Fatalf("expected dual peer sources [tailscale lan], got %v", foundDual.Sources)
	}
	if !reflect.DeepEqual(foundDual.Addresses, []string{"100.64.0.20:7331", "10.0.0.20:7331"}) {
		t.Fatalf("expected Tailscale address prioritized ahead of LAN 10.0.0.20, got %v", foundDual.Addresses)
	}
}

func TestMDNSWireAndFloodCaps(t *testing.T) {
	// 1. Oversized DNS name (> 255 bytes RFC 1035 limit) rejected.
	var oversized []byte
	for i := 0; i < 6; i++ {
		oversized = append(oversized, 50)
		for j := 0; j < 50; j++ {
			oversized = append(oversized, 'a')
		}
	}
	oversized = append(oversized, 0)
	if _, _, err := decodeDNSName(oversized, 0); err == nil {
		t.Fatalf("expected decodeDNSName to reject >255 byte name")
	}

	// 2. Packet exceeding maxMDNSRRs rejected before allocating.
	var hugeHdr [dnsHeaderSize]byte
	binary.BigEndian.PutUint16(hugeHdr[2:4], 0x8400)
	binary.BigEndian.PutUint16(hugeHdr[6:8], uint16(maxMDNSRRs+1))
	if _, _, _, err := decodeMDNSPacket(hugeHdr[:]); err == nil {
		t.Fatalf("expected decodeMDNSPacket to reject packet exceeding maxMDNSRRs")
	}

	// 3. parseMDNSResponseInto caps total entries at maxMDNSEntries and addresses per entry at maxAddrsPerEntry.
	dest := make(map[string]*MDNSEntry)
	for i := 0; i < maxMDNSEntries+30; i++ {
		ips := make([]net.IP, 0, maxAddrsPerEntry+6)
		for j := 1; j <= maxAddrsPerEntry+6; j++ {
			ips = append(ips, net.IPv4(192, 168, byte(i%250), byte(j)))
		}
		pkt := encodeMDNSResponse(MDNSAdvertiserInfo{
			MachineID: fmt.Sprintf("m_flood_%03d", i),
			Name:      "Flood",
			Port:      7331,
		}, ips, 120)
		_, _, rrs, err := decodeMDNSPacket(pkt)
		if err != nil {
			t.Fatalf("decode valid flood pkt %d: %v", i, err)
		}
		parseMDNSResponseInto(dest, rrs, nil)
	}
	if len(dest) != maxMDNSEntries {
		t.Fatalf("expected dest capped at %d entries, got %d", maxMDNSEntries, len(dest))
	}
	for id, entry := range dest {
		if len(entry.Addresses) > maxAddrsPerEntry {
			t.Fatalf("entry %s exceeded maxAddrsPerEntry (%d): got %d", id, maxAddrsPerEntry, len(entry.Addresses))
		}
	}

	// 4. Engine.Discover enforces maxMDNSEntries & maxAddrsPerEntry even for custom LANBrowseFn.
	var probed atomic.Int32
	eng := NewEngine(EngineOptions{
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return nil, errors.New("offline")
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]MDNSEntry, bool, error) {
			entries := make([]MDNSEntry, 0, maxMDNSEntries+20)
			for i := 0; i < maxMDNSEntries+20; i++ {
				addrs := make([]string, 0, maxAddrsPerEntry+5)
				for j := 1; j <= maxAddrsPerEntry+5; j++ {
					addrs = append(addrs, fmt.Sprintf("192.168.%d.%d:7331", i%250, j))
				}
				entries = append(entries, MDNSEntry{
					MachineID: fmt.Sprintf("m_lan_%d", i),
					Addresses: addrs,
				})
			}
			return entries, true, nil
		},
		ProbeFn: func(_ context.Context, addr string, _ time.Duration) (protocol.PeerInfoResponse, string, error) {
			probed.Add(1)
			return protocol.PeerInfoResponse{}, addr, ErrPeerUnreachable
		},
	})
	_ = eng.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if int(probed.Load()) > maxMDNSEntries*maxAddrsPerEntry {
		t.Fatalf("expected LAN probes capped at <= %d, got %d", maxMDNSEntries*maxAddrsPerEntry, probed.Load())
	}
}

func TestMergeProbeOutcomesCaseInsensitiveTieBreak(t *testing.T) {
	pub1, _, _ := crypto.GenerateEd25519Keypair()
	pub2, _, _ := crypto.GenerateEd25519Keypair()
	out := mergeProbeOutcomes([]probeOutcome{
		{
			info:   protocol.PeerInfoResponse{MachineID: "m_z", Name: "alpha", MachinePubKey: crypto.EncodePublicKey(pub1)},
			addr:   "100.64.0.2:7331",
			source: SourceTailscale,
		},
		{
			info:   protocol.PeerInfoResponse{MachineID: "m_a", Name: "Alpha", MachinePubKey: crypto.EncodePublicKey(pub2)},
			addr:   "100.64.0.1:7331",
			source: SourceTailscale,
		},
	})
	if len(out) != 2 || out[0].MachineID != "m_a" || out[1].MachineID != "m_z" {
		t.Fatalf("expected case-only name collision to tie-break by MachineID (m_a before m_z), got %+v", out)
	}
}

func TestEngineTailscaleStatusTimeoutIndependentOfProbeTimeout(t *testing.T) {
	// Default engine gives Tailscale status 5s even when ProbeTimeout is shorter.
	var observedRemaining time.Duration
	eng := NewEngine(EngineOptions{
		ProbeTimeout: 500 * time.Millisecond,
		TailscaleStatusFn: func(ctx context.Context) (*tailscale.StatusInfo, error) {
			if dl, ok := ctx.Deadline(); ok {
				observedRemaining = time.Until(dl)
			}
			return &tailscale.StatusInfo{Running: true}, nil
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]MDNSEntry, bool, error) {
			return nil, false, nil
		},
	})
	res := eng.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if !res.TailscaleAvailable {
		t.Fatalf("expected TailscaleAvailable=true")
	}
	if observedRemaining < 3*time.Second {
		t.Fatalf("expected default Tailscale status timeout ~5s (independent of 500ms probe timeout), got %s", observedRemaining)
	}

	// Explicit TailscaleStatusTimeout override is honored.
	var overrideRemaining time.Duration
	engOverride := NewEngine(EngineOptions{
		TailscaleStatusTimeout: 250 * time.Millisecond,
		TailscaleStatusFn: func(ctx context.Context) (*tailscale.StatusInfo, error) {
			if dl, ok := ctx.Deadline(); ok {
				overrideRemaining = time.Until(dl)
			}
			return nil, errors.New("not running")
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]MDNSEntry, bool, error) {
			return nil, false, nil
		},
	})
	_ = engOverride.Discover(context.Background(), DiscoverOptions{Refresh: true})
	if overrideRemaining <= 0 || overrideRemaining > 400*time.Millisecond {
		t.Fatalf("expected TailscaleStatusTimeout override ~250ms, got %s", overrideRemaining)
	}
}

func TestValidateSandboxMDNSTestAddr(t *testing.T) {
	if got, ok := ValidateSandboxMDNSTestAddr("127.0.0.1:15353"); !ok || got != "127.0.0.1:15353" {
		t.Fatalf("expected valid loopback mDNS test addr, got (%q, %v)", got, ok)
	}
	for _, bad := range []string{"", "127.0.0.1:0", "192.168.1.10:5353", "224.0.0.251:5353", "8.8.8.8:5353", "localhost:5353"} {
		if got, ok := ValidateSandboxMDNSTestAddr(bad); ok {
			t.Fatalf("expected unsafe mDNS test addr %q rejected, got %q", bad, got)
		}
	}
}

func TestUsableLANIPv4FilteringAndProbeTimeoutHeadroom(t *testing.T) {
	if defaultProbeTimeout < 3*time.Second {
		t.Fatalf("defaultProbeTimeout=%s is too short for Tailscale DERP / waking peer probes (want >= 3s)", defaultProbeTimeout)
	}
	valid := []string{"192.168.3.33", "10.0.0.5", "172.16.1.20"}
	for _, raw := range valid {
		v4, ok := isUsableLANIPv4(net.ParseIP(raw))
		if !ok || v4.String() != raw {
			t.Fatalf("expected %s to be accepted as usable LAN IPv4, got (%v, %v)", raw, v4, ok)
		}
	}
	rejected := []string{"127.0.0.1", "169.254.1.2", "100.64.0.1", "100.94.247.66", "224.0.0.251", "0.0.0.0", "fd7a:115c::1"}
	for _, raw := range rejected {
		if v4, ok := isUsableLANIPv4(net.ParseIP(raw)); ok {
			t.Fatalf("expected %s to be rejected as non-LAN IPv4, got %v", raw, v4)
		}
	}
}

func TestBindMulticastSendInterfaceLoopback(t *testing.T) {
	lo, ok := findLoopbackMulticastInterface()
	if !ok {
		t.Skip("no loopback interface available")
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	defer func() { _ = conn.Close() }()

	// Reject nil / non-IPv4 addresses cleanly without invoking syscalls.
	if err := bindMulticastSendInterface(conn, lo.Iface, nil); err == nil {
		t.Fatal("expected error for nil IPv4 address")
	}
	if err := bindMulticastSendInterface(conn, lo.Iface, net.IPv6loopback); err == nil {
		t.Fatal("expected error for IPv6-only address")
	}

	// Valid loopback IPv4 exercises the OS-specific sockopt path safely without touching host LAN.
	if err := bindMulticastSendInterface(conn, lo.Iface, lo.IPv4); err != nil {
		t.Fatalf("bindMulticastSendInterface(loopback): %v", err)
	}
}

func TestMDNSBrowserMulticastDoesNotFailOnActiveLAN(t *testing.T) {
	if strings.TrimSpace(os.Getenv("HYDRA_NO_SERVICE_CTL")) == "1" && strings.TrimSpace(os.Getenv("HYDRA_ENABLE_MDNS_IN_SANDBOX")) != "1" {
		t.Skip("skipping host LAN multicast probe under HYDRA_NO_SERVICE_CTL=1 sandbox guard")
	}
	ifaces := collectLANMulticastInterfaces()
	if len(ifaces) == 0 {
		t.Skip("no active LAN multicast interfaces in test environment")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, avail, err := (&MDNSBrowser{}).Browse(ctx, 300*time.Millisecond)
	if err != nil {
		if errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("host OS denied local network multicast for unentitled test binary: %v", err)
		}
		t.Fatalf("expected interface-bound mDNS Browse to succeed on active LAN (%d ifaces), got avail=%v err=%v", len(ifaces), avail, err)
	}
	if !avail {
		t.Fatalf("expected interface-bound mDNS Browse avail=true on active LAN (%d ifaces)", len(ifaces))
	}
}
