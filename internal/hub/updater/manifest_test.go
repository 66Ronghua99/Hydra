package updater

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/relay"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	selfupdater "github.com/66Ronghua99/Hydra/internal/updater"
	"github.com/66Ronghua99/Hydra/internal/version"
)

func TestManifestServiceProxyModeSucceedsWhileDirectBlocksLoopback(t *testing.T) {
	env := newTestEnv(t)

	manifest := protocol.UpdateManifest{
		SchemaVersion: 1,
		Channel:       "dev",
		Version:       "dev-abc1234",
		Tag:           "dev-latest",
		Commit:        "abc1234567890",
		Artifacts: map[string]protocol.ReleaseArtifact{
			"hub-linux-amd64": {
				Filename: "hydra-hub-linux-amd64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-hub-linux-amd64.tar.gz",
				SHA256:   testSHA256,
				Size:     1024,
			},
		},
	}

	originSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/66Ronghua99/Hydra/releases/download/dev-latest/manifest.json" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(manifest)
	}))
	defer originSrv.Close()

	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		outReq, err := http.NewRequestWithContext(r.Context(), r.Method, r.RequestURI, nil)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		resp, err := originSrv.Client().Do(outReq)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer proxySrv.Close()

	// HTTPClient is nil so ManifestService builds real transports via selfupdater.NewHTTPTransport.
	svc := NewManifestService(ManifestOptions{
		Store:           env.st,
		Router:          env.router,
		HubUpdater:      env.hubApplier,
		APIBaseURL:      originSrv.URL,
		DownloadBaseURL: originSrv.URL,
		CurrentVersion:  env.versionInfo,
		Now:             env.now,
		NetworkConfig: selfupdater.NetworkConfig{
			Mode:     selfupdater.NetworkModeProxy,
			ProxyURL: proxySrv.URL,
		},
	})

	got, ok, err := svc.FetchManifest(context.Background(), "dev", false)
	if err != nil || !ok || got == nil {
		t.Fatalf("FetchManifest via proxy failed: manifest=%v ok=%v err=%v", got, ok, err)
	}
	if got.Version != "dev-abc1234" {
		t.Fatalf("got version %q, want dev-abc1234", got.Version)
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("expected 1 proxy hit, got %d", proxyHits.Load())
	}

	// Switching to direct mode MUST still block loopback via SafePublicDialContext.
	if err := svc.SetNetworkConfig(selfupdater.NetworkConfig{Mode: selfupdater.NetworkModeDirect}); err != nil {
		t.Fatalf("SetNetworkConfig direct: %v", err)
	}
	if _, _, err := svc.FetchManifest(context.Background(), "dev", false); err == nil || !strings.Contains(err.Error(), "non-public") {
		t.Fatalf("expected direct mode to block loopback IP, got %v", err)
	}

	// Failing proxy connection with credentials must never leak raw credentials in error output.
	closedListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	closedAddr := closedListener.Addr().String()
	_ = closedListener.Close()

	if err := svc.SetNetworkConfig(selfupdater.NetworkConfig{
		Mode:     selfupdater.NetworkModeProxy,
		ProxyURL: "http://alice:super-secret-pwd@" + closedAddr,
	}); err != nil {
		t.Fatalf("SetNetworkConfig proxy with creds: %v", err)
	}
	_, _, err = svc.FetchManifest(context.Background(), "dev", false)
	if err == nil {
		t.Fatalf("expected connection error to closed proxy")
	}
	if strings.Contains(err.Error(), "super-secret-pwd") {
		t.Fatalf("error leaked raw proxy password: %v", err)
	}
}

