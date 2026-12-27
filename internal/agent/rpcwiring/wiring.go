package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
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
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

const (
	fileTreeTimeout       = 45 * time.Second
	fileReadTimeout       = 60 * time.Second
	refreshAccountTimeout = 60 * time.Second
	aiDraftTimeout        = 120 * time.Second
	selfUpdateTimeout     = 6 * time.Minute
)

// TmuxController abstracts tmux pane inspection and bounded key injection (implemented by *tmux.Bridge).
type TmuxController interface {
	Available() bool
	ListPanes(ctx context.Context) ([]tmux.PaneInfo, error)
	CaptureTail(ctx context.Context, paneID string, lines int) (string, error)
	SendQuickKey(ctx context.Context, paneID, key string) error
}

// SelfUpdater abstracts atomic self-update execution (implemented by *updater.Updater).
type SelfUpdater interface {
	Eligible() (bool, string)
	Apply(ctx context.Context, params updater.ApplyParams) (*updater.Result, error)
}

// ServiceRestarter is an optional extension of SelfUpdater for scheduling safe
// detached OS-service restarts (implemented by *updater.Updater).
type ServiceRestarter interface {
	RestartCapability(activeSessions int) protocol.AgentRestartCapability
	ScheduleServiceRestart(ctx context.Context, params updater.ServiceRestartParams) (*updater.ServiceRestartResult, error)
}

// APIKeyStore abstracts the write-only local official API key vault (implemented by *secrets.Store).
type APIKeyStore interface {
	List() ([]protocol.MachineAPIKeyItem, error)
	Set(envKey, value string) (protocol.MachineAPIKeyItem, error)
	Delete(envKey string) (protocol.MachineAPIKeyItem, error)
}

// ClaudeProfilesService abstracts non-invasive Claude Code provider profile management.
type ClaudeProfilesService interface {
	List() (activeID string, profiles []protocol.ClaudeProviderProfileView, presets []protocol.ClaudeProviderPreset, err error)
	Upsert(req protocol.UpsertClaudeProfilePayload) (activeID string, item protocol.ClaudeProviderProfileView, all []protocol.ClaudeProviderProfileView, err error)
	Delete(id string) (activeID string, all []protocol.ClaudeProviderProfileView, err error)
	Activate(id string) (activeID string, all []protocol.ClaudeProviderProfileView, err error)
}

type stateChangeNotifier interface {
	NotifySessionStateChanged(ctx context.Context, agentType, sessionID string) bool
}

type errorDismisser interface {
	DismissSessionError(ctx context.Context, agentType, sessionID string) error
}

// Dependencies supplies all agent-server domain services wired onto TunnelClient.
type Dependencies struct {
	Config             *config.Config
	Guard              *guard.Guard
	State              *store.StateStore
	Tmux               TmuxController
	Files              *files.Service
	Sessions           client.SessionProvider
	Tasks              *taskhub.Manager
	Skills             *skillsmgr.Manager
	Accounts           AccountsService
	Coworkers          CoworkerService
	Updater            SelfUpdater
	NetGet             sysconfig.NetworkConfigGetter
	NetSet             sysconfig.NetworkConfigSetter
	MachineCfg         *sysconfig.MachineConfigManager
	CLIInstall         *cliadmin.CLIInstallManager
	APIKeys            APIKeyStore
	APIKeyRecycleIdle  func(ctx context.Context, agentType string) (bool, int)
	ClaudeProfiles     ClaudeProfilesService
	ClaudeRecycleIdle  func(ctx context.Context, agentType string) (bool, int)
	ActiveSessionCount func() int
}

// Dispatcher owns domain service references and registers all read and signed
// write RPC handlers onto a TunnelClient's RPCHandlerRegistry.
type Dispatcher struct {
	tc    *client.TunnelClient
	cfg   *config.Config
	guard *guard.Guard
	state *store.StateStore
	tmux  TmuxController
	files *files.Service

	mu                 sync.RWMutex
	sessions           client.SessionProvider
	tasks              *taskhub.Manager
	skills             *skillsmgr.Manager
	accounts           AccountsService
	coworkers          CoworkerService
	updater            SelfUpdater
	netGet             sysconfig.NetworkConfigGetter
	netSet             sysconfig.NetworkConfigSetter
	machineCfgMgr      *sysconfig.MachineConfigManager
	cliInstallMgr      *cliadmin.CLIInstallManager
	apiKeys            APIKeyStore
	apiKeyRecycleIdle  func(ctx context.Context, agentType string) (bool, int)
	claudeProfiles     ClaudeProfilesService
	claudeRecycleIdle  func(ctx context.Context, agentType string) (bool, int)
	activeSessionCount func() int
}

