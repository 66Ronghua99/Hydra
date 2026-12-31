package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/hub/mobilebridge"
)

var (
	engineMu     sync.Mutex
	activeEngine *mobilebridge.Engine
)

type startResponse struct {
	OK               bool   `json:"ok"`
	Port             int    `json:"port,omitempty"`
	BootstrapToken   string `json:"bootstrap_token,omitempty"`
	BaseURL          string `json:"base_url,omitempty"`
	ControllerID     string `json:"controller_id,omitempty"`
	ControllerPubKey string `json:"controller_pubkey,omitempty"`
	Error            string `json:"error,omitempty"`
}

type statusResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

func marshalJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return `{"ok":false,"error":"failed to marshal response"}`
	}
	return escapeJSONNonASCII(string(b))
}

// escapeJSONNonASCII escapes all non-ASCII runes (including 4-byte supplementary
// code points such as emoji via UTF-16 surrogate pairs) into \uXXXX sequences so
// strings passed across JNI NewStringUTF are strictly 7-bit ASCII and never trip
// Android ART CheckJNI's Modified UTF-8 validation.
func escapeJSONNonASCII(s string) string {
	hasNonASCII := false
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			hasNonASCII = true
			break
		}
	}
	if !hasNonASCII {
		return s
	}
	var b strings.Builder
	b.Grow(len(s) + 16)
	for _, r := range s {
		if r < utf8.RuneSelf {
			b.WriteByte(byte(r))
			continue
		}
		if r <= 0xFFFF {
			fmt.Fprintf(&b, `\u%04x`, r)
			continue
		}
		r1, r2 := utf16.EncodeRune(r)
		fmt.Fprintf(&b, `\u%04x\u%04x`, r1, r2)
	}
	return b.String()
}

func startJSON(dataDir, webDistDir, seedHex, controllerName string) string {
	engineMu.Lock()
	defer engineMu.Unlock()

	if activeEngine != nil {
		return marshalJSON(startResponse{
			OK:               true,
			Port:             activeEngine.Port(),
			BootstrapToken:   activeEngine.BootstrapToken(),
			BaseURL:          activeEngine.BaseURL(),
			ControllerID:     activeEngine.ControllerID(),
			ControllerPubKey: activeEngine.ControllerPubKey(),
		})
	}

	var (
		eng *mobilebridge.Engine
		err error
	)
	trimmedSeedHex := strings.TrimSpace(seedHex)
	if trimmedSeedHex != "" {
		seedBytes, decErr := hex.DecodeString(trimmedSeedHex)
		if decErr != nil {
			return marshalJSON(startResponse{OK: false, Error: fmt.Sprintf("invalid seedHex: %v", decErr)})
		}
		defer clear(seedBytes)
		if len(seedBytes) != ed25519.SeedSize {
			return marshalJSON(startResponse{
				OK:    false,
				Error: fmt.Sprintf("seedHex must decode to %d bytes, got %d", ed25519.SeedSize, len(seedBytes)),
			})
		}
		seedB64 := base64.StdEncoding.EncodeToString(seedBytes)
		eng, err = mobilebridge.StartWithSeed(dataDir, webDistDir, seedB64, controllerName, nil)
	} else {
		eng, err = mobilebridge.Start(dataDir, webDistDir, nil)
	}
	if err != nil {
		return marshalJSON(startResponse{OK: false, Error: err.Error()})
	}

	activeEngine = eng
	return marshalJSON(startResponse{
		OK:               true,
		Port:             eng.Port(),
		BootstrapToken:   eng.BootstrapToken(),
		BaseURL:          eng.BaseURL(),
		ControllerID:     eng.ControllerID(),
		ControllerPubKey: eng.ControllerPubKey(),
	})
}

func stopJSON() string {
	engineMu.Lock()
	eng := activeEngine
	activeEngine = nil
	engineMu.Unlock()

	if eng == nil {
		return marshalJSON(statusResponse{OK: true})
	}
	if err := eng.Stop(); err != nil {
		return marshalJSON(statusResponse{OK: false, Error: err.Error()})
	}
	return marshalJSON(statusResponse{OK: true})
}

func pauseJSON() string {
	engineMu.Lock()
	eng := activeEngine
	engineMu.Unlock()

	if eng == nil {
		return marshalJSON(statusResponse{OK: false, Error: "mobile engine is not running"})
	}
	if err := eng.Pause(); err != nil {
		return marshalJSON(statusResponse{OK: false, Error: err.Error()})
	}
	return marshalJSON(statusResponse{OK: true})
}

func resumeJSON() string {
	engineMu.Lock()
	eng := activeEngine
	engineMu.Unlock()

	if eng == nil {
		return marshalJSON(statusResponse{OK: false, Error: "mobile engine is not running"})
	}
	if err := eng.Resume(); err != nil {
		return marshalJSON(statusResponse{OK: false, Error: err.Error()})
	}
	return marshalJSON(statusResponse{OK: true})
}

func injectMDNSJSON(machineID, name, addressesCSV string, port int) string {
	engineMu.Lock()
	eng := activeEngine
	engineMu.Unlock()

	if eng == nil {
		return marshalJSON(statusResponse{OK: false, Error: "mobile engine is not running"})
	}
	if err := eng.InjectMDNSPeer(machineID, name, addressesCSV, port); err != nil {
		return marshalJSON(statusResponse{OK: false, Error: err.Error()})
	}
	return marshalJSON(statusResponse{OK: true})
}

func removeMDNSJSON(machineID string) string {
	engineMu.Lock()
	eng := activeEngine
	engineMu.Unlock()

	if eng == nil {
		return marshalJSON(statusResponse{OK: true})
	}
	eng.RemoveMDNSPeer(machineID)
	return marshalJSON(statusResponse{OK: true})
}
