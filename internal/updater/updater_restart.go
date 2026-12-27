package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (u *Updater) restartCooldownRemainingSec(now time.Time) int {
	until := u.serviceRestartCooldownUntil.Load()
	if until <= 0 {
		return 0
	}
	rem := time.Unix(0, until).Sub(now)
	if rem <= 0 {
		return 0
	}
	return delaySeconds(rem)
}

func serviceStrategyForOS(goos string) string {
	switch goos {
	case "darwin":
		return "launchd"
	case "linux":
		return "systemd"
	default:
		return "unsupported"
	}
}

// RestartCapability reports whether this process can safely schedule a detached
// OS-managed restart without disturbing live host services in sandboxes or
// stranding unmanaged/Windows deployments.
func (u *Updater) RestartCapability(activeSessions int) protocol.AgentRestartCapability {
	if activeSessions < 0 {
		activeSessions = 0
	}
	now := u.now()
	cooldownRem := u.restartCooldownRemainingSec(now)

	if blocked, reason := u.checkSandbox(); blocked {
		return protocol.AgentRestartCapability{
			Capable:              false,
			Strategy:             "unsupported",
			UnavailableReason:    reason,
			ActiveSessionCount:   activeSessions,
			CooldownRemainingSec: cooldownRem,
		}
	}
	if u.opts.Role != RoleHub && u.opts.Role != RoleAgent {
		return protocol.AgentRestartCapability{
			Capable:              false,
			Strategy:             "unsupported",
			UnavailableReason:    fmt.Sprintf("unsupported updater role %q", u.opts.Role),
			ActiveSessionCount:   activeSessions,
			CooldownRemainingSec: cooldownRem,
		}
	}
	if err := validateServiceIdentifiers(u.serviceLabel, u.serviceName); err != nil {
		return protocol.AgentRestartCapability{
			Capable:              false,
			Strategy:             "unsupported",
			UnavailableReason:    err.Error(),
			ActiveSessionCount:   activeSessions,
			CooldownRemainingSec: cooldownRem,
		}
	}
	if u.opts.HealthURL != "" {
		if err := validateHealthURL(u.opts.HealthURL); err != nil {
			return protocol.AgentRestartCapability{
				Capable:              false,
				Strategy:             "unsupported",
				UnavailableReason:    err.Error(),
				ActiveSessionCount:   activeSessions,
				CooldownRemainingSec: cooldownRem,
			}
		}
	}

	strategy := serviceStrategyForOS(targetOS())
	if !u.opts.SkipServiceCheck {
		if targetOS() == "windows" {
			return protocol.AgentRestartCapability{
				Capable:              false,
				Strategy:             "unsupported",
				UnavailableReason:    "service restart on Windows is managed by Hydra Desktop",
				ActiveSessionCount:   activeSessions,
				CooldownRemainingSec: cooldownRem,
			}
		}
		if _, _, ok, reason := u.ResolveInstalledService(); !ok {
			return protocol.AgentRestartCapability{
				Capable:              false,
				Strategy:             "unsupported",
				UnavailableReason:    reason,
				ActiveSessionCount:   activeSessions,
				CooldownRemainingSec: cooldownRem,
			}
		}
	} else if strategy == "unsupported" && u.opts.RestartFn != nil {
		strategy = "launchd"
	}

	if strategy == "unsupported" {
		return protocol.AgentRestartCapability{
			Capable:              false,
			Strategy:             "unsupported",
			UnavailableReason:    fmt.Sprintf("service restart is only supported on macOS (launchd) and Linux (systemd), got %s", runtime.GOOS),
			ActiveSessionCount:   activeSessions,
			CooldownRemainingSec: cooldownRem,
		}
	}

	return protocol.AgentRestartCapability{
		Capable:              true,
		Strategy:             strategy,
		ActiveSessionCount:   activeSessions,
		CooldownRemainingSec: cooldownRem,
	}
}

