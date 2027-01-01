package mobilebridge

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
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
	"github.com/66Ronghua99/Hydra/internal/tailscale"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

const (
	defaultShutdownTimeout = 5 * time.Second
	defaultControllerName  = "Hydra Mobile"
)

// Engine hosts a pure-Go, zero-SQLite, loopback-only Hydra mobile-local gateway
// suitable for embedding in Android/iOS apps via gomobile bind.
type Engine struct {
	dataDir        string
	port           int
	baseURL        string
	bootstrapToken string
	identity       *desktop.Identity

	memStore       *store.MemStore
	router         *relay.Router
	desktopHandler *desktop.Handler
	discEngine     *discovery.Engine
	mdnsCache      *mdnsPeerCache
	mdnsBridge     MDNSBridge
	server         *http.Server
	staticRoot     *os.Root

	serveDone chan struct{}

	// opMu serializes Pause/Resume/Stop state transitions together with their
	// external side effects (peerMgr lifecycle, router/handler swaps, MDNSBridge
	// StartBrowse/StopBrowse) so concurrent calls cannot invert ordering or leak
	// a browse session after Stop. Decoupled from mdnsCache.mu (zero deadlock).
	opMu       sync.Mutex
	mu         sync.RWMutex
	peerMgr    *peerclient.Manager
	peerCancel context.CancelFunc
	paused     bool
	stopped    bool
}

// Start launches a pure-Go mobile-local loopback gateway using an app-private
// dataDir and optional external webDistDir (falling back to embedded webui when
// webDistDir is empty). Exported with gobind-compatible primitive signatures.
func Start(dataDir, webDistDir string, mdnsBridge MDNSBridge) (*Engine, error) {
	return startInternal(dataDir, webDistDir, "", "", mdnsBridge)
}

// StartWithSeed launches the mobile-local gateway with a host Keystore/Keychain
// supplied base64-encoded 32-byte Ed25519 private seed so controller private
// key material never needs to be written to plaintext disk.
func StartWithSeed(
	dataDir, webDistDir, controllerSeedB64, controllerName string,
	mdnsBridge MDNSBridge,
) (*Engine, error) {
	if strings.TrimSpace(controllerSeedB64) == "" {
		return nil, fmt.Errorf("controller seed must not be empty")
	}
	return startInternal(dataDir, webDistDir, controllerSeedB64, controllerName, mdnsBridge)
}

