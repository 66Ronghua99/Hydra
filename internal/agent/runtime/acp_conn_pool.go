package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (d *ACPDriver) acquireConn(ctx context.Context, policy config.CLIPolicy) (*jsonrpcConn, func(), error) {
	return d.acquireConnForDir(ctx, policy, "", false)
}

func normalizeAppDataDirKey(appDataDir string) (string, error) {
	trimmed := strings.TrimSpace(appDataDir)
	if trimmed == "" {
		return "", nil
	}
	clean := filepath.Clean(trimmed)
	if !filepath.IsAbs(clean) {
		return "", fmt.Errorf("app_data_dir must be absolute: %q", appDataDir)
	}
	info, err := os.Lstat(clean)
	if err != nil {
		return "", fmt.Errorf("app_data_dir unavailable: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", fmt.Errorf("app_data_dir must be a real directory: %q", clean)
	}
	return clean, nil
}

func (d *ACPDriver) buildACPArgsForDir(appDataDir string) ([]string, error) {
	args := append([]string(nil), d.opts.ACPArgs...)
	if appDataDir == "" {
		return args, nil
	}
	if d.opts.AgentType != "agy" {
		return nil, fmt.Errorf("%s acp does not support isolated app_data_dir", d.opts.AgentType)
	}
	geminiDir := strings.TrimSpace(d.opts.GeminiDir)
	if geminiDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return nil, fmt.Errorf("resolve home directory for agy app_data_dir: %w", err)
		}
		geminiDir = filepath.Join(home, ".gemini")
	}
	rel, err := filepath.Rel(filepath.Clean(geminiDir), filepath.Clean(appDataDir))
	if err != nil || strings.TrimSpace(rel) == "" || rel == "." || rel == ".." ||
		strings.HasPrefix(rel, ".."+string(filepath.Separator)) ||
		strings.HasPrefix(rel, "-") || filepath.IsAbs(rel) || strings.ContainsRune(rel, 0) {
		return nil, fmt.Errorf("compute relative agy --app-data-dir for %q: %v", appDataDir, err)
	}
	return append(args, "--app-data-dir", rel), nil
}

func (d *ACPDriver) makeReleaseConnFn(entry *acpConnEntry) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			d.mu.Lock()
			if entry.inUse > 0 {
				entry.inUse--
			}
			entry.lastUsedAt = time.Now()
			d.mu.Unlock()
		})
	}
}

