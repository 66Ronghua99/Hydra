package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/compress"
	"github.com/66Ronghua99/Hydra/internal/hub/desktop"
	"github.com/66Ronghua99/Hydra/internal/hub/notify"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	hubupdater "github.com/66Ronghua99/Hydra/internal/hub/updater"
	"github.com/66Ronghua99/Hydra/internal/hub/webui"
	"github.com/66Ronghua99/Hydra/internal/updater"
	"github.com/66Ronghua99/Hydra/internal/version"
)

const alertNotifyTimeout = 15 * time.Second

func main() {
	if err := fssec.HardenDLLSearchPath(); err != nil {
		log.Printf("warning: harden DLL search path: %v", err)
	}
	if len(os.Args) < 2 {
		log.Fatalf("usage: hub <init|pair-local|serve|version> [flags]")
	}
	switch os.Args[1] {
	case "init":
		runInit(os.Args[2:])
	case "pair-local":
		runPairLocal(os.Args[2:])
	case "serve":
		runServe(os.Args[2:])
	case "version", "--version", "-version":
		fmt.Println(version.Current().String())
	default:
		log.Fatalf("unknown subcommand %q (expected init, pair-local, serve, or version)", os.Args[1])
	}
}

type serveOptions struct {
	DBPath                string
	Addr                  string
	PublicURL             string
	SecureCookies         bool
	TLSCert               string
	TLSKey                string
	DesktopLocal          bool
	DesktopDataDir        string
	DesktopTokenFile      string
	DesktopControlFile    string
	DesktopAgentConfigDir string
	DesktopLocalPeerUDS   string
	DesktopLocalPeerAddr  string
	TailscaleServe        bool
	AllowFunnel           bool
	AllowedTailscaleUsers []string
	UpdateRepo            string
	UpdateMode            string
	UpdateProxy           string
	UpdateMirror          string
	HubServiceLabel       string
	HubServiceName        string
	HubSystemdSystem      bool
	SecurityConfig        security.Config
}