func startInternal(
	dataDir, webDistDir, controllerSeedB64, controllerName string,
	mdnsBridge MDNSBridge,
) (*Engine, error) {
	trimmedDataDir := strings.TrimSpace(dataDir)
	if trimmedDataDir == "" {
		return nil, fmt.Errorf("mobile data dir must not be empty")
	}
	if err := fssec.EnsurePrivateDir(trimmedDataDir); err != nil {
		return nil, fmt.Errorf("ensure mobile data dir: %w", err)
	}

	var (
		staticRoot *os.Root
		staticFS   fs.FS
	)
	if trimmedWebDir := strings.TrimSpace(webDistDir); trimmedWebDir != "" {
		root, err := openValidatedStaticRoot(trimmedWebDir)
		if err != nil {
			return nil, err
		}
		staticRoot = root
		staticFS = root.FS()
	}
	cleanupStaticRoot := func() {
		if staticRoot != nil {
			_ = staticRoot.Close()
		}
	}

	// 1. Bind ephemeral loopback port FIRST so exact http://127.0.0.1:<port>
	// origin is wired consistently into security middleware, CSP, and handlers.
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		cleanupStaticRoot()
		return nil, fmt.Errorf("listen loopback: %w", err)
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || tcpAddr.Port <= 0 {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("failed to resolve ephemeral loopback port")
	}
	port := tcpAddr.Port
	listenAddr := fmt.Sprintf("127.0.0.1:%d", port)
	publicURL := "http://" + listenAddr

	// 2. Resolve controller Ed25519 identity (Keystore-injected seed or private file).
	identity, err := resolveControllerIdentity(trimmedDataDir, controllerSeedB64, controllerName)
	if err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, err
	}

	// 3. Assemble pure-Go zero-SQLite Hub components.
	memStore := store.NewMemStore()
	disp := notify.NewDispatcher(memStore, nil)
	authSvc := auth.NewService(memStore, false, nil)

	sessionSecret := make([]byte, 32)
	if _, err := rand.Read(sessionSecret); err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("generate session secret: %w", err)
	}
	err = authSvc.EnableDesktopLocal(auth.DesktopLocalConfig{
		ControllerID:     identity.ControllerID,
		ControllerName:   identity.ControllerName,
		ControllerPubKey: identity.PublicKeyB64,
		SessionSecret:    sessionSecret,
		NoLocalAgent:     true,
	})
	clear(sessionSecret)
	if err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("enable mobile local auth: %w", err)
	}

	bootstrapMgr, bootstrapToken, err := desktop.NewInMemoryBootstrapManager(desktop.DefaultBootstrapTTL, nil)
	if err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("init bootstrap token: %w", err)
	}

	router := relay.NewRouter(memStore, authSvc, disp, publicURL)
	desktopHandler, err := desktop.NewHandler(identity, bootstrapMgr, authSvc, publicURL)
	if err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("init local handler: %w", err)
	}

	// Zero os/exec tailscale and zero mandatory raw UDP mDNS: LAN peers arrive
	// from the native mobile NSD/Bonjour bridge via InjectMDNSPeer.
	mdnsCache := newMDNSPeerCache()
	discEngine := discovery.NewEngine(discovery.EngineOptions{
		TailscaleStatusFn: func(_ context.Context) (*tailscale.StatusInfo, error) {
			return nil, nil
		},
		LANBrowseFn: mdnsCache.browse,
	})

	peerMgr, err := newMobilePeerManager(trimmedDataDir, identity, router)
	if err != nil {
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("init peer manager: %w", err)
	}
	router.SetPeerDirectory(peerMgr)
	desktopHandler.SetPeerServices(peerMgr, discEngine, nil)

	// Wire remote-agent update endpoints without touching host OS services.
	// StaticOwnerPubKeyStore binds Fleet Update Ed25519 verification to this
	// mobile controller's public key (MemStore has no Remote Web owner_auth row).
	hubApplier := mobileNoopHubApplier{}
	netCfg := updater.NetworkConfig{Mode: updater.NetworkModeDirect}
	ownerPubKeyStore := hubupdater.StaticOwnerPubKeyStore(identity.PublicKeyB64)
	rolloutCoord := hubupdater.NewCoordinator(hubupdater.CoordinatorOptions{
		Repo:             updater.DefaultRepo,
		Store:            memStore,
		OwnerPubKeyStore: ownerPubKeyStore,
		Router:           router,
		HubUpdater:       hubApplier,
	})
	router.SetOnMachineConnected(rolloutCoord.OnMachineConnected)
	manifestSvc := hubupdater.NewManifestService(hubupdater.ManifestOptions{
		Repo:          updater.DefaultRepo,
		Store:         memStore,
		Router:        router,
		HubUpdater:    hubApplier,
		Rollouts:      rolloutCoord,
		NetworkConfig: netCfg,
	})
	updateHandler := hubupdater.NewHandler(hubupdater.HandlerOptions{
		Auth:                 authSvc,
		Store:                memStore,
		Manifests:            manifestSvc,
		Coordinator:          rolloutCoord,
		Verifier:             rolloutCoord.Verifier(),
		HubUpdater:           hubApplier,
		InitialNetworkConfig: netCfg,
		NetworkConfigSource:  "default",
	})
	mobileAppUpdateSvc := newMobileAppUpdateService(mobileAppUpdateOptions{
		Repo:            updater.DefaultRepo,
		NetworkConfigFn: manifestSvc.NetworkConfig,
	})

	mux := http.NewServeMux()
	authSvc.RegisterRoutes(mux)
	desktopHandler.RegisterRoutes(mux)
	router.RegisterRoutes(mux)
	updateHandler.RegisterRoutes(mux)
	mux.Handle("GET /api/mobile/app-update", authSvc.RequireAuth(http.HandlerFunc(mobileAppUpdateSvc.HandleGetAppUpdate)))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/", webui.HandlerWithOptions(webui.Options{
		PublicURL: publicURL,
		StaticFS:  staticFS,
	}))

	secCfg := security.Config{
		Addr:          listenAddr,
		PublicURL:     publicURL,
		SecureCookies: false,
		DesktopLocal:  true,
		Audit:         memStore,
		ClientIPFunc:  authSvc.ClientIP,
	}
	securedHandler, err := security.Wrap(secCfg, compress.Wrap(mux))
	if err != nil {
		peerMgr.Close()
		_ = ln.Close()
		cleanupStaticRoot()
		return nil, fmt.Errorf("init security middleware: %w", err)
	}

	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           securedHandler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	peerCtx, peerCancel := context.WithCancel(context.Background())
	peerMgr.Start(peerCtx)

	eng := &Engine{
		dataDir:        trimmedDataDir,
		port:           port,
		baseURL:        publicURL,
		bootstrapToken: bootstrapToken,
		identity:       identity,
		memStore:       memStore,
		router:         router,
		desktopHandler: desktopHandler,
		discEngine:     discEngine,
		mdnsCache:      mdnsCache,
		mdnsBridge:     mdnsBridge,
		server:         srv,
		staticRoot:     staticRoot,
		serveDone:      make(chan struct{}),
		peerMgr:        peerMgr,
		peerCancel:     peerCancel,
	}

	go func() {
		defer close(eng.serveDone)
		_ = srv.Serve(ln)
	}()

	if mdnsBridge != nil {
		mdnsBridge.StartBrowse()
	}

	return eng, nil
}

