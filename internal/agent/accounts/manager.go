package accounts

import (
	"context"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	loginFlowRetainDuration = 15 * time.Minute
	eventEmitTimeout        = 5 * time.Second
)

// ManagerOptions configures an accounts Manager.
type ManagerOptions struct {
	MachineID        string
	VaultDir         string
	Config           config.EffectiveAccountsConfig
	CLIPolicies      map[string]config.CLIPolicy
	ProxyEnvProvider func() []string
	RecycleIdle      func(ctx context.Context, cli string) (bool, int)
	HasActiveTurns   func(cli string) bool
	IsCLIAllowed     func(cli string) bool
	IsReadOnly       func() bool
	EmitEvent        func(ctx context.Context, action string, payload any) error
	Drivers          map[string]CLIDriver // optional override for testing
	LoginTTL         time.Duration        // optional override for testing
	KeepAliveTick    time.Duration        // optional override for testing
	Now              func() time.Time     // optional override for testing
}

type loginFlowSession struct {
	view              protocol.CLILoginFlowView
	targetAccountID   string
	activateOnSuccess bool
	running           *RunningLogin
	prevActivePayload *CredentialPayload
	finishedAt        time.Time
}

// Manager coordinates multi-account vault storage, serialized per-CLI operations,
// headless login flows, idle runtime recycling, and low-frequency background keep-alive.
type Manager struct {
	machineID      string
	vault          *Vault
	cfg            config.EffectiveAccountsConfig
	drivers        map[string]CLIDriver
	cliOrder       []string
	cliMu          map[string]*sync.Mutex
	recycleIdle    func(ctx context.Context, cli string) (bool, int)
	hasActiveTurns func(cli string) bool
	isCLIAllowed   func(cli string) bool
	isReadOnly     func() bool
	emitEvent      func(ctx context.Context, action string, payload any) error
	loginTTL       time.Duration
	keepAliveTick  time.Duration
	now            func() time.Time

	flowMu          sync.Mutex
	stopped         bool
	flows           map[string]*loginFlowSession
	activeFlowByCLI map[string]string

	startOnce sync.Once
	stopOnce  sync.Once
	stopCh    chan struct{}
	bgWG      sync.WaitGroup
}

// NewManager constructs a CLI multi-account Manager for codex and agy.
func NewManager(opts ManagerOptions) *Manager {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	loginTTL := opts.LoginTTL
	if loginTTL <= 0 {
		loginTTL = DefaultLoginTTL
	}
	keepAliveTick := opts.KeepAliveTick
	if keepAliveTick <= 0 && opts.Config.KeepAliveIntervalSec > 0 {
		keepAliveTick = time.Duration(opts.Config.KeepAliveIntervalSec) * time.Second
	}

	drivers := make(map[string]CLIDriver, 2)
	if len(opts.Drivers) > 0 {
		for k, d := range opts.Drivers {
			if d != nil {
				drivers[k] = d
			}
		}
	} else {
		codexBin := ""
		agyBin := ""
		if p, ok := opts.CLIPolicies[CLICodex]; ok {
			codexBin = p.BinaryPath
		}
		if p, ok := opts.CLIPolicies[CLIAgy]; ok {
			agyBin = p.BinaryPath
		}
		drivers[CLICodex] = NewCodexDriver(CodexDriverOptions{
			Binary:           codexBin,
			ProxyEnvProvider: opts.ProxyEnvProvider,
			Now:              nowFn,
		})
		drivers[CLIAgy] = NewAgyDriver(AgyDriverOptions{
			Binary:           agyBin,
			ProxyEnvProvider: opts.ProxyEnvProvider,
			Now:              nowFn,
		})
	}

	cliOrder := []string{CLICodex, CLIAgy}
	cliMu := make(map[string]*sync.Mutex, len(cliOrder))
	for _, cli := range cliOrder {
		cliMu[cli] = &sync.Mutex{}
	}

	return &Manager{
		machineID:       strings.TrimSpace(opts.MachineID),
		vault:           NewVault(opts.VaultDir),
		cfg:             opts.Config,
		drivers:         drivers,
		cliOrder:        cliOrder,
		cliMu:           cliMu,
		recycleIdle:     opts.RecycleIdle,
		hasActiveTurns:  opts.HasActiveTurns,
		isCLIAllowed:    opts.IsCLIAllowed,
		isReadOnly:      opts.IsReadOnly,
		emitEvent:       opts.EmitEvent,
		loginTTL:        loginTTL,
		keepAliveTick:   keepAliveTick,
		now:             nowFn,
		flows:           make(map[string]*loginFlowSession),
		activeFlowByCLI: make(map[string]string),
		stopCh:          make(chan struct{}),
	}
}