// ScheduleServiceRestart schedules a detached OS-managed service restart after a
// short delay so the RPC response can be returned first. It enforces the 5-layer
// safety gate: sandbox block, installed OS service check, self-update mutual
// exclusion, 15s cooldown lock, and PreserveDetachedChildren + 0600 config rollback.
func (u *Updater) ScheduleServiceRestart(ctx context.Context, params ServiceRestartParams) (*ServiceRestartResult, error) {
	if blocked, reason := u.checkSandbox(); blocked {
		return nil, fmt.Errorf("%w: %s", ErrNotSupported, reason)
	}
	if u.opts.Role != RoleHub && u.opts.Role != RoleAgent {
		return nil, fmt.Errorf("%w: unsupported updater role %q", ErrNotSupported, u.opts.Role)
	}
	if err := validateServiceIdentifiers(u.serviceLabel, u.serviceName); err != nil {
		return nil, fmt.Errorf("%w: %s", ErrNotSupported, err.Error())
	}
	if u.opts.HealthURL != "" {
		if err := validateHealthURL(u.opts.HealthURL); err != nil {
			return nil, fmt.Errorf("%w: %s", ErrNotSupported, err.Error())
		}
	}

	cfgPath := strings.TrimSpace(params.ConfigPath)
	cfgBackupPath := strings.TrimSpace(params.ConfigBackupPath)
	if strings.ContainsAny(cfgPath, "\r\n\x00") || strings.ContainsAny(cfgBackupPath, "\r\n\x00") {
		return nil, fmt.Errorf("invalid config path: contains control characters")
	}

	strategy := serviceStrategyForOS(targetOS())
	effLabel := u.serviceLabel
	effService := u.serviceName
	if !u.opts.SkipServiceCheck {
		if targetOS() == "windows" {
			return nil, fmt.Errorf("%w: service restart on Windows is managed by Hydra Desktop", ErrNotSupported)
		}
		var ok bool
		var reason string
		effLabel, effService, ok, reason = u.ResolveInstalledService()
		if !ok {
			return nil, fmt.Errorf("%w: %s", ErrNotSupported, reason)
		}
	} else if strategy == "unsupported" && u.opts.RestartFn != nil {
		strategy = "launchd"
	}
	if strategy == "unsupported" {
		return nil, fmt.Errorf("%w: service restart is only supported on macOS (launchd) and Linux (systemd), got %s", ErrNotSupported, runtime.GOOS)
	}

	delay := params.Delay
	if delay <= 0 {
		delay = u.restartDelay
	}
	if delay <= 0 {
		delay = DefaultRestartDelay
	}

	u.restartMu.Lock()
	now := u.now()
	if u.inFlight.Load() {
		u.restartMu.Unlock()
		return nil, ErrInProgress
	}
	if updUntil := u.updateRestartPendingUntil.Load(); updUntil > 0 && now.UnixNano() < updUntil {
		u.restartMu.Unlock()
		return nil, ErrInProgress
	}
	if coolUntil := u.serviceRestartCooldownUntil.Load(); coolUntil > 0 && now.UnixNano() < coolUntil {
		rem := delaySeconds(time.Unix(0, coolUntil).Sub(now))
		u.restartMu.Unlock()
		return nil, fmt.Errorf("%w: retry in %ds", ErrRestartCooldown, rem)
	}
	prevCool := u.serviceRestartCooldownUntil.Load()
	prevPending := u.restartPendingUntil.Load()
	nextCool := now.Add(ServiceRestartCooldown).UnixNano()
	u.serviceRestartCooldownUntil.Store(nextCool)
	if nextCool > prevPending {
		u.restartPendingUntil.Store(nextCool)
	}
	u.restartMu.Unlock()

	plan := RestartPlan{
		Role:                     u.opts.Role,
		BinaryPath:               u.binaryPath,
		ConfigPath:               cfgPath,
		ConfigBackupPath:         cfgBackupPath,
		ServiceLabel:             effLabel,
		ServiceName:              effService,
		SystemdSystem:            u.opts.SystemdSystem,
		PreserveDetachedChildren: u.opts.Role == RoleAgent,
		HealthURL:                strings.TrimSpace(u.opts.HealthURL),
		Delay:                    delay,
		LogPath:                  u.logPath,
	}

	restartFn := u.opts.RestartFn
	if restartFn == nil {
		restartFn = scheduleDetachedRestart
	}
	if err := restartFn(ctx, plan); err != nil {
		u.restartMu.Lock()
		u.serviceRestartCooldownUntil.Store(prevCool)
		u.restartPendingUntil.Store(prevPending)
		u.restartMu.Unlock()
		return nil, fmt.Errorf("schedule detached service restart: %w", err)
	}

	return &ServiceRestartResult{
		Status:   "restarting",
		Strategy: strategy,
		DelaySec: delaySeconds(delay),
	}, nil
}

