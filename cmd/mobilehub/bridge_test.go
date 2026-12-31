package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

func TestMobileHubBridgeJSONLifecycleAndSeedValidation(t *testing.T) {
	t.Cleanup(func() {
		_ = stopJSON()
	})

	// 1. Operations before start report error cleanly (RemoveMDNS/Stop are idempotent).
	var st statusResponse
	if err := json.Unmarshal([]byte(pauseJSON()), &st); err != nil || st.OK {
		t.Fatalf("pauseJSON before start expected ok=false, got %+v err=%v", st, err)
	}
	if err := json.Unmarshal([]byte(stopJSON()), &st); err != nil || !st.OK {
		t.Fatalf("stopJSON before start expected ok=true, got %+v err=%v", st, err)
	}

	// 2. Invalid hex seed fails closed.
	var badStart startResponse
	if err := json.Unmarshal([]byte(startJSON(t.TempDir(), "", "not-hex", "Pixel")), &badStart); err != nil || badStart.OK {
		t.Fatalf("invalid hex seed expected ok=false, got %+v err=%v", badStart, err)
	}
	if err := json.Unmarshal([]byte(startJSON(t.TempDir(), "", "aabbcc", "Pixel")), &badStart); err != nil || badStart.OK {
		t.Fatalf("short hex seed expected ok=false, got %+v err=%v", badStart, err)
	}

	// 3. Valid 32-byte hex seed starts engine and returns port/token/controller metadata.
	dataDir := t.TempDir()
	seedHex := hex.EncodeToString(make([]byte, ed25519.SeedSize))
	var started startResponse
	if err := json.Unmarshal([]byte(startJSON(dataDir, "", seedHex, "Pixel 9")), &started); err != nil || !started.OK {
		t.Fatalf("startJSON failed: %+v err=%v", started, err)
	}
	if started.Port <= 0 || !strings.HasPrefix(started.BaseURL, "http://127.0.0.1:") || started.BootstrapToken == "" {
		t.Fatalf("unexpected startJSON payload: %+v", started)
	}
	if started.ControllerID == "" || started.ControllerPubKey == "" {
		t.Fatalf("missing controller metadata: %+v", started)
	}

	// Calling startJSON again while running returns the same active instance.
	var startedAgain startResponse
	if err := json.Unmarshal([]byte(startJSON(dataDir, "", seedHex, "Pixel 9")), &startedAgain); err != nil || !startedAgain.OK {
		t.Fatalf("idempotent startJSON failed: %+v err=%v", startedAgain, err)
	}
	if startedAgain.Port != started.Port || startedAgain.ControllerID != started.ControllerID {
		t.Fatalf("idempotent startJSON returned different engine: %+v vs %+v", startedAgain, started)
	}

	// 4. Inject/Remove mDNS + Pause/Resume/Stop succeed cleanly.
	if err := json.Unmarshal([]byte(injectMDNSJSON("m_1", "MacBook", "192.168.1.20", 7331)), &st); err != nil || !st.OK {
		t.Fatalf("injectMDNSJSON failed: %+v err=%v", st, err)
	}
	if err := json.Unmarshal([]byte(removeMDNSJSON("m_1")), &st); err != nil || !st.OK {
		t.Fatalf("removeMDNSJSON failed: %+v err=%v", st, err)
	}
	if err := json.Unmarshal([]byte(pauseJSON()), &st); err != nil || !st.OK {
		t.Fatalf("pauseJSON failed: %+v err=%v", st, err)
	}
	if err := json.Unmarshal([]byte(resumeJSON()), &st); err != nil || !st.OK {
		t.Fatalf("resumeJSON failed: %+v err=%v", st, err)
	}
	if err := json.Unmarshal([]byte(stopJSON()), &st); err != nil || !st.OK {
		t.Fatalf("stopJSON failed: %+v err=%v", st, err)
	}

	// 5. Restarting with the same seedHex reproduces identical ControllerID & ControllerPubKey.
	var restarted startResponse
	if err := json.Unmarshal([]byte(startJSON(dataDir, "", seedHex, "Pixel 9")), &restarted); err != nil || !restarted.OK {
		t.Fatalf("restart startJSON failed: %+v err=%v", restarted, err)
	}
	if restarted.ControllerID != started.ControllerID || restarted.ControllerPubKey != started.ControllerPubKey {
		t.Fatalf("restarted identity mismatch: %+v vs %+v", restarted, started)
	}
	if err := json.Unmarshal([]byte(stopJSON()), &st); err != nil || !st.OK {
		t.Fatalf("final stopJSON failed: %+v err=%v", st, err)
	}
}

func TestMarshalJSONEscapesNonASCIIForAndroidJNI(t *testing.T) {
	raw := marshalJSON(statusResponse{
		OK:    false,
		Error: "主机离线 🚀 café",
	})
	for i := 0; i < len(raw); i++ {
		if raw[i] >= 0x80 {
			t.Fatalf("marshalJSON emitted non-ASCII byte 0x%02x at offset %d: %q", raw[i], i, raw)
		}
	}
	if !strings.Contains(raw, `\ud83d\ude80`) {
		t.Fatalf("expected UTF-16 surrogate escape for emoji, got %s", raw)
	}
	var decoded statusResponse
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		t.Fatalf("json.Unmarshal round-trip failed: %v", err)
	}
	if decoded.Error != "主机离线 🚀 café" {
		t.Fatalf("round-trip mismatch: got %q", decoded.Error)
	}
}
