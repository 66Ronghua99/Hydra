package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

const (
	AccessCookieName         = "actrl_access"
	RefreshCookieName        = "actrl_refresh"
	DesktopSessionCookieName = "hydra_desktop_session"
	AccessTTL                = 15 * time.Minute
	RefreshTTL               = 30 * 24 * time.Hour
	DesktopSessionTTL        = 30 * 24 * time.Hour

	AuthModeRemoteWeb    = "remote_web"
	AuthModeDesktopLocal = "desktop_local"
	DesktopDeviceID      = "desktop_local"

	globalRateLimitKey  = "__global__"
	maxConcurrentLogins = 2
	maxRequestBodySize  = 8192
	maxDeviceLabelLen   = 128
	maxUserAgentLen     = 512
)

// DesktopLocalConfig configures isolated loopback session authentication for
// `hub serve --desktop-local` and in-process mobile-local gateways. When nil,
// Hub runs strictly in Remote Web mode.
type DesktopLocalConfig struct {
	ControllerID     string
	ControllerName   string
	ControllerPubKey string
	SessionSecret    []byte
	// NoLocalAgent marks a controller-only local gateway (such as mobile-local)
	// that has no co-located agent-server on the same device.
	NoLocalAgent bool
}

// AuthStore defines the minimal Hub store operations required by auth.Service.
type AuthStore interface {
	GetOwner() (*store.OwnerAuth, error)
	ConsumeRecoveryCode(code string) (bool, error)
	CreateDevice(d store.ClientDevice) error
	GetDeviceByRefreshHash(hash string) (*store.ClientDevice, error)
	RotateDeviceRefresh(id, newHash, ip, ua string) error
	ListDevices() ([]store.ClientDevice, error)
	IsDeviceActive(id string) (bool, error)
	RevokeDevice(id string) error
	RevokeAllDevices() error
	AppendAudit(actor, event, detail, ip string) error
}

type deviceIDContextKey struct{}

// DeviceIDFromContext returns the authenticated device ID set by RequireAuth, if any.
func DeviceIDFromContext(ctx context.Context) string {
	v, _ := ctx.Value(deviceIDContextKey{}).(string)
	return v
}

type AlertFunc func(title, body string)

type Service struct {
	store               AuthStore
	secureCookies       bool
	trustTailscaleProxy bool
	alert               AlertFunc
	loginLimiter    *RateLimiter
	refreshLimiter  *RateLimiter
	publicLimiter   *RateLimiter
	loginSem        chan struct{}
	refreshMu       sync.Mutex
	hookMu          sync.RWMutex
	onDeviceRevoked func(deviceID string)
	desktopLocal    *DesktopLocalConfig
	now             func() time.Time
}

func NewService(st AuthStore, secureCookies bool, alert AlertFunc) *Service {
	return &Service{
		store:          st,
		secureCookies:  secureCookies,
		alert:          alert,
		loginLimiter:   NewRateLimiter(5, 10*time.Minute, 15*time.Minute),
		refreshLimiter: NewRateLimiter(15, 10*time.Minute, 15*time.Minute),
		publicLimiter:  NewRateLimiter(15, 10*time.Minute, 15*time.Minute),
		loginSem:       make(chan struct{}, maxConcurrentLogins),
		now:            time.Now,
	}
}

func (s *Service) SetOnDeviceRevoked(fn func(deviceID string)) {
	s.hookMu.Lock()
	s.onDeviceRevoked = fn
	s.hookMu.Unlock()
}

// EnableDesktopLocal switches this auth.Service instance into isolated
// desktop-local loopback mode using a process-scoped session secret rather than
// Remote Web Password+TOTP owner credentials.
func (s *Service) EnableDesktopLocal(cfg DesktopLocalConfig) error {
	if len(cfg.SessionSecret) < 32 {
		return fmt.Errorf("desktop session secret must be at least 32 bytes")
	}
	ctrlID := strings.TrimSpace(cfg.ControllerID)
	ctrlPub := strings.TrimSpace(cfg.ControllerPubKey)
	if ctrlID == "" || ctrlPub == "" {
		return fmt.Errorf("desktop controller_id and controller_pubkey are required")
	}
	secretCopy := make([]byte, len(cfg.SessionSecret))
	copy(secretCopy, cfg.SessionSecret)
	copied := &DesktopLocalConfig{
		ControllerID:     ctrlID,
		ControllerName:   strings.TrimSpace(cfg.ControllerName),
		ControllerPubKey: ctrlPub,
		SessionSecret:    secretCopy,
		NoLocalAgent:     cfg.NoLocalAgent,
	}
	s.hookMu.Lock()
	s.desktopLocal = copied
	s.hookMu.Unlock()
	return nil
}

