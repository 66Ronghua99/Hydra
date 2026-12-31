package mobilebridge

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/desktop"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type spyMDNSBridge struct {
	starts atomic.Int32
	stops  atomic.Int32
}

func (s *spyMDNSBridge) StartBrowse() { s.starts.Add(1) }
func (s *spyMDNSBridge) StopBrowse()  { s.stops.Add(1) }

func TestMobileEngineLifecycleBootstrapAuthAndSecurity(t *testing.T) {
	dataDir := t.TempDir()
	bridge := &spyMDNSBridge{}

	eng, err := Start(dataDir, "", bridge)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		if err := eng.Stop(); err != nil {
			t.Fatalf("Stop: %v", err)
		}
	}()

	if eng.Port() <= 0 || eng.Port() > 65535 {
		t.Fatalf("invalid bound port: %d", eng.Port())
	}
	if !strings.HasPrefix(eng.BaseURL(), "http://127.0.0.1:") {
		t.Fatalf("BaseURL must be strict loopback 127.0.0.1, got %q", eng.BaseURL())
	}
	if len(eng.BootstrapToken()) < 40 {
		t.Fatalf("BootstrapToken too short: %d chars", len(eng.BootstrapToken()))
	}
	if eng.ControllerID() == "" || eng.ControllerPubKey() == "" {
		t.Fatalf("missing controller metadata: id=%q pub=%q", eng.ControllerID(), eng.ControllerPubKey())
	}
	if bridge.starts.Load() != 1 {
		t.Fatalf("expected MDNSBridge.StartBrowse called once on Start, got %d", bridge.starts.Load())
	}

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New: %v", err)
	}
	client := &http.Client{Jar: jar}
	defer client.CloseIdleConnections()

	drainAndClose := func(r *http.Response) {
		if r == nil || r.Body == nil {
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		_ = r.Body.Close()
	}

	// 1. Health check works without auth.
	healthResp, err := client.Get(eng.BaseURL() + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	drainAndClose(healthResp)
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz expected 200, got %d", healthResp.StatusCode)
	}

	// 2. Unauthenticated /api/auth/me is rejected with 401.
	unauthResp, err := client.Get(eng.BaseURL() + "/api/auth/me")
	if err != nil {
		t.Fatalf("GET /api/auth/me (unauth): %v", err)
	}
	drainAndClose(unauthResp)
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /api/auth/me expected 401, got %d", unauthResp.StatusCode)
	}

	// 3. Wrong bootstrap token is rejected with 401.
	badBootReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/bootstrap", strings.NewReader(`{"token":"wrong-token"}`))
	badBootReq.Header.Set("Content-Type", "application/json")
	badBootReq.Header.Set("Origin", eng.BaseURL())
	badBootReq.Header.Set("Sec-Fetch-Site", "same-origin")
	badBootResp, err := client.Do(badBootReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/bootstrap (bad): %v", err)
	}
	drainAndClose(badBootResp)
	if badBootResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid bootstrap token expected 401, got %d", badBootResp.StatusCode)
	}

	// 4. Valid one-time bootstrap token mints session cookie.
	bootPayload, _ := json.Marshal(map[string]string{"token": eng.BootstrapToken()})
	bootReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/bootstrap", bytes.NewReader(bootPayload))
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", eng.BaseURL())
	bootReq.Header.Set("Sec-Fetch-Site", "same-origin")
	bootResp, err := client.Do(bootReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/bootstrap: %v", err)
	}
	drainAndClose(bootResp)
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap exchange expected 200, got %d", bootResp.StatusCode)
	}

	// 5. Replaying the one-time bootstrap token fails with 401.
	replayReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/bootstrap", bytes.NewReader(bootPayload))
	replayReq.Header.Set("Content-Type", "application/json")
	replayReq.Header.Set("Origin", eng.BaseURL())
	replayReq.Header.Set("Sec-Fetch-Site", "same-origin")
	replayResp, err := client.Do(replayReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/bootstrap (replay): %v", err)
	}
	drainAndClose(replayResp)
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed bootstrap token expected 401, got %d", replayResp.StatusCode)
	}

	// 6. GET /api/auth/me reports desktop_local with has_local_agent=false.
	meResp, err := client.Get(eng.BaseURL() + "/api/auth/me")
	if err != nil {
		t.Fatalf("GET /api/auth/me: %v", err)
	}
	meBytes, _ := io.ReadAll(meResp.Body)
	_ = meResp.Body.Close()
	if meResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/auth/me expected 200, got %d (%s)", meResp.StatusCode, string(meBytes))
	}
	var me map[string]any
	if err := json.Unmarshal(meBytes, &me); err != nil {
		t.Fatalf("unmarshal /api/auth/me: %v", err)
	}
	if me["auth_mode"] != auth.AuthModeDesktopLocal {
		t.Fatalf("expected auth_mode=%s, got %+v", auth.AuthModeDesktopLocal, me)
	}
	if me["has_local_agent"] != false {
		t.Fatalf("expected has_local_agent=false in mobilebridge, got %+v", me)
	}
	if me["controller_id"] != eng.ControllerID() || me["controller_pubkey"] != eng.ControllerPubKey() {
		t.Fatalf("controller metadata mismatch in /api/auth/me: %+v", me)
	}

	// 7. GET /api/machines returns 200 empty array.
	machResp, err := client.Get(eng.BaseURL() + "/api/machines")
	if err != nil {
		t.Fatalf("GET /api/machines: %v", err)
	}
	machBytes, _ := io.ReadAll(machResp.Body)
	_ = machResp.Body.Close()
	if machResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/machines expected 200, got %d (%s)", machResp.StatusCode, string(machBytes))
	}
	var machPayload struct {
		Machines []any `json:"machines"`
	}
	if err := json.Unmarshal(machBytes, &machPayload); err != nil {
		t.Fatalf("unmarshal /api/machines: %v", err)
	}
	if len(machPayload.Machines) != 0 {
		t.Fatalf("expected 0 initial machines, got %d", len(machPayload.Machines))
	}

	// 8. GET /api/local/peer-status degrades cleanly to available=false.
	localResp, err := client.Get(eng.BaseURL() + "/api/local/peer-status")
	if err != nil {
		t.Fatalf("GET /api/local/peer-status: %v", err)
	}
	var localStatus struct {
		Available bool `json:"available"`
	}
	_ = json.NewDecoder(localResp.Body).Decode(&localStatus)
	_ = localResp.Body.Close()
	if localResp.StatusCode != http.StatusOK || localStatus.Available {
		t.Fatalf("expected 200 available=false, got status=%d available=%v", localResp.StatusCode, localStatus.Available)
	}

	// 9. Cross-origin POST /api/desktop/sign is blocked with 403; same-origin succeeds with valid Ed25519 sig.
	signBody := `{"machine_id":"m_1","action":"set_machine_mode","payload":{"mode":"control"}}`
	evilSignReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/sign", strings.NewReader(signBody))
	evilSignReq.Header.Set("Content-Type", "application/json")
	evilSignReq.Header.Set("Origin", "https://evil.example")
	evilSignReq.Header.Set("Sec-Fetch-Site", "cross-site")
	evilSignResp, err := client.Do(evilSignReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/sign (cross-site): %v", err)
	}
	drainAndClose(evilSignResp)
	if evilSignResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site sign expected 403, got %d", evilSignResp.StatusCode)
	}

	goodSignReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/sign", strings.NewReader(signBody))
	goodSignReq.Header.Set("Content-Type", "application/json")
	goodSignReq.Header.Set("Origin", eng.BaseURL())
	goodSignReq.Header.Set("Sec-Fetch-Site", "same-origin")
	goodSignResp, err := client.Do(goodSignReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/sign (same-origin): %v", err)
	}
	var signResult struct {
		Envelope protocol.SignedWriteEnvelope `json:"envelope"`
	}
	_ = json.NewDecoder(goodSignResp.Body).Decode(&signResult)
	_ = goodSignResp.Body.Close()
	if goodSignResp.StatusCode != http.StatusOK {
		t.Fatalf("same-origin sign expected 200, got %d", goodSignResp.StatusCode)
	}
	pubKey, err := crypto.DecodePublicKey(eng.ControllerPubKey())
	if err != nil {
		t.Fatalf("DecodePublicKey: %v", err)
	}
	canonical, err := protocol.CanonicalWriteBytes(signResult.Envelope)
	if err != nil {
		t.Fatalf("CanonicalWriteBytes: %v", err)
	}
	if !crypto.VerifyBytes(pubKey, canonical, signResult.Envelope.OwnerSig) {
		t.Fatalf("signed envelope failed Ed25519 verification")
	}

	// 10. InjectMDNSPeer & RemoveMDNSPeer update the cache cleanly and strip control chars.
	if err := eng.InjectMDNSPeer("m_lan_1\r\n", "Mac\x00Studio\x7f", "192.168.1.42", 7331); err != nil {
		t.Fatalf("InjectMDNSPeer: %v", err)
	}
	entries, avail, err := eng.mdnsCache.browse(t.Context(), 0)
	if err != nil || !avail || len(entries) != 1 || entries[0].MachineID != "m_lan_1" || entries[0].Name != "MacStudio" || entries[0].Addresses[0] != "192.168.1.42:7331" {
		t.Fatalf("unexpected injected mDNS cache: entries=%+v avail=%v err=%v", entries, avail, err)
	}
	if err := eng.InjectMDNSPeer("\x00\r\n\x1f\x7f", "Ignored", "192.168.1.42", 7331); err == nil {
		t.Fatalf("expected control-char-only machine_id to fail")
	}
	eng.RemoveMDNSPeer("m_lan_1")
	if entries, _, _ := eng.mdnsCache.browse(t.Context(), 0); len(entries) != 0 {
		t.Fatalf("expected empty mDNS cache after RemoveMDNSPeer, got %+v", entries)
	}

	// 11. Pause / Resume / Stop lifecycle is idempotent and race-free.
	if err := eng.Pause(); err != nil {
		t.Fatalf("Pause 1: %v", err)
	}
	if err := eng.Pause(); err != nil {
		t.Fatalf("Pause 2 (idempotent): %v", err)
	}
	if bridge.stops.Load() != 1 {
		t.Fatalf("expected StopBrowse called once on Pause, got %d", bridge.stops.Load())
	}
	if err := eng.Resume(); err != nil {
		t.Fatalf("Resume 1: %v", err)
	}
	if err := eng.Resume(); err != nil {
		t.Fatalf("Resume 2 (idempotent): %v", err)
	}
	if bridge.starts.Load() != 2 {
		t.Fatalf("expected StartBrowse called twice after Resume, got %d", bridge.starts.Load())
	}

	// API still responds cleanly after Resume.
	afterResumeResp, err := client.Get(eng.BaseURL() + "/api/machines")
	if err != nil {
		t.Fatalf("GET /api/machines after Resume: %v", err)
	}
	drainAndClose(afterResumeResp)
	if afterResumeResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/machines after Resume expected 200, got %d", afterResumeResp.StatusCode)
	}

	if err := eng.Stop(); err != nil {
		t.Fatalf("Stop 1: %v", err)
	}
	if err := eng.Stop(); err != nil {
		t.Fatalf("Stop 2 (idempotent): %v", err)
	}
	if err := eng.Resume(); err == nil {
		t.Fatalf("Resume after Stop must return an error")
	}
}

