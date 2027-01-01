package guard

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	MaxClockSkew    = 60 * time.Second
	NonceTTL        = 2 * time.Minute
	MaxNonceEntries = 10000
)

var (
	effortPattern       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	controllerIDPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
)

type Guard struct {
	mu                 sync.Mutex
	modeOpMu           sync.Mutex
	auditMu            sync.Mutex
	machineID          string
	ownerPub           ed25519.PublicKey
	trustedControllers map[string]ed25519.PublicKey
	mode               string
	onModeChange       func(mode string) error
	afterModeChange    func(mode string)
	enabledCLIs        map[string]bool
	cliPolicies        map[string]config.CLIPolicy
	fsPolicy           *fspolicy.Policy
	homeDir            string
	worktreeDir        string
	nonces             map[string]int64
	maxNonces          int
	auditPath          string
}

func New(cfg *config.Config, auditPath string) (*Guard, error) {
	if cfg == nil {
		return nil, fmt.Errorf("config must not be nil")
	}
	machineID := strings.TrimSpace(cfg.MachineID)
	if machineID == "" {
		return nil, fmt.Errorf("machine_id is required")
	}
	var pub ed25519.PublicKey
	trimmedOwnerPub := strings.TrimSpace(cfg.OwnerPubKey)
	if trimmedOwnerPub == "" {
		if !cfg.PeerEnabled || strings.TrimSpace(cfg.HubURL) != "" {
			return nil, fmt.Errorf("decode owner pubkey: owner_pubkey is required")
		}
	} else {
		var err error
		pub, err = crypto.DecodePublicKey(trimmedOwnerPub)
		if err != nil {
			return nil, fmt.Errorf("decode owner pubkey: %w", err)
		}
	}
	mode := cfg.Mode
	if mode == "" {
		mode = config.ModeControl
	} else if mode != config.ModeControl && mode != config.ModeReadOnly {
		return nil, fmt.Errorf("invalid mode %q", cfg.Mode)
	}

	clis := make(map[string]bool, len(cfg.EnabledCLIs))
	for _, c := range cfg.EnabledCLIs {
		c = strings.TrimSpace(c)
		if c != "" {
			clis[c] = true
		}
	}

	policies := make(map[string]config.CLIPolicy, len(cfg.CLIPolicies))
	for k, v := range cfg.CLIPolicies {
		k = strings.TrimSpace(k)
		if k != "" {
			policies[k] = v
		}
	}

	homeDir, _ := os.UserHomeDir()
	var worktreeDir string
	if strings.TrimSpace(auditPath) != "" {
		worktreeDir = filepath.Join(filepath.Dir(auditPath), "worktrees")
	} else {
		worktreeDir = filepath.Join(config.DefaultConfigDir(), "worktrees")
	}
	policy := fspolicy.New(fspolicy.Options{
		AllowedRoots:    cfg.AllowedRoots,
		SecretDenyGlobs: cfg.SecretDenyGlobs,
		HomeDir:         homeDir,
		WorktreeDir:     worktreeDir,
	})

	return &Guard{
		machineID:          machineID,
		ownerPub:           pub,
		trustedControllers: make(map[string]ed25519.PublicKey),
		mode:               mode,
		enabledCLIs:        clis,
		cliPolicies:        policies,
		fsPolicy:           policy,
		homeDir:            homeDir,
		worktreeDir:        worktreeDir,
		nonces:             make(map[string]int64),
		maxNonces:          MaxNonceEntries,
		auditPath:          auditPath,
	}, nil
}

// SetTrustedControllers atomically replaces the dynamic set of P2P trusted
// controller public keys authorized to sign control-plane writes.
func (g *Guard) SetTrustedControllers(controllers map[string]ed25519.PublicKey) {
	if g == nil {
		return
	}
	next := make(map[string]ed25519.PublicKey, len(controllers))
	for rawID, pub := range controllers {
		id := strings.TrimSpace(rawID)
		if !controllerIDPattern.MatchString(id) || len(pub) != ed25519.PublicKeySize {
			continue
		}
		cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
		copy(cp, pub)
		next[id] = cp
	}
	g.mu.Lock()
	g.trustedControllers = next
	g.mu.Unlock()
}

