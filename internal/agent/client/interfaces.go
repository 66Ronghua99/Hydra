package client

import (
	"context"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// SessionProvider abstracts CLI adapter & native runtime session operations
// (implemented by watcher.Manager). Kept in client for watcher compatibility.
type SessionProvider interface {
	ListSessions(ctx context.Context) ([]protocol.SessionSummary, error)
	ReadMessages(ctx context.Context, agentType, sessionID string, beforeSeq int64, limit int) ([]protocol.ContentMessage, error)
	GetCLICatalog(ctx context.Context, agentType, projectPath string) (*protocol.CLICatalog, *protocol.RPCError)
	GetSessionLiveState(ctx context.Context, agentType, sessionID string) (*protocol.SessionLiveState, *protocol.RPCError)
	CheckpointDiff(ctx context.Context, agentType, sessionID string, targetSeq int64) (*protocol.CheckpointDiffResponse, *protocol.RPCError)
	SendPrompt(ctx context.Context, agentType, sessionID, text string, attachments []protocol.PromptAttachment, patch runtime.ConfigPatch) (*protocol.SendPromptResponse, *protocol.RPCError)
	CreateSession(ctx context.Context, agentType, projectPath, text string, attachments []protocol.PromptAttachment, patch runtime.ConfigPatch) (*protocol.SessionSummary, *protocol.RPCError)
	SetSessionConfig(ctx context.Context, agentType, sessionID, projectPath string, patch runtime.ConfigPatch) (*protocol.SessionConfigState, *protocol.RPCError)
	RespondInteraction(ctx context.Context, agentType, sessionID string, resp runtime.InteractionResponse) *protocol.RPCError
	TakeoverNative(ctx context.Context, agentType, sessionID, projectPath string) (*protocol.SessionSummary, *protocol.RPCError)
	RewindSession(ctx context.Context, req protocol.RewindSessionPayload) (*protocol.RewindSessionResponse, *protocol.RPCError)
	ForkSession(ctx context.Context, req protocol.ForkSessionPayload) (*protocol.ForkSessionResponse, *protocol.RPCError)
	AbortSession(ctx context.Context, agentType, sessionID string) *protocol.RPCError
	CancelQueuedPrompt(ctx context.Context, agentType, sessionID, queueID string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError)
	InsertQueuedPrompt(ctx context.Context, agentType, sessionID, queueID string) (*protocol.QueuedPromptActionResponse, *protocol.RPCError)
	PauseAllPromptQueues(ctx context.Context, reason string)
}