func TestManifestServiceMirrorModeRewritesRejectsBadMirrorsAndInvalidatesCache(t *testing.T) {
	env := newTestEnv(t)

	officialAPIURL := "https://api.github.com/repos/66Ronghua99/Hydra/releases/latest"
	officialReleaseManifestURL := "https://github.com/66Ronghua99/Hydra/releases/download/v0.5.0/manifest.json"
	officialDevManifestURL := "https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/manifest.json"

	var (
		mu             sync.Mutex
		seenPaths      []string
		releaseVersion = "v0.5.0"
		releaseHits    int
	)

	mirrorSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenPaths = append(seenPaths, r.URL.Path)
		ver := releaseVersion
		mu.Unlock()

		switch r.URL.Path {
		case "/" + officialAPIURL:
			mu.Lock()
			releaseHits++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": ver,
				"html_url": "https://github.com/66Ronghua99/Hydra/releases/tag/" + ver,
				"assets": []map[string]any{
					{
						"name":                 "manifest.json",
						"browser_download_url": officialReleaseManifestURL,
					},
				},
			})
		case "/" + officialReleaseManifestURL:
			// Redirect once within the mirror host to verify MirrorHost is allowed in checkRedirect.
			http.Redirect(w, r, "https://example.com/mirrored-release-manifest", http.StatusFound)
		case "/mirrored-release-manifest":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.UpdateManifest{
				SchemaVersion: 1,
				Channel:       "release",
				Version:       ver,
				Tag:           ver,
				Artifacts: map[string]protocol.ReleaseArtifact{
					"hub-linux-amd64": {
						Filename: "hydra-hub-linux-amd64.tar.gz",
						URL:      "https://github.com/66Ronghua99/Hydra/releases/download/" + ver + "/hydra-hub-linux-amd64.tar.gz",
						SHA256:   testSHA256,
						Size:     2048,
					},
				},
			})
		case "/" + officialDevManifestURL:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.UpdateManifest{
				SchemaVersion: 1,
				Channel:       "dev",
				Version:       "dev-9999999",
				Tag:           "dev-latest",
				Commit:        "9999999abcdef",
				Artifacts:     map[string]protocol.ReleaseArtifact{},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mirrorSrv.Close()

	// Route example.com:443 to mirrorSrv while keeping allowInsecureTestHTTP == false.
	mirrorClient := mirrorSrv.Client()
	baseTransport := mirrorClient.Transport.(*http.Transport).Clone()
	baseTransport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, mirrorSrv.Listener.Addr().String())
	}
	mirrorClient.Transport = baseTransport

	svc := NewManifestService(ManifestOptions{
		Store:           env.st,
		Router:          env.router,
		HubUpdater:      env.hubApplier,
		HTTPClient:      mirrorClient,
		ReleaseCacheTTL: 10 * time.Minute,
		CurrentVersion:  env.versionInfo,
		Now:             env.now,
		NetworkConfig: selfupdater.NetworkConfig{
			Mode:      selfupdater.NetworkModeMirror,
			MirrorURL: "https://example.com/",
		},
	})

	// 1. Release manifest fetches api.github.com and github.com via mirror URL rewriting.
	rel1, ok, err := svc.FetchManifest(context.Background(), "release", false)
	if err != nil || !ok || rel1 == nil || rel1.Version != "v0.5.0" {
		t.Fatalf("release FetchManifest #1 failed: rel=%v ok=%v err=%v", rel1, ok, err)
	}

	// Second call within TTL hits in-memory cache.
	relCached, ok, err := svc.FetchManifest(context.Background(), "release", false)
	if err != nil || !ok || relCached == nil || relCached.Version != "v0.5.0" {
		t.Fatalf("release FetchManifest cached failed: rel=%v ok=%v err=%v", relCached, ok, err)
	}
	mu.Lock()
	if releaseHits != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 upstream release hit due to cache, got %d", releaseHits)
	}
	releaseVersion = "v0.6.0"
	mu.Unlock()

	// 2. Updating NetworkConfig invalidates releaseCache immediately.
	if err := svc.SetNetworkConfig(selfupdater.NetworkConfig{
		Mode:      selfupdater.NetworkModeMirror,
		MirrorURL: "https://example.com",
	}); err != nil {
		t.Fatalf("SetNetworkConfig mirror: %v", err)
	}
	rel2, ok, err := svc.FetchManifest(context.Background(), "release", false)
	if err != nil || !ok || rel2 == nil || rel2.Version != "v0.6.0" {
		t.Fatalf("expected invalidated cache to fetch v0.6.0, got rel=%v ok=%v err=%v", rel2, ok, err)
	}
	mu.Lock()
	if releaseHits != 2 {
		mu.Unlock()
		t.Fatalf("expected 2 upstream release hits after cache invalidation, got %d", releaseHits)
	}
	mu.Unlock()

	// 3. Dev manifest also rewrites github.com URL through mirror.
	devManifest, ok, err := svc.FetchManifest(context.Background(), "dev", false)
	if err != nil || !ok || devManifest == nil || devManifest.Version != "dev-9999999" {
		t.Fatalf("dev FetchManifest via mirror failed: manifest=%v ok=%v err=%v", devManifest, ok, err)
	}

	mu.Lock()
	gotPaths := append([]string(nil), seenPaths...)
	mu.Unlock()
	var sawAPI, sawRel, sawDev bool
	for _, p := range gotPaths {
		if p == "/"+officialAPIURL {
			sawAPI = true
		}
		if p == "/"+officialReleaseManifestURL {
			sawRel = true
		}
		if p == "/"+officialDevManifestURL {
			sawDev = true
		}
	}
	if !sawAPI || !sawRel || !sawDev {
		t.Fatalf("expected mirror to receive rewritten api/release/dev paths, saw=%v", gotPaths)
	}

	// 4. Invalid / private-IP mirrors are rejected in production mode (allowInsecureTestHTTP == false).
	badMirrors := []string{
		"http://example.com",
		"https://user:pass@example.com",
		"https://example.com/a/../b",
		"https://127.0.0.1:8443",
		"https://10.0.0.1",
		"https://169.254.169.254",
		"https://[::1]",
	}
	for _, bad := range badMirrors {
		if err := svc.SetNetworkConfig(selfupdater.NetworkConfig{
			Mode:      selfupdater.NetworkModeMirror,
			MirrorURL: bad,
		}); err == nil {
			t.Fatalf("expected SetNetworkConfig to reject bad mirror %q", bad)
		}
	}

	// 5. Existing active config remains unchanged after rejected SetNetworkConfig.
	if cfg := svc.NetworkConfig(); cfg.Mode != selfupdater.NetworkModeMirror || cfg.MirrorURL != "https://example.com" {
		t.Fatalf("unexpected active network config after rejected updates: %+v", cfg)
	}
}