func (s *Service) getDesktopLocal() *DesktopLocalConfig {
	s.hookMu.RLock()
	cfg := s.desktopLocal
	s.hookMu.RUnlock()
	return cfg
}

// IssueDesktopSessionCookie mints a desktop loopback session cookie
// (HttpOnly; SameSite=Lax; Path=/) strictly when desktop-local mode is active.
func (s *Service) IssueDesktopSessionCookie(w http.ResponseWriter) error {
	cfg := s.getDesktopLocal()
	if cfg == nil {
		return fmt.Errorf("desktop local mode is not enabled")
	}
	now := s.now()
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  AuthModeDesktopLocal,
		"mode": AuthModeDesktopLocal,
		"dev":  DesktopDeviceID,
		"ctrl": cfg.ControllerID,
		"iat":  now.Unix(),
		"exp":  now.Add(DesktopSessionTTL).Unix(),
	})
	signed, err := tok.SignedString(cfg.SessionSecret)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     DesktopSessionCookieName,
		Value:    signed,
		Path:     "/",
		HttpOnly: true,
		Secure:   false,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(DesktopSessionTTL.Seconds()),
	})
	return nil
}

// SetTrustTailscaleProxy enables loopback-only rightmost X-Forwarded-For resolution
// when Hub runs behind local tailscale serve (--tailscale-serve).
func (s *Service) SetTrustTailscaleProxy(trust bool) {
	s.hookMu.Lock()
	s.trustTailscaleProxy = trust
	s.hookMu.Unlock()
}

// ClientIP resolves the effective client IP for rate limiting and audit logging.
// When SetTrustTailscaleProxy(true) is active and r.RemoteAddr is loopback, it uses
// the rightmost valid IP in X-Forwarded-For; otherwise it ignores proxy headers.
func (s *Service) ClientIP(r *http.Request) string {
	s.hookMu.RLock()
	trust := s.trustTailscaleProxy
	s.hookMu.RUnlock()
	return ResolveClientIP(r, trust)
}

func (s *Service) notifyDeviceRevoked(deviceID string) {
	s.hookMu.RLock()
	fn := s.onDeviceRevoked
	s.hookMu.RUnlock()
	if fn != nil {
		fn(deviceID)
	}
}

func (s *Service) LimitPublicIP(ip string) bool {
	return s.publicLimiter.Allow(ip, s.now())
}

func (s *Service) RecordPublicFailure(ip string) {
	s.publicLimiter.RecordFailure(ip, s.now())
}

func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/auth/refresh", s.handleRefresh)
	mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	mux.Handle("GET /api/auth/me", s.RequireAuth(http.HandlerFunc(s.handleMe)))
	mux.Handle("GET /api/auth/devices", s.RequireAuth(http.HandlerFunc(s.handleListDevices)))
	mux.Handle("DELETE /api/auth/devices/{id}", s.RequireAuth(http.HandlerFunc(s.handleRevokeDevice)))
	mux.Handle("POST /api/auth/devices/revoke-all", s.RequireAuth(http.HandlerFunc(s.handleRevokeAllDevices)))
}

type loginRequest struct {
	Password     string `json:"password"`
	TOTPCode     string `json:"totp_code"`
	RecoveryCode string `json:"recovery_code"`
	DeviceLabel  string `json:"device_label"`
}