func parseServeOptions(args []string) (*serveOptions, error) {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	dbPath := fs.String("db", "hub.db", "SQLite database path")
	addr := fs.String("addr", ":8080", "Listen address")
	publicURL := fs.String("public-url", "https://localhost:8080", "External Hub URL")
	secureCookies := fs.Bool("secure-cookies", true, "Set Secure flag on auth cookies")
	tlsCert := fs.String("tls-cert", "", "Optional TLS certificate PEM path (for direct HTTPS)")
	tlsKey := fs.String("tls-key", "", "Optional TLS private key PEM path")
	desktopLocal := fs.Bool("desktop-local", false, "Run isolated loopback desktop local gateway (no login/TOTP; strictly 127.0.0.1/[::1])")
	desktopDataDir := fs.String("desktop-data-dir", "", "Desktop local mode data directory for controller.key and local db (requires --desktop-local)")
	desktopTokenFile := fs.String("desktop-token-file", "", "Desktop local mode one-time launch bootstrap token file path (requires --desktop-local)")
	desktopControlFile := fs.String("desktop-control-file", "", "Optional local desktop control bridge file path for in-app updates (requires --desktop-local)")
	desktopAgentConfigDir := fs.String("desktop-agent-config-dir", "", "Local agent-server config directory for peer-admin.sock (default ~/.hydra; requires --desktop-local)")
	desktopLocalPeerUDS := fs.String("desktop-local-peer-uds", "", "Explicit local peer-admin.sock UDS path (requires --desktop-local)")
	desktopLocalPeerAddr := fs.String("desktop-local-peer-addr", "", "Optional override for local peer TLS address (requires --desktop-local)")
	tailscaleServe := fs.Bool("tailscale-serve", false, "Run Hub behind local tailscale serve HTTPS reverse proxy (requires loopback --addr, https:// --public-url, and --secure-cookies=true)")
	allowFunnel := fs.Bool("allow-funnel", false, "Allow Tailscale Funnel public internet requests (default false: fail-closed 403)")
	allowedTailscaleUsersRaw := fs.String("allowed-tailscale-users", "", "Optional comma-separated Tailscale-User-Login allowlist for Owner routes (requires --tailscale-serve)")
	updateRepo := fs.String("update-repo", updater.DefaultRepo, "GitHub owner/repo for release and dev self-updates")
	updateMode := fs.String("update-mode", "", "Update network acceleration mode (direct|proxy|mirror; falls back to HYDRA_HUB_UPDATE_MODE)")
	updateProxy := fs.String("update-proxy", "", "Update HTTP/HTTPS/SOCKS5 proxy URL (falls back to HYDRA_HUB_UPDATE_PROXY)")
	updateMirror := fs.String("update-mirror", "", "Update HTTPS mirror base URL (falls back to HYDRA_HUB_UPDATE_MIRROR)")
	hubServiceLabel := fs.String("hub-service-label", updater.DefaultHubLabel, "macOS launchd service label for Hub self-updates")
	hubServiceName := fs.String("hub-service-name", updater.DefaultHubService, "Linux systemd unit name for Hub self-updates")
	hubSystemdSystem := fs.Bool("hub-systemd-system", false, "Use system-wide systemd unit instead of user unit for Hub self-updates")
	if err := fs.Parse(args); err != nil {
		return nil, fmt.Errorf("parse flags: %w", err)
	}

	explicit := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		explicit[f.Name] = true
	})

	if (*tlsCert == "") != (*tlsKey == "") {
		return nil, fmt.Errorf("--tls-cert and --tls-key must either both be provided or both be empty")
	}
	if !*desktopLocal && (strings.TrimSpace(*desktopDataDir) != "" ||
		strings.TrimSpace(*desktopTokenFile) != "" ||
		strings.TrimSpace(*desktopControlFile) != "" ||
		strings.TrimSpace(*desktopAgentConfigDir) != "" ||
		strings.TrimSpace(*desktopLocalPeerUDS) != "" ||
		strings.TrimSpace(*desktopLocalPeerAddr) != "") {
		return nil, fmt.Errorf("--desktop-* flags require --desktop-local")
	}

	effDBPath := *dbPath
	effAddr := *addr
	effPublicURL := *publicURL
	effSecureCookies := *secureCookies
	effDesktopDataDir := strings.TrimSpace(*desktopDataDir)
	effDesktopTokenFile := strings.TrimSpace(*desktopTokenFile)
	effDesktopControlFile := strings.TrimSpace(*desktopControlFile)
	effDesktopAgentConfigDir := strings.TrimSpace(*desktopAgentConfigDir)
	effDesktopLocalPeerUDS := strings.TrimSpace(*desktopLocalPeerUDS)
	effDesktopLocalPeerAddr := strings.TrimSpace(*desktopLocalPeerAddr)

	if *desktopLocal {
		if *tlsCert != "" || *tlsKey != "" {
			return nil, fmt.Errorf("--desktop-local cannot be combined with --tls-cert/--tls-key")
		}
		if !explicit["addr"] {
			effAddr = "127.0.0.1:8080"
		}
		if !explicit["public-url"] {
			if host, port, err := net.SplitHostPort(strings.TrimSpace(effAddr)); err == nil && host != "" && port != "" {
				effPublicURL = "http://" + net.JoinHostPort(host, port)
			}
		}
		if !explicit["secure-cookies"] {
			effSecureCookies = false
		}
		if effDesktopDataDir == "" || (effDesktopAgentConfigDir == "" && effDesktopLocalPeerUDS == "") {
			homeDir, err := os.UserHomeDir()
			if err != nil {
				return nil, fmt.Errorf("resolve home directory for desktop-local paths: %w", err)
			}
			if effDesktopDataDir == "" {
				effDesktopDataDir = filepath.Join(homeDir, ".hydra", "desktop")
			}
			if effDesktopAgentConfigDir == "" {
				effDesktopAgentConfigDir = filepath.Join(homeDir, ".hydra")
			}
		}
		if !explicit["db"] {
			effDBPath = filepath.Join(effDesktopDataDir, "hub.db")
		}
		if effDesktopTokenFile == "" {
			effDesktopTokenFile = filepath.Join(effDesktopDataDir, "launch.token")
		}
		if effDesktopLocalPeerUDS == "" && effDesktopAgentConfigDir != "" {
			effDesktopLocalPeerUDS = peerclient.DefaultLocalAdminEndpoint(effDesktopAgentConfigDir)
		}
	}

	allowedTailscaleUsers, err := security.ParseAllowedTailscaleUsers(*allowedTailscaleUsersRaw)
	if err != nil {
		return nil, fmt.Errorf("invalid --allowed-tailscale-users: %w", err)
	}
	secCfg := security.Config{
		Addr:                  effAddr,
		PublicURL:             effPublicURL,
		SecureCookies:         effSecureCookies,
		DesktopLocal:          *desktopLocal,
		TailscaleServe:        *tailscaleServe,
		AllowFunnel:           *allowFunnel,
		AllowedTailscaleUsers: allowedTailscaleUsers,
	}
	if err := security.ValidateConfig(secCfg); err != nil {
		return nil, fmt.Errorf("invalid hub security config: %w", err)
	}

	return &serveOptions{
		DBPath:                effDBPath,
		Addr:                  effAddr,
		PublicURL:             effPublicURL,
		SecureCookies:         effSecureCookies,
		TLSCert:               *tlsCert,
		TLSKey:                *tlsKey,
		DesktopLocal:          *desktopLocal,
		DesktopDataDir:        effDesktopDataDir,
		DesktopTokenFile:      effDesktopTokenFile,
		DesktopControlFile:    effDesktopControlFile,
		DesktopAgentConfigDir: effDesktopAgentConfigDir,
		DesktopLocalPeerUDS:   effDesktopLocalPeerUDS,
		DesktopLocalPeerAddr:  effDesktopLocalPeerAddr,
		TailscaleServe:        *tailscaleServe,
		AllowFunnel:           *allowFunnel,
		AllowedTailscaleUsers: allowedTailscaleUsers,
		UpdateRepo:            *updateRepo,
		UpdateMode:            *updateMode,
		UpdateProxy:           *updateProxy,
		UpdateMirror:          *updateMirror,
		HubServiceLabel:       *hubServiceLabel,
		HubServiceName:        *hubServiceName,
		HubSystemdSystem:      *hubSystemdSystem,
		SecurityConfig:        secCfg,
	}, nil
}