// AddTrustedController adds or updates a single trusted controller public key.
func (g *Guard) AddTrustedController(controllerID string, pub ed25519.PublicKey) error {
	if g == nil {
		return fmt.Errorf("guard is nil")
	}
	id := strings.TrimSpace(controllerID)
	if !controllerIDPattern.MatchString(id) {
		return fmt.Errorf("invalid controller_id %q", controllerID)
	}
	if len(pub) != ed25519.PublicKeySize {
		return fmt.Errorf("invalid ed25519 public key length: %d", len(pub))
	}
	cp := make(ed25519.PublicKey, ed25519.PublicKeySize)
	copy(cp, pub)
	g.mu.Lock()
	if g.trustedControllers == nil {
		g.trustedControllers = make(map[string]ed25519.PublicKey)
	}
	g.trustedControllers[id] = cp
	g.mu.Unlock()
	return nil
}

// RemoveTrustedController immediately revokes a trusted controller so all
// subsequent signed write requests from it are rejected.
func (g *Guard) RemoveTrustedController(controllerID string) {
	if g == nil {
		return
	}
	id := strings.TrimSpace(controllerID)
	if id == "" {
		return
	}
	g.mu.Lock()
	delete(g.trustedControllers, id)
	g.mu.Unlock()
}

func (g *Guard) Mode() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.mode
}

// SetOnModeChange registers an optional persistence callback invoked by SetMode
// while updating the guard's mode so kill-switch changes persist across restarts.
func (g *Guard) SetOnModeChange(fn func(mode string) error) {
	g.mu.Lock()
	g.onModeChange = fn
	g.mu.Unlock()
}

// SetAfterModeChange registers an optional post-commit callback invoked
// synchronously by SetMode AFTER g.mode is updated and g.mu is released.
// Concurrent SetMode calls are serialized so post-commit notifications always
// execute in the exact order mode transitions were committed.
func (g *Guard) SetAfterModeChange(fn func(mode string)) {
	g.mu.Lock()
	g.afterModeChange = fn
	g.mu.Unlock()
}

func (g *Guard) SetMode(mode string) error {
	if mode != config.ModeControl && mode != config.ModeReadOnly {
		return fmt.Errorf("invalid mode %q", mode)
	}
	g.modeOpMu.Lock()
	defer g.modeOpMu.Unlock()

	g.mu.Lock()
	onChange := g.onModeChange
	g.mu.Unlock()

	// Invoke persistence callback WITHOUT holding g.mu (g.modeOpMu already
	// serializes all SetMode calls). This maintains a strict acyclic lock order
	// (modeOpMu -> cfgMgr.mu -> g.mu) and avoids blocking VerifyWrite during I/O.
	if onChange != nil {
		if err := onChange(mode); err != nil {
			g.RecordAudit("set_machine_mode", "failed", "mode="+mode)
			return fmt.Errorf("persist mode %q: %w", mode, err)
		}
	}

	g.mu.Lock()
	g.mode = mode
	afterFn := g.afterModeChange
	g.mu.Unlock()

	g.RecordAudit("set_machine_mode", "ok", "mode="+mode)
	if afterFn != nil {
		afterFn(mode)
	}
	return nil
}

// ApplyConfig atomically hot-reloads enabled_clis, cli_policies, and fsPolicy
// (allowed_roots + secret_deny_globs) without disturbing active sessions or nonce state.
func (g *Guard) ApplyConfig(next *config.Config) {
	if g == nil || next == nil {
		return
	}
	clis := make(map[string]bool, len(next.EnabledCLIs))
	for _, c := range next.EnabledCLIs {
		c = strings.TrimSpace(c)
		if c != "" {
			clis[c] = true
		}
	}
	policies := make(map[string]config.CLIPolicy, len(next.CLIPolicies))
	for k, v := range next.CLIPolicies {
		k = strings.TrimSpace(k)
		if k != "" {
			cp := v
			if v.AllowedModels != nil {
				cp.AllowedModels = append([]string(nil), v.AllowedModels...)
			}
			policies[k] = cp
		}
	}
	policy := fspolicy.New(fspolicy.Options{
		AllowedRoots:    next.AllowedRoots,
		SecretDenyGlobs: next.SecretDenyGlobs,
		HomeDir:         g.homeDir,
		WorktreeDir:     g.worktreeDir,
	})

	g.mu.Lock()
	g.enabledCLIs = clis
	g.cliPolicies = policies
	g.fsPolicy = policy
	g.mu.Unlock()
}

// FSPolicy returns the unified filesystem policy constructed for this Guard.
func (g *Guard) FSPolicy() *fspolicy.Policy {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	p := g.fsPolicy
	g.mu.Unlock()
	return p
}

// AllowedRoots returns a defensive copy of the resolved workspace allowlist roots.
func (g *Guard) AllowedRoots() []string {
	p := g.FSPolicy()
	if p == nil {
		return nil
	}
	return p.AllowedRoots()
}