func (s *Service) handleLogin(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		writeError(w, http.StatusForbidden, "password login is disabled in desktop local mode")
		return
	}
	select {
	case s.loginSem <- struct{}{}:
		defer func() { <-s.loginSem }()
	default:
		writeError(w, http.StatusTooManyRequests, "too many concurrent login attempts")
		return
	}

	now := s.now()
	ip := s.ClientIP(r)
	if !s.loginLimiter.Allow(ip, now) || !s.loginLimiter.Allow(globalRateLimitKey, now) {
		writeError(w, http.StatusTooManyRequests, "too many failed attempts, temporarily locked")
		return
	}

	var req loginRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBodySize)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	owner, err := s.store.GetOwner()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if owner == nil {
		writeError(w, http.StatusServiceUnavailable, "hub not initialized")
		return
	}

	pwOK, _ := crypto.VerifyPassword(req.Password, owner.PasswordHash)
	secondFactorOK := false
	if pwOK {
		if strings.TrimSpace(req.TOTPCode) != "" {
			secondFactorOK = crypto.VerifyTOTP(owner.TOTPSecret, req.TOTPCode, now)
		} else if strings.TrimSpace(req.RecoveryCode) != "" {
			ok, consumeErr := s.store.ConsumeRecoveryCode(req.RecoveryCode)
			if consumeErr != nil {
				writeError(w, http.StatusInternalServerError, "internal error")
				return
			}
			secondFactorOK = ok
		}
	}

	if !pwOK || !secondFactorOK {
		_ = s.store.AppendAudit("unknown", "login_failed", "invalid credentials", ip)
		lockedIP := s.loginLimiter.RecordFailure(ip, now)
		lockedGlobal := s.loginLimiter.RecordFailure(globalRateLimitKey, now)
		if (lockedIP || lockedGlobal) && s.alert != nil {
			s.alert("Hydra Security Alert", "Repeated failed login attempts triggered lockout from IP "+ip)
		}
		writeError(w, http.StatusUnauthorized, "invalid credentials")
		return
	}

	s.loginLimiter.Reset(ip)
	s.loginLimiter.Reset(globalRateLimitKey)

	label := truncateString(strings.TrimSpace(req.DeviceLabel), maxDeviceLabelLen)
	if label == "" {
		label = "Web Browser"
	}
	ua := truncateString(r.UserAgent(), maxUserAgentLen)

	deviceID := "dev_" + uuid.NewString()
	refreshRaw, err := crypto.RandomToken("actrl_rt_", 32)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if err := s.store.CreateDevice(store.ClientDevice{
		ID:               deviceID,
		Label:            label,
		RefreshTokenHash: crypto.HashToken(refreshRaw),
		LastIP:           ip,
		LastUA:           ua,
		CreatedAt:        now.Unix(),
		LastUsedAt:       now.Unix(),
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	accessJWT, err := s.issueAccessJWT(owner.JWTSecret, deviceID, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	s.setSessionCookies(w, accessJWT, refreshRaw)
	_ = s.store.AppendAudit("owner", "login_success", "device="+label, ip)
	if s.alert != nil {
		s.alert("Hydra New Login", "Device '"+label+"' logged in from "+ip)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"device_id":    deviceID,
		"vault_salt":   base64.StdEncoding.EncodeToString(owner.VaultSalt),
		"owner_pubkey": owner.OwnerPubKey,
	})
}

func (s *Service) handleRefresh(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		devID, ok := s.ValidateRequest(r)
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if err := s.IssueDesktopSessionCookie(w); err != nil {
			writeError(w, http.StatusInternalServerError, "internal error")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "device_id": devID})
		return
	}
	now := s.now()
	ip := s.ClientIP(r)
	if !s.refreshLimiter.Allow(ip, now) {
		writeError(w, http.StatusTooManyRequests, "too many failed attempts, temporarily locked")
		return
	}

	cookie, err := r.Cookie(RefreshCookieName)
	if err != nil || cookie.Value == "" {
		s.refreshLimiter.RecordFailure(ip, now)
		writeError(w, http.StatusUnauthorized, "missing refresh token")
		return
	}

	owner, err := s.store.GetOwner()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if owner == nil {
		writeError(w, http.StatusServiceUnavailable, "hub not initialized")
		return
	}

	newRefresh, err := crypto.RandomToken("actrl_rt_", 32)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	ua := truncateString(r.UserAgent(), maxUserAgentLen)

	s.refreshMu.Lock()
	dev, err := s.store.GetDeviceByRefreshHash(crypto.HashToken(cookie.Value))
	if err != nil {
		s.refreshMu.Unlock()
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if dev == nil || dev.Revoked {
		s.refreshMu.Unlock()
		s.refreshLimiter.RecordFailure(ip, now)
		s.clearSessionCookies(w)
		writeError(w, http.StatusUnauthorized, "invalid or revoked session")
		return
	}
	if dev.LastUsedAt <= 0 || now.Sub(time.Unix(dev.LastUsedAt, 0)) > RefreshTTL {
		_ = s.store.RevokeDevice(dev.ID)
		s.refreshMu.Unlock()
		s.notifyDeviceRevoked(dev.ID)
		s.refreshLimiter.RecordFailure(ip, now)
		s.clearSessionCookies(w)
		writeError(w, http.StatusUnauthorized, "refresh session expired")
		return
	}
	rotateErr := s.store.RotateDeviceRefresh(dev.ID, crypto.HashToken(newRefresh), ip, ua)
	s.refreshMu.Unlock()

	if rotateErr != nil {
		if errors.Is(rotateErr, store.ErrNotFound) {
			s.refreshLimiter.RecordFailure(ip, now)
			s.clearSessionCookies(w)
			writeError(w, http.StatusUnauthorized, "session rotation failed")
			return
		}
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	accessJWT, err := s.issueAccessJWT(owner.JWTSecret, dev.ID, now)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	s.refreshLimiter.Reset(ip)
	s.setSessionCookies(w, accessJWT, newRefresh)
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "device_id": dev.ID})
}

