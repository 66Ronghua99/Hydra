package cliadmin

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func TestExtractCompareAndClassifySemver(t *testing.T) {
	extractCases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"codex-cli 0.42.0", "0.42.0", true},
		{"2.1.149 (Claude Code)", "2.1.149", true},
		{"v1.2.3", "1.2.3", true},
		{"V19.8.14", "19.8.14", true},
		{"kimi, version 1.52.0", "1.52.0", true},
		{"0.9.1-beta.1", "0.9.1-beta.1", true},
		{"\x1b[32mv2.3.4-rc.1+build.9\x1b[0m", "2.3.4-rc.1", true},
		{"dev-custom-build", "", false},
		{"1.2.3.4", "", false},
		{"", "", false},
	}
	for _, tc := range extractCases {
		got, ok := ExtractSemver(tc.in)
		if ok != tc.ok {
			t.Errorf("ExtractSemver(%q) ok = %v, want %v", tc.in, ok, tc.ok)
			continue
		}
		if ok && got.Normalized() != tc.want {
			t.Errorf("ExtractSemver(%q) = %q, want %q", tc.in, got.Normalized(), tc.want)
		}
	}

	bumpCases := []struct {
		installed string
		latest    string
		wantAvail bool
		wantKind  string
	}{
		{"codex-cli 0.42.0", "0.42.1", true, "patch"},
		{"codex-cli 0.42.0", "0.43.0", true, "minor"},
		{"2.1.149 (Claude Code)", "3.0.0", true, "major"},
		{"0.9.1-beta.1", "0.9.1", true, "patch"},
		{"0.9.1-beta.1", "0.9.1-beta.2", true, "patch"},
		{"0.9.1-beta.2", "0.9.1-beta.10", true, "patch"},
		{"1.2.3", "1.2.3", false, "none"},
		{"1.2.4", "1.2.3", false, "none"},
		{"dev-build", "1.2.3", false, "unknown"},
		{"1.2.3", "invalid", false, "unknown"},
	}
	for _, tc := range bumpCases {
		avail, kind := ClassifyBump(tc.installed, tc.latest)
		if avail != tc.wantAvail || kind != tc.wantKind {
			t.Errorf("ClassifyBump(%q, %q) = (%v, %q), want (%v, %q)",
				tc.installed, tc.latest, avail, kind, tc.wantAvail, tc.wantKind)
		}
	}
}

