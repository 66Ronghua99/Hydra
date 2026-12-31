package main

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/peer"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/version"
)

type servePeerFlags struct {
	enabled         bool
	enabledSet      bool
	listen          string
	listenSet       bool
	discoverable    bool
	discoverableSet bool
}

func loadServeConfigAndKey(configDir string, pf servePeerFlags) (*config.Config, ed25519.PrivateKey, error) {
	cfgPath := filepath.Join(configDir, "config.yaml")
	var discPtr *bool
	if pf.discoverableSet {
		b := pf.discoverable
		discPtr = &b
	}

	var (
		cfg  *config.Config
		priv ed25519.PrivateKey
		err  error
	)
	if _, statErr := os.Stat(cfgPath); errors.Is(statErr, os.ErrNotExist) && pf.enabled {
		initListen := pf.listen
		if !pf.listenSet && strings.TrimSpace(os.Getenv("HYDRA_NO_SERVICE_CTL")) == "1" {
			initListen = "127.0.0.1:0"
		}
		cfg, _, priv, err = config.EnsureStandalonePeerConfig(configDir, initListen, discPtr)
		if err != nil {
			return nil, nil, fmt.Errorf("initialize standalone peer config: %w", err)
		}
	} else {
		cfg, err = config.Load(cfgPath)
		if err != nil {
			return nil, nil, fmt.Errorf("load config: %w", err)
		}
	}

	if pf.enabledSet {
		cfg.PeerEnabled = pf.enabled
	}
	if pf.listenSet {
		cfg.PeerListen = strings.TrimSpace(pf.listen)
	}
	if pf.discoverableSet {
		b := pf.discoverable
		cfg.PeerDiscoverable = &b
	}
	if err := config.ValidateCandidate(cfg); err != nil {
		return nil, nil, fmt.Errorf("invalid config: %w", err)
	}
	if !cfg.PeerEnabled && strings.TrimSpace(cfg.HubURL) == "" {
		return nil, nil, fmt.Errorf("config requires hub_url unless peer_enabled is true")
	}

	if priv == nil {
		keyPath := filepath.Join(configDir, "machine.key")
		if cfg.PeerEnabled && strings.TrimSpace(cfg.HubURL) == "" {
			_, priv, err = config.LoadOrCreateMachineKey(keyPath)
		} else {
			_, priv, err = config.LoadMachineKey(keyPath)
		}
		if err != nil {
			return nil, nil, fmt.Errorf("load machine key: %w", err)
		}
	}
	return cfg, priv, nil
}

type peerRuntime struct {
	store    *peer.Store
	pairing  *peer.PairingManager
	server   *peer.Server
	adminUDS *peer.AdminUDSServer
	mdnsAdv  *discovery.MDNSAdvertiser
}

func (p *peerRuntime) Close() {
	if p == nil {
		return
	}
	if p.mdnsAdv != nil {
		p.mdnsAdv.Close()
	}
	if p.adminUDS != nil {
		_ = p.adminUDS.Close()
	}
	if p.server != nil {
		_ = p.server.Close()
	}
}