func (d *ACPDriver) acquireConnForDir(ctx context.Context, policy config.CLIPolicy, appDataDir string, useBotBroker bool) (*jsonrpcConn, func(), error) {
	dirKey, err := normalizeAppDataDirKey(appDataDir)
	if err != nil {
		return nil, nil, err
	}
	connKey := acpConnKey{dirKey: dirKey, botBroker: useBotBroker}
	bin := d.resolveBinary(policy)
	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return nil, nil, fmt.Errorf("acp driver detached")
	}
	if d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil, nil, d.baseCtx.Err()
	}
	if entry := d.conns[connKey]; entry != nil && entry.conn != nil {
		select {
		case <-entry.conn.Done():
			delete(d.conns, connKey)
		default:
			entry.inUse++
			entry.lastUsedAt = time.Now()
			c := entry.conn
			d.mu.Unlock()
			return c, d.makeReleaseConnFn(entry), nil
		}
	}
	d.mu.Unlock()

	d.connStartMu.Lock()
	defer d.connStartMu.Unlock()

	d.mu.Lock()
	if d.detached {
		d.mu.Unlock()
		return nil, nil, fmt.Errorf("acp driver detached")
	}
	if d.baseCtx.Err() != nil {
		d.mu.Unlock()
		return nil, nil, d.baseCtx.Err()
	}
	if entry := d.conns[connKey]; entry != nil && entry.conn != nil {
		select {
		case <-entry.conn.Done():
			delete(d.conns, connKey)
		default:
			entry.inUse++
			entry.lastUsedAt = time.Now()
			c := entry.conn
			d.mu.Unlock()
			return c, d.makeReleaseConnFn(entry), nil
		}
	}
	var ensureFn func(ctx context.Context) (*broker.Client, error)
	var registerFn func(procID string, conn brokerProcConn)
	var unregisterFn func(procID string, conn brokerProcConn)
	if useBotBroker {
		if d.brokerBotEnsureFn != nil {
			ensureFn = d.brokerBotEnsureFn
			registerFn = d.brokerBotRegisterFn
			unregisterFn = d.brokerBotUnregisterFn
		} else if d.brokerEnsureFn != nil {
			d.mu.Unlock()
			return nil, nil, fmt.Errorf("%s bot runtime broker is not configured", d.opts.AgentType)
		}
	} else {
		ensureFn = d.brokerEnsureFn
		registerFn = d.brokerRegisterFn
		unregisterFn = d.brokerUnregisterFn
	}
	d.mu.Unlock()

	connDirKey := dirKey
	connBotBroker := useBotBroker
	handlers := rpcHandlers{
		OnRequest:      d.handleServerRequest,
		OnNotification: d.handleNotification,
		OnStderrLine:   func(line string) { d.handleStderrLineForDir(connDirKey, connBotBroker, line) },
		OnExit:         d.handleConnExit,
	}

	var conn *jsonrpcConn
	initParams := map[string]any{
		"protocolVersion": 1,
		"clientCapabilities": map[string]any{
			"elicitation": map[string]any{
				"form": map[string]any{},
			},
		},
		"clientInfo": map[string]any{
			"name":    "hydra",
			"version": "0.2.0",
		},
	}
	var initRes json.RawMessage
	if ensureFn != nil {
		client, err := ensureFn(ctx)
		if err != nil {
			return nil, nil, err
		}
		procID := broker.ProcID(d.opts.AgentType, dirKey)
		envOverrides := d.spawnEnv()
		droppedSSH := false
		if d.opts.AgentType == "agy" && !client.HasCapability(broker.CapabilityAgySSHConnectionEnv) {
			envOverrides, droppedSSH = stripEnvOverrideKey(envOverrides, "SSH_CONNECTION")
		}
		snap, err := client.EnsureProc(ctx, broker.EnsureProcRequest{
			ProcID:       procID,
			AgentType:    d.opts.AgentType,
			AppDataDir:   dirKey,
			EnvOverrides: envOverrides,
		})
		if err != nil && !droppedSSH && d.opts.AgentType == "agy" && isLegacyBrokerDisallowedSSHConnectionErr(err) {
			if retryEnv, stripped := stripEnvOverrideKey(envOverrides, "SSH_CONNECTION"); stripped {
				snap, err = client.EnsureProc(ctx, broker.EnsureProcRequest{
					ProcID:       procID,
					AgentType:    d.opts.AgentType,
					AppDataDir:   dirKey,
					EnvOverrides: retryEnv,
				})
			}
		}
		if err != nil {
			return nil, nil, fmt.Errorf("%s broker ensure proc: %w", d.opts.AgentType, err)
		}
		conn = newBrokerJSONRPCConn(d.baseCtx, client, snap.ProcID, snap.StderrTail, snap.NextRPCIDFloor, handlers)
		conn.brokerBot = useBotBroker
		if registerFn != nil {
			registerFn(snap.ProcID, conn)
		}
		if len(bytes.TrimSpace(snap.InitResult)) == 0 {
			initCtx, cancel := context.WithTimeout(ctx, d.opts.InitTimeout)
			defer cancel()
			if err := conn.Call(initCtx, "initialize", initParams, &initRes); err != nil {
				if unregisterFn != nil {
					unregisterFn(snap.ProcID, conn)
				}
				_ = conn.Close(context.Background())
				return nil, nil, fmt.Errorf("%s acp initialize: %w", d.opts.AgentType, err)
			}
			if len(bytes.TrimSpace(initRes)) == 0 {
				initRes = json.RawMessage("{}")
			}
			_ = client.SetInitResult(snap.ProcID, initRes)
		} else {
			initRes = snap.InitResult
		}
	} else {
		args, err := d.buildACPArgsForDir(dirKey)
		if err != nil {
			return nil, nil, err
		}

		conn, err = startJSONRPCProcessForAgent(d.baseCtx, d.opts.AgentType, bin, args, "", d.spawnEnv(), handlers)
		if err != nil {
			return nil, nil, err
		}

		initCtx, cancel := context.WithTimeout(ctx, d.opts.InitTimeout)
		defer cancel()
		if err := conn.Call(initCtx, "initialize", initParams, &initRes); err != nil {
			_ = conn.Close(context.Background())
			return nil, nil, fmt.Errorf("%s acp initialize: %w", d.opts.AgentType, err)
		}
	}
	if conn.isDone() {
		return nil, nil, fmt.Errorf("%s broker connection closed during attach", d.opts.AgentType)
	}
	parsedCaps := parseACPInitPromptCapabilities(initRes)
	supportsFork := parseACPInitSupportsFork(initRes)

	d.mu.Lock()
	if d.detached || d.baseCtx.Err() != nil {
		det := d.detached
		err := d.baseCtx.Err()
		if err == nil {
			err = fmt.Errorf("acp driver detached")
		}
		d.mu.Unlock()
		if unregisterFn != nil && conn.IsBrokerBacked() {
			unregisterFn(conn.BrokerProcID(), conn)
		}
		if det && conn.IsBrokerBacked() {
			conn.Detach()
		} else {
			closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = conn.Close(closeCtx)
			cancel()
		}
		return nil, nil, err
	}
	if d.conns == nil {
		d.conns = make(map[acpConnKey]*acpConnEntry)
	}
	entry := &acpConnEntry{
		conn:       conn,
		appDataDir: dirKey,
		lastUsedAt: time.Now(),
		inUse:      1,
	}
	d.conns[connKey] = entry
	d.connBin = bin
	if parsedCaps != nil || d.promptCaps == nil {
		d.promptCaps = parsedCaps
	}
	if supportsFork {
		d.supportsFork = true
	} else if dirKey == "" && !useBotBroker {
		d.supportsFork = false
	}
	d.mu.Unlock()
	return conn, d.makeReleaseConnFn(entry), nil
}

