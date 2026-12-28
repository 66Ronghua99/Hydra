package cliadmin

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestCLIAdminGoldenContractMatchesLiveSpecs(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "desktop_cli_admin_golden.json"))
	if err != nil {
		t.Fatalf("read golden json: %v", err)
	}
	var golden struct {
		Specs        CLIAdminSpecsResponse   `json:"specs"`
		Snapshot     CLIAdminUpdatesSnapshot `json:"snapshot"`
		ProgressLine CLIAdminStreamLine      `json:"progress_line"`
		ResultLine   CLIAdminStreamLine      `json:"result_line"`
	}
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatalf("unmarshal golden json: %v", err)
	}

	liveSpecs := BuildCLIAdminSpecsResponse("darwin")
	if !reflect.DeepEqual(liveSpecs, golden.Specs) {
		gotB, _ := json.MarshalIndent(liveSpecs, "", "  ")
		wantB, _ := json.MarshalIndent(golden.Specs, "", "  ")
		t.Fatalf("live BuildCLIAdminSpecsResponse(darwin) drifted from golden fixture:\ngot:\n%s\nwant:\n%s", gotB, wantB)
	}

	if golden.Snapshot.Platform != "macos" || len(golden.Snapshot.CLIs) != 1 || golden.Snapshot.CLIs[0].CLI != "codex" {
		t.Fatalf("unexpected golden snapshot: %+v", golden.Snapshot)
	}
	if golden.ProgressLine.Type != "progress" || golden.ProgressLine.Event == nil || golden.ProgressLine.Event.Status != "running" {
		t.Fatalf("unexpected golden progress_line: %+v", golden.ProgressLine)
	}
	if golden.ResultLine.Type != "result" || golden.ResultLine.Result == nil || !golden.ResultLine.Result.OK || golden.ResultLine.Result.Snapshot == nil {
		t.Fatalf("unexpected golden result_line: %+v", golden.ResultLine)
	}
}