// AllowFullAccess reports whether the configured CLI policy explicitly permits
// full-access permission mode for agentType.
func (g *Guard) AllowFullAccess(agentType string) bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	p, ok := g.cliPolicies[agentType]
	g.mu.Unlock()
	return ok && p.AllowFullAccess
}

// EnabledCLIs returns a sorted defensive copy of the CLIs currently allowlisted by Guard.
func (g *Guard) EnabledCLIs() []string {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	out := make([]string, 0, len(g.enabledCLIs))
	for cli, ok := range g.enabledCLIs {
		if ok {
			out = append(out, cli)
		}
	}
	g.mu.Unlock()
	sort.Strings(out)
	return out
}

// CLIPolicy returns a defensive copy of the configured CLIPolicy for agentType.
func (g *Guard) CLIPolicy(agentType string) (config.CLIPolicy, bool) {
	if g == nil {
		return config.CLIPolicy{}, false
	}
	g.mu.Lock()
	p, ok := g.cliPolicies[agentType]
	if ok && len(p.AllowedModels) > 0 {
		p.AllowedModels = append([]string(nil), p.AllowedModels...)
	}
	g.mu.Unlock()
	return p, ok
}

// ValidateModel verifies that model (when non-empty) satisfies the CLI's
// optional allowed_models allowlist in local config.yaml.
func (g *Guard) ValidateModel(agentType, model string) *protocol.RPCError {
	model = strings.TrimSpace(model)
	if model == "" {
		return nil
	}
	if strings.ContainsAny(model, "\x00\r\n") || len(model) > 256 {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid model identifier"}
	}
	g.mu.Lock()
	p, ok := g.cliPolicies[agentType]
	var allowedModels []string
	if ok && len(p.AllowedModels) > 0 {
		allowedModels = append([]string(nil), p.AllowedModels...)
	}
	g.mu.Unlock()
	if !ok || len(allowedModels) == 0 {
		return nil
	}
	for _, allowed := range allowedModels {
		if strings.TrimSpace(allowed) == model {
			return nil
		}
	}
	return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "model not in local allowed_models policy: " + model}
}

// ValidateEffort verifies that effort (when non-empty) is a safe, bounded
// identifier matching ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ (max 64 bytes, no
// control characters, whitespace, quotes, or path/shell metacharacters).
// It intentionally avoids a hardcoded enum so CLI-specific levels such as
// none, minimal, max, ultra, or auto remain valid.
func ValidateEffort(effort string) *protocol.RPCError {
	if effort == "" {
		return nil
	}
	if len(effort) > 64 || !effortPattern.MatchString(effort) {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid effort identifier"}
	}
	return nil
}

// ValidateEffort delegates to the package-level ValidateEffort guard check.
func (g *Guard) ValidateEffort(effort string) *protocol.RPCError {
	return ValidateEffort(effort)
}

// PromptConfig carries optional per-session / per-prompt runtime overrides
// validated against local CLI policy rules.
type PromptConfig struct {
	PermissionMode *string
	Model          *string
	Effort         *string
	AgentMode      *string
}

// ValidatePromptConfig validates optional permission_mode, model, effort, and
// agent_mode overrides against a single CLI's local policy.
func ValidatePromptConfig(agentType string, policy config.CLIPolicy, cfg PromptConfig) *protocol.RPCError {
	effectivePM := ""
	if cfg.PermissionMode != nil {
		pm := strings.ToLower(strings.TrimSpace(*cfg.PermissionMode))
		if pm != "" && !protocol.IsValidPermissionMode(pm) {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid permission_mode: " + pm}
		}
		if pm == protocol.PermissionModeFullAccess && !policy.AllowFullAccess {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "full-access permission mode is disabled by local machine policy"}
		}
		effectivePM = pm
	}
	if cfg.Model != nil {
		model := strings.TrimSpace(*cfg.Model)
		if model != "" {
			if strings.ContainsAny(model, "\x00\r\n") || len(model) > 256 {
				return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid model identifier"}
			}
			if len(policy.AllowedModels) > 0 {
				allowed := false
				for _, am := range policy.AllowedModels {
					if strings.TrimSpace(am) == model {
						allowed = true
						break
					}
				}
				if !allowed {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "model not in local allowed_models policy: " + model}
				}
			}
		}
	}
	if cfg.Effort != nil {
		if rpcErr := ValidateEffort(*cfg.Effort); rpcErr != nil {
			return rpcErr
		}
	}
	if cfg.AgentMode != nil {
		mode := strings.TrimSpace(*cfg.AgentMode)
		if mode != "" {
			if strings.ContainsAny(mode, "\x00\r\n") || len(mode) > 128 {
				return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid agent_mode identifier"}
			}
			if effectivePM == protocol.PermissionModeReadOnly && clidesc.IsPrivilegedAgentMode(agentType, mode) {
				return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "privileged agent_mode is not allowed with read-only permission_mode"}
			}
			if clidesc.IsPrivilegedAgentMode(agentType, mode) && !policy.AllowFullAccess {
				return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "auto-approval agent_mode is disabled by local machine policy"}
			}
		}
	}
	return nil
}