func (s *Service) handleLogout(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		writeError(w, http.StatusForbidden, "logout is disabled in desktop local mode")
		return
	}
	var revokedID string
	if c, err := r.Cookie(RefreshCookieName); err == nil && c.Value != "" {
		if dev, err := s.store.GetDeviceByRefreshHash(crypto.HashToken(c.Value)); err == nil && dev != nil && !dev.Revoked {
			if err := s.store.RevokeDevice(dev.ID); err == nil {
				revokedID = dev.ID
			}
		}
	}
	if revokedID == "" {
		if devID, ok := s.ValidateRequest(r); ok {
			if err := s.store.RevokeDevice(devID); err == nil {
				revokedID = devID
			}
		}
	}
	if revokedID != "" {
		s.notifyDeviceRevoked(revokedID)
		_ = s.store.AppendAudit("owner", "logout", "device_id="+revokedID, s.ClientIP(r))
	}
	s.clearSessionCookies(w)
	writeJSON(w, http.StatusOK, map[string]any{"status": "logged_out"})
}

func (s *Service) handleMe(w http.ResponseWriter, r *http.Request) {
	if cfg := s.getDesktopLocal(); cfg != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"auth_mode":         AuthModeDesktopLocal,
			"vault_salt":        "",
			"owner_pubkey":      cfg.ControllerPubKey,
			"controller_id":     cfg.ControllerID,
			"controller_pubkey": cfg.ControllerPubKey,
			"controller_name":   cfg.ControllerName,
			"has_local_agent":   !cfg.NoLocalAgent,
		})
		return
	}
	owner, err := s.store.GetOwner()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if owner == nil {
		writeError(w, http.StatusServiceUnavailable, "hub not initialized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"auth_mode":    AuthModeRemoteWeb,
		"vault_salt":   base64.StdEncoding.EncodeToString(owner.VaultSalt),
		"owner_pubkey": owner.OwnerPubKey,
	})
}

func (s *Service) handleListDevices(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		writeError(w, http.StatusForbidden, "device management is disabled in desktop local mode")
		return
	}
	devs, err := s.store.ListDevices()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list devices")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devs})
}

func (s *Service) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		writeError(w, http.StatusForbidden, "device management is disabled in desktop local mode")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "missing device id")
		return
	}
	if err := s.store.RevokeDevice(id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "device not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to revoke device")
		return
	}
	s.notifyDeviceRevoked(id)
	_ = s.store.AppendAudit("owner", "device_revoked", "device_id="+id, s.ClientIP(r))
	writeJSON(w, http.StatusOK, map[string]any{"revoked": id})
}

func (s *Service) handleRevokeAllDevices(w http.ResponseWriter, r *http.Request) {
	if s.getDesktopLocal() != nil {
		writeError(w, http.StatusForbidden, "device management is disabled in desktop local mode")
		return
	}
	if err := s.store.RevokeAllDevices(); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to revoke devices")
		return
	}
	s.notifyDeviceRevoked("")
	s.clearSessionCookies(w)
	_ = s.store.AppendAudit("owner", "all_devices_revoked", "all sessions invalidated", s.ClientIP(r))
	writeJSON(w, http.StatusOK, map[string]any{"status": "all_revoked"})
}

func (s *Service) ValidateRequest(r *http.Request) (string, bool) {
	if cfg := s.getDesktopLocal(); cfg != nil {
		return s.validateDesktopRequest(r, cfg)
	}
	owner, err := s.store.GetOwner()
	if err != nil || owner == nil || len(owner.JWTSecret) == 0 {
		return "", false
	}

	claims, ok := s.parseSignedHS256Claims(r, AccessCookieName, owner.JWTSecret, "owner")
	if !ok {
		return "", false
	}
	devID, _ := claims["dev"].(string)
	if devID == "" {
		return "", false
	}
	active, err := s.store.IsDeviceActive(devID)
	if err != nil || !active {
		return "", false
	}
	return devID, true
}

