package rpcwiring

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func TestDiscoverPeersRPC_ReadOnlySandboxAndTailscaleFiltering(t *testing.T) {
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")
	tc, _, _, _, _ := newCoworkerTestTunnel(t, config.ModeReadOnly)
	ctx := context.Background()

	// 1. Default sandbox behavior without injected discovery engine returns safe empty list
	//    even in readonly mode and without any write signature.
	rawEmpty, rpcErr := tc.dispatch(ctx, protocol.ActionDiscoverPeers, json.RawMessage(`{}`))
	if rpcErr != nil {
		t.Fatalf("discover_peers in sandbox readonly mode failed: %+v", rpcErr)
	}
	emptyResp, ok := rawEmpty.(protocol.DiscoverPeersRPCResponse)
	if !ok {
		t.Fatalf("unexpected response type: %T", rawEmpty)
	}
	if len(emptyResp.Peers) != 0 || emptyResp.TailscaleAvailable || emptyResp.LANAvailable {
		t.Fatalf("expected empty sandbox response, got %+v", emptyResp)
	}

	// 2. With a real discovery.Engine using mock Tailscale/LAN providers, DiscoverPeersForRPC
	//    strips self, preserves Tailscale+LAN metadata, and never exposes secrets.
	eng := discovery.NewEngine(discovery.EngineOptions{
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return &tailscale.StatusInfo{
				Running:      true,
				LoggedIn:     true,
				BackendState: "Running",
				Self: &tailscale.PeerInfo{
					HostName:     "self-mac",
					DNSName:      "self-mac.tail.ts.net",
					TailscaleIPs: []string{"100.64.0.1"},
					OS:           "darwin",
					Online:       true,
				},
				Peers: []tailscale.PeerInfo{
					{
						HostName:     "gpu-linux",
						DNSName:      "gpu-linux.tail.ts.net",
						TailscaleIPs: []string{"100.64.0.22"},
						OS:           "linux",
						Online:       true,
					},
					{
						HostName:     "self-dup",
						TailscaleIPs: []string{"100.64.0.1"},
						OS:           "darwin",
						Online:       true,
					},
				},
			}, nil
		},
		LANBrowseFn: func(_ context.Context, _ time.Duration) ([]discovery.MDNSEntry, bool, error) {
			return nil, true, nil
		},
		ProbeFn: func(_ context.Context, addr string, _ time.Duration) (protocol.PeerInfoResponse, string, error) {
			if addr == "100.64.0.1:7331" {
				return protocol.PeerInfoResponse{
					MachineID:     "m1",
					Name:          "Self-Mac",
					OS:            "darwin",
					Arch:          "arm64",
					Version:       "v0.2.0",
					Discoverable:  true,
					Pairable:      true,
					MachinePubKey: "pk-self",
				}, addr, nil
			}
			return protocol.PeerInfoResponse{
				MachineID:     "m_gpu",
				Name:          "GPU-Linux",
				OS:            "linux",
				Arch:          "amd64",
				Version:       "v0.2.0",
				Discoverable:  true,
				Pairable:      false,
				MachinePubKey: "pk-gpu",
			}, addr, nil
		},
	})

	tc.SetPeerDiscovery(func(discoverCtx context.Context, refresh bool) protocol.DiscoverPeersRPCResponse {
		return DiscoverPeersForRPC(discoverCtx, eng, "m1", refresh)
	})

	rawFound, rpcErr := tc.dispatch(ctx, protocol.ActionDiscoverPeers, json.RawMessage(`{"refresh":true}`))
	if rpcErr != nil {
		t.Fatalf("discover_peers with mock engine failed: %+v", rpcErr)
	}
	foundResp := rawFound.(protocol.DiscoverPeersRPCResponse)
	if !foundResp.TailscaleAvailable || !foundResp.LANAvailable {
		t.Fatalf("expected TailscaleAvailable & LANAvailable true, got %+v", foundResp)
	}
	if len(foundResp.Peers) != 1 {
		t.Fatalf("expected self filtered out and 1 remote peer returned, got %+v", foundResp.Peers)
	}
	peer := foundResp.Peers[0]
	if peer.MachineID != "m_gpu" || peer.Name != "GPU-Linux" || peer.MachinePubKey != "pk-gpu" {
		t.Fatalf("unexpected discovered peer entry: %+v", peer)
	}
	if len(peer.Addresses) == 0 || peer.Addresses[0] != "100.64.0.22:7331" {
		t.Fatalf("expected Tailscale address 100.64.0.22:7331, got %+v", peer.Addresses)
	}
	if len(peer.Sources) != 1 || peer.Sources[0] != discovery.SourceTailscale {
		t.Fatalf("expected tailscale source, got %+v", peer.Sources)
	}
}