func (u *Updater) installScriptHint() string {
	if u.opts.Role == RoleHub {
		return "scripts/install-hub-service.sh"
	}
	return "scripts/install-agent-service.sh"
}

func isValidRepo(repo string) bool {
	if !repoPattern.MatchString(repo) {
		return false
	}
	if strings.Contains(repo, "..") {
		return false
	}
	return true
}

func validateServiceIdentifiers(label, serviceName string) error {
	if !serviceLabelPattern.MatchString(label) {
		return fmt.Errorf("invalid service_label %q", label)
	}
	if !serviceNamePattern.MatchString(serviceName) {
		return fmt.Errorf("invalid service_name %q", serviceName)
	}
	return nil
}

func validateHealthURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if strings.ContainsAny(trimmed, "\r\n\x00") {
		return fmt.Errorf("invalid health_url: contains control characters")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("invalid health_url: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return fmt.Errorf("invalid health_url scheme %q", parsed.Scheme)
	}
	host := normalizeHost(parsed.Hostname())
	if host == "" {
		return fmt.Errorf("invalid health_url: missing host")
	}
	if host != "localhost" {
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Unmap().IsLoopback() {
			return fmt.Errorf("health_url host %q must be loopback", host)
		}
	}
	return nil
}

func isGoRunTempBinary(binPath string) bool {
	clean := filepath.ToSlash(filepath.Clean(binPath))
	for _, seg := range strings.Split(clean, "/") {
		if strings.HasPrefix(seg, "go-build") {
			return true
		}
	}
	return false
}

func checkDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".hydra-write-check-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

func parseSHA256Hex(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) != 64 {
		return nil, fmt.Errorf("expected 64 hex characters, got %d", len(trimmed))
	}
	decoded, err := hex.DecodeString(trimmed)
	if err != nil || len(decoded) != sha256.Size {
		return nil, fmt.Errorf("sha256 must be valid hex")
	}
	return decoded, nil
}

func extractSingleEntry(r io.Reader, dstPath string, maxBytes int64) error {
	// Ensure no stale file or symlink occupies dstPath before O_EXCL creation.
	_ = os.Remove(dstPath)

	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = out.Close()
			_ = os.Remove(dstPath)
		}
	}()

	written, err := io.Copy(out, io.LimitReader(r, maxBytes+1))
	if err != nil {
		return err
	}
	if written == 0 {
		return fmt.Errorf("extracted binary is empty")
	}
	if written > maxBytes {
		return fmt.Errorf("extracted binary exceeds maximum size (%d bytes)", maxBytes)
	}
	if err := out.Chmod(0o755); err != nil {
		return err
	}
	if err := out.Sync(); err != nil {
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (u *Updater) runSmokeTest(ctx context.Context, binPath string, args ...string) error {
	timeout := u.smokeTestTimeout
	if timeout <= 0 {
		timeout = SmokeTestTimeout
	}
	smokeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(smokeCtx, binPath, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 512 {
			msg = msg[:512] + "..."
		}
		if msg != "" {
			return fmt.Errorf("%w: %s", err, msg)
		}
		return err
	}
	return nil
}

func copyFileAtomic(srcPath, dstPath string, perm os.FileMode) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	dir := filepath.Dir(dstPath)
	tmp, err := os.CreateTemp(dir, ".hydra-bak-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(tmp, src); err != nil {
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// targetOS returns runtime.GOOS (exists as a small helper for readability in service checks).
func targetOS() string {
	return runtime.GOOS
}