func TestStartWithSeedDoesNotWritePlaintextKeyAndServesCustomWebDist(t *testing.T) {
	dataDir := t.TempDir()
	webDistDir := t.TempDir()

	const customHTML = "<!doctype html><title>Hydra Mobile Custom Dist</title>"
	if err := os.WriteFile(filepath.Join(webDistDir, "index.html"), []byte(customHTML), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDistDir, "assets"), 0o700); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDistDir, "assets", "app.js"), []byte("console.log('mobile');"), 0o600); err != nil {
		t.Fatalf("write app.js: %v", err)
	}

	seed := bytes.Repeat([]byte{0x42}, ed25519.SeedSize)
	seedB64 := base64.StdEncoding.EncodeToString(seed)

	eng1, err := StartWithSeed(dataDir, webDistDir, seedB64, "Pixel 9", nil)
	if err != nil {
		t.Fatalf("StartWithSeed 1: %v", err)
	}

	// Verify NO plaintext controller.key was written to disk.
	if _, err := os.Stat(filepath.Join(dataDir, desktop.ControllerKeyFileName)); !os.IsNotExist(err) {
		_ = eng1.Stop()
		t.Fatalf("StartWithSeed must NOT write controller.key to disk (stat err=%v)", err)
	}

	// Custom webDistDir index.html and assets are served.
	resp, err := http.Get(eng1.BaseURL() + "/")
	if err != nil {
		_ = eng1.Stop()
		t.Fatalf("GET /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != customHTML {
		_ = eng1.Stop()
		t.Fatalf("expected custom index.html, got status=%d body=%q", resp.StatusCode, string(body))
	}

	assetResp, err := http.Get(eng1.BaseURL() + "/assets/app.js")
	if err != nil {
		_ = eng1.Stop()
		t.Fatalf("GET /assets/app.js: %v", err)
	}
	assetBody, _ := io.ReadAll(assetResp.Body)
	_ = assetResp.Body.Close()
	if assetResp.StatusCode != http.StatusOK || string(assetBody) != "console.log('mobile');" {
		_ = eng1.Stop()
		t.Fatalf("expected custom asset, got status=%d body=%q", assetResp.StatusCode, string(assetBody))
	}

	id1, pub1 := eng1.ControllerID(), eng1.ControllerPubKey()
	if err := eng1.Stop(); err != nil {
		t.Fatalf("Stop 1: %v", err)
	}

	// Restarting with the same Keystore seed derives the exact same ControllerID & PubKey.
	eng2, err := StartWithSeed(dataDir, webDistDir, seedB64, "Pixel 9", nil)
	if err != nil {
		t.Fatalf("StartWithSeed 2: %v", err)
	}
	defer func() { _ = eng2.Stop() }()

	if eng2.ControllerID() != id1 || eng2.ControllerPubKey() != pub1 {
		t.Fatalf("seeded identity not deterministic: (%q,%q) vs (%q,%q)", eng2.ControllerID(), eng2.ControllerPubKey(), id1, pub1)
	}
}