func parseACPInitSupportsFork(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var res struct {
		AgentCapabilities *struct {
			SessionCapabilities *struct {
				Fork json.RawMessage `json:"fork"`
			} `json:"sessionCapabilities"`
			SessionCapabilitiesSnake *struct {
				Fork json.RawMessage `json:"fork"`
			} `json:"session_capabilities"`
		} `json:"agentCapabilities"`
		AgentCapabilitiesSnake *struct {
			SessionCapabilities *struct {
				Fork json.RawMessage `json:"fork"`
			} `json:"sessionCapabilities"`
			SessionCapabilitiesSnake *struct {
				Fork json.RawMessage `json:"fork"`
			} `json:"session_capabilities"`
		} `json:"agent_capabilities"`
	}
	if json.Unmarshal(raw, &res) != nil {
		return false
	}
	ac := res.AgentCapabilities
	if ac == nil {
		ac = res.AgentCapabilitiesSnake
	}
	if ac == nil {
		return false
	}
	sc := ac.SessionCapabilities
	if sc == nil {
		sc = ac.SessionCapabilitiesSnake
	}
	if sc == nil {
		return false
	}
	trimmed := strings.TrimSpace(string(sc.Fork))
	return trimmed != "" && trimmed != "null" && trimmed != "false"
}