// Port returns the ephemeral 127.0.0.1 TCP port bound by this gateway.
func (e *Engine) Port() int {
	if e == nil {
		return 0
	}
	return e.port
}

// BootstrapToken returns the one-time 32-byte launch token for the WebView host.
// Returns empty once Stop has cleared sensitive in-memory secrets.
func (e *Engine) BootstrapToken() string {
	if e == nil {
		return ""
	}
	e.mu.RLock()
	tok := e.bootstrapToken
	e.mu.RUnlock()
	return tok
}

// BaseURL returns the exact loopback origin (http://127.0.0.1:<port>).
func (e *Engine) BaseURL() string {
	if e == nil {
		return ""
	}
	return e.baseURL
}

// ControllerID returns this mobile controller's stable identifier.
func (e *Engine) ControllerID() string {
	if e == nil || e.identity == nil {
		return ""
	}
	return e.identity.ControllerID
}

// ControllerPubKey returns this controller's standard base64 Ed25519 public key.
func (e *Engine) ControllerPubKey() string {
	if e == nil || e.identity == nil {
		return ""
	}
	return e.identity.PublicKeyB64
}

// InjectMDNSPeer registers or updates a LAN peer discovered by native Android
// NsdManager or iOS Bonjour/NWBrowser. addressesCSV is a comma-separated list
// of IP/host or host:port addresses.
func (e *Engine) InjectMDNSPeer(machineID, name, addressesCSV string, port int) error {
	if e == nil || e.mdnsCache == nil {
		return fmt.Errorf("engine is not initialized")
	}
	return e.mdnsCache.upsert(machineID, name, addressesCSV, port)
}

// RemoveMDNSPeer removes a previously injected LAN peer from the discovery cache.
func (e *Engine) RemoveMDNSPeer(machineID string) {
	if e == nil || e.mdnsCache == nil {
		return
	}
	e.mdnsCache.remove(machineID)
}