func TestCLIUpdateCacheSecuritySymlinkAndCorruptSelfHeal(t *testing.T) {
	dir := t.TempDir()
	cachePath := filepath.Join(dir, cliUpdateCacheFileName)

	// 1. Atomic write with 0600 permissions and valid round-trip.
	want := &CLIUpdateCache{
		Version:   1,
		UpdatedAt: 1735280000,
		Entries: map[string]CLIUpdateCacheEntry{
			"codex": {
				Registry:      "npm",
				Package:       "@openai/codex",
				LatestVersion: "0.42.1",
				Status:        "ok",
				CheckedAt:     1735280000,
			},
		},
	}
	if err := writeCLIUpdateCacheFile(dir, cachePath, want); err != nil {
		t.Fatalf("writeCLIUpdateCacheFile: %v", err)
	}
	if goruntime.GOOS != "windows" {
		st, err := os.Lstat(cachePath)
		if err != nil {
			t.Fatalf("lstat cache: %v", err)
		}
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("cache perm = %o, want 0600", st.Mode().Perm())
		}
	}
	got, err := readCLIUpdateCacheFile(dir, cachePath)
	if err != nil {
		t.Fatalf("readCLIUpdateCacheFile: %v", err)
	}
	if got.Entries["codex"].LatestVersion != "0.42.1" || got.Version != 1 {
		t.Fatalf("round-trip mismatch: %+v", got)
	}

	// 2. Corrupt JSON self-heals as empty cache without error.
	if err := os.WriteFile(cachePath, []byte("{corrupt-json"), 0o600); err != nil {
		t.Fatalf("write corrupt: %v", err)
	}
	healed, err := readCLIUpdateCacheFile(dir, cachePath)
	if err != nil {
		t.Fatalf("expected corrupt JSON to self-heal, got err: %v", err)
	}
	if len(healed.Entries) != 0 || healed.Version != 1 {
		t.Fatalf("expected empty healed cache, got %+v", healed)
	}

	// 3. Unknown future version self-heals as empty cache without error.
	if err := os.WriteFile(cachePath, []byte(`{"version":99,"updated_at":1,"entries":{}}`), 0o600); err != nil {
		t.Fatalf("write v99: %v", err)
	}
	healedV99, err := readCLIUpdateCacheFile(dir, cachePath)
	if err != nil || len(healedV99.Entries) != 0 || healedV99.Version != 1 {
		t.Fatalf("expected unknown version to self-heal, got (%+v, %v)", healedV99, err)
	}

	// 4. Symlink cache file MUST fail closed on both read and write.
	if goruntime.GOOS != "windows" {
		victim := filepath.Join(t.TempDir(), "victim.json")
		if err := os.WriteFile(victim, []byte("keep-untouched"), 0o600); err != nil {
			t.Fatalf("write victim: %v", err)
		}
		_ = os.Remove(cachePath)
		if err := os.Symlink(victim, cachePath); err != nil {
			t.Fatalf("symlink cache: %v", err)
		}
		if _, err := readCLIUpdateCacheFile(dir, cachePath); err == nil {
			t.Fatalf("expected readCLIUpdateCacheFile to reject symlink")
		}
		if err := writeCLIUpdateCacheFile(dir, cachePath, want); err == nil {
			t.Fatalf("expected writeCLIUpdateCacheFile to reject symlink")
		}
		after, _ := os.ReadFile(victim)
		if string(after) != "keep-untouched" {
			t.Fatalf("symlink target was modified: %q", string(after))
		}
	}
}