func TestLookupArtifactSupportsCanonicalAndHydraPrefixedKeys(t *testing.T) {
	canonical := protocol.ReleaseArtifact{
		Filename: "hydra-hub-linux-amd64.tar.gz",
		URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v1.0.0/hydra-hub-linux-amd64.tar.gz",
		SHA256:   testSHA256,
	}
	hydraPrefixed := protocol.ReleaseArtifact{
		Filename: "hydra-agent-darwin-arm64.tar.gz",
		URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v1.0.0/hydra-agent-darwin-arm64.tar.gz",
		SHA256:   testSHA256,
	}

	artifacts := map[string]protocol.ReleaseArtifact{
		"hub-linux-amd64":          canonical,
		"hydra-agent-darwin-arm64": hydraPrefixed,
	}

	if got, ok := lookupArtifact(artifacts, "hub", "linux", "amd64"); !ok || got.Filename != canonical.Filename {
		t.Fatalf("canonical key lookup failed: got=%+v ok=%v", got, ok)
	}
	if got, ok := lookupArtifact(artifacts, "agent", "darwin", "arm64"); !ok || got.Filename != hydraPrefixed.Filename {
		t.Fatalf("hydra-* prefixed key lookup failed: got=%+v ok=%v", got, ok)
	}
}

func TestBuildMachineNodeStatusesWindowsManagedByDesktop(t *testing.T) {
	env := newTestEnv(t)
	if err := env.st.RegisterMachine(store.MachineRecord{
		ID:         "m-win",
		Name:       "win-box",
		OS:         "windows",
		PubKey:     "pub-win",
		LastSeenAt: 1700000000,
	}); err != nil {
		t.Fatalf("RegisterMachine: %v", err)
	}
	env.router.meta["m-win"] = relay.MachineRuntimeMeta{
		OS:      "windows",
		Arch:    "amd64",
		Mode:    "control",
		Version: "v0.1.0",
		Channel: "release",
		Commit:  "1111111",
	}

	svc := NewManifestService(ManifestOptions{
		Store:          env.st,
		Router:         env.router,
		HubUpdater:     env.hubApplier,
		CurrentVersion: env.versionInfo,
		Now:            env.now,
	})
	manifest := &protocol.UpdateManifest{
		Version: "v0.2.0",
		Channel: "release",
		Commit:  "2222222",
		Artifacts: map[string]protocol.ReleaseArtifact{
			"agent-linux-amd64": {
				Filename: "hydra-agent-linux-amd64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-linux-amd64.tar.gz",
				SHA256:   testSHA256,
			},
		},
	}

	machines, err := svc.buildMachineNodeStatuses("release", manifest)
	if err != nil {
		t.Fatalf("buildMachineNodeStatuses: %v", err)
	}
	if len(machines) != 1 {
		t.Fatalf("expected 1 machine status, got %+v", machines)
	}
	st := machines[0]
	if st.Eligible {
		t.Fatalf("expected Windows agent Eligible=false, got %+v", st)
	}
	wantReason := "self-update on Windows is managed by Hydra Desktop"
	if st.IneligibleReason != wantReason {
		t.Fatalf("IneligibleReason = %q, want %q", st.IneligibleReason, wantReason)
	}
}