func parseACPInitPromptCapabilities(raw json.RawMessage) *protocol.PromptCapabilities {
	if len(raw) == 0 {
		return nil
	}
	var res struct {
		AgentCapabilities *struct {
			PromptCapabilities *struct {
				Image                bool `json:"image"`
				EmbeddedContext      bool `json:"embeddedContext"`
				EmbeddedContextSnake bool `json:"embedded_context"`
			} `json:"promptCapabilities"`
			PromptCapabilitiesSnake *struct {
				Image                bool `json:"image"`
				EmbeddedContext      bool `json:"embeddedContext"`
				EmbeddedContextSnake bool `json:"embedded_context"`
			} `json:"prompt_capabilities"`
		} `json:"agentCapabilities"`
		AgentCapabilitiesSnake *struct {
			PromptCapabilities *struct {
				Image                bool `json:"image"`
				EmbeddedContext      bool `json:"embeddedContext"`
				EmbeddedContextSnake bool `json:"embedded_context"`
			} `json:"promptCapabilities"`
			PromptCapabilitiesSnake *struct {
				Image                bool `json:"image"`
				EmbeddedContext      bool `json:"embeddedContext"`
				EmbeddedContextSnake bool `json:"embedded_context"`
			} `json:"prompt_capabilities"`
		} `json:"agent_capabilities"`
	}
	if json.Unmarshal(raw, &res) != nil {
		return nil
	}
	ac := res.AgentCapabilities
	if ac == nil {
		ac = res.AgentCapabilitiesSnake
	}
	if ac == nil {
		return nil
	}
	pc := ac.PromptCapabilities
	if pc == nil {
		pc = ac.PromptCapabilitiesSnake
	}
	if pc == nil {
		return &protocol.PromptCapabilities{}
	}
	return &protocol.PromptCapabilities{
		Image:           pc.Image,
		EmbeddedContext: pc.EmbeddedContext || pc.EmbeddedContextSnake,
	}
}

func (d *ACPDriver) promptCapabilitiesCopy() *protocol.PromptCapabilities {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.promptCaps == nil {
		return nil
	}
	cp := *d.promptCaps
	return &cp
}

// CachedImageSupport reports whether the ACP driver's cached initialize handshake
// declared image support. It never spawns a subprocess; unknown capabilities return (false, false).
func (d *ACPDriver) CachedImageSupport() (bool, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.promptCaps == nil {
		return false, false
	}
	return d.promptCaps.Image, true
}

func (d *ACPDriver) countSessionsForConnLocked(target *jsonrpcConn) int {
	if target == nil {
		return 0
	}
	n := 0
	for _, meta := range d.sessions {
		if meta != nil && meta.conn == target {
			n++
		}
	}
	return n
}

func (d *ACPDriver) handleConnExit(exited *jsonrpcConn, err error) {
	d.mu.Lock()
	for k, entry := range d.conns {
		if entry != nil && entry.conn == exited {
			delete(d.conns, k)
			break
		}
	}

	// Always clean up any sessions/pending requests bound to exited, even if d.conns
	// already dropped the entry concurrently (e.g. during CloseSession/EvictIdleProcess).
	var sids []string
	var turnCancels []context.CancelFunc
	exitedSet := make(map[string]struct{})
	for sid, meta := range d.sessions {
		if meta != nil && meta.conn == exited {
			sids = append(sids, sid)
			exitedSet[sid] = struct{}{}
			if meta.turnCancel != nil {
				turnCancels = append(turnCancels, meta.turnCancel)
				meta.turnCancel = nil
			}
			delete(d.sessions, sid)
			delete(d.sessionCommands, sid)
		}
	}
	for id, pr := range d.pending {
		if _, affected := exitedSet[pr.sessionID]; affected {
			close(pr.ch)
			delete(d.pending, id)
		}
	}
	cb := d.cb
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()

	for _, cancel := range turnCancels {
		cancel()
	}

	unregisterBrokerProcConn(exited, humanUnreg, botUnreg)

	if cb.OnProcessExited != nil && len(sids) > 0 {
		cb.OnProcessExited(d.opts.AgentType, sids, err)
	}
}

