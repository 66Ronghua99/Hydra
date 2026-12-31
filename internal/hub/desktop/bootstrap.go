package desktop

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
)

const (
	// DefaultBootstrapTTL is the maximum lifetime of a one-time launch bootstrap token.
	DefaultBootstrapTTL = 5 * time.Minute

	bootstrapTokenRawBytes  = 32
	maxBootstrapBodyBytes   = 4096
	maxBootstrapTokenLength = 256
)

var (
	ErrInvalidBootstrapToken  = errors.New("invalid bootstrap token")
	ErrBootstrapTokenConsumed = errors.New("bootstrap token already consumed")
	ErrBootstrapTokenExpired  = errors.New("bootstrap token expired")
)

// SessionAuth abstracts auth.Service operations needed by desktop-local handlers.
type SessionAuth interface {
	ValidateRequest(r *http.Request) (string, bool)
	RequireAuth(next http.Handler) http.Handler
	IssueDesktopSessionCookie(w http.ResponseWriter) error
}

// BootstrapManager manages a single-use, time-bounded, high-entropy launch
// bootstrap token for desktop-local gateway authentication.
type BootstrapManager struct {
	mu        sync.Mutex
	tokenHash [sha256.Size]byte
	expiresAt time.Time
	consumed  bool
	now       func() time.Time
}

// NewBootstrapManager generates a high-entropy launch token, stores only its
// SHA-256 digest in RAM, and writes the raw token to tokenFile with 0600 perms.
// Raw token bytes are never logged.
func NewBootstrapManager(tokenFile string, ttl time.Duration, nowFn func() time.Time) (*BootstrapManager, error) {
	mgr, token, err := NewInMemoryBootstrapManager(ttl, nowFn)
	if err != nil {
		return nil, err
	}
	if trimmedFile := strings.TrimSpace(tokenFile); trimmedFile != "" {
		payload := []byte(token + "\n")
		err := fssec.WriteFileAtomic(trimmedFile, payload, 0o600)
		clear(payload)
		if err != nil {
			return nil, fmt.Errorf("write desktop bootstrap token file: %w", err)
		}
	}
	return mgr, nil
}