func TestBuildNodeStatusesDevAheadOfReleaseSuppressesFalseUpdateBadge(t *testing.T) {
	env := newTestEnv(t)
	if err := env.st.RegisterMachine(store.MachineRecord{
		ID:         "m-linux-dev",
		Name:       "linux-dev-box",
		OS:         "linux",
		PubKey:     "pub-linux",
		LastSeenAt: 1700000000,
	}); err != nil {
		t.Fatalf("RegisterMachine: %v", err)
	}
	env.router.meta["m-linux-dev"] = relay.MachineRuntimeMeta{
		OS:      "linux",
		Arch:    "amd64",
		Mode:    "control",
		Version: "dev-20261230-96d774b",
		Channel: "dev",
		Commit:  "96d774b",
	}

	devHubVersion := func() version.Info {
		return version.Info{
			Version:   "dev-20261230-96d774b",
			Channel:   "dev",
			Commit:    "96d774b1234567890abcdef",
			BuildTime: "2026-12-30T12:00:00Z",
			OS:        "linux",
			Arch:      "amd64",
		}
	}

	svc := NewManifestService(ManifestOptions{
		Store:          env.st,
		Router:         env.router,
		HubUpdater:     env.hubApplier,
		CurrentVersion: devHubVersion,
		Now:            env.now,
	})

	olderRelease := &protocol.UpdateManifest{
		Version: "v0.1.0",
		Channel: "release",
		Commit:  "a9e7199abcdef0123456789",
		BuiltAt: "2026-12-30T08:00:00Z",
		Artifacts: map[string]protocol.ReleaseArtifact{
			"hub-linux-amd64": {
				Filename: "hydra-hub-linux-amd64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v0.1.0/hydra-hub-linux-amd64.tar.gz",
				SHA256:   testSHA256,
			},
			"agent-linux-amd64": {
				Filename: "hydra-agent-linux-amd64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v0.1.0/hydra-agent-linux-amd64.tar.gz",
				SHA256:   testSHA256,
			},
		},
	}

	hubSt := svc.buildHubNodeStatus(devHubVersion(), "release", olderRelease)
	if hubSt.UpdateAvailable {
		t.Fatalf("expected Hub UpdateAvailable=false when dev BuildTime is ahead of v0.1.0, got %+v", hubSt)
	}
	if !hubSt.Eligible {
		t.Fatalf("expected Hub Eligible=true so user can still switch to release manually, got %+v", hubSt)
	}

	machines, err := svc.buildMachineNodeStatuses("release", olderRelease)
	if err != nil {
		t.Fatalf("buildMachineNodeStatuses(olderRelease): %v", err)
	}
	if len(machines) != 1 || machines[0].UpdateAvailable || !machines[0].Eligible {
		t.Fatalf("expected dev machine UpdateAvailable=false & Eligible=true for older v0.1.0, got %+v", machines)
	}

	// When a genuinely newer release ships later, both Hub and connected dev machine flip to UpdateAvailable=true.
	newerRelease := *olderRelease
	newerRelease.Version = "v0.1.1"
	newerRelease.Commit = "ff001122334455667788990"
	newerRelease.BuiltAt = "2026-12-31T02:00:00Z"

	hubNew := svc.buildHubNodeStatus(devHubVersion(), "release", &newerRelease)
	if !hubNew.UpdateAvailable {
		t.Fatalf("expected Hub UpdateAvailable=true when newer v0.1.1 ships after dev BuildTime, got %+v", hubNew)
	}
	machinesNew, err := svc.buildMachineNodeStatuses("release", &newerRelease)
	if err != nil {
		t.Fatalf("buildMachineNodeStatuses(newerRelease): %v", err)
	}
	if len(machinesNew) != 1 || !machinesNew[0].UpdateAvailable {
		t.Fatalf("expected dev machine UpdateAvailable=true for newer v0.1.1, got %+v", machinesNew)
	}
}