type serveRuntime struct {
	handler         http.Handler
	desktopIdentity *desktop.Identity
	peerMgr         *peerclient.Manager
	router          *relay.Router
}

func (sr *serveRuntime) Start(ctx context.Context) {
	if sr != nil && sr.peerMgr != nil {
		sr.peerMgr.Start(ctx)
	}
}

func (sr *serveRuntime) Close() {
	if sr != nil && sr.peerMgr != nil {
		sr.peerMgr.Close()
	}
}

func buildServeHandler(opts *serveOptions, st *store.Store, getenv func(string) string) (http.Handler, *desktop.Identity, error) {
	rt, err := buildServeRuntime(opts, st, getenv)
	if err != nil {
		return nil, nil, err
	}
	return rt.handler, rt.desktopIdentity, nil
}

func buildServeRuntime(opts *serveOptions, st *store.Store, getenv func(string) string) (*serveRuntime, error) {
	netCfg, netSource, netUpdatedAt, err := resolveInitialNetworkConfig(st, opts.UpdateMode, opts.UpdateProxy, opts.UpdateMirror, getenv)
	if err != nil {
		return nil, fmt.Errorf("invalid hub update network config: %w", err)
	}
	if netCfg.Mode != updater.NetworkModeDirect {
		maskedProxy, _ := updater.RedactProxyURL(netCfg.ProxyURL)
		log.Printf("Hub update network acceleration active: mode=%s source=%s proxy=%q mirror=%q", netCfg.Mode, netSource, maskedProxy, netCfg.MirrorURL)
	}

	disp := notify.NewDispatcher(st, nil)
	authSvc := auth.NewService(st, opts.SecureCookies, func(title, body string) {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), alertNotifyTimeout)
			defer cancel()
			disp.Send(ctx, title, body, opts.PublicURL)
		}()
	})
	authSvc.SetTrustTailscaleProxy(opts.TailscaleServe)

	router := relay.NewRouter(st, authSvc, disp, opts.PublicURL)
	router.SetTailscaleServe(opts.TailscaleServe)

	var desktopIdentity *desktop.Identity
	var desktopHandler *desktop.Handler
	var peerMgr *peerclient.Manager
	if opts.DesktopLocal {
		desktopIdentity, err = desktop.LoadOrCreateIdentity(opts.DesktopDataDir)
		if err != nil {
			return nil, fmt.Errorf("init desktop identity: %w", err)
		}
		sessionSecret := make([]byte, 32)
		if _, err := rand.Read(sessionSecret); err != nil {
			return nil, fmt.Errorf("generate desktop session secret: %w", err)
		}
		err = authSvc.EnableDesktopLocal(auth.DesktopLocalConfig{
			ControllerID:     desktopIdentity.ControllerID,
			ControllerName:   desktopIdentity.ControllerName,
			ControllerPubKey: desktopIdentity.PublicKeyB64,
			SessionSecret:    sessionSecret,
		})
		clear(sessionSecret)
		if err != nil {
			return nil, fmt.Errorf("enable desktop local auth: %w", err)
		}
		bootstrapMgr, err := desktop.NewBootstrapManager(opts.DesktopTokenFile, desktop.DefaultBootstrapTTL, nil)
		if err != nil {
			return nil, fmt.Errorf("init desktop bootstrap token: %w", err)
		}
		desktopHandler, err = desktop.NewHandler(desktopIdentity, bootstrapMgr, authSvc, opts.PublicURL)
		if err != nil {
			return nil, fmt.Errorf("init desktop handler: %w", err)
		}
		if opts.DesktopControlFile != "" {
			desktopHandler.SetDesktopControlClient(desktop.NewControlClient(opts.DesktopControlFile))
		}

		localAdmin := peerclient.NewLocalAdminClientForEndpoint(opts.DesktopLocalPeerUDS)
		peerMgr, err = peerclient.NewManager(peerclient.ManagerOptions{
			DataDir: opts.DesktopDataDir,
			Identity: peerclient.ControllerIdentity{
				ID:           desktopIdentity.ControllerID,
				Name:         desktopIdentity.ControllerName,
				PublicKeyB64: desktopIdentity.PublicKeyB64,
				PrivateKey:   desktopIdentity.PrivateKey,
			},
			Router:                router,
			LocalAdmin:            localAdmin,
			LocalPeerAddrOverride: opts.DesktopLocalPeerAddr,
		})
		if err != nil {
			return nil, fmt.Errorf("init desktop peer client manager: %w", err)
		}
		router.SetPeerDirectory(peerMgr)

		var discOpts discovery.EngineOptions
		if getenv != nil && getenv("HYDRA_NO_SERVICE_CTL") == "1" {
			if getenv("HYDRA_ENABLE_MDNS_IN_SANDBOX") == "1" {
				browser := &discovery.MDNSBrowser{
					AllowLoopback: getenv("HYDRA_MDNS_ALLOW_LOOPBACK") == "1",
				}
				if testAddr, ok := discovery.ValidateSandboxMDNSTestAddr(getenv("HYDRA_MDNS_TEST_ADDR")); ok {
					browser.TargetAddr = testAddr
					browser.AllowLoopback = true
				}
				discOpts.LANBrowseFn = browser.Browse
			} else {
				discOpts.LANBrowseFn = func(_ context.Context, _ time.Duration) ([]discovery.MDNSEntry, bool, error) {
					return nil, false, nil
				}
			}
		}
		discEngine := discovery.NewEngine(discOpts)
		desktopHandler.SetPeerServices(peerMgr, discEngine, localAdmin)
	}

	hubSelfUpdater := updater.New(updater.Options{
		Role:          updater.RoleHub,
		Repo:          opts.UpdateRepo,
		ServiceLabel:  opts.HubServiceLabel,
		ServiceName:   opts.HubServiceName,
		SystemdSystem: opts.HubSystemdSystem,
		HealthURL:     deriveLocalHealthURL(opts.Addr, opts.TLSCert != ""),
		NetworkConfig: netCfg,
	})
	var ownerPubKeyStore hubupdater.OwnerPubKeyStore
	if opts.DesktopLocal && desktopIdentity != nil {
		ownerPubKeyStore = hubupdater.StaticOwnerPubKeyStore(desktopIdentity.PublicKeyB64)
	}
	rolloutCoord := hubupdater.NewCoordinator(hubupdater.CoordinatorOptions{
		Repo:             opts.UpdateRepo,
		Store:            st,
		OwnerPubKeyStore: ownerPubKeyStore,
		Router:           router,
		HubUpdater:       hubSelfUpdater,
	})
	router.SetOnMachineConnected(rolloutCoord.OnMachineConnected)
	manifestSvc := hubupdater.NewManifestService(hubupdater.ManifestOptions{
		Repo:          opts.UpdateRepo,
		Store:         st,
		Router:        router,
		HubUpdater:    hubSelfUpdater,
		Rollouts:      rolloutCoord,
		NetworkConfig: netCfg,
	})
	updateHandler := hubupdater.NewHandler(hubupdater.HandlerOptions{
		Auth:                   authSvc,
		Store:                  st,
		Manifests:              manifestSvc,
		Coordinator:            rolloutCoord,
		HubUpdater:             hubSelfUpdater,
		InitialNetworkConfig:   netCfg,
		NetworkConfigSource:    netSource,
		NetworkConfigUpdatedAt: netUpdatedAt,
	})

	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)
	if desktopHandler != nil {
		desktopHandler.RegisterRoutes(mux)
	}
	router.RegisterRoutes(mux)
	updateHandler.RegisterRoutes(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/", webui.HandlerWithOptions(webui.Options{PublicURL: opts.PublicURL}))

	secCfg := opts.SecurityConfig
	secCfg.Audit = st
	secCfg.ClientIPFunc = authSvc.ClientIP
	securedHandler, err := security.Wrap(secCfg, compress.Wrap(mux))
	if err != nil {
		return nil, fmt.Errorf("init hub security middleware: %w", err)
	}
	return &serveRuntime{
		handler:         securedHandler,
		desktopIdentity: desktopIdentity,
		peerMgr:         peerMgr,
		router:          router,
	}, nil
}