type orderedMDNSBridge struct {
	mu           sync.Mutex
	browsing     bool
	stopRecorded bool
	startAfter   int
}

func (b *orderedMDNSBridge) StartBrowse() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopRecorded {
		b.startAfter++
	}
	b.browsing = true
}

func (b *orderedMDNSBridge) StopBrowse() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.browsing = false
}

func TestMobileEngineConcurrentPauseResumeStopNoBrowseLeakAndZeroizesSecrets(t *testing.T) {
	dataDir := t.TempDir()
	bridge := &orderedMDNSBridge{}

	eng, err := Start(dataDir, "", bridge)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	var wg sync.WaitGroup
	startCh := make(chan struct{})

	// Concurrent Pause / Resume / InjectMDNSPeer / BootstrapToken stress.
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			<-startCh
			for iter := 0; iter < 15; iter++ {
				if (worker+iter)%2 == 0 {
					_ = eng.Pause()
				} else {
					_ = eng.Resume()
				}
				_ = eng.InjectMDNSPeer("m_concurrent", "Node", "192.168.1.99", 7331)
				_ = eng.BootstrapToken()
			}
		}(i)
	}

	// Concurrent Stop callers racing with Pause/Resume workers.
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startCh
			if err := eng.Stop(); err != nil {
				t.Errorf("concurrent Stop: %v", err)
			}
		}()
	}

	close(startCh)
	wg.Wait()

	// Final Stop is idempotent and guarantees browsing is off; record watermark.
	if err := eng.Stop(); err != nil {
		t.Fatalf("final Stop: %v", err)
	}
	bridge.mu.Lock()
	bridge.stopRecorded = true
	stillBrowsing := bridge.browsing
	bridge.mu.Unlock()
	if stillBrowsing {
		t.Fatalf("MDNSBridge remained browsing after Stop completed")
	}

	// Any Resume after Stop must fail and MUST NOT invoke StartBrowse().
	if err := eng.Resume(); err == nil {
		t.Fatalf("Resume after Stop expected error")
	}
	bridge.mu.Lock()
	leakedStarts := bridge.startAfter
	bridge.mu.Unlock()
	if leakedStarts != 0 {
		t.Fatalf("expected 0 StartBrowse calls after Stop, got %d", leakedStarts)
	}

	// Verify in-memory secret material is zeroized after Stop.
	if tok := eng.BootstrapToken(); tok != "" {
		t.Fatalf("expected BootstrapToken cleared after Stop, got %q", tok)
	}
	for i, b := range eng.identity.PrivateKey {
		if b != 0 {
			t.Fatalf("expected PrivateKey zeroized after Stop, byte[%d]=0x%02x", i, b)
		}
	}
}