func (s *Service) validateDesktopRequest(r *http.Request, cfg *DesktopLocalConfig) (string, bool) {
	if cfg == nil || len(cfg.SessionSecret) < 32 {
		return "", false
	}
	claims, ok := s.parseSignedHS256Claims(r, DesktopSessionCookieName, cfg.SessionSecret, AuthModeDesktopLocal)
	if !ok {
		return "", false
	}
	mode, _ := claims["mode"].(string)
	devID, _ := claims["dev"].(string)
	ctrlID, _ := claims["ctrl"].(string)
	if mode != AuthModeDesktopLocal || devID != DesktopDeviceID || ctrlID != cfg.ControllerID {
		return "", false
	}
	return devID, true
}

func (s *Service) parseSignedHS256Claims(r *http.Request, cookieName string, secret []byte, expectedSub string) (jwt.MapClaims, bool) {
	if r == nil || len(secret) == 0 {
		return nil, false
	}
	var tokenStr string
	if c, err := r.Cookie(cookieName); err == nil && c.Value != "" {
		tokenStr = c.Value
	} else if authz := r.Header.Get("Authorization"); strings.HasPrefix(authz, "Bearer ") {
		tokenStr = strings.TrimSpace(strings.TrimPrefix(authz, "Bearer "))
	}
	if tokenStr == "" {
		return nil, false
	}

	tok, err := jwt.Parse(
		tokenStr,
		func(t *jwt.Token) (any, error) {
			if t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
				return nil, jwt.ErrSignatureInvalid
			}
			return secret, nil
		},
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithExpirationRequired(),
		jwt.WithSubject(expectedSub),
		jwt.WithTimeFunc(s.now),
	)
	if err != nil || !tok.Valid {
		return nil, false
	}
	claims, ok := tok.Claims.(jwt.MapClaims)
	if !ok {
		return nil, false
	}
	sub, err := claims.GetSubject()
	if err != nil || sub != expectedSub {
		return nil, false
	}
	return claims, true
}

func (s *Service) RequireAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		devID, ok := s.ValidateRequest(r)
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		ctx := context.WithValue(r.Context(), deviceIDContextKey{}, devID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func (s *Service) issueAccessJWT(secret []byte, deviceID string, now time.Time) (string, error) {
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": "owner",
		"dev": deviceID,
		"iat": now.Unix(),
		"exp": now.Add(AccessTTL).Unix(),
	})
	return tok.SignedString(secret)
}

func (s *Service) setSessionCookies(w http.ResponseWriter, accessJWT, refreshToken string) {
	http.SetCookie(w, &http.Cookie{
		Name:     AccessCookieName,
		Value:    accessJWT,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(AccessTTL.Seconds()),
	})
	http.SetCookie(w, &http.Cookie{
		Name:     RefreshCookieName,
		Value:    refreshToken,
		Path:     "/api/auth/",
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(RefreshTTL.Seconds()),
	})
}

func (s *Service) clearSessionCookies(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     AccessCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     RefreshCookieName,
		Value:    "",
		Path:     "/api/auth/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
	})
}

func ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return strings.Trim(strings.TrimSpace(r.RemoteAddr), "[]")
	}
	return strings.Trim(strings.TrimSpace(host), "[]")
}

// ResolveClientIP returns the peer IP from r.RemoteAddr, ignoring all proxy headers
// unless trustTailscaleProxy is true AND r.RemoteAddr is a loopback IP.
// When trusted, it extracts ONLY the rightmost (last) X-Forwarded-For entry appended
// by the single-hop local tailscale serve proxy so clients cannot spoof earlier entries.
func ResolveClientIP(r *http.Request, trustTailscaleProxy bool) string {
	peerIP := ClientIP(r)
	if !trustTailscaleProxy || r == nil {
		return peerIP
	}
	peerAddr, err := netip.ParseAddr(peerIP)
	if err != nil || !peerAddr.Unmap().IsLoopback() {
		return peerIP
	}
	xffVals := r.Header.Values("X-Forwarded-For")
	if len(xffVals) == 0 {
		return peerIP
	}
	// Take the last non-empty X-Forwarded-For header line and its rightmost comma-delimited token.
	var lastLine string
	for i := len(xffVals) - 1; i >= 0; i-- {
		if t := strings.TrimSpace(xffVals[i]); t != "" {
			lastLine = t
			break
		}
	}
	if lastLine == "" {
		return peerIP
	}
	parts := strings.Split(lastLine, ",")
	candidate := strings.Trim(strings.TrimSpace(parts[len(parts)-1]), "[]")
	if candidate == "" {
		return peerIP
	}
	addr, err := netip.ParseAddr(candidate)
	if err != nil || addr.Zone() != "" {
		return peerIP
	}
	return addr.Unmap().String()
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func truncateString(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	cut := 0
	for i := range s {
		if i > maxLen {
			break
		}
		cut = i
	}
	return s[:cut]
}
