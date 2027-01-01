package mobilebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	hubupdater "github.com/66Ronghua99/Hydra/internal/hub/updater"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/version"
)

func TestMobileBridgeSystemUpdatesSurfacesPairedP2PPeersNoSQLite(t *testing.T) {
	dataDir := t.TempDir()

	// Pre-seed known_peers.json (no SQLite store rows exist in mobilebridge MemStore).
	peerStore, err := peerclient.NewStore(filepath.Join(dataDir, peerclient.KnownPeersFileName))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	macPub, _, _ := crypto.GenerateEd25519Keypair()
	linuxPub, _, _ := crypto.GenerateEd25519Keypair()
	if _, _, err := peerStore.Upsert(peerclient.KnownPeerRecord{
		MachineID:     "m_cory_macbook",
		Name:          "Cory-Macbook",
		MachinePubKey: crypto.EncodePublicKey(macPub),
		OS:            "darwin",
		Arch:          "arm64",
		Version:       "v0.1.0",
		Addresses:     []string{"127.0.0.1:1"},
		PairedAt:      time.Now().Unix(),
	}); err != nil {
		t.Fatalf("Upsert mac peer: %v", err)
	}
	if _, _, err := peerStore.Upsert(peerclient.KnownPeerRecord{
		MachineID:     "m_pro6000_frp",
		Name:          "pro6000-frp",
		MachinePubKey: crypto.EncodePublicKey(linuxPub),
		OS:            "linux",
		Arch:          "amd64",
		Version:       "v0.1.0",
		Addresses:     []string{"127.0.0.1:1"},
		PairedAt:      time.Now().Unix(),
	}); err != nil {
		t.Fatalf("Upsert linux peer: %v", err)
	}

	eng, err := Start(dataDir, "", &spyMDNSBridge{})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		if err := eng.Stop(); err != nil {
			t.Fatalf("Stop: %v", err)
		}
	}()

	// Verify MemStore has zero Cloud Hub SQLite machine rows while Router exposes paired P2P peers.
	storeMachines, err := eng.memStore.ListMachines()
	if err != nil {
		t.Fatalf("memStore.ListMachines: %v", err)
	}
	if len(storeMachines) != 0 {
		t.Fatalf("expected 0 MemStore machines in mobile-local mode, got %d", len(storeMachines))
	}
	if peers := eng.router.ListPeerMachines(); len(peers) != 2 {
		t.Fatalf("expected 2 paired P2P peers on eng.router, got %d: %+v", len(peers), peers)
	}

	// Serve a local manifest so CheckUpdates never touches the public internet.
	const testSHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var manifestSrv *httptest.Server
	manifestSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/66Ronghua99/Hydra/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name": "v0.2.0",
				"assets": []map[string]string{
					{"name": "manifest.json", "browser_download_url": manifestSrv.URL + "/manifest.json"},
				},
			})
		case "/manifest.json":
			_ = json.NewEncoder(w).Encode(protocol.UpdateManifest{
				Version: "v0.2.0",
				Channel: "release",
				Commit:  "2222222",
				BuiltAt: "2027-01-01T00:00:00Z",
				Artifacts: map[string]protocol.ReleaseArtifact{
					"agent-darwin-arm64": {
						Filename: "hydra-agent-darwin-arm64.tar.gz",
						URL:      manifestSrv.URL + "/hydra-agent-darwin-arm64.tar.gz",
						SHA256:   testSHA,
					},
					"agent-linux-amd64": {
						Filename: "hydra-agent-linux-amd64.tar.gz",
						URL:      manifestSrv.URL + "/hydra-agent-linux-amd64.tar.gz",
						SHA256:   testSHA,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer manifestSrv.Close()

	manifestSvc := hubupdater.NewManifestService(hubupdater.ManifestOptions{
		Repo:            "66Ronghua99/Hydra",
		Store:           eng.memStore,
		Router:          eng.router,
		HubUpdater:      mobileNoopHubApplier{},
		HTTPClient:      manifestSrv.Client(),
		APIBaseURL:      manifestSrv.URL,
		DownloadBaseURL: manifestSrv.URL,
		AllowedHosts:    []string{"127.0.0.1"},
		CurrentVersion: func() version.Info {
			return version.Info{Version: "v0.1.0", Channel: "release", Commit: "1111111", OS: "android", Arch: "arm64"}
		},
	})

	checkResp, err := manifestSvc.CheckUpdates(context.Background(), "release", true)
	if err != nil {
		t.Fatalf("CheckUpdates: %v", err)
	}
	if len(checkResp.Machines) != 2 {
		t.Fatalf("expected 2 P2P peers in CheckUpdates.Machines, got %d: %+v", len(checkResp.Machines), checkResp.Machines)
	}
	found := make(map[string]protocol.UpdateNodeStatus, 2)
	for _, m := range checkResp.Machines {
		found[m.MachineID] = m
	}
	if mac, ok := found["m_cory_macbook"]; !ok || mac.Name != "Cory-Macbook" || mac.OS != "darwin" || mac.Arch != "arm64" {
		t.Fatalf("unexpected m_cory_macbook status: %+v", mac)
	}
	if lnx, ok := found["m_pro6000_frp"]; !ok || lnx.Name != "pro6000-frp" || lnx.OS != "linux" || lnx.Arch != "amd64" {
		t.Fatalf("unexpected m_pro6000_frp status: %+v", lnx)
	}

	// Also verify authenticated /api/machines on the live Engine returns the same 2 paired peers.
	jar, _ := cookiejar.New(nil)
	hc := &http.Client{Jar: jar}
	defer hc.CloseIdleConnections()
	bootBody, _ := json.Marshal(map[string]string{"token": eng.BootstrapToken()})
	bootReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/bootstrap", bytes.NewReader(bootBody))
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", eng.BaseURL())
	bootResp, err := hc.Do(bootReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/bootstrap: %v", err)
	}
	_, _ = io.Copy(io.Discard, bootResp.Body)
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap status=%d, want 200", bootResp.StatusCode)
	}

	machResp, err := hc.Get(eng.BaseURL() + "/api/machines")
	if err != nil {
		t.Fatalf("GET /api/machines: %v", err)
	}
	defer machResp.Body.Close()
	if machResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/machines status=%d, want 200", machResp.StatusCode)
	}
	var machPayload struct {
		Machines []protocol.MachineInfo `json:"machines"`
	}
	if err := json.NewDecoder(machResp.Body).Decode(&machPayload); err != nil {
		t.Fatalf("decode /api/machines: %v", err)
	}
	if len(machPayload.Machines) != 2 {
		t.Fatalf("expected 2 machines from /api/machines, got %d", len(machPayload.Machines))
	}
}