func (d *ACPDriver) EvictIdleProcess(ctx context.Context, idleTTL time.Duration) {
	type evictedFork struct {
		conn *jsonrpcConn
		sid  string
	}
	var evictedForks []evictedFork
	var toClose []*jsonrpcConn
	now := time.Now()
	d.mu.Lock()
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	for sid, meta := range d.sessions {
		if meta != nil && meta.forkUnowned && !meta.activeTurn && now.Sub(meta.forkedAt) >= idleTTL {
			evictedForks = append(evictedForks, evictedFork{conn: meta.conn, sid: sid})
			delete(d.sessions, sid)
			delete(d.sessionCommands, sid)
		}
	}
	for k, entry := range d.conns {
		if entry == nil || entry.conn == nil {
			delete(d.conns, k)
			continue
		}
		if entry.inUse > 0 || d.countSessionsForConnLocked(entry.conn) > 0 {
			continue
		}
		if now.Sub(entry.lastUsedAt) < idleTTL {
			continue
		}
		toClose = append(toClose, entry.conn)
		delete(d.conns, k)
	}
	d.mu.Unlock()
	for _, ef := range evictedForks {
		if ef.conn != nil && ef.conn.IsBrokerBacked() {
			if bc := ef.conn.BrokerClient(); bc != nil {
				_ = bc.DeleteSession(ef.conn.BrokerProcID(), ef.sid)
			}
		}
	}
	for _, conn := range toClose {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		_ = conn.Close(ctx)
	}
}

func formatACPProcKey(k acpConnKey) string {
	if k.botBroker {
		return "bot:" + k.dirKey
	}
	return "human:" + k.dirKey
}

func parseACPProcKey(procKey string) (acpConnKey, bool) {
	if strings.HasPrefix(procKey, "bot:") {
		return acpConnKey{dirKey: strings.TrimPrefix(procKey, "bot:"), botBroker: true}, true
	}
	if strings.HasPrefix(procKey, "human:") {
		return acpConnKey{dirKey: strings.TrimPrefix(procKey, "human:"), botBroker: false}, true
	}
	return acpConnKey{}, false
}

// ResidentProcesses returns snapshots of all live ACP child processes managed by this driver.
func (d *ACPDriver) ResidentProcesses() []ResidentProcessInfo {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.conns) == 0 {
		return nil
	}
	out := make([]ResidentProcessInfo, 0, len(d.conns))
	for k, entry := range d.conns {
		if entry == nil || entry.conn == nil {
			continue
		}
		select {
		case <-entry.conn.Done():
			continue
		default:
		}
		busy := entry.inUse > 0
		var sids []string
		for sid, meta := range d.sessions {
			if meta == nil || meta.conn != entry.conn {
				continue
			}
			sids = append(sids, sid)
			if meta.activeTurn {
				busy = true
			}
		}
		if !busy {
			for _, pr := range d.pending {
				if pr == nil {
					continue
				}
				if pr.sessionID == "" {
					busy = true
					break
				}
				if meta, ok := d.sessions[pr.sessionID]; ok && meta != nil && meta.conn == entry.conn {
					busy = true
					break
				}
			}
		}
		out = append(out, ResidentProcessInfo{
			ProcKey:    formatACPProcKey(k),
			AgentType:  d.opts.AgentType,
			AppDataDir: k.dirKey,
			BotBroker:  k.botBroker,
			LastUsedAt: entry.lastUsedAt,
			InUse:      entry.inUse,
			Busy:       busy,
			SessionIDs: sids,
		})
	}
	return out
}