func runServe(args []string) {
	opts, err := parseServeOptions(args)
	if err != nil {
		log.Fatalf("%v", err)
	}
	if opts.AllowFunnel {
		log.Printf("WARNING: --allow-funnel is enabled; Tailscale Funnel requests from the public internet will NOT be blocked by Hub")
	}

	st, err := store.Open(opts.DBPath)
	if err != nil {
		log.Fatalf("open db: %v", err)
	}
	defer st.Close()

	rt, err := buildServeRuntime(opts, st, os.Getenv)
	if err != nil {
		log.Fatalf("%v", err)
	}
	serveCtx, serveCancel := context.WithCancel(context.Background())
	defer func() {
		serveCancel()
		rt.Close()
	}()
	rt.Start(serveCtx)

	if rt.desktopIdentity != nil {
		log.Printf("Hydra Hub desktop-local mode active (controller_id=%s)", rt.desktopIdentity.ControllerID)
	}

	srv := &http.Server{
		Addr:              opts.Addr,
		Handler:           rt.handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	shutdownDone := make(chan struct{})
	stopWatcher := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		select {
		case <-sigCh:
			serveCancel()
			rt.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := srv.Shutdown(ctx); err != nil {
				log.Printf("graceful shutdown error: %v", err)
			}
		case <-stopWatcher:
		}
	}()

	log.Printf("Hydra Hub listening on %s", opts.Addr)
	var serveErr error
	if opts.TLSCert != "" && opts.TLSKey != "" {
		serveErr = srv.ListenAndServeTLS(opts.TLSCert, opts.TLSKey)
	} else {
		serveErr = srv.ListenAndServe()
	}

	close(stopWatcher)
	<-shutdownDone

	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		log.Fatalf("listen: %v", serveErr)
	}
}