func TestMobileEngineRemoteFleetUpdateVerifierUsesControllerPubKey(t *testing.T) {
	dataDir := t.TempDir()
	eng, err := Start(dataDir, "", nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		if err := eng.Stop(); err != nil {
			t.Fatalf("Stop: %v", err)
		}
	}()

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New: %v", err)
	}
	client := &http.Client{Jar: jar}
	defer client.CloseIdleConnections()

	bootPayload, _ := json.Marshal(map[string]string{"token": eng.BootstrapToken()})
	bootReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/bootstrap", bytes.NewReader(bootPayload))
	bootReq.Header.Set("Content-Type", "application/json")
	bootReq.Header.Set("Origin", eng.BaseURL())
	bootReq.Header.Set("Sec-Fetch-Site", "same-origin")
	bootResp, err := client.Do(bootReq)
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	_, _ = io.Copy(io.Discard, bootResp.Body)
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap expected 200, got %d", bootResp.StatusCode)
	}

	// Sign a real self_update envelope with the mobile controller's Ed25519 key via /api/desktop/sign.
	signPayload := map[string]any{
		"machine_id": "m_remote_target",
		"action":     protocol.ActionSelfUpdate,
		"payload": protocol.SelfUpdateRequest{
			Channel:  "release",
			Version:  "v0.2.0",
			AssetURL: "https://github.com/66Ronghua99/Hydra/releases/download/v0.2.0/hydra-agent-linux-amd64.tar.gz",
			SHA256:   strings.Repeat("a", 64),
		},
	}
	signBytes, _ := json.Marshal(signPayload)
	signReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/desktop/sign", bytes.NewReader(signBytes))
	signReq.Header.Set("Content-Type", "application/json")
	signReq.Header.Set("Origin", eng.BaseURL())
	signReq.Header.Set("Sec-Fetch-Site", "same-origin")
	signResp, err := client.Do(signReq)
	if err != nil {
		t.Fatalf("POST /api/desktop/sign: %v", err)
	}
	var signed struct {
		Envelope protocol.SignedWriteEnvelope `json:"envelope"`
	}
	if err := json.NewDecoder(signResp.Body).Decode(&signed); err != nil {
		_ = signResp.Body.Close()
		t.Fatalf("decode sign response: %v", err)
	}
	_ = signResp.Body.Close()

	// 1. Forged signature must be rejected with ERR_INVALID_SIGNATURE (NOT ERR_UNAUTHORIZED).
	forged := signed.Envelope
	forged.OwnerSig = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x11}, ed25519.SignatureSize))
	forgedBody, _ := json.Marshal(protocol.FleetUpdateRequest{
		Channel: "release",
		Version: "v0.2.0",
		MachineCommands: []protocol.FleetMachineCommand{
			{MachineID: "m_remote_target", Command: forged},
		},
	})
	forgedReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/system/fleet-update", bytes.NewReader(forgedBody))
	forgedReq.Header.Set("Content-Type", "application/json")
	forgedReq.Header.Set("Origin", eng.BaseURL())
	forgedReq.Header.Set("Sec-Fetch-Site", "same-origin")
	forgedResp, err := client.Do(forgedReq)
	if err != nil {
		t.Fatalf("POST /api/system/fleet-update (forged): %v", err)
	}
	forgedRespBytes, _ := io.ReadAll(forgedResp.Body)
	_ = forgedResp.Body.Close()
	if forgedResp.StatusCode != http.StatusForbidden || !strings.Contains(string(forgedRespBytes), string(protocol.ErrInvalidSignature)) {
		t.Fatalf("forged fleet update expected 403 ERR_INVALID_SIGNATURE, got status=%d body=%s", forgedResp.StatusCode, string(forgedRespBytes))
	}

	// 2. Valid mobile controller Ed25519 signature passes OwnerWriteVerifier even with empty MemStore.
	validBody, _ := json.Marshal(protocol.FleetUpdateRequest{
		Channel: "release",
		Version: "v0.2.0",
		MachineCommands: []protocol.FleetMachineCommand{
			{MachineID: "m_remote_target", Command: signed.Envelope},
		},
	})
	validReq, _ := http.NewRequest(http.MethodPost, eng.BaseURL()+"/api/system/fleet-update", bytes.NewReader(validBody))
	validReq.Header.Set("Content-Type", "application/json")
	validReq.Header.Set("Origin", eng.BaseURL())
	validReq.Header.Set("Sec-Fetch-Site", "same-origin")
	validResp, err := client.Do(validReq)
	if err != nil {
		t.Fatalf("POST /api/system/fleet-update (valid): %v", err)
	}
	validRespBytes, _ := io.ReadAll(validResp.Body)
	_ = validResp.Body.Close()
	if validResp.StatusCode != http.StatusAccepted && validResp.StatusCode != http.StatusOK {
		t.Fatalf("valid mobile controller fleet update expected 200/202, got status=%d body=%s", validResp.StatusCode, string(validRespBytes))
	}
	if !strings.Contains(string(validRespBytes), "rollout_") {
		t.Fatalf("expected rollout_id in fleet update response, got %s", string(validRespBytes))
	}
}