// ValidatePromptPolicyFromConfig validates machine read-only mode, CLI allowlist,
// and per-CLI prompt overrides directly against a config snapshot when no Guard
// instance is attached (e.g. unit tests).
func ValidatePromptPolicyFromConfig(cfg *config.Config, agentType string, promptCfg PromptConfig) *protocol.RPCError {
	var policy config.CLIPolicy
	if cfg != nil {
		if cfg.Mode == config.ModeReadOnly {
			return &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
		}
		if agentType != "" {
			enabled := false
			for _, c := range cfg.EnabledCLIs {
				if strings.TrimSpace(c) == agentType {
					enabled = true
					break
				}
			}
			if !enabled {
				return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cli not in allowlist: " + agentType}
			}
		}
		policy = cfg.CLIPolicies[agentType]
	}
	return ValidatePromptConfig(agentType, policy, promptCfg)
}

// ValidatePromptPolicy re-verifies machine read-only mode, CLI/path allowlists,
// and per-CLI prompt configuration overrides against the Guard's active config.
func (g *Guard) ValidatePromptPolicy(agentType, projectPath string, promptCfg PromptConfig) *protocol.RPCError {
	if g.Mode() == config.ModeReadOnly {
		return &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
	}
	if rpcErr := g.ValidateCLIAndPath(agentType, projectPath); rpcErr != nil {
		return rpcErr
	}
	g.mu.Lock()
	p := g.cliPolicies[agentType]
	if len(p.AllowedModels) > 0 {
		p.AllowedModels = append([]string(nil), p.AllowedModels...)
	}
	g.mu.Unlock()
	return ValidatePromptConfig(agentType, p, promptCfg)
}

// ValidateAgentMode verifies that agentMode (when non-empty) is well-formed and does not
// bypass allow_full_access=false by selecting a privileged/auto-approval CLI mode.
func (g *Guard) ValidateAgentMode(agentType, mode string) *protocol.RPCError {
	mode = strings.TrimSpace(mode)
	if mode == "" {
		return nil
	}
	if strings.ContainsAny(mode, "\x00\r\n") || len(mode) > 128 {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid agent_mode identifier"}
	}
	if clidesc.IsPrivilegedAgentMode(agentType, mode) && !g.AllowFullAccess(agentType) {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "auto-approval agent_mode is disabled by local machine policy"}
	}
	return nil
}

type controllerPubEntry struct {
	id  string
	pub ed25519.PublicKey
}

func (g *Guard) verifyAuthorizedSigner(canon []byte, sigB64 string) (controllerID string, matchedPub ed25519.PublicKey, isOwner bool, ok bool) {
	g.mu.Lock()
	ownerPub := g.ownerPub
	var entries []controllerPubEntry
	if len(g.trustedControllers) > 0 {
		entries = make([]controllerPubEntry, 0, len(g.trustedControllers))
		for id, pub := range g.trustedControllers {
			entries = append(entries, controllerPubEntry{id: id, pub: pub})
		}
	}
	g.mu.Unlock()

	if len(ownerPub) == ed25519.PublicKeySize && crypto.VerifyBytes(ownerPub, canon, sigB64) {
		return "", ownerPub, true, true
	}
	if len(entries) > 1 {
		sort.Slice(entries, func(i, j int) bool { return entries[i].id < entries[j].id })
	}
	for _, entry := range entries {
		if crypto.VerifyBytes(entry.pub, canon, sigB64) {
			return entry.id, entry.pub, false, true
		}
	}
	return "", nil, false, false
}