func TestRunCLIAdminSpecsAndCheckUpdatesAndInstallCancel(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("shell script fake npm test is unix-only")
	}

	// 1. specs --json
	var out, errBuf bytes.Buffer
	if err := RunCLIAdmin(context.Background(), []string{"specs", "--json"}, &out, &errBuf); err != nil {
		t.Fatalf("cli-admin specs failed: %v (stderr=%s)", err, errBuf.String())
	}
	var specsResp CLIAdminSpecsResponse
	if err := json.Unmarshal(out.Bytes(), &specsResp); err != nil {
		t.Fatalf("decode specs json: %v", err)
	}
	if len(specsResp.CLISpecs) != 7 || specsResp.CLISpecs[0].ID != "agy" || specsResp.CLISpecs[6].ID != "claude" {
		t.Fatalf("unexpected specs order/count: %+v", specsResp.CLISpecs)
	}

	// 2. check-updates against loopback mock registry + companion.json proxy redaction
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.Contains(r.URL.Path, "codex"):
			_, _ = w.Write([]byte(`{"version":"0.43.0"}`))
		default:
			_, _ = w.Write([]byte(`{"version":"1.0.0"}`))
		}
	}))
	defer srv.Close()

	hydraDir := t.TempDir()
	binDir := t.TempDir()
	codexPath := filepath.Join(binDir, "codex")
	writeFakeTool(t, binDir, "node", "echo 'v22.14.0'")
	writeFakeTool(t, binDir, "npm", `if [ "$1" = "--version" ]; then echo '10.9.1'; exit 0; fi; printf '#!/bin/sh\necho "codex-cli 0.43.0"\n' > "`+codexPath+`"; chmod 0755 "`+codexPath+`"; echo "upgraded $*"; exit 0`)
	writeFakeTool(t, binDir, "codex", "echo 'codex-cli 0.42.0'")

	// Write companion.json (matching Desktop Companion companion_state.rs) with credentials in proxy URL to confirm redaction.
	prefsJSON := `{"update_proxy_url":"http://alice:s3cr3t@127.0.0.1:7890","pinned_hub_url":"https://hub.example.ts.net"}`
	if err := os.WriteFile(filepath.Join(hydraDir, "companion.json"), []byte(prefsJSON), 0o600); err != nil {
		t.Fatalf("write prefs: %v", err)
	}

	makeRunOpts := func() CLIAdminRunOptions {
		return CLIAdminRunOptions{
			ManagerOptions: func(base CLIInstallManagerOptions) CLIInstallManagerOptions {
				base.NPMRegistryBaseURL = srv.URL + "/npm"
				base.PyPIBaseURL = srv.URL + "/pypi"
				base.DiscoverPrereqFn = func(tool string, _ config.DiscoverPrereqOptions) (string, bool) {
					p := filepath.Join(binDir, tool)
					if _, err := os.Stat(p); err == nil {
						return p, true
					}
					return "", false
				}
				base.DiscoverCLIsFn = func(_ config.DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
					codexPath := filepath.Join(binDir, "codex")
					return &protocol.DiscoverCLIBinariesResponse{
						OS: goruntime.GOOS,
						CLIs: []protocol.CLIBinaryDiscoveryItem{
							{
								CLI:               "codex",
								DefaultBinaryName: "codex",
								AutoResolvedPath:  codexPath,
								Candidates:        []protocol.CLIBinaryCandidate{{Path: codexPath, Source: "test", IsAutoDefault: true}},
							},
						},
					}, nil
				}
				return base
			},
		}
	}

	out.Reset()
	errBuf.Reset()
	if err := RunCLIAdminWithOptions(
		context.Background(),
		[]string{"check-updates", "--force", "--dir", hydraDir, "--json"},
		&out,
		&errBuf,
		makeRunOpts(),
	); err != nil {
		t.Fatalf("check-updates --force failed: %v (stderr=%s)", err, errBuf.String())
	}
	var snap CLIAdminUpdatesSnapshot
	if err := json.Unmarshal(out.Bytes(), &snap); err != nil {
		t.Fatalf("decode check-updates json: %v\nraw=%s", err, out.String())
	}
	if !snap.ProxyActive || snap.ProxySummary == nil || strings.Contains(*snap.ProxySummary, "s3cr3t") {
		t.Fatalf("proxy redaction failed: active=%v summary=%v", snap.ProxyActive, snap.ProxySummary)
	}
	if hits.Load() != 5 {
		t.Fatalf("expected 5 upstream registry hits (codex/omp/opencode/qwen-code/claude), got %d", hits.Load())
	}
	var codexItem *CLIAdminUpdateItem
	for i := range snap.CLIs {
		if snap.CLIs[i].CLI == "codex" {
			codexItem = &snap.CLIs[i]
		}
	}
	if codexItem == nil || !codexItem.UpdateAvailable || codexItem.BumpKind != "minor" || codexItem.LatestVersion == nil || *codexItem.LatestVersion != "0.43.0" {
		t.Fatalf("unexpected codex snapshot item: %+v", codexItem)
	}

	// Non-force check-updates reuses fresh 24h cache (0 additional HTTP requests).
	out.Reset()
	if err := RunCLIAdminWithOptions(
		context.Background(),
		[]string{"check-updates", "--dir", hydraDir, "--json"},
		&out,
		&errBuf,
		makeRunOpts(),
	); err != nil {
		t.Fatalf("cached check-updates failed: %v", err)
	}
	if hits.Load() != 5 {
		t.Fatalf("expected cached check-updates to make 0 new requests, got total %d", hits.Load())
	}

	// 3. update codex --use-proxy=false --json streams NDJSON progress + result with snapshot
	out.Reset()
	errBuf.Reset()
	if err := RunCLIAdminWithOptions(
		context.Background(),
		[]string{"update", "codex", "--use-proxy=false", "--dir", hydraDir, "--json"},
		&out,
		&errBuf,
		makeRunOpts(),
	); err != nil {
		t.Fatalf("cli-admin update codex failed: %v (stderr=%s)", err, errBuf.String())
	}
	var sawProgress bool
	var finalResult *CLIAdminInstallResult
	sc := bufio.NewScanner(&out)
	for sc.Scan() {
		var line CLIAdminStreamLine
		if err := json.Unmarshal(sc.Bytes(), &line); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", sc.Text(), err)
		}
		if line.Type == "progress" && line.Event != nil {
			sawProgress = true
		}
		if line.Type == "result" && line.Result != nil {
			finalResult = line.Result
		}
	}
	if !sawProgress || finalResult == nil || !finalResult.OK || finalResult.Status != "succeeded" || finalResult.Snapshot == nil {
		t.Fatalf("unexpected update stream result: sawProgress=%v result=%+v", sawProgress, finalResult)
	}

	// 4. agy must be rejected cleanly
	out.Reset()
	if err := RunCLIAdminWithOptions(
		context.Background(),
		[]string{"install", "agy", "--dir", hydraDir, "--json"},
		&out,
		&errBuf,
		makeRunOpts(),
	); err == nil {
		t.Fatalf("expected agy install to fail")
	}

	// 5. Context cancellation (SIGTERM/SIGINT path) emits status="canceled" (American spelling for Desktop IPC)
	writeFakeTool(t, binDir, "npm", `if [ "$1" = "--version" ]; then echo '10.9.1'; exit 0; fi; echo "starting"; sleep 15`)
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()
	out.Reset()
	errBuf.Reset()
	if err := RunCLIAdminWithOptions(
		ctx,
		[]string{"update", "codex", "--use-proxy=false", "--dir", hydraDir, "--json"},
		&out,
		&errBuf,
		makeRunOpts(),
	); err != nil {
		t.Fatalf("canceled update returned unexpected error: %v", err)
	}
	var canceledResult *CLIAdminInstallResult
	sc2 := bufio.NewScanner(&out)
	for sc2.Scan() {
		var line CLIAdminStreamLine
		if err := json.Unmarshal(sc2.Bytes(), &line); err == nil && line.Type == "result" && line.Result != nil {
			canceledResult = line.Result
		}
	}
	if canceledResult == nil || canceledResult.OK || canceledResult.Status != "canceled" {
		t.Fatalf("expected status=canceled on ctx cancel, got %+v (raw=%s)", canceledResult, out.String())
	}
}

func writeFakeTool(t *testing.T, dir, name, body string) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatalf("write fake tool %s: %v", name, err)
	}
}
