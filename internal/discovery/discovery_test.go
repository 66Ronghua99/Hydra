package discovery

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"math/big"
	"net"
	"net/http"
	"reflect"
	"sync/atomic"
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