func TestBuildMachineNodeStatusesP2PPeersOnlineOfflineAndExcludesLocal(t *testing.T) {
	env := newTestEnv(t)
	// Pure P2P mode: store.ListMachines() is completely empty, paired peers live in router.ListPeerMachines().
	env.router.peers = []relay.PeerMachineEntry{
		{
			MachineID: "m-local-this-device",
			Name:      "This Mac",
			OS:        "darwin",
			Arch:      "arm64",
			Version:   "v0.1.0",
			Mode:      "control",
			IsLocal:   true, // Desktop self-device: MUST be excluded from Remote Node Updates!
		},
		{
			MachineID: "m-cory-macbook",
			Name:      "Cory-Macbook",
			OS:        "darwin",
			Arch:      "arm64",
			Version:   "v0.1.0",
			Mode:      "control",
			IsLocal:   false,
		},
		{
			MachineID: "m-pro6000-frp",
			Name:      "pro6000-frp",
			OS:        "linux",
			Arch:      "amd64",
			Version:   "v0.1.0",
			Mode:      "control",
			IsLocal:   false,
		},
	}
	env.router.meta["m-local-this-device"] = relay.MachineRuntimeMeta{
		MachineID: "m-local-this-device",
		Name:      "This Mac",
		Online:    true,
		OS:        "darwin",
		Arch:      "arm64",
		Mode:      "control",
		Version:   "v0.1.0",
		Channel:   "release",
		Commit:    "1111111",
	}
	env.router.meta["m-cory-macbook"] = relay.MachineRuntimeMeta{
		MachineID: "m-cory-macbook",
		Name:      "Cory-Macbook",
		Online:    true,
		OS:        "darwin",
		Arch:      "arm64",
		Mode:      "control",
		Version:   "v0.1.0",
		Channel:   "release",
		Commit:    "1111111",
	}
	// m-pro6000-frp intentionally offline (not in runtimeMeta).

	manifest := &protocol.UpdateManifest{
		Version: "v0.2.0",
		Channel: "release",
		Commit:  "2222222",
		BuiltAt: "2027-01-01T00:00:00Z",
		Artifacts: map[string]protocol.ReleaseArtifact{
			"agent-darwin-arm64": {
				Filename: "hydra-agent-darwin-arm64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-darwin-arm64.tar.gz",
				SHA256:   testSHA256,
			},
			"agent-linux-amd64": {
				Filename: "hydra-agent-linux-amd64.tar.gz",
				URL:      "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-linux-amd64.tar.gz",
				SHA256:   testSHA256,
			},
		},
	}

	svc := NewManifestService(ManifestOptions{
		Store:          env.st,
		Router:         env.router,
		HubUpdater:     env.hubApplier,
		CurrentVersion: env.versionInfo,
		Now:            env.now,
	})
	machines, err := svc.buildMachineNodeStatuses("release", manifest)
	if err != nil {
		t.Fatalf("buildMachineNodeStatuses: %v", err)
	}
	if len(machines) != 2 {
		t.Fatalf("expected 2 remote P2P machines (excluding is_local), got %d: %+v", len(machines), machines)
	}

	byID := make(map[string]protocol.UpdateNodeStatus, len(machines))
	for _, m := range machines {
		byID[m.MachineID] = m
	}
	if _, hasLocal := byID["m-local-this-device"]; hasLocal {
		t.Fatalf("desktop is_local machine must NOT appear in remote update candidates")
	}

	mac, ok := byID["m-cory-macbook"]
	if !ok {
		t.Fatalf("missing online P2P peer m-cory-macbook in %+v", machines)
	}
	if !mac.Online || !mac.Eligible || !mac.UpdateAvailable || mac.Name != "Cory-Macbook" || mac.OS != "darwin" || mac.Arch != "arm64" || mac.Version != "v0.1.0" || mac.Commit != "1111111" {
		t.Fatalf("unexpected online P2P peer status: %+v", mac)
	}

	linux, ok := byID["m-pro6000-frp"]
	if !ok {
		t.Fatalf("missing offline P2P peer m-pro6000-frp in %+v", machines)
	}
	if linux.Online || linux.Eligible || linux.IneligibleReason != "machine is offline" || linux.Name != "pro6000-frp" || linux.OS != "linux" || linux.Arch != "amd64" || linux.Version != "v0.1.0" {
		t.Fatalf("unexpected offline P2P peer status: %+v", linux)
	}

	// Deduplication invariant: if store also has m-cory-macbook, it appears once (store entry wins) and never duplicates.
	if err := env.st.RegisterMachine(store.MachineRecord{
		ID:         "m-cory-macbook",
		Name:       "Cory-Macbook-Store",
		OS:         "darwin",
		PubKey:     "pub-mac",
		LastSeenAt: 1700000000,
	}); err != nil {
		t.Fatalf("RegisterMachine: %v", err)
	}
	deduped, err := svc.buildMachineNodeStatuses("release", manifest)
	if err != nil {
		t.Fatalf("buildMachineNodeStatuses (dedup): %v", err)
	}
	if len(deduped) != 2 {
		t.Fatalf("expected 2 deduplicated machines, got %d: %+v", len(deduped), deduped)
	}
	if deduped[0].MachineID != "m-cory-macbook" || deduped[0].Name != "Cory-Macbook-Store" {
		t.Fatalf("expected existing store record not to be overwritten by peerDir, got %+v", deduped[0])
	}
}