func TestCLIUpdateRegistryFetchSecurityAndTTL(t *testing.T) {
	var hitCount atomic.Int32
	var failKimi atomic.Bool

	mux := http.NewServeMux()
	mux.HandleFunc("/npm/", func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		switch r.URL.Path {
		case "/npm/@openai/codex/latest":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"0.43.0"}`))
		case "/npm/@anthropic-ai/claude-code/latest":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"3.0.0"}`))
		case "/npm/@oh-my-pi/pi-coding-agent/latest":
			// Redirect to disallowed external host MUST be blocked.
			http.Redirect(w, r, "https://evil.example.com/latest", http.StatusFound)
		case "/npm/@opencode/cli/latest":
			// Oversized response > 1 MiB MUST be rejected.
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"2.7.0","pad":"` + strings.Repeat("a", cliUpdateMaxResponseBytes+64) + `"}`))
		case "/npm/@qwen-code/qwen-code/latest":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"0.32.5"}`))
		default:
			http.NotFound(w, r)
		}
	})
	mux.HandleFunc("/pypi/", func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		if failKimi.Load() {
			http.Error(w, "upstream temporary error", http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"info":{"version":"1.53.0"}}`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Exercise the startup-only loopback env hook HYDRA_CLI_UPDATE_TEST_REGISTRY_URL.
	t.Setenv(cliUpdateTestRegistryEnvKey, srv.URL)

	// Also verify non-loopback env values fail closed.
	if got := parseLoopbackTestRegistryBase("https://evil.example.com"); got != "" {
		t.Fatalf("parseLoopbackTestRegistryBase accepted non-loopback host: %q", got)
	}
	if got := parseLoopbackTestRegistryBase("http://user:pass@127.0.0.1:9999"); got != "" {
		t.Fatalf("parseLoopbackTestRegistryBase accepted credentials: %q", got)
	}

	now := time.Unix(1735280000, 0)
	nowMu := sync.Mutex{}
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		nowMu.Lock()
		now = now.Add(d)
		nowMu.Unlock()
	}

	cacheDir := t.TempDir()
	binDir := t.TempDir()
	codexFake := writeFakeVersionBin(t, binDir, "codex", "codex-cli 0.42.0")
	claudeFake := writeFakeVersionBin(t, binDir, "claude", "2.1.149 (Claude Code)")
	agyFake := writeFakeVersionBin(t, binDir, "agy", "agy 1.0.0")
	npmFake := writeFakeVersionBin(t, binDir, "npm", "10.9.1")
	nodeFake := writeFakeVersionBin(t, binDir, "node", "v22.14.0")

	failKimi.Store(true)

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-test",
		CacheDir:                     cacheDir,
		HomeDir:                      t.TempDir(),
		GOOS:                         "linux",
		GOARCH:                       "amd64",
		DisableBackgroundUpdateCheck: true,
		NowFn:                        nowFn,
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			switch tool {
			case "npm":
				return npmFake, true
			case "node":
				return nodeFake, true
			default:
				return "", false
			}
		},
		DiscoverCLIsFn: func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{CLI: "codex", AutoResolvedPath: codexFake},
					{CLI: "claude", AutoResolvedPath: claudeFake},
					{CLI: "agy", AutoResolvedPath: agyFake},
				},
			}, nil
		},
	})
	defer mgr.Shutdown()

	// Step 1: check_updates=false on cold cache makes ZERO network requests.
	respCold, rpcErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{CheckUpdates: false})
	if rpcErr != nil {
		t.Fatalf("GetStatus cold failed: %+v", rpcErr)
	}
	if hitCount.Load() != 0 {
		t.Fatalf("expected 0 HTTP hits when check_updates=false, got %d", hitCount.Load())
	}
	itemByID := mapCLIItems(respCold.CLIs)
	if itemByID["codex"].UpdateCheckStatus != "unchecked" {
		t.Fatalf("codex cold check_status = %q, want unchecked", itemByID["codex"].UpdateCheckStatus)
	}
	if itemByID["agy"].UpdateCheckStatus != "unsupported" {
		t.Fatalf("agy check_status = %q, want unsupported", itemByID["agy"].UpdateCheckStatus)
	}

	// Step 2: check_updates=true forces refresh & writes ~/.hydra/cli_update_cache.json.
	respFresh, rpcErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{CheckUpdates: true})
	if rpcErr != nil {
		t.Fatalf("GetStatus check_updates=true failed: %+v", rpcErr)
	}
	if hitCount.Load() != 6 {
		t.Fatalf("expected 6 HTTP hits for 6 public CLIs, got %d", hitCount.Load())
	}
	itemByID = mapCLIItems(respFresh.CLIs)

	// codex: 0.42.0 -> 0.43.0 (minor, safe update)
	if !itemByID["codex"].UpdateAvailable || itemByID["codex"].UpdateBumpKind != "minor" || itemByID["codex"].LatestVersion != "0.43.0" {
		t.Fatalf("unexpected codex update status: %+v", itemByID["codex"])
	}
	// claude: 2.1.149 -> 3.0.0 (major, NOT counted in safe_update_available_count)
	if !itemByID["claude"].UpdateAvailable || itemByID["claude"].UpdateBumpKind != "major" || itemByID["claude"].LatestVersion != "3.0.0" {
		t.Fatalf("unexpected claude update status: %+v", itemByID["claude"])
	}
	// omp: redirect to evil.example.com blocked -> error
	if itemByID["omp"].UpdateCheckStatus != "error" || !strings.Contains(itemByID["omp"].UpdateCheckError, "disallowed registry host") {
		t.Fatalf("expected omp redirect block error, got %+v", itemByID["omp"])
	}
	// opencode: >1 MiB body rejected -> error
	if itemByID["opencode"].UpdateCheckStatus != "error" || !strings.Contains(itemByID["opencode"].UpdateCheckError, "byte limit") {
		t.Fatalf("expected opencode size limit error, got %+v", itemByID["opencode"])
	}
	// kimi-code: HTTP 502 -> error
	if itemByID["kimi-code"].UpdateCheckStatus != "error" {
		t.Fatalf("expected kimi-code error, got %+v", itemByID["kimi-code"])
	}
	// Summary counts: codex (minor) + claude (major) => total=2, safe=1
	if respFresh.UpdateAvailableCount != 2 || respFresh.SafeUpdateAvailableCount != 1 {
		t.Fatalf("counts = (total=%d, safe=%d), want (2, 1)", respFresh.UpdateAvailableCount, respFresh.SafeUpdateAvailableCount)
	}
	if respFresh.UpdatesCheckedAt != now.Unix() {
		t.Fatalf("UpdatesCheckedAt = %d, want %d", respFresh.UpdatesCheckedAt, now.Unix())
	}

	// Step 3: TTL check — refreshCLIUpdates(force=false) within 10m hits ZERO network requests.
	advance(10 * time.Minute)
	hitCount.Store(0)
	mgr.refreshCLIUpdates(context.Background(), false)
	if hitCount.Load() != 0 {
		t.Fatalf("expected 0 hits within 15m error backoff / 24h ok TTL, got %d", hitCount.Load())
	}

	// Step 4: After 16m (> 15m error backoff, < 24h ok TTL), ONLY the 3 errored CLIs retry (omp, opencode, kimi-code)!
	advance(6 * time.Minute)
	failKimi.Store(false)
	hitCount.Store(0)
	cacheAfterBackoff := mgr.refreshCLIUpdates(context.Background(), false)
	if hitCount.Load() != 3 {
		t.Fatalf("expected exactly 3 retries for errored CLIs after 15m backoff, got %d", hitCount.Load())
	}
	if cacheAfterBackoff.Entries["kimi-code"].Status != "ok" || cacheAfterBackoff.Entries["kimi-code"].LatestVersion != "1.53.0" {
		t.Fatalf("expected kimi-code to recover after 15m backoff, got %+v", cacheAfterBackoff.Entries["kimi-code"])
	}

	// Step 5: Verify cache JSON matches shared cross-platform schema on disk.
	rawDisk, err := os.ReadFile(filepath.Join(cacheDir, cliUpdateCacheFileName))
	if err != nil {
		t.Fatalf("read cache file: %v", err)
	}
	var diskCache CLIUpdateCache
	if err := json.Unmarshal(rawDisk, &diskCache); err != nil {
		t.Fatalf("unmarshal disk cache: %v", err)
	}
	if diskCache.Version != 1 || diskCache.Entries["codex"].Package != "@openai/codex" || diskCache.Entries["agy"].Status != "unsupported" {
		t.Fatalf("unexpected disk cache: %+v", diskCache)
	}
}

func TestCLIUpdateErrorRedactsProxyCredentials(t *testing.T) {
	rawProxy := "http://alice:super-secret-pass@127.0.0.1:7890"
	err := context.DeadlineExceeded
	_ = err
	synthetic := sanitizeCLIUpdateError(
		&urlErrStub{msg: "Get \"https://registry.npmjs.org/@openai%2Fcodex/latest\": proxyconnect tcp: http://alice:super-secret-pass@127.0.0.1:7890: connection refused\nsecond line"},
		rawProxy,
	)
	if strings.Contains(synthetic, "super-secret-pass") || strings.Contains(synthetic, "alice:") {
		t.Fatalf("proxy credentials leaked in sanitized error: %q", synthetic)
	}
	if strings.Contains(synthetic, "\n") {
		t.Fatalf("newline not stripped from sanitized error: %q", synthetic)
	}
	if len(synthetic) > cliUpdateMaxErrorBytes {
		t.Fatalf("sanitized error length %d > %d", len(synthetic), cliUpdateMaxErrorBytes)
	}
}

type urlErrStub struct{ msg string }

func (e *urlErrStub) Error() string { return e.msg }

func TestFinishInstallJobCallsOnCLIUpdatedAndModeReadOnlyBehavior(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("POSIX fake script test")
	}

	cacheDir := t.TempDir()
	binDir := t.TempDir()
	npmFake := filepath.Join(binDir, "npm")
	if err := os.WriteFile(npmFake, []byte("#!/bin/sh\necho 'upgraded codex'\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write fake npm: %v", err)
	}
	codexFake := writeFakeVersionBin(t, binDir, "codex", "codex-cli 0.43.0")

	// Pre-seed cache showing 0.43.0 as latest.
	if err := writeCLIUpdateCacheFile(cacheDir, filepath.Join(cacheDir, cliUpdateCacheFileName), &CLIUpdateCache{
		Version:   1,
		UpdatedAt: 1735280000,
		Entries: map[string]CLIUpdateCacheEntry{
			"codex": {
				Registry:      "npm",
				Package:       "@openai/codex",
				LatestVersion: "0.42.5",
				Status:        "ok",
				CheckedAt:     1735280000,
			},
		},
	}); err != nil {
		t.Fatalf("seed cache: %v", err)
	}

	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	g, err := guard.New(&config.Config{
		MachineID:   "m-recycle",
		Mode:        config.ModeControl,
		OwnerPubKey: base64.StdEncoding.EncodeToString(pub),
		EnabledCLIs: []string{"codex"},
	}, filepath.Join(cacheDir, "audit.log"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}

	var recycledMu sync.Mutex
	var recycled []string
	doneCh := make(chan protocol.CLIInstallJobSnapshot, 4)

	mgr := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:                    "m-recycle",
		CacheDir:                     cacheDir,
		HomeDir:                      t.TempDir(),
		Guard:                        g,
		DisableBackgroundUpdateCheck: true,
		NetworkProvider:              func() updater.NetworkConfig { return updater.NetworkConfig{Mode: updater.NetworkModeDirect} },
		OnCLIUpdated: func(cli string) {
			recycledMu.Lock()
			recycled = append(recycled, cli)
			recycledMu.Unlock()
		},
		EmitEvent: func(_ context.Context, action string, payload any) error {
			if action == protocol.EventMachineCLIInstallUpdated {
				if snap, ok := payload.(protocol.CLIInstallJobSnapshot); ok && snap.Status != "running" {
					doneCh <- snap
				}
			}
			return nil
		},
		DiscoverPrereqFn: func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
			if tool == "npm" {
				return npmFake, true
			}
			return "", false
		},
		DiscoverCLIsFn: func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
			return &protocol.DiscoverCLIBinariesResponse{
				CLIs: []protocol.CLIBinaryDiscoveryItem{
					{CLI: "codex", AutoResolvedPath: codexFake},
				},
			}, nil
		},
	})
	defer mgr.Shutdown()

	_, rpcErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{
		CLI:    "codex",
		Action: "update",
	})
	if rpcErr != nil {
		t.Fatalf("StartInstall failed: %+v", rpcErr)
	}

	select {
	case snap := <-doneCh:
		if snap.Status != "succeeded" {
			t.Fatalf("install status = %q (err=%q), want succeeded", snap.Status, snap.Error)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for install completion")
	}

	recycledMu.Lock()
	gotRecycled := append([]string(nil), recycled...)
	recycledMu.Unlock()
	if len(gotRecycled) != 1 || gotRecycled[0] != "codex" {
		t.Fatalf("OnCLIUpdated called with %v, want [codex]", gotRecycled)
	}

	// Cache reconciled up to 0.43.0 so UpdateAvailable is immediately false.
	stResp, rpcErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{CheckUpdates: false})
	if rpcErr != nil {
		t.Fatalf("GetStatus after update failed: %+v", rpcErr)
	}
	codexItem := mapCLIItems(stResp.CLIs)["codex"]
	if codexItem.UpdateAvailable || codexItem.LatestVersion != "0.43.0" {
		t.Fatalf("expected codex reconciled to 0.43.0 with update_available=false, got %+v", codexItem)
	}

	// Switch to ModeReadOnly: StartInstall MUST be blocked, while GetStatus(check_updates: true) remains allowed!
	if err := g.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode(read_only): %v", err)
	}
	if _, roErr := mgr.StartInstall(protocol.InstallMachineCLIPayload{
		CLI:    "codex",
		Action: "update",
	}); roErr == nil || roErr.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("expected ErrMachineReadOnly in ModeReadOnly, got %+v", roErr)
	}

	// Read-only CheckUpdates succeeds against local mock server without being blocked by ModeReadOnly.
	roSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/pypi/") {
			_, _ = w.Write([]byte(`{"info":{"version":"1.52.0"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"version":"0.44.0"}`))
	}))
	defer roSrv.Close()
	mgr.npmRegistryBaseURL = roSrv.URL + "/npm"
	mgr.pypiBaseURL = roSrv.URL + "/pypi"

	roResp, roStatusErr := mgr.GetStatus(context.Background(), protocol.GetMachineCLIStatusRequest{CheckUpdates: true})
	if roStatusErr != nil {
		t.Fatalf("GetStatus(check_updates=true) must succeed in ModeReadOnly, got %+v", roStatusErr)
	}
	if mapCLIItems(roResp.CLIs)["codex"].LatestVersion != "0.44.0" {
		t.Fatalf("expected codex latest_version=0.44.0 in ModeReadOnly, got %+v", mapCLIItems(roResp.CLIs)["codex"])
	}
}

func mapCLIItems(items []protocol.MachineCLIItemStatus) map[string]protocol.MachineCLIItemStatus {
	out := make(map[string]protocol.MachineCLIItemStatus, len(items))
	for _, it := range items {
		out[it.CLI] = it
	}
	return out
}

func TestBackgroundUpdateCheckerLifecycleAndGuard(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/pypi/") {
			_, _ = w.Write([]byte(`{"info":{"version":"1.52.1"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"version":"0.43.1"}`))
	}))
	defer srv.Close()

	// 1. HYDRA_NO_SERVICE_CTL=1 suppresses background polling completely.
	t.Setenv("HYDRA_NO_SERVICE_CTL", "1")
	mgrGuarded := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:              "m-bg-guarded",
		CacheDir:               t.TempDir(),
		HomeDir:                t.TempDir(),
		NPMRegistryBaseURL:     srv.URL + "/npm",
		PyPIBaseURL:            srv.URL + "/pypi",
		BackgroundInitialDelay: 10 * time.Millisecond,
		BackgroundPollInterval: 20 * time.Millisecond,
	})
	mgrGuarded.StartBackgroundUpdateChecker()
	time.Sleep(60 * time.Millisecond)
	mgrGuarded.Shutdown()
	if hits.Load() != 0 {
		t.Fatalf("expected 0 hits under HYDRA_NO_SERVICE_CTL=1, got %d", hits.Load())
	}

	// 2. When HYDRA_NO_SERVICE_CTL is unset, background checker populates cache once and stays quiet within TTL.
	t.Setenv("HYDRA_NO_SERVICE_CTL", "")
	cacheDir := t.TempDir()
	mgrActive := NewCLIInstallManager(CLIInstallManagerOptions{
		MachineID:              "m-bg-active",
		CacheDir:               cacheDir,
		HomeDir:                t.TempDir(),
		NPMRegistryBaseURL:     srv.URL + "/npm",
		PyPIBaseURL:            srv.URL + "/pypi",
		BackgroundInitialDelay: 10 * time.Millisecond,
		BackgroundPollInterval: 30 * time.Millisecond,
	})
	mgrActive.StartBackgroundUpdateChecker()
	mgrActive.StartBackgroundUpdateChecker() // idempotent second call

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if hits.Load() >= 6 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	// Let another poll interval tick by: TTL cache should prevent duplicate hits.
	time.Sleep(80 * time.Millisecond)
	mgrActive.Shutdown()

	if got := hits.Load(); got != 6 {
		t.Fatalf("expected exactly 6 hits (1 initial pass, 0 duplicate within 24h TTL), got %d", got)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, cliUpdateCacheFileName)); err != nil {
		t.Fatalf("expected background checker to write cache file: %v", err)
	}
}

func writeFakeVersionBin(t *testing.T, dir, name, versionOut string) string {
	t.Helper()
	if goruntime.GOOS == "windows" {
		p := filepath.Join(dir, name+".cmd")
		content := "@echo off\r\necho " + versionOut + "\r\n"
		if err := os.WriteFile(p, []byte(content), 0o755); err != nil {
			t.Fatalf("write fake win bin %s: %v", name, err)
		}
		return p
	}
	p := filepath.Join(dir, name)
	content := "#!/bin/sh\necho '" + versionOut + "'\n"
	if err := os.WriteFile(p, []byte(content), 0o755); err != nil {
		t.Fatalf("write fake bin %s: %v", name, err)
	}
	return p
}