// RegisterAll binds all agent-server domain RPCs onto tc via its RPCHandlerRegistry.
func RegisterAll(tc *client.TunnelClient, deps Dependencies) *Dispatcher {
	d := &Dispatcher{
		tc:                 tc,
		cfg:                deps.Config,
		guard:              deps.Guard,
		state:              deps.State,
		tmux:               deps.Tmux,
		files:              deps.Files,
		sessions:           deps.Sessions,
		tasks:              deps.Tasks,
		skills:             deps.Skills,
		accounts:           deps.Accounts,
		coworkers:          deps.Coworkers,
		updater:            deps.Updater,
		netGet:             deps.NetGet,
		netSet:             deps.NetSet,
		machineCfgMgr:      deps.MachineCfg,
		cliInstallMgr:      deps.CLIInstall,
		apiKeys:            deps.APIKeys,
		apiKeyRecycleIdle:  deps.APIKeyRecycleIdle,
		claudeProfiles:     deps.ClaudeProfiles,
		claudeRecycleIdle:  deps.ClaudeRecycleIdle,
		activeSessionCount: deps.ActiveSessionCount,
	}
	d.registerAllHandlers(tc)
	return d
}

func (d *Dispatcher) registerAllHandlers(tc *client.TunnelClient) {
	regRead := func(actions []string, timeouts map[string]time.Duration, fn func(context.Context, string, json.RawMessage) (any, *protocol.RPCError, bool)) {
		for _, a := range actions {
			act := a
			tc.RegisterRead(act, timeouts[act], func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
				res, rpcErr, _ := fn(ctx, act, raw)
				return res, rpcErr
			})
		}
	}
	regWrite := func(actions []string, timeouts map[string]time.Duration, fn func(context.Context, protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool)) {
		for _, a := range actions {
			act := a
			tc.RegisterSignedWrite(act, timeouts[act], func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
				res, rpcErr, _ := fn(ctx, env)
				return res, rpcErr
			})
		}
	}

	regRead([]string{
		protocol.ActionListSessions, protocol.ActionGetCLICatalog, protocol.ActionGetSessionLiveState,
		protocol.ActionReadMessages, protocol.ActionMarkRead, protocol.ActionSetWatch,
		protocol.ActionSetPin, protocol.ActionDismissError, protocol.ActionFileTree,
		protocol.ActionFileRead, protocol.ActionFileSearch, protocol.ActionListDirs,
		protocol.ActionGitDiff, protocol.ActionCheckpointDiff, protocol.ActionTmuxTail,
	}, map[string]time.Duration{
		protocol.ActionFileTree: fileTreeTimeout,
		protocol.ActionFileRead: fileReadTimeout,
	}, d.dispatchSessionRead)

	regWrite([]string{
		protocol.ActionTmuxSendKeys, protocol.ActionSetSessionConfig, protocol.ActionRespondInteraction,
		protocol.ActionTakeoverNative, protocol.ActionRewindSession, protocol.ActionForkSession,
		protocol.ActionRenameSession, protocol.ActionSendPrompt, protocol.ActionCreateSession,
		protocol.ActionAbortSession, protocol.ActionCancelQueuedPrompt, protocol.ActionInsertQueuedPrompt,
	}, nil, d.dispatchSessionWrite)

	regWrite([]string{
		protocol.ActionFileWrite, protocol.ActionFileCreate, protocol.ActionFileMkdir,
		protocol.ActionFileRename, protocol.ActionFileDelete,
	}, map[string]time.Duration{
		protocol.ActionFileDelete: fileTreeTimeout,
	}, d.dispatchFileWrite)

	regRead([]string{
		protocol.ActionListBots, protocol.ActionListTasks, protocol.ActionGetTaskDetail,
		protocol.ActionListWorktrees, protocol.ActionGetBotMemory, protocol.ActionGetTaskMetrics,
		protocol.ActionListTaskGroups, protocol.ActionGetTaskGroupDetail, protocol.ActionGetBotSchema,
		protocol.ActionListTaskHubDrafts, protocol.ActionGetTaskHubDraft,
	}, nil, d.dispatchTaskHubRead)

	regWrite([]string{
		protocol.ActionCreateTask, protocol.ActionCancelTask, protocol.ActionRetryTask,
		protocol.ActionResumeTask, protocol.ActionResolveTaskAsk, protocol.ActionTrustBot,
		protocol.ActionSetBotEnabled, protocol.ActionInitBotPack, protocol.ActionCleanupWorktree,
		protocol.ActionSaveBotMemory, protocol.ActionArchiveTasks, protocol.ActionCreateTaskGroup,
		protocol.ActionApproveTaskGroup, protocol.ActionUpdateTaskGroup, protocol.ActionCancelTaskGroup,
		protocol.ActionArchiveTaskGroup, protocol.ActionStartTaskHubDraft, protocol.ActionCancelTaskHubDraft,
		protocol.ActionRetryTaskHubDraft, protocol.ActionApplyTaskHubDraft, protocol.ActionDismissTaskHubDraft,
	}, nil, d.dispatchTaskHubWrite)

	regRead([]string{
		protocol.ActionGetMachineSkillsStatus, protocol.ActionGetMachineNetworkConfig,
		protocol.ActionGetMachineConfig, protocol.ActionDiscoverCLIBinaries,
		protocol.ActionGetMachineCLIStatus, protocol.ActionListMachineAPIKeys,
		protocol.ActionListClaudeProfiles,
	}, nil, func(ctx context.Context, action string, raw json.RawMessage) (any, *protocol.RPCError, bool) {
		return d.dispatchMachineRead(action, raw)
	})

	regWrite([]string{
		protocol.ActionSetMachineMode, protocol.ActionSyncMachineSkills, protocol.ActionUninstallMachineSkills,
		protocol.ActionSelfUpdate, protocol.ActionSetMachineNetworkConfig, protocol.ActionUpdateMachineConfig,
		protocol.ActionCreateProjectDir, protocol.ActionInstallMachineCLI, protocol.ActionCancelMachineCLIInstall,
		protocol.ActionRestartMachineAgent, protocol.ActionSetMachineAPIKey, protocol.ActionDeleteMachineAPIKey,
		protocol.ActionUpsertClaudeProfile, protocol.ActionDeleteClaudeProfile, protocol.ActionActivateClaudeProfile,
	}, map[string]time.Duration{
		protocol.ActionSelfUpdate: selfUpdateTimeout,
	}, d.dispatchMachineWrite)

	regRead([]string{
		protocol.ActionListCLIAccounts, protocol.ActionGetCLILoginStatus,
	}, nil, d.dispatchAccountsRead)

	regWrite([]string{
		protocol.ActionStartCLILogin, protocol.ActionSubmitCLILoginCode, protocol.ActionCancelCLILogin,
		protocol.ActionSwitchCLIAccount, protocol.ActionRefreshCLIAccount, protocol.ActionUpdateCLIAccount,
		protocol.ActionDeleteCLIAccount,
	}, map[string]time.Duration{
		protocol.ActionRefreshCLIAccount: refreshAccountTimeout,
	}, d.dispatchAccountsWrite)

	regRead([]string{
		protocol.ActionListCoworkers, protocol.ActionGetCoworker,
		protocol.ActionListWorkrooms, protocol.ActionGetWorkroom,
		protocol.ActionGetWorkroomMemory, protocol.ActionListMemoryCandidates,
		protocol.ActionListMemoryRevisions, protocol.ActionListWorkroomSchedules,
		protocol.ActionListCoworkerSkills, protocol.ActionGetCoworkerSkill,
		protocol.ActionGetCoworkerSetupSession, protocol.ActionListCoworkerGroups,
		protocol.ActionGetCoworkerGroup, protocol.ActionPreviewWorkroomGroupSync,
	}, nil, d.dispatchCoworkerRead)

	regWrite([]string{
		protocol.ActionCreateCoworker, protocol.ActionUpdateCoworker, protocol.ActionDeleteCoworker,
		protocol.ActionTrustCoworker, protocol.ActionAIDraftCoworker, protocol.ActionCancelCoworkerDraft,
		protocol.ActionDismissCoworkerDraft, protocol.ActionCreateWorkroom, protocol.ActionUpdateWorkroom,
		protocol.ActionPostWorkroomMessage, protocol.ActionPauseWorkroom, protocol.ActionResumeWorkroom,
		protocol.ActionAcknowledgeWorkroom, protocol.ActionArchiveWorkroom, protocol.ActionUnarchiveWorkroom,
		protocol.ActionInviteWorkroomMember, protocol.ActionRemoveWorkroomMember, protocol.ActionSetWorkroomLead,
		protocol.ActionRefreshWorkroomMember, protocol.ActionRefreshWorkroomAll, protocol.ActionAbortWorkroomMember,
		protocol.ActionUpdateWorkroomMemory, protocol.ActionPromoteMemoryCandidate, protocol.ActionDismissMemoryCandidate,
		protocol.ActionRollbackMemoryRevision, protocol.ActionCreateWorkroomSchedule, protocol.ActionUpdateWorkroomSchedule,
		protocol.ActionDeleteWorkroomSchedule, protocol.ActionTriggerWorkroomSchedule, protocol.ActionDeleteCoworkerSkill,
		protocol.ActionCreateCoworkerGroup, protocol.ActionUpdateCoworkerGroup, protocol.ActionDeleteCoworkerGroup,
		protocol.ActionImportGroupToWorkroom, protocol.ActionSyncWorkroomGroup, protocol.ActionUpdateWorkroomGroupLink,
		protocol.ActionUpdateWorkroomOrg, protocol.ActionStartCoworkerSetupSession, protocol.ActionSendCoworkerSetupPrompt,
		protocol.ActionRespondCoworkerSetupInteraction, protocol.ActionAbortCoworkerSetupTurn, protocol.ActionCloseCoworkerSetupSession,
	}, map[string]time.Duration{
		protocol.ActionAIDraftCoworker: aiDraftTimeout,
	}, d.dispatchCoworkerWrite)
}