// deriveLocalHealthURL computes a loopback /healthz URL for post-restart Hub verification.
// When direct TLS is enabled on Hub, returns empty so the detached updater falls back to
// OS-service PID stability checks rather than failing TLS SAN verification on 127.0.0.1.
func deriveLocalHealthURL(addr string, tlsEnabled bool) string {
	if tlsEnabled {
		return ""
	}
	host, port, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil || strings.TrimSpace(port) == "" {
		return ""
	}
	host = strings.TrimSpace(host)
	switch {
	case host == "" || host == "0.0.0.0" || host == "::":
		host = "127.0.0.1"
	case strings.EqualFold(host, "localhost"):
		host = "localhost"
	default:
		parsed, parseErr := netip.ParseAddr(host)
		if parseErr != nil || !parsed.Unmap().IsLoopback() {
			return ""
		}
		host = parsed.Unmap().String()
	}
	return "http://" + net.JoinHostPort(host, port) + "/healthz"
}

// resolveInitialNetworkConfig resolves Hub's initial update network acceleration config
// with strict precedence: persisted hub_settings ("store") > CLI flags ("flag") >
// env vars ("env") > default ("direct").
func resolveInitialNetworkConfig(
	st *store.Store,
	flagMode, flagProxy, flagMirror string,
	getenv func(string) string,
) (updater.NetworkConfig, string, int64, error) {
	if st != nil {
		raw, updatedAt, found, err := st.GetHubSetting(hubupdater.HubSettingNetworkAccel)
		if err != nil {
			return updater.NetworkConfig{}, "", 0, fmt.Errorf("read hub_settings[%s]: %w", hubupdater.HubSettingNetworkAccel, err)
		}
		if found {
			var cfg updater.NetworkConfig
			if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
				return updater.NetworkConfig{}, "", 0, fmt.Errorf("decode hub_settings[%s]: %w", hubupdater.HubSettingNetworkAccel, err)
			}
			if err := updater.ValidateNetworkConfig(cfg, false); err != nil {
				return updater.NetworkConfig{}, "", 0, fmt.Errorf("source=store: %w", err)
			}
			return updater.NormalizeNetworkConfig(cfg), "store", updatedAt, nil
		}
	}

	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	fMode := strings.TrimSpace(flagMode)
	fProxy := strings.TrimSpace(flagProxy)
	fMirror := strings.TrimSpace(flagMirror)
	eMode := strings.TrimSpace(getenv("HYDRA_HUB_UPDATE_MODE"))
	eProxy := strings.TrimSpace(getenv("HYDRA_HUB_UPDATE_PROXY"))
	eMirror := strings.TrimSpace(getenv("HYDRA_HUB_UPDATE_MIRROR"))

	hasFlag := fMode != "" || fProxy != "" || fMirror != ""
	hasEnv := eMode != "" || eProxy != "" || eMirror != ""

	var cfg updater.NetworkConfig
	source := "default"
	switch {
	case hasFlag:
		source = "flag"
		mode := fMode
		if mode == "" {
			mode = eMode
		}
		proxyURL := fProxy
		mirrorURL := fMirror
		switch updater.NetworkMode(mode) {
		case updater.NetworkModeProxy:
			if proxyURL == "" {
				proxyURL = eProxy
			}
		case updater.NetworkModeMirror:
			if mirrorURL == "" {
				mirrorURL = eMirror
			}
		case "":
			if proxyURL == "" {
				proxyURL = eProxy
			}
			if mirrorURL == "" {
				mirrorURL = eMirror
			}
		}
		cfg = updater.NetworkConfig{
			Mode:      updater.NetworkMode(mode),
			ProxyURL:  proxyURL,
			MirrorURL: mirrorURL,
		}
	case hasEnv:
		source = "env"
		cfg = updater.NetworkConfig{
			Mode:      updater.NetworkMode(eMode),
			ProxyURL:  eProxy,
			MirrorURL: eMirror,
		}
	default:
		cfg = updater.NetworkConfig{Mode: updater.NetworkModeDirect}
	}

	if err := updater.ValidateNetworkConfig(cfg, false); err != nil {
		return updater.NetworkConfig{}, "", 0, fmt.Errorf("source=%s: %w", source, err)
	}
	return updater.NormalizeNetworkConfig(cfg), source, 0, nil
}