type binaryConfigurableDriver interface {
	SetBinary(bin string)
}

// UpdateCLIPolicies hot-reloads configured binary paths for CLI account drivers.
func (m *Manager) UpdateCLIPolicies(policies map[string]config.CLIPolicy) {
	if m == nil {
		return
	}
	for cli, drv := range m.drivers {
		bc, ok := drv.(binaryConfigurableDriver)
		if !ok {
			continue
		}
		bin := ""
		if policies != nil {
			bin = policies[cli].BinaryPath
		}
		bc.SetBinary(bin)
	}
}

// Start launches the background keep-alive scheduler loop until ctx is cancelled or Stop is called.
func (m *Manager) Start(ctx context.Context) {
	if !m.cfg.Enabled || m.keepAliveTick <= 0 {
		return
	}
	m.startOnce.Do(func() {
		m.flowMu.Lock()
		if m.stopped {
			m.flowMu.Unlock()
			return
		}
		m.bgWG.Add(1)
		m.flowMu.Unlock()
		go func() {
			defer m.bgWG.Done()
			ticker := time.NewTicker(m.keepAliveTick)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-m.stopCh:
					return
				case <-ticker.C:
					m.runKeepAlivePass(ctx)
					m.pruneExpiredFlows()
				}
			}
		}()
	})
}

// Stop cancels all in-progress login flows and stops the background keep-alive loop.
func (m *Manager) Stop() {
	m.stopOnce.Do(func() {
		close(m.stopCh)
		m.flowMu.Lock()
		m.stopped = true
		now := m.now()
		nowUnix := now.Unix()
		cancels := make([]func(), 0, len(m.activeFlowByCLI))
		for _, flowID := range m.activeFlowByCLI {
			if sess, ok := m.flows[flowID]; ok {
				if !isTerminalLoginState(sess.view.State) {
					sess.view.State = LoginStateCancelled
					sess.view.NeedsCodeInput = false
					sess.view.Message = "Login cancelled"
					sess.view.UpdatedAt = nowUnix
					sess.finishedAt = now
				}
				if sess.running != nil && sess.running.Cancel != nil {
					cancels = append(cancels, sess.running.Cancel)
				}
			}
		}
		m.flowMu.Unlock()
		for _, fn := range cancels {
			fn()
		}
		m.bgWG.Wait()
	})
}

func (m *Manager) cliAllowed(cli string) bool {
	if m.isCLIAllowed == nil {
		return true
	}
	return m.isCLIAllowed(cli)
}

func (m *Manager) readOnly() bool {
	if m.isReadOnly == nil {
		return false
	}
	return m.isReadOnly()
}

func (m *Manager) driverFor(cli string) (CLIDriver, *sync.Mutex, error) {
	cli = strings.TrimSpace(cli)
	if err := ValidateCLI(cli); err != nil {
		return nil, nil, err
	}
	if !m.cliAllowed(cli) {
		return nil, nil, fmt.Errorf("%w: %s is not enabled", ErrUnsupportedCLI, cli)
	}
	drv, ok := m.drivers[cli]
	if !ok || drv == nil {
		return nil, nil, fmt.Errorf("%w: %s", ErrUnsupportedCLI, cli)
	}
	mu := m.cliMu[cli]
	if mu == nil {
		return nil, nil, fmt.Errorf("%w: %s", ErrUnsupportedCLI, cli)
	}
	return drv, mu, nil
}

func restoreSharedActive(drv CLIDriver, prev *CredentialPayload) {
	if !drv.SharedActiveStore() {
		return
	}
	if prev != nil {
		if rErr := drv.WriteActive(context.Background(), *prev); rErr != nil {
			log.Printf("accounts: restore previous macOS Keychain account for %s failed: %v", drv.CLI(), RedactSecrets(rErr.Error()))
		}
		return
	}
	if cErr := drv.ClearActive(context.Background()); cErr != nil {
		log.Printf("accounts: clear macOS Keychain account for %s failed: %v", drv.CLI(), RedactSecrets(cErr.Error()))
	}
}