// Pause suspends outbound peer reconnect loops and native mDNS browsing when
// the mobile app moves to the background, preserving the loopback HTTP server.
func (e *Engine) Pause() error {
	if e == nil {
		return nil
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()

	if e.stopped || e.paused {
		return nil
	}
	e.paused = true
	mgr := e.peerMgr
	cancel := e.peerCancel
	e.peerMgr = nil
	e.peerCancel = nil
	bridge := e.mdnsBridge

	if cancel != nil {
		cancel()
	}
	if mgr != nil {
		mgr.Close()
	}
	if bridge != nil {
		bridge.StopBrowse()
	}
	return nil
}

// Resume restarts outbound peer connections and native mDNS browsing when the
// mobile app returns to the foreground.
func (e *Engine) Resume() error {
	if e == nil {
		return nil
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()

	if e.stopped {
		return fmt.Errorf("mobile engine is stopped")
	}
	if !e.paused {
		return nil
	}
	peerMgr, err := newMobilePeerManager(e.dataDir, e.identity, e.router)
	if err != nil {
		return fmt.Errorf("recreate peer manager: %w", err)
	}
	peerCtx, peerCancel := context.WithCancel(context.Background())
	e.peerMgr = peerMgr
	e.peerCancel = peerCancel
	e.paused = false

	e.router.SetPeerDirectory(peerMgr)
	e.desktopHandler.SetPeerServices(peerMgr, e.discEngine, nil)
	peerMgr.Start(peerCtx)
	if e.mdnsBridge != nil {
		e.mdnsBridge.StartBrowse()
	}
	return nil
}

// Stop deterministically shuts down peer workers, mDNS browsing, the loopback
// HTTP server, and any static asset root handle with zero goroutine leaks,
// and wipes in-memory secret key and bootstrap token material before returning.
func (e *Engine) Stop() error {
	if e == nil {
		return nil
	}
	e.opMu.Lock()
	defer e.opMu.Unlock()

	if e.stopped {
		return nil
	}
	e.stopped = true
	e.paused = false
	mgr := e.peerMgr
	cancel := e.peerCancel
	e.peerMgr = nil
	e.peerCancel = nil
	bridge := e.mdnsBridge
	srv := e.server
	staticRoot := e.staticRoot
	e.staticRoot = nil

	if cancel != nil {
		cancel()
	}
	if mgr != nil {
		mgr.Close()
	}
	if e.router != nil {
		e.router.DisconnectDevice("")
	}
	if bridge != nil {
		bridge.StopBrowse()
	}

	var firstErr error
	if srv != nil {
		srv.SetKeepAlivesEnabled(false)
		ctx, shutdownCancel := context.WithTimeout(context.Background(), defaultShutdownTimeout)
		defer shutdownCancel()
		if err := srv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			if closeErr := srv.Close(); closeErr != nil && !errors.Is(closeErr, http.ErrServerClosed) {
				firstErr = closeErr
			} else {
				firstErr = err
			}
		}
		if e.serveDone != nil {
			<-e.serveDone
		}
	}

	// Zeroize in-memory secret material strictly after all HTTP handlers and
	// peer workers have exited.
	if e.identity != nil && len(e.identity.PrivateKey) > 0 {
		clear(e.identity.PrivateKey)
	}
	e.mu.Lock()
	e.bootstrapToken = ""
	e.mu.Unlock()

	if staticRoot != nil {
		if err := staticRoot.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if e.memStore != nil {
		if err := e.memStore.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func resolveControllerIdentity(dataDir, seedB64, controllerName string) (*desktop.Identity, error) {
	trimmedSeed := strings.TrimSpace(seedB64)
	if trimmedSeed == "" {
		return desktop.LoadOrCreateIdentity(dataDir)
	}
	seed, err := base64.StdEncoding.Strict().DecodeString(trimmedSeed)
	if err != nil {
		return nil, fmt.Errorf("decode controller seed: %w", err)
	}
	defer clear(seed)
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("controller seed must be %d bytes, got %d", ed25519.SeedSize, len(seed))
	}
	name := strings.TrimSpace(controllerName)
	if name == "" {
		name = defaultControllerName
	}
	return desktop.NewIdentityFromSeed(seed, "", name)
}

func newMobilePeerManager(dataDir string, identity *desktop.Identity, router *relay.Router) (*peerclient.Manager, error) {
	return peerclient.NewManager(peerclient.ManagerOptions{
		DataDir: dataDir,
		Identity: peerclient.ControllerIdentity{
			ID:           identity.ControllerID,
			Name:         identity.ControllerName,
			PublicKeyB64: identity.PublicKeyB64,
			PrivateKey:   identity.PrivateKey,
		},
		Router:     router,
		LocalAdmin: nil, // Controller-only mobile mode: no co-located agent-server.
	})
}

func openValidatedStaticRoot(webDistDir string) (*os.Root, error) {
	info, err := os.Lstat(webDistDir)
	if err != nil {
		return nil, fmt.Errorf("stat webDistDir: %w", err)
	}
	if fssec.IsReparseOrSymlink(info) {
		return nil, fmt.Errorf("refusing symlink webDistDir %q", webDistDir)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("webDistDir %q is not a directory", webDistDir)
	}
	root, err := os.OpenRoot(webDistDir)
	if err != nil {
		return nil, fmt.Errorf("open webDistDir root: %w", err)
	}
	idxInfo, err := root.Stat("index.html")
	if err != nil || !idxInfo.Mode().IsRegular() {
		_ = root.Close()
		return nil, fmt.Errorf("webDistDir %q must contain regular index.html", webDistDir)
	}
	return root, nil
}

type mobileNoopHubApplier struct{}

func (mobileNoopHubApplier) Eligible() (bool, string) {
	return false, "mobile app updates are managed by the device app installer"
}

func (mobileNoopHubApplier) Apply(_ context.Context, _ updater.ApplyParams) (*updater.Result, error) {
	return nil, fmt.Errorf("self-update is not supported in mobile-local gateway mode")
}