func (d *Dispatcher) EmitEvent(ctx context.Context, action string, payload any) error {
	if d.tc == nil {
		return nil
	}
	return d.tc.EmitEvent(ctx, action, payload)
}

func (d *Dispatcher) SetMachineName(name string) {
	if d.tc != nil {
		d.tc.SetMachineName(name)
	}
}

func (d *Dispatcher) SetUpdater(upd SelfUpdater) {
	d.mu.Lock()
	d.updater = upd
	d.mu.Unlock()
}

func (d *Dispatcher) SetActiveSessionCounter(fn func() int) {
	d.mu.Lock()
	d.activeSessionCount = fn
	d.mu.Unlock()
}

func (d *Dispatcher) SetSessionProvider(sp client.SessionProvider) {
	d.mu.Lock()
	d.sessions = sp
	d.mu.Unlock()
}

func (d *Dispatcher) sessionProvider() client.SessionProvider {
	d.mu.RLock()
	sp := d.sessions
	d.mu.RUnlock()
	return sp
}

func (d *Dispatcher) taskHub() *taskhub.Manager {
	d.mu.RLock()
	th := d.tasks
	d.mu.RUnlock()
	return th
}

func (d *Dispatcher) skillsManager() *skillsmgr.Manager {
	d.mu.RLock()
	sm := d.skills
	d.mu.RUnlock()
	return sm
}