func (m *Manager) hasActiveLoginForCLI(cli string) bool {
	m.flowMu.Lock()
	defer m.flowMu.Unlock()
	_, ok := m.activeFlowByCLI[cli]
	return ok
}

func (m *Manager) activeLoginViewForCLI(cli string) *protocol.CLILoginFlowView {
	m.flowMu.Lock()
	defer m.flowMu.Unlock()
	flowID, ok := m.activeFlowByCLI[cli]
	if !ok {
		return nil
	}
	sess, ok := m.flows[flowID]
	if !ok {
		return nil
	}
	cp := sess.view
	return &cp
}

func (m *Manager) buildSummariesLocked(cli string, activeID string) ([]protocol.CLIAccountSummary, error) {
	metas, err := m.vault.ListAccounts(cli)
	if err != nil {
		return nil, err
	}
	out := make([]protocol.CLIAccountSummary, 0, len(metas))
	for _, meta := range metas {
		out = append(out, meta.ToSummary(meta.AccountID == activeID))
	}
	return out, nil
}

func (m *Manager) emitAccountUpdated(cli, activeID string, summaries []protocol.CLIAccountSummary) {
	if m.emitEvent == nil {
		return
	}
	evCtx, cancel := context.WithTimeout(context.Background(), eventEmitTimeout)
	defer cancel()
	_ = m.emitEvent(evCtx, protocol.EventCLIAccountUpdated, protocol.CLIAccountUpdatedEvent{
		MachineID:       m.machineID,
		CLI:             cli,
		ActiveAccountID: activeID,
		Accounts:        summaries,
	})
}

func (m *Manager) emitLoginUpdated(view protocol.CLILoginFlowView) {
	if m.emitEvent == nil {
		return
	}
	evCtx, cancel := context.WithTimeout(context.Background(), eventEmitTimeout)
	defer cancel()
	_ = m.emitEvent(evCtx, protocol.EventCLILoginUpdated, protocol.CLILoginUpdatedEvent{
		MachineID: m.machineID,
		Flow:      view,
	})
}

// List returns the redacted account inventory for all supported CLIs or a specific CLI.
func (m *Manager) List(ctx context.Context, cliFilter string) (*protocol.ListCLIAccountsResponse, error) {
	cliFilter = strings.TrimSpace(cliFilter)
	var targetCLIs []string
	if cliFilter != "" {
		if _, _, err := m.driverFor(cliFilter); err != nil {
			return nil, err
		}
		targetCLIs = []string{cliFilter}
	} else {
		targetCLIs = m.cliOrder
	}

	resp := &protocol.ListCLIAccountsResponse{
		MachineID:            m.machineID,
		Enabled:              m.cfg.Enabled,
		AllowRemoteLogin:     m.cfg.AllowRemoteLogin,
		KeepAliveIntervalSec: m.cfg.KeepAliveIntervalSec,
		CLIs:                 []protocol.CLIAccountCLIStatus{},
	}
	if !m.cfg.Enabled {
		return resp, nil
	}

	resp.CLIs = make([]protocol.CLIAccountCLIStatus, 0, len(targetCLIs))
	for _, cli := range targetCLIs {
		drv, mu, err := m.driverFor(cli)
		if err != nil {
			if cliFilter != "" {
				return nil, err
			}
			continue
		}
		mu.Lock()
		var state CLIState
		// Do not mutate the vault or read credentials/Keychain in read-only mode,
		// and do not sync from a shared Keychain while a login flow is mid-flight.
		if !m.readOnly() && (!drv.SharedActiveStore() || !m.hasActiveLoginForCLI(cli)) {
			st, syncErr := m.vault.SyncActiveToVault(ctx, drv, m.cfg.DefaultKeepAlive, m.now())
			if syncErr == nil {
				state = st
			} else {
				state, _ = m.vault.LoadState(cli)
			}
		} else {
			state, _ = m.vault.LoadState(cli)
		}
		summaries, _ := m.buildSummariesLocked(cli, state.ActiveAccountID)
		warning := drv.Warning(ctx)
		mu.Unlock()

		resp.CLIs = append(resp.CLIs, protocol.CLIAccountCLIStatus{
			CLI:             cli,
			Supported:       drv.Supported(),
			StorageBackend:  drv.StorageBackend(),
			Warning:         warning,
			ActiveAccountID: state.ActiveAccountID,
			Accounts:        summaries,
			ActiveLoginFlow: m.activeLoginViewForCLI(cli),
		})
	}
	return resp, nil
}
