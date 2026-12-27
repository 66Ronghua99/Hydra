package rpcwiring

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/cliadmin"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/skillsmgr"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/agent/taskhub"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type SessionProvider = client.SessionProvider

type testTunnelClient struct {
	*client.TunnelClient
	*Dispatcher
}

func newTestTunnelClient(
	cfg *config.Config,
	privKey ed25519.PrivateKey,
	g *guard.Guard,
	st *store.StateStore,
	tb TmuxController,
	fs *files.Service,
	sp client.SessionProvider,
) *testTunnelClient {
	tc := client.NewTunnelClient(cfg, privKey, g, fs)
	d := RegisterAll(tc, Dependencies{
		Config:   cfg,
		Guard:    g,
		State:    st,
		Tmux:     tb,
		Files:    fs,
		Sessions: sp,
	})
	return &testTunnelClient{TunnelClient: tc, Dispatcher: d}
}

func (t *testTunnelClient) EmitEvent(ctx context.Context, action string, payload any) error {
	return t.TunnelClient.EmitEvent(ctx, action, payload)
}

func (t *testTunnelClient) SetMachineName(name string) {
	t.TunnelClient.SetMachineName(name)
}

func (t *testTunnelClient) dispatch(ctx context.Context, action string, rawPayload json.RawMessage) (any, *protocol.RPCError) {
	return t.TunnelClient.Dispatch(ctx, action, rawPayload)
}

func (t *testTunnelClient) SetTaskHub(th *taskhub.Manager) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.tasks = th
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetSkillsManager(sm *skillsmgr.Manager) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.skills = sm
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetAccountsManager(am AccountsService) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.accounts = am
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetCoworker(cw CoworkerService) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.coworkers = cw
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetNetworkConfigHandlers(get sysconfig.NetworkConfigGetter, set sysconfig.NetworkConfigSetter) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.netGet = get
	t.Dispatcher.netSet = set
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetMachineConfigManager(mgr *sysconfig.MachineConfigManager) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.machineCfgMgr = mgr
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetCLIInstallManager(mgr *cliadmin.CLIInstallManager) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.cliInstallMgr = mgr
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetAPIKeyStore(st APIKeyStore, recycle func(ctx context.Context, agentType string) (bool, int)) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.apiKeys = st
	t.Dispatcher.apiKeyRecycleIdle = recycle
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) SetClaudeProfilesStore(st ClaudeProfilesService, recycle func(ctx context.Context, agentType string) (bool, int)) {
	t.Dispatcher.mu.Lock()
	t.Dispatcher.claudeProfiles = st
	t.Dispatcher.claudeRecycleIdle = recycle
	t.Dispatcher.mu.Unlock()
}

func (t *testTunnelClient) setRPCTimeoutOverride(d time.Duration) {
	t.TunnelClient.SetRPCTimeoutOverride(d)
}