func (d *Dispatcher) accountsManager() AccountsService {
	d.mu.RLock()
	am := d.accounts
	d.mu.RUnlock()
	return am
}

func (d *Dispatcher) coworkerService() CoworkerService {
	d.mu.RLock()
	cw := d.coworkers
	d.mu.RUnlock()
	return cw
}

func (d *Dispatcher) selfUpdater() SelfUpdater {
	d.mu.RLock()
	upd := d.updater
	d.mu.RUnlock()
	return upd
}

func (d *Dispatcher) networkConfigGetter() sysconfig.NetworkConfigGetter {
	d.mu.RLock()
	get := d.netGet
	d.mu.RUnlock()
	return get
}

func (d *Dispatcher) networkConfigSetter() sysconfig.NetworkConfigSetter {
	d.mu.RLock()
	set := d.netSet
	d.mu.RUnlock()
	return set
}

func (d *Dispatcher) machineConfigManager() *sysconfig.MachineConfigManager {
	d.mu.RLock()
	mgr := d.machineCfgMgr
	d.mu.RUnlock()
	return mgr
}

func (d *Dispatcher) cliInstallManager() *cliadmin.CLIInstallManager {
	d.mu.RLock()
	mgr := d.cliInstallMgr
	d.mu.RUnlock()
	return mgr
}

func (d *Dispatcher) apiKeyStore() (APIKeyStore, func(ctx context.Context, agentType string) (bool, int)) {
	d.mu.RLock()
	st := d.apiKeys
	recycle := d.apiKeyRecycleIdle
	d.mu.RUnlock()
	return st, recycle
}

func (d *Dispatcher) claudeProfilesStore() (ClaudeProfilesService, func(ctx context.Context, agentType string) (bool, int)) {
	d.mu.RLock()
	st := d.claudeProfiles
	recycle := d.claudeRecycleIdle
	d.mu.RUnlock()
	return st, recycle
}

func (d *Dispatcher) currentActiveSessionCount() int {
	d.mu.RLock()
	fn := d.activeSessionCount
	d.mu.RUnlock()
	if fn == nil {
		return 0
	}
	n := fn()
	if n < 0 {
		return 0
	}
	return n
}

func toRPCError(err error) *protocol.RPCError {
	if err == nil {
		return nil
	}
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return rpcErr
	}
	return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
}