// EvictIdleProcessByKey evicts a single idle ACP process identified by procKey when it
// has zero in-flight RPCs, zero active turns, zero pending interactions, and no bound
// sessions outside expectedSessionIDs.
func (d *ACPDriver) EvictIdleProcessByKey(ctx context.Context, procKey string, expectedSessionIDs []string) (bool, []string) {
	if ctx == nil {
		ctx = context.Background()
	}
	k, ok := parseACPProcKey(procKey)
	if !ok {
		return false, nil
	}
	expectedSet := make(map[string]struct{}, len(expectedSessionIDs))
	for _, sid := range expectedSessionIDs {
		expectedSet[sid] = struct{}{}
	}

	d.mu.Lock()
	entry := d.conns[k]
	if entry == nil || entry.conn == nil || entry.inUse > 0 {
		d.mu.Unlock()
		return false, nil
	}
	var sessionIDs []string
	for sid, meta := range d.sessions {
		if meta == nil || meta.conn != entry.conn {
			continue
		}
		if _, expected := expectedSet[sid]; !expected {
			// A new session attached to this process after Manager's snapshot; abort eviction.
			d.mu.Unlock()
			return false, nil
		}
		if meta.activeTurn {
			d.mu.Unlock()
			return false, nil
		}
		sessionIDs = append(sessionIDs, sid)
	}
	for _, pr := range d.pending {
		if pr == nil {
			continue
		}
		if pr.sessionID == "" {
			d.mu.Unlock()
			return false, nil
		}
		if meta, exists := d.sessions[pr.sessionID]; exists && meta != nil && meta.conn == entry.conn {
			d.mu.Unlock()
			return false, nil
		}
	}
	// Atomically drop all idle session metadata (including autoApproveTools) and the conn entry.
	for _, sid := range sessionIDs {
		if meta := d.sessions[sid]; meta != nil {
			meta.autoApproveTools = false
			meta.toolApprovalMode = ToolApprovalNone
		}
		delete(d.sessions, sid)
		delete(d.sessionCommands, sid)
	}
	conn := entry.conn
	delete(d.conns, k)
	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	d.mu.Unlock()

	if conn.IsBrokerBacked() {
		if bc := conn.BrokerClient(); bc != nil {
			for _, sid := range sessionIDs {
				_ = bc.DeleteSession(conn.BrokerProcID(), sid)
			}
		}
	}
	unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
	_ = conn.Close(ctx)
	return true, sessionIDs
}

func (d *ACPDriver) invalidateCatalogLocked() {
	d.catalog = nil
	d.catalogFetchedAt = time.Time{}
	d.agyModelEfforts = nil
	d.agyModelEffortsFetchedAt = time.Time{}
}

func (d *ACPDriver) invalidateCatalogCache() {
	d.mu.Lock()
	d.invalidateCatalogLocked()
	d.mu.Unlock()
}

func (d *ACPDriver) countActiveSessionsLocked() int {
	activeSessions := make(map[string]struct{})
	for sid, meta := range d.sessions {
		if meta != nil && meta.activeTurn {
			activeSessions[sid] = struct{}{}
		}
	}
	for _, pr := range d.pending {
		if pr != nil {
			if pr.sessionID != "" {
				activeSessions[pr.sessionID] = struct{}{}
			} else {
				activeSessions["__pending__"] = struct{}{}
			}
		}
	}
	return len(activeSessions)
}

// RecycleIdle invalidates cached model catalogs and, when no active turns,
// pending interactions, or in-flight RPCs exist, gracefully closes all idle
// ACP connections so the next operation spawns a fresh CLI process.
func (d *ACPDriver) RecycleIdle(ctx context.Context) (bool, int) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !d.connStartMu.TryLock() {
		d.mu.Lock()
		d.invalidateCatalogLocked()
		activeCount := d.countActiveSessionsLocked()
		d.mu.Unlock()
		return false, activeCount
	}

	var toClose []*jsonrpcConn
	d.mu.Lock()
	d.invalidateCatalogLocked()
	if d.detached {
		d.mu.Unlock()
		d.connStartMu.Unlock()
		return false, 0
	}

	if activeCount := d.countActiveSessionsLocked(); activeCount > 0 {
		d.mu.Unlock()
		d.connStartMu.Unlock()
		return false, activeCount
	}
	for _, entry := range d.conns {
		if entry != nil && entry.inUse > 0 {
			d.mu.Unlock()
			d.connStartMu.Unlock()
			return false, 0
		}
	}

	humanUnreg := d.brokerUnregisterFn
	botUnreg := d.brokerBotUnregisterFn
	for _, entry := range d.conns {
		if entry != nil && entry.conn != nil {
			toClose = append(toClose, entry.conn)
		}
	}
	d.conns = make(map[acpConnKey]*acpConnEntry)
	d.sessions = make(map[string]*acpSessionMeta)
	d.sessionCommands = make(map[string][]protocol.SlashCommand)
	d.projectCommands = make(map[string][]protocol.SlashCommand)
	d.mu.Unlock()
	d.connStartMu.Unlock()

	for _, conn := range toClose {
		unregisterBrokerProcConn(conn, humanUnreg, botUnreg)
		_ = conn.Close(ctx)
	}
	return true, 0
}
