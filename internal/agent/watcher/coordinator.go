package watcher

import (
	"context"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// EventSink forwards real-time session events (session.updated, session.turn_completed,
// session.interaction_requested, session.interaction_resolved, session.live_update)
// to the Hub over the outbound tunnel.
type EventSink func(ctx context.Context, action string, payload any) error

// TmuxBridge abstracts local tmux inspection and bounded prompt/key injection
// (implemented by *tmux.Bridge).
type TmuxBridge interface {
	Available() bool
	ListPanes(ctx context.Context) ([]tmux.PaneInfo, error)
	SendPrompt(ctx context.Context, paneID, text string) error
	SendQuickKey(ctx context.Context, paneID, key string) error
	CaptureTail(ctx context.Context, paneID string, lines int) (string, error)
}

// FreshTmuxBridge is optionally implemented by *tmux.Bridge so write/takeover
// RPCs and presence checks can strictly bypass the short background TTL cache ([W2-3]).
type FreshTmuxBridge interface {
	ListPanesFresh(ctx context.Context) ([]tmux.PaneInfo, error)
	InvalidateCache()
}

// AgentBinaryConfigurableTmuxBridge is optionally implemented by *tmux.Bridge
// so ps inspection runs only when at least one pane matches an enabled CLI binary.
type AgentBinaryConfigurableTmuxBridge interface {
	SetAgentBinaries(binaries []string)
}

// RuntimeCoordinator defines the narrow boundary between watcher.Manager and the
// native interactive runtime manager (*runtime.Manager).
type RuntimeCoordinator interface {
	HasNativeDriver(agentType string) bool
	SupportsNativeRevert(agentType string) bool
	ListCatalog(ctx context.Context, agentType, projectPath string) (*protocol.CLICatalog, *protocol.RPCError)
	EnsureSession(ctx context.Context, agentType, sessionID, projectPath string) (*protocol.SessionConfigState, *protocol.RPCError)
	GetSessionLiveState(ctx context.Context, agentType, sessionID, projectPath string, openIfInactive bool) (*protocol.SessionLiveState, *protocol.RPCError)
	CreateSession(ctx context.Context, agentType, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError)
	OpenNewEmptySession(ctx context.Context, agentType, projectPath string, patch runtime.ConfigPatch) (string, *protocol.SessionConfigState, *protocol.RPCError)
	SendPrompt(ctx context.Context, agentType, sessionID, projectPath string, input runtime.PromptInput, patch runtime.ConfigPatch) *protocol.RPCError
	SetSessionConfig(ctx context.Context, agentType, sessionID, projectPath string, patch runtime.ConfigPatch) (*protocol.SessionConfigState, *protocol.RPCError)
	RespondInteraction(ctx context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError
	CancelTurn(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CloseSession(ctx context.Context, agentType, sessionID string)
	RevertSession(ctx context.Context, agentType, sessionID, projectPath, beforeTurnID string, userTurnIndex int) *protocol.RPCError
	ForkSession(ctx context.Context, agentType, sessionID, projectPath, lastTurnID string, userTurnIndex int, midHistory bool) (string, bool, *protocol.RPCError)
	OverlaySummary(agentType, sessionID string) (runtime.SessionOverlay, bool)
	ActiveTurnOwnership(agentType, sessionID string) (active bool, turnBaseSeq int64, suppressMidTurnAssistant bool)
	IsSessionBusy(agentType, sessionID string) bool
	IsSessionWaitingInput(agentType, sessionID string) bool
	RunningProjectPaths() []string
	ClearSessionError(ctx context.Context, agentType, sessionID string) (int64, bool)
	FinishBackgroundWakeup(agentType, sessionID string)
}

var (
	_ client.SessionProvider = (*Manager)(nil)
	_ TmuxBridge             = (*tmux.Bridge)(nil)
	_ RuntimeCoordinator     = (*runtime.Manager)(nil)
	_ runtime.TurnStateHooks = (*Manager)(nil)
)