// NewInMemoryBootstrapManager generates a 32-byte one-time launch token,
// keeps only its SHA-256 digest inside the manager, and returns the raw token
// in memory for in-process hosts (e.g. mobile WebView) without touching disk.
func NewInMemoryBootstrapManager(ttl time.Duration, nowFn func() time.Time) (*BootstrapManager, string, error) {
	if ttl <= 0 {
		ttl = DefaultBootstrapTTL
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	raw := make([]byte, bootstrapTokenRawBytes)
	if _, err := rand.Read(raw); err != nil {
		return nil, "", fmt.Errorf("generate desktop bootstrap token: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	clear(raw)

	sum := sha256.Sum256([]byte(token))
	return &BootstrapManager{
		tokenHash: sum,
		expiresAt: nowFn().Add(ttl),
		now:       nowFn,
	}, token, nil
}

// Consume validates candidate in constant time and atomically consumes the
// one-time launch token.
func (m *BootstrapManager) Consume(candidate string) error {
	if m == nil {
		return ErrInvalidBootstrapToken
	}
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" || len(trimmed) > maxBootstrapTokenLength {
		return ErrInvalidBootstrapToken
	}
	candHash := sha256.Sum256([]byte(trimmed))

	m.mu.Lock()
	defer m.mu.Unlock()

	match := subtle.ConstantTimeCompare(candHash[:], m.tokenHash[:]) == 1
	if m.consumed {
		return ErrBootstrapTokenConsumed
	}
	if !m.now().Before(m.expiresAt) {
		return ErrBootstrapTokenExpired
	}
	if !match {
		return ErrInvalidBootstrapToken
	}
	m.consumed = true
	clear(m.tokenHash[:])
	return nil
}

// Handler serves /api/desktop/*, /api/peers/*, and /api/local/* endpoints
// strictly when --desktop-local is active.
type Handler struct {
	identity      *Identity
	bootstrap     *BootstrapManager
	auth          SessionAuth
	publicURL     string
	now           func() time.Time
	peerMu        sync.RWMutex
	peerMgr       *peerclient.Manager
	discovery     *discovery.Engine
	localAdmin    *peerclient.LocalAdminClient
	controlClient *ControlClient
}

// NewHandler creates a desktop-local HTTP handler.
func NewHandler(identity *Identity, bootstrap *BootstrapManager, auth SessionAuth, publicURL string) (*Handler, error) {
	if identity == nil {
		return nil, fmt.Errorf("desktop identity is required")
	}
	if bootstrap == nil {
		return nil, fmt.Errorf("desktop bootstrap manager is required")
	}
	if auth == nil {
		return nil, fmt.Errorf("desktop session auth is required")
	}
	trimmedPubURL := strings.TrimSpace(publicURL)
	if trimmedPubURL == "" {
		return nil, fmt.Errorf("desktop publicURL is required")
	}
	return &Handler{
		identity:  identity,
		bootstrap: bootstrap,
		auth:      auth,
		publicURL: trimmedPubURL,
		now:       time.Now,
	}, nil
}

// RegisterRoutes registers desktop-local routes on mux. Must ONLY be invoked
// when Hub runs with --desktop-local=true.
func (h *Handler) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/desktop/bootstrap", h.handleBootstrapGet)
	mux.HandleFunc("POST /api/desktop/bootstrap", h.handleBootstrapPost)
	mux.Handle("POST /api/desktop/sign", h.auth.RequireAuth(http.HandlerFunc(h.handleSign)))
	mux.Handle("GET /api/desktop/app-update", h.auth.RequireAuth(http.HandlerFunc(h.handleDesktopAppUpdateStatus)))
	mux.Handle("POST /api/desktop/app-update/apply", h.auth.RequireAuth(http.HandlerFunc(h.handleDesktopAppUpdateApply)))
	h.registerPeerRoutes(mux)
}

func isAllowedBootstrapGetFetchMetadata(h http.Header) (bool, string) {
	rawSecSite, siteOK := security.SingleHeaderValue(h, "Sec-Fetch-Site")
	if !siteOK {
		return false, "duplicate Sec-Fetch-Site header"
	}
	rawSecMode, modeOK := security.SingleHeaderValue(h, "Sec-Fetch-Mode")
	if !modeOK {
		return false, "duplicate Sec-Fetch-Mode header"
	}
	rawSecDest, destOK := security.SingleHeaderValue(h, "Sec-Fetch-Dest")
	if !destOK {
		return false, "duplicate Sec-Fetch-Dest header"
	}

	site := strings.ToLower(strings.TrimSpace(rawSecSite))
	mode := strings.ToLower(strings.TrimSpace(rawSecMode))
	dest := strings.ToLower(strings.TrimSpace(rawSecDest))

	switch site {
	case "", "none", "same-origin":
		return true, ""
	case "cross-site", "same-site":
		// Permit top-level document navigations (e.g. Tauri bundled WKWebView/WebView2
		// navigating from tauri://localhost or http://tauri.localhost to the local loopback
		// bootstrap endpoint) while still enforcing the 256-bit one-time launch token (or
		// existing session cookie) and blocking all subresource/iframe/fetch probes.
		if mode == "navigate" && dest == "document" {
			return true, ""
		}
		return false, "cross-site bootstrap request blocked"
	default:
		return false, "cross-site bootstrap request blocked"
	}
}

func (h *Handler) handleBootstrapGet(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")

	if ok, reason := isAllowedBootstrapGetFetchMetadata(r.Header); !ok {
		writeDesktopError(w, http.StatusForbidden, reason)
		return
	}

	// Preserve existing valid desktop session across page reloads/redirects.
	if _, ok := h.auth.ValidateRequest(r); ok {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}

	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if err := h.bootstrap.Consume(token); err != nil {
		writeDesktopError(w, http.StatusUnauthorized, "invalid or expired desktop bootstrap token")
		return
	}
	if err := h.auth.IssueDesktopSessionCookie(w); err != nil {
		writeDesktopError(w, http.StatusInternalServerError, "failed to issue desktop session")
		return
	}
	http.Redirect(w, r, "/", http.StatusFound)
}

type bootstrapPostRequest struct {
	Token string `json:"token"`
}

func (h *Handler) handleBootstrapPost(w http.ResponseWriter, r *http.Request) {
	var req bootstrapPostRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBootstrapBodyBytes)).Decode(&req); err != nil {
		writeDesktopError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if err := h.bootstrap.Consume(req.Token); err != nil {
		writeDesktopError(w, http.StatusUnauthorized, "invalid or expired desktop bootstrap token")
		return
	}
	if err := h.auth.IssueDesktopSessionCookie(w); err != nil {
		writeDesktopError(w, http.StatusInternalServerError, "failed to issue desktop session")
		return
	}
	writeDesktopJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writeDesktopError(w http.ResponseWriter, status int, msg string) {
	writeDesktopJSON(w, status, map[string]string{"error": msg})
}

func writeDesktopJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