func startPeerRuntime(
	ctx context.Context,
	configDir string,
	cfg *config.Config,
	priv ed25519.PrivateKey,
	g *guard.Guard,
	tc *client.TunnelClient,
	discoverableExplicit bool,
) (*peerRuntime, error) {
	if cfg == nil || !cfg.PeerEnabled {
		return nil, nil
	}
	storePath := filepath.Join(configDir, "peers_trusted.json")
	st, err := peer.NewStore(storePath, cfg.EffectivePeerDiscoverable())
	if err != nil {
		return nil, fmt.Errorf("init peer store: %w", err)
	}
	if discoverableExplicit {
		if err := st.SetDiscoverable(cfg.EffectivePeerDiscoverable()); err != nil {
			return nil, fmt.Errorf("apply --peer-discoverable override: %w", err)
		}
	}
	g.SetTrustedControllers(st.PublicKeysMap())

	pairing := peer.NewPairingManager()
	listenAddr := cfg.EffectivePeerListen()
	if strings.TrimSpace(cfg.PeerListen) == "" && strings.TrimSpace(os.Getenv("HYDRA_NO_SERVICE_CTL")) == "1" {
		// In sandboxed QA/test runs (HYDRA_NO_SERVICE_CTL=1) without an explicit
		// peer_listen override, bind an ephemeral loopback port so sandboxed
		// instances never collide with a live host agent-server on :7331 or
		// expose test daemons on the LAN.
		listenAddr = "127.0.0.1:0"
	}
	srv, err := peer.NewServer(peer.ServerOptions{
		MachineID:     cfg.MachineID,
		MachineNameFn: tc.MachineName,
		ModeFn:        g.Mode,
		ListenAddr:    listenAddr,
		PrivKey:       priv,
		Store:         st,
		Pairing:       pairing,
		Guard:         g,
		Transport:     tc,
	})
	if err != nil {
		return nil, fmt.Errorf("init peer server: %w", err)
	}
	if err := srv.Start(ctx); err != nil {
		return nil, fmt.Errorf("start peer server: %w", err)
	}

	pr := &peerRuntime{
		store:   st,
		pairing: pairing,
		server:  srv,
	}

	adminOpts := peer.AdminUDSOptions{
		Server:                  srv,
		Store:                   st,
		Pairing:                 pairing,
		Guard:                   g,
		Transport:               tc,
		TailscaleBin:            cfg.HubTransport.TailscaleBin,
		TailscaleSocket:         cfg.HubTransport.TailscaleSocket,
		RootlessTailscaleSocket: filepath.Join(configDir, "ts", "tailscaled.sock"),
	}
	if goruntime.GOOS == "windows" {
		adminOpts.TokenFilePath = filepath.Join(configDir, peer.DefaultAdminTokenFileName)
	} else {
		adminOpts.SockPath = filepath.Join(configDir, peer.DefaultAdminSocketName)
	}
	adminUDS, err := peer.NewAdminUDSServer(adminOpts)
	if err != nil {
		pr.Close()
		return nil, fmt.Errorf("init peer admin server: %w", err)
	}
	if err := adminUDS.Start(ctx); err != nil {
		pr.Close()
		return nil, fmt.Errorf("start peer admin server: %w", err)
	}
	pr.adminUDS = adminUDS

	sandboxMDNS := os.Getenv("HYDRA_NO_SERVICE_CTL") == "1" && os.Getenv("HYDRA_ENABLE_MDNS_IN_SANDBOX") == "1"
	if os.Getenv("HYDRA_NO_SERVICE_CTL") != "1" || sandboxMDNS {
		ver := version.Current()
		port := discovery.ExtractPeerPort(srv.Addr())
		if port == 0 {
			port = discovery.DefaultPeerPort
		}
		var advOpts discovery.MDNSAdvertiserOptions
		if sandboxMDNS {
			if os.Getenv("HYDRA_MDNS_ALLOW_LOOPBACK") == "1" {
				advOpts.AllowLoopback = true
			}
			if testAddr, ok := discovery.ValidateSandboxMDNSTestAddr(os.Getenv("HYDRA_MDNS_TEST_ADDR")); ok {
				advOpts.ListenAddr = testAddr
				advOpts.AllowLoopback = true
			}
		}
		mdnsAdv := discovery.NewMDNSAdvertiser(discovery.MDNSAdvertiserInfo{
			MachineID: cfg.MachineID,
			Name:      tc.MachineName(),
			OS:        ver.OS,
			Arch:      ver.Arch,
			Version:   ver.Version,
			Port:      port,
		}, advOpts)
		mdnsAdv.BindContext(ctx)
		pr.mdnsAdv = mdnsAdv
		st.SetOnDiscoverableChange(func(_ bool) {
			latest := st.Discoverable()
			if err := mdnsAdv.SetEnabled(latest); err != nil {
				log.Printf("warning: mDNS advertiser toggle(%v): %v", latest, err)
			}
		})
		if st.Discoverable() {
			if err := mdnsAdv.Start(ctx); err != nil {
				log.Printf("warning: mDNS advertiser start failed: %v", err)
			}
		}
	}

	log.Printf("agent-server peer listener ready on %s (discoverable=%v)", srv.Addr(), st.Discoverable())
	return pr, nil
}