func (g *Guard) VerifyWrite(env protocol.SignedWriteEnvelope, now time.Time) *protocol.RPCError {
	if env.MachineID != g.machineID {
		g.RecordAudit(env.Action, "rejected", "machine_id_mismatch")
		return &protocol.RPCError{Code: protocol.ErrInvalidSignature, Message: "machine_id mismatch"}
	}
	skew := now.Sub(time.Unix(env.IssuedAt, 0))
	if skew < -MaxClockSkew || skew > MaxClockSkew {
		g.RecordAudit(env.Action, "rejected", "clock_skew")
		return &protocol.RPCError{Code: protocol.ErrClockSkew, Message: "signed command timestamp outside 60s window"}
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		g.RecordAudit(env.Action, "rejected", "canonical_error")
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}
	controllerID, matchedPub, isOwner, verified := g.verifyAuthorizedSigner(canon, env.OwnerSig)
	if !verified {
		g.RecordAudit(env.Action, "rejected", "invalid_signature")
		return &protocol.RPCError{Code: protocol.ErrInvalidSignature, Message: "owner signature verification failed"}
	}

	nowUnix := now.Unix()
	g.mu.Lock()
	// Re-check dynamic controller membership under g.mu to eliminate any TOCTOU
	// window between RemoveTrustedController and signature verification.
	if !isOwner {
		curPub, stillTrusted := g.trustedControllers[controllerID]
		if !stillTrusted || !bytes.Equal(curPub, matchedPub) {
			g.mu.Unlock()
			g.RecordAudit(env.Action, "rejected", "controller_revoked")
			return &protocol.RPCError{Code: protocol.ErrInvalidSignature, Message: "controller authorization revoked"}
		}
	}
	for k, expUnix := range g.nonces {
		if nowUnix > expUnix {
			delete(g.nonces, k)
		}
	}
	if _, replayed := g.nonces[env.Nonce]; replayed {
		g.mu.Unlock()
		g.RecordAudit(env.Action, "rejected", "replay_nonce")
		return &protocol.RPCError{Code: protocol.ErrReplayNonce, Message: "replayed command nonce"}
	}
	if len(g.nonces) >= g.maxNonces {
		g.mu.Unlock()
		g.RecordAudit(env.Action, "rejected", "nonce_cache_full")
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "replay protection cache saturated"}
	}
	expUnix := nowUnix + int64(NonceTTL.Seconds())
	if issuedExp := env.IssuedAt + int64(MaxClockSkew.Seconds()) + 5; issuedExp > expUnix {
		expUnix = issuedExp
	}
	g.nonces[env.Nonce] = expUnix
	curMode := g.mode
	g.mu.Unlock()

	if curMode == config.ModeReadOnly && env.Action != protocol.ActionSetMachineMode {
		g.RecordAudit(env.Action, "rejected", "machine_readonly")
		return &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
	}
	// Keep audit detail strictly redacted by default (especially for sensitive
	// write actions such as submit_cli_login_code — never log raw payloads or codes).
	detail := "req_id=" + env.ReqID
	auditController := "owner"
	if !isOwner {
		detail = fmt.Sprintf("req_id=%s controller=%s", env.ReqID, controllerID)
		auditController = controllerID
	}
	if env.Action == protocol.ActionSelfUpdate {
		var req protocol.SelfUpdateRequest
		if err := json.Unmarshal(env.Payload, &req); err == nil {
			prefix := "req_id=" + env.ReqID
			if !isOwner {
				prefix = fmt.Sprintf("req_id=%s controller=%s", env.ReqID, controllerID)
			}
			detail = fmt.Sprintf("%s channel=%s version=%s commit=%s sha256=%s",
				prefix,
				strings.TrimSpace(req.Channel),
				strings.TrimSpace(req.Version),
				strings.TrimSpace(req.Commit),
				strings.TrimSpace(req.SHA256),
			)
		}
	}
	g.recordAuditWithController(env.Action, "accepted", detail, auditController)
	return nil
}

func (g *Guard) ValidateCLIAndPath(agentType, projectPath string) *protocol.RPCError {
	g.mu.Lock()
	enabled := agentType == "" || g.enabledCLIs[agentType]
	p := g.fsPolicy
	g.mu.Unlock()
	if !enabled {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "cli not in allowlist: " + agentType}
	}
	if projectPath == "" {
		return nil
	}
	if p == nil || !p.IsPathAllowed(projectPath) {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "project path outside allowed_roots"}
	}
	return nil
}

func (g *Guard) IsPathAllowed(target string) bool {
	p := g.FSPolicy()
	if p == nil {
		return false
	}
	return p.IsPathAllowed(target)
}

func (g *Guard) RecordAudit(action, status, detail string) {
	g.recordAuditWithController(action, status, detail, "")
}

func (g *Guard) recordAuditWithController(action, status, detail, controller string) {
	if g.auditPath == "" {
		return
	}
	entry := map[string]any{
		"ts":     time.Now().Unix(),
		"action": action,
		"status": status,
		"detail": detail,
	}
	if controller != "" {
		entry["controller"] = controller
	}
	b, err := json.Marshal(entry)
	if err != nil {
		return
	}
	line := append(b, '\n')

	g.auditMu.Lock()
	defer g.auditMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(g.auditPath), 0o700); err != nil {
		return
	}
	f, err := os.OpenFile(g.auditPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(line)
}
